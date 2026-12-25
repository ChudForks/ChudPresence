import { DiscordRateLimitError, isRequestRejected } from './auth.js';
import { buildHeadlessActivity } from './activity-builder.js';

export const MIRROR_SESSIONS_STORAGE_KEY = 'discordMirrorSessions';
const UPDATE_PATH = '/users/@me/headless-sessions';
const DELETE_PATH = `${UPDATE_PATH}/delete`;
// As for the active account: changes go at once, then at most one write per
// interval; an unchanged presence is rewritten only to keep its session fresh.
const MIN_UPDATE_INTERVAL_MS = 4_200;
const UNCHANGED_REFRESH_MS = 5 * 60_000;
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 10 * 60_000;

function activityIdentity(activity) {
  const { timestamps, ...stable } = activity;
  void timestamps;
  return JSON.stringify(stable);
}

function timingChanged(previous, next) {
  return ['start', 'end'].some((field) => {
    const before = previous?.[field];
    const after = next?.[field];
    return (before == null) !== (after == null) || (before != null && after != null && Math.abs(after - before) >= 3);
  });
}

/**
 * Experimental: publish the active account's presence to every other saved
 * account too. The active account stays with the main publisher and is never a
 * target here. Each target has its own headless session, write queue, update
 * interval, rate limit, and retry backoff, so one account cannot hold up another.
 * Mirroring stops, deleting these sessions, when it is turned off, when there
 * is no active account, or while an older Link publishes through local Discord.
 * A Link that takes accounts one at a time gets each through handOver, and the
 * mirror keeps sharing on the others.
 *
 * Each mirrored session also gets its own browser-close deletion request,
 * armed after every successful update and disarmed once its session is deleted,
 * released, or abandoned. Arming runs on a separate per-account chain that
 * nothing waits on, so it cannot delay this account's writes, the active
 * account, or a Link handoff, and a failure only leaves that account uncovered.
 */
export function mirrorCleanupKey(accountId) {
  return `mirror:${accountId}`;
}

export function createMirrorPublisher({ request, storage, targets, hasAccount, applicationId, ready = async () => {},
  getAccessToken = null, armShutdownCleanup = null, disarmShutdownCleanup = null,
  now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const entries = new Map();
  // Per-account arm/disarm chains. They outlive entries, so a disarm queued
  // as an account is released still runs after that account's last arm.
  const backups = new Map();
  let desired = null;
  let enabled = false;
  let suspended = false;
  let initialization = null;

  function entry(accountId) {
    let value = entries.get(accountId);
    if (!value) {
      // attempted: the presence of the last update attempt; rejected: one Discord refused.
      value = { token: '', identity: '', timestamps: null, sentAt: 0, attemptAt: 0, rateLimitUntil: 0, failures: 0,
        retryAt: 0, attempted: '', rejected: '',
        timer: 0, timerAt: 0, queue: Promise.resolve(), state: 'idle', message: '', backup: false };
      entries.set(accountId, value);
    }
    return value;
  }

  function queueBackup(accountId, operation) {
    const next = (backups.get(accountId) || Promise.resolve()).then(operation).catch(() => {});
    backups.set(accountId, next);
    void next.then(() => { if (backups.get(accountId) === next) backups.delete(accountId); });
  }

  // Uses the account's current access token, as the active account does.
  function armBackup(accountId, value) {
    if (!armShutdownCleanup || !getAccessToken) return;
    const token = value.token;
    queueBackup(accountId, async () => {
      try {
        const accessToken = await getAccessToken(false, accountId);
        const result = await armShutdownCleanup(accessToken, token, mirrorCleanupKey(accountId));
        // A replaced or forgotten session's later arm or disarm reports instead.
        if (value.token === token) value.backup = result?.armed === true;
      } catch {
        value.backup = false;
      }
    });
  }

  function disarmBackup(accountId, value) {
    value.backup = false;
    if (!disarmShutdownCleanup) return;
    queueBackup(accountId, () => disarmShutdownCleanup(mirrorCleanupKey(accountId)));
  }

  async function saveTokens() {
    const tokens = Object.fromEntries([...entries].filter(([, value]) => value.token).map(([id, value]) => [id, value.token]));
    if (Object.keys(tokens).length) await storage.set({ [MIRROR_SESSIONS_STORAGE_KEY]: tokens });
    else await storage.remove(MIRROR_SESSIONS_STORAGE_KEY);
  }

  // Sessions from before a restart are kept so they can be renewed or deleted.
  // Every decision waits for this, and for the saved accounts that set the targets.
  function initialize() {
    initialization ||= (async () => {
      await ready();
      const saved = (await storage.get(MIRROR_SESSIONS_STORAGE_KEY))[MIRROR_SESSIONS_STORAGE_KEY];
      for (const [id, token] of Object.entries(saved && typeof saved === 'object' ? saved : {})) {
        if (typeof token === 'string' && token && !entries.get(id)?.token) entry(id).token = token;
      }
    })().catch((error) => {
      initialization = null;
      throw error;
    });
    return initialization;
  }

  function wanted(accountId) {
    return enabled && !suspended && Boolean(desired?.intent) && targets().includes(accountId);
  }

  function enqueue(accountId, operation) {
    const value = entry(accountId);
    value.queue = value.queue.catch(() => {}).then(operation);
    return value.queue;
  }

  function cancelTimer(value) {
    if (value.timer) cancel(value.timer);
    value.timer = 0;
    value.timerAt = 0;
  }

  function scheduleSync(accountId, delayMs) {
    const value = entry(accountId);
    const at = now() + delayMs;
    if (value.timer && value.timerAt <= at) return;
    cancelTimer(value);
    value.timerAt = at;
    value.timer = schedule(() => {
      value.timer = 0;
      value.timerAt = 0;
      void sync(accountId).catch(() => {});
    }, Math.max(0, delayMs));
  }

  // The session was deleted or abandoned: its browser-close request goes too.
  function forgetSession(accountId, value) {
    if (value.token) disarmBackup(accountId, value);
    value.token = '';
    value.identity = '';
    value.timestamps = null;
    value.sentAt = 0;
  }

  // A failed deletion keeps the token, and its browser-close request armed,
  // until Discord confirms it, as for the active account.
  async function deleteSession(accountId, value, keepalive = false) {
    if (!value.token) return;
    await request(DELETE_PATH, { method: 'POST', keepalive, body: JSON.stringify({ token: value.token }) }, true, accountId);
    forgetSession(accountId, value);
    await saveTokens();
  }

  function handleError(accountId, value, error) {
    if (error instanceof DiscordRateLimitError) {
      value.rateLimitUntil = Math.max(value.rateLimitUntil, now() + error.retryAfterMs);
      value.state = 'rate-limited';
      value.message = error.message;
      scheduleSync(accountId, value.rateLimitUntil - now());
      return;
    }
    value.failures += 1;
    value.retryAt = now() + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(value.failures - 1, 16));
    // A presence Discord refused may succeed once it changes.
    value.rejected = isRequestRejected(error) ? value.attempted : '';
    value.state = 'error';
    value.message = error?.message || 'Discord presence update failed.';
    // A failing account backs off. Publishing meanwhile does not retry sooner,
    // except for a changed presence after Discord refused the previous one.
    scheduleSync(accountId, value.retryAt - now());
  }

  async function update(accountId, value, force) {
    const { intent, applicationId: requested } = desired;
    const activity = buildHeadlessActivity(intent, requested || applicationId());
    if (!activity) return clear(accountId, value);
    const identity = activityIdentity(activity);
    // This account already shows this presence and was written recently.
    if (!force && identity === value.identity && !timingChanged(value.timestamps, intent.timestamps) &&
        now() - value.sentAt < UNCHANGED_REFRESH_MS) {
      value.state = 'active';
      value.message = '';
      return;
    }
    if (value.rateLimitUntil > now()) {
      value.state = 'rate-limited';
      scheduleSync(accountId, value.rateLimitUntil - now());
      return;
    }
    if (!force && value.retryAt > now() && !(value.rejected && identity !== value.rejected)) {
      scheduleSync(accountId, value.retryAt - now());
      return;
    }
    const remaining = MIN_UPDATE_INTERVAL_MS - (now() - Math.max(value.sentAt, value.attemptAt));
    if (!force && remaining > 0) {
      if (value.state !== 'active') value.state = 'pending';
      scheduleSync(accountId, remaining);
      return;
    }
    const body = { activities: [activity], ...(value.token ? { token: value.token } : {}) };
    let result;
    value.attempted = identity;
    value.attemptAt = now();
    try {
      result = await request(UPDATE_PATH, { method: 'POST', body: JSON.stringify(body) }, true, accountId);
    } catch (error) {
      if (!body.token || error instanceof DiscordRateLimitError) throw error;
      // As for the active account: delete the old session before creating a
      // replacement, so a session token is never lost while it may still exist.
      await deleteSession(accountId, value);
      value.attemptAt = now();
      result = await request(UPDATE_PATH, { method: 'POST', body: JSON.stringify({ activities: [activity] }) }, true, accountId);
    }
    value.token = result?.token || value.token;
    value.identity = identity;
    value.timestamps = intent.timestamps || null;
    value.sentAt = now();
    value.failures = 0;
    value.retryAt = 0;
    value.rejected = '';
    value.state = 'active';
    value.message = '';
    await saveTokens();
    armBackup(accountId, value);
  }

  async function clear(accountId, value, keepalive = false) {
    value.attempted = '';
    await deleteSession(accountId, value, keepalive);
    value.failures = 0;
    value.retryAt = 0;
    value.rejected = '';
    value.state = 'idle';
    value.message = '';
  }

  function sync(accountId, { force = false, keepalive = false } = {}) {
    return enqueue(accountId, async () => {
      await initialize();
      const value = entry(accountId);
      cancelTimer(value);
      // A removed account's token can no longer be used; its session expires.
      if (!hasAccount(accountId)) {
        forgetSession(accountId, value);
        entries.delete(accountId);
        await saveTokens();
        return;
      }
      try {
        if (wanted(accountId)) await update(accountId, value, force);
        else await clear(accountId, value, keepalive);
      } catch (error) {
        handleError(accountId, value, error);
      }
    });
  }

  function syncAll(options) {
    const ids = new Set([...targets(), ...[...entries].filter(([, value]) => value.token || value.timer).map(([id]) => id)]);
    return Promise.all([...ids].map(id => sync(id, options).catch(() => {})));
  }

  return Object.freeze({
    initialize,
    syncAll,

    async publish(intent, applicationIdValue = '', { closing = false } = {}) {
      await initialize();
      desired = intent ? { intent, applicationId: applicationIdValue } : null;
      suspended = false;
      return syncAll({ keepalive: closing && !intent });
    },

    async renew() {
      await initialize();
      return syncAll({ force: true });
    },

    // An older Link publishes through local Discord: clear the mirrored sessions too.
    async suspend() {
      await initialize();
      suspended = true;
      return syncAll();
    },

    // The choice applies synchronously; syncing waits for initialization.
    async setEnabled(value) {
      if (enabled === Boolean(value)) return;
      enabled = Boolean(value);
      await initialize();
      return syncAll();
    },

    /**
     * ChudPresence Link takes this account over through local Discord. The
     * caller first removes it from the targets, so nothing writes it again.
     * Unlike release, a deletion Discord cannot confirm keeps the token and
     * rejects: the account then stays with the mirror and is not handed over,
     * so it can never show the activity from both.
     */
    async handOver(accountId) {
      await initialize();
      return enqueue(accountId, async () => {
        const value = entry(accountId);
        cancelTimer(value);
        await deleteSession(accountId, value);
        value.attempted = '';
        value.failures = 0;
        value.retryAt = 0;
        value.rejected = '';
        value.state = 'idle';
        value.message = '';
      });
    },

    refreshShutdownCleanup(accountId) {
      const value = entries.get(accountId);
      if (value?.token) armBackup(accountId, value);
    },

    /** Accounts that may still have a mirrored session. */
    sessionAccounts() {
      return [...entries].filter(([, value]) => value.token).map(([id]) => id);
    },

    isEnabled: () => enabled,

    /**
     * Delete an account's mirrored session before it becomes the active account
     * or is removed. If Discord cannot confirm the deletion, the token is dropped
     * and the session expires, because it is no longer renewed.
     */
    async release(accountId) {
      await initialize();
      return enqueue(accountId, async () => {
        const value = entry(accountId);
        cancelTimer(value);
        try {
          await deleteSession(accountId, value);
        } catch {
          forgetSession(accountId, value);
          await saveTokens();
        }
        entries.delete(accountId);
      });
    },

    status() {
      const ids = new Set([...targets(), ...entries.keys()]);
      return {
        enabled,
        suspended,
        accounts: [...ids].map((id) => {
          const value = entries.get(id);
          const state = wanted(id) ? (value?.state === 'idle' || !value ? 'pending' : value.state)
            : value?.token ? 'clearing' : 'idle';
          // backup: a browser-close deletion request is armed for its session.
          return { id, state, message: ['error', 'rate-limited'].includes(state) ? value?.message || '' : '',
            backup: Boolean(value?.token) && value.backup === true };
        }),
      };
    },
  });
}

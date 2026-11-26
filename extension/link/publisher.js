import { LinkError } from './client.js';

export const LINK_PUBLISHER_KEY = 'chudpresenceLinkPublisher';
export const LINK_POLL_ALARM = 'chudpresence-link-poll';
// Link names the local Discord accounts it covers and takes them one at a time.
export const LINK_ACCOUNTS_CAPABILITY = 'desktop-presence-accounts';
const POLL_MS = 10_000;
const UPDATE_MS = 5_000;
const STATUS_MS = 1_500;
const FALLBACK_MS = 35_000;
// Reserving or renewing a lease may wait for Link to reach a Discord app, which Discord can slow
// down; other requests keep the client's short default.
const LEASE_TIMEOUT_MS = 6_000;
const MAX_ACCOUNTS = 25;
const DISCORD_ID = /^[1-9][0-9]{0,19}$/;
const ACCOUNT_STATES = Object.freeze(['active', 'pending', 'blocked']);

/** The local Discord accounts a Link response says it covers. */
export function coveredAccounts(response) {
  return (Array.isArray(response?.accounts) ? response.accounts : [])
    .filter(account => typeof account?.id === 'string' && account.id.length <= 64 && ACCOUNT_STATES.includes(account.state))
    .slice(0, MAX_ACCOUNTS).map(account => ({ id: account.id, name: String(account.name || account.username || '').slice(0, 64),
      username: String(account.username || '').slice(0, 64), client: String(account.client || 'Discord').slice(0, 32), state: account.state }));
}

const discordIds = values => [...new Set(Array.isArray(values) ? values : [])].filter(id => typeof id === 'string' && DISCORD_ID.test(id));

// Link bounds UTF-8 bytes; the shared headless formatter bounds characters.
function byteText(value, limit) {
  const encoder = new TextEncoder();
  let result = '';
  for (const character of String(value || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()) {
    if (encoder.encode(result + character).length > limit) break;
    result += character;
  }
  return result;
}

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 256) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.href.length <= 256 ? url.href : undefined;
  } catch { return undefined; }
}

export function desktopIntent(intent) {
  if (!intent) return null;
  const result = { name: byteText(intent.name, 128), details: byteText(intent.details, 128),
    type: ['playing', 'listening', 'watching', 'competing', 'streaming'].includes(intent.type) ? intent.type : 'playing',
    statusDisplayType: ['name', 'state', 'details'].includes(intent.statusDisplayType) ? intent.statusDisplayType : 'name' };
  if (intent.state) result.state = byteText(intent.state, 128);
  for (const field of ['detailsUrl', 'stateUrl']) if (httpsUrl(intent[field])) result[field] = httpsUrl(intent[field]);
  const start = intent.timestamps?.start;
  const end = intent.timestamps?.end;
  if (Number.isSafeInteger(start) && start >= 0) {
    result.timestamps = { start, ...(Number.isSafeInteger(end) && end >= start ? { end } : {}) };
  }
  if (intent.assets) {
    const assets = {};
    for (const field of ['largeImage', 'largeUrl', 'smallImage']) if (httpsUrl(intent.assets[field])) assets[field] = httpsUrl(intent.assets[field]);
    for (const field of ['largeText', 'smallText']) if (intent.assets[field]) assets[field] = byteText(intent.assets[field], 128);
    if (Object.keys(assets).length) result.assets = assets;
  }
  if (Array.isArray(intent.buttons)) {
    result.buttons = intent.buttons.slice(0, 2).map(button => ({ label: byteText(button.label, 32), url: httpsUrl(button.url) }))
      .filter(button => button.label && button.url);
  }
  return result;
}

// Whether two desktop intents show the same activity. As in the headless
// publisher and Link, playback timestamps recomputed from the position drift by
// about a second between reports, so only a move of 3 seconds or more counts.
// undefined means nothing has been sent under the current lease.
function sameDesktop(left, right) {
  if (left === undefined || right === undefined) return false;
  if (!left || !right) return left === right;
  const { timestamps: before, ...rest } = left;
  const { timestamps: after, ...other } = right;
  return JSON.stringify(rest) === JSON.stringify(other) && ['start', 'end'].every(field =>
    (before?.[field] == null) === (after?.[field] == null) &&
    (before?.[field] == null || Math.abs(before[field] - after[field]) < 3));
}

/** The only owner of headless/desktop handoffs, writes, and renewal. */
export function createLinkPublisher({ headless, client, storage, now = Date.now,
  monotonic = () => performance.now(), schedule = setTimeout, cancel = clearTimeout } = {}) {
  let initialization;
  let queue = Promise.resolve();
  let hooks = {};
  let lease = null;
  let sequence = 0;
  let acquireAfter = 0;
  // lastDesktopAt: the last update of any kind, which also renews the lease.
  // lastChangeAt: the last one that changed what Link shows (lastDesktopShown).
  let lastDesktopAt = -Infinity;
  let lastChangeAt = -Infinity;
  let lastDesktopShown;
  let lastDesktopHadIntent = false;
  let pendingDesktop = null;
  let updateTimer = 0;
  let statusTimer = 0;
  let timer = 0;
  let timerAt = 0;
  let guard = false;
  let quarantined = false;
  let recovery = '';
  let fallbackAt = 0;
  let localStatus = null;
  let transport = 'headless';
  let note = '';
  // With a Link that covers accounts one at a time, each Discord account is
  // published either here or by Link, never both. handed: their headless
  // sessions are deleted and Link may publish them. reclaiming: taken back from
  // Link; they stay off headless until Link confirms it cleared them.
  let accountHandoff = false;
  let covered = [];
  const handed = new Set();
  const reclaiming = new Set();
  const enqueue = operation => (queue = queue.catch(() => {}).then(operation));
  const saveGuard = () => storage.set({ [LINK_PUBLISHER_KEY]: { guarded: guard, recordedAt: now() } });

  async function initialize() {
    if (!initialization) initialization = (async () => {
      await Promise.all([client.initialize(), headless.initialize()]);
      const saved = (await storage.get(LINK_PUBLISHER_KEY))[LINK_PUBLISHER_KEY];
      if (saved?.guarded) {
        // Worker death loses the monotonic clock and may lose a response. A
        // full window after wake prevents wall-clock changes shortening it.
        guard = true; quarantined = true; fallbackAt = monotonic() + FALLBACK_MS;
        recovery = 'startup'; transport = 'waiting';
      }
      schedulePoll();
    })().catch(error => { initialization = null; throw error; });
    return initialization;
  }

  function schedulePoll() {
    if (!client.ready() && !guard) { if (timer) cancel(timer); timer = 0; return; }
    const remaining = quarantined ? Math.max(1, fallbackAt - monotonic()) : POLL_MS;
    const delay = Math.min(POLL_MS, remaining);
    if (timer && timerAt <= monotonic() + delay) return;
    if (timer) cancel(timer);
    timerAt = monotonic() + delay;
    timer = schedule(() => { timer = 0; void refresh().catch(() => {}); }, delay);
  }

  async function armGuard() {
    guard = true;
    await saveGuard(); // Survive worker termination before a response.
  }

  async function clearGuard() {
    cancelDesktopUpdate();
    cancelStatusCheck();
    lease = null; guard = false; quarantined = false; fallbackAt = 0; localStatus = null;
    recovery = '';
    // Link released every account, or the fallback wait is over: all of them
    // can share through headless sessions again.
    accountHandoff = false; covered = []; handed.clear(); reclaiming.clear();
    headless.takeBack?.();
    await saveGuard();
  }

  async function quarantine(error) {
    cancelDesktopUpdate();
    cancelStatusCheck();
    // Handed accounts stay off headless until the grace period ends; the others keep sharing.
    covered = [];
    lease = null; transport = 'waiting'; quarantined = true; guard = true;
    recovery = 'connection-lost';
    // Called AFTER the request has completed or its bounded timeout fired.
    fallbackAt = monotonic() + FALLBACK_MS;
    note = error?.message || 'The local Discord connection was interrupted.';
    await saveGuard();
  }

  async function release() {
    cancelDesktopUpdate();
    cancelStatusCheck();
    if (!lease) return false;
    const id = lease.leaseId;
    try {
      await client.request(`/v1/presence/lease/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await clearGuard();
      return true;
    } catch (error) {
      if (error.code === 'lease_lost') { await clearGuard(); return true; }
      await quarantine(error);
      return false;
    }
  }

  function cancelDesktopUpdate() {
    if (updateTimer) cancel(updateTimer);
    updateTimer = 0;
    pendingDesktop = null;
  }

  function deferDesktop(intent, applicationId, options) {
    pendingDesktop = { intent, applicationId, options };
    if (!updateTimer) updateTimer = schedule(() => {
      updateTimer = 0;
      void enqueue(async () => {
        const next = pendingDesktop;
        pendingDesktop = null;
        if (next) await route(next.intent, next.applicationId, next.options);
      }).catch(() => {});
    }, Math.max(1, lastChangeAt + UPDATE_MS - monotonic()));
  }

  function cancelStatusCheck() {
    if (statusTimer) cancel(statusTimer);
    statusTimer = 0;
  }

  // The accounts to show this activity on, and those Link must leave alone
  // because they are, or may still be, published here.
  function accountLists() {
    const lists = headless.accountLists?.() || {};
    const wanted = discordIds(lists.wanted);
    return { accounts: wanted.slice(0, MAX_ACCOUNTS),
      headlessAccounts: discordIds([...wanted, ...discordIds(lists.sessions), ...reclaiming]).filter(id => !handed.has(id)).slice(0, MAX_ACCOUNTS) };
  }

  // Before a request: hand over the accounts Link offers, after deleting their
  // headless sessions, and mark accounts Link stopped covering for a claim.
  // Returns whether the lists sent to Link change.
  async function prepareAccounts() {
    const coveredIds = new Set(covered.map(account => account.id));
    let changed = false;
    for (const id of handed) {
      if (!coveredIds.has(id)) { handed.delete(id); reclaiming.add(id); changed = true; }
    }
    const offered = covered.filter(account => account.state === 'blocked' && !handed.has(account.id)).map(account => account.id);
    if (offered.length) {
      // A deletion Discord cannot confirm leaves that account headless and blocked.
      const released = await Promise.resolve(headless.handOver(offered)).catch(() => []);
      for (const id of released) {
        if (coveredIds.has(id) && !handed.has(id)) { handed.add(id); reclaiming.delete(id); changed = true; }
      }
    }
    return changed;
  }

  // Link acknowledged a request listing the reclaimed accounts as headless, so
  // it has cleared them: they can share here again. Returns those accounts.
  function settleAccounts(response) {
    covered = coveredAccounts(response);
    const claimed = [...reclaiming];
    reclaiming.clear();
    return claimed.length ? headless.takeBack?.(claimed) || [] : [];
  }

  // Send changed lists at once, without a presence update or a new sequence.
  async function claimAccounts() {
    const renewed = await client.request('/v1/presence/lease', { method: 'POST', timeoutMs: LEASE_TIMEOUT_MS,
      body: { leaseId: lease.leaseId, ...accountLists() } });
    if (renewed?.leaseId !== lease.leaseId) throw new LinkError('incompatible');
    lease = renewed;
    return settleAccounts(renewed);
  }

  // Accounts Link does not cover keep their own sessions. The headless publisher
  // has its own write queue, so a slow Discord request never delays a heartbeat.
  function syncHeadless(intent, applicationId, options) {
    void Promise.resolve(headless.publish(intent, applicationId, options)).catch(() => {});
  }

  function scheduleStatusCheck() {
    if (statusTimer || !lease || transport !== 'local' || !lastDesktopHadIntent || localStatus?.published) return;
    const expectedLease = lease.leaseId;
    statusTimer = schedule(() => {
      statusTimer = 0;
      void enqueue(async () => {
        if (lease?.leaseId !== expectedLease || transport !== 'local') return;
        try {
          // Acceptance precedes Link's asynchronous RPC publish. Read status
          // without another PUT, which would mark the activity pending again.
          localStatus = await client.request('/v1/status');
          if (!localStatus?.discordConnected) {
            note = 'Desktop Discord disconnected. Using the headless connection.';
            if (await release()) {
              const current = await hooks.currentPresence?.();
              if (current) await route(current.intent, current.applicationId);
            }
          } else scheduleStatusCheck();
        } catch (error) { await quarantine(error); }
        schedulePoll();
      }).catch(() => {});
    }, STATUS_MS);
  }

  function status() {
    const fallback = headless.status();
    const link = client.status();
    const remaining = quarantined ? Math.max(0, Math.ceil((fallbackAt - monotonic()) / 1000)) : 0;
    const delivery = transport === 'local'
      ? { ...fallback, id: 'chudpresence-link', state: !lastDesktopHadIntent ? 'connected' : localStatus?.published ? 'active' : 'accepted',
          available: localStatus?.discordConnected === true, authenticated: true,
          message: !lastDesktopHadIntent ? 'Connected through ChudPresence Link. No activity to share.'
            : localStatus?.published ? 'Sharing through local Discord with ChudPresence Link.' : 'Local Discord accepted the activity; waiting for publication.' }
      : transport === 'waiting'
        ? { ...fallback, id: 'chudpresence-link', state: recovery === 'startup' ? 'startup-wait' : 'fallback-wait', available: false,
            message: recovery === 'startup' ? `Waiting for the previous local session to clear safely. ${remaining}s remaining.`
              : `Local Discord disconnected. Resuming presence in ${remaining}s.` }
        : transport === 'idle'
          ? { ...fallback, id: 'chudpresence-link', state: 'waiting-for-activity', available: false,
              message: 'Connected to Link. Local Discord starts when there is activity to share.' }
          : fallback;
    // accounts: the local Discord accounts Link covers for this lease. blocked
    // ones are still being handed over and keep their headless sessions.
    return { ...delivery, headlessAuthenticated: fallback.authenticated === true,
      link: { ...link, transport, recovery, fallbackSeconds: remaining, publishingMessage: note,
        hasPresence: transport === 'local' && lastDesktopHadIntent,
        discordConnected: localStatus?.discordConnected === true, published: localStatus?.published === true,
        accountHandoff, accounts: transport === 'local' ? covered.map(account => ({ ...account })) : [] } };
  }

  async function route(intent, applicationId, options = {}) {
    if (quarantined) {
      if (monotonic() < fallbackAt) {
        transport = 'waiting';
        // Accounts never handed to Link keep sharing; handed ones wait out the grace period.
        if (accountHandoff) syncHeadless(intent, applicationId, options);
        return status();
      }
      await clearGuard();
    }
    if (lease && (!client.ready() || !client.status().connected)) {
      await quarantine(new LinkError());
      return status();
    }
    if (client.ready() && client.status().connected && (intent || lease) && (lease || monotonic() >= acquireAfter)) {
      if (!lease) {
        const perAccount = client.supports?.(LINK_ACCOUNTS_CAPABILITY) === true && typeof headless.handOver === 'function';
        // Nothing is handed over yet, and Link publishes nothing before the first update, so
        // after a lost reservation every account keeps sharing here while the guard waits.
        accountHandoff = perAccount;
        const lists = perAccount ? accountLists() : {};
        try {
          await armGuard();
          const acquired = await client.request('/v1/presence/lease', { method: 'POST', timeoutMs: LEASE_TIMEOUT_MS, body: lists });
          if (!acquired?.leaseId || acquired.heartbeatSeconds !== 10 || acquired.fallbackGraceSeconds !== 5) throw new LinkError('incompatible');
          lease = acquired; sequence = 0; lastDesktopShown = undefined;
          covered = perAccount ? coveredAccounts(acquired) : [];
        } catch (error) {
          // Not an outage: Link is fine, but none of these accounts is open in Discord on this PC.
          note = perAccount && error.code === 'discord_unavailable' && lists.accounts?.length
            ? `${lists.accounts.length === 1 ? 'Your Discord account is' : 'Your Discord accounts are'} not open in Discord on this PC, so ${lists.accounts.length === 1 ? 'it shares' : 'they share'} directly.`
            : error.message;
          if (['discord_unavailable', 'publisher_busy', 'unauthorized', 'identity_changed', 'origin_denied',
            'desktop_browser_only', 'local_network_only', 'rate_limited'].includes(error.code)) {
            await clearGuard();
            acquireAfter = monotonic() + POLL_MS;
          }
          else { await quarantine(error); return status(); }
        }
        // An older Link takes every account at once: all headless publishing stops first.
        if (lease && !accountHandoff) {
          try {
            // Cleanup errors must prevent desktop publication. Cancellation
            // covers queued headless writes, retries, and renewal as well.
            await headless.suspend();
          } catch {
            note = 'Headless cleanup could not finish. Keeping the headless connection.';
            if (!await release()) return status();
          }
        }
      }
      if (lease) {
        try {
          // Hand over each account Link offers once its headless session is
          // deleted; the next request tells Link it may publish there.
          const changed = accountHandoff && await prepareAccounts();
          if (accountHandoff) syncHeadless(intent, applicationId, options);
          const shown = desktopIntent(intent);
          const repeat = sameDesktop(shown, lastDesktopShown);
          // Only changes are spaced out, as in the headless publisher. A repeat of
          // what Link shows just renews the lease, so the Activity's regular
          // reports never hold back the next song. A clear is never held.
          if (repeat ? monotonic() - lastDesktopAt < UPDATE_MS : intent && monotonic() - lastChangeAt < UPDATE_MS) {
            if (repeat) cancelDesktopUpdate();
            else deferDesktop(intent, applicationId, options);
            // Account moves do not wait for the deferred presence update.
            if (changed && (await claimAccounts()).length) syncHeadless(intent, applicationId, options);
            return status();
          }
          cancelDesktopUpdate();
          cancelStatusCheck();
          await armGuard();
          const renewed = await client.request('/v1/presence', { method: 'PUT', keepalive: options.closing === true,
            body: { leaseId: lease.leaseId, sequence: sequence++, intent: shown, ...(accountHandoff ? accountLists() : {}) } });
          if (renewed?.leaseId !== lease.leaseId) throw new LinkError('incompatible');
          lease = renewed;
          lastDesktopAt = monotonic();
          if (!repeat) lastChangeAt = lastDesktopAt;
          lastDesktopShown = shown;
          lastDesktopHadIntent = Boolean(intent);
          if (accountHandoff) {
            const returned = settleAccounts(renewed);
            // Discord apps opened, closed, or switched accounts: move them now.
            if (await prepareAccounts()) returned.push(...await claimAccounts());
            if (returned.length) syncHeadless(intent, applicationId, options);
          }
          localStatus = await client.request('/v1/status');
          if (!localStatus?.discordConnected) {
            note = 'Desktop Discord disconnected. Using the headless connection.';
            if (!await release()) return status();
          } else {
            transport = 'local'; note = '';
            scheduleStatusCheck();
            return status();
          }
        } catch (error) {
          if (error.code === 'lease_lost') await clearGuard();
          else if (accountHandoff && error.code === 'discord_unavailable') {
            // None of the chosen accounts is open locally now. Releasing clears
            // Link's accounts before they all share through headless sessions.
            note = error.message;
            if (!await release()) return status();
          } else { await quarantine(error); return status(); }
        }
      }
    }
    const fallback = await headless.publish(intent, applicationId, options);
    transport = !intent && client.ready() && client.status().connected && fallback?.state !== 'error' ? 'idle' : 'headless';
    if (fallback?.state === 'error') note = fallback.message;
    if (transport === 'idle') note = '';
    return status();
  }

  async function refreshPass() {
    await initialize();
    const hadLease = Boolean(lease || guard);
    // Heartbeat before settings I/O so a slow sync cannot consume the lease.
    if (hadLease) {
      const current = await hooks.currentPresence?.();
      if (current) await route(current.intent, current.applicationId);
    }
    try { await client.sync(); } catch (error) { note = error.message; }
    if (!hadLease) {
      const current = await hooks.currentPresence?.();
      if (current) await route(current.intent, current.applicationId);
    } else if (lease && !client.status().connected) await quarantine(new LinkError());
    schedulePoll();
    return status();
  }

  function refresh() { return enqueue(refreshPass); }

  return Object.freeze({
    initialize, status, refresh,
    configure(value) { hooks = value; client.configure(value); },
    async publish(intent, applicationId, options) {
      return enqueue(async () => {
        await initialize();
        const result = await route(intent, applicationId, options);
        schedulePoll();
        return result;
      });
    },
    async renew() {
      return enqueue(async () => {
        await initialize();
        if (lease || guard || client.ready()) return refreshPass();
        await headless.renew();
        return status();
      });
    },
    // Interactive OAuth can take minutes. Headless has its own write queue;
    // account controls must not block the active desktop lease's heartbeat.
    async connect() { await initialize(); await headless.connect(); return status(); },
    async disconnect() { await initialize(); await headless.disconnect(); return status(); },
    // Accounts handed to Link have no headless session, so changing accounts
    // cannot publish over local presence. The background republishes after a
    // switch, which sends Link the new account list.
    async switchAccount(accountId) { await initialize(); await headless.switchAccount(accountId); return status(); },
    async removeAccount(accountId) { await initialize(); await headless.removeAccount(accountId); return status(); },
    setup: () => headless.getSetup(),
    refreshProfile: () => headless.refreshProfile?.(),
    // Mirroring follows headless.publish and headless.suspend. With an account
    // handoff, Link also needs the new account list, so it is sent at once.
    setPublishToAllAccounts(value) {
      const result = headless.setPublishToAllAccounts?.(value);
      if (accountHandoff && lease) void Promise.resolve(result).then(() => refresh()).catch(() => {});
      return result;
    },
    editPreference: (...args) => client.editPreference(...args),
    inventoryChanged: () => client.inventoryChanged(),
    async pair(value) {
      return enqueue(async () => {
        await initialize();
        if (lease && !await release()) throw new Error('Wait for the previous local presence to clear before pairing again.');
        await client.pair(value);
        return refreshPass();
      });
    },
    async unpair() {
      return enqueue(async () => {
        await initialize();
        if (lease) await release();
        const result = await client.unpair();
        if (result.revoked) await clearGuard();
        const current = await hooks.currentPresence?.();
        if (current) await route(current.intent, current.applicationId);
        schedulePoll();
        return status();
      });
    },
    async setSync(value) {
      return enqueue(async () => { await initialize(); await client.setSync(value); return status(); });
    },
  });
}

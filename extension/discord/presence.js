import {
  authorize,
  DiscordRateLimitError,
  discordRequest,
  ensureAccountReady,
  getAccessToken,
  getActiveAccountId,
  getAuthState,
  getClientId,
  getRedirectUrl,
  hasAccount,
  initializeAuth,
  isRequestRejected,
  refreshAccountProfile,
  removeSavedAccount,
  revokeAuthorization,
  setActiveAccount,
} from './auth.js';
import { buildHeadlessActivity } from './activity-builder.js';
import { armShutdownCleanup, disarmShutdownCleanup, onShutdownCleanup } from './shutdown-cleanup.js';
import { createMirrorPublisher } from './mirror.js';

const SESSION_STORAGE_KEY = 'discordHeadlessSession';
const LAST_INTENT_STORAGE_KEY = 'discordLastIntent';
const CLEANUP_DIAGNOSTIC_STORAGE_KEY = 'discordCleanupDiagnostic';
export const RENEW_ALARM = 'discord-presence-renew';
// Changes are sent at once, then coalesced: at most one write per interval.
const MIN_UPDATE_INTERVAL_MS = 4_200;
// Discord already shows an unchanged presence, so it is written again only this
// often, to keep its session fresh. A change to the details, artwork, or other
// fields, or to the timestamps by 3 seconds or more, is still sent at once.
const UNCHANGED_REFRESH_MS = 5 * 60_000;
// After a failed update (not a rate limit), wait before trying again, doubling
// with each consecutive failure. Reports in the meantime only replace the
// presence that the retry will send.
const FIRST_FAILURE_RETRY_MS = 5_000;
const MAX_FAILURE_RETRY_MS = 5 * 60_000;

let sessionToken = '';
let lastIntent = null;
let lastApplicationId = '';
let lastActivityIdentity = '';
let lastSentAt = 0;
// Every attempt counts toward the minimum interval, including failed ones.
let lastAttemptAt = 0;
let rateLimitUntil = 0;
let failureCount = 0;
let failureUntil = 0;
let failureMessage = '';
// The presence Discord last refused. A different presence need not wait out the backoff.
let rejectedIdentity = '';
let retryTimer = 0;
let scheduledRetryAt = 0;
let pendingIntent = null;
let pendingApplicationId = '';
let updateTimer = 0;
let scheduledUpdateAt = 0;
let pendingUpdate = null;
let pendingUpdateApplicationId = '';
let pendingUpdateGeneration = 0;
let pendingIntentGeneration = 0;
let intentGeneration = 0;
let retryGeneration = 0;
let initialized = false;
let initializationPromise = null;
let writeQueue = Promise.resolve();
let shutdownCleanup = { state: 'not-armed', reason: '' };
let lastCleanupAttempt = null;
let disconnectWarning = '';
// Shown with the account list until the next account change.
let accountNotice = '';
// Accounts ChudPresence Link publishes to through local Discord. Each one's
// session here is deleted before it is handed over, and nothing writes to it
// again until Link gives it back, so no account shows the activity twice.
const localAccounts = new Set();
let currentStatus = {
  id: 'discord-headless',
  available: false,
  state: 'starting',
  message: 'Starting the experimental Discord transport…',
};

function recordCleanupAttempt(state, source = 'worker', httpStatus = null) {
  lastCleanupAttempt = {
    state, source, timestamp: Date.now(),
    httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
  };
  // Diagnostics must never delay or prevent the request during shutdown.
  void chrome.storage.local.set({ [CLEANUP_DIAGNOSTIC_STORAGE_KEY]: lastCleanupAttempt }).catch(() => {});
}

onShutdownCleanup(({ state, httpStatus }) => recordCleanupAttempt(state, 'document', httpStatus));

// Experimental "publish to all accounts": the other saved accounts mirror the
// active account. Without an active account nothing is mirrored.
const mirror = createMirrorPublisher({
  request: discordRequest,
  storage: {
    get: keys => chrome.storage.local.get(keys),
    set: values => chrome.storage.local.set(values),
    remove: keys => chrome.storage.local.remove(keys),
  },
  targets() {
    const state = getAuthState();
    return state.authenticated
      ? state.accounts.filter(account => !account.active && !account.reconnectRequired && !localAccounts.has(account.id)).map(account => account.id) : [];
  },
  hasAccount,
  applicationId: getClientId,
  // Targets come from the saved accounts, so they must be loaded first.
  ready: initializeAuth,
  // Each mirrored account gets its own browser-close request, keyed apart from
  // the active account's, which this publisher keeps arming as before.
  getAccessToken,
  armShutdownCleanup,
  disarmShutdownCleanup,
});

function setStatus(state, message, available = false) {
  currentStatus = {
    id: 'discord-headless',
    available,
    state,
    message,
    ...getAuthState(),
    notice: accountNotice,
    shutdownCleanup,
    lastCleanupAttempt,
  };
  return currentStatus;
}

/** Refresh the saved-account list without changing the delivery state. */
function syncAccountStatus() {
  currentStatus = { ...currentStatus, ...getAuthState(), notice: accountNotice };
  return currentStatus;
}

/** Pick up the active account's current username and avatar without delaying presence. */
function refreshActiveProfile() {
  const accountId = getActiveAccountId();
  if (!accountId) return;
  refreshAccountProfile(accountId).then((changed) => {
    if (changed) syncAccountStatus();
  }).catch(() => {});
}

function refreshIdleStatus() {
  const authState = getAuthState();
  if (!authState.configured) {
    return setStatus('configuration-required', 'Discord connection is unavailable in this build.', false);
  }
  if (!authState.authenticated) {
    if (authState.accounts?.some(account => account.active && account.reconnectRequired)) {
      return setStatus('disconnected', 'Reconnect your Discord account to resume sharing.', false);
    }
    return setStatus('disconnected', disconnectWarning || (authState.accounts?.length
      ? 'Choose a Discord account to start sharing your activity.'
      : 'Connect Discord to start sharing your activity.'), false);
  }
  return setStatus('connected', `Connected as ${authState.user?.username || 'Discord user'}.`, true);
}

function clearPendingRetry() {
  // Timer callbacks may already be waiting behind an in-flight Discord write.
  // Clearing their handles alone cannot cancel those queued operations.
  retryGeneration += 1;
  if (updateTimer) clearTimeout(updateTimer);
  updateTimer = 0;
  scheduledUpdateAt = 0;
  pendingUpdate = null;
  pendingUpdateApplicationId = '';
  pendingIntent = null;
  pendingApplicationId = '';
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = 0;
  scheduledRetryAt = 0;
}

// Discord limits belong to the account: the next account starts without a wait.
function resetBackoff() {
  rateLimitUntil = 0;
  failureCount = 0;
  failureUntil = 0;
  failureMessage = '';
  rejectedIdentity = '';
  lastAttemptAt = 0;
}

function enqueueScheduledUpdate(intent, applicationId, force, generation) {
  const retry = retryGeneration;
  const isCurrent = () => generation === intentGeneration && retry === retryGeneration;
  if (!isCurrent() || !getAuthState().authenticated) return;
  enqueue(() => isCurrent() ? updateSession(intent, applicationId, force, generation) : currentStatus)
    .then((result) => { if (isCurrent()) currentStatus = result; })
    .catch((error) => {
      // Internal session replacement also cancels retry handles. Its failures
      // still belong to this desired intent and must retain normal recovery.
      currentStatus = handleDeliveryError(error, intent, applicationId, generation);
    });
}

function scheduleUpdate(intent, applicationId, delayMs, generation) {
  pendingUpdate = intent;
  pendingUpdateApplicationId = applicationId || '';
  pendingUpdateGeneration = generation;
  const updateAt = Date.now() + delayMs;
  if (updateTimer && scheduledUpdateAt <= updateAt) return;
  if (updateTimer) clearTimeout(updateTimer);
  scheduledUpdateAt = updateAt;
  updateTimer = setTimeout(() => {
    updateTimer = 0;
    scheduledUpdateAt = 0;
    const next = pendingUpdate;
    const nextApplicationId = pendingUpdateApplicationId;
    const generation = pendingUpdateGeneration;
    // Retain the desired intent while its callback waits in the write queue;
    // a renewal ahead of it must see the same latest correction.
    if (next) enqueueScheduledUpdate(next, nextApplicationId, false, generation);
  }, delayMs);
}

function timingChanged(intent) {
  return ['start', 'end'].some((field) => {
    const previous = lastIntent?.timestamps?.[field];
    const next = intent.timestamps?.[field];
    return (previous == null) !== (next == null) ||
      (previous != null && next != null && Math.abs(next - previous) >= 3);
  });
}

function retryDelayMessage(delayMs) {
  return `${Math.max(1, Math.ceil(delayMs / 1_000))} seconds`;
}

// One timer retries the newest waiting presence once Discord's retry-after and
// any failure backoff have both passed.
function scheduleRetry() {
  if (!pendingIntent) return;
  const retryAt = Math.max(rateLimitUntil, failureUntil);
  if (retryTimer && scheduledRetryAt >= retryAt) return;
  if (retryTimer) clearTimeout(retryTimer);

  scheduledRetryAt = retryAt;
  retryTimer = setTimeout(() => {
    retryTimer = 0;
    scheduledRetryAt = 0;
    if (!pendingIntent || !getAuthState().authenticated) return;

    const intent = pendingIntent;
    const applicationId = pendingApplicationId;
    enqueueScheduledUpdate(intent, applicationId, true, pendingIntentGeneration);
  }, Math.max(0, retryAt - Date.now()));
}

// Keep the newest presence for the retry instead of sending it now.
function deferUntilRetry(intent, applicationId, generation) {
  pendingIntent = intent;
  pendingApplicationId = applicationId || '';
  pendingIntentGeneration = generation;
  scheduleRetry();
  return retryStatus();
}

function retryStatus() {
  const now = Date.now();
  const delay = retryDelayMessage(Math.max(rateLimitUntil, failureUntil) - now);
  if (rateLimitUntil > now) {
    return setStatus('rate-limited', `Discord is rate limiting presence updates. Retrying in ${delay}.`, false);
  }
  return setStatus('error', `${failureMessage} Retrying in ${delay}.`, false);
}

function recordFailure(error, intent, applicationId) {
  failureCount += 1;
  failureUntil = Date.now() + Math.min(MAX_FAILURE_RETRY_MS, FIRST_FAILURE_RETRY_MS * 2 ** Math.min(failureCount - 1, 16));
  const message = String(error?.message || 'Discord presence update failed.');
  failureMessage = /[.!?]$/.test(message) ? message : `${message}.`;
  const activity = isRequestRejected(error) ? buildHeadlessActivity(intent, applicationId || getClientId()) : null;
  rejectedIdentity = activityIdentity(activity);
}

function handleDeliveryError(error, intent, applicationId, generation = intentGeneration) {
  if (!getAuthState().authenticated) return refreshIdleStatus();
  const rateLimited = error instanceof DiscordRateLimitError;
  if (rateLimited) rateLimitUntil = Math.max(rateLimitUntil, Date.now() + error.retryAfterMs);
  // Failed updates back off. A failed clear is retried by the next clear or renewal.
  else if (intent) recordFailure(error, intent, applicationId);
  if (generation !== intentGeneration) return currentStatus;
  if (!intent && !rateLimited) return setStatus('error', error.message || 'Discord presence update failed.', false);
  return deferUntilRetry(intent, applicationId, generation);
}

function activityIdentity(activity) {
  if (!activity) return '';
  const { timestamps, ...stable } = activity;
  void timestamps;
  return JSON.stringify(stable);
}

async function saveSession() {
  if (sessionToken) await chrome.storage.local.set({ [SESSION_STORAGE_KEY]: sessionToken });
  else await chrome.storage.local.remove(SESSION_STORAGE_KEY);
}

async function saveLastIntent() {
  if (lastIntent) {
    await chrome.storage.session.set({
      [LAST_INTENT_STORAGE_KEY]: { intent: lastIntent, applicationId: lastApplicationId },
    });
  }
  else await chrome.storage.session.remove(LAST_INTENT_STORAGE_KEY);
}

async function armCurrentShutdownCleanup() {
  if (!sessionToken || !getAuthState().authenticated) return false;
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch {
    shutdownCleanup = { state: 'unavailable', reason: 'authentication' };
    return false;
  }
  try {
    const result = await armShutdownCleanup(accessToken, sessionToken);
    shutdownCleanup = {
      state: !result.armed ? 'unavailable' : result.deferred ? 'deferred' : 'exit-fallback',
      reason: result.reason,
    };
    return result.armed;
  } catch {
    shutdownCleanup = { state: 'unavailable', reason: 'document' };
    return false;
  }
}

async function updateSession(intent, applicationId, force = false, generation = intentGeneration) {
  if (!getAuthState().authenticated) return refreshIdleStatus();
  // Link publishes to the active account through local Discord.
  if (localAccounts.has(getActiveAccountId())) return refreshIdleStatus();
  const now = Date.now();
  const activity = buildHeadlessActivity(intent, applicationId || getClientId());
  const identity = activityIdentity(activity);
  // Discord already shows this presence and its session was written recently,
  // so another write would change nothing. Corrections still waiting for an
  // older presence no longer apply. Renewals and retries (force) still write.
  if (!force && activity && identity === lastActivityIdentity && !timingChanged(intent) &&
      now - lastSentAt < UNCHANGED_REFRESH_MS) {
    clearPendingRetry();
    return setStatus('active', `Sharing activity as ${getAuthState().user?.username || 'your Discord account'}.`, true);
  }
  if (rateLimitUntil > now) {
    throw new DiscordRateLimitError(rateLimitUntil - now);
  }
  if (!activity) return clearSession();
  // After a failure, wait out the backoff. If Discord refused the presence
  // itself, a changed one (the next song or episode) may succeed, so it goes
  // now, still spaced by the minimum interval from the last attempt.
  if (!force && failureUntil > now && !(rejectedIdentity && identity !== rejectedIdentity)) {
    return deferUntilRetry(intent, applicationId, generation);
  }

  const remaining = MIN_UPDATE_INTERVAL_MS - (now - Math.max(lastSentAt, lastAttemptAt));
  if (!force && remaining > 0) {
    // Keep the latest correction even if a background tab has no further events.
    scheduleUpdate(intent, applicationId, remaining, generation);
    return currentStatus;
  }

  const body = { activities: [activity] };
  if (sessionToken) body.token = sessionToken;
  let result;
  lastAttemptAt = Date.now();
  try {
    result = await discordRequest('/users/@me/headless-sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (!body.token || error instanceof DiscordRateLimitError) throw error;
    // An update error does not prove the existing session is gone. Delete it
    // successfully before creating a replacement that would lose its token.
    await clearSession();
    lastAttemptAt = Date.now();
    result = await discordRequest('/users/@me/headless-sessions', {
      method: 'POST',
      body: JSON.stringify({ activities: [activity] }),
    });
  }

  sessionToken = result?.token || sessionToken;
  lastIntent = intent;
  lastApplicationId = applicationId || '';
  lastActivityIdentity = identity;
  lastSentAt = Date.now();
  failureCount = 0;
  failureUntil = 0;
  failureMessage = '';
  rejectedIdentity = '';
  clearPendingRetry();
  await Promise.all([saveSession(), saveLastIntent()]);
  await armCurrentShutdownCleanup().catch(() => false);
  return setStatus('active', `Sharing activity as ${getAuthState().user?.username || 'your Discord account'}.`, true);
}

async function clearSession({ keepalive = false } = {}) {
  clearPendingRetry();
  if (!sessionToken && !lastIntent && !lastActivityIdentity) {
    await disarmShutdownCleanup().catch(() => {});
    return refreshIdleStatus();
  }
  lastIntent = null;
  lastApplicationId = '';
  lastActivityIdentity = '';
  lastSentAt = 0;
  const token = sessionToken;
  if (token) recordCleanupAttempt('started');
  // Start the network request before waiting on storage: browser-close
  // callbacks may have only a short time left in their initiating context.
  const deletion = !token ? Promise.resolve() : !getAuthState().authenticated
    ? Promise.reject(new Error('Connect Discord to finish deleting the previous presence session.'))
    : discordRequest('/users/@me/headless-sessions/delete', {
      method: 'POST',
      // keepalive lets this request outlive the context that started it. It is
      // deliberately limited to cleanup: normal presence writes should not.
      // It does not survive a Firefox quit, which is why Firefox clears from a
      // closing page's beforeunload instead (see DOCUMENT_UNLOAD_HOLD_MS).
      keepalive,
      body: JSON.stringify({ token }),
    });
  const confirmedDeletion = deletion.then(() => {
    if (token) recordCleanupAttempt('confirmed');
  }, (error) => {
    if (token) recordCleanupAttempt('failed', 'worker', error?.status);
    throw error;
  });
  await Promise.all([confirmedDeletion, saveLastIntent()]);
  if (token) {
    // Keep the token persisted and shutdown cleanup armed until Discord
    // confirms deletion, so a failed request can be retried after a restart.
    sessionToken = '';
    await saveSession();
  }
  await disarmShutdownCleanup().catch(() => {});
  shutdownCleanup = { state: 'not-armed', reason: '' };
  return refreshIdleStatus();
}

// Forget a session that could not be deleted. Without renewals it expires on
// Discord's side; its token cannot be used once its account is no longer active.
async function abandonSession() {
  sessionToken = '';
  lastIntent = null;
  lastApplicationId = '';
  lastActivityIdentity = '';
  lastSentAt = 0;
  await Promise.all([saveSession(), saveLastIntent()]);
  await disarmShutdownCleanup().catch(() => {});
  shutdownCleanup = { state: 'not-armed', reason: '' };
}

async function disconnectActive() {
  let cleanupFailed = false;
  try {
    await clearSession();
  } catch {
    cleanupFailed = true;
  }
  // Keep revocation in the same queue as presence writes. Otherwise a
  // concurrent publish can create a session with credentials about to go.
  await revokeAuthorization();
  // With no active account, the other accounts stop mirroring it.
  void mirror.syncAll();
  clearPendingRetry();
  resetBackoff();
  // An explicit disconnect is also the recovery path for broken auth.
  // Unlike routine presence clearing, it must not depend on remote cleanup.
  if (cleanupFailed) await abandonSession();
  accountNotice = '';
  disconnectWarning = cleanupFailed
    ? 'Disconnected from Discord. The last activity could not be removed and may remain visible until its session expires. You can connect again.'
    : '';
  return refreshIdleStatus();
}

// Runs in the write queue: the previous account's session is deleted (or
// abandoned) before any presence can be written with the next account.
async function activateAccount(accountId) {
  if (!hasAccount(accountId)) throw new Error('That Discord account is no longer saved. Add it again.');
  if (accountId === getActiveAccountId()) {
    disconnectWarning = '';
    return refreshIdleStatus();
  }
  const previous = getAuthState();
  let cleanupFailed = false;
  if (previous.authenticated) {
    try {
      await clearSession();
    } catch {
      cleanupFailed = true;
    }
  }
  if (cleanupFailed || !previous.authenticated) await abandonSession();
  clearPendingRetry();
  resetBackoff();
  await setActiveAccount(accountId);
  // Once it is active the account is no longer a mirror target; delete its
  // mirrored session before the main publisher creates one for it.
  await mirror.release(accountId);
  disconnectWarning = '';
  accountNotice = cleanupFailed
    ? `The last activity on ${previous.user?.username || 'your previous account'} could not be removed and may stay visible until its Discord session expires.`
    : '';
  refreshActiveProfile();
  return refreshIdleStatus();
}

function enqueue(operation) {
  writeQueue = writeQueue.catch(() => {}).then(operation);
  return writeQueue;
}

async function loadPersistedSession() {
  await initializeAuth();
  await mirror.initialize();
  const stored = await chrome.storage.local.get([SESSION_STORAGE_KEY, CLEANUP_DIAGNOSTIC_STORAGE_KEY]);
  const transient = await chrome.storage.session.get(LAST_INTENT_STORAGE_KEY);
  sessionToken = String(stored[SESSION_STORAGE_KEY] || '');
  const savedCleanup = stored[CLEANUP_DIAGNOSTIC_STORAGE_KEY];
  if (savedCleanup && ['started', 'confirmed', 'failed'].includes(savedCleanup.state)) {
    lastCleanupAttempt = {
      state: savedCleanup.state,
      source: savedCleanup.source === 'document' ? 'document' : 'worker',
      timestamp: Number(savedCleanup.timestamp) || 0,
      httpStatus: Number.isInteger(savedCleanup.httpStatus) ? savedCleanup.httpStatus : null,
    };
  }
  const savedPresence = transient[LAST_INTENT_STORAGE_KEY] || null;
  if (savedPresence?.intent) {
    lastIntent = savedPresence.intent;
    lastApplicationId = String(savedPresence.applicationId || '');
  } else {
    // Migrate the pre-service-profile session shape.
    lastIntent = savedPresence;
    lastApplicationId = '';
  }
  await chrome.alarms.create(RENEW_ALARM, { periodInMinutes: 10 });
  await armCurrentShutdownCleanup().catch(() => false);
  initialized = true;
  return refreshIdleStatus();
}

export const discordPresence = Object.freeze({
  async initialize() {
    if (initializationPromise) return initializationPromise;
    if (initialized) return currentStatus;
    initializationPromise = loadPersistedSession().finally(() => {
      initializationPromise = null;
    });
    return initializationPromise;
  },

  status() {
    // Scheduled renewal can change authorization independently of presence writes.
    const auth = getAuthState();
    const expired = auth.accounts?.some(account => account.active && account.reconnectRequired);
    return { ...currentStatus, ...auth, shutdownCleanup, lastCleanupAttempt, mirror: mirror.status(),
      ...(expired && currentStatus.state !== 'connecting' ? {
        state: 'disconnected', available: false, message: 'Reconnect your Discord account to resume sharing.',
      } : {}) };
  },

  // A scheduled token rotation can happen between presence writes. Keep
  // browser-close requests current without publishing the activity again.
  refreshShutdownCleanup(accountId) {
    if (!initialized) return;
    return enqueue(() => accountId === getActiveAccountId()
      ? armCurrentShutdownCleanup() : mirror.refreshShutdownCleanup(accountId));
  },

  async suspend() {
    intentGeneration += 1;
    clearPendingRetry();
    await this.initialize();
    // Experimental mirroring is best effort and never holds up a Link handoff.
    void mirror.suspend();
    // Handoff must observe cleanup failures. Ordinary publish(null) instead
    // returns an error status and retains its token for later recovery.
    return enqueue(() => clearSession());
  },

  /** Sign in to a Discord account, save it, and make it the active account. */
  async connect() {
    await this.initialize();
    // While another account is added, the active account keeps its delivery state.
    if (!getAuthState().authenticated) setStatus('connecting', 'Finish signing in to Discord to continue…', false);
    let accountId;
    try {
      ({ accountId } = await authorize());
    } catch (error) {
      if (!getAuthState().authenticated) setStatus('error', error.message || 'Discord authorization failed.', false);
      throw error;
    }
    intentGeneration += 1;
    return enqueue(() => activateAccount(accountId));
  },

  /** Publish with another saved account, without signing in again. */
  async switchAccount(accountId) {
    await this.initialize();
    if (!hasAccount(accountId)) throw new Error('That Discord account is no longer saved. Add it again.');
    if (accountId === getActiveAccountId()) return syncAccountStatus();
    // Confirm the next account can sign in before leaving the current one.
    await ensureAccountReady(accountId);
    intentGeneration += 1;
    return enqueue(() => activateAccount(accountId));
  },

  /** Forget a saved account. Removing the active account disconnects it. */
  async removeAccount(accountId) {
    await this.initialize();
    if (!hasAccount(accountId)) return syncAccountStatus();
    if (accountId === getActiveAccountId()) return this.disconnect();
    return enqueue(async () => {
      if (accountId === getActiveAccountId()) {
        intentGeneration += 1;
        return disconnectActive();
      }
      // An inactive account has only a mirrored session, deleted while its
      // authorization can still do so.
      await mirror.release(accountId);
      await removeSavedAccount(accountId);
      return syncAccountStatus();
    });
  },

  async disconnect() {
    intentGeneration += 1;
    await this.initialize();
    return enqueue(() => disconnectActive());
  },

  async publish(intent, applicationId = '', { closing = false } = {}) {
    const generation = ++intentGeneration;
    await this.initialize();
    // Mirrored accounts update alongside, never delaying the active account.
    void mirror.publish(intent, applicationId, { closing });
    try {
      return await enqueue(() => (
        intent ? updateSession(intent, applicationId, false, generation) : clearSession({ keepalive: closing })
      ));
    } catch (error) {
      return intent
        ? handleDeliveryError(error, intent, applicationId, generation)
        : setStatus('error', error.message || 'Discord presence update failed.', false);
    }
  },

  async renew() {
    const generation = intentGeneration;
    let intent = null;
    let applicationId = '';
    await this.initialize();
    void mirror.renew();
    try {
      return await enqueue(() => {
        if (generation !== intentGeneration) return currentStatus;
        if (!getAuthState().authenticated) return refreshIdleStatus();
        // Renew the newest waiting intent so confirming a renewal cannot
        // discard an unsent correction when it cancels pending timers.
        if (pendingIntent && pendingIntentGeneration === generation) {
          intent = pendingIntent;
          applicationId = pendingApplicationId;
        } else if (pendingUpdate && pendingUpdateGeneration === generation) {
          intent = pendingUpdate;
          applicationId = pendingUpdateApplicationId;
        } else {
          intent = lastIntent;
          applicationId = lastApplicationId;
        }
        if (!intent) return clearSession();
        return updateSession(intent, applicationId, true, generation);
      });
    } catch (error) {
      return handleDeliveryError(error, intent, applicationId, generation);
    }
  },

  async getSetup() {
    return { clientId: getClientId(), redirectUrl: await getRedirectUrl(), ...getAuthState() };
  },

  // Called while the popup is open, never on a background wake: at most one
  // profile read a day, and it never waits on or delays presence.
  refreshProfile() {
    if (initialized) refreshActiveProfile();
  },

  /**
   * Experimental: also publish to every other saved account. The choice applies
   * at once, so a publish right after a worker restart already respects it.
   */
  setPublishToAllAccounts(enabled) {
    return mirror.setEnabled(enabled);
  },

  /**
   * The Discord user IDs that should show this activity (the active account, and
   * every saved account while publishing to all), and those that may still have
   * a session here. ChudPresence Link uses them to choose its local accounts.
   */
  accountLists() {
    const state = getAuthState();
    const sessions = mirror.sessionAccounts?.() || [];
    const active = state.authenticated ? getActiveAccountId() : '';
    if (!active) return { wanted: [], sessions };
    const others = mirror.isEnabled?.() ? state.accounts.filter(account => account.id !== active && !account.reconnectRequired).map(account => account.id) : [];
    return { wanted: [active, ...others], sessions: [...new Set([...(sessionToken ? [active] : []), ...sessions])] };
  },

  /**
   * Hand accounts over to ChudPresence Link. Each account's session here is
   * deleted first: the active one through this write queue, a mirrored one
   * through the mirror. Returns the accounts whose deletion Discord confirmed;
   * the rest keep sharing here and must stay off Link.
   */
  async handOver(accountIds) {
    await this.initialize();
    const released = [];
    let failed = false;
    await Promise.all([...new Set(accountIds)].map(async (accountId) => {
      // Already handed over, or not saved here and so without a session.
      if (localAccounts.has(accountId) || !hasAccount(accountId)) {
        localAccounts.add(accountId);
        released.push(accountId);
        return;
      }
      // Before deleting, so no queued write can recreate the session.
      localAccounts.add(accountId);
      try {
        const wasActive = await enqueue(async () => {
          if (accountId !== getActiveAccountId()) return false;
          await clearSession();
          return true;
        });
        if (!wasActive) await mirror.handOver(accountId);
        released.push(accountId);
      } catch {
        localAccounts.delete(accountId);
        failed = true;
      }
    }));
    if (failed) void mirror.syncAll();
    return released;
  },

  /**
   * Link no longer publishes to these accounts (every account when omitted), and
   * has confirmed it cleared them. Mirrored accounts share again at once; the
   * active account does with the next publish.
   */
  takeBack(accountIds) {
    const ids = accountIds === undefined ? [...localAccounts] : accountIds.filter(id => localAccounts.has(id));
    if (!ids.length) return [];
    for (const id of ids) localAccounts.delete(id);
    void mirror.syncAll();
    return ids;
  },
});

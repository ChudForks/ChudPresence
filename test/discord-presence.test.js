import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { DiscordRateLimitError, isRequestRejected } from '../extension/discord/auth.js';
import { buildHeadlessActivity } from '../extension/discord/activity-builder.js';
import { createMirrorPublisher as createRealMirror } from '../extension/discord/mirror.js';

const SESSION_KEY = 'discordHeadlessSession';
const INTENT_KEY = 'discordLastIntent';
const UPDATE_PATH = '/users/@me/headless-sessions';
const DELETE_PATH = `${UPDATE_PATH}/delete`;
const APPLICATION_ID = '123456789012345678';
const intent = { name: 'YouTube', type: 'watching', details: 'A video' };
const source = (await readFile(new URL('../extension/discord/presence.js', import.meta.url), 'utf8'))
  .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '')
  .replace(/^export const /gm, 'const ');

function createHarness({ authenticated = true, accounts = null, authorizeAs = 'tester', ensureReady = async () => {},
  refreshProfile = async () => false,
  storage, request = async () => null, beforeGet = async () => {}, beforeRemove = async () => {}, beforeRevoke = async () => {},
  cleanup = { armed: true, deferred: true, reason: '' },
  // Run the real mirror; mirrorArm answers its browser-close arms.
  realMirror = false, mirrorArm = () => cleanup, mirrorHandOver = async () => {}, mirrorEnabled = false } = {}) {
  const local = storage?.local || { [SESSION_KEY]: 'existing-session' };
  const session = storage?.session || {};
  const calls = [];
  const events = [];
  // Saved accounts as the auth module reports them; the first is active when authenticated.
  const auth = {
    accounts: structuredClone(accounts || (authenticated ? [{ id: 'tester', username: 'tester' }] : [])),
    activeId: '',
    removed: [],
  };
  if (authenticated) auth.activeId = auth.accounts[0]?.id || '';
  const profileRefreshes = [];
  // The mirror has its own tests; here it records what the main publisher asks of it.
  const mirrorCalls = [];
  let mirrorOptions;
  const mirror = {
    async initialize() { mirrorCalls.push(['initialize']); },
    async publish(value, applicationId, options) { mirrorCalls.push(['publish', value?.details ?? null, Boolean(options?.closing)]); },
    async renew() { mirrorCalls.push(['renew']); },
    async suspend() { mirrorCalls.push(['suspend']); },
    async syncAll() { mirrorCalls.push(['syncAll']); },
    async setEnabled(value) { mirrorCalls.push(['enabled', value]); },
    async release(accountId) { events.push(`release:${accountId}`); mirrorCalls.push(['release', accountId]); },
    async handOver(accountId) { events.push(`handOver:${accountId}`); mirrorCalls.push(['handOver', accountId]); await mirrorHandOver(accountId); },
    sessionAccounts: () => [],
    isEnabled: () => mirrorEnabled,
    status: () => ({ enabled: false, suspended: false, accounts: [] }),
  };
  const activeAccount = () => auth.accounts.find(account => account.id === auth.activeId) || null;
  const forget = (accountId) => {
    auth.removed.push(accountId);
    auth.accounts = auth.accounts.filter(account => account.id !== accountId);
    if (auth.activeId === accountId) auth.activeId = '';
  };
  let revocations = 0;
  let disarms = 0;
  let cleanupObserver;
  let now = 1_000_000;
  let timerId = 0;
  const timers = new Map();
  class DateAt extends Date { static now() { return now; } }
  function schedule(callback, delay) {
    const id = ++timerId;
    timers.set(id, { callback, at: now + delay });
    return id;
  }
  async function elapse(ms) {
    const target = now + ms;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!next) break;
      now = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
      for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
    }
    now = target;
  }
  function storageArea(data) {
    return {
      async get(keys) {
        const result = Object.fromEntries([].concat(keys).map((key) => [key, structuredClone(data[key])]));
        await beforeGet(keys);
        return result;
      },
      async set(values) {
        Object.assign(data, structuredClone(values));
      },
      async remove(keys) {
        await beforeRemove(keys);
        for (const key of [].concat(keys)) {
          events.push(`remove:${key}`);
          delete data[key];
        }
      },
    };
  }
  const context = vm.createContext({
    chrome: {
      storage: { local: storageArea(local), session: storageArea(session) },
      alarms: { async create() {} },
    },
    DiscordRateLimitError,
    isRequestRejected,
    Date: DateAt,
    buildHeadlessActivity,
    getAuthState: () => ({
      configured: true,
      authenticated: Boolean(activeAccount()),
      user: activeAccount() ? { id: activeAccount().id, username: activeAccount().username } : null,
      activeAccountId: auth.activeId,
      accounts: auth.accounts.map(account => ({ ...account, active: account.id === auth.activeId })),
    }),
    createMirrorPublisher(options) {
      mirrorOptions = options;
      return realMirror ? createRealMirror({ ...options, now: () => now, schedule, cancel: id => timers.delete(id) }) : mirror;
    },
    getActiveAccountId: () => auth.activeId,
    hasAccount: (accountId) => auth.accounts.some(account => account.id === accountId),
    ensureAccountReady: async (accountId) => { events.push(`ready:${accountId}`); await ensureReady(accountId); },
    setActiveAccount: async (accountId) => { events.push(`activate:${accountId}`); auth.activeId = accountId; },
    removeSavedAccount: async (accountId) => { events.push(`forget:${accountId}`); forget(accountId); },
    refreshAccountProfile: async (accountId) => {
      profileRefreshes.push(accountId);
      return refreshProfile(accountId, auth);
    },
    getClientId: () => APPLICATION_ID,
    getAccessToken: async (force, accountId) => (accountId ? `${accountId}-access` : 'access-token'),
    initializeAuth: async () => {},
    authorize: async () => {
      if (authorizeAs instanceof Error) throw authorizeAs;
      if (!auth.accounts.some(account => account.id === authorizeAs)) auth.accounts.push({ id: authorizeAs, username: authorizeAs });
      return { accountId: authorizeAs };
    },
    revokeAuthorization: async () => { revocations += 1; await beforeRevoke(); forget(auth.activeId); },
    // A key belongs to a mirrored account; the active account arms without one.
    armShutdownCleanup: async (accessToken, sessionToken, key) => {
      if (key) { events.push(`arm:${key}:${accessToken}`); return mirrorArm(key); }
      events.push('arm');
      return cleanup;
    },
    disarmShutdownCleanup: async (key) => {
      if (key) { events.push(`disarm:${key}`); return; }
      disarms += 1;
      events.push('disarm');
    },
    onShutdownCleanup: (observer) => { cleanupObserver = observer; },
    discordRequest: async (path, options, retry, accountId) => {
      const call = { path, ...options, body: JSON.parse(options.body), accountId: accountId ?? auth.activeId };
      calls.push(call);
      return request(call);
    },
    // Keep rate-limit retries deterministic and avoid real timers in tests.
    setTimeout: schedule,
    clearTimeout: (id) => timers.delete(id),
  });
  vm.runInContext(`${source}\nglobalThis.presence = discordPresence;`, context);
  return {
    presence: context.presence,
    storage: { local, session },
    calls,
    events,
    elapse,
    advanceClock: (ms) => { now += ms; },
    cleanupEvent: (event) => cleanupObserver(event),
    auth,
    profileRefreshes,
    mirrorCalls,
    get mirrorOptions() { return mirrorOptions; },
    get revocations() { return revocations; },
    get disarms() { return disarms; },
  };
}

test('local RPC handoff throws on cleanup failure and cancels deferred headless retries', async () => {
  let fail = true;
  const harness = createHarness({ request: call => {
    if (fail && call.path === DELETE_PATH) throw new Error('deletion failed');
    return { token: 'existing-session' };
  } });
  await assert.rejects(harness.presence.suspend(), /deletion failed/);
  assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
  assert.equal(harness.disarms, 0);
  fail = false;
  await harness.presence.suspend();
  assert.equal(harness.storage.local[SESSION_KEY], undefined);
  await harness.elapse(60_000);
  assert.equal(harness.calls.some(call => call.path === UPDATE_PATH), false);
});

test('keeps the token and shutdown cleanup until deletion is confirmed', async () => {
  let finishDeletion;
  let started;
  const deletionStarted = new Promise((resolve) => { started = resolve; });
  const harness = createHarness({
    request(call) {
      assert.equal(call.path, DELETE_PATH);
      started();
      return new Promise((resolve) => { finishDeletion = resolve; });
    },
  });
  const clearing = harness.presence.publish(null, '', { closing: true });
  await deletionStarted;
  assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
  assert.equal(harness.disarms, 0);
  assert.equal(harness.calls[0].body.token, 'existing-session');
  assert.equal(harness.calls[0].keepalive, true);

  harness.events.push('deletion-confirmed');
  finishDeletion(null);
  assert.equal((await clearing).state, 'connected');
  assert.equal(harness.storage.local[SESSION_KEY], undefined);
  assert.equal(harness.disarms, 1);
  assert.ok(harness.events.indexOf('deletion-confirmed') < harness.events.indexOf(`remove:${SESSION_KEY}`));
  assert.ok(harness.events.indexOf(`remove:${SESSION_KEY}`) < harness.events.indexOf('disarm'));
});

test('concurrent startup cannot restore a stale token over the first published session', async () => {
  let releaseFirstRead;
  const firstReadBlocked = new Promise((resolve) => { releaseFirstRead = resolve; });
  let releaseSecondRead;
  const secondReadBlocked = new Promise((resolve) => { releaseSecondRead = resolve; });
  let markFirstRead;
  const firstRead = new Promise((resolve) => { markFirstRead = resolve; });
  let reads = 0;
  const harness = createHarness({
    storage: { local: {}, session: {} },
    beforeGet(keys) {
      if (![].concat(keys).includes(SESSION_KEY)) return;
      reads += 1;
      if (reads === 1) { markFirstRead(); return firstReadBlocked; }
      return secondReadBlocked;
    },
    request: async () => ({ token: 'created-session' }),
  });

  const first = harness.presence.publish(intent, APPLICATION_ID);
  await firstRead;
  const second = harness.presence.publish({ ...intent, details: 'Next video' }, APPLICATION_ID);
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
  releaseFirstRead();
  assert.equal((await first).state, 'active');
  releaseSecondRead();
  await second;
  await harness.elapse(4200);

  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[1].body.token, 'created-session');
  assert.equal(reads, 1);
});

test('publishes the latest timing correction at the minimum interval without another report', async () => {
  const harness = createHarness();
  await harness.presence.publish({ ...intent, timestamps: { start: 825, end: 1000 } }, APPLICATION_ID);
  await harness.elapse(500);
  await harness.presence.publish({ ...intent, timestamps: { start: 1000, end: 1535 } }, APPLICATION_ID);
  assert.equal(harness.calls.length, 1);
  await harness.elapse(500);
  const latest = { ...intent, timestamps: { start: 1001, end: 1536 } };
  await harness.presence.publish(latest, APPLICATION_ID);
  await harness.elapse(3199);
  assert.equal(harness.calls.length, 1);
  await harness.elapse(1);
  assert.equal(harness.calls.length, 2);
  assert.deepEqual(harness.calls[1].body.activities[0].timestamps, { start: 1_001_000, end: 1_536_000 });
  assert.deepEqual(harness.storage.session[INTENT_KEY].intent, latest);
});

test('does not resend an unchanged presence or routine clock jitter until it needs refreshing', async () => {
  const harness = createHarness();
  await harness.presence.publish({ ...intent, timestamps: { start: 1000, end: 1535 } }, APPLICATION_ID);
  // Reports every two seconds, as a playing tab sends them, with clock jitter under three seconds.
  for (let second = 2; second < 300; second += 2) {
    await harness.elapse(2000);
    const jitter = second % 4 === 0 ? 1 : 2;
    const result = await harness.presence.publish({ ...intent, timestamps: { start: 1000 + jitter, end: 1535 + jitter } }, APPLICATION_ID);
    assert.equal(result.state, 'active');
  }
  assert.equal(harness.calls.length, 1);
  await harness.elapse(2000);
  const refreshed = { ...intent, timestamps: { start: 1002, end: 1537 } };
  await harness.presence.publish(refreshed, APPLICATION_ID);
  assert.equal(harness.calls.length, 2);
  assert.deepEqual(harness.calls[1].body.activities[0].timestamps, { start: 1_002_000, end: 1_537_000 });
  assert.equal(harness.calls[1].body.token, 'existing-session');
  assert.deepEqual(harness.storage.session[INTENT_KEY].intent, refreshed);
});

test('sends the next song or episode at once after an unchanged stretch, then coalesces quick changes', async () => {
  const harness = createHarness();
  await harness.presence.publish(intent, APPLICATION_ID);
  for (let second = 0; second < 60; second += 2) {
    await harness.elapse(2000);
    await harness.presence.publish(intent, APPLICATION_ID);
  }
  assert.equal(harness.calls.length, 1);

  await harness.presence.publish({ ...intent, details: 'Next song' }, APPLICATION_ID);
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[1].body.activities[0].details, 'Next song');

  // Artwork arriving a moment later waits for the minimum interval, then goes out with the latest change.
  await harness.elapse(1000);
  const withArtwork = { ...intent, details: 'Next song', assets: { largeImage: 'https://example.com/cover.png' } };
  await harness.presence.publish(withArtwork, APPLICATION_ID);
  await harness.elapse(3199);
  assert.equal(harness.calls.length, 2);
  await harness.elapse(1);
  assert.equal(harness.calls.length, 3);
  assert.equal(harness.calls[2].body.activities[0].assets.large_image, 'https://example.com/cover.png');

  // A seek of three seconds or more is a change too.
  await harness.elapse(30_000);
  await harness.presence.publish({ ...withArtwork, timestamps: { start: 2000, end: 2200 } }, APPLICATION_ID);
  assert.equal(harness.calls.length, 4);
  await harness.elapse(2000);
  await harness.presence.publish({ ...withArtwork, timestamps: { start: 1940, end: 2140 } }, APPLICATION_ID);
  await harness.elapse(2200);
  assert.equal(harness.calls.length, 5);
});

test('a presence that returns to what Discord shows cancels the waiting change', async () => {
  const harness = createHarness();
  await harness.presence.publish(intent, APPLICATION_ID);
  await harness.elapse(1000);
  await harness.presence.publish({ ...intent, details: 'Brief preview' }, APPLICATION_ID);
  await harness.elapse(1000);
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'active');
  await harness.elapse(60_000);
  assert.equal(harness.calls.length, 1);
});

test('renewal still writes an unchanged presence', async () => {
  const harness = createHarness({ request: () => ({ token: 'existing-session' }) });
  await harness.presence.publish(intent, APPLICATION_ID);
  await harness.elapse(1000);
  await harness.presence.publish(intent, APPLICATION_ID);
  assert.equal(harness.calls.length, 1);
  assert.equal((await harness.presence.renew()).state, 'active');
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[1].body.token, 'existing-session');
});

test('a failed update backs off instead of retrying on every report, then sends the newest presence', async () => {
  let failing = true;
  const harness = createHarness({ request() {
    if (failing) throw Object.assign(new Error('Discord API failed (500).'), { status: 500 });
    return { token: 'existing-session' };
  } });
  const failed = await harness.presence.publish(intent, APPLICATION_ID);
  assert.equal(failed.state, 'error');
  assert.match(failed.message, /^Discord API failed \(500\)\. Retrying in 5 seconds\.$/);
  assert.deepEqual(harness.calls.map(call => call.path), [UPDATE_PATH, DELETE_PATH]);

  // Reports keep arriving, including the next song; none of them is sent before the retry.
  await harness.elapse(2000);
  await harness.presence.publish(intent, APPLICATION_ID);
  await harness.elapse(2000);
  assert.equal((await harness.presence.publish({ ...intent, details: 'Next song' }, APPLICATION_ID)).state, 'error');
  assert.equal(harness.calls.length, 2);

  // The retry sends the newest presence; each further failure doubles the wait.
  await harness.elapse(1000);
  assert.equal(harness.calls.length, 4);
  assert.equal(harness.calls[2].body.activities[0].details, 'Next song');
  failing = false;
  await harness.elapse(9_999);
  assert.equal(harness.calls.length, 4);
  await harness.elapse(1);
  assert.equal(harness.calls.length, 5);
  assert.equal(harness.calls[4].body.activities[0].details, 'Next song');
  assert.equal(harness.presence.status().state, 'active');

  // Success clears the backoff: the following change goes out at once.
  await harness.elapse(10_000);
  await harness.presence.publish({ ...intent, details: 'Third song' }, APPLICATION_ID);
  assert.equal(harness.calls.length, 6);
});

test('after Discord refuses a presence, the next song does not wait out the growing backoff', async () => {
  const harness = createHarness({ request(call) {
    if (call.path === DELETE_PATH) return null;
    if (call.body.activities[0].details === 'Broken video') {
      throw Object.assign(new Error('Invalid Form Body'), { status: 400 });
    }
    return { token: 'replacement-session' };
  } });
  const broken = { ...intent, details: 'Broken video' };
  assert.equal((await harness.presence.publish(broken, APPLICATION_ID)).state, 'error');
  assert.deepEqual(harness.calls.map(call => call.path), [UPDATE_PATH, DELETE_PATH, UPDATE_PATH]);
  await harness.elapse(5000);
  await harness.elapse(10_000);
  assert.equal(harness.calls.length, 5);
  // The same refused presence keeps waiting; the next 20-second wait has started.
  await harness.elapse(1000);
  await harness.presence.publish(broken, APPLICATION_ID);
  assert.equal(harness.calls.length, 5);

  await harness.presence.publish({ ...intent, details: 'Next video' }, APPLICATION_ID);
  await harness.elapse(3199);
  assert.equal(harness.calls.length, 5);
  await harness.elapse(1);
  assert.equal(harness.calls.length, 6);
  assert.equal(harness.calls[5].body.activities[0].details, 'Next video');
  assert.equal(harness.presence.status().state, 'active');
  await harness.elapse(60_000);
  assert.equal(harness.calls.length, 6);
});

test('cancels a pending timing correction when presence clears', async () => {
  const harness = createHarness();
  await harness.presence.publish({ ...intent, timestamps: { start: 825, end: 1000 } }, APPLICATION_ID);
  await harness.elapse(1000);
  await harness.presence.publish({ ...intent, timestamps: { start: 1000, end: 1535 } }, APPLICATION_ID);
  await harness.presence.publish(null, '', { closing: true });
  await harness.elapse(12_000);
  assert.deepEqual(harness.calls.map((call) => call.path), [UPDATE_PATH, DELETE_PATH]);
});

test('keeps the latest queued correction behind Discord retry-after', async () => {
  let updates = 0;
  const harness = createHarness({
    request() {
      updates += 1;
      if (updates === 2) throw new DiscordRateLimitError(10_000);
      return null;
    },
  });
  await harness.presence.publish({ ...intent, timestamps: { start: 825, end: 1000 } }, APPLICATION_ID);
  await harness.elapse(1000);
  await harness.presence.publish({ ...intent, timestamps: { start: 1000, end: 1535 } }, APPLICATION_ID);
  await harness.elapse(3200);
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.presence.status().state, 'rate-limited');
  await harness.elapse(500);
  const latest = { ...intent, timestamps: { start: 1001, end: 1536 } };
  await harness.presence.publish(latest, APPLICATION_ID);
  await harness.elapse(9499);
  assert.equal(harness.calls.length, 2);
  await harness.elapse(1);
  assert.equal(harness.calls.length, 3);
  assert.deepEqual(harness.calls[2].body.activities[0].timestamps, { start: 1_001_000, end: 1_536_000 });
  assert.equal(harness.presence.status().state, 'active');
});

async function blockedRenewalWithPendingUpdate(kind) {
  let finishRenewal;
  let markRenewing;
  const renewing = new Promise((resolve) => { markRenewing = resolve; });
  let updates = 0;
  const pending = { ...intent, details: 'Pending video' };
  const harness = createHarness({ request(call) {
    if (call.path === DELETE_PATH) return null;
    updates += 1;
    if (kind === 'rate retry' && updates === 2) throw new DiscordRateLimitError(5000);
    if (updates === (kind === 'rate retry' ? 3 : 2)) {
      markRenewing();
      return new Promise((resolve) => { finishRenewal = resolve; });
    }
    return { token: 'existing-session' };
  } });
  await harness.presence.publish(intent, APPLICATION_ID);
  if (kind === 'rate retry') {
    await harness.elapse(4200);
    await harness.presence.publish(pending, APPLICATION_ID);
    // An alarm can run after the cooldown expires before the timer task runs.
    harness.advanceClock(5000);
  } else {
    await harness.elapse(1000);
    await harness.presence.publish(pending, APPLICATION_ID);
    harness.advanceClock(3000);
  }
  const renewal = harness.presence.renew();
  await renewing;
  if (kind !== 'rate retry') harness.advanceClock(200);
  return { harness, pending, renewal, finishRenewal: () => finishRenewal({ token: 'existing-session' }) };
}

async function settleWrites() {
  for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
}

for (const kind of ['update timer', 'rate retry']) {
  for (const action of ['clear', 'disconnect']) {
    test(`${action} cancels the ${kind} while a renewal holds the write queue`, async () => {
      const { harness, renewal, finishRenewal } = await blockedRenewalWithPendingUpdate(kind);
      const clearing = action === 'disconnect'
        ? harness.presence.disconnect()
        : harness.presence.publish(null, '', { closing: true });
      await settleWrites();
      await harness.elapse(0);
      finishRenewal();
      await Promise.all([renewal, clearing]);
      await settleWrites();
      const completedCalls = harness.calls.length;
      await harness.elapse(60_000);
      assert.equal(harness.calls.length, completedCalls);
      assert.equal(harness.calls.at(-1).path, DELETE_PATH);
      assert.equal(harness.storage.local[SESSION_KEY], undefined);
      assert.equal(harness.storage.session[INTENT_KEY], undefined);
      assert.equal(harness.presence.status().state, action === 'disconnect' ? 'disconnected' : 'connected');
    });
  }

  test(`a queued ${kind} cannot replace a newer intent behind a blocked renewal`, async () => {
    const { harness, renewal, finishRenewal } = await blockedRenewalWithPendingUpdate(kind);
    // Queue the old callback first, then change the desired intent before it
    // can execute. Clearing just the timer handle cannot cancel this callback.
    await harness.elapse(0);
    const latest = { ...intent, details: 'Newest video' };
    const publishing = harness.presence.publish(latest, APPLICATION_ID);
    finishRenewal();
    await Promise.all([renewal, publishing]);
    await settleWrites();
    await harness.elapse(12_000);
    assert.equal(harness.calls.length, kind === 'rate retry' ? 4 : 3);
    assert.equal(harness.calls.at(-1).body.activities[0].details, latest.details);
    assert.deepEqual(harness.storage.session[INTENT_KEY].intent, latest);
  });

  test(`renewal preserves the latest intent and cancels a redundant queued ${kind}`, async () => {
    const { harness, pending, renewal, finishRenewal } = await blockedRenewalWithPendingUpdate(kind);
    await harness.elapse(0);
    finishRenewal();
    await renewal;
    await settleWrites();
    await harness.elapse(12_000);
    assert.equal(harness.calls.length, kind === 'rate retry' ? 3 : 2);
    assert.equal(harness.calls.at(-1).body.activities[0].details, pending.details);
    assert.deepEqual(harness.storage.session[INTENT_KEY].intent, pending);
    assert.equal(harness.presence.status().state, 'active');
  });
}

test('a rate-limited renewal retries its newest pending correction', async () => {
  let updates = 0;
  const harness = createHarness({ request() {
    updates += 1;
    if (updates === 2) throw new DiscordRateLimitError(5000);
    return { token: 'existing-session' };
  } });
  await harness.presence.publish(intent, APPLICATION_ID);
  await harness.elapse(1000);
  const latest = { ...intent, details: 'Newest correction' };
  await harness.presence.publish(latest, APPLICATION_ID);
  assert.equal((await harness.presence.renew()).state, 'rate-limited');
  await harness.elapse(5000);
  assert.equal(harness.calls.at(-1).body.activities[0].details, latest.details);
  assert.deepEqual(harness.storage.session[INTENT_KEY].intent, latest);
});

test('a scheduled replacement rate limit retains the newest desired intent for retry', async () => {
  let requests = 0;
  const harness = createHarness({ request() {
    requests += 1;
    if (requests === 2) throw new Error('Update failed');
    if (requests === 4) throw new DiscordRateLimitError(5000);
    return requests === 3 ? null : { token: 'replacement-session' };
  } });
  await harness.presence.publish(intent, APPLICATION_ID);
  await harness.elapse(1000);
  const latest = { ...intent, details: 'Newest correction' };
  await harness.presence.publish(latest, APPLICATION_ID);
  await harness.elapse(3200);
  assert.deepEqual(harness.calls.map(call => call.path), [UPDATE_PATH, UPDATE_PATH, DELETE_PATH, UPDATE_PATH]);
  assert.equal(harness.presence.status().state, 'rate-limited');
  await harness.elapse(5000);
  assert.equal(harness.calls.length, 5);
  assert.equal(harness.calls.at(-1).body.activities[0].details, latest.details);
  assert.deepEqual(harness.storage.session[INTENT_KEY].intent, latest);
  assert.equal(harness.presence.status().state, 'active');
});

test('exposes an unsupported deferred cleanup path without discarding the exit fallback', async () => {
  const harness = createHarness({ cleanup: { armed: true, deferred: false, reason: 'unsupported' } });
  await harness.presence.initialize();
  assert.deepEqual({ ...harness.presence.status().shutdownCleanup }, { state: 'exit-fallback', reason: 'unsupported' });
});

test('persists redacted cleanup outcomes across worker restart', async () => {
  const harness = createHarness({ request() { throw Object.assign(new Error('secret-token-must-not-appear'), { status: 403 }); } });
  await harness.presence.publish(null);
  const outcome = harness.storage.local.discordCleanupDiagnostic;
  assert.equal(outcome.state, 'failed');
  assert.equal(outcome.httpStatus, 403);
  assert.equal(outcome.source, 'worker');
  assert.equal(JSON.stringify(outcome).includes('secret-token'), false);
  const restarted = createHarness({ storage: harness.storage });
  await restarted.presence.initialize();
  assert.deepEqual({ ...restarted.presence.status().lastCleanupAttempt }, outcome);
});

test('records document-exit outcomes delivered on the private cleanup port', async () => {
  const harness = createHarness();
  await harness.presence.initialize();
  harness.cleanupEvent({ state: 'confirmed', httpStatus: 204 });
  assert.equal(harness.presence.status().lastCleanupAttempt.source, 'document');
  assert.equal(harness.storage.local.discordCleanupDiagnostic.state, 'confirmed');
  assert.equal(harness.storage.local.discordCleanupDiagnostic.httpStatus, 204);
});

test('starts browser-close deletion without waiting for intent storage', async () => {
  let releaseStorage;
  const storageBlocked = new Promise((resolve) => { releaseStorage = resolve; });
  let markStarted;
  const deletionStarted = new Promise((resolve) => { markStarted = resolve; });
  const harness = createHarness({
    beforeRemove: () => storageBlocked,
    request(call) {
      assert.equal(call.path, DELETE_PATH);
      assert.equal(call.keepalive, true);
      markStarted();
      return null;
    },
  });
  const clearing = harness.presence.publish(null, '', { closing: true });
  await deletionStarted;
  assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
  assert.equal(harness.disarms, 0);
  releaseStorage();
  assert.equal((await clearing).state, 'connected');
  assert.equal(harness.storage.local[SESSION_KEY], undefined);
});

for (const [label, error] of [
  ['network failure', new TypeError('Failed to fetch')],
  ['server error', new Error('Discord API failed (500).')],
  ['authorization failure', new Error('Discord API failed (401).')],
  ['rate limit', new DiscordRateLimitError(5_000)],
]) {
  test(`preserves a failed deletion after a ${label} and retries on renewal`, async () => {
    let fail = true;
    const harness = createHarness({
      storage: {
        local: { [SESSION_KEY]: 'existing-session' },
        session: { [INTENT_KEY]: { intent, applicationId: APPLICATION_ID } },
      },
      request() { if (fail) throw error; return null; },
    });
    assert.equal((await harness.presence.publish(null)).state, 'error');
    assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
    assert.equal(harness.storage.session[INTENT_KEY], undefined);
    assert.equal(harness.disarms, 0);

    fail = false;
    assert.equal((await harness.presence.renew()).state, 'connected');
    assert.deepEqual(harness.calls.map((call) => call.path), [DELETE_PATH, DELETE_PATH]);
    assert.equal(harness.calls[1].body.token, 'existing-session');
    assert.equal(harness.storage.local[SESSION_KEY], undefined);
  });
}

test('retries persisted cleanup after the service worker restarts', async () => {
  const first = createHarness({ request() { throw new Error('Offline'); } });
  await first.presence.publish(null);
  const restarted = createHarness({ storage: first.storage });
  await restarted.presence.renew();
  assert.equal(restarted.calls[0].path, DELETE_PATH);
  assert.equal(restarted.calls[0].body.token, 'existing-session');
  assert.equal(restarted.storage.local[SESSION_KEY], undefined);
});

test('retains a token when cleanup has no authentication', async () => {
  const harness = createHarness({ authenticated: false });
  const result = await harness.presence.publish(null);
  assert.equal(result.state, 'error');
  assert.match(result.message, /Connect Discord/);
  assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.disarms, 0);
});

for (const [label, error] of [
  ['network failure', new TypeError('Failed to fetch')],
  ['expired authorization', Object.assign(new Error('Unauthorized'), { status: 401 })],
  ['rate limit', new DiscordRateLimitError(30_000)],
  ['timeout', new DOMException('Request timed out', 'TimeoutError')],
]) {
  test(`explicit disconnect clears credentials and pending work after a cleanup ${label}`, async () => {
    const harness = createHarness({
      storage: {
        local: { [SESSION_KEY]: 'existing-session' },
        session: { [INTENT_KEY]: { intent, applicationId: APPLICATION_ID } },
      },
      request() { throw error; },
    });
    await harness.presence.publish(intent, APPLICATION_ID);
    const result = await harness.presence.disconnect();
    assert.equal(result.state, 'disconnected');
    assert.equal(result.authenticated, false);
    assert.match(result.message, /may remain visible/);
    assert.equal(harness.revocations, 1);
    assert.equal(harness.storage.local[SESSION_KEY], undefined);
    assert.equal(harness.storage.session[INTENT_KEY], undefined);
    assert.equal(harness.disarms, 1);
    assert.equal(harness.presence.status().lastCleanupAttempt.state, 'failed');
    if (error.status) assert.equal(harness.presence.status().lastCleanupAttempt.httpStatus, error.status);

    const requestsAfterDisconnect = harness.calls.length;
    await harness.elapse(60_000);
    assert.equal((await harness.presence.renew()).state, 'disconnected');
    assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'disconnected');
    assert.equal((await harness.presence.publish(null)).message, result.message);
    assert.equal(harness.calls.length, requestsAfterDisconnect);
    const restarted = createHarness({ authenticated: false, storage: harness.storage });
    assert.equal((await restarted.presence.initialize()).state, 'disconnected');
    assert.equal((await restarted.presence.renew()).state, 'disconnected');
    assert.equal(restarted.calls.length, 0);
  });
}

test('can reconnect immediately after disconnecting during a long Discord rate limit', async () => {
  let fail = true;
  const harness = createHarness({ request() {
    if (fail) throw new DiscordRateLimitError(60_000);
    return { token: 'fresh-session' };
  } });
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'rate-limited');
  assert.equal((await harness.presence.disconnect()).state, 'disconnected');
  fail = false;
  assert.equal((await harness.presence.connect()).state, 'connected');
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'active');
  assert.equal(harness.calls.at(-1).body.token, undefined);
  assert.equal(harness.storage.local[SESSION_KEY], 'fresh-session');
  await harness.elapse(60_000);
  assert.equal(harness.calls.length, 3);
});

test('successful disconnect confirms cleanup before removing authorization', async () => {
  const harness = createHarness({ beforeRevoke() {
    assert.equal(harness.presence.status().lastCleanupAttempt.state, 'confirmed');
    assert.equal(harness.storage.local[SESSION_KEY], undefined);
  } });
  const result = await harness.presence.disconnect();
  assert.equal(result.state, 'disconnected');
  assert.equal(result.authenticated, false);
  assert.doesNotMatch(result.message, /may remain visible/);
  assert.equal(harness.revocations, 1);
});

test('does not create a replacement when update and deletion both fail', async () => {
  const harness = createHarness({ request() { throw new Error('Offline'); } });
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'error');
  assert.deepEqual(harness.calls.map((call) => call.path), [UPDATE_PATH, DELETE_PATH]);
  assert.equal(harness.calls[0].body.token, 'existing-session');
  assert.equal(harness.calls[1].body.token, 'existing-session');
  assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
  assert.equal(harness.disarms, 0);
});

test('finishes disconnecting before a concurrent publish can create another session', async () => {
  let releaseRevocation;
  const revocationBlocked = new Promise((resolve) => { releaseRevocation = resolve; });
  let markRevoking;
  const revoking = new Promise((resolve) => { markRevoking = resolve; });
  const harness = createHarness({
    beforeRevoke() { markRevoking(); return revocationBlocked; },
    request(call) { return call.path === UPDATE_PATH ? { token: 'orphaned-session' } : null; },
  });

  const disconnecting = harness.presence.disconnect();
  await revoking;
  const publishing = harness.presence.publish(intent, APPLICATION_ID);
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
  releaseRevocation();

  assert.equal((await disconnecting).state, 'disconnected');
  assert.equal((await publishing).state, 'disconnected');
  assert.deepEqual(harness.calls.map((call) => call.path), [DELETE_PATH]);
  assert.equal(harness.storage.local[SESSION_KEY], undefined);
});

test('creates a replacement only after confirmed deletion of the existing session', async () => {
  const harness = createHarness({
    request(call) {
      if (call.path === DELETE_PATH) {
        assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
        harness.events.push('deletion-confirmed');
        return null;
      }
      if (call.body.token) throw new Error('Update failed');
      assert.equal(harness.storage.local[SESSION_KEY], undefined);
      assert.equal(harness.disarms, 1);
      return { token: 'replacement-session' };
    },
  });
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'active');
  assert.deepEqual(harness.calls.map((call) => call.path), [UPDATE_PATH, DELETE_PATH, UPDATE_PATH]);
  assert.equal(harness.calls[2].body.token, undefined);
  assert.equal(harness.storage.local[SESSION_KEY], 'replacement-session');
  assert.ok(harness.events.indexOf('deletion-confirmed') < harness.events.indexOf(`remove:${SESSION_KEY}`));
  assert.equal(harness.events.at(-1), 'arm');
});

test('keeps the current session after an update rate limit without deleting or replacing it', async () => {
  const harness = createHarness({ request() { throw new DiscordRateLimitError(5_000); } });
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'rate-limited');
  assert.deepEqual(harness.calls.map((call) => call.path), [UPDATE_PATH]);
  assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
  assert.equal(harness.disarms, 0);
});

const twoAccounts = [{ id: 'main', username: 'main' }, { id: 'alt', username: 'alt' }];
const sessionPerAccount = call => (call.path === UPDATE_PATH ? { token: `${call.accountId}-session` } : null);
const plain = value => JSON.parse(JSON.stringify(value));

test('switching accounts deletes the current session before the next account can publish', async () => {
  const harness = createHarness({ accounts: twoAccounts, request: sessionPerAccount });
  const result = await harness.presence.switchAccount('alt');
  assert.equal(result.state, 'connected');
  assert.equal(result.activeAccountId, 'alt');
  assert.match(result.message, /Connected as alt/);
  assert.deepEqual(harness.calls.map(call => [call.path, call.accountId, call.body.token]), [[DELETE_PATH, 'main', 'existing-session']]);
  assert.equal(harness.storage.local[SESSION_KEY], undefined);
  assert.ok(harness.events.indexOf('ready:alt') < harness.events.indexOf(`remove:${SESSION_KEY}`));
  assert.ok(harness.events.indexOf('disarm') < harness.events.indexOf('activate:alt'));

  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'active');
  const update = harness.calls.at(-1);
  assert.equal(update.accountId, 'alt');
  assert.equal(update.body.token, undefined);
  assert.equal(harness.storage.local[SESSION_KEY], 'alt-session');
  assert.match(harness.presence.status().message, /Sharing activity as alt/);
});

test('a switch leaves the current account and its presence alone when the next account cannot sign in', async () => {
  const harness = createHarness({ accounts: twoAccounts, request: sessionPerAccount, async ensureReady() {
    throw new Error('The Discord sign-in for alt expired. Add the account again.');
  } });
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'active');
  await assert.rejects(harness.presence.switchAccount('alt'), /sign-in for alt expired/);
  assert.equal(harness.auth.activeId, 'main');
  assert.equal(harness.presence.status().state, 'active');
  assert.deepEqual(harness.calls.map(call => call.path), [UPDATE_PATH]);
  assert.equal(harness.storage.local[SESSION_KEY], 'main-session');
});

test('a switch completes when the previous session cannot be deleted and warns that it may stay visible', async () => {
  let offline = true;
  const harness = createHarness({ accounts: twoAccounts, request(call) {
    if (call.path === DELETE_PATH && offline) throw new Error('Offline');
    return sessionPerAccount(call);
  } });
  const result = await harness.presence.switchAccount('alt');
  offline = false;
  assert.equal(result.activeAccountId, 'alt');
  assert.match(result.notice, /last activity on main could not be removed/);
  // The old account's token is useless to the new account, so it is dropped.
  assert.equal(harness.storage.local[SESSION_KEY], undefined);
  assert.equal(harness.disarms, 1);

  await harness.presence.publish(intent, APPLICATION_ID);
  assert.equal(harness.calls.at(-1).accountId, 'alt');
  assert.equal(harness.calls.at(-1).body.token, undefined);
  assert.match(harness.presence.status().notice, /main/);
  // The next account change clears the notice.
  assert.equal((await harness.presence.switchAccount('main')).notice, '');
});

test('an update still waiting to be sent for the old account is dropped by a switch', async () => {
  const harness = createHarness({ accounts: twoAccounts, request: sessionPerAccount });
  await harness.presence.publish(intent, APPLICATION_ID);
  // Inside the minimum update interval, so this one waits on a timer.
  await harness.presence.publish({ ...intent, details: 'Another video' }, APPLICATION_ID);
  await harness.presence.switchAccount('alt');
  await harness.elapse(60_000);
  assert.deepEqual(harness.calls.map(call => [call.path, call.accountId]), [[UPDATE_PATH, 'main'], [DELETE_PATH, 'main']]);
  assert.equal(harness.calls.at(-1).body.token, 'main-session');
});

test('connecting another account while one is active moves presence to the new account', async () => {
  const harness = createHarness({ authorizeAs: 'alt', request: sessionPerAccount });
  const result = await harness.presence.connect();
  assert.equal(result.activeAccountId, 'alt');
  assert.deepEqual(plain(result.accounts), [
    { id: 'tester', username: 'tester', active: false },
    { id: 'alt', username: 'alt', active: true },
  ]);
  assert.deepEqual(harness.calls.map(call => [call.path, call.accountId]), [[DELETE_PATH, 'tester']]);
});

test('a cancelled sign-in for another account keeps the active account sharing', async () => {
  const harness = createHarness({ authorizeAs: new Error('Discord authorization was cancelled.'), request: sessionPerAccount });
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'active');
  await assert.rejects(harness.presence.connect(), /cancelled/);
  assert.equal(harness.presence.status().state, 'active');
  assert.equal(harness.auth.activeId, 'tester');
  assert.deepEqual(harness.calls.map(call => call.path), [UPDATE_PATH]);
});

test('removing an inactive account keeps presence on the active one; removing the active one disconnects it', async () => {
  const harness = createHarness({ accounts: twoAccounts, request: sessionPerAccount });
  assert.equal((await harness.presence.publish(intent, APPLICATION_ID)).state, 'active');
  const result = await harness.presence.removeAccount('alt');
  assert.equal(result.state, 'active');
  assert.deepEqual(plain(result.accounts), [{ id: 'main', username: 'main', active: true }]);
  assert.deepEqual(harness.auth.removed, ['alt']);
  assert.equal(harness.revocations, 0);
  assert.deepEqual(harness.calls.map(call => call.path), [UPDATE_PATH]);

  const disconnected = await harness.presence.removeAccount('main');
  assert.equal(disconnected.state, 'disconnected');
  assert.equal(harness.revocations, 1);
  assert.deepEqual(harness.calls.map(call => [call.path, call.accountId]).at(-1), [DELETE_PATH, 'main']);
});

test('the active profile refreshes after a switch and while the popup is open, never on a background start', async () => {
  const harness = createHarness({ accounts: twoAccounts, async refreshProfile(accountId, auth) {
    auth.accounts.find(account => account.id === accountId).avatarUrl = `https://cdn.discordapp.com/avatars/1/${accountId}.png`;
    return true;
  } });
  const flush = async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); };
  await harness.presence.initialize();
  await flush();
  assert.deepEqual(harness.profileRefreshes, []);

  harness.presence.refreshProfile();
  await flush();
  assert.deepEqual(harness.profileRefreshes, ['main']);
  assert.match(harness.presence.status().accounts[0].avatarUrl, /main\.png$/);

  await harness.presence.switchAccount('alt');
  await flush();
  assert.deepEqual(harness.profileRefreshes, ['main', 'alt']);
  assert.match(harness.presence.status().accounts.find(account => account.id === 'alt').avatarUrl, /alt\.png$/);
});

test('publishing, renewal, and Link handoff also drive the experimental mirror without waiting on it', async () => {
  const harness = createHarness({ accounts: twoAccounts, request: sessionPerAccount });
  await harness.presence.initialize();
  assert.deepEqual(harness.mirrorCalls, [['initialize']]);
  await harness.presence.publish(intent, APPLICATION_ID);
  await harness.presence.publish(null, '', { closing: true });
  await harness.presence.renew();
  await harness.presence.suspend();
  await harness.presence.setPublishToAllAccounts(true);
  assert.deepEqual(harness.mirrorCalls.slice(1), [
    ['publish', 'A video', false], ['publish', null, true], ['renew'], ['suspend'], ['enabled', true],
  ]);
  assert.deepEqual(plain(harness.presence.status().mirror), { enabled: false, suspended: false, accounts: [] });
});

test('mirror targets are the saved accounts other than the active one, and none without an active account', async () => {
  const harness = createHarness({ accounts: [...twoAccounts, { id: 'third', username: 'third' }] });
  await harness.presence.initialize();
  assert.deepEqual(plain(harness.mirrorOptions.targets()), ['alt', 'third']);
  await harness.presence.disconnect();
  assert.deepEqual(plain(harness.mirrorOptions.targets()), []);
  assert.deepEqual(harness.mirrorCalls.at(-1), ['syncAll']);
  // Saved accounts must be loaded before the mirror picks targets.
  assert.equal(typeof harness.mirrorOptions.ready, 'function');
});

test('a switch releases the next account’s mirrored session after activating it, before it publishes', async () => {
  const harness = createHarness({ accounts: twoAccounts, request: sessionPerAccount });
  await harness.presence.switchAccount('alt');
  assert.ok(harness.events.indexOf('activate:alt') < harness.events.indexOf('release:alt'));
  const released = harness.mirrorCalls.findIndex(([name, id]) => name === 'release' && id === 'alt');
  assert.ok(released >= 0);
  await harness.presence.publish(intent, APPLICATION_ID);
  assert.ok(harness.mirrorCalls.findIndex(([name]) => name === 'publish') > released);
  assert.equal(harness.calls.at(-1).accountId, 'alt');
});

test('removing an inactive account deletes its mirrored session while its authorization still works', async () => {
  const harness = createHarness({ accounts: twoAccounts });
  await harness.presence.removeAccount('alt');
  assert.ok(harness.events.indexOf('release:alt') >= 0);
  assert.ok(harness.events.indexOf('release:alt') < harness.events.indexOf('forget:alt'));
});

test('after signing out of the active account a saved account can be chosen without signing in again', async () => {
  const harness = createHarness({ accounts: twoAccounts });
  const result = await harness.presence.disconnect();
  assert.equal(result.state, 'disconnected');
  assert.match(result.message, /Choose a Discord account/);
  assert.deepEqual(plain(result.accounts), [{ id: 'alt', username: 'alt', active: false }]);
  const switched = await harness.presence.switchAccount('alt');
  assert.equal(switched.state, 'connected');
  assert.equal(harness.auth.activeId, 'alt');
  await assert.rejects(harness.presence.switchAccount('main'), /no longer saved/);
});

test('scheduled token rotation refreshes active and mirrored close requests without publishing', async () => {
  const h = createHarness({ accounts: twoAccounts, realMirror: true, storage: {
    local: { [SESSION_KEY]: 'active', discordMirrorSessions: { alt: 'other' } }, session: {},
  } });
  await h.presence.initialize();
  h.events.length = 0;
  await h.presence.refreshShutdownCleanup('main');
  await h.presence.refreshShutdownCleanup('alt');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.events, ['arm', 'arm:mirror:alt:alt-access']);
  assert.equal(h.calls.length, 0);
});

test('the mirror is given the shared cleanup module and each account’s own access token', async () => {
  const harness = createHarness({ accounts: twoAccounts });
  await harness.presence.initialize();
  const { getAccessToken, armShutdownCleanup, disarmShutdownCleanup } = harness.mirrorOptions;
  assert.equal(await getAccessToken(false, 'alt'), 'alt-access');
  await armShutdownCleanup('alt-access', 'alt-session', 'mirror:alt');
  await disarmShutdownCleanup('mirror:alt');
  assert.deepEqual(harness.events.slice(-2), ['arm:mirror:alt:alt-access', 'disarm:mirror:alt']);
  // A mirrored account's disarm is not the active account's.
  assert.equal(harness.disarms, 0);
});

for (const [label, mirrorArm] of [
  ['never answer', () => new Promise(() => {})],
  ['fail', () => Promise.reject(new Error('Discord cleanup command timed out.'))],
  ['have no room', () => ({ armed: false, deferred: false, reason: '' })],
]) {
  test(`the active account keeps its browser-close request and its Link handoff when mirrored arms ${label}`, async () => {
    const harness = createHarness({ accounts: [...twoAccounts, { id: 'third', username: 'third' }], realMirror: true, mirrorArm,
      storage: { local: {}, session: {} }, request: sessionPerAccount });
    await harness.presence.setPublishToAllAccounts(true);
    const published = await harness.presence.publish(intent, APPLICATION_ID);
    assert.equal(published.state, 'active');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(plain(harness.presence.status().shutdownCleanup), { state: 'deferred', reason: '' });
    assert.ok(harness.events.includes('arm'));
    assert.ok(harness.events.includes('arm:mirror:alt:alt-access'));
    assert.ok(harness.events.includes('arm:mirror:third:third-access'));
    assert.deepEqual(plain(harness.presence.status().mirror.accounts.map(account => [account.id, account.state, account.backup])),
      [['alt', 'active', false], ['third', 'active', false]]);

    // The active account still updates and re-arms.
    await harness.elapse(4_200);
    await harness.presence.publish({ ...intent, details: 'Next video' }, APPLICATION_ID);
    assert.equal(harness.events.filter(event => event === 'arm').length, 2);

    // A Link handoff deletes and disarms the active session without waiting on the mirror.
    const handoff = await harness.presence.suspend();
    assert.equal(handoff.state, 'connected');
    assert.equal(harness.storage.local[SESSION_KEY], undefined);
    assert.equal(harness.disarms, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(harness.calls.filter(call => call.path === DELETE_PATH).map(call => call.accountId).sort(), ['alt', 'main', 'third']);
  });
}

test('a Link hand-over deletes the active session and writes nothing to it until Link gives it back', async () => {
  const harness = createHarness({ accounts: [{ id: 'main', username: 'main' }, { id: 'alt', username: 'alt' }], mirrorEnabled: true,
    request: call => (call.path === DELETE_PATH ? null : { token: 'existing-session' }) });
  await harness.presence.publish(intent);
  assert.deepEqual(plain(harness.presence.accountLists()), { wanted: ['main', 'alt'], sessions: ['main'] });
  assert.deepEqual(plain(await harness.presence.handOver(['main', 'alt'])), ['main', 'alt']);
  assert.deepEqual(plain(harness.calls.at(-1)), { path: DELETE_PATH, method: 'POST', keepalive: false, body: { token: 'existing-session' }, accountId: 'main' });
  assert.equal(harness.storage.local[SESSION_KEY], undefined);
  assert.ok(harness.events.includes('handOver:alt'), 'a mirrored account is handed over through the mirror');
  assert.deepEqual(plain(harness.mirrorOptions.targets()), [], 'accounts Link publishes are not mirror targets');
  assert.deepEqual(plain(harness.presence.accountLists().sessions), []);

  const writes = harness.calls.length;
  await harness.presence.publish({ ...intent, details: 'Next video' });
  await harness.presence.renew();
  await harness.elapse(60_000);
  assert.equal(harness.calls.length, writes, 'nothing is written to an account Link publishes');
  assert.deepEqual(plain(await harness.presence.handOver(['main'])), ['main'], 'handing over again is harmless');

  assert.deepEqual(plain(harness.presence.takeBack(['main', 'alt'])), ['main', 'alt']);
  assert.deepEqual(plain(harness.mirrorOptions.targets()), ['alt']);
  await harness.presence.publish({ ...intent, details: 'Back here' });
  assert.equal(harness.calls.at(-1).path, UPDATE_PATH);
  assert.equal(harness.calls.at(-1).body.activities[0].details, 'Back here');
  assert.deepEqual(plain(harness.presence.takeBack()), [], 'nothing left to take back');
});

test('an account whose session cannot be deleted is not handed over and keeps sharing here', async () => {
  let failing = true;
  const harness = createHarness({ accounts: [{ id: 'main', username: 'main' }, { id: 'alt', username: 'alt' }],
    mirrorHandOver: async () => { if (failing) throw new Error('mirror deletion failed'); },
    request: call => {
      if (call.path === DELETE_PATH && failing) throw new Error('deletion failed');
      return call.path === DELETE_PATH ? null : { token: 'existing-session' };
    } });
  await harness.presence.publish(intent);
  assert.deepEqual(plain(await harness.presence.handOver(['main', 'alt'])), []);
  assert.equal(harness.storage.local[SESSION_KEY], 'existing-session');
  assert.deepEqual(plain(harness.mirrorOptions.targets()), ['alt']);
  assert.ok(harness.mirrorCalls.some(call => call[0] === 'syncAll'), 'the mirror resumes a failed hand-over');
  await harness.elapse(5_000);
  await harness.presence.publish({ ...intent, details: 'Still here' });
  assert.equal(harness.calls.at(-1).path, UPDATE_PATH);
  assert.equal(harness.calls.at(-1).body.activities[0].details, 'Still here');
});

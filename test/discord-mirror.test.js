import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscordRateLimitError } from '../extension/discord/auth.js';
import { createMirrorPublisher, MIRROR_SESSIONS_STORAGE_KEY as KEY, mirrorCleanupKey } from '../extension/discord/mirror.js';

const UPDATE = '/users/@me/headless-sessions';
const DELETE = `${UPDATE}/delete`;
const APP = '123456789012345678';
const intent = { name: 'YouTube', type: 'watching', details: 'A video' };
// Arming runs on a chain nothing waits on; let it finish before checking.
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness({ accounts = ['main', 'alt', 'third'], active = 'main', saved = {}, respond = () => null, ready, cleanup } = {}) {
  let now = 1_000_000;
  let nextTimer = 0;
  const timers = new Map();
  const local = structuredClone(saved);
  const calls = [];
  const state = { accounts: [...accounts], active };
  // Browser-close requests, as the shared cleanup module would receive them.
  const backup = { arms: [], disarms: [], log: [] };
  const cleanupOptions = cleanup ? {
    async getAccessToken(force, accountId) {
      assert.equal(force, false);
      return (await cleanup.accessToken?.(accountId)) ?? `${accountId}-access`;
    },
    async armShutdownCleanup(accessToken, sessionToken, key) {
      backup.arms.push([key, accessToken, sessionToken]);
      backup.log.push(`arm:${key}:${sessionToken}`);
      return (await cleanup.arm?.(key, sessionToken)) ?? { armed: true, deferred: true, reason: '' };
    },
    async disarmShutdownCleanup(key) {
      backup.disarms.push(key);
      backup.log.push(`disarm:${key}`);
      await cleanup.disarm?.(key);
    },
  } : {};
  const mirror = createMirrorPublisher({
    ...cleanupOptions,
    async request(path, options, retry, accountId) {
      const call = { path, accountId, retry, body: JSON.parse(options.body), keepalive: options.keepalive === true };
      calls.push(call);
      const result = await respond(call);
      if (result instanceof Error) throw result;
      return result ?? (path === DELETE ? null : { token: `${accountId}-session` });
    },
    storage: {
      get: async key => ({ [key]: structuredClone(local[key]) }),
      set: async values => { Object.assign(local, structuredClone(values)); },
      remove: async key => { delete local[key]; },
    },
    targets: () => (state.active ? state.accounts.filter(id => id !== state.active) : []),
    hasAccount: id => state.accounts.includes(id),
    applicationId: () => APP,
    ...(ready ? { ready } : {}),
    now: () => now,
    schedule(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    cancel: id => timers.delete(id),
  });
  async function elapse(ms) {
    const target = now + ms;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
      for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
    }
    now = target;
  }
  const summary = () => calls.map(call => [call.path, call.accountId, call.body.token]);
  return { mirror, calls, local, state, elapse, summary, backup, statusOf: id => mirror.status().accounts.find(account => account.id === id) };
}

async function sharing(options) {
  const h = harness(options);
  await h.mirror.setEnabled(true);
  await h.mirror.publish(intent, APP);
  return h;
}

test('does nothing until turned on, then publishes to every saved account except the active one', async () => {
  const h = harness();
  await h.mirror.publish(intent, APP);
  assert.deepEqual(h.calls, []);
  assert.equal(h.mirror.status().enabled, false);

  await h.mirror.setEnabled(true);
  assert.deepEqual(h.summary(), [[UPDATE, 'alt', undefined], [UPDATE, 'third', undefined]]);
  assert.equal(h.calls[0].body.activities[0].details, 'A video');
  assert.equal(h.calls[0].body.activities[0].application_id, APP);
  assert.deepEqual(h.local[KEY], { alt: 'alt-session', third: 'third-session' });
  assert.deepEqual(h.mirror.status(), { enabled: true, suspended: false, accounts: [
    { id: 'alt', state: 'active', message: '', backup: false },
    { id: 'third', state: 'active', message: '', backup: false },
  ] });
});

test('each account keeps its own session token and minimum update interval', async () => {
  const h = await sharing();
  const sent = h.calls.length;
  await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
  assert.equal(h.calls.length, sent);
  assert.equal(h.statusOf('alt').state, 'active');
  await h.elapse(4_200);
  assert.deepEqual(h.summary().slice(sent), [[UPDATE, 'alt', 'alt-session'], [UPDATE, 'third', 'third-session']]);
  assert.equal(h.calls.at(-1).body.activities[0].details, 'Next video');

  // Unchanged activity is not sent again until its session needs refreshing.
  await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
  await h.elapse(60_000);
  await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
  assert.equal(h.calls.length, sent + 2);
  assert.equal(h.statusOf('alt').state, 'active');
  await h.elapse(240_000);
  await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
  assert.equal(h.calls.length, sent + 4);
});

test('publishing during a failure backoff waits for the retry, which sends the newest presence', async () => {
  let failing = true;
  const h = await sharing({ respond: call => (call.accountId === 'alt' && failing ? new Error('Discord API failed (500).') : null) });
  const attempts = () => h.calls.filter(call => call.accountId === 'alt' && call.path === UPDATE);
  assert.equal(attempts().length, 1);
  for (let second = 0; second < 58; second += 2) {
    await h.elapse(2_000);
    await h.mirror.publish({ ...intent, details: second < 30 ? 'A video' : 'Next video' }, APP);
  }
  assert.equal(attempts().length, 1);
  assert.equal(h.statusOf('alt').state, 'error');
  failing = false;
  await h.elapse(2_000);
  assert.equal(attempts().length, 2);
  assert.equal(attempts().at(-1).body.activities[0].details, 'Next video');
  assert.equal(h.statusOf('alt').state, 'active');
});

test('after Discord refuses a presence, a changed one does not wait out the backoff', async () => {
  const refused = Object.assign(new Error('Invalid Form Body'), { status: 400 });
  const h = await sharing({ respond: call => (call.accountId === 'alt' && call.path === UPDATE &&
    call.body.activities[0].details === 'Broken video' ? refused : null) });
  await h.mirror.publish({ ...intent, details: 'Broken video' }, APP);
  await h.elapse(4_200);
  assert.equal(h.statusOf('alt').state, 'error');
  const sent = h.calls.length;
  await h.mirror.publish({ ...intent, details: 'Broken video' }, APP);
  await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
  await h.elapse(4_199);
  assert.equal(h.calls.filter(call => call.accountId === 'alt').length, h.calls.slice(0, sent).filter(call => call.accountId === 'alt').length);
  await h.elapse(1);
  assert.equal(h.calls.filter(call => call.accountId === 'alt').at(-1).body.activities[0].details, 'Next video');
  assert.equal(h.statusOf('alt').state, 'active');
});

for (const [label, stop] of [
  ['turning it off', h => h.mirror.setEnabled(false)],
  ['losing the active account', (h) => { h.state.active = ''; return h.mirror.syncAll(); }],
  ['a Link handoff', h => h.mirror.suspend()],
  ['nothing left to share', h => h.mirror.publish(null, APP)],
]) {
  test(`${label} deletes every mirrored session`, async () => {
    const h = await sharing();
    const sent = h.calls.length;
    await stop(h);
    assert.deepEqual(h.summary().slice(sent), [[DELETE, 'alt', 'alt-session'], [DELETE, 'third', 'third-session']]);
    assert.equal(h.local[KEY], undefined);
    assert.ok(h.mirror.status().accounts.every(account => account.state === 'idle'));
  });
}

test('a closing clear deletes mirrored sessions with keepalive, and publishing after a handoff resumes', async () => {
  const h = await sharing();
  await h.mirror.publish(null, APP, { closing: true });
  assert.ok(h.calls.filter(call => call.path === DELETE).every(call => call.keepalive));

  const resumed = await sharing();
  await resumed.mirror.suspend();
  assert.equal(resumed.mirror.status().suspended, true);
  const sent = resumed.calls.length;
  await resumed.elapse(5_000);
  await resumed.mirror.publish(intent, APP);
  assert.deepEqual(resumed.summary().slice(sent), [[UPDATE, 'alt', undefined], [UPDATE, 'third', undefined]]);
});

test('a rate limit on one account does not hold up the others and retries when Discord allows', async () => {
  let limited = true;
  const h = await sharing({ respond: call => (call.accountId === 'alt' && limited ? new DiscordRateLimitError(30_000) : null) });
  assert.equal(h.statusOf('alt').state, 'rate-limited');
  assert.match(h.statusOf('alt').message, /rate limiting/);
  assert.equal(h.statusOf('third').state, 'active');
  limited = false;
  await h.elapse(29_000);
  assert.equal(h.calls.filter(call => call.accountId === 'alt').length, 1);
  await h.elapse(1_000);
  assert.equal(h.calls.filter(call => call.accountId === 'alt').length, 2);
  assert.equal(h.statusOf('alt').state, 'active');
});

test('a failing account backs off instead of retrying constantly', async () => {
  const h = await sharing({ respond: call => (call.accountId === 'alt' ? new Error('Discord sign-in expired') : null) });
  const attempts = () => h.calls.filter(call => call.accountId === 'alt').length;
  assert.deepEqual(h.statusOf('alt'), { id: 'alt', state: 'error', message: 'Discord sign-in expired', backup: false });
  assert.equal(attempts(), 1);
  await h.elapse(60_000);
  assert.equal(attempts(), 2);
  await h.elapse(60_000);
  assert.equal(attempts(), 2);
  await h.elapse(60_000);
  assert.equal(attempts(), 3);
});

test('an update error deletes the old session before creating a replacement', async () => {
  let failUpdate = false;
  const h = await sharing({ respond: call => (failUpdate && call.path === UPDATE && call.body.token ? new Error('Unknown session') : null) });
  failUpdate = true;
  const sent = h.calls.length;
  await h.mirror.renew();
  assert.deepEqual(h.summary().slice(sent).filter(([, id]) => id === 'alt'),
    [[UPDATE, 'alt', 'alt-session'], [DELETE, 'alt', 'alt-session'], [UPDATE, 'alt', undefined]]);
});

test('renewal refreshes every mirrored session at once with its existing token', async () => {
  const h = await sharing();
  const sent = h.calls.length;
  await h.mirror.renew();
  assert.deepEqual(h.summary().slice(sent), [[UPDATE, 'alt', 'alt-session'], [UPDATE, 'third', 'third-session']]);
});

test('releasing an account deletes its mirrored session; if Discord cannot confirm, the token is dropped', async () => {
  const h = await sharing();
  h.state.active = 'alt';
  await h.mirror.release('alt');
  assert.deepEqual(h.summary().at(-1), [DELETE, 'alt', 'alt-session']);
  assert.deepEqual(h.local[KEY], { third: 'third-session' });
  // The previous active account becomes a target on the next publish.
  await h.mirror.publish(intent, APP);
  assert.deepEqual(h.summary().at(-1), [UPDATE, 'main', undefined]);
  assert.equal(h.calls.filter(call => call.accountId === 'alt').length, 2);

  const offline = await sharing({ respond: call => (call.path === DELETE ? new Error('Offline') : null) });
  await offline.mirror.release('third');
  assert.deepEqual(offline.local[KEY], { alt: 'alt-session' });
});

test('restores sessions saved before a restart and deletes them when nothing is mirrored', async () => {
  const h = harness({ saved: { [KEY]: { alt: 'old-alt', removed: 'old-removed' } } });
  await h.mirror.publish(intent, APP);
  // Turned off: the saved session is deleted; a removed account's token cannot be used.
  assert.deepEqual(h.summary(), [[DELETE, 'alt', 'old-alt']]);
  assert.equal(h.local[KEY], undefined);
});

test('waits for the saved accounts before choosing targets, so a restart keeps existing sessions', async () => {
  let accountsLoaded;
  const loaded = new Promise((resolve) => { accountsLoaded = resolve; });
  const h = harness({ accounts: [], saved: { [KEY]: { alt: 'old-alt' } }, ready: () => loaded });
  const enabling = h.mirror.setEnabled(true);
  const publishing = h.mirror.publish(intent, APP);
  await Promise.resolve();
  assert.deepEqual(h.calls, []);
  h.state.accounts = ['main', 'alt'];
  accountsLoaded();
  await Promise.all([enabling, publishing]);
  assert.deepEqual(h.summary(), [[UPDATE, 'alt', 'old-alt']]);
});

test('arms a browser-close request for each mirrored account after every update, with that account’s own sign-in', async () => {
  const h = await sharing({ cleanup: {} });
  await settle();
  assert.deepEqual(h.backup.arms, [
    ['mirror:alt', 'alt-access', 'alt-session'],
    ['mirror:third', 'third-access', 'third-session'],
  ]);
  assert.equal(mirrorCleanupKey('alt'), 'mirror:alt');
  assert.deepEqual(h.mirror.status().accounts.map(account => [account.id, account.backup]), [['alt', true], ['third', true]]);

  // Each update and renewal re-arms, replacing that account's request.
  await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
  await h.elapse(4_200);
  await h.mirror.renew();
  await settle();
  assert.equal(h.backup.arms.filter(([key]) => key === 'mirror:alt').length, 3);
  assert.deepEqual(h.backup.disarms, []);
});

test('an update that has to wait or fails arms nothing', async () => {
  const h = await sharing({ cleanup: {}, respond: call => (call.accountId === 'alt' ? new Error('Discord sign-in expired') : null) });
  await settle();
  assert.deepEqual(h.backup.arms.map(([key]) => key), ['mirror:third']);
  await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
  await settle();
  assert.equal(h.backup.arms.length, 1);
  assert.equal(h.statusOf('alt').backup, false);
});

for (const [label, stop] of [
  ['turning it off', h => h.mirror.setEnabled(false)],
  ['losing the active account', (h) => { h.state.active = ''; return h.mirror.syncAll(); }],
  ['a Link handoff', h => h.mirror.suspend()],
  ['nothing left to share', h => h.mirror.publish(null, APP)],
]) {
  test(`${label} disarms each mirrored account’s browser-close request after deleting its session`, async () => {
    const h = await sharing({ cleanup: {} });
    await stop(h);
    await settle();
    assert.deepEqual(h.backup.disarms, ['mirror:alt', 'mirror:third']);
    assert.ok(h.mirror.status().accounts.every(account => account.backup === false));
  });
}

test('a deletion Discord cannot confirm keeps that account’s request armed until it succeeds', async () => {
  let offline = true;
  const h = await sharing({ cleanup: {}, respond: call => (offline && call.path === DELETE ? new Error('Offline') : null) });
  await h.mirror.setEnabled(false);
  await settle();
  assert.deepEqual(h.backup.disarms, []);
  assert.deepEqual(h.local[KEY], { alt: 'alt-session', third: 'third-session' });
  offline = false;
  await h.elapse(60_000);
  await settle();
  assert.deepEqual(h.backup.disarms, ['mirror:alt', 'mirror:third']);
});

test('releasing, abandoning, or losing an account disarms its request; replacing a session re-arms it', async () => {
  const h = await sharing({ cleanup: {} });
  h.state.active = 'alt';
  await h.mirror.release('alt');
  await settle();
  assert.deepEqual(h.backup.disarms, ['mirror:alt']);

  // Discord cannot confirm the deletion: the session is abandoned, and disarmed.
  const offline = await sharing({ cleanup: {}, respond: call => (call.path === DELETE ? new Error('Offline') : null) });
  await offline.mirror.release('third');
  await settle();
  assert.deepEqual(offline.backup.disarms, ['mirror:third']);

  // A removed account's token cannot be used any more.
  const removed = await sharing({ cleanup: {} });
  removed.state.accounts = ['main', 'alt'];
  await removed.mirror.syncAll();
  await settle();
  assert.deepEqual(removed.backup.disarms, ['mirror:third']);

  // An update error deletes the old session first, then arms its replacement.
  let failUpdate = false;
  const replaced = await sharing({ cleanup: {}, respond: (call) => {
    if (failUpdate && call.path === UPDATE && call.body.token) return new Error('Unknown session');
    return call.path === UPDATE && failUpdate ? { token: `${call.accountId}-replacement` } : null;
  } });
  await settle();
  failUpdate = true;
  await replaced.mirror.renew();
  await settle();
  assert.deepEqual(replaced.backup.log.filter(entry => entry.includes('mirror:alt')),
    ['arm:mirror:alt:alt-session', 'disarm:mirror:alt', 'arm:mirror:alt:alt-replacement']);
});

test('a disarm waits for that account’s earlier arm, so a late arm cannot outlive its session', async () => {
  let finishArm;
  const armGate = new Promise((resolve) => { finishArm = resolve; });
  const h = await sharing({ cleanup: { arm: key => (key === 'mirror:alt' ? armGate.then(() => ({ armed: true })) : null) } });
  await h.mirror.publish(null, APP);
  await settle();
  // Deletion did not wait for the arm, and the disarm is queued behind it.
  assert.deepEqual(h.summary().slice(-2), [[DELETE, 'alt', 'alt-session'], [DELETE, 'third', 'third-session']]);
  assert.deepEqual(h.backup.disarms, ['mirror:third']);
  finishArm();
  await settle();
  assert.deepEqual(h.backup.log.filter(entry => entry.includes('mirror:alt')), ['arm:mirror:alt:alt-session', 'disarm:mirror:alt']);
  assert.equal(h.statusOf('alt').backup, false);
});

for (const [label, cleanup] of [
  ['a cleanup page that never answers', { arm: () => new Promise(() => {}) }],
  ['a rejected arm', { arm: () => Promise.reject(new Error('Discord cleanup command timed out.')) }],
  ['an unavailable sign-in', { accessToken: () => Promise.reject(new Error('Connect Discord first.')) }],
  ['an unsupported browser', { arm: () => ({ armed: false, deferred: false, reason: 'unsupported' }) }],
]) {
  test(`${label} leaves the account uncovered without holding up its presence`, async () => {
    const h = await sharing({ cleanup });
    await settle();
    assert.equal(h.statusOf('alt').state, 'active');
    assert.equal(h.statusOf('alt').backup, false);
    const sent = h.calls.length;
    await h.mirror.publish({ ...intent, details: 'Next video' }, APP);
    await h.elapse(4_200);
    await h.mirror.publish(null, APP);
    assert.deepEqual(h.summary().slice(sent).map(([path, id]) => [path, id]),
      [[UPDATE, 'alt'], [UPDATE, 'third'], [DELETE, 'alt'], [DELETE, 'third']]);
    await h.mirror.release('alt');
  });
}

test('a Link hand-over deletes the mirrored session and confirms it; a failed deletion keeps the token and rejects', async () => {
  let failing = true;
  const h = await sharing({ respond: call => (call.path === DELETE && call.accountId === 'third' && failing ? new Error('Discord API failed (500).') : null) });
  assert.deepEqual(h.mirror.sessionAccounts(), ['alt', 'third']);
  assert.equal(h.mirror.isEnabled(), true);
  await h.mirror.handOver('alt');
  assert.deepEqual(h.summary().at(-1), [DELETE, 'alt', 'alt-session']);
  assert.equal(h.local[KEY].alt, undefined);
  await assert.rejects(h.mirror.handOver('third'), /500/);
  assert.equal(h.local[KEY].third, 'third-session');
  assert.deepEqual(h.mirror.sessionAccounts(), ['third']);
  failing = false;
  await h.mirror.handOver('third');
  assert.deepEqual(h.mirror.sessionAccounts(), []);
  assert.equal(h.statusOf('alt').state, 'pending', 'still a target here, so the mirror would share it again');
});

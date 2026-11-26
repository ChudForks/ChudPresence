import assert from 'node:assert/strict';
import test from 'node:test';
import { LinkError } from '../extension/link/client.js';
import { coveredAccounts, createLinkPublisher, LINK_ACCOUNTS_CAPABILITY } from '../extension/link/publisher.js';

const intent = { name: 'YouTube', type: 'watching', details: 'Current video', state: 'Creator', statusDisplayType: 'state' };
const A = '100000000000000001';
const B = '200000000000000002';
const C = '300000000000000003';

/**
 * A Link that publishes to local Discord accounts and a headless publisher with
 * saved accounts. Link covers the open accounts the browser asks for and keeps
 * publishing an account it stopped covering until the browser claims it, which
 * is stricter than the real app. After every step, no account may be published
 * by both.
 */
function harness({ saved = [A, B, C], active = A, publishAll = true, open = [A, B], failDeletion = [], capability = true, lostReservations = 0 } = {}) {
  let clock = 1000;
  let nextTimer = 0;
  const timers = new Map();
  const local = {};
  const events = [];
  const requests = [];
  const link = { open: new Set(open), only: '', wanted: null, headless: new Set(), publishing: new Set(), leaseId: '', online: true };
  const browser = { saved: [...saved], active, publishAll, sessions: new Set(), local: new Set(), failDeletion: new Set(failDeletion) };
  const wanted = () => (browser.active ? [browser.active, ...(browser.publishAll ? browser.saved.filter(id => id !== browser.active) : [])] : []);

  function checkInvariant(where) {
    for (const id of link.publishing) assert.ok(!browser.sessions.has(id), `${id} was published by both Link and the browser after ${where}`);
  }
  function coverage(requested = link.wanted) {
    const openIds = [...link.open];
    if (link.only) return openIds.filter(id => id === link.only);
    return requested?.length ? openIds.filter(id => requested.includes(id)) : openIds.slice(0, 1);
  }
  function answer() {
    const eligible = coverage();
    for (const id of [...link.publishing]) if (link.headless.has(id) || !link.open.has(id)) link.publishing.delete(id);
    for (const id of eligible) if (!link.headless.has(id)) link.publishing.add(id);
    checkInvariant('a Link response');
    return { leaseId: link.leaseId, expiresAt: '2026-11-21T12:00:30Z', heartbeatSeconds: 10, fallbackGraceSeconds: 5,
      accounts: eligible.map(id => ({ id, name: `Name ${id.at(0)}`, username: `user${id.at(0)}`, client: 'Discord',
        state: link.headless.has(id) ? 'blocked' : 'active' })) };
  }
  function apply(body) {
    if (body.accounts) link.wanted = body.accounts;
    if (body.headlessAccounts) link.headless = new Set(body.headlessAccounts);
  }

  const client = {
    initialize: async () => {}, configure() {}, ready: () => true,
    supports: name => capability && name === LINK_ACCOUNTS_CAPABILITY,
    status: () => ({ paired: true, connected: link.online, needsPairing: false, services: [] }),
    async sync() {}, editPreference() {}, async pair() {}, async unpair() { return { revoked: true }; }, async setSync() {},
    async request(path, options = {}) {
      const body = structuredClone(options.body || {});
      requests.push({ path, method: options.method || 'GET', body, timeoutMs: options.timeoutMs });
      events.push(`${options.method || 'GET'} ${path}${path === '/v1/presence/lease' && body.leaseId ? ' (renew)' : ''}`);
      if (!link.online) throw new LinkError();
      // The request timed out before Link answered.
      if (path === '/v1/presence/lease' && !body.leaseId && lostReservations > 0) { lostReservations--; throw new LinkError(); }
      if (path === '/v1/presence/lease') {
        const renewing = Boolean(body.leaseId);
        if (renewing && body.leaseId !== link.leaseId) throw new LinkError('lease_lost', 409);
        // As Link does, nothing changes when no chosen account is open.
        if (!coverage(body.accounts ?? (renewing ? link.wanted : null)).length) throw new LinkError('discord_unavailable', 503);
        if (!renewing) { link.leaseId = 'lease-one'; link.wanted = null; link.headless = new Set(); }
        apply(body);
        return answer();
      }
      if (path === '/v1/presence') { apply(body); return answer(); }
      if (path === '/v1/status') return { discordConnected: coverage().length > 0, published: true };
      if (path.startsWith('/v1/presence/lease/')) { link.publishing.clear(); link.leaseId = ''; return null; }
      throw new Error(`unexpected ${path}`);
    },
  };

  const headless = {
    initialize: async () => {},
    status: () => ({ authenticated: true, available: true, state: 'active', message: 'Headless connected' }),
    accountLists: () => ({ wanted: wanted(), sessions: [...browser.sessions] }),
    async publish(value) {
      events.push(`headless:${value?.details || 'clear'}`);
      for (const id of wanted()) {
        if (browser.local.has(id)) continue;
        if (value) browser.sessions.add(id); else browser.sessions.delete(id);
      }
      checkInvariant('a headless publish');
    },
    async handOver(ids) {
      events.push(`handOver:${ids.join(',')}`);
      const released = [];
      for (const id of ids) {
        browser.local.add(id);
        if (browser.failDeletion.has(id)) { browser.local.delete(id); continue; }
        browser.sessions.delete(id);
        released.push(id);
      }
      return released;
    },
    takeBack(ids) {
      const back = ids === undefined ? [...browser.local] : ids.filter(id => browser.local.has(id));
      for (const id of back) browser.local.delete(id);
      if (back.length) events.push(`takeBack:${back.join(',')}`);
      return back;
    },
    async suspend() { events.push('suspend'); browser.sessions.clear(); },
    async renew() {}, async connect() {}, async disconnect() {}, async getSetup() { return {}; },
    async switchAccount(id) { browser.active = id; }, async removeAccount() {},
    setPublishToAllAccounts(value) { browser.publishAll = value; },
  };

  const storage = { get: async key => ({ [key]: structuredClone(local[key]) }), set: async values => Object.assign(local, structuredClone(values)) };
  const publisher = createLinkPublisher({ headless, client, storage, monotonic: () => clock, now: () => clock,
    schedule: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    cancel: id => timers.delete(id) });
  let current = intent;
  publisher.configure({ currentPresence: async () => ({ intent: current, applicationId: 'fixed-application-id' }) });
  return { publisher, link, browser, events, requests,
    setIntent: value => { current = value; },
    advance: ms => { clock += ms; },
    puts: () => requests.filter(request => request.path === '/v1/presence'),
    eventsSince: mark => events.slice(mark) };
}

const sorted = values => [...values].sort();

test('Link takes the open accounts one at a time while the others keep their headless sessions', async () => {
  const h = harness();
  const status = await h.publisher.publish(intent, 'fixed');
  assert.deepEqual(h.events.slice(0, 4), ['POST /v1/presence/lease', `handOver:${A},${B}`, 'headless:Current video', 'PUT /v1/presence'],
    'each account is handed over only after its headless session is deleted, before Link may publish it');
  assert.deepEqual(h.requests[0].body, { accounts: [A, B, C], headlessAccounts: [A, B, C] });
  assert.deepEqual(h.puts()[0].body.accounts, [A, B, C]);
  assert.deepEqual(h.puts()[0].body.headlessAccounts, [C]);
  assert.deepEqual(sorted(h.link.publishing), [A, B]);
  assert.deepEqual([...h.browser.sessions], [C]);
  assert.equal(status.link.transport, 'local');
  assert.equal(status.link.accountHandoff, true);
  assert.deepEqual(status.link.accounts.map(account => [account.id, account.state, account.name]),
    [[A, 'active', 'Name 1'], [B, 'active', 'Name 2']]);
  assert.equal(h.events.includes('suspend'), false, 'other accounts are never suspended for the lease');
});

test('an account whose headless session cannot be deleted stays headless and off Link', async () => {
  const h = harness({ failDeletion: [B] });
  const status = await h.publisher.publish(intent, 'fixed');
  assert.deepEqual(h.puts()[0].body.headlessAccounts, [B, C]);
  assert.deepEqual([...h.link.publishing], [A]);
  assert.deepEqual(sorted(h.browser.sessions), [B, C]);
  assert.deepEqual(status.link.accounts.map(account => [account.id, account.state]), [[A, 'active'], [B, 'blocked']]);
});

test('an account Link stops covering is claimed before its headless session starts again', async () => {
  const h = harness();
  await h.publisher.publish(intent, 'fixed');
  // The Link window now shows activity on A only; Link still shows it on B until claimed.
  h.link.only = A;
  h.advance(10_000);
  const mark = h.events.length;
  await h.publisher.refresh();
  assert.deepEqual(h.eventsSince(mark).slice(0, 5),
    ['headless:Current video', 'PUT /v1/presence', 'POST /v1/presence/lease (renew)', `takeBack:${B}`, 'headless:Current video']);
  const claim = h.requests.findLast(request => request.path === '/v1/presence/lease').body;
  assert.deepEqual(claim, { leaseId: 'lease-one', accounts: [A, B, C], headlessAccounts: [B, C] });
  assert.deepEqual([...h.link.publishing], [A]);
  assert.deepEqual(sorted(h.browser.sessions), [B, C]);
});

test('an account opened in another Discord app during the lease is handed over at once', async () => {
  const h = harness({ open: [A] });
  await h.publisher.publish(intent, 'fixed');
  assert.deepEqual(sorted(h.browser.sessions), [B, C]);
  h.link.open.add(C);
  h.advance(10_000);
  const mark = h.events.length;
  await h.publisher.refresh();
  assert.deepEqual(h.eventsSince(mark).slice(1, 4), ['PUT /v1/presence', `handOver:${C}`, 'POST /v1/presence/lease (renew)']);
  assert.deepEqual(sorted(h.link.publishing), [A, C]);
  assert.deepEqual([...h.browser.sessions], [B]);
});

test('switching the active account moves local publishing with it', async () => {
  const h = harness({ publishAll: false });
  await h.publisher.publish(intent, 'fixed');
  assert.deepEqual([...h.link.publishing], [A]);
  await h.publisher.switchAccount(B);
  h.advance(10_000);
  await h.publisher.publish(intent, 'fixed');
  assert.deepEqual([...h.link.publishing], [B]);
  assert.deepEqual([...h.browser.sessions], []);
  assert.deepEqual(h.puts().at(-1).body.accounts, [B]);
  // A was claimed, so Link cleared it before the browser could ever share it again.
  assert.ok(h.requests.findLast(request => request.path === '/v1/presence/lease').body.headlessAccounts.includes(A));
});

test('while Link is unreachable only accounts it never had keep sharing; the rest wait out the grace period', async () => {
  const h = harness();
  await h.publisher.publish(intent, 'fixed');
  h.link.online = false;
  h.advance(5000);
  await h.publisher.publish({ ...intent, details: 'Next video' }, 'fixed');
  assert.equal(h.publisher.status().link.transport, 'waiting');
  await h.publisher.publish({ ...intent, details: 'Newest video' }, 'fixed');
  assert.equal(h.events.at(-1), 'headless:Newest video');
  assert.deepEqual([...h.browser.sessions], [C]);
  assert.deepEqual(h.publisher.status().link.accounts, []);
  // The lease expires on Link's side before the 35-second grace period ends.
  h.link.publishing.clear();
  h.advance(35_000);
  await h.publisher.publish({ ...intent, details: 'Newest video' }, 'fixed');
  assert.ok(h.events.includes(`takeBack:${A},${B}`));
  assert.deepEqual(sorted(h.browser.sessions), [A, B, C]);
  assert.equal(h.publisher.status().link.transport, 'headless');
});

test('when none of the chosen accounts is open any more Link is released before every account shares directly', async () => {
  const h = harness({ open: [A], publishAll: false });
  await h.publisher.publish(intent, 'fixed');
  h.link.open.delete(A);
  h.advance(10_000);
  const mark = h.events.length;
  await h.publisher.refresh();
  assert.deepEqual(h.eventsSince(mark).slice(1),
    ['PUT /v1/presence', 'POST /v1/presence/lease (renew)', 'DELETE /v1/presence/lease/lease-one', `takeBack:${A}`, 'headless:Current video']);
  assert.deepEqual([...h.browser.sessions], [A]);
  assert.equal(h.publisher.status().link.transport, 'headless');
});

test('turning Publish to all accounts on during the lease sends Link the new list at once', async () => {
  const h = harness({ publishAll: false });
  await h.publisher.publish(intent, 'fixed');
  assert.deepEqual([...h.link.publishing], [A]);
  h.publisher.setPublishToAllAccounts(true);
  for (let turn = 0; turn < 40; turn++) await Promise.resolve();
  h.advance(10_000);
  await h.publisher.refresh();
  assert.deepEqual(h.puts().at(-1).body.accounts, [A, B, C]);
  assert.deepEqual(sorted(h.link.publishing), [A, B]);
  assert.deepEqual([...h.browser.sessions], [C]);
});

test('an older Link without the capability keeps suspending every headless session for the lease', async () => {
  const h = harness({ capability: false });
  await h.publisher.publish(intent, 'fixed');
  assert.deepEqual(h.events.slice(0, 3), ['POST /v1/presence/lease', 'suspend', 'PUT /v1/presence']);
  assert.deepEqual(h.requests[0].body, {});
  assert.equal(Object.hasOwn(h.puts()[0].body, 'accounts'), false);
  assert.equal(h.publisher.status().link.accountHandoff, false);
});

test('Link account lists from a response are bounded and keep only known states', () => {
  assert.deepEqual(coveredAccounts({ accounts: [{ id: A, name: 'A', username: 'a', client: 'Discord PTB', state: 'active' },
    { id: B, state: 'unknown' }, null, { id: 7, state: 'active' }, { id: C, state: 'blocked' }] }),
  [{ id: A, name: 'A', username: 'a', client: 'Discord PTB', state: 'active' }, { id: C, name: '', username: '', client: 'Discord', state: 'blocked' }]);
  assert.deepEqual(coveredAccounts({}), []);
});

test('an account that is not open in Discord on this PC shares directly, with a plain explanation', async () => {
  const other = '900000000000000009';
  const h = harness({ open: [other], publishAll: false });
  const status = await h.publisher.publish(intent, 'fixed');
  assert.deepEqual(h.requests[0].body, { accounts: [A], headlessAccounts: [A] });
  assert.equal(h.requests[0].timeoutMs, 6000, 'reserving waits longer than ordinary requests for Link to reach Discord');
  assert.equal(status.link.transport, 'headless');
  assert.equal(status.link.publishingMessage, 'Your Discord account is not open in Discord on this PC, so it shares directly.');
  assert.equal(status.link.fallbackSeconds, 0, 'no fallback wait: nothing is wrong with Link');
  assert.deepEqual([...h.browser.sessions], [A]);
  assert.equal(h.link.publishing.size, 0);
});

test('a lost reservation keeps every account sharing directly while the guard waits', async () => {
  const h = harness({ lostReservations: 1 });
  await h.publisher.publish(intent, 'fixed');
  assert.equal(h.publisher.status().link.transport, 'waiting');
  await h.publisher.publish({ ...intent, details: 'Next video' }, 'fixed');
  assert.equal(h.events.at(-1), 'headless:Next video');
  assert.deepEqual(sorted(h.browser.sessions), [A, B, C], 'Link publishes nothing before its first update, so no account waits');
  assert.equal(h.events.some(event => event.startsWith('handOver:')), false);
  h.advance(35_000);
  await h.publisher.publish(intent, 'fixed');
  assert.deepEqual(sorted(h.link.publishing), [A, B]);
  assert.deepEqual([...h.browser.sessions], [C]);
});

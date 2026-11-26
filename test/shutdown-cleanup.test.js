import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../extension/discord-cleanup.js', import.meta.url), 'utf8');

function createCleanupHarness({ deferred = true, deferredError = null } = {}) {
  const messageListeners = [];
  const disconnectListeners = [];
  const replies = [];
  const requests = [];
  const immediateRequests = [];
  const lifecycleListeners = new Map();
  const port = {
    onMessage: { addListener(listener) { messageListeners.push(listener); } },
    onDisconnect: { addListener(listener) { disconnectListeners.push(listener); } },
    postMessage(message) { replies.push(message); },
  };
  const chrome = {
    runtime: {
      connect({ name }) {
        assert.equal(name, 'discord-shutdown-cleanup');
        return port;
      },
    },
  };

  vm.runInNewContext(source, {
    AbortController,
    Blob,
    chrome,
    ...(deferred ? { fetchLater(url, options) {
      if (deferredError) throw deferredError;
      requests.push({ url, options });
      return { activated: false };
    } } : {}),
    fetch(url, options) {
      immediateRequests.push({ url, options });
      return Promise.resolve({ ok: true, status: 204 });
    },
    addEventListener(name, listener) { lifecycleListeners.set(name, listener); },
    setTimeout,
  });
  assert.equal(messageListeners.length, 1);
  return {
    requests, immediateRequests, replies,
    command: messageListeners[0],
    pagehide: () => lifecycleListeners.get('pagehide')(),
    failDeferred(error) { deferredError = error; },
  };
}

test('keeps Discord shutdown credentials on the private offscreen port', async () => {
  const { requests, replies, command } = createCleanupHarness();
  command({
    type: 'ARM',
    requestId: 1,
    accessToken: 'private-access-token',
    sessionToken: 'private-session-token',
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://discord.com/api/v10/users/@me/headless-sessions/delete');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer private-access-token');
  assert.deepEqual(JSON.parse(await requests[0].options.body.text()), { token: 'private-session-token' });
  assert.deepEqual({ ...replies[0] }, { replyTo: 1, ok: true, armed: true, supported: true });

  command({
    type: 'ARM',
    requestId: 2,
    accessToken: 'new-access-token',
    sessionToken: 'new-session-token',
  });
  assert.equal(requests[0].options.signal.aborted, true);
  assert.equal(requests[1].options.signal.aborted, false);

  command({ type: 'DISARM', requestId: 3 });
  assert.equal(requests[1].options.signal.aborted, true);
  assert.deepEqual({ ...replies[2] }, { replyTo: 3, ok: true, supported: true, remaining: 0 });
});

for (const [label, options] of [
  ['fetchLater is unavailable', { deferred: false }],
  ['fetchLater cannot schedule the request', { deferredError: new Error('Quota exceeded') }],
]) {
  test(`sends an authenticated keepalive fallback on document exit when ${label}`, async () => {
    const harness = createCleanupHarness(options);
    harness.command({ type: 'ARM', requestId: 1, accessToken: 'access', sessionToken: 'session' });
    assert.deepEqual({ ...harness.replies[0] }, { replyTo: 1, ok: true, armed: true, supported: false, reason: options.deferred === false ? 'unsupported' : 'Error' });
    assert.equal(harness.immediateRequests.length, 0);
    harness.pagehide();
    assert.equal(harness.immediateRequests.length, 1);
    const { url, options: request } = harness.immediateRequests[0];
    assert.equal(url, 'https://discord.com/api/v10/users/@me/headless-sessions/delete');
    assert.equal(request.keepalive, true);
    assert.equal(request.headers.Authorization, 'Bearer access');
    assert.deepEqual(JSON.parse(await request.body.text()), { token: 'session' });
    assert.equal(request.credentials, 'omit');
    assert.deepEqual({ ...harness.replies.find((message) => message.type === 'CLEANUP_EVENT' && message.state === 'confirmed') }, {
      type: 'CLEANUP_EVENT', key: 'active', state: 'confirmed', httpStatus: 204,
    });
    assert.equal(JSON.stringify(harness.replies).includes('Bearer access'), false);
    harness.pagehide();
    assert.equal(harness.immediateRequests.length, 1);
  });
}

test('keeps deferred cleanup armed when starting the immediate exit request', () => {
  const harness = createCleanupHarness();
  harness.command({ type: 'ARM', requestId: 1, accessToken: 'access', sessionToken: 'session' });
  harness.pagehide();
  assert.equal(harness.immediateRequests.length, 1);
  assert.equal(harness.requests[0].options.signal.aborted, false);
});

test('disarming prevents document closure from deleting an active replacement session', () => {
  const harness = createCleanupHarness({ deferred: false });
  harness.command({ type: 'ARM', requestId: 1, accessToken: 'access', sessionToken: 'session' });
  harness.command({ type: 'DISARM', requestId: 2 });
  harness.pagehide();
  assert.equal(harness.immediateRequests.length, 0);
});

test('an invalid rearm preserves both existing cleanup paths', async () => {
  const harness = createCleanupHarness();
  harness.command({ type: 'ARM', requestId: 1, accessToken: 'old-access', sessionToken: 'old-session' });
  // An invalid command must not replace either existing cleanup path.
  harness.command({ type: 'ARM', requestId: 2, accessToken: '', sessionToken: 'new-session' });
  assert.equal(harness.replies[1].ok, false);
  assert.equal(harness.requests[0].options.signal.aborted, false);
  harness.pagehide();
  const request = harness.immediateRequests[0].options;
  assert.equal(request.headers.Authorization, 'Bearer old-access');
  assert.deepEqual(JSON.parse(await request.body.text()), { token: 'old-session' });
});

test('a deferred scheduling failure preserves the old request and updates the exit fallback', async () => {
  const harness = createCleanupHarness();
  harness.command({ type: 'ARM', requestId: 1, accessToken: 'old-access', sessionToken: 'old-session' });
  harness.failDeferred(new Error('Quota exceeded'));
  harness.command({ type: 'ARM', requestId: 2, accessToken: 'new-access', sessionToken: 'new-session' });
  assert.equal(harness.replies[1].armed, true);
  assert.equal(harness.replies[1].supported, false);
  assert.equal(harness.requests[0].options.signal.aborted, false);
  harness.pagehide();
  const request = harness.immediateRequests[0].options;
  assert.equal(request.headers.Authorization, 'Bearer new-access');
  assert.deepEqual(JSON.parse(await request.body.text()), { token: 'new-session' });
});

const coordinatorSource = (await readFile(new URL('../extension/discord/shutdown-cleanup.js', import.meta.url), 'utf8'))
  .replace(/^export /gm, '');
const DELETE_ENDPOINT = 'https://discord.com/api/v10/users/@me/headless-sessions/delete';
const flush = () => new Promise(resolve => setImmediate(resolve));

/**
 * The worker coordinator and the real cleanup page, joined by an asynchronous
 * in-memory port. Closing the document fires pagehide and sends every deferred
 * request still armed, as the browser does.
 */
function createLinkedHarness({ exists = true, deferred = true, closeGate, onClose = () => {}, createError = null } = {}) {
  const documentUrl = 'chrome-extension://test/discord-cleanup.html';
  let onConnect;
  const creates = [];
  let closes = 0;
  let page = null;
  const pages = [];
  let held = null;

  function deliver(listeners, message) {
    const copy = JSON.parse(JSON.stringify(message));
    Promise.resolve().then(() => { for (const listener of [...listeners]) listener(copy); });
  }

  function openPage() {
    const toPage = [];
    const toWorker = [];
    const workerDisconnect = [];
    let connected = true;
    const instance = { alive: true, deferred: [], exits: [], sentOnClose: [], lifecycle: new Map() };
    const pagePort = {
      onMessage: { addListener(listener) { toPage.push(listener); } },
      onDisconnect: { addListener() {} },
      postMessage(message) {
        if (!connected) throw new Error('Attempting to use a disconnected port object');
        deliver(toWorker, message);
      },
    };
    const workerPort = {
      name: 'discord-shutdown-cleanup', sender: { url: documentUrl },
      onMessage: { addListener(listener) { toWorker.push(listener); } },
      onDisconnect: { addListener(listener) { workerDisconnect.push(listener); } },
      postMessage(message) {
        if (!connected) throw new Error('Attempting to use a disconnected port object');
        if (held) held.push(() => deliver(toPage, message));
        else deliver(toPage, message);
      },
    };
    vm.runInNewContext(source, {
      AbortController, Blob,
      chrome: { runtime: { connect: () => pagePort } },
      ...(deferred ? { fetchLater(url, options) {
        instance.deferred.push({ url, options });
        return { activated: false };
      } } : {}),
      fetch(url, options) {
        instance.exits.push({ url, options });
        return Promise.resolve({ ok: true, status: 204 });
      },
      addEventListener(name, listener) { instance.lifecycle.set(name, listener); },
      setTimeout: () => 0,
    });
    instance.toWorker = message => deliver(toWorker, message);
    instance.post = message => deliver(toPage, message);
    instance.destroy = () => {
      instance.lifecycle.get('pagehide')?.();
      instance.sentOnClose = instance.deferred.filter(request => !request.options.signal.aborted);
      instance.alive = false;
      connected = false;
      for (const listener of workerDisconnect) listener();
    };
    page = instance;
    pages.push(instance);
    onConnect(workerPort);
    return instance;
  }

  const context = vm.createContext({
    chrome: {
      runtime: {
        getURL: () => documentUrl,
        onConnect: { addListener(listener) { onConnect = listener; } },
        async getContexts() { return page?.alive ? [{}] : []; },
      },
      offscreen: {
        async createDocument(options) {
          creates.push(options);
          if (createError) throw createError;
          openPage();
        },
        async closeDocument() {
          closes++;
          onClose();
          await closeGate;
          page.destroy();
        },
      },
    },
    setTimeout, clearTimeout,
  });
  vm.runInContext(`${coordinatorSource}\nglobalThis.cleanup = { ensureCleanupDocument, acquireActivitySandboxDocument,
    releaseActivitySandboxDocument, armShutdownCleanup, disarmShutdownCleanup, onShutdownCleanup };`, context);
  if (exists) openPage();
  return {
    cleanup: context.cleanup, creates, pages,
    get page() { return page; },
    get closes() { return closes; },
    get exists() { return Boolean(page?.alive); },
    setExists() { openPage(); },
    // Hold messages to the page, keeping their order, to stage concurrent commands.
    hold() { held = []; },
    release() { const queued = held; held = null; for (const send of queued) send(); },
    get heldCount() { return held?.length || 0; },
    armedDeferred: () => page.deferred.filter(request => !request.options.signal.aborted),
  };
}

async function bearer(request) {
  return [request.options.headers.Authorization, JSON.parse(await request.options.body.text()).token];
}

test('retains the offscreen fallback until a normal cleanup explicitly disarms it', async () => {
  const harness = createLinkedHarness({ deferred: false });
  const armed = await harness.cleanup.armShutdownCleanup('access', 'session');
  assert.equal(armed.armed, true);
  assert.equal(armed.deferred, false);
  assert.equal(harness.closes, 0);
  const observations = [];
  harness.cleanup.onShutdownCleanup((event) => observations.push(event));
  harness.page.toWorker({ type: 'CLEANUP_EVENT', state: 'failed', httpStatus: 403, accessToken: 'private-access', sessionToken: 'private-session' });
  await flush();
  assert.deepEqual({ ...observations[0] }, { state: 'failed', httpStatus: 403 });
  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 1);
  // Disarmed first, so closing the document sent nothing.
  assert.equal(harness.pages[0].exits.length, 0);
});

test('the page holds one request per account and replaces or disarms each one alone', async () => {
  const { requests, immediateRequests, replies, command, pagehide } = createCleanupHarness();
  command({ type: 'ARM', requestId: 1, accessToken: 'main-access', sessionToken: 'main-session' });
  command({ type: 'ARM', requestId: 2, key: 'mirror:alt', accessToken: 'alt-access', sessionToken: 'alt-session' });
  command({ type: 'ARM', requestId: 3, key: 'mirror:third', accessToken: 'third-access', sessionToken: 'third-session' });
  assert.equal(requests.length, 3);
  assert.ok(requests.every(request => !request.options.signal.aborted));

  // Replacing one account's request leaves the others armed.
  command({ type: 'ARM', requestId: 4, key: 'mirror:alt', accessToken: 'alt-access-2', sessionToken: 'alt-session-2' });
  assert.deepEqual(requests.map(request => request.options.signal.aborted), [false, true, false, false]);

  command({ type: 'DISARM', requestId: 5, key: 'mirror:third' });
  assert.deepEqual(requests.map(request => request.options.signal.aborted), [false, true, true, false]);
  assert.equal(replies.at(-1).remaining, 2);

  pagehide();
  assert.equal(immediateRequests.length, 2);
  // The active account's request goes first.
  assert.deepEqual(await bearer(immediateRequests[0]), ['Bearer main-access', 'main-session']);
  assert.deepEqual(await bearer(immediateRequests[1]), ['Bearer alt-access-2', 'alt-session-2']);
  assert.ok(immediateRequests.every(request => request.options.keepalive === true));
  await flush();
  const events = replies.filter(message => message.type === 'CLEANUP_EVENT').map(message => `${message.key}:${message.state}`);
  assert.deepEqual(events.sort(), ['active:confirmed', 'active:started', 'mirror:alt:confirmed', 'mirror:alt:started']);

  // A DISARM without a key is the active account's, as before.
  command({ type: 'DISARM', requestId: 6 });
  assert.equal(requests[0].options.signal.aborted, true);
  assert.equal(requests[3].options.signal.aborted, false);
  assert.equal(replies.at(-1).remaining, 1);
});

test('the active account always has room, and a rejected mirrored request disturbs nothing', () => {
  const { requests, replies, command } = createCleanupHarness();
  let id = 0;
  const arm = (key, accessToken = `${key}-access`, sessionToken = `${key}-session`) => {
    command({ type: 'ARM', requestId: ++id, ...(key === undefined ? {} : { key }), accessToken, sessionToken });
    return replies.at(-1);
  };
  for (let index = 1; index <= 9; index += 1) assert.equal(arm(`mirror:${index}`).armed, true);
  // Ten saved accounts at most: nine mirrored plus the active one.
  const refused = arm('mirror:10');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Too many/);
  assert.equal(arm().armed, true);
  // Replacing an existing account's request still works at the limit.
  assert.equal(arm('mirror:3').armed, true);
  assert.equal(requests.length, 11);

  const before = requests.map(request => request.options.signal.aborted);
  for (const reply of [arm('mirror:1', 'x'.repeat(2_049)), arm('mirror:1', 'access', ''), arm('', 'access', 'session'), arm('x'.repeat(129))]) {
    assert.equal(reply.ok, false);
  }
  assert.deepEqual(requests.map(request => request.options.signal.aborted), before);
});

test('ten accounts with the largest accepted credentials fit the fetchLater and keepalive quotas', async () => {
  const { requests, immediateRequests, command, pagehide } = createCleanupHarness();
  const credential = 'x'.repeat(2_048);
  command({ type: 'ARM', requestId: 1, accessToken: credential, sessionToken: credential });
  for (let index = 1; index <= 9; index += 1) {
    command({ type: 'ARM', requestId: index + 1, key: `mirror:${index}`, accessToken: credential, sessionToken: credential });
  }
  // A replacement is scheduled before its predecessor is aborted, so one
  // account can briefly hold two requests.
  command({ type: 'ARM', requestId: 20, key: 'mirror:1', accessToken: credential, sessionToken: credential });
  assert.equal(requests.length, 11);
  // fetchLater counts the URL, header names and values, and body against a
  // 64 KiB quota for each destination origin.
  let deferredBytes = 0;
  for (const { url, options } of requests) {
    deferredBytes += url.length + options.body.size;
    for (const [name, value] of Object.entries(options.headers)) deferredBytes += name.length + value.length;
  }
  assert.ok(deferredBytes < 64 * 1024, `${deferredBytes} bytes of deferred requests`);
  // Keepalive limits request bodies in flight to 64 KiB.
  pagehide();
  assert.equal(immediateRequests.length, 10);
  const keepaliveBytes = immediateRequests.reduce((total, request) => total + request.options.body.size, 0);
  assert.ok(keepaliveBytes < 64 * 1024, `${keepaliveBytes} bytes of keepalive bodies`);
  assert.equal(new Set(immediateRequests.map(request => request.url)).size, 1);
  assert.equal(immediateRequests[0].url, DELETE_ENDPOINT);
});

test('a sealed page refuses new requests until unsealed and seals only while nothing is armed', () => {
  const { requests, replies, command } = createCleanupHarness();
  command({ type: 'ARM', requestId: 1, key: 'mirror:alt', accessToken: 'access', sessionToken: 'session' });
  command({ type: 'SEAL', requestId: 2 });
  assert.deepEqual({ ...replies.at(-1) }, { replyTo: 2, ok: true, sealed: false, remaining: 1 });
  command({ type: 'DISARM', requestId: 3, key: 'mirror:alt' });
  command({ type: 'SEAL', requestId: 4 });
  assert.equal(replies.at(-1).sealed, true);
  command({ type: 'ARM', requestId: 5, accessToken: 'access', sessionToken: 'session' });
  assert.deepEqual({ ...replies.at(-1) }, { replyTo: 5, ok: true, armed: false, closing: true });
  assert.equal(requests.length, 1);
  command({ type: 'ARM', requestId: 6, accessToken: 'access', sessionToken: 'session', unseal: true });
  assert.equal(replies.at(-1).armed, true);
  command({ type: 'ARM', requestId: 7, key: 'mirror:alt', accessToken: 'access', sessionToken: 'session' });
  assert.equal(replies.at(-1).armed, true);
});

test('active and mirrored requests arm and disarm independently; the document closes once none is left', async () => {
  const harness = createLinkedHarness();
  assert.equal((await harness.cleanup.armShutdownCleanup('main-access', 'main-session')).armed, true);
  assert.equal((await harness.cleanup.armShutdownCleanup('alt-access', 'alt-session', 'mirror:alt')).armed, true);
  assert.equal((await harness.cleanup.armShutdownCleanup('alt-access', 'alt-session-2', 'mirror:alt')).armed, true);
  assert.equal(harness.armedDeferred().length, 2);

  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 0);
  const [remaining] = harness.armedDeferred();
  assert.deepEqual(await bearer(remaining), ['Bearer alt-access', 'alt-session-2']);

  await harness.cleanup.disarmShutdownCleanup('mirror:alt');
  assert.equal(harness.closes, 1);
  assert.equal(harness.pages[0].sentOnClose.length, 0);
  assert.equal(harness.pages[0].exits.length, 0);

  // The next arm opens a new document.
  assert.equal((await harness.cleanup.armShutdownCleanup('alt-access', 'alt-session-3', 'mirror:alt')).armed, true);
  assert.equal(harness.creates.length, 1);
  await assert.rejects(harness.cleanup.armShutdownCleanup('access', 'session', ''), /bounded string/);
  await assert.rejects(harness.cleanup.disarmShutdownCleanup(7), /bounded string/);
});

test('an account arming while another disarms the last request is never closed with the document', async () => {
  const harness = createLinkedHarness();
  await harness.cleanup.armShutdownCleanup('main-access', 'main-session');
  harness.hold();
  const disarming = harness.cleanup.disarmShutdownCleanup();
  const arming = harness.cleanup.armShutdownCleanup('alt-access', 'alt-session', 'mirror:alt');
  while (harness.heldCount < 2) await flush();
  // The page sees the disarm first and reports nothing left, then the arm.
  harness.release();
  await Promise.all([disarming, arming]);
  assert.equal(harness.closes, 0);
  assert.equal(harness.exists, true);
  const [armed] = harness.armedDeferred();
  assert.deepEqual(await bearer(armed), ['Bearer alt-access', 'alt-session']);
});

test('an arm that finds the page sealed, as after a worker stopped mid-close, arms in it once unsealed', async () => {
  const harness = createLinkedHarness();
  harness.page.post({ type: 'SEAL', requestId: 999 });
  await flush();
  const result = await harness.cleanup.armShutdownCleanup('main-access', 'main-session');
  assert.equal(result.armed, true);
  assert.equal(harness.closes, 0);
  assert.equal(harness.creates.length, 0);
  assert.equal(harness.armedDeferred().length, 1);
});

test('browser-close diagnostics report only the active account', async () => {
  const harness = createLinkedHarness({ deferred: false });
  const observations = [];
  harness.cleanup.onShutdownCleanup(event => observations.push(event));
  await harness.cleanup.armShutdownCleanup('main-access', 'main-session');
  await harness.cleanup.armShutdownCleanup('alt-access', 'alt-session', 'mirror:alt');
  // Browser shutdown destroys the document without a disarm.
  const page = harness.page;
  page.lifecycle.get('pagehide')();
  await flush();
  assert.equal(page.exits.length, 2);
  assert.deepEqual(observations.map(event => ({ ...event })), [{ state: 'started', httpStatus: null }, { state: 'confirmed', httpStatus: 204 }]);
});

test('a rejected mirrored arm leaves the active request armed', async () => {
  const harness = createLinkedHarness();
  await harness.cleanup.armShutdownCleanup('main-access', 'main-session');
  await assert.rejects(harness.cleanup.armShutdownCleanup('alt-access', '', 'mirror:alt'), /credentials/);
  const [armed] = harness.armedDeferred();
  assert.deepEqual(await bearer(armed), ['Bearer main-access', 'main-session']);
});

const createSharedDocumentHarness = async options => createLinkedHarness(options);

test('shared offscreen document requests worker support and coalesces concurrent sandbox acquisitions', async () => {
  const harness = await createSharedDocumentHarness({ exists: false });
  await Promise.all([
    harness.cleanup.acquireActivitySandboxDocument('activity-a'),
    harness.cleanup.acquireActivitySandboxDocument('activity-b'),
    harness.cleanup.ensureCleanupDocument(),
  ]);
  assert.equal(harness.creates.length, 1);
  assert.deepEqual(Array.from(harness.creates[0].reasons), ['BLOBS', 'WORKERS']);
  assert.equal(harness.creates[0].url, 'discord-cleanup.html');
  harness.cleanup.releaseActivitySandboxDocument('activity-a');
  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 0);
  harness.cleanup.releaseActivitySandboxDocument('activity-b');
  assert.equal(harness.closes, 0);
  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 1);
});

test('Discord disarm leaves active sandbox workers alive and the final release preserves unknown shutdown state', async () => {
  const harness = await createSharedDocumentHarness();
  await harness.cleanup.armShutdownCleanup('access', 'session');
  await harness.cleanup.acquireActivitySandboxDocument('activity-a');
  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 0);
  assert.equal(harness.cleanup.releaseActivitySandboxDocument('activity-a'), true);
  assert.equal(harness.closes, 0);
  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 1);
});

test('a sandbox acquiring while an old document closes waits and obtains a replacement document', async () => {
  let closeStarted;
  const started = new Promise(resolve => { closeStarted = resolve; });
  let finishClose;
  const gate = new Promise(resolve => { finishClose = resolve; });
  const harness = await createSharedDocumentHarness({ closeGate: gate, onClose: closeStarted });
  const disarm = harness.cleanup.disarmShutdownCleanup();
  await started;
  const acquire = harness.cleanup.acquireActivitySandboxDocument('activity-a');
  finishClose();
  await Promise.all([disarm, acquire]);
  assert.equal(harness.closes, 1);
  assert.equal(harness.creates.length, 1);
  assert.equal(harness.exists, true);
  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 1);
});

test('failed sandbox acquisition releases its lease so a normal disarm can close the document', async () => {
  const harness = await createSharedDocumentHarness({ exists: false, createError: new Error('creation failed') });
  await assert.rejects(harness.cleanup.acquireActivitySandboxDocument('activity-a'), /creation failed/);
  harness.setExists(true);
  await harness.cleanup.disarmShutdownCleanup();
  assert.equal(harness.closes, 1);
  for (const key of ['', null, 'x'.repeat(257)]) {
    await assert.rejects(harness.cleanup.acquireActivitySandboxDocument(key), /lease/);
  }
});

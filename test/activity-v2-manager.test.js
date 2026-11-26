import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { ActivityManager } from '../extension/core/activity-manager.js';
import { activityV2ScriptDefinition, runActivityV2 } from '../extension/core/activity-v2-runtime.js';
import { normalizeActivityReport, validateActivityMetadata } from '../extension/core/activity-validator.js';

const capability = 'a'.repeat(64);
const metadata = {
  id: 'sandbox-example', name: 'Sandbox example', description: 'A secure programmable example.',
  version: '1.0.0', apiVersion: 2, matches: ['https://example.com/*'], entry: 'activity.js',
  pageAccess: { selectors: { title: { selector: 'h1', read: 'text' } }, media: true },
};
const source = 'ChudPresence.onUpdate(() => ChudPresence.clear());';
const record = () => ({ metadata: validateActivityMetadata(metadata), code: source, enabled: true, capability });
const sender = {
  tab: { id: 7 }, frameId: 0, documentId: 'doc-7', url: 'https://example.com/watch',
  userScriptWorldId: 'chudpresence.activity.v2.sandbox-example',
};
function fixture() {
  const calls = [];
  const records = { [metadata.id]: record() };
  const api = {
    storage: { local: { async get() { return { installedActivities: records }; }, async set() {} } },
    runtime: { getManifest() { return { version: '2.0.0' }; } },
    permissions: { async contains() { return true; } },
    userScripts: {
      async execute(options) { calls.push(['execute', options]); return [{ documentId: 'doc-7' }]; },
      async getScripts() { return []; },
      async register(options) { calls.push(['register', options]); },
      async configureWorld(options) { calls.push(['configureWorld', options]); },
    },
  };
  return { calls, records, manager: new ActivityManager({ api, onClear(...args) { calls.push(['clear', args]); } }), api };
}
function message(operation, payload = {}) {
  return {
    type: 'CHUDPRESENCE_ACTIVITY_REQUEST', activityId: metadata.id, activityVersion: metadata.version,
    apiVersion: 2, capability, requestId: 'v2-request', operation, payload,
  };
}

test('v2 adds page access without modifying the v1 metadata or report contract', () => {
  assert.deepEqual(validateActivityMetadata({ ...metadata, pageAccess: undefined }).pageAccess,
    { selectors: {}, media: false, url: false });
  assert.throws(() => validateActivityMetadata({ ...metadata, apiVersion: 1 }), /unsupported field pageAccess/);
  const report = { kind: 'video', media: { title: 'Video title' }, playback: { state: 'playing', position: 12, duration: 90 } };
  assert.deepEqual(normalizeActivityReport(report, 1), normalizeActivityReport(report, 2));
});

test('v2 registers only the page broker in a distinct world without native eval or WASM permissions', async () => {
  const { manager, calls } = fixture();
  await manager.register(record());
  const world = calls.find(([kind]) => kind === 'configureWorld')[1];
  assert.equal(world.worldId, sender.userScriptWorldId);
  assert.doesNotMatch(world.csp, /wasm-unsafe-eval/);
  assert.doesNotMatch(world.csp, /'unsafe-eval'/);
  const script = calls.find(([kind]) => kind === 'register')[1][0];
  assert.equal(script.js[0].file, 'core/activity-v2-page.generated.js');
  assert.equal(script.worldId, sender.userScriptWorldId);
  assert.doesNotMatch(script.js[1].code, /"source":/);
});

test('installs V2 repository packages with verified provenance and rejects untrusted repositories or changed code', async () => {
  const { manager } = fixture();
  const metadataSource = JSON.stringify(metadata);
  const hash = async (value) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Buffer.from(digest).toString('hex');
  };
  const provenance = {
    repository: 'ChudForks/ChudPresence-Activities-V2', revision: 'b'.repeat(40),
    codeSha256: await hash(source), metadataSha256: await hash(metadataSource),
  };
  const activityPackage = { metadata, metadataSource, source, sourceType: 'repository', provenance };
  await manager.install(activityPackage);
  assert.deepEqual((await manager.get(metadata.id)).source, { type: 'repository', ...provenance });
  assert.equal((await manager.get(metadata.id)).metadata.apiVersion, 2);
  await assert.rejects(manager.install({ ...activityPackage, source: `${source}\n// modified` }), /code no longer matches/);
  await assert.rejects(manager.install({ ...activityPackage,
    provenance: { ...provenance, repository: 'someone/ChudPresence-Activities-V2' },
  }), /missing valid immutable provenance/);
});

test('restoring v2 after a worker restart reinstates its strict world CSP', async () => {
  const { manager, calls } = fixture();
  const result = await manager.restoreAll();
  assert.equal(result.restored, 1);
  const world = calls.find(([kind]) => kind === 'configureWorld')[1];
  assert.equal(world.worldId, sender.userScriptWorldId);
  assert.match(world.csp, /script-src 'self'/);
  assert.match(world.csp, /connect-src 'none'/);
  assert.doesNotMatch(world.csp, /'unsafe-eval'/);
});

test('v2 denies page.execute and legacy messages at the background boundary', async () => {
  const { manager, calls } = fixture();
  const result = await manager.handleUserScriptMessage(message('page.execute', { source: '() => document.cookie' }), sender);
  assert.equal(result.error.code, 'unsupported_operation');
  assert.equal(calls.length, 0);
  const legacy = await manager.handleUserScriptMessage({ ...message('presence.clear'), type: 'CHUDPRESENCE_ACTIVITY_CLEAR' }, sender);
  assert.equal(legacy.error.code, 'unsupported_operation');
  assert.equal(await manager.handleUserScriptMessage(message('settings.getAll'), {
    ...sender, userScriptWorldId: 'chudpresence.activity.sandbox-example',
  }), false);
});

test('v2 accepts versioned lifecycle connections and rejects a v1 connection for the same package', async () => {
  const { manager } = fixture();
  const port = { name: `chudpresence-activity-v2:${metadata.id}:${metadata.version}:${capability}`, sender,
    onDisconnect: { addListener() {} } };
  assert.equal(await manager.handleUserScriptConnect(port), true);
  assert.equal(await manager.handleUserScriptConnect({ ...port, name: port.name.replace('-v2:', '-v1:') }), false);
});

test('v2 reuses scoped settings/storage and accepts the v1-shaped report', async () => {
  const { manager } = fixture();
  const settings = await manager.handleUserScriptMessage(message('settings.getAll'), sender);
  assert.equal(settings.ok, true);
  const report = await manager.handleUserScriptMessage(message('presence.report', {
    report: { kind: 'video', media: { title: 'Video title' } },
  }), sender);
  assert.equal(report.ok, true);
  assert.equal((await manager.status()).apiVersion, 2);
  assert.deepEqual((await manager.listInstalled())[0].pageAccess, record().metadata.pageAccess);
});

test('tab removal rejects queued V2 updates/reports so they cannot recreate a worker or presence', async () => {
  const { manager } = fixture();
  let updates = 0;
  manager.v2Host = { stopTab() {}, async update() { updates++; return { accepted: true }; } };
  await manager.invalidateTab(sender.tab.id, { removed: true });
  assert.equal(await manager.handleUserScriptMessage(message('sandbox.update', { snapshot: { page: {}, reads: {}, media: [] } }), sender), false);
  assert.equal(await manager.handleUserScriptMessage(message('presence.report', { report: { kind: 'generic', media: { title: 'stale' } } }), sender), false);
  assert.equal(updates, 0);
  assert.equal(manager.lastSeen.size, 0);
});

// The manager with its real host client, an offscreen host port that records
// what it is sent, and a connected page port that records any ABORT.
async function sandboxFixture() {
  const setup = fixture();
  const { manager, api, calls } = setup;
  api.runtime.getURL = path => `chrome-extension://test/${path}`;
  Object.assign(manager.v2Host, { async acquireDocument() {}, async releaseDocument() {} });
  const hostMessages = [];
  const hostPort = { name: 'chudpresence-v2-host', sender: { url: 'chrome-extension://test/discord-cleanup.html' },
    postMessage(value) { hostMessages.push(value); }, onMessage: { addListener() {} }, onDisconnect: { addListener() {} } };
  assert.equal(manager.v2Host.connect(hostPort), true);
  const pageMessages = [];
  assert.equal(await manager.handleUserScriptConnect({
    name: `chudpresence-activity-v2:${metadata.id}:${metadata.version}:${capability}`, sender,
    postMessage(value) { pageMessages.push(value); }, onDisconnect: { addListener() {} },
  }), true);
  return {
    ...setup, hostMessages, pageMessages,
    clears: () => calls.filter(([kind]) => kind === 'clear').map(([, args]) => args),
    host: value => manager.v2Host.receive(hostPort, value),
    update: title => manager.handleUserScriptMessage(message('sandbox.update', { snapshot: { page: {}, reads: { title }, media: [] } }), sender),
    report: (key, requestId) => manager.v2Host.receive(hostPort, { type: 'request', key, requestId, operation: 'presence.report',
      payload: { report: { kind: 'video', media: { title: 'Video title' } } } }),
  };
}

test('an idle-expired V2 sandbox clears its presence without aborting the page, and the next snapshot starts it afresh', async () => {
  const sandbox = await sandboxFixture();
  assert.equal((await sandbox.update('first')).ok, true);
  const first = sandbox.hostMessages.at(-1);
  assert.equal(first.source, source);
  await sandbox.report(first.key, 1);
  assert.equal(sandbox.hostMessages.at(-1).ok, true);
  assert.equal(sandbox.manager.lastSeen.size, 1);

  await sandbox.host({ type: 'expired', key: first.key });
  assert.deepEqual(sandbox.clears(), [[metadata.id, 7, 'doc-7', 0, { closing: true }]]);
  assert.equal(sandbox.manager.lastSeen.size, 0);
  assert.deepEqual(sandbox.pageMessages, [], 'idle expiry must not abort the page bootstrap');
  assert.equal(sandbox.manager.activityDiagnostics.get(metadata.id)?.lastError, undefined);
  assert.deepEqual(sandbox.manager.activityLogs, []);

  const resumed = await sandbox.update('second');
  assert.equal(resumed.ok, true);
  assert.equal(resumed.data.accepted, true);
  const second = sandbox.hostMessages.at(-1);
  assert.equal(second.type, 'update');
  assert.notEqual(second.key, first.key);
  assert.equal(second.source, source, 'a fresh sandbox receives the Activity source again');
  assert.equal(second.snapshot.reads.title, 'second');
  // Presence returns only when the fresh sandbox reports again.
  assert.equal(sandbox.manager.lastSeen.size, 0);
  await sandbox.report(second.key, 1);
  assert.equal(sandbox.manager.lastSeen.size, 1);
});

test('a genuine V2 sandbox error still clears, aborts the page, and blocks the document until reload', async () => {
  const sandbox = await sandboxFixture();
  await sandbox.update('first');
  const first = sandbox.hostMessages.at(-1);
  await sandbox.report(first.key, 1);
  await sandbox.host({ type: 'error', key: first.key, message: 'Activity sandbox worker stopped after an execution or resource error.' });
  assert.deepEqual(sandbox.clears(), [[metadata.id, 7, 'doc-7', 0, { closing: true }]]);
  assert.equal(sandbox.manager.lastSeen.size, 0);
  assert.deepEqual(sandbox.pageMessages, [{ type: 'CHUDPRESENCE_ACTIVITY_ABORT', activityId: metadata.id,
    activityVersion: metadata.version, reason: 'sandbox-error' }]);
  assert.equal(sandbox.manager.activityDiagnostics.get(metadata.id).lastError.code, 'sandbox_error');
  assert.deepEqual(sandbox.manager.activityLogs.map(entry => entry.args[0]), ['V2 sandbox stopped']);
  const sentBefore = sandbox.hostMessages.length;
  const blocked = await sandbox.update('second');
  assert.equal(blocked.ok, false);
  assert.match(blocked.error.message, /Reload the Activity/);
  assert.equal(sandbox.hostMessages.length, sentBefore, 'a failed document must not start another sandbox');
  assert.equal(sandbox.manager.v2Host.sessions.size, 0);
});

test('a V2 document that never sends again after idle expiry keeps no presence or sandbox', async () => {
  const sandbox = await sandboxFixture();
  await sandbox.update('first');
  const first = sandbox.hostMessages.at(-1);
  await sandbox.report(first.key, 1);
  await sandbox.host({ type: 'expired', key: first.key });
  // A request still in flight from the expired worker cannot restore it.
  const sentBefore = sandbox.hostMessages.length;
  await sandbox.report(first.key, 2);
  assert.equal(sandbox.hostMessages.length, sentBefore);
  assert.equal(sandbox.manager.lastSeen.size, 0);
  assert.equal(sandbox.manager.v2Host.sessions.size, 0);
  assert.equal(await sandbox.manager.pruneStale(Date.now() + 10 * 60_000), 0);
  assert.equal(sandbox.clears().length, 1);
});

test('a setting-gated page title reaches the sandbox only while the user has its setting on', async () => {
  const gatedMetadata = { ...metadata, minExtensionVersion: '2.2.0',
    settings: [{ id: 'shareTitle', type: 'boolean', label: 'Show the page title', default: false }],
    pageAccess: { url: true, title: { setting: 'shareTitle' } } };
  for (const invalid of [
    { ...gatedMetadata, settings: [] },
    { ...gatedMetadata, settings: [{ id: 'shareTitle', type: 'string', label: 'Show the page title', default: 'yes' }] },
    { ...gatedMetadata, pageAccess: { title: { setting: 'otherSetting' } } },
  ]) assert.throws(() => validateActivityMetadata(invalid), /pageAccess\.title must name one of its own boolean settings/);
  assert.equal(validateActivityMetadata({ ...metadata, minExtensionVersion: '2.2.0', pageAccess: { title: true } }).pageAccess.title, true);
  // A package that reads the title must say which extension version it needs,
  // because an earlier extension cannot read its catalog entry.
  for (const minExtensionVersion of [undefined, '2.1.3', '2.0.5', '1.9.9', '2.2.0-beta.1']) {
    for (const title of [true, { setting: 'shareTitle' }]) {
      assert.throws(() => validateActivityMetadata({ ...gatedMetadata, minExtensionVersion, pageAccess: { title } }),
        /pageAccess.title needs minExtensionVersion 2.2.0 or newer/, String(minExtensionVersion));
    }
  }
  for (const minExtensionVersion of ['2.2.0', '2.2.1', '2.10.0', '3.0.0', '3.0.0-beta.1']) {
    assert.doesNotThrow(() => validateActivityMetadata({ ...gatedMetadata, minExtensionVersion }), minExtensionVersion);
  }
  // Packages that do not read the title are unaffected, whatever minimum they declare.
  for (const minExtensionVersion of [undefined, '2.0.5']) {
    assert.doesNotThrow(() => validateActivityMetadata({ ...metadata, minExtensionVersion, pageAccess: { url: true, title: false } }));
  }

  const { manager, records } = fixture();
  records[metadata.id] = { metadata: validateActivityMetadata(gatedMetadata), code: source, enabled: true, capability };
  const received = [];
  manager.v2Host = { stopTab() {}, async update({ snapshot }) { received.push(snapshot); return { accepted: true }; } };
  const send = async () => {
    const result = await manager.handleUserScriptMessage(message('sandbox.update', {
      snapshot: { page: { origin: 'https://example.com', pathname: '/chat/1', title: 'Private chat title' }, reads: {}, media: [] },
    }), sender);
    assert.equal(result.ok, true);
    return received.at(-1);
  };
  // Off by default: the title stops at the background boundary.
  assert.deepEqual(await send(), { page: { origin: 'https://example.com', pathname: '/chat/1' }, reads: {}, media: [] });
  await manager.setActivitySetting(metadata.id, 'shareTitle', true);
  assert.equal((await send()).page.title, 'Private chat title');
  await manager.setActivitySetting(metadata.id, 'shareTitle', false);
  assert.equal(Object.hasOwn((await send()).page, 'title'), false);
  assert.equal(JSON.stringify(received.at(-1)).includes('Private chat title'), false);

  // A package that never declared the title cannot be handed one by its page world.
  const undeclared = fixture();
  undeclared.manager.v2Host = { stopTab() {}, async update({ snapshot }) { received.push(snapshot); return { accepted: true }; } };
  await undeclared.manager.handleUserScriptMessage(message('sandbox.update', {
    snapshot: { page: { title: 'Injected title' }, reads: {}, media: [] },
  }), sender);
  assert.deepEqual(received.at(-1), { page: {}, reads: {}, media: [] });
});

test('only opted-in, in-scope top-document navigation receives the metadata grace', async () => {
  for (const apiVersion of [1, 2]) {
    for (const [options, expected] of [
      [{}, 4000], [{ destination: 'https://other.example/' }, 0],
      [{ destination: 'https://example.com/private', exclude: true }, 0],
      [{ destination: 'javascript:alert(1)' }, 0], [{ frameId: 3 }, 0], [{ optIn: false }, 0],
    ]) {
      const { manager, calls, records } = fixture();
      records[metadata.id].metadata.apiVersion = apiVersion;
      records[metadata.id].metadata.presence = options.optIn === false ? {} : { navigationGraceMs: 4000 };
      if (options.exclude) records[metadata.id].metadata.excludeMatches = ['https://example.com/private*'];
      const context = { ...sender, frameId: options.frameId || 0,
        userScriptWorldId: `chudpresence.activity.${apiVersion === 2 ? 'v2.' : ''}${metadata.id}` };
      const request = (operation, payload) => ({ ...message(operation, payload), apiVersion });
      await manager.handleUserScriptMessage(request('presence.report', { report: { kind: 'generic', media: { title: 'query' } } }), context);
      const result = await manager.handleUserScriptMessage(request('presence.clear', {
        closing: true, navigationUrl: options.destination || 'https://example.com/search?q=new', navigationGraceMs: 999999,
      }), context);
      assert.equal(result.ok, true);
      assert.equal(calls.find(([kind]) => kind === 'clear')[1][4].navigationGraceMs || 0, expected);
    }
  }
});

test('v2 navigation opt-in preserves only valid document navigation hints; ordinary closure stays immediate', async () => {
  for (const [destination, ending, expected] of [
    [{ url: 'https://example.com/search?q=new', sameDocument: false }, null, true],
    [{ url: 'https://other.example/', sameDocument: false }, null, false],
    [{ url: 'https://example.com/search', sameDocument: true }, null, false],
    [{ url: 'https://example.com/search', sameDocument: false }, 'error', false],
    [{ url: 'https://example.com/search', sameDocument: false }, 'abort', false],
    [null, null, false],
  ]) {
    const events = new Map();
    const navigationEvents = new Map();
    const requests = [];
    let stopped = false;
    const context = {
      URL, location: { href: 'https://example.com/watch' },
      document: { addEventListener() {}, removeEventListener() {} },
      navigation: {
        addEventListener(name, callback) { navigationEvents.set(name, callback); },
        removeEventListener(name) { navigationEvents.delete(name); },
      },
      addEventListener(name, callback) { events.set(name, callback); },
      removeEventListener(name) { events.delete(name); },
      setInterval() { return 1; }, clearInterval() { stopped = true; }, setTimeout() {}, clearTimeout() {},
      chrome: { runtime: {
        async sendMessage(request) { requests.push(request); return { ok: true, data: {} }; },
        connect() { return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, disconnect() {} }; },
      } },
      ChudPresenceV2Page: { collectActivityV2Snapshot() { return { page: {} }; } },
    };
    context.window = context;
    context.top = context;
    const packageRecord = record();
    packageRecord.metadata.presence = { navigationGraceMs: 4000 };
    const scope = vm.createContext(context);
    vm.runInContext(activityV2ScriptDefinition(packageRecord).js[1].code, scope);
    const pageWindow = vm.runInContext('window', scope);
    await new Promise(resolve => setImmediate(resolve));
    const signal = { aborted: false };
    if (destination) navigationEvents.get('navigate')({ destination, signal });
    if (ending === 'error') navigationEvents.get('navigateerror')();
    if (ending === 'abort') signal.aborted = true;
    events.get('beforeunload')?.();
    assert.equal(stopped, false);
    assert.equal(requests.some(request => request.payload.closing), false);
    events.get('pagehide')({ target: context.document, isTrusted: true });
    assert.equal(requests.at(-1).payload.closing, true);
    assert.equal(Boolean(requests.at(-1).payload.navigationUrl), expected);
    assert.equal(stopped, true);
    assert.equal(navigationEvents.size, 0);
    const count = requests.length;
    vm.runInContext(activityV2ScriptDefinition(packageRecord).js[1].code, scope);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, count, 'A loading-tab injection must not restart the ended document');
    const onRestore = events.get('pageshow');
    onRestore({ target: context.document, isTrusted: false, persisted: true });
    assert.equal(events.get('pageshow'), onRestore, 'A custom view event must not consume the restoration listener');
    onRestore({ target: pageWindow, isTrusted: false, persisted: true });
    assert.equal(requests.length, count);
    onRestore({ target: context.document, isTrusted: true, persisted: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, count + 1, 'Back/forward cache restoration must restart the broker');
    assert.equal(requests.at(-1).operation, 'sandbox.update');
  }
});

test('canceling beforeunload keeps V2 polling until a confirmed pagehide', async () => {
  const events = new Map(), navigationEvents = new Map(), requests = [];
  let tick, stopped = false, disconnected = false;
  const context = {
    URL, location: { href: 'https://example.com/watch' },
    document: { addEventListener() {}, removeEventListener() {} },
    navigation: {
      addEventListener(name, callback) { navigationEvents.set(name, callback); },
      removeEventListener(name) { navigationEvents.delete(name); },
    },
    addEventListener(name, callback) { events.set(name, callback); },
    removeEventListener(name) { events.delete(name); },
    setInterval(callback) { tick = callback; return 1; },
    clearInterval() { stopped = true; }, setTimeout() {}, clearTimeout() {},
    chrome: { runtime: {
      async sendMessage(request) { requests.push(request); return { ok: true, data: {} }; },
      connect() { return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, disconnect() { disconnected = true; } }; },
    } },
    ChudPresenceV2Page: { collectActivityV2Snapshot() { return { page: {} }; } },
  };
  context.window = context;
  context.top = context;
  const packageRecord = record();
  packageRecord.metadata.presence = { navigationGraceMs: 4000 };
  const scope = vm.createContext(context);
  vm.runInContext(activityV2ScriptDefinition(packageRecord).js[1].code, scope);
  const pageWindow = vm.runInContext('window', scope);
  await new Promise(resolve => setImmediate(resolve));
  const onPageHide = events.get('pagehide');
  onPageHide({ target: context.document, isTrusted: false });
  onPageHide({ target: pageWindow, isTrusted: false });
  assert.equal(stopped, false, 'Jellyfin view events must not retire the whole document');
  assert.equal(events.get('pagehide'), onPageHide);
  const signal = { aborted: false };
  navigationEvents.get('navigate')({ destination: { url: 'https://example.com/search', sameDocument: false }, signal });
  events.get('beforeunload')?.({ defaultPrevented: true });
  signal.aborted = true;
  navigationEvents.get('navigateerror')();
  assert.equal(stopped, false);
  assert.equal(disconnected, false);
  await tick();
  assert.deepEqual(requests.map(request => request.operation), ['sandbox.update', 'sandbox.update']);
  events.get('beforeunload')?.();
  events.get('pagehide')({ target: context.document, isTrusted: true });
  assert.equal(stopped, true);
  assert.equal(disconnected, true);
  assert.equal(requests.at(-1).operation, 'presence.clear');
  assert.equal(requests.at(-1).payload.closing, true);
  const count = requests.length;
  await tick();
  assert.equal(requests.length, count);
});

for (const excluded of [false, true]) {
  test(`v2 can clear existing presence after an SPA ${excluded ? 'enters an excluded route' : 'leaves its matched path'}`, async () => {
    const { manager, calls, records } = fixture();
    if (excluded) records[metadata.id].metadata.excludeMatches = ['https://example.com/private*'];
    else records[metadata.id].metadata.matches = ['https://example.com/watch*'];
    assert.equal((await manager.handleUserScriptMessage(message('presence.report', {
      report: { kind: 'video', media: { title: 'Video title' } },
    }), sender)).ok, true);
    const privateRoute = { ...sender, url: 'https://example.com/private' };
    const result = await manager.handleUserScriptMessage(message('presence.clear'), privateRoute);
    assert.equal(result.ok, true);
    assert.equal(result.data.cleared, true);
    assert.equal(calls.filter(([kind]) => kind === 'clear').length, 1);
    assert.equal(await manager.handleUserScriptMessage(message('settings.getAll'), privateRoute), false);
  });
}

test('bootstrap never runs package text natively and tears down on URL scope loss', async () => {
  const definition = activityV2ScriptDefinition({ ...record(), code: 'globalThis.nativeEscape = true; throw new Error("package");' });
  let tick;
  let disconnected = 0;
  const requests = [];
  const context = {
    URL, console, location: { href: 'https://example.com/watch' },
    document: { addEventListener() {}, removeEventListener() {} }, clearInterval() {}, clearTimeout() {},
    setInterval(callback) { tick = callback; return 1; }, setTimeout() {},
    addEventListener() {}, removeEventListener() {},
    chrome: { runtime: {
      async sendMessage(request) { requests.push(request); return { ok: true, data: {} }; },
      connect() { return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, disconnect() { disconnected++; } }; },
    } },
    ChudPresenceV2Page: {
      collectActivityV2Snapshot() { return { reads: {} }; },
    },
  };
  context.window = context;
  context.top = context;
  vm.runInNewContext(definition.js[1].code, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(definition.js[1].code, /nativeEscape/);
  assert.equal(context.nativeEscape, undefined);
  assert.equal(requests[0].operation, 'sandbox.update');
  context.location.href = 'https://other.example/private';
  await tick();
  assert.equal(disconnected, 1);
  assert.equal(requests.at(-1).operation, 'presence.clear');
  assert.equal(requests.at(-1).payload.closing, true);
  assert.equal(context.__chudpresenceV2Stop, undefined);
  assert.equal(typeof runActivityV2, 'function');
});

test('visibility changes queue an immediate snapshot after an in-flight update and remove the listener on stop', async () => {
  const events = new Map();
  const requests = [];
  let finishFirst;
  const first = new Promise(resolve => { finishFirst = resolve; });
  const context = {
    URL, location: { href: 'https://example.com/watch' },
    document: { visibilityState: 'visible',
      addEventListener(name, callback) { events.set(name, callback); },
      removeEventListener(name) { events.delete(name); },
    },
    clearInterval() {}, clearTimeout() {}, setInterval() { return 1; }, setTimeout() {},
    addEventListener() {}, removeEventListener() {},
    chrome: { runtime: {
      async sendMessage(request) {
        requests.push(request);
        if (requests.length === 1) await first;
        return { ok: true, data: {} };
      },
      connect() { return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, disconnect() {} }; },
    } },
    ChudPresenceV2Page: { collectActivityV2Snapshot(access, document) { return { page: { visibilityState: document.visibilityState } }; } },
  };
  context.window = context;
  context.top = context;
  vm.runInNewContext(activityV2ScriptDefinition(record()).js[1].code, context);
  assert.equal(requests.length, 1);
  context.document.visibilityState = 'hidden';
  events.get('visibilitychange')();
  finishFirst();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  assert.equal(requests.at(-1).payload.snapshot.page.visibilityState, 'hidden');
  context.document.visibilityState = 'visible';
  events.get('visibilitychange')();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1).payload.snapshot.page.visibilityState, 'visible');
  context.__chudpresenceV2Stop();
  assert.equal(events.has('visibilitychange'), false);
});

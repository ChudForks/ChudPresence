import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { ActivityManager } from '../extension/core/activity-manager.js';
import { activityV2ScriptDefinition } from '../extension/core/activity-v2-runtime.js';
import { validateActivityMetadata } from '../extension/core/activity-validator.js';
import { DOCUMENT_UNLOAD_HOLD_MS } from '../extension/platform/browser-api.js';

// Firefox drops the extension's requests once the browser starts to quit, so
// Activity pages signal at beforeunload and hold it open briefly. These tests
// cover that signal; the hold is zero (off) outside Firefox.
const HOLD_MS = 80;
const capability = 'a'.repeat(64);

// A clock that only moves when read, so the synchronous hold ends at once.
function steppingClock(step = 10) {
  let now = 1_000;
  return { now: () => (now += step), advance(ms) { now += ms; }, read: () => now };
}

function managerApi(onRegister = () => {}) {
  return {
    storage: { local: { async get() { return {}; }, async set() {} } },
    permissions: { async contains() { return true; } },
    runtime: { getManifest: () => ({ version: '2.2.0' }) },
    userScripts: { async getScripts() { return []; }, async configureWorld() {}, async execute() { return []; },
      async register(scripts) { onRegister(scripts[0]); } },
  };
}

const v1Metadata = (extra = {}) => validateActivityMetadata({ id: 'close-v1', name: 'Close', description: 'Close fixture',
  version: '1.0.0', apiVersion: 1, entry: 'activity.js', matches: ['https://example.com/*'], ...extra });

async function v1Page({ unloadHoldMs = HOLD_MS, report = true } = {}) {
  let script;
  const manager = new ActivityManager({ api: managerApi((definition) => { script = definition.js[0].code; }), unloadHoldMs });
  await manager.register({ metadata: v1Metadata(), capability,
    code: `globalThis.api = ChudPresence;${report ? ' void ChudPresence.report({ kind: "generic", media: { title: "A page" } });' : ''}` });
  const events = new Map(), navigation = new Map(), requests = [];
  const clock = steppingClock();
  const listeners = (map) => ({
    addEventListener(name, callback) { if (!map.has(name)) map.set(name, new Set()); map.get(name).add(callback); },
    removeEventListener(name, callback) { map.get(name)?.delete(callback); },
  });
  const window = { location: { href: 'https://example.com/home' }, ...listeners(events), navigation: listeners(navigation),
    setTimeout: () => 1, setInterval: () => 2, clearTimeout() {}, clearInterval() {} };
  window.top = window;
  const document = { querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
    hasFocus: () => true, visibilityState: 'visible' };
  const context = vm.createContext({ window, location: window.location, URL, AbortController, document,
    performance: { now: clock.now },
    chrome: { runtime: { async sendMessage(request) { requests.push(request); return { ok: true, data: {} }; },
      connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, disconnect() {}, postMessage() {} }) } } });
  vm.runInContext(script, context);
  return { window, requests, clock, events, navigation,
    event(name, event = {}) { for (const callback of [...events.get(name) || []]) callback({ type: name, isTrusted: true, ...event }); },
    navigate(event) { for (const callback of [...navigation.get('navigate') || []]) callback(event); },
    unloading: () => requests.filter(request => request.operation === 'presence.unloading'),
  };
}

test('the early unload signal is a Firefox-only setting and stays off by default elsewhere', async () => {
  assert.equal(DOCUMENT_UNLOAD_HOLD_MS, 0, 'Node has no Firefox browser namespace');
  const page = await v1Page({ unloadHoldMs: 0 });
  assert.equal(page.events.get('beforeunload'), undefined);
  page.event('beforeunload');
  assert.deepEqual(page.unloading(), []);
});

test('a Firefox V1 page with a live report signals at beforeunload, holds it open, and keeps running', async () => {
  const page = await v1Page();
  const before = page.clock.read();
  page.event('beforeunload');
  assert.equal(page.unloading().length, 1);
  assert.equal(page.unloading()[0].capability, capability);
  assert.ok(page.clock.read() - before >= HOLD_MS, 'beforeunload must stay open for the hold');
  // The document may yet stay open: nothing is torn down before pagehide.
  assert.equal(page.window.api.lifecycle.signal.aborted, false);
  page.event('pagehide');
  assert.equal(page.requests.at(-1).operation, 'presence.clear');
  assert.equal(page.requests.at(-1).payload.closing, true);
  assert.equal(page.window.api.lifecycle.signal.aborted, true);
  assert.equal(page.events.get('beforeunload').size, 0);
  assert.ok([...page.navigation.values()].every(listeners => listeners.size === 0));
  page.event('beforeunload');
  assert.equal(page.unloading().length, 1, 'an ended document must not signal again');
});

test('a Firefox V1 page does not signal or wait without a report, for untrusted events, or during a navigation', async () => {
  const idle = await v1Page({ report: false });
  const idleBefore = idle.clock.read();
  idle.event('beforeunload');
  assert.deepEqual(idle.unloading(), []);
  assert.ok(idle.clock.read() - idleBefore < HOLD_MS);

  const untrusted = await v1Page();
  untrusted.event('beforeunload', { isTrusted: false });
  assert.deepEqual(untrusted.unloading(), []);

  const cleared = await v1Page();
  await cleared.window.api.clear();
  cleared.event('beforeunload');
  assert.deepEqual(cleared.unloading(), []);

  const navigating = await v1Page();
  navigating.navigate({ destination: { url: 'https://example.com/next', sameDocument: false } });
  navigating.event('beforeunload');
  assert.deepEqual(navigating.unloading(), [], 'a navigation leaves the browser open; pagehide clears it');
  // A same-document route change is not a departure, and an old one has passed.
  navigating.clock.advance(5_000);
  navigating.navigate({ destination: { url: 'https://example.com/route', sameDocument: true } });
  navigating.event('beforeunload');
  assert.equal(navigating.unloading().length, 1);
});

const v2Record = () => ({ metadata: validateActivityMetadata({ id: 'close-v2', name: 'Close V2', description: 'Close fixture',
  version: '1.0.0', apiVersion: 2, matches: ['https://example.com/*'], entry: 'activity.js',
  pageAccess: { selectors: {}, media: true } }), code: 'ChudPresence.onUpdate(() => {});', enabled: true, capability });

async function v2Page(options) {
  const events = new Map(), navigationEvents = new Map(), requests = [];
  const clock = steppingClock();
  const context = {
    URL, location: { href: 'https://example.com/watch' }, performance: { now: clock.now },
    document: { addEventListener() {}, removeEventListener() {}, hasFocus: () => true, visibilityState: 'visible' },
    navigation: { addEventListener(name, callback) { navigationEvents.set(name, callback); },
      removeEventListener(name) { navigationEvents.delete(name); } },
    addEventListener(name, callback) { events.set(name, callback); },
    removeEventListener(name) { events.delete(name); },
    setInterval() { return 1; }, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    chrome: { runtime: {
      async sendMessage(request) { requests.push(request); return { ok: true, data: {} }; },
      connect() { return { onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, disconnect() {}, postMessage() {} }; },
    } },
    ChudPresenceV2Page: { collectActivityV2Snapshot() { return { page: {} }; } },
  };
  context.window = context;
  context.top = context;
  vm.runInContext(activityV2ScriptDefinition(v2Record(), options).js[1].code, vm.createContext(context));
  await new Promise(resolve => setImmediate(resolve));
  return { events, navigationEvents, requests, clock,
    unloading: () => requests.filter(request => request.operation === 'presence.unloading') };
}

test('a Firefox V2 page signals at beforeunload and holds it open; other browsers register nothing', async () => {
  const chromium = await v2Page();
  assert.equal(chromium.events.has('beforeunload'), false);

  const page = await v2Page({ unloadHoldMs: HOLD_MS });
  const before = page.clock.read();
  page.events.get('beforeunload')({ isTrusted: true });
  assert.equal(page.unloading().length, 1);
  assert.equal(page.unloading()[0].apiVersion, 2);
  assert.ok(page.clock.read() - before >= HOLD_MS);
  page.events.get('beforeunload')({ isTrusted: false });
  assert.equal(page.unloading().length, 1);
  page.events.get('pagehide')({ isTrusted: true });
  assert.equal(page.requests.at(-1).operation, 'presence.clear');
  assert.equal(page.events.has('beforeunload'), false, 'an ended document removes its unload listener');
});

test('a Firefox V2 page leaves an announced navigation to pagehide', async () => {
  const page = await v2Page({ unloadHoldMs: HOLD_MS });
  page.navigationEvents.get('navigate')({ destination: { url: 'https://example.com/next', sameDocument: false }, signal: { aborted: false } });
  page.events.get('beforeunload')({ isTrusted: true });
  assert.deepEqual(page.unloading(), []);
  page.clock.advance(5_000);
  page.events.get('beforeunload')({ isTrusted: true });
  assert.equal(page.unloading().length, 1);
});

function unloadingManager() {
  const calls = [];
  const metadata = v1Metadata();
  const records = { [metadata.id]: { metadata, code: '', enabled: true, capability } };
  const api = managerApi();
  api.storage.local.get = async () => ({ installedActivities: records });
  const manager = new ActivityManager({ api,
    onReport(report) { calls.push(['report', report.documentId]); },
    onClear(...args) { calls.push(['clear', args]); },
    onUnloading(...args) { calls.push(['unloading', args]); } });
  const sender = { tab: { id: 7 }, frameId: 0, documentId: 'doc-7', url: 'https://example.com/watch',
    userScriptWorldId: 'chudpresence.activity.close-v1' };
  const request = (operation, payload = {}) => ({ type: 'CHUDPRESENCE_ACTIVITY_REQUEST', activityId: metadata.id,
    activityVersion: metadata.version, apiVersion: 1, capability, requestId: 'request', operation, payload });
  return { manager, calls, sender, request, metadata };
}

test('only the document that owns the live report can have it withheld, and the report itself is kept', async () => {
  const { manager, calls, sender, request, metadata } = unloadingManager();
  const idle = await manager.handleUserScriptMessage(request('presence.unloading'), sender);
  assert.deepEqual(idle, { ok: true, requestId: 'request', data: { held: false } });

  await manager.handleUserScriptMessage(request('presence.report', { report: { kind: 'generic', media: { title: 'A page' } } }), sender);
  const other = await manager.handleUserScriptMessage(request('presence.unloading'), { ...sender, documentId: 'doc-8' });
  assert.equal(other.data.held, false);
  assert.equal(calls.some(([kind]) => kind === 'unloading'), false);

  const held = await manager.handleUserScriptMessage(request('presence.unloading'), sender);
  assert.equal(held.data.held, true);
  assert.deepEqual(calls.at(-1), ['unloading', [metadata.id, 7, 'doc-7', 0]]);
  assert.equal(calls.some(([kind]) => kind === 'clear'), false);
  assert.equal(manager.lastSeen.get(metadata.id).get(7).get(0).active, true, 'the document may stay open');

  // A real close still goes through the ordinary closing clear.
  await manager.handleUserScriptMessage(request('presence.clear', { closing: true }), sender);
  assert.deepEqual(calls.at(-1), ['clear', [metadata.id, 7, 'doc-7', 0, { closing: true }]]);
});

test('the unload signal is accepted even when the Activity has used up its request allowance', async () => {
  const { manager, calls, sender, request } = unloadingManager();
  const report = request('presence.report', { report: { kind: 'generic', media: { title: 'A page' } } });
  let limited = false;
  for (let attempt = 0; attempt < 40 && !limited; attempt += 1) {
    limited = (await manager.handleUserScriptMessage(report, sender)).error?.code === 'rate_limited';
  }
  assert.equal(limited, true);
  const held = await manager.handleUserScriptMessage(request('presence.unloading'), sender);
  assert.equal(held.data.held, true);
  assert.equal(calls.at(-1)[0], 'unloading');
});

test('a V2 document that owns the live report can signal an unload through the same operation', async () => {
  const calls = [];
  const record = v2Record();
  const api = managerApi();
  api.storage.local.get = async () => ({ installedActivities: { [record.metadata.id]: record } });
  const manager = new ActivityManager({ api, onUnloading(...args) { calls.push(args); } });
  const sender = { tab: { id: 7 }, frameId: 0, documentId: 'doc-7', url: 'https://example.com/watch',
    userScriptWorldId: 'chudpresence.activity.v2.close-v2' };
  const request = (operation, payload = {}) => ({ type: 'CHUDPRESENCE_ACTIVITY_REQUEST', activityId: record.metadata.id,
    activityVersion: record.metadata.version, apiVersion: 2, capability, requestId: 'request', operation, payload });
  assert.equal((await manager.handleUserScriptMessage(request('presence.unloading'), sender)).data.held, false);
  await manager.handleUserScriptMessage(request('presence.report', { report: { kind: 'generic', media: { title: 'A page' } } }), sender);
  assert.equal((await manager.handleUserScriptMessage(request('presence.unloading'), sender)).data.held, true);
  assert.deepEqual(calls, [[record.metadata.id, 7, 'doc-7', 0]]);
});

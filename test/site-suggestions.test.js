import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createSiteSuggestions, findSiteSuggestion, normalizeHiddenSites, showSiteSuggestionPrompt, siteSuggestionHost,
  SITE_SUGGESTION_CATALOG_ALARM, SITE_SUGGESTION_HIDDEN_KEY, SITE_SUGGESTION_ORIGINS, SITE_SUGGESTIONS_KEY, urlMatchesPattern,
} from '../extension/core/site-suggestions.js';
import { createSiteSuggestionControl, missingAccessMessage } from '../extension/site-suggestions-ui.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const entry = (id, name, matches, extra = {}) => ({ id, name, version: '1.0.0', apiVersion: 1, matches, ...extra });
const catalog = { schemaVersion: 1, activities: [
  entry('youtube', 'YouTube', ['https://www.youtube.com/*', 'https://youtube.com/*']),
  entry('youtube-music', 'YouTube Music', ['https://music.youtube.com/*']),
  entry('netflix', 'Netflix', ['https://www.netflix.com/*'], { excludeMatches: ['https://www.netflix.com/account*'] }),
  entry('jellyfin', 'Jellyfin', ['https://jellyfin.org/*'], { siteAccess: 'user-configured' }),
  entry('future', 'Future', ['https://future.example/*'], { minExtensionVersion: '9.0.0' }),
  entry('wide', 'Wide', ['https://*.example.com/*']),
  entry('narrow', 'Narrow', ['https://shop.example.com/*']),
  entry('prime', 'Prime Video', ['https://www.amazon.com/gp/video/*']),
] };

test('only HTTPS pages have a suggestion host, and match patterns follow the browser rules', () => {
  assert.equal(siteSuggestionHost('https://Music.YouTube.com./watch?v=1'), 'music.youtube.com');
  assert.equal(siteSuggestionHost('http://music.youtube.com/'), '');
  assert.equal(siteSuggestionHost('https://user:pass@music.youtube.com/'), '');
  assert.equal(siteSuggestionHost('chrome://extensions'), '');
  assert.equal(urlMatchesPattern('https://*.example.com/*', 'https://example.com/a'), true);
  assert.equal(urlMatchesPattern('https://*.example.com/*', 'https://a.b.example.com/a'), true);
  assert.equal(urlMatchesPattern('https://*.example.com/*', 'https://badexample.com/a'), false);
  assert.equal(urlMatchesPattern('https://www.amazon.com/gp/video/*', 'https://www.amazon.com/gp/cart'), false);
  assert.equal(urlMatchesPattern('https://www.netflix.com/account*', 'https://www.netflix.com/account/security'), true);
  assert.deepEqual(normalizeHiddenSites(['music.youtube.com', 'music.youtube.com', 'not a host', 7, 'https://x.com']), ['music.youtube.com']);
});

test('a suggestion is the closest catalog match that this version can install and you have not ruled out', () => {
  const find = (url, options = {}) => findSiteSuggestion(catalog, url, { extensionVersion: '2.2.0', ...options })?.entry.id || null;
  assert.equal(find('https://music.youtube.com/watch?v=1'), 'youtube-music');
  assert.equal(find('https://www.youtube.com/'), 'youtube');
  assert.equal(find('https://www.youtube.com/', { installedIds: ['youtube'] }), null);
  assert.equal(find('https://www.youtube.com/', { removedIds: ['youtube'] }), null);
  assert.equal(find('https://music.youtube.com/', { hiddenSites: ['music.youtube.com'] }), null);
  assert.equal(find('https://www.netflix.com/browse'), 'netflix');
  assert.equal(find('https://www.netflix.com/account'), null, 'excluded pages are never suggested');
  assert.equal(find('https://jellyfin.org/'), null, 'Activities for servers you add yourself are not suggested');
  assert.equal(find('https://future.example/'), null, 'an Activity needing a newer ChudPresence is not suggested');
  assert.equal(find('https://shop.example.com/'), 'narrow', 'an exact host beats a wildcard host');
  assert.equal(find('https://www.example.com/'), 'wide');
  assert.equal(find('https://www.amazon.com/gp/video/detail/1'), 'prime');
  assert.equal(find('https://www.amazon.com/'), null);
  assert.equal(find('http://music.youtube.com/'), null);
  assert.equal(findSiteSuggestion({ activities: [{ ...catalog.activities[1], unsupportedBy: '2.2.0' }] },
    'https://music.youtube.com/', { extensionVersion: '2.2.0' }), null);
});

function createHarness({ on = true, access = true, scripts = true, records = {}, stored = {}, cache = { catalog, fetchedAt: 0 },
  time = 1_800_000_000_000, sessionAvailable = true, hostPermissions = [] } = {}) {
  const local = { [SITE_SUGGESTIONS_KEY]: on, ...stored };
  const session = {};
  const calls = { injected: [], removed: [], alarms: [], cleared: [], downloads: [], installs: [], library: [], refreshes: 0, requests: [] };
  const state = { access, scripts, time, cache, granted: new Set() };
  const covers = origin => state.access && origin.startsWith('https://') || state.granted.has(origin);
  const api = {
    runtime: { getManifest: () => ({ version: '2.2.0', host_permissions: hostPermissions }), getURL: path => `chrome-extension://test/${path}` },
    storage: {
      local: {
        async get(keys) { return Object.fromEntries([].concat(keys).map(key => [key, structuredClone(local[key])])); },
        async set(values) { Object.assign(local, structuredClone(values)); },
      },
      ...(sessionAvailable ? { session: {
        async get(key) { return { [key]: structuredClone(session[key]) }; },
        async set(values) { Object.assign(session, structuredClone(values)); },
      } } : {}),
    },
    permissions: {
      async contains({ permissions = [], origins = [] }) {
        if (permissions.includes('userScripts')) return state.scripts;
        return origins.every(covers);
      },
      async remove({ origins }) { calls.removed.push(origins); state.access = false; return true; },
    },
    userScripts: { execute() {}, async getScripts() { if (!state.scripts) throw new Error('off'); return []; } },
    scripting: { async executeScript(options) {
      if (state.injectError) throw new Error(state.injectError);
      calls.injected.push(options);
      return [{ result: true }];
    } },
    alarms: {
      async create(name, info) { calls.alarms.push({ name, ...info }); },
      async clear(name) { calls.cleared.push(name); return true; },
      async get() { return state.alarm || null; },
    },
    tabs: { async get(tabId) { return state.tabs?.[tabId]; } },
  };
  const suggestions = createSiteSuggestions({
    api,
    readCatalog: async () => structuredClone(state.cache),
    refreshCatalog: async () => { calls.refreshes += 1; state.cache = { catalog, fetchedAt: state.time }; return state.cache; },
    loadRecords: async () => structuredClone(records),
    downloadPackage: async (id, list) => {
      calls.downloads.push(id);
      if (state.downloadError) throw state.downloadError;
      assert.ok(list.activities.some(item => item.id === id));
      return { metadata: { id }, source: '/* code */' };
    },
    installPackage: async activityPackage => { calls.installs.push(activityPackage); records[activityPackage.metadata.id] = { metadata: activityPackage.metadata, enabled: true }; },
    openLibrary: async id => { calls.library.push(id); },
    now: () => state.time,
  });
  return { api, suggestions, local, session, calls, state, records };
}

const tab = (url, extra = {}) => ({ id: 7, url, active: true, status: 'complete', incognito: false, ...extra });
const sender = (url, extra = {}) => ({ tab: { id: 7 }, frameId: 0, url, ...extra });

test('a supported site in the selected tab gets one prompt in its top frame per browser session', async () => {
  const ui = createHarness();
  globalThis.fetch = async () => ({ arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer });
  const shown = await ui.suggestions.handleTabUpdated(7, { status: 'complete' }, tab('https://music.youtube.com/watch?v=1'));
  assert.equal(shown.entry.id, 'youtube-music');
  assert.equal(ui.calls.injected.length, 1);
  const [{ target, func, args: [payload] }] = ui.calls.injected;
  assert.deepEqual(target, { tabId: 7, frameIds: [0] });
  assert.equal(func, showSiteSuggestionPrompt);
  assert.equal(payload.name, 'YouTube Music');
  assert.equal(payload.host, 'music.youtube.com');
  assert.equal(payload.origin, 'https://music.youtube.com');
  assert.match(payload.token, /^[a-f0-9]{32}$/);
  assert.match(payload.icon, /^data:image\/png;base64,/);
  await ui.suggestions.handleTabUpdated(7, { status: 'complete' }, tab('https://music.youtube.com/library'));
  await ui.suggestions.handleTabUpdated(7, { url: 'https://music.youtube.com/explore' }, tab('https://music.youtube.com/explore'));
  assert.equal(ui.calls.injected.length, 1, 'the same site is not offered again this session');
});

test('nothing is checked while suggestions are off, access is missing, or the tab is not a selected, loaded page', async () => {
  for (const [options, page] of [
    [{ on: false }, tab('https://music.youtube.com/')],
    [{ access: false }, tab('https://music.youtube.com/')],
    [{}, tab('https://music.youtube.com/', { active: false })],
    [{}, tab('https://music.youtube.com/', { incognito: true })],
    [{}, tab('https://music.youtube.com/', { status: 'loading' })],
    [{}, tab('http://music.youtube.com/')],
    [{ stored: { [SITE_SUGGESTION_HIDDEN_KEY]: ['music.youtube.com'] } }, tab('https://music.youtube.com/')],
    [{ records: { 'youtube-music': { enabled: false, metadata: { id: 'youtube-music' } } } }, tab('https://music.youtube.com/')],
    [{ stored: { defaultYouTubeActivityDecision: 'removed' } }, tab('https://www.youtube.com/')],
    [{ cache: { catalog: null, fetchedAt: 0 } }, tab('https://music.youtube.com/')],
  ]) {
    const ui = createHarness(options);
    assert.equal(await ui.suggestions.evaluate(page), null, JSON.stringify(options));
    assert.equal(ui.calls.injected.length, 0);
  }
  const ui = createHarness();
  ui.state.tabs = { 7: tab('https://music.youtube.com/') };
  assert.equal((await ui.suggestions.handleTabActivated({ tabId: 7 })).entry.id, 'youtube-music');
  assert.equal(await ui.suggestions.handleTabUpdated(7, { title: 'x' }, tab('https://www.youtube.com/')), null);
});

test('checking a page never makes a network request, and the catalog refreshes only from the daily alarm', async () => {
  const ui = createHarness({ cache: { catalog, fetchedAt: 0 } });
  const requests = [];
  globalThis.fetch = async url => { requests.push(String(url)); return { arrayBuffer: async () => new ArrayBuffer(0) }; };
  for (const url of ['https://music.youtube.com/', 'https://www.netflix.com/browse', 'https://unknown.example.org/']) {
    await ui.suggestions.evaluate({ ...tab(url), id: requests.length + 10 });
  }
  assert.equal(ui.calls.refreshes, 0);
  assert.ok(requests.every(url => url.startsWith('chrome-extension://test/')), 'only the packaged icon is read');
  await ui.suggestions.handleAlarm({ name: SITE_SUGGESTION_CATALOG_ALARM });
  assert.equal(ui.calls.refreshes, 1);
  await ui.suggestions.handleAlarm({ name: SITE_SUGGESTION_CATALOG_ALARM });
  assert.equal(ui.calls.refreshes, 1, 'a catalog refreshed within half a day is not fetched again');
  ui.state.time += 13 * 60 * 60 * 1000;
  await ui.suggestions.handleAlarm({ name: SITE_SUGGESTION_CATALOG_ALARM });
  assert.equal(ui.calls.refreshes, 2);
  assert.equal(await ui.suggestions.handleAlarm({ name: 'other' }), false);
  const off = createHarness({ on: false });
  await off.suggestions.handleAlarm({ name: SITE_SUGGESTION_CATALOG_ALARM });
  assert.equal(off.calls.refreshes, 0);
  assert.deepEqual(off.calls.cleared, [SITE_SUGGESTION_CATALOG_ALARM]);
});

async function promptFor(ui, url = 'https://music.youtube.com/') {
  globalThis.fetch = async () => ({ arrayBuffer: async () => new ArrayBuffer(0) });
  await ui.suggestions.evaluate(tab(url));
  return ui.calls.injected.at(-1).args[0].token;
}

test('only the prompt shown on that tab and site can answer, and Don’t show again remembers the site', async () => {
  const ui = createHarness();
  const token = await promptFor(ui);
  for (const [message, from] of [
    [{ token: 'wrong', action: 'close' }, sender('https://music.youtube.com/')],
    [{ token, action: 'close' }, sender('https://music.youtube.com/', { tab: { id: 8 } })],
    [{ token, action: 'close' }, sender('https://music.youtube.com/', { frameId: 3 })],
    [{ token, action: 'close' }, sender('https://evil.example/')],
    [{ token, action: 'install-everything' }, sender('https://music.youtube.com/')],
  ]) await assert.rejects(ui.suggestions.handleAction(message, from));
  assert.deepEqual(await ui.suggestions.handleAction({ token, action: 'hide' }, sender('https://music.youtube.com/x')), { action: 'hide' });
  assert.deepEqual(ui.local[SITE_SUGGESTION_HIDDEN_KEY], ['music.youtube.com']);
  await assert.rejects(ui.suggestions.handleAction({ token, action: 'hide' }, sender('https://music.youtube.com/')), /expired/);
  const closing = createHarness();
  const closeToken = await promptFor(closing);
  assert.deepEqual(await closing.suggestions.handleAction({ token: closeToken, action: 'close' }, sender('https://music.youtube.com/')), { action: 'close' });
  assert.equal(closing.local[SITE_SUGGESTION_HIDDEN_KEY], undefined, 'closing does not hide the site for good');
});

test('Add Activity downloads the catalog package and installs it when the browser already allows everything it needs', async () => {
  const ui = createHarness();
  const token = await promptFor(ui);
  const result = await ui.suggestions.handleAction({ token, action: 'add' }, sender('https://music.youtube.com/'));
  assert.deepEqual(result, { action: 'add', status: 'installed', id: 'youtube-music' });
  assert.deepEqual(ui.calls.downloads, ['youtube-music']);
  assert.equal(ui.calls.installs[0].sourceType, 'repository');
  assert.deepEqual(ui.calls.library, []);
});

test('Add Activity hands over to the Library whenever it would need to ask something', async () => {
  for (const [options, prepare] of [
    [{ scripts: false }, () => {}],
    // The Activity's own site is not covered, though the catalog is.
    [{}, ui => { ui.state.access = false; ui.state.granted = new Set(['https://api.github.com/*', 'https://raw.githubusercontent.com/*']); }],
    // The Activity's site is covered, but downloading from the catalog is not.
    [{}, ui => { ui.state.access = false; ui.state.granted = new Set(['https://music.youtube.com/*']); }],
    [{}, ui => { ui.state.downloadError = Object.assign(new Error('changed'), { code: 'catalog_metadata_mismatch' }); }],
  ]) {
    const ui = createHarness(options);
    const token = await promptFor(ui);
    prepare(ui);
    const result = await ui.suggestions.handleAction({ token, action: 'add' }, sender('https://music.youtube.com/'));
    assert.equal(result.status, 'library');
    assert.deepEqual(ui.calls.library, ['youtube-music']);
    assert.equal(ui.calls.installs.length, 0);
  }
  const withFeatures = createHarness({ cache: { fetchedAt: 0, catalog: { activities: [
    entry('youtube-music', 'YouTube Music', ['https://music.youtube.com/*'], { recommendedExtensionVersion: '2.3.0',
      optionalFeatures: [{ name: 'Lyrics', minExtensionVersion: '2.3.0' }] }),
  ] } } });
  const token = await promptFor(withFeatures);
  assert.equal((await withFeatures.suggestions.handleAction({ token, action: 'add' }, sender('https://music.youtube.com/'))).status, 'library');
  const failing = createHarness();
  const failingToken = await promptFor(failing);
  failing.state.downloadError = new Error('Activity code integrity check failed.');
  await assert.rejects(failing.suggestions.handleAction({ token: failingToken, action: 'add' }, sender('https://music.youtube.com/')), /integrity/);
  failing.state.downloadError = null;
  assert.equal((await failing.suggestions.handleAction({ token: failingToken, action: 'add' }, sender('https://music.youtube.com/'))).status,
    'installed', 'a failed add can be tried again from the same prompt');
});

test('turning on needs the grant, schedules the daily catalog check, and fetches a missing catalog', async () => {
  const denied = createHarness({ on: false, access: false });
  await assert.rejects(denied.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_SET', enabled: true }), /did not grant/);
  assert.equal(denied.local[SITE_SUGGESTIONS_KEY], false);
  const ui = createHarness({ on: false, cache: { catalog: null, fetchedAt: 0 } });
  const state = await ui.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_SET', enabled: true });
  assert.equal(state.enabled, true);
  assert.equal(ui.local[SITE_SUGGESTIONS_KEY], true);
  assert.deepEqual(ui.calls.alarms, [{ name: SITE_SUGGESTION_CATALOG_ALARM, delayInMinutes: 1, periodInMinutes: 1440 }]);
  await flush();
  assert.equal(ui.calls.refreshes, 1);
});

test('turning off removes all-sites access and names enabled Activities that lost their own access', async () => {
  const records = {
    music: { enabled: true, metadata: { id: 'music', name: 'Music', apiVersion: 1, matches: ['https://music.example/*'] } },
    kept: { enabled: true, metadata: { id: 'kept', name: 'Kept', apiVersion: 1, matches: ['https://kept.example/*'] } },
    off: { enabled: false, metadata: { id: 'off', name: 'Off', apiVersion: 1, matches: ['https://off.example/*'] } },
  };
  const ui = createHarness({ records });
  ui.state.granted = new Set(['https://kept.example/*']);
  const token = await promptFor(ui);
  const state = await ui.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_SET', enabled: false });
  assert.deepEqual(ui.calls.removed, [[...SITE_SUGGESTION_ORIGINS]]);
  assert.deepEqual(ui.calls.cleared, [SITE_SUGGESTION_CATALOG_ALARM]);
  assert.equal(ui.local[SITE_SUGGESTIONS_KEY], false);
  assert.equal(state.enabled, false);
  assert.deepEqual(state.accessMissing.map(item => item.name), ['Music']);
  assert.deepEqual(state.missingOrigins, ['https://music.example/*']);
  await assert.rejects(ui.suggestions.handleAction({ token, action: 'add' }, sender('https://music.youtube.com/')), /expired/);
  assert.equal(missingAccessMessage(state), 'Music needs website access again to keep working. Choose Restore access to allow it.');
});

test('when the browser withholds Discord access along with all sites, turning off asks for it back first', async () => {
  const hostPermissions = ['https://www.youtube.com/*', 'https://discord.com/api/*', 'https://discord.com/oauth2/*'];
  const records = { music: { enabled: true, metadata: { id: 'music', name: 'Music', apiVersion: 1, matches: ['https://music.example/*'] } } };
  const kept = createHarness({ hostPermissions, records });
  kept.state.granted = new Set(['https://discord.com/api/*', 'https://discord.com/oauth2/*']);
  assert.deepEqual((await kept.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_SET', enabled: false })).accessMissing.map(item => item.name),
    ['Music'], 'Discord access the browser kept is not asked for');
  const withheld = createHarness({ hostPermissions, records });
  const state = await withheld.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_SET', enabled: false });
  assert.deepEqual(state.accessMissing.map(item => item.name), ['Discord sharing', 'Music']);
  assert.deepEqual(state.missingOrigins, ['https://discord.com/api/*', 'https://discord.com/oauth2/*', 'https://music.example/*']);
  assert.equal(missingAccessMessage(state), 'Discord sharing and Music need website access again to keep working. Choose Restore access to allow it.');
});

test('access removed in browser settings turns suggestions off, and a pending turn-on finishes on the grant', async () => {
  const revoked = createHarness();
  revoked.state.access = false;
  assert.equal(await revoked.suggestions.handlePermissionsRemoved(), true);
  assert.equal(revoked.local[SITE_SUGGESTIONS_KEY], false);
  assert.deepEqual(revoked.calls.removed, [], 'nothing more to remove');
  assert.equal(await createHarness().suggestions.handlePermissionsRemoved(), false);
  const pending = createHarness({ on: false, access: false });
  await pending.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_PENDING' });
  assert.equal(await pending.suggestions.handlePermissionsAdded(), false, 'other grants do not turn it on');
  pending.state.access = true;
  assert.equal(await pending.suggestions.handlePermissionsAdded(), true);
  assert.equal(pending.local[SITE_SUGGESTIONS_KEY], true);
  const expired = createHarness({ on: false, access: false });
  await expired.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_PENDING' });
  expired.state.access = true;
  expired.state.time += 6 * 60 * 1000;
  assert.equal(await expired.suggestions.handlePermissionsAdded(), false);
  const cancelled = createHarness({ on: false, access: false });
  await cancelled.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_PENDING' });
  await cancelled.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_PENDING', cancel: true });
  cancelled.state.access = true;
  assert.equal(await cancelled.suggestions.handlePermissionsAdded(), false);
});

test('worker start restores a dropped daily alarm and turns off a mode that lost its access', async () => {
  const ui = createHarness({ cache: { catalog, fetchedAt: 1_800_000_000_000 - 60 * 60 * 1000 } });
  await ui.suggestions.startup();
  assert.deepEqual(ui.calls.alarms, [{ name: SITE_SUGGESTION_CATALOG_ALARM, delayInMinutes: 1380, periodInMinutes: 1440 }]);
  const lost = createHarness({ access: false });
  await lost.suggestions.startup();
  assert.equal(lost.local[SITE_SUGGESTIONS_KEY], false);
  const cleared = createHarness();
  await cleared.suggestions.handlePageMessage({ type: 'SITE_SUGGESTIONS_CLEAR_HIDDEN' });
  assert.deepEqual(cleared.local[SITE_SUGGESTION_HIDDEN_KEY], []);
});

test('both manifests can show the prompt and keep all-sites access optional', async () => {
  for (const file of ['../extension/manifest.json', '../ChudPresence-Firefox/extension/manifest.json']) {
    const manifest = JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
    assert.ok(manifest.permissions.includes('scripting'), file);
    assert.ok(manifest.optional_host_permissions.includes(SITE_SUGGESTION_ORIGINS[0]), file);
    assert.ok(!manifest.host_permissions.includes(SITE_SUGGESTION_ORIGINS[0]), file);
    assert.ok(!(manifest.permissions || []).includes('tabs'), file);
  }
});

class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.className = '';
    this.parent = null;
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); this.parent = null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  attachShadow(options) { this.shadowMode = options.mode; this.shadow = new FakeNode('#shadow'); return this.shadow; }
  all() { return this.children.flatMap(node => [node, ...node.all(), ...(node.shadow ? [node.shadow, ...node.shadow.all()] : [])]); }
}

function promptPage({ origin = 'https://music.youtube.com', reply = { ok: true, result: { status: 'installed' } } } = {}) {
  const messages = [];
  const root = new FakeNode('html');
  const timers = [];
  Object.assign(globalThis, {
    location: { origin },
    document: {
      documentElement: root,
      createElement: tag => new FakeNode(tag),
      createElementNS: (_namespace, tag) => new FakeNode(tag),
      querySelector: tag => root.children.find(node => node.tagName === tag) || null,
    },
    chrome: { runtime: { async sendMessage(message) { messages.push(message); return typeof reply === 'function' ? reply(message) : reply; } } },
    setTimeout: callback => { timers.push(callback); return timers.length; },
    clearTimeout: () => {},
  });
  const nodes = () => root.all();
  const button = text => nodes().find(node => node.tagName === 'button' && (node.textContent === text || node.attributes['aria-label'] === text));
  return { root, messages, timers, nodes, button,
    click: async (text, isTrusted = true) => { await button(text).listeners.click({ isTrusted }); await flush(); } };
}

test('the prompt names the Activity, offers its three choices, and ignores clicks a page script fakes', async () => {
  const realTimeout = globalThis.setTimeout;
  try {
    const page = promptPage();
    const payload = { token: 'abc', name: 'YouTube Music', host: 'music.youtube.com', origin: 'https://music.youtube.com', icon: 'data:image/png;base64,AA==' };
    assert.equal(showSiteSuggestionPrompt(payload), true);
    const [host] = page.root.children;
    assert.equal(host.tagName, 'chudpresence-suggestion');
    assert.equal(host.shadowMode, 'closed');
    assert.ok(page.nodes().some(node => node.textContent === 'YouTube Music is a supported Activity'));
    assert.ok(page.button('Add Activity') && page.button('Don’t show again') && page.button('Close'));
    await page.click('Don’t show again', false);
    assert.equal(page.messages.length, 0);
    await page.click('Add Activity');
    assert.deepEqual(page.messages, [{ type: 'SITE_SUGGESTION_ACTION', token: 'abc', action: 'add' }]);
    assert.ok(page.nodes().some(node => node.textContent === 'YouTube Music added'));
    page.timers[0]();
    assert.equal(page.root.children.length, 0, 'it goes away after confirming');

    const second = promptPage();
    showSiteSuggestionPrompt(payload);
    showSiteSuggestionPrompt(payload);
    assert.equal(second.root.children.length, 1, 'a repeated injection replaces the prompt');
    await second.click('Close');
    assert.equal(second.root.children.length, 0);
    assert.deepEqual(second.messages, [{ type: 'SITE_SUGGESTION_ACTION', token: 'abc', action: 'close' }]);

    const failing = promptPage({ reply: { ok: false, error: 'No network' } });
    showSiteSuggestionPrompt(payload);
    await failing.click('Add Activity');
    assert.ok(failing.button('Try again'));
    assert.ok(failing.nodes().some(node => node.textContent === 'No network'));

    const elsewhere = promptPage({ origin: 'https://evil.example' });
    assert.equal(showSiteSuggestionPrompt(payload), false);
    assert.equal(elsewhere.root.children.length, 0);
  } finally {
    globalThis.setTimeout = realTimeout;
    delete globalThis.location;
    delete globalThis.document;
    delete globalThis.chrome;
  }
});

test('the Settings switch requests access before anything is awaited and unchecks when it is declined', async () => {
  const element = (extra = {}) => ({ listeners: {}, hidden: false, disabled: false, textContent: '', dataset: {}, ...extra,
    addEventListener(type, listener) { this.listeners[type] = listener; }, setAttribute() {} });
  const toggle = element({ type: 'checkbox', checked: false });
  const notice = element();
  const log = [];
  let state = { enabled: false, access: false, hiddenSites: ['a.example'], catalogReady: true, accessMissing: [], missingOrigins: [] };
  let grant = false;
  const control = createSiteSuggestionControl({
    api: { permissions: { request: async query => { log.push(`request:${query.origins}`); return grant; } } },
    send: async message => { log.push(message.type + (message.cancel ? ':cancel' : '')); if (message.type === 'SITE_SUGGESTIONS_SET') state = { ...state, enabled: message.enabled }; return structuredClone(state); },
    toggle, notice, unhide: element(), status: element(), restore: element(),
  });
  await control.refresh();
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  const pending = toggle.listeners.change();
  assert.deepEqual(log.slice(1), ['SITE_SUGGESTIONS_PENDING', 'request:https://*/*'], 'requested synchronously within the change event');
  await pending;
  assert.equal(toggle.checked, false);
  assert.match(notice.textContent, /didn’t grant access/);
  assert.ok(log.includes('SITE_SUGGESTIONS_PENDING:cancel'));
  grant = true;
  toggle.checked = true;
  await toggle.listeners.change();
  assert.equal(toggle.checked, true);
  assert.equal(notice.dataset.tone, 'success');
});

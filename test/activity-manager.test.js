import assert from 'node:assert/strict';
import test from 'node:test';
import { ActivityManager } from '../extension/core/activity-manager.js';

function createApi({ stored = {}, userScripts, origins = true } = {}) {
  const data = { installedActivities: stored };
  return {
    __storageData: data,
    storage: {
      local: {
        async get(key) { return { [key]: data[key] }; },
        async set(values) { Object.assign(data, values); },
        async remove(keys) { for (const key of keys) delete data[key]; },
      },
    },
    permissions: {
      async contains(query) { return query.permissions?.includes('userScripts') || origins; },
      async getAll() { return { origins: [] }; },
    },
    runtime: { getManifest() { return { version: '1.8.0' }; } },
    ...(userScripts ? { userScripts } : {}),
  };
}

const metadata = {
  id: 'sample-activity',
  name: 'Sample Activity',
  description: 'A sample website observer.',
  version: '1.0.0',
  apiVersion: 1,
  matches: ['https://example.com/*'],
  entry: 'activity.js',
};
const capability = 'a'.repeat(64);

test('exposes Activity status labels with installed metadata', async () => {
  const settingsUi = { statusLabels: { artist: 'Creator', track: 'Video title' } };
  const api = createApi({ stored: {
    'sample-activity': {
      metadata: { ...metadata, settingsUi }, code: 'void 0;', enabled: true,
      preferences: { statusDisplay: 'artist' },
    },
  } });
  const installed = await new ActivityManager({ api }).listInstalled();
  assert.deepEqual(installed[0].settingsUi, settingsUi);
  assert.equal(installed[0].preferences.statusDisplay, 'artist');
});

test('catalog and bundled Activities give the presence a public logo; local packages do not', async () => {
  const revision = 'b'.repeat(40);
  const record = (id, source, icon = 'iVBORw0KGgo=') => ({
    metadata: { ...metadata, id, ...(icon ? { icon: 'icon.png' } : {}) }, code: 'void 0;', enabled: true, source,
    ...(icon ? { icon } : {}),
  });
  const api = createApi({ stored: {
    netflix: record('netflix', { type: 'repository', repository: 'ChudForks/ChudPresence-Activities', revision, iconSha256: 'c'.repeat(64) }),
    google: record('google', { type: 'repository', repository: 'ChudForks/ChudPresence-Activities-V2', revision, iconSha256: 'c'.repeat(64) }),
    youtube: record('youtube', { type: 'bundled' }),
    sideloaded: record('sideloaded', { type: 'local' }),
    iconless: record('iconless', { type: 'repository', repository: 'ChudForks/ChudPresence-Activities', revision }, null),
    unknown: record('unknown', { type: 'repository', repository: 'Someone/Elsewhere', revision, iconSha256: 'c'.repeat(64) }),
  } });
  const manager = new ActivityManager({ api });
  await manager.load();
  assert.equal(manager.presenceLogoFor('netflix'),
    `https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities/${revision}/activities/netflix/icon.png`);
  assert.equal(manager.presenceLogoFor('google'),
    `https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities-V2/${revision}/activities/google/icon.png`);
  assert.equal(manager.presenceLogoFor('youtube'),
    'https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities/main/activities/youtube/icon.png');
  for (const id of ['sideloaded', 'iconless', 'unknown', 'missing']) assert.equal(manager.presenceLogoFor(id), '', id);
});

test('a logo the Activity declares wins, and works for local packages too', async () => {
  const logo = 'https://assets.nflxext.com/en_us/layout/ecweb/netflix-app-icon_152.jpg';
  const declared = { ...metadata, presence: { kind: 'video', logo } };
  const api = createApi({ stored: {
    local: { metadata: { ...declared, id: 'local' }, code: 'void 0;', enabled: true, source: { type: 'local' } },
    catalog: { metadata: { ...declared, id: 'catalog', icon: 'icon.png' }, code: 'void 0;', enabled: true, icon: 'iVBORw0KGgo=',
      source: { type: 'repository', repository: 'ChudForks/ChudPresence-Activities', revision: 'b'.repeat(40), iconSha256: 'c'.repeat(64) } },
  } });
  const manager = new ActivityManager({ api });
  await manager.load();
  assert.equal(manager.presenceLogoFor('local'), logo);
  assert.equal(manager.presenceLogoFor('catalog'), logo, 'the declared logo comes before the catalog icon');
});

test('reports unavailable Chromium userScripts.execute as a settings issue during install', async () => {
  const manager = new ActivityManager({ api: createApi() });
  await assert.rejects(manager.install({ metadata, source: 'ChudPresence.report({ kind: "video", media: { title: "x" } });' }),
    /Chromium does not expose the required userScripts.execute API.*Allow User Scripts/);
});

test('reports missing Chromium userScripts.execute even when registration methods exist', async () => {
  const api = createApi({ userScripts: { async getScripts() { return []; }, async register() {} } });
  const manager = new ActivityManager({ api });
  await assert.rejects(manager.install({ metadata, source: 'ChudPresence.report({ kind: "video", media: { title: "x" } });' }),
    /Chromium does not expose the required userScripts.execute API.*Chromium 135/);
});

test('restores stored Activities after a service worker cold start', async () => {
  const activity = {
    metadata,
    code: 'ChudPresence.report({ kind: "video", media: { title: "x" } });',
    enabled: true,
  };
  const calls = [];
  const userScripts = {
    async execute() { return []; },
    async getScripts() { calls.push('getScripts'); return []; },
    async configureWorld(options) { calls.push(['configureWorld', options]); },
    async register(scripts) { calls.push(['register', scripts]); },
  };
  const api = createApi({ stored: { 'sample-activity': activity }, userScripts });
  const result = await new ActivityManager({ api }).restoreAll();

  assert.deepEqual(result, { restored: 1, permissionMissing: false });
  assert.equal(calls.filter((call) => call === 'getScripts').length, 2);
  assert.deepEqual(calls.find((call) => Array.isArray(call) && call[0] === 'configureWorld'),
    ['configureWorld', { worldId: 'chudpresence.activity.sample-activity', messaging: true }]);
  const registration = calls.find((call) => Array.isArray(call) && call[0] === 'register');
  assert.equal(registration[1][0].world, 'USER_SCRIPT');
  assert.equal(registration[1][0].worldId, 'chudpresence.activity.sample-activity');
  const migrated = api.__storageData.installedActivities['sample-activity'];
  assert.match(migrated.capability, /^[a-f0-9]{64}$/);
  assert.match(registration[1][0].js[0].code, new RegExp(migrated.capability));
});

test('rejects page execution cleanly when Chrome does not expose userScripts.execute', async () => {
  const api = createApi({ stored: {
    'sample-activity': { metadata, code: 'void 0;', enabled: true, capability },
  }, userScripts: { async execute() { throw new Error('should not run'); } } });
  delete api.userScripts.execute;
  const manager = new ActivityManager({ api });
  const result = await manager.handleUserScriptMessage({
    type: 'CHUDPRESENCE_ACTIVITY_REQUEST', activityId: 'sample-activity', activityVersion: '1.0.0', capability, apiVersion: 1, requestId: 'request-1',
    operation: 'page.execute', payload: { source: '() => document.title', argsJson: '[]' },
  }, {
    userScriptWorldId: 'chudpresence.activity.sample-activity',
    tab: { id: 7 }, frameId: 0, documentId: 'document-7', url: 'https://example.com/watch',
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'unsupported_operation');
  assert.match(result.error.message, /does not support page-context execution/);
});

test('accepts Chrome user-script messages without worldId only with the installed capability', async () => {
  const otherMetadata = { ...metadata, id: 'other-activity', name: 'Other Activity' };
  const api = createApi({ stored: {
    'sample-activity': { metadata, code: 'void 0;', enabled: true, capability },
    'other-activity': { metadata: otherMetadata, code: 'void 0;', enabled: true, capability: 'b'.repeat(64) },
  } });
  const manager = new ActivityManager({ api });
  const sender = {
    id: 'extension-id', url: 'https://example.com/watch', origin: 'https://example.com',
    frameId: 0, documentId: 'document-7', documentLifecycle: 'active', tab: { id: 7 },
  };
  const message = {
    type: 'CHUDPRESENCE_ACTIVITY_REQUEST', activityId: 'sample-activity', activityVersion: '1.0.0', capability,
    apiVersion: 1, requestId: 'request-1', operation: 'settings.getAll', payload: {},
  };

  assert.equal(Object.hasOwn(sender, 'userScriptWorldId'), false);
  const accepted = await manager.handleUserScriptMessage(message, sender);
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.data, { value: {} });
  assert.equal(await manager.handleUserScriptMessage({ ...message, capability: 'b'.repeat(64) }, sender), false);
  assert.equal(await manager.handleUserScriptMessage({ ...message, activityId: 'other-activity' }, sender), false);
  assert.equal(await manager.handleUserScriptMessage(message, { ...sender, url: 'https://attacker.example/watch' }), false);
});

test('continues to enforce sender world identity when Chromium provides it', async () => {
  const manager = new ActivityManager({ api: createApi({ stored: {
    'sample-activity': { metadata, code: 'void 0;', enabled: true, capability },
  } }) });
  const message = {
    type: 'CHUDPRESENCE_ACTIVITY_REQUEST', activityId: 'sample-activity', activityVersion: '1.0.0', capability,
    apiVersion: 1, requestId: 'request-1', operation: 'settings.getAll', payload: {},
  };
  const sender = {
    userScriptWorldId: 'chudpresence.activity.other',
    url: 'https://example.com/watch', frameId: 0, documentId: 'document-7', tab: { id: 7 },
  };

  assert.equal(await manager.handleUserScriptMessage(message, sender), false);
});

test('keeps persisted capabilities out of Activity status and error text', async () => {
  const manager = new ActivityManager({ api: createApi({ stored: {
    'sample-activity': { metadata, code: 'void 0;', enabled: true, capability, error: `failure ${capability}` },
  } }) });
  const status = await manager.status();

  assert.equal(status.installed[0].error, 'failure [redacted capability]');
  assert.equal(JSON.stringify(status).includes(capability), false);
});

test('reload injects into the same Chrome document and Activity world', async () => {
  const injected = [];
  const userScripts = {
    async execute(options) {
      injected.push(options);
      return [{ documentId: 'document-7' }];
    },
    async getScripts() { return []; },
    async configureWorld() {},
    async register() {},
  };
  const api = createApi({ stored: {
    'sample-activity': { metadata, code: 'void 0;', enabled: true, capability },
  }, userScripts });
  const manager = new ActivityManager({ api });
  manager.lastSeen.set('sample-activity', new Map([[7, new Map([[0, {
    documentId: 'document-7', lastSeen: Date.now(), active: true, senderUrl: 'https://example.com/watch',
  }]])]]));

  assert.deepEqual(await manager.reload('sample-activity'), { id: 'sample-activity', reloadedFrames: 1 });
  assert.deepEqual(injected[0].target, { tabId: 7, documentIds: ['document-7'] });
  assert.equal(injected[0].world, 'USER_SCRIPT');
  assert.equal(injected[0].worldId, 'chudpresence.activity.sample-activity');
});

test('accepts a connection only from the matching Activity world and sender URL', async () => {
  const manager = new ActivityManager({ api: createApi({ stored: {
    'sample-activity': { metadata, code: 'void 0;', enabled: true, capability },
  } }) });
  const port = {
    name: `chudpresence-activity-v1:sample-activity:1.0.0:${capability}`,
    sender: {
      userScriptWorldId: 'chudpresence.activity.sample-activity',
      tab: { id: 7 }, frameId: 0, documentId: 'document-7', url: 'https://example.com/watch',
    },
    onDisconnect: { addListener() {} },
  };

  assert.equal(await manager.handleUserScriptConnect(port), true);
  assert.equal(await manager.handleUserScriptConnect({ ...port, sender: { ...port.sender, userScriptWorldId: 'chudpresence.activity.other' } }), false);
  assert.equal(await manager.handleUserScriptConnect({ ...port, sender: { ...port.sender, userScriptWorldId: undefined } }), true);
  assert.equal(await manager.handleUserScriptConnect({ ...port, name: `chudpresence-activity-v1:sample-activity:1.0.0:${'b'.repeat(64)}`, sender: { ...port.sender, userScriptWorldId: undefined } }), false);
});

test('rotates ownership capability when an Activity is reinstalled', async () => {
  const registrations = [];
  const userScripts = {
    async execute() { return []; },
    async getScripts() { return []; },
    async configureWorld() {},
    async register(scripts) { registrations.push(scripts[0]); },
    async update(scripts) { registrations.push(scripts[0]); },
    async unregister() {},
  };
  const api = createApi({ userScripts });
  const manager = new ActivityManager({ api });
  const activityPackage = { metadata, source: 'ChudPresence.report({ kind: "video", media: { title: "x" } });' };

  await manager.install(activityPackage);
  const firstCapability = api.__storageData.installedActivities['sample-activity'].capability;
  await manager.install(activityPackage);
  const secondCapability = api.__storageData.installedActivities['sample-activity'].capability;

  assert.match(firstCapability, /^[a-f0-9]{64}$/);
  assert.match(secondCapability, /^[a-f0-9]{64}$/);
  assert.notEqual(secondCapability, firstCapability);
  assert.match(registrations.at(-1).js[0].code, new RegExp(secondCapability));
  assert.equal(await manager.handleUserScriptMessage({
    type: 'CHUDPRESENCE_ACTIVITY_REQUEST', activityId: 'sample-activity', activityVersion: '1.0.0', capability: firstCapability,
    apiVersion: 1, requestId: 'stale-request', operation: 'settings.getAll', payload: {},
  }, {
    id: 'extension-id', url: 'https://example.com/watch', origin: 'https://example.com',
    frameId: 0, documentId: 'document-7', documentLifecycle: 'active', tab: { id: 7 },
  }), false);
});

test('updating a disabled Activity preserves its settings without registering or executing it', async () => {
  const calls = [];
  const definitions = [{ id: 'showTitle', type: 'boolean', label: 'Show title', default: true }];
  const api = createApi({ stored: {
    'sample-activity': {
      metadata: { ...metadata, settings: definitions }, code: 'void 0;', enabled: false, capability,
      preferences: { showPaused: false, showArtwork: false, statusDisplay: 'track' },
      settingValues: { showTitle: false },
    },
  }, userScripts: {
    async execute() { calls.push('execute'); return []; },
    async getScripts() { return []; },
    async configureWorld() {},
    async register() { calls.push('register'); },
    async update() { calls.push('update'); },
  } });
  api.tabs = { async query() { return [{ id: 7, url: 'https://example.com/watch' }]; } };
  const manager = new ActivityManager({ api });

  await manager.install({
    metadata: { ...metadata, settings: definitions, version: '1.1.0' }, source: 'void 1;',
  });

  const updated = await manager.get('sample-activity');
  assert.equal(updated.metadata.version, '1.1.0');
  assert.equal(updated.code, 'void 1;');
  assert.equal(updated.enabled, false);
  assert.equal(updated.preferences.showPaused, false);
  assert.equal(updated.preferences.showArtwork, false);
  assert.equal(updated.preferences.statusDisplay, 'track');
  assert.deepEqual(updated.settingValues, { showTitle: false });
  assert.deepEqual(calls, []);
  assert.equal(manager.activityDiagnostics.get('sample-activity')?.lastError, undefined);
});

test('an update that drops an Activity’s own artwork setting keeps a switched-off choice in the presence option', async () => {
  const artwork = { id: 'showArtwork', type: 'boolean', label: 'Show artwork', default: true };
  const order = { id: 'displayOrder', type: 'select', label: 'Display order', default: 'series',
    options: [{ label: 'Series', value: 'series' }, { label: 'Episode', value: 'episode' }] };
  const update = async (previous) => {
    const api = createApi({ stored: {
      'sample-activity': { metadata: { ...metadata, settings: previous.settings }, code: 'void 0;', enabled: false, capability,
        preferences: previous.preferences, settingValues: previous.settingValues },
    } });
    const manager = new ActivityManager({ api });
    await manager.install({ metadata: { ...metadata, settings: [order], version: '1.1.0' }, source: 'void 1;' });
    return manager.get('sample-activity');
  };

  const switchedOff = await update({ settings: [order, artwork], settingValues: { displayOrder: 'episode', showArtwork: false } });
  assert.equal(switchedOff.preferences.showArtwork, false);
  assert.deepEqual(switchedOff.settingValues, { displayOrder: 'episode' });

  const defaultOff = await update({ settings: [{ ...artwork, default: false }], settingValues: {} });
  assert.equal(defaultOff.preferences.showArtwork, false, 'a setting that was off by default carries over too');

  const leftOn = await update({ settings: [artwork], settingValues: { showArtwork: true }, preferences: { showButtons: false } });
  assert.equal(leftOn.preferences.showArtwork, true);
  assert.equal(leftOn.preferences.showButtons, false);

  const neverDeclared = await update({ settings: [], settingValues: { showArtwork: false } });
  assert.equal(neverDeclared.preferences.showArtwork, true, 'only a declared setting carries over');
});

test('packages that require 2.2.0 cannot declare settings named like presence options, while stored ones keep loading', async () => {
  const current = { ...metadata, minExtensionVersion: '2.2.0' };
  const repeated = { ...current, settings: [{ id: 'showArtwork', type: 'boolean', label: 'Show artwork', default: true }] };
  const manager = new ActivityManager({ api: createApi() });
  await assert.rejects(manager.install({ metadata: repeated, source: 'void 0;' }),
    /Activity setting showArtwork repeats a presence option ChudPresence already shows for every Activity/);
  for (const id of ['showPaused', 'statusDisplay', 'showTimestamps', 'showButtons']) {
    const setting = id === 'statusDisplay'
      ? { id, type: 'select', label: 'Status', default: 'app', options: [{ label: 'App', value: 'app' }] }
      : { id, type: 'boolean', label: 'Repeated', default: true };
    await assert.rejects(manager.install({ metadata: { ...current, settings: [setting] }, source: 'void 0;' }),
      new RegExp(`Activity setting ${id} repeats`));
  }

  const calls = [];
  const userScripts = {
    async execute() { return []; },
    async getScripts() { return []; },
    async configureWorld() {},
    async register() { calls.push('register'); },
  };
  const api = createApi({ stored: {
    'sample-activity': { metadata: repeated, code: 'void 0;', enabled: true, capability, settingValues: { showArtwork: false } },
  }, userScripts });
  api.runtime.getManifest = () => ({ version: '2.2.0' });
  const stored = new ActivityManager({ api });
  assert.deepEqual(await stored.restoreAll(), { restored: 1, permissionMissing: false });
  assert.deepEqual(calls, ['register']);
  const [listed] = await stored.listInstalled();
  assert.equal(listed.error, '');
  assert.deepEqual(listed.settingValues, { showArtwork: false });
  assert.equal(listed.legacySettings, undefined, 'only packages for older versions fold their switch');
});

function legacyUserScripts() {
  return {
    async execute() { return []; },
    async getScripts() { return []; },
    async configureWorld() {},
    async register() {},
    async update() {},
  };
}

// Runs as 2.2.0, so packages for 2.0.5 register.
function legacyApi(options = {}) {
  const api = createApi({ userScripts: legacyUserScripts(), ...options });
  api.runtime.getManifest = () => ({ version: '2.2.0' });
  return api;
}

test('Activities written before 2.2.0 install with their own on/off switch folded into the presence option', async () => {
  const artwork = { id: 'showArtwork', type: 'boolean', label: 'Show artwork', default: true };
  const order = { id: 'displayOrder', type: 'select', label: 'Display order', default: 'series',
    options: [{ label: 'Series', value: 'series' }, { label: 'Episode', value: 'episode' }] };
  for (const legacy of [metadata, { ...metadata, minExtensionVersion: '2.0.5' }, { ...metadata, minExtensionVersion: '2.2.0-beta.1' }]) {
    const manager = new ActivityManager({ api: legacyApi() });
    await manager.install({ metadata: { ...legacy, settings: [order, artwork] }, source: 'void 0;' });
    const [listed] = await manager.listInstalled();
    assert.deepEqual(listed.settings.map((setting) => setting.id), ['displayOrder'], 'the panel shows the presence option alone');
    assert.deepEqual(listed.legacySettings, [{ id: 'showArtwork', label: 'Show artwork' }]);
    assert.deepEqual(listed.settingValues, { displayOrder: 'series' });
    assert.equal(listed.preferences.showArtwork, true);
    assert.deepEqual(manager.settingsFor('sample-activity'), { displayOrder: 'series', showArtwork: true },
      'the Activity code still reads its own setting');
  }

  const offByDefault = new ActivityManager({ api: legacyApi() });
  await offByDefault.install({ metadata: { ...metadata, settings: [{ ...artwork, default: false }] }, source: 'void 0;' });
  assert.equal(offByDefault.preferencesFor('sample-activity').showArtwork, false, 'a switch that was off by default stays off');
  assert.equal(offByDefault.settingsFor('sample-activity').showArtwork, false);

  // Only boolean switches for on/off options fold. Anything else still cannot repeat a presence option.
  const refused = new ActivityManager({ api: legacyApi() });
  for (const setting of [
    { id: 'statusDisplay', type: 'select', label: 'Status', default: 'app', options: [{ label: 'App', value: 'app' }] },
    { id: 'alternativeDisplay', type: 'boolean', label: 'Alternative', default: false },
    { id: 'showArtwork', type: 'select', label: 'Artwork', default: 'on', options: [{ label: 'On', value: 'on' }] },
  ]) {
    await assert.rejects(refused.install({ metadata: { ...metadata, settings: [setting] }, source: 'void 0;' }),
      new RegExp(`Activity setting ${setting.id} repeats`));
  }
});

test('a stored legacy Activity keeps a switched-off own switch, then both stay in step until an update drops it', async () => {
  const artwork = { id: 'showArtwork', type: 'boolean', label: 'Show artwork', default: true };
  const order = { id: 'displayOrder', type: 'select', label: 'Display order', default: 'series',
    options: [{ label: 'Series', value: 'series' }, { label: 'Episode', value: 'episode' }] };
  const legacy = { ...metadata, minExtensionVersion: '2.0.5', settings: [order, artwork] };
  const api = legacyApi({ stored: {
    'sample-activity': { metadata: legacy, code: 'void 0;', enabled: true, capability,
      preferences: { showArtwork: true, showButtons: false }, settingValues: { displayOrder: 'episode', showArtwork: false } },
  } });
  const manager = new ActivityManager({ api });
  assert.deepEqual(await manager.restoreAll(), { restored: 1, permissionMissing: false });
  let [listed] = await manager.listInstalled();
  assert.equal(listed.preferences.showArtwork, false, 'the Activity kept its artwork hidden, so the presence option does too');
  assert.equal(listed.preferences.showButtons, false);
  assert.deepEqual(listed.settingValues, { displayOrder: 'episode' });
  assert.deepEqual(manager.settingsFor('sample-activity'), { displayOrder: 'episode', showArtwork: false });

  const messages = [];
  manager.activityPorts.set('sample-activity', new Map([[{ postMessage: (message) => messages.push(message) }, {}]]));
  await manager.setPreferences('sample-activity', { showArtwork: true });
  assert.deepEqual(manager.settingsFor('sample-activity'), { displayOrder: 'episode', showArtwork: true });
  assert.deepEqual(messages.map(({ type, settingId, value }) => [type, settingId, value]),
    [['CHUDPRESENCE_ACTIVITY_SETTINGS_CHANGED', 'showArtwork', true]], 'the running Activity hears its switch change');
  const saved = api.__storageData.installedActivities['sample-activity'];
  assert.equal(saved.preferences.showArtwork, true);
  assert.equal(saved.settingValues.showArtwork, true, 'the stored switch is written with the option');

  await manager.setPreferences('sample-activity', { showButtons: true, statusDisplay: 'track' });
  assert.equal(messages.length, 1, 'options without a folded switch send no setting change');

  // Something that still saves the old switch directly saves the presence option.
  const direct = await manager.setActivitySetting('sample-activity', 'showArtwork', false);
  assert.equal(direct.value, false);
  assert.equal(manager.preferencesFor('sample-activity').showArtwork, false);
  await assert.rejects(manager.setActivitySetting('sample-activity', 'showArtwork', 'no'), /Value for Activity setting showArtwork is invalid/);
  await manager.setPreferences('sample-activity', { showArtwork: true });

  // The update from the next catalog drops the switch. Turned back on, the option stays on.
  await manager.install({ metadata: { ...metadata, version: '1.1.0', settings: [order] }, source: 'void 1;' });
  [listed] = await manager.listInstalled();
  assert.equal(listed.preferences.showArtwork, true);
  assert.equal(listed.legacySettings, undefined);
  assert.deepEqual(manager.settingsFor('sample-activity'), { displayOrder: 'episode' });
});

test('an unchanged stored legacy Activity folds the same way on every load', async () => {
  const legacy = { ...metadata, settings: [{ id: 'showArtwork', type: 'boolean', label: 'Show artwork', default: true }] };
  const stored = { metadata: legacy, code: 'void 0;', enabled: false, capability, settingValues: { showArtwork: false } };
  for (let load = 0; load < 2; load += 1) {
    const manager = new ActivityManager({ api: createApi({ stored: { 'sample-activity': structuredClone(stored) } }) });
    await manager.load();
    assert.equal(manager.preferencesFor('sample-activity').showArtwork, false);
    assert.equal(manager.settingsFor('sample-activity').showArtwork, false);
  }
});

test('a failed disabled Activity update does not register its previous version during rollback', async () => {
  const calls = [];
  const api = createApi({ stored: {
    'sample-activity': { metadata, code: 'void 0;', enabled: false, capability },
  }, userScripts: {
    async execute() { calls.push('execute'); return []; },
    async getScripts() { return []; },
    async configureWorld() {},
    async register() { calls.push('register'); },
  } });
  api.storage.local.set = async () => { throw new Error('Storage write failed'); };
  const manager = new ActivityManager({ api });

  await assert.rejects(manager.install({
    metadata: { ...metadata, version: '1.1.0' }, source: 'void 1;',
  }), /Storage write failed/);

  const previous = await manager.get('sample-activity');
  assert.equal(previous.metadata.version, '1.0.0');
  assert.equal(previous.enabled, false);
  assert.deepEqual(calls, []);
});

test('an Activity built for a later version installs, says what it lacks, and keeps the rest for an update', async () => {
  const later = {
    ...metadata, minExtensionVersion: '2.2.0', recommendedExtensionVersion: '2.3.0',
    optionalFeatures: [{ name: 'Chapter list', description: 'Lists chapters in the settings.', minExtensionVersion: '2.3.0' }],
    // chapterList stands for a settings option ChudPresence 2.3.0 adds.
    settingsUi: { statusLabels: { app: 'Site' }, chapterList: { label: 'Chapters' } },
  };
  const userScripts = {
    async execute() { return []; }, async getScripts() { return []; }, async configureWorld() {},
    async register() {}, async update() {}, async unregister() {},
  };
  const api = createApi({ stored: { 'sample-activity': { metadata, code: 'void 0;', enabled: false, capability } }, userScripts });
  const at = (version) => {
    api.runtime = { getManifest() { return { version }; } };
    return new ActivityManager({ api });
  };

  await at('2.2.0').install({ metadata: { ...later, version: '1.1.0' }, source: 'void 1;' });
  const [summary] = await at('2.2.0').listInstalled();
  assert.equal(summary.compatibilityStatus, '');
  assert.equal(summary.minExtensionVersion, '2.2.0');
  assert.equal(summary.recommendedExtensionVersion, '2.3.0');
  assert.deepEqual(summary.missingFeatures, {
    recommendedVersion: '2.3.0',
    features: [{ name: 'Chapter list', description: 'Lists chapters in the settings.', minExtensionVersion: '2.3.0' }],
  });
  assert.deepEqual(summary.ignoredFields, ['settingsUi.chapterList']);
  assert.deepEqual(summary.settingsUi, later.settingsUi);

  // Restoring keeps the later field in storage, so the update that knows it uses it.
  await at('2.2.0').restoreAll();
  assert.deepEqual(api.__storageData.installedActivities['sample-activity'].metadata.settingsUi, later.settingsUi);
  const [updated] = await at('2.3.0').listInstalled();
  assert.equal(updated.missingFeatures, null);
  assert.equal(updated.compatibilityStatus, '');

  // Below its minimum the Activity is refused rather than run without features.
  const [old] = await at('2.1.3').listInstalled();
  assert.equal(old.compatibilityStatus, 'Requires ChudPresence v2.2.0 or newer');
  assert.equal(old.status, 'incompatible');
  assert.equal(old.missingFeatures, null);
});

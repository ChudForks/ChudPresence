import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_ACTIVITY_PREFERENCES, validateActivitySettingDefinitions } from '../extension/core/activity-settings.js';
import {
  activityOptionKey, activityOptionMessage, activityOptionValue, builtInActivitySettings,
  readActivityOption, renderActivityOptions, writeActivityOption,
} from '../extension/activity-settings-ui.js';

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
  }
  append(...items) { for (const item of items) { item.parentElement = this; this.children.push(item); } }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), listener]); }
  async emit(type) { await Promise.all((this.listeners.get(type) || []).map((listener) => listener({ target: this }))); }
  matches(selector) {
    return selector.startsWith('.') ? this.className.split(/\s+/).includes(selector.slice(1)) : this.tagName === selector.toUpperCase();
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

const document = { createElement: (tag) => new Node(tag) };
const controls = (panel) => [...panel.querySelectorAll('input'), ...panel.querySelectorAll('select')];
const control = (panel, key) => controls(panel).find((item) => activityOptionKey(item) === key);

const jellyfin = {
  id: 'jellyfin', name: 'Jellyfin', enabled: false, apiVersion: 1, siteAccess: 'user-configured', sites: [],
  settingsUi: { statusLabels: { artist: 'Series', track: 'Episode' } },
  preferences: { showPaused: false, statusDisplay: 'not-a-choice' },
  settings: [
    { id: 'privacyMode', type: 'boolean', label: 'Privacy mode', default: false },
    { id: 'displayOrder', type: 'select', label: 'Display order', default: 'series',
      options: [{ label: 'Series first', value: 'series' }, { label: 'Episode first', value: 'episode' }] },
    { id: 'label', type: 'string', label: 'Label', default: 'Watching', maxLength: 40 },
    { id: 'volume', type: 'range', label: 'Volume', default: 50, min: 0, max: 100, step: 5 },
    { id: 'limit', type: 'number', label: 'Limit', default: 3, min: 1, max: 9 },
  ],
  settingValues: { privacyMode: true, volume: 999 },
};

test('built-in presence options use the Activity settings format with the stored preference defaults', () => {
  const definitions = builtInActivitySettings({ settingsUi: { alternativeDisplay: {} } });
  assert.deepEqual(definitions.map((setting) => setting.id), [
    'showPaused', 'statusDisplay', 'alternativeDisplay', 'showArtwork', 'showTimestamps', 'showButtons']);
  assert.deepEqual(new Set(definitions.map((setting) => setting.id)), new Set(Object.keys(DEFAULT_ACTIVITY_PREFERENCES)));
  for (const setting of definitions) assert.equal(setting.default, DEFAULT_ACTIVITY_PREFERENCES[setting.id]);
  // Labels for screen readers and descriptions are display-only; the rest validates like package settings.
  const packageShaped = definitions.map(({ accessibleLabel, description, ...setting }) => setting);
  assert.doesNotThrow(() => validateActivitySettingDefinitions(packageShaped));
  assert.deepEqual(builtInActivitySettings(jellyfin).find((setting) => setting.id === 'statusDisplay').options,
    [{ value: 'app', label: 'Activity name' }, { value: 'artist', label: 'Series' }, { value: 'track', label: 'Episode' }]);
});

test('only Activities with an alternative layout offer Alternative display, described in their own words', () => {
  assert.equal(builtInActivitySettings().some((setting) => setting.id === 'alternativeDisplay'), false);
  assert.equal(builtInActivitySettings(jellyfin).some((setting) => setting.id === 'alternativeDisplay'), false);
  const generic = builtInActivitySettings({ settingsUi: { alternativeDisplay: {} } })
    .find((setting) => setting.id === 'alternativeDisplay');
  assert.equal(generic.label, 'Alternative display');
  assert.equal(generic.default, false);
  const described = builtInActivitySettings({ settingsUi: { alternativeDisplay: {
    label: 'Series as activity name', description: 'Watching the series, then the episode and season',
  } } }).find((setting) => setting.id === 'alternativeDisplay');
  assert.equal(described.label, 'Series as activity name');
  assert.equal(described.accessibleLabel, 'Series as activity name');
  assert.equal(described.description, 'Watching the series, then the episode and season');
  const panel = renderActivityOptions({ document, activity: {
    id: 'crunchyroll', name: 'Crunchyroll', preferences: { alternativeDisplay: true },
    settingsUi: { alternativeDisplay: { description: 'Watching the series' } },
  } });
  assert.equal(control(panel, 'preference:alternativeDisplay').checked, true);
});

test('one panel holds servers, presence options, then the Activity’s own settings', () => {
  const panel = renderActivityOptions({ document, activity: jellyfin, sites: { api: {}, sendMessage: async () => {} } });
  assert.equal(panel.dataset.activityId, 'jellyfin');
  assert.deepEqual(panel.children.map((child) => child.className),
    ['activity-sites', 'activity-settings activity-settings-presence', 'activity-settings activity-settings-activity', 'setting-status']);
  assert.deepEqual(panel.querySelectorAll('legend').map((legend) => legend.textContent), ['Discord presence', 'Jellyfin options']);
  assert.equal(panel.querySelector('.setting-status').getAttribute('role'), 'status');

  // Saved values show; invalid ones fall back to defaults.
  assert.equal(control(panel, 'preference:showPaused').checked, false);
  assert.equal(control(panel, 'preference:statusDisplay').value, 'app');
  assert.equal(control(panel, 'preference:showArtwork').checked, true);
  assert.equal(control(panel, 'setting:privacyMode').checked, true);
  assert.equal(control(panel, 'setting:displayOrder').value, 'series');
  assert.equal(control(panel, 'setting:label').maxLength, 40);
  assert.equal(control(panel, 'setting:volume').value, '50');
  assert.equal(panel.querySelector('output').textContent, '50');
  assert.equal(control(panel, 'preference:showArtwork').getAttribute('aria-label'), 'Show artwork');
  assert.equal(control(panel, 'setting:privacyMode').getAttribute('aria-label'), 'Privacy mode');

  // A disabled Activity can still be configured before it first runs.
  assert.equal(controls(panel).every((item) => item.disabled === false), true);
});

test('Activities without their own settings or servers show only the presence options', () => {
  const panel = renderActivityOptions({ document, activity: { id: 'youtube', name: 'YouTube', enabled: true } });
  assert.deepEqual(panel.children.map((child) => child.className),
    ['activity-settings activity-settings-presence', 'setting-status']);
  assert.equal(controls(panel).length, 5);
});

test('an Activity can leave out presence options it never uses', () => {
  const search = { id: 'google', name: 'Google', enabled: true,
    settingsUi: { hiddenOptions: ['showPaused', 'showButtons'] }, preferences: { showButtons: false } };
  const panel = renderActivityOptions({ document, activity: search });
  assert.deepEqual(controls(panel).map(activityOptionKey),
    ['preference:showArtwork', 'preference:showTimestamps', 'preference:statusDisplay']);
  // The hidden option's saved value is untouched and still readable.
  assert.equal(activityOptionValue(search, { kind: 'preference', id: 'showButtons' }), false);

  const everything = { ...jellyfin, settingsUi: { hiddenOptions: Object.keys(DEFAULT_ACTIVITY_PREFERENCES) } };
  const settingsOnly = renderActivityOptions({ document, activity: everything });
  assert.deepEqual(settingsOnly.children.map((child) => child.className),
    ['activity-settings activity-settings-activity', 'setting-status'], 'no empty presence group is drawn');
});

test('an Activity’s legacy switch is drawn as the presence option alone, which says it sets both', () => {
  const crunchyroll = { id: 'crunchyroll', name: 'Crunchyroll', enabled: true,
    settings: [{ id: 'displayOrder', type: 'select', label: 'Display order', default: 'series',
      options: [{ label: 'Series', value: 'series' }] }],
    legacySettings: [{ id: 'showArtwork', label: 'Show artwork' }],
    settingsUi: { hiddenOptions: ['showArtwork', 'showButtons'] }, preferences: { showArtwork: false } };
  const artwork = builtInActivitySettings(crunchyroll).find((setting) => setting.id === 'showArtwork');
  assert.equal(artwork.description, 'Cover art or thumbnail; off shows the logo. Also sets Crunchyroll’s own Show artwork switch');
  const panel = renderActivityOptions({ document, activity: crunchyroll });
  assert.deepEqual(controls(panel).map(activityOptionKey).sort(), ['preference:showArtwork', 'preference:showPaused',
    'preference:showTimestamps', 'preference:statusDisplay', 'setting:displayOrder'],
  'a hidden option that stands in for the legacy switch is still shown, and no second artwork switch is drawn');
  assert.equal(control(panel, 'preference:showArtwork').checked, false);
  assert.equal(builtInActivitySettings({ name: 'YouTube' }).find((setting) => setting.id === 'showArtwork').description,
    'Cover art or thumbnail; off shows the logo');
});

test('controls read back as typed values and the matching worker message', () => {
  const panel = renderActivityOptions({ document, activity: jellyfin });
  const read = (key, change) => { const item = control(panel, key); change(item); return readActivityOption(item); };

  const paused = read('preference:showPaused', (item) => { item.checked = true; });
  assert.deepEqual(paused, { activityId: 'jellyfin', kind: 'preference', id: 'showPaused', value: true });
  assert.deepEqual(activityOptionMessage(paused), { type: 'ACTIVITY_SET_PREFERENCES', id: 'jellyfin', preferences: { showPaused: true } });

  const order = read('setting:displayOrder', (item) => { item.value = 'episode'; });
  assert.deepEqual(activityOptionMessage(order), { type: 'ACTIVITY_SET_SETTING', id: 'jellyfin', settingId: 'displayOrder', value: 'episode' });
  assert.equal(read('setting:volume', (item) => { item.value = '35'; }).value, 35);
  assert.equal(read('setting:limit', (item) => { item.value = '7'; }).value, 7);
  assert.equal(read('setting:label', (item) => { item.value = 'Binge'; }).value, 'Binge');
  assert.equal(activityOptionKey(order), 'setting:displayOrder');
  assert.equal(readActivityOption(new Node('input')), null);
});

test('saved values come from the right store, and writing a value back updates a range’s number', () => {
  assert.equal(activityOptionValue(jellyfin, { kind: 'preference', id: 'showPaused' }), false);
  assert.equal(activityOptionValue(jellyfin, { kind: 'setting', id: 'privacyMode' }), true);
  assert.equal(activityOptionValue(jellyfin, { kind: 'setting', id: 'volume' }), 50);
  assert.equal(activityOptionValue(undefined, { kind: 'preference', id: 'showButtons' }), true);
  assert.equal(activityOptionValue(jellyfin, { kind: 'setting', id: 'missing' }), undefined);

  const panel = renderActivityOptions({ document, activity: jellyfin });
  const volume = control(panel, 'setting:volume');
  writeActivityOption(volume, 80);
  assert.equal(volume.value, '80');
  assert.equal(panel.querySelector('output').textContent, '80');
  const privacy = control(panel, 'setting:privacyMode');
  writeActivityOption(privacy, false);
  assert.equal(privacy.checked, false);
  writeActivityOption(privacy, undefined);
  assert.equal(privacy.checked, false);
});

test('an onChange handler receives each changed control with what it asks to save', async () => {
  const changes = [];
  const panel = renderActivityOptions({ document, activity: jellyfin, onChange: (item, option) => changes.push([item, option]) });
  const artwork = control(panel, 'preference:showArtwork');
  artwork.checked = false;
  await artwork.emit('change');
  const label = control(panel, 'setting:label');
  label.value = 'Changed';
  await label.emit('change');
  assert.deepEqual(changes.map(([item]) => item), [artwork, label]);
  assert.deepEqual(changes.map(([, option]) => option), [
    { activityId: 'jellyfin', kind: 'preference', id: 'showArtwork', value: false },
    { activityId: 'jellyfin', kind: 'setting', id: 'label', value: 'Changed' },
  ]);
});

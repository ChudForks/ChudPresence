import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import { DEFAULT_ACTIVITY_PREFERENCES } from '../extension/core/activity-settings.js';
import { DEFAULT_SETTINGS } from '../extension/core/settings.js';
import { DEFAULT_ACTIVITY_PRIORITY_RULES, normalizeActivityPriorityRules } from '../extension/core/activity-priority.js';
import { createPopupPriorityEditor } from '../extension/popup-priority.js';
import { createPopupLink } from '../extension/popup-link.js';
import { createPopupUpdates, UPDATE_CHECKED_KEY, UPDATE_CHECK_INTERVAL_MS } from '../extension/popup-updates.js';
import * as activitySettingsUi from '../extension/activity-settings-ui.js';
import { createSiteSuggestionControl } from '../extension/site-suggestions-ui.js';

class FakeClassList {
  constructor(element) { this.element = element; }
  values() { return new Set(String(this.element.className || '').split(/\s+/).filter(Boolean)); }
  add(value) { const values = this.values(); values.add(value); this.element.className = [...values].join(' '); }
  remove(...items) { const values = this.values(); for (const value of items) values.delete(value); this.element.className = [...values].join(' '); }
  contains(value) { return this.values().has(value); }
  toggle(value, force) {
    const shouldAdd = force === undefined ? !this.contains(value) : Boolean(force);
    if (shouldAdd) this.add(value);
    else this.remove(value);
    return shouldAdd;
  }
}

class FakeElement {
  constructor(tagName = 'div', { id = '', className = '' } = {}) {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.className = className;
    this.dataset = {};
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.classList = new FakeClassList(this);
    this._text = '';
    this._src = '';
    this.type = '';
    this.name = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.scrollTop = 0;
    this.onerror = null;
  }

  set src(value) { this._src = String(value); this.attributes.set('src', this._src); }
  get src() { return this._src; }
  get options() { return this.children.filter((child) => typeof child !== 'string' && child.tagName === 'OPTION'); }
  set textContent(value) { this.replaceChildren(String(value ?? '')); }
  get textContent() { return this._text + this.children.map((child) => typeof child === 'string' ? child : child.textContent).join(''); }
  set innerHTML(value) { this.textContent = value; }

  append(...items) {
    for (const item of items) {
      if (typeof item === 'string') { this._text += item; continue; }
      item.remove?.();
      item.parentElement = this;
      this.children.push(item);
    }
  }
  appendChild(item) { this.append(item); return item; }
  replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); if (name === 'src') this._src = ''; }
  addEventListener(type, callback) {
    const entries = this.listeners.get(type) || [];
    entries.push(callback);
    this.listeners.set(type, entries);
  }
  async emit(type, event = {}) {
    const pending = (this.listeners.get(type) || []).map((listener) => listener({
      target: this,
      currentTarget: this,
      stopPropagation() {},
      ...event,
    }));
    await Promise.all(pending);
  }
  focus() { this.ownerDocument.activeElement = this; }
  scrollIntoView() { this.wasScrolledIntoView = true; }
  closest(selector) {
    let current = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentElement;
    }
    return null;
  }
  matches(selector) {
    if (selector === 'input') return this.tagName === 'INPUT';
    if (selector === 'select') return this.tagName === 'SELECT';
    if (selector === 'img') return this.tagName === 'IMG';
    if (selector === 'summary') return this.tagName === 'SUMMARY';
    if (selector === 'strong') return this.tagName === 'STRONG';
    const attr = selector.match(/^\[data-([\w-]+)(?:="([^"]*)")?\]$/);
    if (attr) {
      const key = attr[1].replace(/-([a-z])/g, (_, char) => char.toUpperCase());
      return Object.hasOwn(this.dataset, key) && (attr[2] === undefined || this.dataset[key] === attr[2]);
    }
    const service = selector.match(/^\.([\w-]+)\[data-service="([^"]+)"\]$/);
    if (service) return this.classList.contains(service[1]) && this.dataset.service === service[2];
    const openCard = selector.match(/^\.([\w-]+)\[open\]$/);
    if (openCard) return this.classList.contains(openCard[1]) && this.open;
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
  descendants() {
    return this.children.flatMap((child) => typeof child === 'string' ? [] : [child, ...child.descendants()]);
  }
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/);
    const targetSelector = parts.at(-1);
    const ancestors = parts.slice(0, -1);
    return this.descendants().filter((candidate) => {
      if (!candidate.matches(targetSelector)) return false;
      let ancestor = candidate.parentElement;
      for (let index = ancestors.length - 1; index >= 0; index -= 1) {
        while (ancestor && !ancestor.matches(ancestors[index])) ancestor = ancestor.parentElement;
        if (!ancestor) return false;
        ancestor = ancestor.parentElement;
      }
      return true;
    });
  }
  querySelector(selector) {
    if (this.parts && selector in this.parts) return this.parts[selector];
    return this.querySelectorAll(selector)[0] || null;
  }
}

function makeSettingsCard() {
  const card = new FakeElement('details', { className: 'service-settings-card' });
  const summary = new FakeElement('summary');
  const iconWrap = new FakeElement('span', { className: 'service-summary-icon' });
  const icon = new FakeElement('img');
  iconWrap.append(icon);
  const copy = new FakeElement('span', { className: 'setting-copy' });
  const name = new FakeElement('strong');
  const description = new FakeElement('small');
  copy.append(name, description);
  const masterWrap = new FakeElement('span', { className: 'toggle service-master' });
  const master = new FakeElement('input');
  master.type = 'checkbox';
  masterWrap.append(master);
  summary.append(iconWrap, copy, masterWrap);

  const options = new FakeElement('div', { className: 'service-options' });
  card.append(summary, options);
  card.parts = {
    '.service-summary-icon img': icon,
    '.setting-copy strong': name,
    '.setting-copy small': description,
    '.service-master input': master,
    '.service-options': options,
    summary,
  };
  return card;
}

function createPopupDocument(html) {
  const elements = new Map();
  for (const id of html.matchAll(/\bid="([^"]+)"/g)) elements.set(id[1], new FakeElement('div', { id: id[1] }));
  const body = new FakeElement('body');
  body.dataset = { view: 'activity' };
  const activityView = elements.get('activity-view');
  const settingsView = elements.get('settings-view');
  const serviceGrid = new FakeElement('div', { className: 'service-grid' });
  elements.set('service-grid', serviceGrid);
  activityView.append(serviceGrid);
  const priorityCard = elements.get('priority-card');
  priorityCard.className = 'priority-card';
  priorityCard.append(...['priority-list', 'priority-add', 'priority-reset', 'priority-retry', 'priority-status'].map(id => elements.get(id)));
  const form = elements.get('settings-form');
  form.append(priorityCard);
  const enabled = new FakeElement('input');
  enabled.id = 'enabled';
  enabled.name = 'enabled';
  enabled.type = 'checkbox';
  form.append(enabled);
  const activitySettings = elements.get('activity-settings');
  const activitySection = elements.get('activity-settings-section');
  form.append(activitySection);
  activitySection.append(activitySettings);
  settingsView.append(form);
  const linkView = elements.get('link-view');
  linkView.append(...['link-pair-form', 'link-paired-actions', 'link-services-section', 'link-feedback'].map(id => elements.get(id)));
  body.append(activityView, settingsView, linkView);

  const templateCard = makeSettingsCard();
  const template = {
    content: { firstElementChild: templateCard },
  };
  templateCard.cloneNode = () => {
    const card = makeSettingsCard();
    for (const element of [card, ...card.descendants()]) element.ownerDocument = document;
    return card;
  };
  elements.set('service-settings-template', template);

  const document = {
    body,
    hidden: false,
    activeElement: null,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) {
      const element = new FakeElement(tag);
      element.ownerDocument = document;
      return element;
    },
    querySelectorAll(selector) {
      const alternatives = selector.split(',').map((part) => part.trim());
      const result = [];
      for (const alternative of alternatives) {
        if (alternative.startsWith('#')) {
          const [parentSelector, childSelector] = alternative.split(/\s+/, 2);
          const parent = elements.get(parentSelector.slice(1));
          if (parent && childSelector) result.push(...parent.querySelectorAll(childSelector));
          else if (parent) result.push(parent);
        } else result.push(...body.querySelectorAll(alternative));
      }
      return [...new Set(result)];
    },
    querySelector(selector) {
      if (selector === '.service-grid') return serviceGrid;
      if (selector.startsWith('.service-tile[data-service=')) return serviceGrid.querySelector(selector);
      if (selector.startsWith('.service-settings-card[data-service=')) {
        return body.querySelectorAll('.service-settings-card').find((card) => card.matches(selector)) || null;
      }
      return document.querySelectorAll(selector)[0] || null;
    },
  };
  for (const element of elements.values()) element.ownerDocument = document;
  serviceGrid.ownerDocument = document;
  form.elements = {
    namedItem(name) { return form.descendants().find((element) => element.name === name) || null; },
  };
  form.emitChange = (target) => form.emit('change', { target });
  return { document, elements, serviceGrid, form };
}

const popupSourcePromise = readFile(new URL('../extension/popup.js', import.meta.url), 'utf8');
const popupHtmlPromise = readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');

async function createPopupHarness({ activities = [], state = {}, rejectNext = null,
  firefox = false, setupCompleted = false, userScriptsPermission = true,
  priorityRules = normalizeActivityPriorityRules(), respond = null,
  catalog = null, freshCatalog = null, catalogFetchedAt = 0, catalogPermission = false, checkedAt = 0,
  now = 1_800_000_000_000, extensionVersion = '2.2.0' } = {}) {
  const [source, html, settingsModule, activitySettingsModule] = await Promise.all([
    popupSourcePromise,
    popupHtmlPromise,
    import('../extension/core/settings.js'),
    import('../extension/core/activity-settings.js'),
  ]);
  const dom = createPopupDocument(html);
  const installed = structuredClone(activities).map((activity) => ({
    ...activity,
    preferences: { ...DEFAULT_ACTIVITY_PREFERENCES, ...activity.preferences },
  }));
  const calls = [];
  const storageWrites = [];
  const catalogFetches = [];
  const permissionChecks = [];
  const reviewOpens = [];
  const dashboard = {
    settings: { ...DEFAULT_SETTINGS },
    delivery: { authenticated: false, available: false },
    track: null,
    activityDiagnostics: {
      visibility: 'normal', playbackState: 'playing',
      lastReport: { title: 'Latest report', timestamp: 1_700_000_000_000 },
      lastClear: { reason: 'replaced', timestamp: 1_700_000_001_000 },
    },
    finalPresenceIntent: { name: 'Current intent', details: 'A report is active', state: 'playing' },
    ...structuredClone(state),
  };
  let rejection = rejectNext;
  const chrome = {
    runtime: {
      getManifest: () => ({ version: extensionVersion }),
      connect() { return { postMessage() {} }; },
      async sendMessage(message) {
        calls.push(structuredClone(message));
        if (respond) {
          const result = await respond(message);
          if (result !== undefined) return result;
        }
        if (message.type === 'GET_STATE') return structuredClone({ ...dashboard, settings: dashboard.settings, priorityRules });
        if (message.type === 'ACTIVITY_LIBRARY_STATE') return { ok: true, result: { installed: structuredClone(installed), userScriptsPermission, priorityRules: structuredClone(priorityRules) } };
        if (message.type === 'ACTIVITY_SET_PRIORITY') {
          if (rejection?.type === message.type) {
            const current = rejection;
            rejection = null;
            return { ok: false, error: current.error || 'Could not save priority' };
          }
          priorityRules = structuredClone(message.rules);
          return { ok: true, result: { priorityRules: structuredClone(priorityRules) } };
        }
        if (message.type === 'ACTIVITY_SET_ENABLED' || message.type === 'ACTIVITY_SET_PREFERENCES') {
          if (rejection?.type === message.type) {
            const currentRejection = rejection;
            rejection = null;
            if (currentRejection.removeActivity) {
              const index = installed.findIndex((activity) => activity.id === message.id);
              if (index >= 0) installed.splice(index, 1);
            }
            return { ok: false, error: currentRejection.error || 'Activity was removed while settings were open.' };
          }
          const activity = installed.find((entry) => entry.id === message.id);
          if (!activity) return { ok: false, error: `Activity ${message.id} is not installed.` };
          if (message.type === 'ACTIVITY_SET_ENABLED') activity.enabled = message.enabled;
          else Object.assign(activity.preferences, message.preferences);
          return { ok: true, result: { id: message.id, ...(message.preferences ? { preferences: activity.preferences } : { enabled: activity.enabled }) } };
        }
        if (message.type === 'ACTIVITY_SET_SETTING') {
          if (rejection?.type === message.type) {
            const currentRejection = rejection;
            rejection = null;
            return { ok: false, error: currentRejection.error || 'Setting rejected.' };
          }
          const activity = installed.find((entry) => entry.id === message.id);
          if (!activity) return { ok: false, error: `Activity ${message.id} is not installed.` };
          activity.settingValues = { ...activity.settingValues, [message.settingId]: message.value };
          return { ok: true, result: { id: message.id, settingId: message.settingId, value: message.value, settings: activity.settingValues } };
        }
        return { ok: false, error: `Unexpected message: ${message.type}` };
      },
    },
    windows: { async getCurrent() { return { id: 1 }; } },
    permissions: { async contains(request) { permissionChecks.push(structuredClone(request)); return catalogPermission; } },
    storage: {
      local: {
        async get() { return { firefoxOnboarding: { completed: setupCompleted }, [UPDATE_CHECKED_KEY]: checkedAt }; },
        async set(values) { storageWrites.push(structuredClone(values)); dashboard.settings = { ...dashboard.settings, ...values }; },
      },
    },
  };
  const context = vm.createContext({
    document: dom.document,
    window: { addEventListener() {} },
    chrome,
    isFirefox: firefox, FIREFOX_ONBOARDING_KEY: 'firefoxOnboarding',
    location: { hash: '' },
    setInterval() { return 0; },
    setTimeout() { return 0; },
    clearTimeout() {},
    console,
    __settings: settingsModule,
    __activitySettings: activitySettingsModule,
    createPopupPriorityEditor,
    createPopupLink,
    createSiteSuggestionControl,
    createPopupUpdates: (options) => createPopupUpdates({ ...options, readCache: async () => ({ catalog: structuredClone(catalog), fetchedAt: catalogFetchedAt }),
      fetchFresh: async (request) => { catalogFetches.push(request); return { catalog: structuredClone(freshCatalog || catalog), fetchedAt: now } }, now: () => now,
      openReview: () => { reviewOpens.push(true); } }),
    ...activitySettingsUi,
  });
  const executableSource = source
    .replace(/^import \{[^}]+\} from '\.\/activity-settings-ui\.js';\r?\n/m, '')
    .replace("import { createPopupLink } from './popup-link.js';", '')
    .replace("import { createPopupUpdates } from './popup-updates.js';", '')
    .replace("import { createPopupPriorityEditor } from './popup-priority.js';", '')
    .replace("import { createSiteSuggestionControl } from './site-suggestions-ui.js';", '')
    .replace(/^import \{[^}]+\} from '\.\/platform\/browser-api.js';\r?\n/gm, '')
    .replace("import { DEFAULT_SETTINGS, normalizeSettings } from './core/settings.js';", 'const { DEFAULT_SETTINGS, normalizeSettings } = __settings;');
  vm.runInContext(`${executableSource}\nglobalThis.__popupTest = { refresh, refreshInstalledActivities, showActivitySettings, renderDashboard };`, context);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return { ...dom, context, calls, storageWrites, installed, dashboard, catalogFetches, permissionChecks, reviewOpens };
}

function activityTiles(harness) {
  return harness.serviceGrid.querySelectorAll('[data-activity-id]');
}

test('the third popup tab opens device linking and local RPC identifies the headless fallback controls', async () => {
  const popup = await createPopupHarness({ state: { delivery: { authenticated: true, headlessAuthenticated: false,
    available: true, link: { transport: 'local', paired: true, connected: true, services: [], deviceName: 'My browser' } } },
    respond: async message => message.type === 'LINK_REFRESH' ? { ok: true, result: { paired: true, connected: true, services: [] } } : undefined });
  assert.equal(popup.document.getElementById('discord-action').textContent, 'Connect fallback');
  assert.equal(popup.document.getElementById('discord-title').textContent, 'Local Discord connected');
  await popup.document.getElementById('link-tab').emit('click');
  assert.equal(popup.document.body.dataset.view, 'link');
  assert.equal(popup.document.getElementById('link-view').hidden, false);
  assert.equal(popup.document.getElementById('settings-view').hidden, true);
  assert.equal(popup.document.getElementById('activity-view').hidden, true);
  assert.equal(popup.document.getElementById('link-tab').getAttribute('aria-pressed'), 'true');
  assert.ok(popup.calls.some(call => call.type === 'LINK_REFRESH'));
});

test('Link popup distinguishes idle, startup safety, and actual fallback while keeping the app connected', async () => {
  const popup = await createPopupHarness({ state: { delivery: { link: {
    paired: true, connected: true, transport: 'idle', services: [], deviceName: 'My browser',
  } } } });
  const label = popup.document.getElementById('link-transport');
  const help = popup.document.getElementById('link-presence-help');
  assert.equal(label.textContent, 'Waiting for activity');
  assert.match(help.textContent, /Local Discord starts when an Activity can be shared/);
  popup.dashboard.delivery.link = { ...popup.dashboard.delivery.link, transport: 'waiting', recovery: 'startup', fallbackSeconds: 35 };
  popup.context.__popupTest.renderDashboard(popup.dashboard);
  assert.equal(label.textContent, 'Previous session · 35s');
  assert.doesNotMatch(label.textContent, /headless|disconnected/i);
  assert.match(help.textContent, /previous local session/);
  assert.equal(popup.document.getElementById('link-badge').textContent, 'Connected');
  popup.dashboard.delivery.link.recovery = 'connection-lost';
  popup.context.__popupTest.renderDashboard(popup.dashboard);
  assert.equal(label.textContent, 'Resuming presence in 35s');
});

test('Link service cards sync the supported settings and keep the rest local instead of pausing', async () => {
  const { document, elements } = createPopupDocument(await popupHtmlPromise);
  const link = createPopupLink({ document, api: { runtime: { sendMessage: async () => ({ ok: true, result: {} }) } } });
  const all = ['display', 'enabled', 'showWhilePaused', 'artwork', 'playbackProgress', 'actionButtons'];
  const supported = all.filter(field => field !== 'artwork');
  const peers = [{ deviceId: 'browser', name: 'My browser', display: 'creator', enabled: true, showWhilePaused: true, playbackProgress: true, actionButtons: true },
    { deviceId: 'phone', name: 'My phone', display: 'title', enabled: true, showWhilePaused: false, playbackProgress: true, actionButtons: false }];
  const base = { id: 'youtube', name: 'YouTube', shared: true, syncEnabled: true, syncRequested: true, syncActive: true, syncVersion: 4,
    displayChoices: ['app', 'creator', 'title'], supportedFields: supported, syncFields: supported, selectedFields: all, participants: peers };
  const card = service => {
    link.render({ paired: true, connected: true, deviceId: 'browser', deviceName: 'My browser', selectiveSettings: true, services: [service] });
    const [section] = elements.get('link-services').children;
    return { badge: section.querySelector('.link-service-state').textContent, help: section.querySelector('.link-help').textContent,
      checked: section.querySelectorAll('input').filter(input => input.checked).map(input => input.value),
      buttons: section.querySelectorAll('button').map(button => button.textContent) };
  };

  const partial = card(base);
  assert.equal(partial.badge, 'Sync on');
  assert.equal(partial.help, 'Syncing: Discord bar display, Service enabled, Show while paused, Playback progress, Action buttons. Kept local (not on every device): Artwork.');
  assert.deepEqual(partial.checked, supported, 'editing starts from the remembered selection that every device supports');
  assert.deepEqual(partial.buttons, ['Save sync settings', 'Disable sync']);

  const waiting = card({ ...base, shared: false, syncEnabled: false, syncActive: false, supportedFields: all, syncFields: all, participants: [peers[0]] });
  assert.equal(waiting.badge, 'Waiting');
  assert.equal(waiting.help, 'Waiting for a paired phone with this service. Until then, settings stay on this browser.');
  assert.deepEqual(waiting.buttons, ['Disable sync']);

  const none = card({ ...base, syncEnabled: false, syncActive: false, syncFields: [], selectedFields: ['artwork'] });
  assert.equal(none.badge, 'Sync paused');
  assert.match(none.help, /^None of the selected settings work on every device/);
  assert.deepEqual(none.buttons, ['Save sync settings', 'Disable sync'], 'other supported settings can be chosen to resume');

  const legacy = card({ ...base, selectedFields: undefined, syncEnabled: false, syncActive: false, syncFields: all });
  assert.match(legacy.help, /^Sync is paused because a selected setting is not supported by every device/,
    'an older Link that still pauses the whole service is described accurately');
});

test('popup priority lives in Settings; keyboard reordering saves immediately and survives reopening', async () => {
  const popup = await createPopupHarness();
  const list = popup.document.getElementById('priority-list');
  assert.equal(popup.document.getElementById('priority-card').closest('#settings-view'), popup.document.getElementById('settings-view'));
  assert.equal(popup.document.getElementById('activity-view').querySelector('#priority-card'), null);
  assert.equal(list.children.length, 5);
  const moveUp = () => ({ key: 'ArrowUp', preventDefault() {} });
  await list.children[2].querySelector('.priority-handle').emit('keydown', moveUp());
  await list.children[1].querySelector('.priority-handle').emit('keydown', moveUp());
  const saved = popup.calls.filter(call => call.type === 'ACTIVITY_SET_PRIORITY').at(-1).rules;
  assert.equal(saved[0].state, 'browsing');
  assert.equal(list.children[0].dataset.ruleId, 'browsing-viewed');
  assert.equal(popup.document.activeElement, list.children[0].querySelector('.priority-handle'));
  assert.equal(popup.document.getElementById('priority-status').textContent, 'Saved automatically');
  const reopened = await createPopupHarness({ priorityRules: saved });
  assert.equal(reopened.document.getElementById('priority-list').children[0].dataset.ruleId, 'browsing-viewed');
});

test('popup drag handles show the drop position and save the new priority order', async () => {
  const popup = await createPopupHarness();
  const list = popup.document.getElementById('priority-list');
  await list.children[0].querySelector('.priority-handle').emit('dragstart', { dataTransfer: { setData() {} } });
  await list.children[2].emit('dragover', { preventDefault() {} });
  assert.equal(list.children[2].classList.contains('drop-after'), true);
  await list.children[2].emit('drop', { preventDefault() {} });
  assert.equal(list.children[2].dataset.ruleId, 'playing-viewed');
  assert.equal(popup.calls.filter(call => call.type === 'ACTIVITY_SET_PRIORITY').at(-1).rules[2].id, 'playing-viewed');
  assert.equal(list.children.some(row => row.classList.contains('drop-after') || row.classList.contains('is-dragging')), false);
});

test('popup priority supports Activity-specific rules, inline editing, removal, and automatic reset', async () => {
  const popup = await createPopupHarness({ activities: [{ id: 'music', name: 'Music', enabled: true }] });
  const list = popup.document.getElementById('priority-list');
  await popup.document.getElementById('priority-add').emit('click');
  assert.equal(list.children.length, 6);
  assert.equal(list.children[0].querySelector('.priority-rule-fields').hidden, false);
  assert.equal(list.children[0].querySelector('.priority-activityId').value, 'music');
  const select = list.children[0].querySelector('.priority-state');
  select.value = 'paused';
  await select.emit('change');
  const saved = popup.calls.filter(call => call.type === 'ACTIVITY_SET_PRIORITY').at(-1).rules;
  assert.equal(saved[0].activityId, 'music');
  assert.equal(saved[0].state, 'paused');
  await list.children[0].querySelector('.priority-remove').emit('click');
  assert.equal(list.children.length, 5);
  await list.children[2].querySelector('.priority-handle').emit('keydown', { key: 'ArrowUp', preventDefault() {} });
  await popup.document.getElementById('priority-reset').emit('click');
  assert.deepEqual(popup.calls.filter(call => call.type === 'ACTIVITY_SET_PRIORITY').at(-1).rules, DEFAULT_ACTIVITY_PRIORITY_RULES);
});

test('popup priority keeps failed edits through refresh and provides a working retry', async () => {
  const popup = await createPopupHarness({ rejectNext: { type: 'ACTIVITY_SET_PRIORITY', error: 'Storage unavailable' } });
  const list = popup.document.getElementById('priority-list');
  await list.children[2].querySelector('.priority-handle').emit('keydown', { key: 'ArrowUp', preventDefault() {} });
  assert.equal(popup.document.getElementById('priority-status').textContent, 'Storage unavailable');
  assert.equal(popup.document.getElementById('priority-retry').hidden, false);
  await popup.context.__popupTest.refresh();
  assert.equal(list.children[1].dataset.ruleId, 'browsing-viewed');
  await popup.document.getElementById('priority-retry').emit('click');
  assert.equal(popup.document.getElementById('priority-retry').hidden, true);
  assert.equal(popup.document.getElementById('priority-status').textContent, 'Saved automatically');
});

test('a late popup state response cannot undo a newly saved priority order', async () => {
  let holdNextState = false;
  let releaseState;
  const popup = await createPopupHarness({ respond: message => {
    if (message.type === 'GET_STATE' && holdNextState) {
      holdNextState = false;
      return new Promise(resolve => { releaseState = resolve; });
    }
  } });
  holdNextState = true;
  const pending = popup.context.__popupTest.refresh();
  const list = popup.document.getElementById('priority-list');
  await list.children[2].querySelector('.priority-handle').emit('keydown', { key: 'ArrowUp', preventDefault() {} });
  releaseState({ settings: { enabled: true }, delivery: {}, track: null, priorityRules: normalizeActivityPriorityRules() });
  await pending;
  assert.equal(list.children[1].dataset.ruleId, 'browsing-viewed');
});

test('Firefox popup keeps setup accessible while permission or first-run completion is pending', async () => {
  for (const [userScriptsPermission, setupCompleted, hidden] of [[false, false, false], [true, false, false], [true, true, true], [false, true, false]]) {
    const popup = await createPopupHarness({ firefox: true, userScriptsPermission, setupCompleted });
    assert.equal(popup.document.getElementById('firefox-setup-card').hidden, hidden);
    assert.equal(popup.document.getElementById('firefox-setup-help').hidden, false);
    assert.match(popup.document.getElementById('firefox-setup-label').textContent, userScriptsPermission ? /Continue/ : /Set up/);
  }
});

function activityCard(harness, id) {
  return harness.document.querySelectorAll('#activity-settings .service-settings-card')
    .find((card) => card.dataset.activityId === id) || null;
}

test('popup handles zero installed Activities and dynamically renders enabled and disabled Activities', async () => {
  const empty = await createPopupHarness();
  assert.equal(activityTiles(empty).length, 0);
  assert.equal(empty.document.getElementById('activity-settings-section').hidden, true);

  const alpha = {
    id: 'example-streaming-service', name: 'Example Streaming Service', enabled: true,
    description: 'A generic media Activity.', icon: 'data:image/png;base64,AAAA', preferences: { showPaused: false },
  };
  const beta = {
    id: 'second-generic-activity', name: 'Second Activity', enabled: false,
    matches: ['https://example.test/*'], icon: '', preferences: { showButtons: false },
  };
  const popup = await createPopupHarness({ activities: [alpha, beta] });
  const tiles = activityTiles(popup);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].querySelector('strong').textContent, alpha.name);
  assert.match(tiles[0].getAttribute('aria-label'), /enabled/i);
  assert.equal(tiles[0].querySelector('img').src, alpha.icon);
  tiles[0].querySelector('img').onerror();
  assert.equal(tiles[0].querySelector('img').src, 'icons/icon32.png');
  assert.equal(tiles[1].querySelector('img').src, 'icons/icon32.png');
  assert.match(tiles[1].getAttribute('aria-label'), /disabled/i);

  const alphaCard = activityCard(popup, alpha.id);
  const betaCard = activityCard(popup, beta.id);
  assert.ok(alphaCard);
  assert.ok(betaCard);
  assert.equal(alphaCard.querySelector('.setting-copy small').textContent, alpha.description);
  assert.equal(betaCard.querySelector('.setting-copy small').textContent, 'https://example.test/*');
  assert.equal(alphaCard.querySelector('[data-activity-preference="showPaused"]').checked, false);
  assert.equal(alphaCard.querySelector('[data-activity-preference="showArtwork"]').checked, DEFAULT_ACTIVITY_PREFERENCES.showArtwork);
  assert.equal(betaCard.querySelector('[data-activity-preference="showButtons"]').checked, false);
  assert.equal(betaCard.querySelector('[data-activity-preference="showButtons"]').disabled, false, 'settings stay editable while the Activity is off');

  await tiles[0].emit('click');
  const opened = activityCard(popup, alpha.id);
  assert.equal(popup.document.body.dataset.view, 'settings');
  assert.equal(opened.open, true);
  assert.equal(popup.document.activeElement, opened.querySelector('summary'));
  assert.equal(opened.wasScrolledIntoView, true);
});

test('Activity preference, status, and enable changes use backend messages', async () => {
  const activity = {
    id: 'generic-listening-service', name: 'Generic Listening Service', enabled: true,
    icon: 'data:image/png;base64,BBBB',
    preferences: { ...DEFAULT_ACTIVITY_PREFERENCES, showButtons: false },
  };
  const popup = await createPopupHarness({ activities: [activity] });
  let card = activityCard(popup, activity.id);
  let artwork = card.querySelector('[data-activity-preference="showArtwork"]');
  assert.equal(artwork.getAttribute('aria-label'), 'Show artwork');
  artwork.checked = false;
  await popup.form.emitChange(artwork);
  assert.deepEqual(popup.calls.find((message) => message.type === 'ACTIVITY_SET_PREFERENCES'), {
    type: 'ACTIVITY_SET_PREFERENCES', id: activity.id, preferences: { showArtwork: false },
  });
  card = activityCard(popup, activity.id);
  assert.equal(card.querySelector('[data-activity-preference="showArtwork"]').checked, false);
  assert.equal(popup.document.getElementById('save-status').textContent, 'Saved');

  const status = card.querySelector('[data-activity-preference="statusDisplay"]');
  assert.deepEqual(status.children.map((option) => [option.value, option.textContent]), [
    ['app', 'Activity name'], ['artist', 'Artist / creator'], ['track', 'Media title'],
  ]);
  status.value = 'artist';
  await popup.form.emitChange(status);
  const statusMessage = popup.calls.filter((message) => message.type === 'ACTIVITY_SET_PREFERENCES').at(-1);
  assert.deepEqual(statusMessage.preferences, { statusDisplay: 'artist' });
  assert.equal(activityCard(popup, activity.id).querySelector('[data-activity-preference="statusDisplay"]').value, 'artist');

  card = activityCard(popup, activity.id);
  const master = card.querySelector('.service-master input');
  master.checked = false;
  await popup.form.emitChange(master);
  assert.deepEqual(popup.calls.find((message) => message.type === 'ACTIVITY_SET_ENABLED'), {
    type: 'ACTIVITY_SET_ENABLED', id: activity.id, enabled: false,
  });
  card = activityCard(popup, activity.id);
  assert.equal(card.classList.contains('is-disabled'), true);
  assert.equal(card.querySelector('.service-master input').checked, false);
  assert.equal(card.querySelector('[data-activity-preference="statusDisplay"]').disabled, false);
  assert.equal(popup.installed[0].preferences.showArtwork, false);
  assert.equal(popup.installed[0].preferences.statusDisplay, 'artist');
  assert.equal(popup.installed[0].preferences.showButtons, false);

  assert.equal(popup.calls.some((message) => message.type === 'ACTIVITY_SET_PREFERENCES' && message.id === activity.id), true);

  await popup.context.__popupTest.refreshInstalledActivities();
  assert.equal(popup.storageWrites.length, 0, 'opening or refreshing Activity state does not rewrite preferences');
  assert.equal(popup.installed[0].preferences.statusDisplay, 'artist');
});

test('Activity status labels customize only option text and retain saved values', async () => {
  const activity = {
    id: 'youtube-music', name: 'YouTube Music', enabled: true,
    settingsUi: { statusLabels: { app: 'YouTube Music', artist: 'Artist', track: 'Song title' } },
    preferences: { statusDisplay: 'track' },
  };
  const fallback = { id: 'older-activity', name: 'Older Activity', enabled: true };
  const popup = await createPopupHarness({ activities: [activity, fallback] });
  const options = activityCard(popup, activity.id).querySelector('[data-activity-preference="statusDisplay"]');
  assert.deepEqual(options.children.map((option) => [option.value, option.textContent]), [
    ['app', 'YouTube Music'], ['artist', 'Artist'], ['track', 'Song title'],
  ]);
  assert.equal(options.value, 'track');
  const fallbackOptions = activityCard(popup, fallback.id).querySelector('[data-activity-preference="statusDisplay"]');
  assert.deepEqual(fallbackOptions.children.map((option) => option.textContent),
    ['Activity name', 'Artist / creator', 'Media title']);
  fallback.settingsUi = { statusLabels: { artist: 'Presenter' } };
  popup.installed[1].settingsUi = fallback.settingsUi;
  await popup.context.__popupTest.refreshInstalledActivities();
  const partialOptions = activityCard(popup, fallback.id).querySelector('[data-activity-preference="statusDisplay"]');
  assert.deepEqual(partialOptions.children.map((option) => option.textContent),
    ['Activity name', 'Presenter', 'Media title']);
  options.value = 'artist';
  await popup.form.emitChange(options);
  assert.deepEqual(popup.calls.filter((call) => call.type === 'ACTIVITY_SET_PREFERENCES').at(-1).preferences,
    { statusDisplay: 'artist' });
  assert.equal(activityCard(popup, activity.id).querySelector('[data-activity-preference="statusDisplay"]').value, 'artist');
});

test('an Activity’s own settings share its popup card and save through the worker, even while it is off', async () => {
  const activity = {
    id: 'example-video-service', name: 'Example Video', enabled: false,
    settings: [
      { id: 'displayOrder', type: 'select', label: 'Display order', default: 'series',
        options: [{ label: 'Series first', value: 'series' }, { label: 'Episode first', value: 'episode' }] },
      { id: 'privacyMode', type: 'boolean', label: 'Privacy mode', default: false },
    ],
    settingValues: { displayOrder: 'episode' },
  };
  const popup = await createPopupHarness({ activities: [activity],
    rejectNext: { type: 'ACTIVITY_SET_SETTING', error: 'Setting rejected.' } });
  let card = activityCard(popup, activity.id);
  assert.deepEqual(card.querySelectorAll('legend').map((legend) => legend.textContent), ['Discord presence', 'Example Video options']);
  const order = card.querySelector('[data-activity-setting="displayOrder"]');
  assert.deepEqual(order.children.map((option) => [option.value, option.textContent]),
    [['series', 'Series first'], ['episode', 'Episode first']]);
  assert.equal(order.value, 'episode');
  assert.equal(order.disabled, false);

  const rejected = card.querySelector('[data-activity-setting="privacyMode"]');
  rejected.checked = true;
  await popup.form.emitChange(rejected);
  card = activityCard(popup, activity.id);
  assert.equal(card.querySelector('[data-activity-setting="privacyMode"]').checked, false);
  assert.equal(popup.document.getElementById('save-status').textContent, 'Setting rejected.');

  const privacy = card.querySelector('[data-activity-setting="privacyMode"]');
  privacy.checked = true;
  await popup.form.emitChange(privacy);
  assert.deepEqual(popup.calls.filter((message) => message.type === 'ACTIVITY_SET_SETTING').at(-1), {
    type: 'ACTIVITY_SET_SETTING', id: activity.id, settingId: 'privacyMode', value: true,
  });
  assert.equal(popup.installed[0].settingValues.privacyMode, true);
  assert.equal(activityCard(popup, activity.id).querySelector('[data-activity-setting="privacyMode"]').checked, true);
  assert.equal(popup.document.getElementById('save-status').textContent, 'Saved');
  assert.equal(popup.calls.some((message) => message.type === 'ACTIVITY_SET_PREFERENCES'), false);
});

test('popup exposes browser-close fallback and a failed Discord cleanup outcome', async () => {
  const popup = await createPopupHarness({ state: {
    delivery: {
      shutdownCleanup: { state: 'exit-fallback', reason: 'unsupported' },
      lastCleanupAttempt: { state: 'failed', source: 'document', httpStatus: 403, timestamp: 1_700_000_000_000 },
    },
  } });
  assert.equal(popup.document.getElementById('discord-cleanup-backup').textContent, 'Armed (exit fallback only) · unsupported');
  assert.match(popup.document.getElementById('discord-cleanup-last').textContent, /^Document exit: failed \(HTTP 403\)/);
});

test('active dynamic Activity uses its own name and package icon while Chromium diagnostics remain visible', async () => {
  const activity = {
    id: 'fresh-service-id', name: 'Fresh Service Name', enabled: true,
    icon: 'data:image/png;base64,CCCC', preferences: { ...DEFAULT_ACTIVITY_PREFERENCES },
  };
  const popup = await createPopupHarness({
    activities: [activity],
    state: {
      track: {
        activityId: activity.id,
        activityName: activity.name,
        source: activity.id,
        media: { title: 'A normalized title', artist: 'A normalized creator' },
        playback: { state: 'playing' },
      },
    },
  });
  assert.equal(popup.document.getElementById('active-service-icon').src, activity.icon);
  assert.equal(popup.document.getElementById('kicker').textContent, `Now playing · ${activity.name}`);
  assert.equal(popup.document.getElementById('title').textContent, 'A normalized title');
  assert.equal(popup.document.getElementById('artist').textContent, 'A normalized creator');
  assert.equal(popup.document.getElementById('local-visibility').textContent, 'normal');
  assert.equal(popup.document.getElementById('local-playback').textContent, 'playing');
  assert.match(popup.document.getElementById('local-last-report').textContent, /Latest report/);
  assert.match(popup.document.getElementById('local-last-clear').textContent, /replaced/);
  assert.equal(popup.document.getElementById('local-presence-intent').textContent, 'A report is active · playing');

  const noIcon = await createPopupHarness({
    activities: [{ ...activity, icon: '' }],
    state: { track: { activityId: activity.id, activityName: activity.name, media: { title: 'No icon title' }, playback: { state: 'playing' } } },
  });
  assert.equal(noIcon.document.getElementById('active-service-icon').src, 'icons/icon32.png');
  const tileIcon = activityTiles(noIcon)[0].querySelector('img');
  tileIcon.onerror();
  assert.equal(tileIcon.src, 'icons/icon32.png');
});

test('YouTube Music shows a pause badge on album art only while paused', async () => {
  const activity = {
    id: 'youtube-music', name: 'YouTube Music', enabled: true, icon: 'icons/icon32.png',
  };
  const popup = await createPopupHarness({
    activities: [activity],
    state: {
      track: {
        activityId: activity.id,
        activityName: activity.name,
        media: { title: 'A Song', artist: 'An Artist' },
        playback: { state: 'paused' },
        artwork: { large: 'https://example.com/cover.png' },
      },
    },
  });
  assert.equal(popup.document.getElementById('pause-mark').hidden, false);
  assert.equal(popup.document.getElementById('service-mark').hidden, true);
  assert.equal(popup.document.getElementById('kicker').textContent, 'Paused · YouTube Music');

  popup.dashboard.track.playback.state = 'playing';
  await popup.context.__popupTest.refresh();
  assert.equal(popup.document.getElementById('pause-mark').hidden, true);
  assert.equal(popup.document.getElementById('service-mark').hidden, false);

  const other = await createPopupHarness({
    activities: [{ id: 'fresh-service-id', name: 'Fresh Service Name', enabled: true }],
    state: {
      track: {
        activityId: 'fresh-service-id',
        activityName: 'Fresh Service Name',
        media: { title: 'A Video' },
        playback: { state: 'paused' },
      },
    },
  });
  assert.equal(other.document.getElementById('pause-mark').hidden, true);
  assert.equal(other.document.getElementById('service-mark').hidden, false);
});

test('music shows its album beneath the artist and uses the music stage layout', async () => {
  const activity = { id: 'youtube-music', name: 'YouTube Music', enabled: true, icon: 'icons/icon32.png' };
  const song = (media) => ({
    activityId: activity.id, activityName: activity.name, kind: 'song', media,
    playback: { state: 'playing', position: 10, duration: 180 },
    artwork: { large: 'https://example.com/cover.png' },
  });
  const popup = await createPopupHarness({
    activities: [activity],
    state: {
      track: song({ title: 'Signs Of Love', artist: 'Shihoko Hirata', album: 'Persona 4 Original Soundtrack' }),
      finalPresenceIntent: { type: 'listening', details: 'Signs Of Love', state: 'Shihoko Hirata' },
    },
  });
  const album = popup.document.getElementById('album');
  const albumLine = popup.document.getElementById('album-line');
  assert.equal(popup.document.getElementById('artist').textContent, 'Shihoko Hirata');
  assert.equal(album.textContent, 'Persona 4 Original Soundtrack');
  assert.equal(albumLine.hidden, false);
  assert.equal(popup.document.getElementById('now').dataset.media, 'music');

  // A single whose album repeats the title adds nothing, so the line stays hidden.
  popup.dashboard.track = song({ title: 'Hope Springs Eternal', artist: 'Witness', album: 'Hope Springs Eternal' });
  await popup.context.__popupTest.refresh();
  assert.equal(album.textContent, '');
  assert.equal(albumLine.hidden, true);

  const video = await createPopupHarness({
    activities: [{ id: 'youtube', name: 'YouTube', enabled: true }],
    state: {
      track: {
        activityId: 'youtube', activityName: 'YouTube', kind: 'video',
        media: { title: 'A Video', creator: 'A Channel', album: 'Not shown for video' },
        playback: { state: 'playing' },
      },
      finalPresenceIntent: { type: 'watching', details: 'A Video' },
    },
  });
  assert.equal(video.document.getElementById('album-line').hidden, true);
  assert.equal(video.document.getElementById('now').dataset.media, 'other');
});

test('tall poster artwork gets the poster stage; covers stay square and thumbnails stay wide', async () => {
  const activity = { id: 'anikoto', name: 'Anikoto', enabled: true, icon: 'icons/icon32.png' };
  const popup = await createPopupHarness({
    activities: [activity],
    state: {
      track: {
        activityId: activity.id, activityName: activity.name, kind: 'episode',
        media: { title: 'Episode 1', series: 'One Piece' },
        playback: { state: 'playing', position: 166, duration: 1477 },
        artwork: { large: 'https://example.com/poster.jpg' },
      },
      finalPresenceIntent: { type: 'watching', details: 'One Piece' },
    },
  });
  const art = popup.document.getElementById('art');
  const stage = popup.document.getElementById('now');
  const loadArtwork = async (width, height) => {
    Object.assign(art, { naturalWidth: width, naturalHeight: height });
    await art.emit('load');
    return stage.dataset.art;
  };

  assert.equal(await loadArtwork(500, 750), 'poster', 'a 2:3 TMDB poster');
  await popup.context.__popupTest.refresh();
  assert.equal(stage.dataset.art, 'poster', 'a refresh keeps the poster stage');
  assert.equal(await loadArtwork(460, 650), 'poster', 'a typical anime cover');
  assert.equal(await loadArtwork(600, 600), 'square', 'a square album cover');
  assert.equal(await loadArtwork(540, 600), 'square', 'a nearly square cover is still cropped square');
  assert.equal(await loadArtwork(1280, 720), 'wide', 'a video thumbnail');
});

test('a report without artwork previews the logo Discord shows; its own artwork still wins', async () => {
  const activity = { id: 'prime-video', name: 'Prime Video', enabled: true, icon: 'icons/icon32.png' };
  const logo = 'https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities-V2/main/activities/prime-video/icon.png';
  const browsing = {
    activityId: activity.id, activityName: activity.name, kind: 'generic', focusPolicy: 'foreground',
    media: { title: 'Browsing Prime Video' }, display: { details: 'Browsing Prime Video' },
    playback: { state: 'playing', elapsed: true, position: 40 }, artwork: {},
  };
  const popup = await createPopupHarness({
    activities: [activity],
    state: { track: browsing, finalPresenceIntent: { type: 'playing', details: 'Browsing Prime Video', assets: { largeImage: logo, largeText: 'Prime Video' } } },
  });
  const art = popup.document.getElementById('art');
  const stage = popup.document.getElementById('now');
  assert.equal(art.getAttribute('src'), logo);
  assert.equal(art.hidden, false);
  assert.equal(popup.document.getElementById('art-fallback').hidden, true);
  assert.equal(stage.dataset.art, 'square', 'the logo is laid out square before it loads');

  // A logo that cannot load falls back to the placeholder and is not retried.
  await art.emit('error');
  assert.equal(popup.document.getElementById('art-fallback').hidden, false);
  await popup.context.__popupTest.refresh();
  assert.equal(art.hidden, true);
  assert.equal(stage.dataset.art, 'missing');

  const ownArt = await createPopupHarness({
    activities: [activity],
    state: {
      track: { ...browsing, artwork: { large: 'https://example.com/show.jpg' } },
      finalPresenceIntent: { type: 'playing', details: 'Viewing Carrie', assets: { largeImage: 'https://example.com/show.jpg' } },
    },
  });
  assert.equal(ownArt.document.getElementById('art').getAttribute('src'), 'https://example.com/show.jpg');

  const noLogo = await createPopupHarness({
    activities: [activity],
    state: { track: browsing, finalPresenceIntent: { type: 'playing', details: 'Browsing Prime Video', assets: null } },
  });
  assert.equal(noLogo.document.getElementById('art').hidden, true);
  assert.equal(noLogo.document.getElementById('art-fallback').hidden, false);
  assert.equal(noLogo.document.getElementById('now').dataset.art, 'missing');
});

test('rejected updates restore backend state and stale removed Activities disappear from the popup', async () => {
  const activity = {
    id: 'stale-while-popup-open', name: 'Stale Activity', enabled: true,
    preferences: { ...DEFAULT_ACTIVITY_PREFERENCES, showArtwork: true },
  };
  const rejected = await createPopupHarness({
    activities: [activity],
    rejectNext: { type: 'ACTIVITY_SET_PREFERENCES', error: 'Activity rejected this setting.' },
  });
  const input = activityCard(rejected, activity.id).querySelector('[data-activity-preference="showArtwork"]');
  input.checked = false;
  await rejected.form.emitChange(input);
  assert.equal(activityCard(rejected, activity.id).querySelector('[data-activity-preference="showArtwork"]').checked, true);
  assert.equal(rejected.document.getElementById('save-status').textContent, 'Activity rejected this setting.');

  const removed = await createPopupHarness({
    activities: [activity],
    rejectNext: {
      type: 'ACTIVITY_SET_PREFERENCES',
      error: 'Activity stale-while-popup-open is not installed.',
      removeActivity: true,
    },
  });
  const staleControl = activityCard(removed, activity.id).querySelector('[data-activity-preference="showPaused"]');
  staleControl.checked = false;
  await removed.form.emitChange(staleControl);
  assert.equal(activityTiles(removed).length, 0);
  assert.equal(activityCard(removed, activity.id), null);
  assert.equal(removed.document.getElementById('activity-settings-section').hidden, true);
  assert.match(removed.document.getElementById('save-status').textContent, /not installed/);
});

function accountDelivery(activeId, ids = ['main', 'alt']) {
  return {
    authenticated: Boolean(activeId), available: Boolean(activeId), state: activeId ? 'active' : 'disconnected',
    message: activeId ? `Sharing activity as ${activeId}.` : 'Choose a Discord account to start sharing your activity.',
    activeAccountId: activeId, accounts: ids.map(id => ({ id, username: id, active: id === activeId })),
  };
}

// Account rows are rebuilt from delivery state; clicks reach the list through delegation.
function accountButtons(popup, listId) {
  return popup.document.getElementById(listId).descendants().filter(element => element.tagName === 'BUTTON');
}

async function createAccountPopup(delivery, onAccountMessage = () => null, options = {}) {
  const state = { delivery };
  const popup = await createPopupHarness({ ...options, state, async respond(message) {
    if (!['CONNECT_DISCORD', 'DISCONNECT_DISCORD', 'SWITCH_DISCORD_ACCOUNT', 'REMOVE_DISCORD_ACCOUNT'].includes(message.type)) return undefined;
    const result = await onAccountMessage(message, popup);
    if (result?.ok && result.delivery) popup.dashboard.delivery = structuredClone(result.delivery);
    return result || { ok: true, delivery: popup.dashboard.delivery, setup: { authenticated: popup.dashboard.delivery.authenticated } };
  } });
  return popup;
}

test('the Discord card names the active account and switches to another saved one in two clicks', async () => {
  const popup = await createAccountPopup(accountDelivery('main'), message =>
    message.type === 'SWITCH_DISCORD_ACCOUNT' ? { ok: true, delivery: accountDelivery(message.accountId), setup: { authenticated: true } } : null);
  const chip = popup.document.getElementById('discord-action');
  const menu = popup.document.getElementById('discord-accounts');
  assert.equal(chip.dataset.action, 'accounts');
  assert.equal(chip.dataset.state, 'active');
  assert.equal(chip.textContent, 'Mmain');
  assert.match(chip.getAttribute('aria-label'), /Discord account: main/);
  assert.equal(menu.hidden, true);
  assert.equal(popup.document.getElementById('discord-status').textContent, 'Sharing as main');

  await chip.emit('click');
  assert.equal(menu.hidden, false);
  assert.equal(chip.getAttribute('aria-expanded'), 'true');
  const [current, alt] = accountButtons(popup, 'discord-account-list');
  assert.equal(current.getAttribute('aria-current'), 'true');
  assert.equal(current.dataset.accountSwitch, undefined);
  assert.equal(alt.getAttribute('aria-label'), 'Switch to alt');

  await popup.document.getElementById('discord-account-list').emit('click', { target: alt });
  assert.deepEqual(popup.calls.filter(call => call.type === 'SWITCH_DISCORD_ACCOUNT'), [{ type: 'SWITCH_DISCORD_ACCOUNT', accountId: 'alt' }]);
  assert.equal(menu.hidden, true);
  assert.equal(chip.textContent, 'Aalt');
  assert.equal(accountButtons(popup, 'discord-account-list')[1].getAttribute('aria-current'), 'true');
  // The same refresh tick does not rebuild unchanged rows.
  const rows = popup.document.getElementById('discord-account-list').children;
  popup.context.__popupTest.renderDashboard(popup.dashboard);
  assert.equal(popup.document.getElementById('discord-account-list').children[0], rows[0]);
});

test('Settings lists saved accounts to use, add, or remove', async () => {
  const popup = await createAccountPopup(accountDelivery('main'), (message) => {
    if (message.type === 'REMOVE_DISCORD_ACCOUNT') return { ok: true, delivery: accountDelivery('main', ['main']), setup: { authenticated: true } };
    if (message.type === 'DISCONNECT_DISCORD') return { ok: true, delivery: accountDelivery('', []), setup: { authenticated: false } };
    return null;
  });
  const settingsAction = popup.document.getElementById('settings-discord-action');
  const list = popup.document.getElementById('settings-account-list');
  assert.equal(list.hidden, false);
  assert.equal(settingsAction.dataset.action, 'add');
  assert.equal(settingsAction.textContent, 'Add account');
  const rows = list.children;
  assert.deepEqual(rows.map(row => row.dataset.accountId), ['main', 'alt']);
  assert.match(rows[0].textContent, /mainActive account/);
  const [removeMain, useAlt, removeAlt] = accountButtons(popup, 'settings-account-list');
  assert.equal(removeMain.dataset.accountActive, 'true');
  assert.equal(useAlt.textContent, 'Use');
  assert.equal(useAlt.dataset.accountSwitch, 'alt');

  await settingsAction.emit('click');
  assert.equal(popup.calls.at(-2).type, 'CONNECT_DISCORD');

  await list.emit('click', { target: removeAlt });
  assert.deepEqual(popup.calls.find(call => call.type === 'REMOVE_DISCORD_ACCOUNT'), { type: 'REMOVE_DISCORD_ACCOUNT', accountId: 'alt' });
  assert.deepEqual(list.children.map(row => row.dataset.accountId), ['main']);

  // Removing the active account goes through Disconnect so its presence is cleared first.
  await list.emit('click', { target: accountButtons(popup, 'settings-account-list')[0] });
  assert.ok(popup.calls.some(call => call.type === 'DISCONNECT_DISCORD'));
  assert.equal(popup.calls.some(call => call.type === 'REMOVE_DISCORD_ACCOUNT' && call.accountId === 'main'), false);
  assert.equal(list.hidden, true);
  assert.equal(popup.document.getElementById('discord-action').dataset.action, 'connect');
  assert.equal(popup.document.getElementById('discord-action').textContent, 'Connect');
  assert.equal(settingsAction.textContent, 'Connect');
});

test('a failed switch keeps its error visible across refreshes until the next account action', async () => {
  const popup = await createAccountPopup(accountDelivery('main'), message => message.type === 'SWITCH_DISCORD_ACCOUNT'
    ? { ok: false, error: 'The Discord sign-in for alt expired. Add the account again.' } : null);
  await popup.document.getElementById('discord-action').emit('click');
  const alt = accountButtons(popup, 'discord-account-list')[1];
  await popup.document.getElementById('discord-account-list').emit('click', { target: alt });
  const notice = popup.document.getElementById('discord-notice');
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /sign-in for alt expired/);
  assert.ok(notice.classList.contains('is-error'));
  assert.equal(popup.document.getElementById('discord-accounts').hidden, false);
  await popup.context.__popupTest.refresh();
  assert.match(notice.textContent, /sign-in for alt expired/);
  assert.match(popup.document.getElementById('settings-account-notice').textContent, /sign-in for alt expired/);
  assert.equal(popup.document.getElementById('discord-action').textContent, 'Mmain');
  // Closing the switcher dismisses the error.
  await popup.document.getElementById('discord-action').emit('click');
  assert.equal(notice.hidden, true);
});

test('saved accounts show their Discord profile pictures and fall back to initials', async () => {
  const delivery = accountDelivery('main');
  delivery.accounts[0].avatarUrl = 'https://cdn.discordapp.com/avatars/1/0123456789abcdef0123456789abcdef.png?size=64';
  delivery.accounts[1].avatarUrl = 'https://example.com/tracker.png';
  const popup = await createAccountPopup(delivery);
  const chip = popup.document.getElementById('discord-action');
  const chipAvatar = chip.children[0];
  const image = chipAvatar.children[0];
  assert.equal(image.tagName, 'IMG');
  assert.equal(image.src, delivery.accounts[0].avatarUrl);
  assert.equal(image.referrerPolicy, 'no-referrer');
  assert.ok(chipAvatar.classList.contains('has-image'));
  const settingsAvatar = popup.document.getElementById('settings-account-list').children[0].children[0];
  assert.equal(settingsAvatar.children[0].src, delivery.accounts[0].avatarUrl);
  // Only Discord avatar addresses are loaded.
  const altAvatar = popup.document.getElementById('discord-account-list').children[1].children[0].children[0];
  assert.equal(altAvatar.children.length, 0);
  assert.equal(altAvatar.textContent, 'A');

  // The once-a-second refresh keeps the loaded picture instead of reloading it.
  await popup.context.__popupTest.refresh();
  assert.equal(chip.children[0].children[0], image);

  // A picture that fails to load leaves the initial and is not tried again.
  await image.emit('error');
  assert.equal(chipAvatar.children.length, 0);
  assert.equal(chipAvatar.classList.contains('has-image'), false);
  assert.equal(chipAvatar.textContent, 'M');
  popup.dashboard.delivery.accounts[1].username = 'alt renamed';
  await popup.context.__popupTest.refresh();
  assert.notEqual(chip.children[0], chipAvatar);
  assert.equal(chip.children[0].children.length, 0);
});

test('Settings offers experimental publishing to all accounts beside the saved accounts', async () => {
  const delivery = { ...accountDelivery('main', ['main', 'alt', 'third']), mirror: { enabled: true, suspended: false, accounts: [
    { id: 'alt', state: 'active', message: '' },
    { id: 'third', state: 'error', message: 'Discord sign-in expired' },
  ] } };
  const popup = await createAccountPopup(delivery);
  const row = popup.document.getElementById('publish-all-row');
  assert.equal(row.hidden, false);
  assert.match(popup.document.getElementById('publish-all-summary').textContent,
    /^Also sharing on 1 other account\. If the browser closes, some may keep the last activity until Discord expires it\.$/);
  const [main, alt, third] = popup.document.getElementById('settings-account-list').children.map(item => item.querySelector('small'));
  assert.equal(main.textContent, 'Active account');
  assert.equal(alt.textContent, 'Also sharing');
  assert.ok(alt.classList.contains('is-mirrored'));
  assert.equal(third.textContent, 'Couldn\'t share: Discord sign-in expired');
  assert.ok(third.classList.contains('is-warning'));
  assert.equal(popup.document.getElementById('hint').textContent, 'Sharing activity as main. Also on 1 other account.');

  // The toggle saves through the ordinary settings form.
  const toggle = popup.document.createElement('input');
  toggle.type = 'checkbox';
  toggle.name = 'publishToAllAccounts';
  toggle.checked = true;
  popup.form.append(toggle);
  await popup.form.emitChange(toggle);
  assert.equal(popup.storageWrites.at(-1).publishToAllAccounts, true);

  // Settings is not polled: turning it off shows at once, before the worker reports back.
  toggle.checked = false;
  await popup.form.emitChange(toggle);
  assert.equal(popup.storageWrites.at(-1).publishToAllAccounts, false);
  assert.match(popup.document.getElementById('publish-all-summary').textContent, /every saved account, not just the active one/);
  assert.equal(popup.document.getElementById('settings-account-list').children[1].querySelector('small').textContent, 'Saved');
});

test('the publish-to-all summary says honestly whether closing the browser clears the other accounts', async () => {
  const mirror = backups => ({ enabled: true, suspended: false, accounts: backups.map((backup, index) => ({
    id: ['alt', 'third'][index], state: 'active', message: '', backup,
  })) });
  const summary = async (delivery, options) => (await createAccountPopup(delivery, undefined, options))
    .document.getElementById('publish-all-summary').textContent;
  const three = accountDelivery('main', ['main', 'alt', 'third']);
  assert.equal(await summary({ ...three, mirror: mirror([true, true]) }),
    'Also sharing on 2 other accounts. Closing the browser clears them too, except after a crash.');
  // Until every sharing account's browser-close request is armed, say so.
  assert.equal(await summary({ ...three, mirror: mirror([true, false]) }),
    'Also sharing on 2 other accounts. If the browser closes, some may keep the last activity until Discord expires it.');
  assert.equal(await summary({ ...accountDelivery('main'), mirror: { enabled: true, accounts: [{ id: 'alt', state: 'idle' }] } }),
    'Your other accounts share when there is activity. Closing the browser clears them too, except after a crash.');
  // Firefox has no browser-close backup for any account.
  assert.equal(await summary({ ...three, mirror: mirror([false, false]) }, { firefox: true }),
    'Also sharing on 2 other accounts. Closing Firefox clears them too, unless it crashes or is forced to quit.');
});

test('the publish-to-all summary explains when it cannot share yet', async () => {
  const link = { transport: 'local', paired: true, connected: true, services: [], deviceName: 'My browser' };
  for (const [delivery, expected] of [
    [accountDelivery('main', ['main']), /^Add another Discord account to use this\.$/],
    [{ ...accountDelivery('main'), mirror: { enabled: false, accounts: [{ id: 'alt', state: 'idle' }] } }, /every saved account, not just the active one/],
    [{ ...accountDelivery('main'), link, mirror: { enabled: true, suspended: true, accounts: [] } }, /^Paused while ChudPresence Link publishes/],
    [{ ...accountDelivery(''), mirror: { enabled: true, accounts: [] } }, /^Choose an active account/],
    [{ ...accountDelivery('main'), mirror: { enabled: true, accounts: [{ id: 'alt', state: 'idle' }] } }, /^Your other accounts share when there is activity/],
  ]) {
    const popup = await createAccountPopup(delivery);
    assert.match(popup.document.getElementById('publish-all-summary').textContent, expected);
    // While it is off, other accounts show as plain saved accounts.
    if (!delivery.mirror?.enabled) {
      assert.ok(popup.document.getElementById('settings-account-list').children
        .every(item => ['Active account', 'Saved'].includes(item.querySelector('small').textContent)));
    }
  }
  const signedOut = await createAccountPopup(accountDelivery('', []));
  assert.equal(signedOut.document.getElementById('publish-all-row').hidden, true);
});

test('saved accounts with none active ask for a choice and show the worker notice', async () => {
  const delivery = { ...accountDelivery(''), notice: 'The last activity on main could not be removed and may stay visible until its Discord session expires.' };
  const popup = await createAccountPopup(delivery);
  const chip = popup.document.getElementById('discord-action');
  assert.equal(chip.dataset.state, 'choose');
  assert.equal(chip.textContent, 'Choose account');
  assert.equal(popup.document.getElementById('discord-title').textContent, 'Choose a Discord account');
  assert.equal(popup.document.getElementById('discord-status').textContent, 'No account selected');
  assert.equal(popup.document.getElementById('discord-disconnect').hidden, true);
  const notice = popup.document.getElementById('discord-notice');
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains('is-error'), false);
  assert.match(notice.textContent, /last activity on main/);
});

test('with a Link that takes accounts one at a time, accounts on local Discord show as sharing through Link', async () => {
  const link = { transport: 'local', accountHandoff: true, paired: true, connected: true, services: [], deviceName: 'My browser',
    accounts: [{ id: 'main', state: 'active' }, { id: 'alt', state: 'active' }, { id: 'third', state: 'blocked' }] };
  const delivery = { ...accountDelivery('main', ['main', 'alt', 'third']), link,
    mirror: { enabled: true, suspended: false, accounts: [{ id: 'third', state: 'active', message: '', backup: true }] } };
  const popup = await createAccountPopup(delivery);
  const [main, alt, third] = popup.document.getElementById('settings-account-list').children.map(item => item.querySelector('small'));
  assert.equal(main.textContent, 'Active account · through ChudPresence Link');
  assert.equal(alt.textContent, 'Sharing through ChudPresence Link');
  assert.equal(third.textContent, 'Also sharing', 'an account Link is still being handed keeps its own session');
  assert.equal(popup.document.getElementById('publish-all-summary').textContent,
    'Also sharing on 2 other accounts. 1 through ChudPresence Link. Closing the browser clears them too, except after a crash.');
  assert.equal(popup.document.getElementById('discord-status').textContent, 'Sharing as main through ChudPresence Link');
  assert.match(popup.document.getElementById('hint').textContent, /Also on 2 other accounts\.$/);
});

const POPUP_NOW = 1_800_000_000_000;

function updateActivities() {
  const activities = [
    { id: 'alpha', name: 'Alpha', version: '1.0.0', apiVersion: 2, enabled: true, icon: 'data:image/png;base64,alpha',
      matches: ['https://alpha.example.test/*'], network: [], pageAccess: { url: true }, source: { type: 'repository' } },
    { id: 'beta', name: 'Beta', version: '1.0.0', apiVersion: 1, enabled: true,
      matches: ['https://beta.example.test/*'], network: [], source: { type: 'repository' } },
    { id: 'gamma', name: 'Gamma', version: '2.0.0', apiVersion: 1, enabled: true,
      matches: ['https://gamma.example.test/*'], network: [], source: { type: 'repository' } },
  ];
  const catalog = { activities: [
    { ...activities[0], version: '1.1.0' },
    { ...activities[1], version: '1.0.1', matches: ['https://beta.example.test/*', 'https://beta-cdn.example.test/*'] },
    { ...activities[2], version: '2.0.0' },
    { ...activities[2], id: 'needs-newer', name: 'Needs newer', version: '9.0.0', minExtensionVersion: '9.0.0' },
  ] };
  return { activities: [...activities, { ...activities[2], id: 'needs-newer', name: 'Needs newer' }], catalog };
}

async function settlePopup() {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('the popup names Activity updates, offers Update all, and says which need review in the Library', async () => {
  const { activities, catalog } = updateActivities();
  const harness = await createPopupHarness({ activities, catalog, catalogFetchedAt: POPUP_NOW - 60_000, catalogPermission: true });
  await settlePopup();
  const card = harness.elements.get('updates-card');
  assert.equal(card.hidden, false);
  assert.equal(harness.elements.get('updates-title').textContent, '2 Activity updates');
  assert.equal(harness.elements.get('updates-copy').textContent, 'Alpha and Beta');
  const review = harness.elements.get('updates-review');
  assert.equal(review.hidden, false);
  assert.equal(review.textContent, 'Beta needs review', 'Beta runs on a new website');
  const updateAll = harness.elements.get('updates-all');
  assert.equal(updateAll.hidden, false);
  assert.equal(updateAll.textContent, 'Update all');
  assert.equal(updateAll.getAttribute('aria-label'), 'Update Alpha, then review the rest in the Activity Library');
  assert.deepEqual(harness.elements.get('updates-icons').children.map((icon) => icon.src),
    ['data:image/png;base64,alpha', 'icons/icon32.png']);
  assert.equal(harness.catalogFetches.length, 0, 'a recent catalog is not fetched again');
  const html = await readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');
  assert.match(html, /id="updates-review" href="activities\.html\?view=updates&amp;review=1"/);
});

test('Update all applies the ready updates, then opens the Library to review the rest', async () => {
  const { activities, catalog } = updateActivities();
  let harness;
  harness = await createPopupHarness({ activities, catalog, catalogFetchedAt: POPUP_NOW, respond(message) {
    if (message.type !== 'ACTIVITY_UPDATE_ALL') return undefined;
    for (const { id, version } of message.updates) harness.installed.find((activity) => activity.id === id).version = version;
    return { ok: true, result: { updated: [{ id: 'alpha', name: 'Alpha', version: '1.1.0' }], failed: [], skipped: [] } };
  } });
  await settlePopup();
  await harness.elements.get('updates-all').emit('click');
  await settlePopup();
  assert.deepEqual(harness.calls.find((call) => call.type === 'ACTIVITY_UPDATE_ALL').updates, [{ id: 'alpha', version: '1.1.0' }]);
  assert.equal(harness.reviewOpens.length, 1, 'the Library opens for Beta');
  assert.equal(harness.elements.get('updates-title').textContent, 'Beta has an update');
  assert.equal(harness.elements.get('updates-status').textContent, 'Updated Alpha to v1.1.0.');
});

test('Update all asks the worker for the updates that change no access, then shows what it did', async () => {
  const { activities, catalog } = updateActivities();
  const ready = [...activities, { ...activities[0], id: 'delta', name: 'Delta', icon: undefined }];
  const readyCatalog = { activities: [...catalog.activities.filter(({ id }) => id !== 'beta'), { ...catalog.activities[0], id: 'delta', name: 'Delta' }] };
  let harness;
  harness = await createPopupHarness({ activities: ready, catalog: readyCatalog, catalogFetchedAt: POPUP_NOW, respond(message) {
    if (message.type !== 'ACTIVITY_UPDATE_ALL') return undefined;
    for (const { id, version } of message.updates) harness.installed.find((activity) => activity.id === id).version = version;
    return { ok: true, result: { updated: message.updates.map(({ id, version }) => ({ id, name: id === 'alpha' ? 'Alpha' : 'Delta', version })), failed: [], skipped: [] } };
  } });
  await settlePopup();
  const updateAll = harness.elements.get('updates-all');
  assert.equal(updateAll.textContent, 'Update all');
  assert.equal(harness.elements.get('updates-review').hidden, true);
  updateAll.focus();
  await updateAll.emit('click');
  await settlePopup();
  const request = harness.calls.find((call) => call.type === 'ACTIVITY_UPDATE_ALL');
  assert.deepEqual(request.updates, [{ id: 'alpha', version: '1.1.0' }, { id: 'delta', version: '1.1.0' }]);
  assert.equal(harness.elements.get('updates-card').hidden, false, 'the outcome stays until the popup closes');
  assert.equal(harness.elements.get('updates-title').textContent, 'Activities are up to date');
  assert.equal(harness.elements.get('updates-copy').textContent, 'Updated 2 Activities.');
  assert.equal(updateAll.hidden, true);
  assert.equal(harness.document.activeElement, harness.elements.get('updates-card'));
});

test('a failed update keeps the popup open with its reason, and updates that all need review open the Library at once', async () => {
  const { activities, catalog } = updateActivities();
  const harness = await createPopupHarness({ activities, catalog, catalogFetchedAt: POPUP_NOW, respond(message) {
    if (message.type !== 'ACTIVITY_UPDATE_ALL') return undefined;
    return { ok: true, result: { updated: [], failed: [{ id: 'alpha', name: 'Alpha', error: 'Activity code integrity check failed.' }], skipped: [] } };
  } });
  await settlePopup();
  await harness.elements.get('updates-all').emit('click');
  await settlePopup();
  assert.equal(harness.reviewOpens.length, 0, 'the popup stays to say what failed');
  assert.equal(harness.elements.get('updates-title').textContent, '2 Activity updates');
  const status = harness.elements.get('updates-status');
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, "Couldn't update Alpha: Activity code integrity check failed.");
  assert.ok(status.classList.contains('is-error'));
  assert.equal(harness.elements.get('updates-review').hidden, false, 'the review line still opens the Library');

  const reviewOnly = await createPopupHarness({ activities, catalog: { activities: catalog.activities.filter(({ id }) => id !== 'alpha') },
    catalogFetchedAt: POPUP_NOW });
  await settlePopup();
  assert.equal(reviewOnly.elements.get('updates-title').textContent, 'Beta has an update');
  assert.equal(reviewOnly.elements.get('updates-copy').textContent, 'Version 1.0.1 changes what it can access');
  const button = reviewOnly.elements.get('updates-all');
  assert.equal(button.textContent, 'Update');
  assert.equal(button.getAttribute('aria-label'), 'Review Beta in the Activity Library');
  await button.emit('click');
  assert.equal(reviewOnly.calls.some((call) => call.type === 'ACTIVITY_UPDATE_ALL'), false);
  assert.equal(reviewOnly.reviewOpens.length, 1);
});

test('the popup hides the update notice when every Activity is current', async () => {
  const { activities } = updateActivities();
  const harness = await createPopupHarness({ activities, catalog: { activities }, catalogFetchedAt: POPUP_NOW });
  await settlePopup();
  assert.equal(harness.elements.get('updates-card').hidden, true);
  const noCatalog = await createPopupHarness({ activities });
  await settlePopup();
  assert.equal(noCatalog.elements.get('updates-card').hidden, true);
});

test('an old catalog is refreshed from the popup only with catalog access, and at most every six hours', async () => {
  const { activities, catalog } = updateActivities();
  const stale = POPUP_NOW - UPDATE_CHECK_INTERVAL_MS - 1;
  const current = { activities: activities.slice(0, 3) };

  const refreshed = await createPopupHarness({ activities, catalog: current, freshCatalog: catalog,
    catalogFetchedAt: stale, catalogPermission: true });
  await settlePopup();
  assert.deepEqual(refreshed.catalogFetches, [{ force: true }]);
  assert.deepEqual(refreshed.permissionChecks[0].origins, ['https://raw.githubusercontent.com/*', 'https://api.github.com/*']);
  assert.ok(refreshed.storageWrites.some((write) => write[UPDATE_CHECKED_KEY] === POPUP_NOW));
  assert.equal(refreshed.elements.get('updates-card').hidden, false, 'updates found by the refresh appear');
  assert.equal(refreshed.elements.get('updates-title').textContent, '2 Activity updates');

  const withoutAccess = await createPopupHarness({ activities, catalog: current, catalogFetchedAt: stale, catalogPermission: false });
  await settlePopup();
  assert.equal(withoutAccess.catalogFetches.length, 0);
  assert.equal(withoutAccess.storageWrites.some((write) => UPDATE_CHECKED_KEY in write), false);

  const checkedRecently = await createPopupHarness({ activities, catalog: current, catalogFetchedAt: stale,
    checkedAt: POPUP_NOW - 60_000, catalogPermission: true });
  await settlePopup();
  assert.equal(checkedRecently.catalogFetches.length, 0, 'a failed check is not retried on every opening');
});

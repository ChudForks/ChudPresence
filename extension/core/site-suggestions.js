// Activity suggestions: an opt-in mode that compares the address of the page in
// the selected tab with the cached Activity catalog and, when an Activity that is
// not installed supports it, shows a small prompt on that page.
//
// The address is checked here, in the extension, against the catalog already in
// local storage. No part of it is sent anywhere: the catalog refresh below runs
// on a daily alarm, never because of a page you open, and requests only the
// catalog. Activity code is downloaded only when you choose Add Activity.
import { catalogEntryCompatibility } from './activity-updates.js';
import { missingActivityFeatures } from './activity-validator.js';
import { activityPermissionPatterns } from './activity-sites.js';
import { hasHostPermissions, hasUserScriptsPermission } from './activity-permissions.js';
import { DEFAULT_YOUTUBE_DECISION_KEY } from './default-activity.js';

/** The browser access the mode needs: reading tab addresses and showing its prompt on HTTPS pages. */
export const SITE_SUGGESTION_ORIGINS = Object.freeze(['https://*/*']);
export const SITE_SUGGESTIONS_KEY = 'siteSuggestions';
export const SITE_SUGGESTION_HIDDEN_KEY = 'siteSuggestionHiddenSites';
export const SITE_SUGGESTION_CATALOG_ALARM = 'site-suggestions-catalog';
export const SITE_SUGGESTION_MESSAGES = Object.freeze([
  'SITE_SUGGESTIONS_STATE',
  'SITE_SUGGESTIONS_SET',
  'SITE_SUGGESTIONS_PENDING',
  'SITE_SUGGESTIONS_CLEAR_HIDDEN',
]);
export const SITE_SUGGESTION_ACTION = 'SITE_SUGGESTION_ACTION';

const CATALOG_ORIGINS = Object.freeze(['https://api.github.com/*', 'https://raw.githubusercontent.com/*']);
// Session keys: sites already offered since the browser started, prompts on
// screen, and a turn-on the popup started before the browser closed it.
const SHOWN_KEY = 'siteSuggestionShownSites';
const PROMPTS_KEY = 'siteSuggestionPrompts';
const ENABLING_KEY = 'siteSuggestionEnabling';
const DAY_MS = 24 * 60 * 60 * 1000;
// A catalog the Library refreshed within this long is fresh enough for the daily check.
const CATALOG_STALE_MS = 12 * 60 * 60 * 1000;
const PROMPT_TTL_MS = 30 * 60 * 1000;
const ENABLING_TTL_MS = 5 * 60 * 1000;
const MAX_HIDDEN_SITES = 500;
const MAX_SHOWN_SITES = 200;
const MAX_PROMPTS = 20;

/** The host a suggestion is for, or '' when the address is not an HTTPS page. */
export function siteSuggestionHost(value) {
  let url;
  try { url = new URL(value); } catch { return ''; }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  return url.hostname.toLowerCase().replace(/\.$/, '');
}

/** Whether an address matches a catalog match pattern, as the browser matches it for an Activity. */
export function urlMatchesPattern(pattern, value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  const match = typeof pattern === 'string' ? pattern.match(/^(https?):\/\/([^/]+)(\/.*)$/i) : null;
  if (!match || url.protocol !== `${match[1].toLowerCase()}:`) return false;
  const hostPattern = match[2].toLowerCase();
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const hostMatches = hostPattern === '*' ? true : hostPattern.startsWith('*.')
    ? host === hostPattern.slice(2) || host.endsWith(`.${hostPattern.slice(2)}`)
    : host === hostPattern;
  if (!hostMatches) return false;
  const path = match[3].split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${path}$`).test(`${url.pathname}${url.search}`);
}

// A pattern naming an exact host and a longer fixed path describes a site more closely.
function patternSpecificity(pattern) {
  const [, host = '', path = ''] = pattern.match(/^https?:\/\/([^/]+)(\/.*)$/i) || [];
  return (host.includes('*') ? 0 : 10_000) + host.replace(/^\*\./, '').length * 10 + path.replaceAll('*', '').length;
}

export function normalizeHiddenSites(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter((host) => typeof host === 'string' && siteSuggestionHost(`https://${host}/`) === host))]
      .slice(-MAX_HIDDEN_SITES)
    : [];
}

/**
 * The catalog Activity to suggest for an address, or null. It leaves out
 * Activities that are installed, that you removed, that this version cannot
 * install, and those that work only on servers you add yourself.
 */
export function findSiteSuggestion(catalog, value, {
  installedIds = [], removedIds = [], hiddenSites = [], extensionVersion = '',
} = {}) {
  const host = siteSuggestionHost(value);
  if (!host || hiddenSites.includes(host)) return null;
  const skip = new Set([...installedIds, ...removedIds]);
  let best = null;
  for (const entry of Array.isArray(catalog?.activities) ? catalog.activities : []) {
    if (!entry || typeof entry.id !== 'string' || skip.has(entry.id) || entry.unsupportedBy !== undefined ||
        entry.siteAccess !== undefined || !Array.isArray(entry.matches) ||
        catalogEntryCompatibility(entry, extensionVersion)) continue;
    const matched = entry.matches.filter((pattern) => urlMatchesPattern(pattern, value));
    if (!matched.length) continue;
    if (Array.isArray(entry.excludeMatches) && entry.excludeMatches.some((pattern) => urlMatchesPattern(pattern, value))) continue;
    const score = Math.max(...matched.map(patternSpecificity));
    if (!best || score > best.score) best = { entry, score };
  }
  return best ? { entry: best.entry, host } : null;
}

/**
 * The prompt, injected into the page's top frame in the extension's isolated
 * world. It must stay self-contained: the browser serializes it on its own.
 */
export function showSiteSuggestionPrompt(payload) {
  const TAG = 'chudpresence-suggestion';
  if (!payload || location.origin !== payload.origin) return false;
  document.querySelector(TAG)?.remove();
  const runtime = (globalThis.browser || globalThis.chrome)?.runtime;
  if (!runtime?.sendMessage) return false;
  const host = document.createElement(TAG);
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial !important; position: fixed !important; top: 16px !important; right: 16px !important;
      z-index: 2147483647 !important; display: block !important; width: 336px !important;
      max-width: calc(100vw - 32px) !important; color-scheme: dark !important; }
    .card { box-sizing: border-box; padding: 16px; border: 1px solid rgba(255,255,255,.17); border-radius: 16px;
      background: #131318; color: #fff; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 18px 48px rgba(0,0,0,.45), 0 0 0 1px rgba(139,77,255,.18); animation: enter .18s ease-out; }
    @keyframes enter { from { opacity: 0; transform: translateY(-6px); } }
    @media (prefers-reduced-motion: reduce) { .card { animation: none; } }
    header { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; }
    header img { width: 20px; height: 20px; border-radius: 5px; }
    .brand { flex: 1; font-size: 12px; font-weight: 600; letter-spacing: .04em; color: rgba(255,255,255,.64); text-transform: uppercase; }
    .close { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 8px;
      background: transparent; color: rgba(255,255,255,.64); cursor: pointer; }
    .close:hover { background: rgba(255,255,255,.09); color: #fff; }
    .close svg { width: 16px; height: 16px; stroke: currentColor; stroke-width: 2; stroke-linecap: round; fill: none; }
    h2 { margin: 0 0 4px; font-family: inherit; font-size: 16px; font-weight: 600; line-height: 1.3; color: #fff; }
    p { margin: 0; color: rgba(255,255,255,.78); }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
    .actions[hidden], .status:empty { display: none; }
    button.primary, button.secondary { min-height: 34px; padding: 0 14px; border-radius: 10px;
      font-family: inherit; font-size: 13px; font-weight: 600; line-height: 1; cursor: pointer; }
    button.primary { border: 0; color: #fff; background: linear-gradient(100deg, #3d7bff, #8b4dff 52%, #f23fc5); }
    button.secondary { border: 1px solid rgba(255,255,255,.17); color: #fff; background: rgba(255,255,255,.055); }
    button.secondary:hover { background: rgba(255,255,255,.13); }
    button:disabled { opacity: .6; cursor: default; }
    button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    .status { margin-top: 10px; font-size: 13px; color: rgba(255,255,255,.78); }
    .status.error { color: #ff9cbc; }`;
  const card = document.createElement('section');
  card.className = 'card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'ChudPresence Activity suggestion');
  const header = document.createElement('header');
  const icon = document.createElement('img');
  icon.alt = '';
  if (typeof payload.icon === 'string' && payload.icon.startsWith('data:image/png;base64,')) icon.src = payload.icon;
  else icon.hidden = true;
  const brand = document.createElement('span');
  brand.className = 'brand';
  brand.textContent = 'ChudPresence';
  const close = document.createElement('button');
  close.className = 'close';
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.title = 'Close';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const cross = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  cross.setAttribute('d', 'M6 6l12 12M18 6 6 18');
  svg.append(cross);
  close.append(svg);
  header.append(icon, brand, close);
  const title = document.createElement('h2');
  title.textContent = `${payload.name} is a supported Activity`;
  const text = document.createElement('p');
  text.textContent = `Add it to show what you’re doing on ${payload.host} in your Discord status.`;
  const actions = document.createElement('div');
  actions.className = 'actions';
  const add = document.createElement('button');
  add.className = 'primary';
  add.type = 'button';
  add.textContent = 'Add Activity';
  const hide = document.createElement('button');
  hide.className = 'secondary';
  hide.type = 'button';
  hide.textContent = 'Don’t show again';
  hide.title = `Stop suggesting Activities on ${payload.host}`;
  actions.append(add, hide);
  const status = document.createElement('p');
  status.className = 'status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  card.append(header, title, text, actions, status);
  root.append(style, card);
  let timer = 0;
  const dismiss = () => { clearTimeout(timer); host.remove(); };
  const send = (action) => Promise.resolve(runtime.sendMessage({ type: 'SITE_SUGGESTION_ACTION', token: payload.token, action }));
  const trusted = (handler) => (event) => { if (event.isTrusted) handler(event); };
  close.addEventListener('click', trusted(() => { dismiss(); void send('close').catch(() => {}); }));
  hide.addEventListener('click', trusted(() => { dismiss(); void send('hide').catch(() => {}); }));
  card.addEventListener('keydown', trusted((event) => {
    if (event.key === 'Escape') { dismiss(); void send('close').catch(() => {}); }
  }));
  add.addEventListener('click', trusted(async () => {
    add.disabled = true;
    hide.disabled = true;
    add.textContent = 'Adding…';
    status.className = 'status';
    status.textContent = '';
    try {
      const response = await send('add');
      if (!response?.ok) throw new Error(response?.error || 'ChudPresence could not add this Activity.');
      actions.hidden = true;
      if (response.result?.status === 'library') {
        title.textContent = `Finish adding ${payload.name}`;
        text.textContent = 'The Activity Library opened in a new tab so you can review and add it there.';
      } else {
        title.textContent = `${payload.name} added`;
        text.textContent = 'It starts on this page in a moment. If nothing shows in ChudPresence, reload the page.';
      }
      timer = setTimeout(dismiss, 8000);
    } catch (error) {
      add.disabled = false;
      hide.disabled = false;
      add.textContent = 'Try again';
      status.className = 'status error';
      status.textContent = String(error?.message || error || 'ChudPresence could not add this Activity.');
    }
  }));
  document.documentElement.append(host);
  return true;
}

function randomToken() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The background side of the mode. Dependencies are passed in so tests can
 * replace the browser, the catalog, and installation.
 */
export function createSiteSuggestions({
  api,
  readCatalog,
  refreshCatalog,
  loadRecords,
  downloadPackage,
  installPackage,
  openLibrary,
  extensionVersion = () => api.runtime?.getManifest?.().version || '0.0.0',
  now = () => Date.now(),
}) {
  const memory = new Map();
  const evaluating = new Set();
  let iconData = null;
  let refreshing = null;

  async function sessionGet(key, fallback) {
    const session = api.storage?.session;
    if (!session?.get) return memory.has(key) ? memory.get(key) : fallback;
    try { return (await session.get(key))?.[key] ?? fallback; } catch { return fallback; }
  }

  async function sessionSet(key, value) {
    memory.set(key, value);
    const session = api.storage?.session;
    if (!session?.set) return;
    try { await session.set({ [key]: value }); } catch {}
  }

  async function readPrompts() {
    const value = await sessionGet(PROMPTS_KEY, {});
    const time = now();
    return Object.fromEntries(Object.entries(value && typeof value === 'object' ? value : {})
      .filter(([, prompt]) => prompt && Number.isInteger(prompt.tabId) && typeof prompt.host === 'string' &&
        typeof prompt.activityId === 'string' && Number.isFinite(prompt.expires) && prompt.expires > time));
  }

  async function writePrompts(prompts) {
    const entries = Object.entries(prompts).sort(([, a], [, b]) => a.expires - b.expires).slice(-MAX_PROMPTS);
    await sessionSet(PROMPTS_KEY, Object.fromEntries(entries));
  }

  async function forgetPrompt(token) {
    const prompts = await readPrompts();
    delete prompts[token];
    await writePrompts(prompts);
  }

  async function readStored() {
    const stored = await api.storage.local.get([SITE_SUGGESTIONS_KEY, SITE_SUGGESTION_HIDDEN_KEY, DEFAULT_YOUTUBE_DECISION_KEY]);
    return {
      on: stored?.[SITE_SUGGESTIONS_KEY] === true,
      hiddenSites: normalizeHiddenSites(stored?.[SITE_SUGGESTION_HIDDEN_KEY]),
      removedIds: stored?.[DEFAULT_YOUTUBE_DECISION_KEY] === 'removed' ? ['youtube'] : [],
    };
  }

  const hasAccess = () => hasHostPermissions([...SITE_SUGGESTION_ORIGINS], api);

  async function catalogState() {
    try {
      const result = await readCatalog();
      return { catalog: result?.catalog || null, fetchedAt: Number(result?.fetchedAt) || 0 };
    } catch { return { catalog: null, fetchedAt: 0 }; }
  }

  async function promptIcon() {
    if (iconData !== null) return iconData;
    try {
      const response = await fetch(api.runtime.getURL('icons/icon48.png'));
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      iconData = `data:image/png;base64,${btoa(binary)}`;
    } catch { iconData = ''; }
    return iconData;
  }

  /** Offer an Activity for the page in this tab when the mode is on and one fits. */
  async function evaluate(tab) {
    if (!tab || !Number.isInteger(tab.id) || tab.incognito || tab.active !== true || tab.status !== 'complete') return null;
    const host = siteSuggestionHost(tab.url);
    if (!host || evaluating.has(host)) return null;
    evaluating.add(host);
    try {
      const stored = await readStored();
      if (!stored.on || stored.hiddenSites.includes(host) || !await hasAccess()) return null;
      const shown = await sessionGet(SHOWN_KEY, []);
      if (Array.isArray(shown) && shown.includes(host)) return null;
      const { catalog } = await catalogState();
      if (!catalog) return null;
      const records = await loadRecords();
      const suggestion = findSiteSuggestion(catalog, tab.url, {
        installedIds: Object.keys(records || {}), removedIds: stored.removedIds,
        hiddenSites: stored.hiddenSites, extensionVersion: extensionVersion(),
      });
      if (!suggestion) return null;
      // Each site is offered once per browser session, even if the page refuses the prompt.
      await sessionSet(SHOWN_KEY, [...(Array.isArray(shown) ? shown : []), host].slice(-MAX_SHOWN_SITES));
      const token = randomToken();
      const prompts = await readPrompts();
      prompts[token] = { tabId: tab.id, host, activityId: suggestion.entry.id, expires: now() + PROMPT_TTL_MS };
      await writePrompts(prompts);
      try {
        await api.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          func: showSiteSuggestionPrompt,
          args: [{ token, name: suggestion.entry.name, host, origin: new URL(tab.url).origin, icon: await promptIcon() }],
        });
      } catch {
        // Browser pages such as extension stores refuse scripts. The site stays marked as offered.
        await forgetPrompt(token);
        return null;
      }
      return suggestion;
    } finally {
      evaluating.delete(host);
    }
  }

  function handleTabUpdated(tabId, changeInfo, tab) {
    // A finished load, or a same-document route change after one.
    if (changeInfo?.status !== 'complete' && !(changeInfo?.url && tab?.status === 'complete')) return Promise.resolve(null);
    return evaluate(tab).catch(() => null);
  }

  async function handleTabActivated({ tabId } = {}) {
    if (!Number.isInteger(tabId)) return null;
    try { return await evaluate(await api.tabs.get(tabId)); } catch { return null; }
  }

  async function addActivity(prompt, token) {
    const { catalog } = await catalogState();
    const entry = catalog?.activities?.find((item) => item?.id === prompt.activityId);
    const records = await loadRecords();
    if (records?.[prompt.activityId]) {
      await forgetPrompt(token);
      return { action: 'add', status: 'installed', id: prompt.activityId };
    }
    if (!entry || catalogEntryCompatibility(entry, extensionVersion())) {
      throw new Error('This Activity is no longer available here. Open the Activity Library to look for it.');
    }
    const library = async () => {
      await forgetPrompt(token);
      await openLibrary(entry.id);
      return { action: 'add', status: 'library', id: entry.id };
    };
    // The Library asks about these with its own dialogs and permission requests.
    if (!await hasUserScriptsPermission(api) || missingActivityFeatures(entry, extensionVersion()) ||
        !await hasHostPermissions([...entry.matches, ...(entry.network || [])], api) ||
        !await hasHostPermissions([...CATALOG_ORIGINS], api)) return library();
    let activityPackage;
    try {
      activityPackage = await downloadPackage(entry.id, catalog);
    } catch (error) {
      if (error?.code === 'catalog_metadata_mismatch') return library();
      throw error;
    }
    await installPackage({ ...activityPackage, sourceType: 'repository' });
    await forgetPrompt(token);
    return { action: 'add', status: 'installed', id: entry.id };
  }

  /** A button on a prompt. Only the prompt this extension put on that tab's page can use its token. */
  async function handleAction(message, sender) {
    const action = message?.action;
    if (typeof message?.token !== 'string' || !['add', 'hide', 'close'].includes(action)) {
      throw new Error('Unknown suggestion action.');
    }
    const prompt = (await readPrompts())[message.token];
    if (!prompt || sender?.tab?.id !== prompt.tabId || sender.frameId !== 0 || siteSuggestionHost(sender.url) !== prompt.host) {
      throw new Error('This suggestion has expired. Open the Activity Library to add the Activity.');
    }
    if (action === 'add') return addActivity(prompt, message.token);
    await forgetPrompt(message.token);
    if (action === 'hide') await hideSite(prompt.host);
    return { action };
  }

  async function hideSite(host) {
    const { hiddenSites } = await readStored();
    await api.storage.local.set({ [SITE_SUGGESTION_HIDDEN_KEY]: normalizeHiddenSites([...hiddenSites.filter((item) => item !== host), host]) });
  }

  /**
   * What the browser no longer lets ChudPresence reach: Discord's sign-in and
   * presence addresses, then installed, enabled Activities' websites. When the
   * person chose "On all sites" in the browser's own site access settings,
   * removing all-sites access withholds the manifest's hosts too.
   */
  async function activitiesMissingAccess() {
    const missing = [];
    let required = [];
    try { required = api.runtime.getManifest?.().host_permissions || []; } catch {}
    const discord = required.filter((origin) => /^https:\/\/discord\.com\//.test(origin));
    if (discord.length && !await hasHostPermissions(discord, api)) {
      missing.push({ id: 'discord', name: 'Discord sharing', origins: discord });
    }
    for (const record of Object.values(await loadRecords() || {})) {
      if (!record?.enabled || !record.metadata?.id) continue;
      const origins = activityPermissionPatterns(record);
      if (origins.length && !await hasHostPermissions(origins, api)) {
        missing.push({ id: record.metadata.id, name: record.metadata.name || record.metadata.id, origins });
      }
    }
    return missing;
  }

  async function status() {
    const [stored, access, missing, { catalog, fetchedAt }] = await Promise.all([
      readStored(), hasAccess(), activitiesMissingAccess(), catalogState(),
    ]);
    return {
      enabled: stored.on && access,
      access,
      hiddenSites: stored.hiddenSites,
      catalogReady: Boolean(catalog),
      catalogFetchedAt: fetchedAt,
      accessMissing: missing,
      missingOrigins: [...new Set(missing.flatMap((item) => item.origins))],
    };
  }

  async function refreshCatalogIfStale({ force = false } = {}) {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const { catalog, fetchedAt } = await catalogState();
      if (!force && catalog && now() - fetchedAt < CATALOG_STALE_MS) return false;
      if (!await hasHostPermissions([...CATALOG_ORIGINS], api)) return false;
      await refreshCatalog();
      return true;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function scheduleCatalogRefresh() {
    const { catalog, fetchedAt } = await catalogState();
    const age = catalog ? now() - fetchedAt : DAY_MS;
    await api.alarms.create(SITE_SUGGESTION_CATALOG_ALARM, {
      delayInMinutes: Math.max(1, Math.ceil((DAY_MS - Math.min(age, DAY_MS)) / 60_000)),
      periodInMinutes: DAY_MS / 60_000,
    });
  }

  async function turnOn() {
    if (!await hasAccess()) throw new Error('Activity suggestions need access to all websites. Your browser did not grant it.');
    await api.storage.local.set({ [SITE_SUGGESTIONS_KEY]: true });
    await sessionSet(ENABLING_KEY, 0);
    await scheduleCatalogRefresh().catch(() => {});
    // The first list of supported sites, fetched because you turned this on.
    void refreshCatalogIfStale().catch(() => {});
    return status();
  }

  async function turnOff({ revoke = true } = {}) {
    await api.storage.local.set({ [SITE_SUGGESTIONS_KEY]: false });
    await sessionSet(ENABLING_KEY, 0);
    await sessionSet(PROMPTS_KEY, {});
    await Promise.resolve(api.alarms.clear(SITE_SUGGESTION_CATALOG_ALARM)).catch(() => {});
    if (revoke) {
      try { await api.permissions.remove({ origins: [...SITE_SUGGESTION_ORIGINS] }); } catch {}
    }
    return status();
  }

  /** Messages from extension pages. */
  async function handlePageMessage(message) {
    if (message.type === 'SITE_SUGGESTIONS_STATE') return status();
    if (message.type === 'SITE_SUGGESTIONS_SET') return message.enabled === true ? turnOn() : turnOff();
    if (message.type === 'SITE_SUGGESTIONS_PENDING') {
      await sessionSet(ENABLING_KEY, message.cancel === true ? 0 : now() + ENABLING_TTL_MS);
      return { pending: message.cancel !== true };
    }
    if (message.type === 'SITE_SUGGESTIONS_CLEAR_HIDDEN') {
      await api.storage.local.set({ [SITE_SUGGESTION_HIDDEN_KEY]: [] });
      return status();
    }
    throw new Error('Unknown Activity suggestion request.');
  }

  /** The browser granted access. Finish a turn-on whose page closed during the browser's request. */
  async function handlePermissionsAdded() {
    const pending = await sessionGet(ENABLING_KEY, 0);
    if (!Number.isFinite(pending) || pending <= now() || !await hasAccess()) return false;
    await turnOn();
    return true;
  }

  /** Access removed from the browser's own settings turns the mode off, so it never looks on while it cannot run. */
  async function handlePermissionsRemoved() {
    const stored = await readStored();
    if (!stored.on || await hasAccess()) return false;
    await turnOff({ revoke: false });
    return true;
  }

  async function handleAlarm(alarm) {
    if (alarm?.name !== SITE_SUGGESTION_CATALOG_ALARM) return false;
    const stored = await readStored();
    if (!stored.on || !await hasAccess()) {
      await Promise.resolve(api.alarms.clear(SITE_SUGGESTION_CATALOG_ALARM)).catch(() => {});
      return true;
    }
    await refreshCatalogIfStale().catch(() => {});
    return true;
  }

  /** Worker start: browsers may drop alarms on restart, and access may have changed while it slept. */
  async function startup() {
    const stored = await readStored();
    if (!stored.on) return;
    if (!await hasAccess()) {
      await turnOff({ revoke: false });
      return;
    }
    const existing = await Promise.resolve(api.alarms.get?.(SITE_SUGGESTION_CATALOG_ALARM)).catch(() => null);
    if (!existing) await scheduleCatalogRefresh().catch(() => {});
  }

  return {
    evaluate, handleTabUpdated, handleTabActivated, handleAction, handlePageMessage,
    handlePermissionsAdded, handlePermissionsRemoved, handleAlarm, startup, status,
    refreshCatalogIfStale,
  };
}

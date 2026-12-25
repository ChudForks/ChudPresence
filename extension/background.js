import { browserApi, isFirefox, registerOnboarding } from './platform/browser-api.js';
import { migratePlatformSettings } from './platform/migration.js';
import {
  ACTIVITY_PRIORITY_STORAGE_KEY, normalizeActivityPriorityRules, validateActivityPriorityRules, selectPriorityActivity,
} from './core/activity-priority.js';
import { ActivityRegistry } from './core/activity-registry.js';
import { createForegroundTracker } from './core/foreground.js';
import { ActivityManager, sanitizeDiagnosticValue } from './core/activity-manager.js';
import { applyActivityUpdates } from './core/activity-bulk-update.js';
import { registerActivityRestoreHandlers } from './core/activity-restore.js';
import {
  ensureBundledYouTubeInstalled,
  rememberBundledYouTubeRemoval,
} from './core/default-activity.js';
import { shouldInvalidateActivityTab, shouldRetireActivityTab } from './core/tab-lifecycle.js';
import { createPresenceSession } from './core/presence.js';
import { createPresenceClearDelay } from './core/presence-clear-delay.js';
import {
  applicationIdForPresence,
  DEFAULT_SETTINGS,
  isTrackAllowed,
  LEGACY_APPLICATION_ID_SETTINGS,
  LEGACY_DETAIL_SETTINGS,
  RETIRED_PROVIDER_SETTINGS,
  normalizeSettings,
  presenceDetailsForTrack,
} from './core/settings.js';
import { presencePublisher } from './platform/presence-publisher.js';
import { EXTENSION_NAME } from './core/branding.js';
import { downloadActivity, fetchCatalog, readCatalogCache } from './core/activity-repository.js';
import {
  createSiteSuggestions, SITE_SUGGESTION_ACTION, SITE_SUGGESTION_CATALOG_ALARM, SITE_SUGGESTION_MESSAGES,
} from './core/site-suggestions.js';

registerOnboarding(browserApi);

const activityRegistry = new ActivityRegistry();
const presenceSession = createPresenceSession({ storage: chrome.storage.session });
const navigationClears = new Map();
// Documents that said they are about to unload (Firefox only). Their reports
// are kept but not published until the hold ends or the document really goes.
const unloadingDocuments = new Map();
// Long enough for every tab of a closing window to be asked in turn, short
// enough that a page which stayed open after all gets its presence back soon.
const UNLOADING_HOLD_MS = 3_000;
const ACTIVITY_PRUNE_ALARM = 'activity-prune-stale';
let activeTabId = null;
let selectedSource = null;
let priorityRules = normalizeActivityPriorityRules();
let selectionDiagnostics = { reason: 'No eligible activity', source: null, ruleIndex: -1 };
// Settings must be restored before any event can publish a presence, including
// Chromium service-worker wakes that arrive before storage reads complete.
let activityStateReady = false;
let activityReady = null;
function ensureActivityReady() {
  if (activityStateReady) return Promise.resolve();
  if (!activityReady) {
    activityReady = (async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await Promise.all([loadSettings(), activityManager.load(), presenceSession.initialize()]);
          activityStateReady = true;
          return;
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    })().catch(error => { activityReady = null; throw error; });
  }
  return activityReady;
}
const activityManager = new ActivityManager({
  sessionContext: {
    registry: activityRegistry,
    getActiveTab: () => activeTabId,
    setActiveTab: (tabId) => { activeTabId = tabId; },
    getSelection: () => selectedSource,
    setSelection: (source) => { selectedSource = source; },
  },
  onAttention({ tabId, documentId, focused }) {
    foreground.setPageFocus(tabId, documentId, focused);
  },
  onReport({ tabId, documentId, frameId, track }) {
    if (!activityRegistry.update(tabId, documentId, track, frameId)) return;
    cancelNavigationClears(null, tabId, null, frameId);
    void activityManager.checkpointSession?.();
    schedulePublish();
  },
  onUnloading(activityId, tabId, documentId, frameId) {
    holdUnloadingDocument(activityId, tabId, documentId, frameId);
  },
  onClear(activityId, tabId, documentId, frameId, { closing = false, navigationGraceMs = 0 } = {}) {
    if (closing && navigationGraceMs > 0 && deferNavigationClear(activityId, tabId, documentId, frameId, navigationGraceMs)) return;
    cancelNavigationClears(activityId, tabId, documentId, frameId);
    const known = activityRegistry.clearActivity(activityId, tabId, documentId, frameId);
    if (!known) return;
    if (typeof tabId === 'number') clearActiveTab(tabId);
    void activityManager.checkpointSession?.();
    if (closing) publishCurrentActivity({ closing: true });
    else schedulePublish();
  },
});
let defaultInstallPromise = null;
function ensureDefaultYouTube() {
  if (defaultInstallPromise) return defaultInstallPromise;
  defaultInstallPromise = ensureBundledYouTubeInstalled({
    manager: activityManager,
    storage: chrome.storage.local,
    api: chrome,
  }).finally(() => { defaultInstallPromise = null; });
  return defaultInstallPromise;
}
// Opt-in Activity suggestions for the site in the selected tab (core/site-suggestions.js).
const siteSuggestions = createSiteSuggestions({
  api: chrome,
  readCatalog: readCatalogCache,
  refreshCatalog: () => fetchCatalog({ force: true }),
  async loadRecords() {
    await ensureActivityReady();
    return activityManager.load();
  },
  downloadPackage: downloadActivity,
  async installPackage(activityPackage) {
    const result = await activityManager.install(activityPackage);
    presencePublisher.inventoryChanged?.();
    schedulePublish();
    return result;
  },
  openLibrary: id => chrome.tabs.create({
    url: chrome.runtime.getURL(`activities.html?view=discover&activity=${encodeURIComponent(id)}`),
  }),
});
let settings = { ...DEFAULT_SETTINGS };
let delivery = presencePublisher.status();
let pushTimer = 0;
const transientClear = createPresenceClearDelay(() => publishCurrentActivity());
function hasForegroundReports() {
  return [...activityRegistry.entries.values()].some(frames =>
    [...frames.values()].some(entry => entry.track?.focusPolicy === 'foreground'));
}
const foreground = createForegroundTracker({
  api: chrome,
  documentForTab: tabId => activityRegistry.documentForTab(tabId),
  onChange({ initial = false } = {}) {
    // Reevaluate retained foreground reports immediately, bypassing playback's
    // debounce/clear grace. Do not discard them just because focus moved.
    if (!activityStateReady) {
      void ensureActivityReady().then(() => {
        if (initial ? hasForegroundReports() : activityRegistry.entries.size) void publishCurrentActivity();
      }).catch(() => {});
    } else if (initial ? hasForegroundReports() : activityRegistry.entries.size) void publishCurrentActivity();
  },
});

registerActivityRestoreHandlers({
  runtime: chrome.runtime,
  manager: activityManager,
  afterInstallRestore: ensureDefaultYouTube,
  beforeInstallRestore: async () => {
    await migratePlatformSettings(chrome);
    const stored = await chrome.storage.local.get(null);
    await chrome.storage.local.set(normalizeSettings(stored));
    await chrome.storage.local.remove([
      'bridgeUrl',
      'discordClientId',
      ...LEGACY_APPLICATION_ID_SETTINGS,
      ...LEGACY_DETAIL_SETTINGS,
      ...RETIRED_PROVIDER_SETTINGS,
    ]);
    // Chrome clears registered user scripts on an extension update.
  },
});

async function loadSettings() {
  await migratePlatformSettings(chrome);
  const stored = await chrome.storage.local.get(null);
  settings = normalizeSettings(stored);
  priorityRules = normalizeActivityPriorityRules(stored[ACTIVITY_PRIORITY_STORAGE_KEY]);
  if (!settings.enabled) discardNavigationClears();
  void Promise.resolve(presencePublisher.setPublishToAllAccounts?.(settings.publishToAllAccounts)).catch(() => {});
}

function cancelNavigationClears(activityId = null, tabId = null, documentId = null, frameId = null) {
  for (const [key, pending] of navigationClears) {
    if (activityId !== null && pending.activityId !== activityId ||
        typeof tabId === 'number' && pending.tabId !== tabId ||
        documentId !== null && documentId !== undefined && pending.documentId !== documentId ||
        Number.isInteger(frameId) && pending.frameId !== frameId) continue;
    clearTimeout(pending.timer);
    navigationClears.delete(key);
  }
}

function discardNavigationClears() {
  for (const pending of navigationClears.values()) {
    activityRegistry.clearActivity(pending.activityId, pending.tabId, pending.documentId, pending.frameId);
  }
  cancelNavigationClears();
}

function deferNavigationClear(activityId, tabId, documentId, frameId, graceMs) {
  if (!activityRegistry.hasActivity(activityId, tabId, documentId, frameId)) return false;
  const key = JSON.stringify([activityId, tabId, documentId, frameId]);
  if (navigationClears.has(key)) return true; // Repeated signals cannot extend the deadline.
  const pending = { activityId, tabId, documentId, frameId };
  pending.timer = setTimeout(() => {
    navigationClears.delete(key);
    // clearDocument checks ownership, so an expired old document cannot erase
    // a newer report. The grace has already elapsed; do not add another delay.
    onDocumentGone(tabId, documentId, { closing: true, frameId });
  }, Math.min(5000, graceMs));
  navigationClears.set(key, pending);
  return true;
}

function unloadingKey(activityId, tabId, documentId, frameId) {
  return JSON.stringify([activityId, tabId, documentId, frameId]);
}

function isPublishable(track, tabId, entry) {
  return !unloadingDocuments.has(unloadingKey(track?.activityId, tabId, entry?.documentId, entry?.frameId)) &&
    foreground.allows(tabId, track) && isTrackAllowed(
    track,
    settings,
    track?.activityId ? activityManager.preferencesFor(track.activityId) : null,
  );
}

// Firefox drops this extension's requests once the browser starts to quit, so
// the Discord session has to be deleted while a closing page still holds its
// beforeunload open. The page may also stay: its report is only withheld, and
// published again when the hold ends with the document still there.
function holdUnloadingDocument(activityId, tabId, documentId, frameId) {
  if (!activityRegistry.hasActivity(activityId, tabId, documentId, frameId)) return;
  const key = unloadingKey(activityId, tabId, documentId, frameId);
  if (unloadingDocuments.has(key)) return; // Repeated signals cannot extend the hold.
  unloadingDocuments.set(key, setTimeout(() => {
    unloadingDocuments.delete(key);
    if (activityRegistry.hasActivity(activityId, tabId, documentId, frameId)) void publishCurrentActivity().catch(() => {});
  }, UNLOADING_HOLD_MS));
  // While another tab can still share, wait for this document to really close:
  // an update sent now could hold up the deletion the last closing tab asks for.
  if (activityRegistry.candidates(isPublishable).length) return;
  void publishCurrentActivity({ closing: true, keepAppSession: true }).catch(() => {});
}

function currentTrack() {
  const eligible = activityRegistry.candidates(isPublishable);
  const selected = selectPriorityActivity(eligible, { rules: priorityRules, viewedTabId: foreground.selectedTabId(),
    previous: selectedSource || activeTabId });
  activeTabId = selected.tabId;
  selectedSource = selected.source;
  selectionDiagnostics = { source: selected.source, ruleIndex: selected.ruleIndex, reason: selected.reason,
    activityName: selected.track?.activityName || selected.track?.activityId || '', viewedTabId: foreground.selectedTabId() };
  return selected.track;
}

function localPresenceIntent(track) {
  const details = presenceDetailsForTrack(
    track,
    settings,
    track?.activityId ? activityManager.preferencesFor(track.activityId) : null,
  );
  const logo = track?.activityId ? activityManager.presenceLogoFor(track.activityId) : '';
  return presenceSession.createIntent(track, Date.now(), logo ? { ...details, logo } : details);
}

function diagnosticForState(installed, track) {
  const activity = track
    ? installed.find((record) => record.id === track.activityId)
    : [...installed].sort((left, right) =>
      Date.parse(right.lastReport?.timestamp || right.lastClear?.timestamp || 0) -
      Date.parse(left.lastReport?.timestamp || left.lastClear?.timestamp || 0))[0];
  const latestReport = activity?.normalizedReport;
  return {
    activityId: track?.activityId || activity?.id || null,
    visibility: (track ? track.visibility : latestReport?.visibility) || null,
    playbackState: track
      ? track.playback?.state || (track.playing ? 'playing' : 'paused')
      : latestReport?.playback?.state || null,
    lastReport: activity?.lastReport || null,
    lastClear: activity?.lastClear || null,
  };
}

function setAction(track) {
  const title = track?.media?.title || track?.title || '';
  const creator = track?.media?.artist || track?.media?.creator || track?.artist || '';
  const suffix = creator ? ` — ${creator}` : '';
  chrome.action.setTitle({ title: title ? `${title}${suffix}` : EXTENSION_NAME });
}

async function publishCurrentActivity({ closing = false, delayClear = false, keepAppSession = false } = {}) {
  if (!activityStateReady) await ensureActivityReady();
  const track = currentTrack();
  void activityManager.checkpointSession?.();
  setAction(track);
  const intent = localPresenceIntent(track);
  if (!intent && delayClear && !closing) {
    transientClear.defer();
    return;
  }
  transientClear.cancel();
  // A withheld report may be published again: it keeps its elapsed time.
  if (!intent && !keepAppSession) presenceSession.clear();
  const applicationId = applicationIdForPresence();
  delivery = await presencePublisher.publish(intent, applicationId, { closing });
}

async function connectDiscord() {
  delivery = await presencePublisher.connect();
  await publishCurrentActivity();
  return delivery;
}

async function disconnectDiscord() {
  delivery = await presencePublisher.disconnect();
  return delivery;
}

async function switchDiscordAccount(accountId) {
  delivery = await presencePublisher.switchAccount(accountId);
  await publishCurrentActivity();
  return delivery;
}

async function removeDiscordAccount(accountId) {
  delivery = await presencePublisher.removeAccount(accountId);
  return delivery;
}

function schedulePublish() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = 0;
    publishCurrentActivity({ delayClear: true }).catch(() => {});
  }, 250);
}

function clearActiveTab(tabId) {
  if (activeTabId === tabId && (!selectedSource || !activityRegistry.hasActivity(
    selectedSource.activityId, tabId, selectedSource.documentId, selectedSource.frameId,
  ))) { activeTabId = null; selectedSource = null; }
}

function pingRemaining() {
  for (const [tabId, track] of activityRegistry.tracks()) {
    // Activity user scripts receive messages through their own runtime channel.
    // A failed content-script ping is not evidence that an Activity tab closed.
    if (track?.activityId) continue;
    chrome.tabs.sendMessage(tabId, { type: 'FORCE_TICK' }).catch(() => {
      activityRegistry.clearTab(tabId);
      clearActiveTab(tabId);
      schedulePublish();
    });
  }
}

function onTabGone(tabId, { closing = false, retireDocuments = true, removed = false } = {}) {
  if (!activityStateReady) {
    void ensureActivityReady().then(() => onTabGone(tabId, { closing, retireDocuments, removed })).catch(() => {});
    return;
  }
  if (typeof tabId !== 'number') return;
  cancelNavigationClears(null, tabId);
  // Capture ownership before invalidateTab synchronously invokes onClear.
  // Otherwise that callback can consume the report and bypass immediate close.
  const known = activityRegistry.clearTab(tabId);
  clearActiveTab(tabId);
  activityManager.invalidateTab(tabId, { retireDocuments, removed }).catch(() => {});
  void activityManager.checkpointSession?.();
  if (!known) return;
  pingRemaining();
  publishCurrentActivity({ closing, delayClear: !closing });
}

function onDocumentGone(tabId, documentId, { closing = false, frameId = null } = {}) {
  if (!activityStateReady) {
    void ensureActivityReady().then(() => onDocumentGone(tabId, documentId, { closing, frameId })).catch(() => {});
    return;
  }
  if (typeof tabId !== 'number') return;
  const known = activityRegistry.clearDocument(tabId, documentId, frameId);
  if (!known) return;
  clearActiveTab(tabId);
  void activityManager.checkpointSession?.();
  pingRemaining();
  publishCurrentActivity({ closing, delayClear: !closing });
}

async function handleActivityLibraryMessage(message) {
  if (message.type === 'ACTIVITY_LIBRARY_STATE') {
    await ensureDefaultYouTube().catch(() => {});
    const state = await activityManager.status();
    const track = currentTrack();
    return {
      ...state,
      activityDiagnostics: diagnosticForState(state.installed, track),
      finalPresenceIntent: sanitizeDiagnosticValue(localPresenceIntent(track)),
      priorityRules,
      selectionDiagnostics,
    };
  }
  if (message.type === 'ACTIVITY_SET_PRIORITY') {
    const rules = validateActivityPriorityRules(message.rules);
    await chrome.storage.local.set({ [ACTIVITY_PRIORITY_STORAGE_KEY]: rules });
    priorityRules = rules;
    await publishCurrentActivity();
    return { priorityRules, selectionDiagnostics };
  }
  if (message.type === 'ACTIVITY_BANNER') {
    return { banner: await activityManager.banner(message.id) };
  }
  if (message.type === 'ACTIVITY_INSTALL') {
    const result = await activityManager.install(message.activityPackage);
    presencePublisher.inventoryChanged?.();
    schedulePublish();
    return result;
  }
  if (message.type === 'ACTIVITY_UPDATE_ALL') {
    const result = await applyActivityUpdates(message.updates, {
      manager: activityManager, extensionVersion: chrome.runtime.getManifest().version,
    });
    if (result.updated.length) {
      presencePublisher.inventoryChanged?.();
      schedulePublish();
    }
    return result;
  }
  if (message.type === 'ACTIVITY_REMOVE') {
    await defaultInstallPromise?.catch(() => {});
    const removed = await activityManager.remove(message.id);
    if (removed && message.id === 'youtube') {
      await rememberBundledYouTubeRemoval(chrome.storage.local);
    }
    presencePublisher.inventoryChanged?.();
    publishCurrentActivity();
    return { removed };
  }
  if (message.type === 'ACTIVITY_RELOAD') {
    const result = await activityManager.reload(message.id);
    schedulePublish();
    return result;
  }
  if (message.type === 'ACTIVITY_SET_ENABLED') {
    const enabled = Boolean(message.enabled);
    const apply = () => activityManager.setEnabled(message.id, enabled);
    const result = presencePublisher.editPreference
      ? await presencePublisher.editPreference(message.id, { enabled }, apply)
      : await apply();
    publishCurrentActivity();
    return result;
  }
  if (message.type === 'ACTIVITY_SET_PREFERENCES') {
    const apply = () => activityManager.setPreferences(message.id, message.preferences);
    const result = presencePublisher.editPreference
      ? await presencePublisher.editPreference(message.id, message.preferences, apply)
      : await apply();
    publishCurrentActivity();
    return result;
  }
  if (message.type === 'ACTIVITY_SET_SETTING') {
    return activityManager.setActivitySetting(message.id, message.settingId, message.value);
  }
  if (message.type === 'ACTIVITY_PENDING_SITE') {
    return activityManager.setPendingSite(message.id, message.site, message.cancel !== true);
  }
  if (message.type === 'ACTIVITY_ADD_SITE' || message.type === 'ACTIVITY_REMOVE_SITE') {
    if (message.type === 'ACTIVITY_ADD_SITE') await activityManager.setPendingSite(message.id, message.site, false).catch(() => {});
    const result = message.type === 'ACTIVITY_ADD_SITE'
      ? await activityManager.addSite(message.id, message.site)
      : await activityManager.removeSite(message.id, message.site);
    publishCurrentActivity();
    return result;
  }
  if (message.type === 'ACTIVITY_CLEAR_DIAGNOSTICS') {
    if (Object.hasOwn(message, 'id') && message.id !== null && typeof message.id !== 'string') {
      throw new TypeError('A valid Activity ID is required to clear its diagnostics.');
    }
    return activityManager.clearDiagnostics(message.id ?? null);
  }
  if (message.type === 'ACTIVITY_RESTORE') return activityManager.restoreAll();
  return null;
}

function handleUserScriptMessage(message, sender, sendResponse) {
  if (!activityStateReady) {
    ensureActivityReady().then(() => handleUserScriptMessage(message, sender, sendResponse))
      .catch(() => sendResponse({ ok: false, error: { code: 'runtime_error', message: 'Activity session restoration failed.' } }));
    return true;
  }
  activityManager.handleUserScriptMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({
      ok: false,
      error: { code: 'runtime_error', message: String(error?.message || 'Activity request failed.') },
    }));
  // Chrome requires the channel to stay open for an asynchronous response.
  return true;
}

function handleUserScriptConnect(port) {
  if (!activityStateReady) {
    void ensureActivityReady().then(() => handleUserScriptConnect(port)).catch(() => {});
    return;
  }
  void activityManager.handleUserScriptConnect(port);
}

function registerUserScriptMessageListener() {
  try {
    const event = chrome.runtime.onUserScriptMessage;
    if (event?.addListener && !event.hasListener?.(handleUserScriptMessage)) {
      event.addListener(handleUserScriptMessage);
    }
  } catch {
    // Chrome may hide this event while Allow User Scripts is off.
  }
}

function registerUserScriptConnectListener() {
  try {
    const event = chrome.runtime.onUserScriptConnect;
    if (event?.addListener && !event.hasListener?.(handleUserScriptConnect)) {
      event.addListener(handleUserScriptConnect);
    }
  } catch {
    // Chrome may hide this event while Allow User Scripts is off.
  }
}

registerUserScriptMessageListener();
registerUserScriptConnectListener();

function handleRuntimeMessage(message, sender, sendResponse) {
  if (!activityStateReady) {
    ensureActivityReady().then(() => handleRuntimeMessage(message, sender, sendResponse))
      .catch(() => sendResponse({ ok: false, error: 'Activity session restoration failed. Reload the extension to retry.' }));
    return true;
  }
  const privilegedDiscordMessage = [
    'GET_DISCORD_SETUP',
    'CONNECT_DISCORD',
    'DISCONNECT_DISCORD',
    'SWITCH_DISCORD_ACCOUNT',
    'REMOVE_DISCORD_ACCOUNT',
  ].includes(message?.type);
  const sentByExtensionPage = String(sender.url || '').startsWith(chrome.runtime.getURL(''));
  if (privilegedDiscordMessage && !sentByExtensionPage) {
    sendResponse({ ok: false, error: 'Discord account controls are only available on extension pages.' });
    return false;
  }

  if (['LINK_REFRESH', 'LINK_PAIR', 'LINK_UNPAIR', 'LINK_SET_SYNC'].includes(message?.type)) {
    if (!sentByExtensionPage) {
      sendResponse({ ok: false, error: 'Device linking is only available on extension pages.' });
      return false;
    }
    const operation = message.type === 'LINK_PAIR' ? () => presencePublisher.pair(message.pairing || {})
      : message.type === 'LINK_UNPAIR' ? () => presencePublisher.unpair()
        : message.type === 'LINK_SET_SYNC' ? () => presencePublisher.setSync(message.selection || {})
          : () => presencePublisher.refresh();
    operation().then(result => sendResponse({ ok: true, result: result.link }))
      .catch(error => sendResponse({ ok: false, error: error.message || 'Could not update ChudPresence Link.' }));
    return true;
  }

  // A button on a suggestion prompt, from the content script that drew it on a page.
  if (message?.type === SITE_SUGGESTION_ACTION) {
    if (sentByExtensionPage || typeof sender.tab?.id !== 'number') {
      sendResponse({ ok: false, error: 'Only a suggestion prompt on a page can send this.' });
      return false;
    }
    siteSuggestions.handleAction(message, sender)
      .then(result => sendResponse({ ok: true, result }))
      .catch(error => sendResponse({ ok: false, error: error.message || 'ChudPresence could not add this Activity.' }));
    return true;
  }

  if (SITE_SUGGESTION_MESSAGES.includes(message?.type)) {
    if (!sentByExtensionPage) {
      sendResponse({ ok: false, error: 'Activity suggestion settings are only available on extension pages.' });
      return false;
    }
    siteSuggestions.handlePageMessage(message)
      .then(result => sendResponse({ ok: true, result }))
      .catch(error => sendResponse({ ok: false, error: error.message || 'Could not update Activity suggestions.' }));
    return true;
  }

  const libraryMessage = [
    'ACTIVITY_LIBRARY_STATE',
    'ACTIVITY_SET_PRIORITY',
    'ACTIVITY_BANNER',
    'ACTIVITY_INSTALL',
    'ACTIVITY_UPDATE_ALL',
    'ACTIVITY_REMOVE',
    'ACTIVITY_RELOAD',
    'ACTIVITY_SET_ENABLED',
    'ACTIVITY_SET_PREFERENCES',
    'ACTIVITY_SET_SETTING',
    'ACTIVITY_PENDING_SITE',
    'ACTIVITY_ADD_SITE',
    'ACTIVITY_REMOVE_SITE',
    'ACTIVITY_CLEAR_DIAGNOSTICS',
    'ACTIVITY_RESTORE',
  ].includes(message?.type);
  if (libraryMessage) {
    if (!sentByExtensionPage) {
      sendResponse({ ok: false, error: 'Activity controls are only available on extension pages.' });
      return false;
    }
    handleActivityLibraryMessage(message)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || 'Could not update the Activity Library.' }));
    return true;
  }

  if (message?.type === 'TRACK_UPDATE') {
    const tabId = sender.tab?.id;
    activityRegistry.update(tabId, sender.documentId, message.track, sender.frameId);
    schedulePublish();
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'TAB_CLOSING') {
    onDocumentGone(sender.tab?.id, sender.documentId, { closing: true, frameId: sender.frameId });
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'HEARTBEAT') {
    const tabId = sender.tab?.id;
    activityRegistry.heartbeat(tabId, sender.documentId, message.track, sender.frameId);
    schedulePublish();
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'GET_STATE') {
    if (!sentByExtensionPage) {
      sendResponse({ ok: false, error: 'State diagnostics are only available on extension pages.' });
      return false;
    }
    // The popup polls this while open: a good time to pick up a changed avatar.
    presencePublisher.refreshProfile?.();
    activityManager.status().then((state) => {
      delivery = presencePublisher.status();
      const track = currentTrack();
      sendResponse({
        settings,
        delivery,
        track,
        activityDiagnostics: diagnosticForState(state.installed, track),
        finalPresenceIntent: sanitizeDiagnosticValue(localPresenceIntent(track)),
        priorityRules,
      });
    }).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === 'GET_DISCORD_SETUP') {
    presencePublisher.initialize()
      .then(async () => sendResponse({ ok: true, setup: await presencePublisher.setup(), delivery: presencePublisher.status() }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === 'CONNECT_DISCORD') {
    connectDiscord()
      .then(async () => sendResponse({ ok: true, delivery, setup: await presencePublisher.setup() }))
      .catch((error) => sendResponse({ ok: false, error: error.message, delivery: presencePublisher.status() }));
    return true;
  }

  if (message?.type === 'DISCONNECT_DISCORD') {
    disconnectDiscord()
      .then(async () => sendResponse({ ok: true, delivery, setup: await presencePublisher.setup() }))
      .catch((error) => sendResponse({ ok: false, error: error.message, delivery: presencePublisher.status() }));
    return true;
  }

  if (message?.type === 'SWITCH_DISCORD_ACCOUNT' || message?.type === 'REMOVE_DISCORD_ACCOUNT') {
    const accountId = typeof message.accountId === 'string' && message.accountId.length <= 128 ? message.accountId : '';
    if (!accountId) {
      sendResponse({ ok: false, error: 'Choose a saved Discord account.' });
      return false;
    }
    const operation = message.type === 'SWITCH_DISCORD_ACCOUNT' ? switchDiscordAccount : removeDiscordAccount;
    operation(accountId)
      .then(async () => sendResponse({ ok: true, delivery, setup: await presencePublisher.setup() }))
      .catch((error) => sendResponse({ ok: false, error: error.message, delivery: presencePublisher.status() }));
    return true;
  }

  if (message?.type === 'SET_ENABLED') {
    settings.enabled = Boolean(message.enabled);
    if (!settings.enabled) discardNavigationClears();
    chrome.storage.local.set({ enabled: settings.enabled });
    publishCurrentActivity()
      .then(() => sendResponse({ ok: true, settings }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
}
chrome.runtime.onMessage.addListener(handleRuntimeMessage);

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'foreground-popup') {
    if (port.sender?.url !== chrome.runtime.getURL('popup.html') || port.sender?.tab) return;
    port.onMessage.addListener(message => {
      if (Number.isInteger(message?.windowId) && message.windowId >= 0 && typeof message.focused === 'boolean') {
        foreground.setPopupFocus(port, message.windowId, message.focused);
      }
    });
    port.onDisconnect.addListener(() => foreground.setPopupFocus(port, null, null));
    return;
  }
  if (port.name !== 'presence') return;
  const tabId = port.sender?.tab?.id;
  const documentId = port.sender?.documentId;
  const frameId = port.sender?.frameId;
  if (typeof tabId === 'number' && !activityRegistry.has(tabId)) {
    chrome.tabs.sendMessage(tabId, { type: 'FORCE_TICK' }).catch(() => {});
  }
  port.onDisconnect.addListener(() => {
    if (typeof tabId !== 'number') return;
    chrome.tabs.get(tabId)
      .then((tab) => {
        if (!tab || tab.discarded) onTabGone(tabId, { closing: true });
        else onDocumentGone(tabId, documentId, { frameId });
      })
      .catch(() => onTabGone(tabId, { closing: true, removed: true }));
  });
});

chrome.tabs.onRemoved.addListener((tabId) => onTabGone(tabId, { closing: true, removed: true }));

function handleTabUpdated(tabId, changeInfo) {
  if (!activityStateReady) {
    void ensureActivityReady().then(() => handleTabUpdated(tabId, changeInfo)).catch(() => {});
    return;
  }
  // A loading update can accompany a player or route change in the same
  // document. Its report remains valid until that document ends or is replaced.
  if (shouldInvalidateActivityTab(changeInfo)) {
    onTabGone(tabId, { retireDocuments: shouldRetireActivityTab(changeInfo) });
  }
  if (changeInfo?.url) {
    // A same-document SPA route can enter an Activity's match pattern without
    // giving Chrome a new document in which to run the registered user script.
    // Run this even alongside a loading update: Hulu can report its route
    // transition that way while retaining the document that needs injection.
    activityManager.injectMatchingTab(tabId, changeInfo.url).catch(() => {});
  }
}
chrome.tabs.onUpdated.addListener(handleTabUpdated);
// Suggestions read only the selected tab's address, and only while the mode is on.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => { void siteSuggestions.handleTabUpdated(tabId, changeInfo, tab); });
chrome.tabs.onActivated.addListener(info => { void siteSuggestions.handleTabActivated(info); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const relevant = Object.keys(changes).some((key) => key in DEFAULT_SETTINGS || key === ACTIVITY_PRIORITY_STORAGE_KEY);
  if (!relevant) return;
  loadSettings().then(publishCurrentActivity);
});

function handleAlarm(alarm) {
  if (!activityStateReady) {
    void ensureActivityReady().then(() => handleAlarm(alarm)).catch(() => {});
    return;
  }
  if (alarm.name === ACTIVITY_PRUNE_ALARM) {
    activityManager.pruneStale().catch(() => {});
    return;
  }
  if (alarm.name === SITE_SUGGESTION_CATALOG_ALARM) {
    void siteSuggestions.handleAlarm(alarm).catch(() => {});
    return;
  }
  if (alarm.name !== 'discord-presence-renew') return;
  if (!settings.enabled) {
    void publishCurrentActivity();
    return;
  }
  if (isFirefox) {
    // A renewal can be the first event after a long idle period. Apply the
    // restored report timestamps before renewing a saved Discord intent.
    activityManager.pruneStale().then(async (cleared) => {
      if (cleared || hasForegroundReports()) await publishCurrentActivity();
      else delivery = await presencePublisher.renew();
    }).catch(() => {});
    return;
  }
  if (hasForegroundReports()) {
    void publishCurrentActivity();
    return;
  }
  presencePublisher.renew().then((result) => {
    delivery = result;
  });
}
chrome.alarms.onAlarm.addListener(handleAlarm);

chrome.permissions?.onRemoved?.addListener(() => {
  activityManager.restoreAll().catch(() => {});
  void siteSuggestions.handlePermissionsRemoved().catch(() => {});
});

chrome.permissions?.onAdded?.addListener(() => {
  registerUserScriptMessageListener();
  registerUserScriptConnectListener();
  activityManager.restoreAll().then(ensureDefaultYouTube).catch(() => {});
  // Finish a server the popup started enabling if the permission prompt closed it.
  ensureActivityReady().then(() => activityManager.completePendingSites())
    .then(added => { if (added.length) void publishCurrentActivity(); }).catch(() => {});
  // Finish turning on suggestions if the browser closed the popup during its request.
  void siteSuggestions.handlePermissionsAdded().catch(() => {});
});

chrome.alarms.create(ACTIVITY_PRUNE_ALARM, { delayInMinutes: 0.5, periodInMinutes: 0.5 });

presencePublisher.configureLink?.({
  async getActivities() {
    await ensureActivityReady();
    return activityManager.listInstalled();
  },
  async applySettings(id, patch) {
    const { enabled, ...preferences } = patch;
    if (Object.keys(preferences).length) await activityManager.setPreferences(id, preferences);
    if (typeof enabled === 'boolean' && (await activityManager.listInstalled()).find(item => item.id === id)?.enabled !== enabled) {
      await activityManager.setEnabled(id, enabled);
    }
    void publishCurrentActivity().catch(() => {});
  },
  async currentPresence() {
    await ensureActivityReady();
    return { intent: localPresenceIntent(currentTrack()), applicationId: applicationIdForPresence() };
  },
});

// A service worker can start for a message without an onStartup event. Restore
// independently of Discord initialization so a network/auth failure cannot
// prevent installed Activities from resuming.
ensureActivityReady().then(() => activityManager.restoreAll()).then(ensureDefaultYouTube).catch(() => {});
void siteSuggestions.startup().catch(() => {});
presencePublisher.initialize().then(() => {
  delivery = presencePublisher.status();
}).catch(() => {});

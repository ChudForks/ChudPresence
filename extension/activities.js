import { activityCatalogBannerUrl, activityCatalogIconUrl, downloadActivity, fetchCatalog, readCatalogCache } from './core/activity-repository.js';
import { requestHostPermissions } from './core/activity-permissions.js';
import {
  activityUpdateAccess,
  activityUpdateAccessGroups,
  availableActivityUpdates,
  catalogEntryCompatibility,
  hasActivityAccessChanges,
  hasNewActivityAccess,
  hasNewerCatalogVersion,
  updateReviewReasons,
} from './core/activity-updates.js';
import { activityOptionKey, activityOptionMessage, activityOptionValue, renderActivityOptions, writeActivityOption } from './activity-settings-ui.js';
import { diagnosticEntryCount, formatDeveloperDiagnostics } from './core/developer-diagnostics.js';
import { isFirefox, browserName, extensionsPageUrl, USER_SCRIPTS_REQUIRED, USER_SCRIPTS_SETTINGS_HINT, USER_SCRIPTS_UNAVAILABLE, configureUserScriptsDialog, openUserScriptsSettings } from './platform/browser-api.js';
import {
  ACTIVITY_BANNER_FILES,
  MAX_ACTIVITY_BANNER_BYTES,
  MAX_ACTIVITY_ICON_BYTES,
  activityBannerType,
  validateActivityBanner,
  validateActivityIcon,
  validateActivityMetadata,
  validateActivitySource,
  missingActivityFeatures,
  recommendedActivityExtensionVersion,
  unknownActivityMetadataFields,
} from './core/activity-validator.js';

const api = globalThis.browser || globalThis.chrome;
const catalogNotice = document.getElementById('catalog-notice');
const catalogAge = document.getElementById('catalog-age');
const discoverList = document.getElementById('discover-list');
const installedList = document.getElementById('installed-list');
const updatesList = document.getElementById('updates-list');
const searchInput = document.getElementById('search');
const categoryFilter = document.getElementById('category-filter');
const localFiles = document.getElementById('local-files');
const loadLocalButton = document.getElementById('load-local');
const developerNotice = document.getElementById('developer-notice');
const selectedFiles = document.getElementById('selected-files');
const developerEnabled = document.getElementById('developer-enabled');
const developerPanel = document.getElementById('developer-panel');
const userScriptsDialog = document.getElementById('user-scripts-dialog');
const missingFeaturesDialog = document.getElementById('missing-features-dialog');
const newAccessDialog = document.getElementById('new-access-dialog');
const logActivity = document.getElementById('developer-log-activity');
const logKind = document.getElementById('developer-log-kind');
const logLevel = document.getElementById('developer-log-level');
const logOutput = document.getElementById('developer-log-output');
const logPause = document.getElementById('developer-pause-logs');
const logStatus = document.getElementById('developer-log-status');
const clearLogsButton = document.getElementById('developer-clear-logs');
const inspector = document.getElementById('activity-inspector');
const inspectorContent = document.getElementById('inspector-content');
const libraryLayout = document.getElementById('library-layout');
const heroWall = document.getElementById('hero-wall');
const tabsNav = document.getElementById('library-tabs');
const ambientLights = [document.getElementById('ambient-a'), document.getElementById('ambient-b')];

let catalog = null;
let installed = [];
let pendingLocalPackage = null;
let localSelectionRevision = 0;
let userScriptsAvailable = false;
let nextPermissionStep = '';
let libraryDiagnostics = { grantedOrigins: [], finalPresenceIntent: null };
let developerSnapshot = null;
let developerActivityOptions = '';
let libraryRefreshRevision = 0;
let currentView = 'discover';
const selectedActivities = new Map();
const inspectorDisclosures = new Map();
const pendingQuickActions = new Set();
// What the missing features dialog's buttons run: { proceed, decline }.
let pendingMissingFeaturesAction = null;
// What the update review dialog's buttons run, and for which Activity: { id, proceed, decline }.
let pendingNewAccess = null;
// Update all while it runs: { queue, total, updated, skipped, failed }.
let updateRun = null;
let inspectorRenderKey = '';
let renderedInspectorId = '';
let discoverRenderKey = '';
let installedRenderKey = '';
let updatesRenderKey = '';
let heroWallKey = null;
let inspectorIcon = '';
let ambientIcon = '';
let ambientLight = 0;
const statValues = new Map();

function prefersReducedMotion() {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

// The room takes on the colour of the Activity in focus: two blurred copies of
// its icon cross-fade behind the page.
function setAmbient(icon = '') {
  if (icon === ambientIcon) return;
  ambientIcon = icon;
  if (icon) {
    ambientLight = 1 - ambientLight;
    ambientLights[ambientLight].src = icon;
  }
  ambientLights.forEach((light, index) => light.classList.toggle('is-lit', Boolean(icon) && index === ambientLight));
}

// Without a card under the cursor, the light belongs to the open Activity page.
function restAmbient() {
  setAmbient(inspector.classList.contains('is-open') ? inspectorIcon : '');
}

// Cards light up under the cursor and lean toward it.
function lightRow(row, event) {
  if (!row.style || !row.getBoundingClientRect) return;
  const box = row.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const x = (event.clientX - box.left) / box.width;
  const y = (event.clientY - box.top) / box.height;
  row.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
  row.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
  if (event.pointerType !== 'mouse' || prefersReducedMotion()) return;
  row.style.setProperty('--rx', `${((.5 - y) * 6).toFixed(2)}deg`);
  row.style.setProperty('--ry', `${((x - .5) * 7).toFixed(2)}deg`);
}

function releaseRow(row) {
  row.style?.removeProperty('--rx');
  row.style?.removeProperty('--ry');
  restAmbient();
}

// The section marker glides to the active tab.
function moveTabIndicator() {
  const active = [...document.querySelectorAll('.tab')].find((button) => button.classList.contains('is-active'));
  if (!tabsNav?.style || typeof active?.offsetLeft !== 'number') return;
  tabsNav.style.setProperty('--tab-x', `${active.offsetLeft}px`);
  tabsNav.style.setProperty('--tab-w', `${active.offsetWidth}px`);
  tabsNav.classList.add('has-indicator');
}

// Heading figures count up to their new value.
function setStat(id, value) {
  const node = document.getElementById(id);
  if (!node) return;
  const from = statValues.get(id) ?? 0;
  statValues.set(id, value);
  if (from === value || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
    node.textContent = String(value);
    return;
  }
  const started = performance.now();
  const step = (now) => {
    if (statValues.get(id) !== value) return;
    const progress = Math.min(1, (now - started) / 800);
    node.textContent = String(Math.round(from + (value - from) * (1 - (1 - progress) ** 3)));
    if (progress < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Opening an Activity carries its icon from the card to the page heading.
function flyLogo(origin) {
  const logo = inspectorContent.querySelector('.inspector-identity')?.querySelector('.activity-logo');
  if (!origin?.width || !logo?.animate || prefersReducedMotion()) return;
  const target = logo.getBoundingClientRect();
  if (!target.width) return;
  logo.animate([
    { transformOrigin: '0 0', transform: `translate(${origin.left - target.left}px, ${origin.top - target.top}px) scale(${origin.width / target.width})` },
    { transformOrigin: '0 0', transform: 'none' },
  ], { duration: 720, easing: 'cubic-bezier(.16, 1, .3, 1)' });
}

function visibleList() {
  return { discover: discoverList, installed: installedList, updates: updatesList }[currentView];
}

function activityRows(target = visibleList()) {
  return [...(target?.children || [])].filter((row) => row.dataset.activityId);
}

function rememberInspectorDisclosure() {
  if (!renderedInspectorId) return;
  const access = inspectorContent.querySelector('.card-page-access');
  if (access) inspectorDisclosures.set(renderedInspectorId, {
    open: access.open,
    scrollTop: access.querySelector('.page-access-list')?.scrollTop || 0,
  });
}

function updateRowSelection() {
  for (const list of [discoverList, installedList, updatesList]) {
    for (const row of activityRows(list)) {
      const selected = list === visibleList() && row.dataset.activityId === selectedActivities.get(currentView);
      row.classList.toggle('is-selected', selected);
      const button = row.querySelector('.activity-select');
      button.setAttribute('aria-pressed', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
  }
}

function selectActivity(id, { open = false } = {}) {
  const origin = open ? activityRows().find((row) => row.dataset.activityId === id)
    ?.querySelector('.activity-logo')?.getBoundingClientRect?.() : null;
  rememberInspectorDisclosure();
  selectedActivities.set(currentView, id);
  updateRowSelection();
  renderInspector();
  if (open) {
    setInspectorOpen(true);
    focusInspector();
    flyLogo(origin);
  }
}

function setInspectorOpen(open) {
  inspector.classList.toggle('is-open', open);
  inspector.hidden = !open;
  document.getElementById('catalog-region').hidden = open;
  restAmbient();
}

function closeInspector() {
  setInspectorOpen(false);
  const target = activityRows().find((row) => row.dataset.activityId === selectedActivities.get(currentView))?.querySelector('.activity-select')
    || document.getElementById(`tab-${currentView}`);
  target?.focus();
}

function focusInspector() {
  inspector.scrollIntoView?.({ block: 'start', behavior: 'instant' });
  inspectorContent.querySelector('.inspector-name')?.focus({ preventScroll: true });
}

/** The settings panel control for an option key such as `setting:label`. */
function settingControl(key) {
  for (const row of inspectorContent.querySelectorAll('.activity-setting')) {
    const control = row.querySelector('input') || row.querySelector('select');
    if (control && activityOptionKey(control) === key) return control;
  }
  return null;
}

function syncSelection() {
  const rows = activityRows();
  const selected = selectedActivities.get(currentView);
  if (rows.length && !rows.some((row) => row.dataset.activityId === selected)) {
    selectedActivities.set(currentView, rows[0].dataset.activityId);
  }
  updateRowSelection();
  renderInspector();
}

function replaceActivityRows(target, rows) {
  const active = document.activeElement;
  const focusedRow = active?.closest?.('.activity-row');
  const focusedId = focusedRow?.dataset.activityId;
  const focusedQuickAction = active?.matches?.('.activity-quick-action');
  const focusedIndex = activityRows(target).indexOf(focusedRow);
  // Only cards new to the list make an entrance, one after another; redrawn cards stay put.
  const present = new Set(activityRows(target).map((row) => row.dataset.activityId));
  let arrivals = 0;
  for (const row of rows) {
    if (present.has(row.dataset.activityId)) row.classList.add('is-settled');
    else row.style?.setProperty('--i', String(Math.min(arrivals++, 14)));
  }
  target.replaceChildren(...rows);
  if (target === visibleList() && focusedId) {
    const row = rows.find((row) => row.dataset.activityId === focusedId)
      || (focusedQuickAction ? rows[Math.min(focusedIndex, rows.length - 1)] : null);
    const quickAction = focusedQuickAction && row?.querySelector('.activity-quick-action');
    if (quickAction?.disabled && quickAction.getAttribute('aria-busy') === 'true') return;
    (quickAction && !quickAction.disabled ? quickAction : row?.querySelector('.activity-select'))?.focus({ preventScroll: true });
  }
}

function renderDeveloperConsole({ force = false, capture = false } = {}) {
  if (!developerEnabled.checked) return;
  const options = installed.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  const optionsKey = JSON.stringify(options);
  if (optionsKey !== developerActivityOptions) {
    const selected = logActivity.value;
    logActivity.replaceChildren(new Option('All Activities', ''));
    for (const { id, name } of options) logActivity.add(new Option(name, id));
    logActivity.value = options.some(({ id }) => id === selected) ? selected : '';
    developerActivityOptions = optionsKey;
  }
  const selected = installed.find(({ id }) => id === logActivity.value);
  clearLogsButton.textContent = selected ? `Clear ${selected.name} history` : 'Clear all history';
  logLevel.disabled = !['all', 'logs'].includes(logKind.value);
  const held = document.activeElement === logOutput;
  document.getElementById('developer-log-update').textContent = logPause.checked
    ? 'Updates paused. New diagnostics continue to collect.'
    : held ? 'Text focused · updates held for selection.' : 'Live · updates every 3 seconds.';
  if (!force && developerSnapshot && (logPause.checked || held)) return;
  if (!developerSnapshot || capture || (!logPause.checked && !held)) {
    developerSnapshot = { records: structuredClone(installed), ...structuredClone(libraryDiagnostics) };
  }
  const filters = { activityId: logActivity.value, kind: logKind.value, level: logLevel.value };
  const text = formatDeveloperDiagnostics(developerSnapshot.records, { ...developerSnapshot, ...filters });
  if (text !== logOutput.value) {
    const scrollTop = logOutput.scrollTop;
    logOutput.value = text;
    logOutput.scrollTop = scrollTop;
  }
  const count = diagnosticEntryCount(developerSnapshot.records, filters);
  document.getElementById('developer-log-count').textContent = logKind.value === 'snapshots'
    ? `${count} ${count === 1 ? 'Activity' : 'Activities'}` : `${count} ${count === 1 ? 'entry' : 'entries'}`;
}

function logFeedback(message, error = false) {
  logStatus.textContent = message;
  logStatus.classList.toggle('error', error);
}

function selectDeveloperLogs() {
  logOutput.focus();
  logOutput.select();
  renderDeveloperConsole();
}

async function copyDeveloperLogs() {
  const visibleText = logOutput.value;
  try {
    if (!globalThis.navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(visibleText);
    logFeedback('Visible diagnostics copied.');
  } catch {
    selectDeveloperLogs();
    logFeedback('Use Ctrl+C to copy the selected diagnostics.', true);
  }
}

async function clearDeveloperLogs() {
  const id = logActivity.value;
  const name = installed.find((record) => record.id === id)?.name || 'all Activities';
  clearLogsButton.disabled = true;
  let cleared = false;
  try {
    const result = await extensionMessage({ type: 'ACTIVITY_CLEAR_DIAGNOSTICS', ...(id ? { id } : {}) });
    cleared = true;
    libraryRefreshRevision += 1;
    await refreshInstalled();
    renderDeveloperConsole({ force: true, capture: true });
    const pending = result.pendingNetworkRequests || 0;
    logFeedback(`History cleared for ${name}.${pending ? ` ${pending} network request${pending === 1 ? ' is' : 's are'} still running.` : ''}`);
  } catch (error) {
    logFeedback(cleared ? `History cleared, but the view could not refresh: ${error.message}`
      : error.message || 'Could not clear diagnostic history.', true);
  } finally {
    clearLogsButton.disabled = false;
  }
}

function showActivityLogs(id) {
  logActivity.value = id;
  showView('developer');
  renderDeveloperConsole({ force: true, capture: !logPause.checked });
}

async function requestRepositoryPermission({ automatic = false } = {}) {
  const origins = ['https://raw.githubusercontent.com/*', 'https://api.github.com/*'];
  return automatic ? api.permissions.contains({ origins }) : api.permissions.request({ origins });
}

function setLibraryStatus(message, type = '') {
  const feedback = document.getElementById('library-feedback');
  feedback.hidden = type !== 'error' && !nextPermissionStep;
  setNotice(feedback, feedback.hidden ? '' : message, type === 'error' ? 'error' : '');
}

function setNotice(element, message, type = '') {
  element.textContent = message;
  element.className = `notice${type ? ` ${type}` : ''}`;
}

function showUserScriptsDialog() {
  if (!userScriptsDialog.open) userScriptsDialog.showModal();
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function extensionMessage(message) {
  return api.runtime.sendMessage(message).then((response) => {
    if (!response?.ok) throw new Error(response?.error || 'ChudPresence could not complete that action.');
    return response.result;
  });
}

function installedById() {
  return new Map(installed.map((item) => [item.id, item]));
}

function formatVersion(version) {
  return `v${version}`;
}

function extensionVersion() {
  return api.runtime?.getManifest?.().version || '0.0.0';
}

// What an Activity that runs here goes without until ChudPresence updates, or null.
function missingFeatures(entry) {
  return entry && !compatibilityMessage(entry) && !entry.compatibilityStatus
    ? missingActivityFeatures(entry, extensionVersion()) : null;
}

// Whether installing this version would turn off a feature the installed copy has, or the
// person has not yet been told about. An update that leaves out only what was already
// missing asks nothing.
function hasNewlyMissingFeatures(entry, missing) {
  const before = installed.find(({ id }) => id === entry.id)?.missingFeatures;
  if (!before) return true;
  const known = new Set(before.features.map((feature) => feature.name.toLowerCase()));
  return missing.features.some((feature) => !known.has(feature.name.toLowerCase()));
}

function missingFeaturesSentence(missing, subject) {
  const version = `ChudPresence ${formatVersion(missing.recommendedVersion)} or newer`;
  return missing.features.length
    ? `${subject} works with this version of ChudPresence, but ${missing.features.length === 1 ? 'this feature stays' : 'these features stay'} off until you have ${version}:`
    : `${subject} works with this version of ChudPresence, but some of its features stay off until you have ${version}.`;
}

function missingFeaturesList(missing) {
  const list = element('ul', 'missing-features-list');
  // Name each feature's own version only when the features need different ones.
  const versions = new Set(missing.features.map((feature) => feature.minExtensionVersion));
  for (const feature of missing.features) {
    const item = element('li');
    item.append(element('strong', '', feature.name));
    if (feature.description) item.append(element('span', 'missing-feature-description', ` · ${feature.description}`));
    if (versions.size > 1) item.append(element('span', 'missing-feature-version', `Needs ${formatVersion(feature.minExtensionVersion)}`));
    list.append(item);
  }
  return list;
}

function missingFeaturesNotice(missing, name) {
  const notice = element('div', 'notice limited missing-features');
  const body = element('div', 'notice-body');
  body.append(element('p', '', missingFeaturesSentence(missing, name)));
  if (missing.features.length) body.append(missingFeaturesList(missing));
  body.append(element('p', 'notice-aside', 'They turn on once ChudPresence updates. You do not need to reinstall the Activity.'));
  notice.append(body);
  return notice;
}

/**
 * Before installing an Activity that runs here without some of its features, say which, and
 * install only when the person chooses to. Install anyway runs `proceed` from its own click,
 * so the browser's permission request still has a user gesture. During Update all, `decline`
 * runs when the person skips it instead, and `step` says how far through the reviews they are.
 */
function showMissingFeaturesDialog(entry, missing, proceed, { update = false, decline = null, step = '' } = {}) {
  document.getElementById('missing-features-eyebrow').textContent =
    `${step ? `${step} · ` : ''}Works with ChudPresence ${formatVersion(extensionVersion())}`;
  document.getElementById('missing-features-title').textContent =
    `Some features need ChudPresence ${formatVersion(missing.recommendedVersion)}`;
  document.getElementById('missing-features-summary').textContent = missingFeaturesSentence(missing, entry.name);
  document.getElementById('missing-features-list').replaceChildren(
    ...(missing.features.length ? [missingFeaturesList(missing)] : []));
  document.getElementById('confirm-missing-features').textContent = update ? 'Update anyway' : 'Install anyway';
  document.getElementById('cancel-missing-features').textContent = decline ? 'Skip' : 'Not now';
  pendingMissingFeaturesAction = { proceed, decline };
  if (!missingFeaturesDialog.open) missingFeaturesDialog.showModal();
}

function compatibilityMessage(entry) {
  return catalogEntryCompatibility(entry, extensionVersion());
}

/** What this catalog version can reach that the installed copy cannot, or null when it is not an update. */
function updateAccess(entry) {
  const record = installed.find(({ id }) => id === entry?.id);
  return hasNewerCatalogVersion(entry, record) ? activityUpdateAccess(record, entry) : null;
}

function accessGroupList(access) {
  const groups = element('div', 'new-access-groups');
  for (const group of activityUpdateAccessGroups(access)) {
    const section = element('div', `new-access-group is-${group.kind} is-${group.change}`);
    section.append(element('strong', '', group.title));
    if (group.detail) section.append(element('p', '', group.detail));
    if (group.items.length) {
      const list = element('ul', 'new-access-list');
      for (const item of group.items) list.append(element('li', '', item));
      section.append(list);
    }
    groups.append(section);
  }
  return groups;
}

function browserPromptSentence(access) {
  return access.sites.length || access.network.length
    ? `${browserName} may ask you to allow the new websites when you update.` : '';
}

function isLocalPackage(record) {
  return !record?.source?.type || record.source.type === 'local';
}

function accessChangeNotice(entry, access, record) {
  const added = hasNewActivityAccess(access);
  const notice = element('div', added ? 'notice limited new-access' : 'notice access-changes');
  const body = element('div', 'notice-body');
  body.append(element('p', '', added
    ? `${formatVersion(entry.version)} asks for more access than your installed ${formatVersion(record.version)}:`
    : `${formatVersion(entry.version)} needs less access than your installed ${formatVersion(record.version)}:`),
  accessGroupList(access));
  const prompt = browserPromptSentence(access);
  if (prompt) body.append(element('p', 'notice-aside', prompt));
  notice.append(body);
  return notice;
}

/**
 * The update review dialog. Update runs `proceed` from its own click, so the browser's
 * permission request still has a user gesture. During Update all, `decline` runs when the
 * person skips the update instead, and `step` says how far through the reviews they are.
 */
function showUpdateReviewDialog(entry, { title, summary, list = [], prompt = '', proceed, decline = null, step = '' }) {
  const record = installed.find(({ id }) => id === entry.id);
  document.getElementById('new-access-eyebrow').textContent =
    `${step ? `${step} · ` : ''}Update ${formatVersion(record?.version || '0.0.0')} → ${formatVersion(entry.version)}`;
  document.getElementById('new-access-title').textContent = title;
  document.getElementById('new-access-summary').textContent = summary;
  document.getElementById('new-access-list').replaceChildren(...list);
  const promptLine = document.getElementById('new-access-prompt');
  promptLine.textContent = prompt;
  promptLine.hidden = !prompt;
  // Update all moves on to the next review; a card's dialog can open the details instead.
  document.getElementById('review-new-access').hidden = Boolean(decline);
  document.getElementById('cancel-new-access').textContent = decline ? 'Skip' : 'Not now';
  pendingNewAccess = { id: entry.id, proceed, decline };
  if (!newAccessDialog.open) newAccessDialog.showModal();
}

/** Before an update changes an Activity's access, list what it adds and gives up. */
function showNewAccessDialog(entry, access, proceed, options = {}) {
  const record = installed.find(({ id }) => id === entry.id);
  const added = hasNewActivityAccess(access);
  showUpdateReviewDialog(entry, {
    ...options, proceed,
    title: added ? `${entry.name} asks for more access` : `${entry.name} changes its access`,
    summary: [
      added ? 'This version can reach more than the one you have. Review what changes before you update.'
        : 'This version needs less access than the one you have.',
      ...(isLocalPackage(record) ? ['Updating replaces your local package with the catalog version.'] : []),
    ].join(' '),
    list: [accessGroupList(access)],
    prompt: browserPromptSentence(access),
  });
}

/** Update all asks before the catalog version replaces a package loaded from the person's own files. */
function showReplaceLocalDialog(entry, proceed, options = {}) {
  showUpdateReviewDialog(entry, {
    ...options, proceed,
    title: `Replace your local ${entry.name}?`,
    summary: `Updating replaces the package you loaded from your own files with catalog ${formatVersion(entry.version)}.`,
  });
}

function nameList(names) {
  if (names.length <= 2) return names.join(' and ');
  if (names.length === 3) return `${names[0]}, ${names[1]}, and ${names[2]}`;
  return `${names[0]}, ${names[1]}, and ${names.length - 2} more`;
}

/** Why this update waits for the person's review, or null when it is no longer an update. */
function reviewReasons(entry) {
  const record = installed.find(({ id }) => id === entry.id);
  if (!hasNewerCatalogVersion(entry, record) || compatibilityMessage(entry)) return null;
  const reasons = updateReviewReasons(record, entry, extensionVersion());
  // The access dialog already says a local package is replaced.
  return reasons.includes('access') ? reasons.filter((reason) => reason !== 'local') : reasons;
}

/**
 * Update all on the Updates tab. The updates that need no review are applied by the worker
 * together. Each of the rest then opens its review dialog in turn: Update applies it from that
 * click and Skip moves on, until none are left. With `reviewOnly`, as when the popup sends the
 * person here after applying the others, only the reviews run.
 */
async function updateAllActivities({ reviewOnly = false } = {}) {
  if (updateRun) return;
  const entries = pendingUpdates();
  const review = entries.filter((entry) => reviewReasons(entry)?.length);
  const ready = reviewOnly ? [] : entries.filter((entry) => reviewReasons(entry)?.length === 0);
  if (!review.length && !ready.length) return;
  updateRun = { queue: review, total: review.length, updated: [], skipped: [], failed: [] };
  renderUpdateAll();
  if (ready.length) {
    setNotice(catalogNotice, `Updating ${nameList(ready.map(({ name }) => name))}…`);
    try {
      const result = await extensionMessage({ type: 'ACTIVITY_UPDATE_ALL',
        updates: ready.map(({ id, version }) => ({ id, version })) });
      updateRun.updated.push(...result.updated.map(({ name }) => name));
      updateRun.failed.push(...result.failed);
    } catch (error) {
      updateRun.failed.push(...ready.map(({ id, name }) => ({ id, name, error: error.message })));
    }
    await refreshInstalled().catch(() => {});
  }
  if (review.length) setNotice(catalogNotice, `${review.length} ${review.length === 1 ? 'update needs' : 'updates need'} your review. Each one opens here in turn.`);
  nextUpdateReview();
}

function nextUpdateReview() {
  const run = updateRun;
  if (!run) return;
  while (run.queue.length) {
    const entry = run.queue.shift();
    const reasons = reviewReasons(entry);
    // Updated or changed elsewhere since Update all began.
    if (!reasons?.length) continue;
    askUpdateReview(entry, reasons, `Review ${run.total - run.queue.length} of ${run.total}`);
    return;
  }
  finishUpdateAll();
}

function askUpdateReview(entry, reasons, step) {
  const [reason, ...rest] = reasons;
  const record = installed.find(({ id }) => id === entry.id);
  const proceed = () => (rest.length ? askUpdateReview(entry, rest, step) : applyReviewedUpdate(entry));
  const decline = () => {
    updateRun?.skipped.push(entry.name);
    nextUpdateReview();
  };
  if (reason === 'access') showNewAccessDialog(entry, activityUpdateAccess(record, entry), proceed, { decline, step });
  else if (reason === 'local') showReplaceLocalDialog(entry, proceed, { decline, step });
  else showMissingFeaturesDialog(entry, missingFeatures(entry), proceed, { update: true, decline, step });
}

// Runs from the dialog's Update click, so the browser's permission request keeps its user gesture.
function applyReviewedUpdate(entry) {
  pendingQuickActions.add(entry.id);
  renderAll();
  installRepositoryActivity(entry, { stayInView: true, acceptedMissingFeatures: true }).then((outcome) => {
    pendingQuickActions.delete(entry.id);
    if (outcome?.ok) updateRun?.updated.push(entry.name);
    else updateRun?.failed.push({ id: entry.id, name: entry.name, error: outcome?.error || 'Could not update this Activity.' });
    renderAll();
    nextUpdateReview();
  });
}

function finishUpdateAll() {
  const run = updateRun;
  updateRun = null;
  const failed = run.failed.length === 1 ? `Could not update ${run.failed[0].name}: ${run.failed[0].error}`
    : run.failed.length ? `Could not update ${nameList(run.failed.map(({ name }) => name))}.` : '';
  const summary = [
    run.updated.length ? `Updated ${nameList(run.updated)}.` : '',
    run.skipped.length ? `Skipped ${nameList(run.skipped)}.` : '',
    failed,
  ].filter(Boolean).join(' ');
  setNotice(catalogNotice, summary || 'No updates were applied.', run.failed.length ? 'error' : run.updated.length ? 'success' : '');
  renderAll();
}

function renderUpdateAll() {
  const button = document.getElementById('update-all');
  const count = pendingUpdates().length;
  button.hidden = !count && !updateRun;
  button.disabled = Boolean(updateRun);
  button.setAttribute('aria-busy', String(Boolean(updateRun)));
  button.textContent = updateRun ? 'Updating…' : count === 1 ? 'Update' : 'Update all';
}

function pendingUpdates() {
  return availableActivityUpdates(catalog, installed, extensionVersion()).map(({ entry }) => entry);
}

function refreshCounters() {
  const updateCount = pendingUpdates().length;
  document.getElementById('discover-count').textContent = String(catalog?.activities?.length || 0);
  document.getElementById('installed-count').textContent = String(installed.length);
  const updateBadge = document.getElementById('update-count');
  updateBadge.textContent = String(updateCount);
  updateBadge.classList.toggle('has-updates', updateCount > 0);
  const activeCount = installed.filter((record) => record.status === 'detected').length;
  setStat('stat-catalog', catalog?.activities?.length || 0);
  setStat('stat-installed', installed.length);
  setStat('stat-active', activeCount);
  document.getElementById('stat-active-card')?.classList.toggle('is-live', activeCount > 0);
  renderUpdateAll();
  moveTabIndicator();
}

function appendEmpty(target, title, detail) {
  const empty = element('div', 'empty-state');
  empty.append(element('strong', '', title), element('span', '', detail));
  target.append(empty);
}

function actionButton(text, className, action, disabled = false) {
  const button = element('button', `button ${className}`, text);
  button.type = 'button';
  button.disabled = disabled;
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    const hadFocus = document.activeElement === button;
    const quickId = button.classList.contains('activity-quick-action')
      ? button.closest('.activity-row')?.dataset.activityId : null;
    const actionView = currentView;
    const rowIndex = quickId ? activityRows().findIndex((row) => row.dataset.activityId === quickId) : -1;
    // Invoke the action before awaiting so browser permission requests retain
    // the original user gesture.
    const pending = action();
    if (!pending?.then) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = 'Working…';
    try {
      await pending;
    } finally {
      button.disabled = disabled;
      button.setAttribute('aria-busy', 'false');
      button.textContent = text;
      // Native browsers blur a disabled button. After its card is refreshed,
      // restore quick-action focus unless the user has moved elsewhere.
      if (hadFocus && quickId) restoreQuickActionFocus({ quickId, rowIndex, actionView, previous: button });
    }
  });
  return button;
}

function cardIcon(id, icon, catalogSource) {
  if (icon?.startsWith('data:image/png;base64,')) return icon;
  return activityCatalogIconUrl({ id, icon, catalogSource });
}

function activityLogo(entry) {
  const mark = element('span', 'activity-logo');
  mark.dataset.category = entry.category || 'other';
  const icon = cardIcon(entry.id, entry.icon, entry.catalogSource);
  if (icon) {
    const image = element('img', 'activity-logo-image');
    image.src = icon;
    image.alt = '';
    image.addEventListener('error', () => { image.remove(); mark.textContent = entry.name?.charAt(0) || 'A'; });
    mark.append(image);
  } else mark.textContent = entry.name?.charAt(0) || 'A';
  return mark;
}

// Decorative copies of the Activity icon: a blurred one washes its card in the
// brand's color, and an oversized one sits faintly in the corner.
function activityArt(entry, ...classNames) {
  const icon = cardIcon(entry.id, entry.icon, entry.catalogSource);
  if (!icon) return [];
  return classNames.map((className) => {
    const image = element('img', className);
    image.src = icon;
    image.alt = '';
    image.setAttribute('aria-hidden', 'true');
    image.addEventListener('error', () => image.remove());
    return image;
  });
}

// An installed Activity keeps its banner in extension storage, and each version of it is
// asked for once. A catalog Activity's banner is read from its pinned repository revision.
const storedBanners = new Map();
const shownBanners = new Set();

function bannerKey(entry) {
  if (entry.banner?.sha256) return `${entry.id}:${entry.banner.sha256}`;
  return typeof entry.banner === 'string' ? activityCatalogBannerUrl(entry) : '';
}

function bannerAddress(entry, key) {
  if (!entry.banner?.sha256) return key;
  if (!storedBanners.has(key)) {
    storedBanners.set(key, extensionMessage({ type: 'ACTIVITY_BANNER', id: entry.id }).then((result) => {
      const banner = typeof result?.banner === 'string' ? result.banner : '';
      storedBanners.set(key, banner);
      return banner;
    }).catch(() => {
      storedBanners.delete(key);
      return '';
    }));
  }
  return storedBanners.get(key);
}

// The banner takes over from the icon's glow once it has loaded. Until then, and whenever
// it cannot load, its host keeps the look of an Activity without a banner.
function activityBanner(entry, className, host) {
  const key = bannerKey(entry);
  if (!key) return [];
  const image = element('img', className);
  image.alt = '';
  image.setAttribute('aria-hidden', 'true');
  image.addEventListener('load', () => {
    shownBanners.add(key);
    host.classList.add('has-banner');
  });
  image.addEventListener('error', () => {
    shownBanners.delete(key);
    host.classList.remove('has-banner');
    image.remove();
  });
  const show = (address) => {
    if (!address) return image.remove();
    // A banner this page has already shown is back at once when its card is redrawn.
    if (shownBanners.has(key)) host.classList.add('has-banner');
    image.src = address;
  };
  const address = bannerAddress(entry, key);
  if (typeof address === 'string') show(address);
  else address.then(show);
  return [image];
}

function activityState(record) {
  if (!record) return 'Not installed';
  const status = {
    detected: 'Site detected', waiting: 'Waiting for site', disabled: 'Disabled',
    incompatible: record.compatibilityStatus || 'Requires newer ChudPresence',
    'permission-missing': 'Permission missing', error: 'Error',
  }[record.status] || (record.enabled === false ? 'Disabled' : 'Waiting for site');
  return status;
}

function stateClass(record) {
  return record?.status === 'detected' ? ' active'
    : ['incompatible', 'permission-missing', 'error'].includes(record?.status) ? ' issue'
      : record?.status === 'disabled' || record?.enabled === false ? ' disabled' : '';
}

// After a card's action, focus returns to that card's action, or to the card that took its
// place, unless the person has moved elsewhere in the meantime.
function restoreQuickActionFocus({ quickId, rowIndex, actionView, previous }) {
  const active = document.activeElement;
  if (currentView !== actionView || inspector.classList.contains('is-open')
      || (active && active !== document.body && active !== previous)) return;
  const rows = activityRows();
  const row = rows.find((row) => row.dataset.activityId === quickId) || rows[Math.min(rowIndex, rows.length - 1)];
  const quickAction = row?.querySelector('.activity-quick-action');
  const target = quickAction && !quickAction.disabled ? quickAction : row?.querySelector('.activity-select')
    || document.getElementById(`tab-${currentView}`);
  target?.focus({ preventScroll: true });
}

/** A card. On the Updates tab, `update` makes its action Update instead of Remove. */
function activityRow(entry, state, className = '', { update = false } = {}) {
  const row = element('article', 'activity-row');
  row.dataset.activityId = entry.id;
  const button = element('button', 'activity-select');
  button.type = 'button';
  button.setAttribute('aria-pressed', 'false');
  button.setAttribute('aria-controls', 'inspector-content');
  button.tabIndex = -1;
  const content = element('span', 'row-content');
  const name = element('span', 'row-title', entry.name);
  name.title = entry.name;
  const description = element('span', 'row-description', entry.description || 'No description provided.');
  // The state belongs to the card's name, so it is announced with the Activity.
  content.append(name, description, element('span', 'row-state' + className, state));
  button.append(activityLogo(entry), content);
  button.addEventListener('click', () => selectActivity(entry.id, { open: true }));
  button.addEventListener('keydown', (event) => {
    const rows = activityRows();
    const index = rows.indexOf(row);
    const next = ['ArrowDown', 'ArrowRight'].includes(event.key) ? Math.min(index + 1, rows.length - 1)
      : ['ArrowUp', 'ArrowLeft'].includes(event.key) ? Math.max(0, index - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    selectActivity(rows[next].dataset.activityId);
    rows[next].querySelector('.activity-select').focus({ preventScroll: true });
    rows[next].scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
  });
  const footer = element('div', 'card-footer');
  const actions = element('div', 'card-actions');
  const details = element('button', 'row-open', 'Details');
  details.type = 'button';
  details.tabIndex = -1; // The main card button already provides keyboard access to details.
  details.setAttribute('aria-label', `Details for ${entry.name}`);
  details.addEventListener('click', () => selectActivity(entry.id, { open: true }));
  const record = installed.find(({ id }) => id === entry.id);
  const kind = update && record ? 'update' : record ? 'remove' : 'add';
  const label = { update: 'Update', remove: 'Remove', add: 'Add' }[kind];
  const compatibility = kind === 'remove' ? '' : compatibilityMessage(entry);
  const access = kind === 'update' ? activityUpdateAccess(record, entry) : null;
  const review = hasActivityAccessChanges(access);
  const runQuickAction = async () => {
    if (pendingQuickActions.has(entry.id)) return;
    pendingQuickActions.add(entry.id);
    selectActivity(entry.id);
    try {
      if (kind === 'remove') await removeActivity(record, { stayInView: true });
      else await installRepositoryActivity(entry, { stayInView: true });
    } finally {
      pendingQuickActions.delete(entry.id);
      renderAll();
    }
  };
  const quickAction = actionButton(label, `activity-quick-action quick-${kind}`, () => {
    if (pendingQuickActions.has(entry.id)) return;
    if (!review) return runQuickAction();
    selectActivity(entry.id);
    const actionView = currentView;
    showNewAccessDialog(entry, access, () => {
      const rowIndex = activityRows().findIndex((row) => row.dataset.activityId === entry.id);
      const pending = runQuickAction();
      renderAll();
      return pending.then(() => restoreQuickActionFocus({ quickId: entry.id, rowIndex, actionView, previous: quickAction }));
    });
  }, Boolean(compatibility) || pendingQuickActions.has(entry.id));
  if (pendingQuickActions.has(entry.id)) {
    quickAction.textContent = 'Working…';
    quickAction.setAttribute('aria-busy', 'true');
  }
  const actionName = kind === 'update' ? `Update ${entry.name} to ${formatVersion(entry.version)}` : `${label} ${entry.name}`;
  quickAction.setAttribute('aria-label', actionName);
  quickAction.title = compatibility
    || (review ? `Review how ${entry.name} ${formatVersion(entry.version)} changes its access, then update` : actionName);
  actions.append(details, quickAction);
  const meta = element('span', 'row-meta');
  const apiVersion = element('span', 'row-api', `API v${entry.apiVersion || 1}`);
  apiVersion.dataset.api = String(entry.apiVersion || 1);
  meta.append(element('span', 'card-category', (entry.category || 'other').replaceAll('-', ' ')),
    element('span', 'row-version', formatVersion(entry.version || '0.0.0')), apiVersion);
  footer.append(meta, actions);
  row.append(...activityArt(entry, 'activity-glow', 'activity-ghost'), ...activityBanner(entry, 'activity-banner', row), button, footer);
  const icon = cardIcon(entry.id, entry.icon, entry.catalogSource) || '';
  row.addEventListener('pointerenter', () => setAmbient(icon));
  row.addEventListener('pointermove', (event) => lightRow(row, event));
  row.addEventListener('pointerleave', () => releaseRow(row));
  row.addEventListener('animationend', (event) => { if (event.target === row) row.classList.add('is-settled'); });
  return row;
}

function appendPageAccess(content, pageAccess, settings) {
  const access = element('details', 'card-page-access');
  access.append(element('summary', '', 'Declared page access'));
  const descriptions = [];
  if (pageAccess?.url) descriptions.push('Page origin and path');
  if (pageAccess?.title === true) descriptions.push('Page title (the text on the browser tab)');
  else if (pageAccess?.title?.setting) {
    const gate = Array.isArray(settings) ? settings.find((setting) => setting?.id === pageAccess.title.setting) : null;
    descriptions.push(`Page title (the text on the browser tab), only while its “${gate?.label || pageAccess.title.setting}” setting is on`);
  }
  if (pageAccess?.media) descriptions.push('Media playback and visibility');
  if (pageAccess?.queryParameters?.length) descriptions.push(`Query parameters: ${pageAccess.queryParameters.join(', ')}`);
  for (const [name, capture] of Object.entries(pageAccess?.selectors || {})) {
    descriptions.push(`${name}: ${capture.read}${capture.attribute ? ' ' + capture.attribute : ''}${capture.path ? ' at ' + capture.path.join('.') : ''} from ${capture.selector}${capture.all ? ' (all matches)' : ''}`);
  }
  for (const [name, scope] of Object.entries(pageAccess?.mediaScopes || {})) {
    descriptions.push(`${name}: single-player container ${scope.container}, up to ${scope.ancestors} ancestors${scope.exclude ? ', stop at ' + scope.exclude : ''}`);
    for (const [field, capture] of Object.entries(scope.selectors || {})) {
      descriptions.push(`${name}.${field}: ${capture.read}${capture.attribute ? ' ' + capture.attribute : ''} from ${capture.selector}`);
    }
  }
  if (descriptions.length) {
    const list = element('ul', 'page-access-list');
    for (const description of descriptions) list.append(element('li', '', description));
    access.append(list);
  } else access.append(element('p', '', 'No page reads'));
  content.append(access);
}

function inspectorSection(title, kind) {
  const section = element('section', `inspector-section section-${kind}`);
  section.append(element('h3', '', title));
  return section;
}

function renderInspector() {
  const id = selectedActivities.get(currentView);
  const record = installed.find((entry) => entry.id === id);
  const catalogEntry = catalog?.activities?.find((entry) => entry.id === id);
  const entry = currentView === 'installed' ? record : catalogEntry;
  const hasRow = activityRows().some((row) => row.dataset.activityId === id);
  const data = entry && hasRow ? {
    ...entry, icon: entry.icon || catalogEntry?.icon || '', banner: entry.banner || catalogEntry?.banner || '',
    catalogSource: catalogEntry?.catalogSource,
  } : null;
  // Diagnostics change every few seconds. Keep settings, disclosures and focused
  // actions intact unless the selected Activity's visible information changes.
  const metadataKey = JSON.stringify([currentView, data && [
    data.id, data.name, data.description, data.category, data.version, data.apiVersion,
    data.matches, data.network, data.pageAccess, data.unsupportedBy, data.minExtensionVersion, data.icon, data.banner, data.catalogSource, data.siteAccess, data.sites,
    data.recommendedExtensionVersion, data.optionalFeatures, data.ignoredFields,
  ], record && [record.version, record.apiVersion, record.matches, record.network, record.enabled, record.status, record.source, record.error,
    record.compatibilityStatus, record.settings, record.settingValues, record.preferences, record.settingsUi], developerEnabled.checked]);
  if (metadataKey === inspectorRenderKey) return;
  rememberInspectorDisclosure();
  inspectorRenderKey = metadataKey;
  const active = document.activeElement;
  const sameActivity = renderedInspectorId === currentView + ':' + id;
  const focusClass = sameActivity && ['activity-logs-action', 'activity-reload-action', 'activity-toggle-action',
    'activity-remove-action', 'activity-install-action'].find((name) => active?.matches?.('.' + name));
  const focusSummary = sameActivity && active?.matches?.('summary') && active.closest('.activity-detail');
  const focusName = sameActivity && active?.matches?.('.inspector-name');
  const focusedSetting = sameActivity && active?.closest?.('.activity-settings') ? activityOptionKey(active) : null;
  const selection = focusedSetting && typeof active.selectionStart === 'number'
    ? [active.selectionStart, active.selectionEnd] : null;
  const scrollTop = inspector.scrollTop;
  inspectorIcon = data ? cardIcon(data.id, data.icon, data.catalogSource) || '' : '';
  if (!data) {
    renderedInspectorId = '';
    const empty = element('div', 'inspector-empty');
    empty.append(element('h2', '', 'Select an Activity'),
      element('p', '', 'Its details, access requirements, and controls appear here.'));
    inspectorContent.replaceChildren(empty);
    restAmbient();
    return;
  }
  renderedInspectorId = currentView + ':' + id;
  // A page redrawn in place keeps still; only a newly opened Activity makes an entrance.
  const detail = element('article', sameActivity ? 'activity-detail is-settled' : 'activity-detail');
  detail.dataset.activityId = id;
  const overview = element('div', 'detail-overview');
  const introduction = element('div', 'detail-introduction');
  const columns = element('div', 'detail-columns');
  const configuration = element('div', 'detail-configuration');
  const identity = element('div', 'inspector-identity');
  const name = element('h2', 'inspector-name', data.name);
  name.tabIndex = -1;
  const title = element('div', 'inspector-title-block');
  const tags = element('div', 'inspector-tags');
  tags.append(element('span', 'inspector-state' + stateClass(record), record ? 'Installed · ' + activityState(record) : 'Available to install'),
    element('span', 'inspector-category', (data.category || 'other').replaceAll('-', ' ')),
    element('span', 'inspector-version', formatVersion(record?.version || data.version || '0.0.0')));
  title.append(name, tags);
  identity.append(activityLogo(data), title);
  introduction.append(identity, element('p', 'inspector-description', data.description || 'No description provided.'));
  const actions = element('div', 'inspector-actions');
  const compatibility = compatibilityMessage(data);
  const canUpdate = currentView !== 'installed' && hasNewerCatalogVersion(data, record);
  if (!record || canUpdate) {
    actions.append(actionButton(compatibility ? 'Unavailable' : canUpdate ? 'Update to ' + formatVersion(data.version) : 'Install Activity',
      'primary activity-install-action', () => installRepositoryActivity(data), Boolean(compatibility)));
  }
  if (record) {
    actions.append(actionButton(record.enabled ? 'Disable' : 'Enable', 'secondary activity-toggle-action', () => toggleActivity(record)),
      actionButton('Remove', 'secondary remove activity-remove-action', () => removeActivity(record)));
    if (developerEnabled.checked) {
      actions.append(actionButton('View logs', 'secondary activity-logs-action', () => showActivityLogs(record.id)));
      const reload = actionButton('Reload Activity', 'secondary activity-reload-action', () => reloadActivity(record),
        !record.enabled || Boolean(record.compatibilityStatus));
      reload.title = record.compatibilityStatus || (record.enabled ? 'Rerun this Activity' : 'Enable this Activity to reload it');
      actions.append(reload);
    }
  }
  const backdrop = element('span', 'detail-backdrop');
  backdrop.append(...activityArt(data, 'detail-glow', 'detail-ghost'), ...activityBanner(data, 'detail-banner', backdrop));
  overview.append(backdrop, introduction, actions);
  detail.append(overview);
  if (canUpdate && isLocalPackage(record)) {
    detail.append(element('p', 'notice', 'Updating replaces this local package with the catalog version.'));
  }
  if (canUpdate && !compatibility) {
    const access = activityUpdateAccess(record, data);
    if (hasActivityAccessChanges(access)) detail.append(accessChangeNotice(data, access, record));
    else {
      const reads = record.apiVersion === 2 && data.apiVersion === 2 ? ', and reads the same from pages' : '';
      detail.append(element('p', 'notice success no-new-access', `No access changes. ${formatVersion(data.version)} uses the same websites and network addresses as your installed ${formatVersion(record.version)}${reads}.`));
    }
  }
  if (compatibility || record?.error || record?.compatibilityStatus) {
    detail.append(element('p', 'notice error', compatibility || record.error || record.compatibilityStatus));
  }
  const missing = missingFeatures(data);
  if (missing) detail.append(missingFeaturesNotice(missing, data.name));
  if (record) {
    // The same panel the popup shows for this Activity.
    configuration.append(renderActivityOptions({ document, activity: record, onChange: saveActivityOption,
      sites: { api, sendMessage: extensionMessage, onChanged: () => refreshInstalled() } }));
  }
  const information = inspectorSection('Package details', 'package');
  const metadata = element('dl', 'inspector-metadata');
  const unreadFields = data.ignoredFields || unknownActivityMetadataFields(data);
  const fields = [
    [currentView === 'installed' ? 'Version' : 'Catalog version', formatVersion(data.version || '0.0.0')],
    ...(record && currentView !== 'installed' ? [['Installed', formatVersion(record.version)]] : []),
    ['Activity API', data.apiVersion === 2 ? 'v2 · Sandboxed' : !data.apiVersion || data.apiVersion === 1 ? 'v1 · Trusted code' : `v${data.apiVersion} · Unsupported`],
    ['Source', currentView === 'installed' && record.source?.type === 'local' ? 'Local package'
      : currentView === 'installed' && record.source?.type === 'bundled' ? 'Included with extension'
        : (currentView === 'installed' ? record.source?.repository : data.catalogSource?.repository) || 'ChudPresence repository'],
    ['Identifier', data.id],
    ...(data.minExtensionVersion ? [['Requires', 'ChudPresence ' + formatVersion(data.minExtensionVersion)]] : []),
    ...(recommendedActivityExtensionVersion(data)
      ? [['Recommended', 'ChudPresence ' + formatVersion(recommendedActivityExtensionVersion(data))]] : []),
    // Fields a later ChudPresence added, kept for when this version is updated.
    ...(developerEnabled.checked && unreadFields.length ? [['Not used by this version', unreadFields.join(', ')]] : []),
  ];
  for (const [label, value] of fields) metadata.append(element('dt', '', label),
    element('dd', ['Version', 'Catalog version', 'Installed', 'Identifier'].includes(label) ? 'version-value' : '', value));
  information.append(metadata);
  configuration.append(information);
  // An entry this version could not read carries no websites or access to show.
  const unreadable = data.unsupportedBy !== undefined;
  if (!unreadable) {
    const websites = inspectorSection('Supported websites', 'websites');
    const sites = element('ul', 'inspector-sites');
    for (const match of data.matches || []) sites.append(element('li', '', match));
    if (data.siteAccess === 'user-configured') websites.append(element('p', 'access-explanation',
      'Runs only on servers you add. After installing, open your server and choose Enable ' + data.name + ' on this site in the popup, or add its URL here.'));
    websites.append(sites);
    configuration.append(websites);
  }
  const access = inspectorSection('Access & privacy', 'access');
  if (unreadable) {
    access.append(element('span', 'trust-label is-unsupported', 'Needs a newer ChudPresence'),
      element('p', 'access-explanation', 'This version of ChudPresence cannot read this Activity’s catalog entry, so its websites, page access, and network access are not shown. Update ChudPresence to review and install it.'));
  } else {
    if (record && currentView !== 'installed' && (record.version !== data.version || record.apiVersion !== data.apiVersion)) {
      access.append(element('p', 'access-explanation', 'The access below applies to catalog ' + formatVersion(data.version) + '. Select this Activity in Installed to review the installed package.'));
    }
    const trusted = !data.apiVersion || data.apiVersion === 1;
    access.append(element('span', `trust-label ${data.apiVersion === 2 ? 'is-sandboxed' : trusted ? 'is-trusted' : 'is-unsupported'}`,
      data.apiVersion === 2 ? 'Sandboxed Activity' : trusted ? 'Trusted Activity code' : 'Unsupported Activity API'),
      element('p', 'access-explanation', data.apiVersion === 2
        ? 'Runs in a sandbox. Page reads are limited to the fields declared below, on websites you approve.'
        : trusted ? 'Runs as trusted JavaScript on approved websites. V1 code can read page content and does not have V2’s sandbox or declared page-read restrictions.'
          : 'This Activity API is not supported by this extension version. Update ChudPresence before reviewing and installing this package.'));
    if (data.apiVersion === 2) appendPageAccess(access, data.pageAccess, data.settings);
    const network = element('p', 'access-explanation', data.network?.length
      ? 'Additional network access is requested for these declared origins:' : 'No additional network origins declared.');
    access.append(network);
    if (data.network?.length) {
      const origins = element('ul', 'inspector-sites');
      for (const origin of data.network) origins.append(element('li', '', origin));
      access.append(origins);
    }
    access.append(element('p', 'access-explanation', data.siteAccess === 'user-configured'
      ? 'Adding a server requests access to that website. Browser site permission covers its hostname; this Activity also checks the saved protocol, port, and base path. No discovery runs on other websites.'
      : 'Installation and enabling request browser access to the declared websites and network origins. Activity reports are checked before becoming Discord Rich Presence.'));
  }
  columns.append(configuration, access);
  detail.append(columns);
  const disclosure = detail.querySelector('.card-page-access');
  const previous = inspectorDisclosures.get(renderedInspectorId);
  if (disclosure && previous) disclosure.open = previous.open;
  inspectorContent.replaceChildren(detail);
  if (disclosure && previous) {
    const list = disclosure.querySelector('.page-access-list');
    if (list) list.scrollTop = previous.scrollTop;
  }
  inspector.scrollTop = sameActivity ? scrollTop : 0;
  if (focusName) name.focus({ preventScroll: true });
  if (focusedSetting) {
    const control = settingControl(focusedSetting);
    control?.focus({ preventScroll: true });
    if (selection && control?.type === 'text') control.setSelectionRange(...selection);
  }
  if (focusSummary) disclosure?.querySelector('summary')?.focus({ preventScroll: true });
  if (focusClass) {
    const button = detail.querySelector('.' + focusClass);
    (button?.disabled ? detail.querySelector('.activity-toggle-action') : button)?.focus({ preventScroll: true });
  }
  restAmbient();
}

function renderDiscover() {
  const entries = catalog?.activities || [];
  const query = searchInput.value.trim().toLowerCase();
  const category = categoryFilter.value;
  const filtered = entries.filter((entry) => {
    const matchesQuery = !query || [entry.name, entry.description, entry.id, entry.category, entry.serviceUrl,
      ...(entry.matches || []),
      ...(entry.aliases || []), ...(entry.tags || [])]
      .some((value) => String(value || '').toLowerCase().includes(query));
    return matchesQuery && (category === 'all' || entry.category === category);
  });
  document.getElementById('discover-results').textContent = filtered.length + (filtered.length === 1 ? ' activity' : ' activities');
  const installedMap = installedById();
  const renderKey = JSON.stringify([Boolean(catalog), filtered.map((entry) => {
    const record = installedMap.get(entry.id);
    return [entry, Boolean(record), record?.version, record?.source?.type, record?.enabled, record?.status, compatibilityMessage(entry), pendingQuickActions.has(entry.id)];
  })]);
  if (renderKey !== discoverRenderKey) {
    discoverRenderKey = renderKey;
    const rows = filtered.map((entry) => {
      const record = installedMap.get(entry.id);
      const compatibility = compatibilityMessage(entry);
      const update = hasNewerCatalogVersion(entry, record);
      return activityRow(entry, compatibility ? 'Unavailable' : update ? 'Update available' : record ? 'Installed' : 'Available',
        compatibility ? ' issue' : update ? ' update' : !record ? ' available' : ' installed');
    });
    if (!rows.length) {
      const empty = element('div');
      appendEmpty(empty, catalog ? 'No matching Activities' : 'Catalog not connected', catalog
        ? 'Try a different search or category.' : 'Use Refresh catalog to connect to the ChudPresence V1 and V2 repositories.');
      rows.push(...empty.children);
    }
    replaceActivityRows(discoverList, rows);
  }
  if (currentView === 'discover') syncSelection();
}

/** Save one control from the shared settings panel: a built-in presence option or an Activity setting. */
async function saveActivityOption(control, option) {
  if (!option) return;
  const key = activityOptionKey(option);
  const status = control.closest('.activity-options')?.querySelector('.setting-status');
  const hadFocus = document.activeElement === control;
  const selection = control.type === 'text' ? [control.selectionStart, control.selectionEnd] : null;
  const currentRecord = installed.find(({ id }) => id === option.activityId);
  const previous = activityOptionValue(currentRecord, option);
  control.disabled = true;
  if (status) status.textContent = '';
  let saved = false;
  try {
    const result = await extensionMessage(activityOptionMessage(option));
    // Replace rather than edit the saved values: paused diagnostics hold the previous objects.
    if (currentRecord && option.kind === 'preference') {
      currentRecord.preferences = result?.preferences || { ...currentRecord.preferences, [option.id]: option.value };
    } else if (currentRecord) {
      currentRecord.settingValues = { ...currentRecord.settingValues, [option.id]: result?.value ?? option.value };
    }
    saved = true;
    await refreshInstalled();
  } catch (error) {
    if (!saved) writeActivityOption(control, previous);
    const message = saved
      ? `Saved, but Activity state could not refresh: ${error.message}`
      : error.message || 'Could not save this setting.';
    if (status) status.textContent = message;
    setLibraryStatus(message, 'error');
  } finally {
    control.disabled = false;
    // Disabling a saving input can move native browser focus to the body.
    // Restore it after replacement, unless the user moved to another field.
    if (hadFocus && (!document.activeElement || document.activeElement === document.body || document.activeElement === control)) {
      const target = settingControl(key);
      target?.focus({ preventScroll: true });
      if (selection && target?.type === 'text') target.setSelectionRange(...selection);
    }
  }
}

function renderInstalled() {
  const entries = installed.map((record) => {
    const catalogEntry = catalog?.activities?.find((entry) => entry.id === record.id);
    return {
      ...record, icon: record.icon || catalogEntry?.icon || '', banner: record.banner || catalogEntry?.banner || '',
      catalogSource: catalogEntry?.catalogSource,
    };
  });
  const key = JSON.stringify(entries.map((entry) => [entry.id, entry.name, entry.description, entry.category,
    entry.version, entry.apiVersion, entry.icon, entry.banner, entry.catalogSource, entry.enabled, entry.status, entry.error, entry.source?.type, pendingQuickActions.has(entry.id)]));
  if (key !== installedRenderKey) {
    installedRenderKey = key;
    const rows = entries.map((entry) => activityRow(entry,
      (entry.source?.type === 'local' ? 'Local · ' : entry.source?.type === 'bundled' ? 'Included · ' : '') + activityState(entry), stateClass(entry)));
    if (!rows.length) {
      const empty = element('div');
      appendEmpty(empty, 'No Activities installed', 'Browse Discover or load a local Activity in Developer.');
      rows.push(...empty.children);
    }
    replaceActivityRows(installedList, rows);
  }
}

function renderUpdates() {
  const installedMap = installedById();
  const pending = pendingUpdates();
  const key = JSON.stringify([Boolean(catalog), pending.map((entry) => {
    const record = installedMap.get(entry.id);
    return [entry, record.version, record.apiVersion, record.matches, record.network, record.pageAccess, record.settings,
      record.source?.type, pendingQuickActions.has(entry.id)];
  })]);
  if (key === updatesRenderKey) return;
  updatesRenderKey = key;
  const rows = pending.map((entry) => {
    const access = updateAccess(entry);
    return hasNewActivityAccess(access)
      ? activityRow(entry, `${formatVersion(entry.version)} · New access`, ' update new-access', { update: true })
      : hasActivityAccessChanges(access)
        ? activityRow(entry, `${formatVersion(entry.version)} · Less access`, ' update', { update: true })
        : activityRow(entry, 'Update to ' + formatVersion(entry.version), ' update', { update: true });
  });
  if (!rows.length) {
    const empty = element('div');
    appendEmpty(empty, catalog ? 'You’re up to date' : 'Check for updates', catalog
      ? 'No Activity updates are available.' : 'Refresh the catalog to check for updates.');
    rows.push(...empty.children);
  }
  replaceActivityRows(updatesList, rows);
}

// The page heading is decorated with the catalog's own icons, in orbit around the logo:
// one tile for each Activity, so the orbit grows and shrinks with the catalog.
// A ring holds this many tiles before neighbours would touch, inner ring first.
const ORBIT_ROOM = [7, 12, 17];

function showTileIcon(tile, entry) {
  let image = tile.querySelector('img');
  if (!image) {
    image = element('img');
    image.alt = '';
    // An icon that cannot load leaves the Activity's initial on its tile.
    image.addEventListener('error', () => { image.remove(); tile.textContent = entry.name?.charAt(0) || ''; });
    tile.replaceChildren(image);
  }
  if (image.src !== entry.icon) image.src = entry.icon;
}

function renderHeroWall() {
  const sources = catalog?.activities?.length ? catalog.activities : installed;
  const room = ORBIT_ROOM.reduce((sum, count) => sum + count, 0);
  const icons = new Set();
  const shown = [];
  for (const entry of sources) {
    const icon = cardIcon(entry.id, entry.icon, entry.catalogSource);
    if (!icon || icons.has(icon) || shown.length === room) continue;
    icons.add(icon);
    shown.push({ id: entry.id, name: entry.name, icon });
  }
  // The same Activities with new icon addresses, as after a catalog refresh, keep their places.
  const key = shown.map((entry) => entry.id).join('\n');
  if (key === heroWallKey) {
    shown.forEach((entry, index) => showTileIcon(heroWall.children[index], entry));
    return;
  }
  heroWallKey = key;
  // Rings share the tiles in proportion to their size; spare tiles go to the largest remainders.
  const shares = ORBIT_ROOM.map((count) => shown.length * count / room);
  const counts = shares.map(Math.floor);
  const spare = shares.map((share, ring) => ring).sort((a, b) => (shares[b] % 1) - (shares[a] % 1) || b - a);
  for (let left = shown.length - counts.reduce((sum, count) => sum + count, 0); left > 0; left -= 1) counts[spare.shift()] += 1;
  // Each Activity joins the emptiest ring, so neighbours in the catalog land on different rings.
  const placed = counts.map(() => 0);
  heroWall.replaceChildren(...shown.map((entry, index) => {
    const ring = counts.reduce((best, count, candidate) => (placed[candidate] < count
      && (best < 0 || placed[candidate] / count <= placed[best] / counts[best]) ? candidate : best), -1);
    const tile = element('span', `hero-tile ring-${ring + 1}`);
    tile.style?.setProperty('--a', `${(360 * placed[ring] / counts[ring]).toFixed(2)}deg`); // Its place on its ring.
    tile.style?.setProperty('--i', String(index)); // Its turn to appear.
    placed[ring] += 1;
    showTileIcon(tile, entry);
    return tile;
  }));
}

function renderAll() {
  renderHeroWall();
  renderDiscover();
  renderInstalled();
  renderUpdates();
  syncSelection();
  refreshCounters();
  renderDeveloperConsole();
}

function renderCategories() {
  const selected = categoryFilter.value;
  const categories = [...new Set((catalog?.activities || []).map((entry) => entry.category).filter(Boolean))].sort();
  categoryFilter.replaceChildren(new Option('All categories', 'all'));
  for (const value of categories) categoryFilter.add(new Option(value.replaceAll('-', ' '), value));
  categoryFilter.value = categories.includes(selected) ? selected : 'all';
}

function showView(view) {
  rememberInspectorDisclosure();
  currentView = view;
  for (const button of document.querySelectorAll('.tab')) {
    const selected = button.dataset.view === view;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  for (const section of document.querySelectorAll('.view')) section.hidden = section.id !== `${view}-view`;
  libraryLayout.classList.toggle('is-developer', view === 'developer');
  setInspectorOpen(false);
  syncSelection();
  moveTabIndicator();
}

function describeCatalog(cached, fetchedAt) {
  if (fetchedAt) {
    const date = new Date(fetchedAt);
    catalogAge.textContent = `${cached ? 'Cached' : 'Updated'} · ${date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  } else {
    catalogAge.textContent = '';
  }
}

async function refreshInstalled({ polling = false } = {}) {
  const revision = ++libraryRefreshRevision;
  const state = await extensionMessage({ type: 'ACTIVITY_LIBRARY_STATE' });
  if (revision !== libraryRefreshRevision) return;
  if (polling && (document.activeElement?.closest('.activity-settings') || document.activeElement?.closest('.activity-sites'))) return;
  installed = state.installed || [];
  libraryDiagnostics = {
    grantedOrigins: state.grantedOrigins || [],
    finalPresenceIntent: state.finalPresenceIntent || null,
    selectionDiagnostics: state.selectionDiagnostics || null,
  };
  userScriptsAvailable = state.userScriptsPermission === true;
  document.getElementById('firefox-setup-notice').hidden = userScriptsAvailable;
  setLibraryStatus(
    nextPermissionStep || (userScriptsAvailable || isFirefox ? '' : USER_SCRIPTS_REQUIRED),
    userScriptsAvailable || isFirefox ? 'on' : 'error',
  );
  renderAll();
}

async function refreshCatalog({ automatic = false } = {}) {
  const button = document.getElementById('refresh-catalog');
  if (button.disabled) return;
  button.disabled = true;
  try {
    setNotice(catalogNotice, automatic ? 'Refreshing the Activities catalog…' : 'Requesting access to the ChudPresence Activities catalog…');
    // Opening a page cannot prompt for optional permissions. The manual button
    // remains the user gesture for connecting the catalog for the first time.
    const granted = await requestRepositoryPermission({ automatic });
    if (!granted && automatic) {
      setNotice(catalogNotice, 'Use Refresh catalog to allow catalog access and connect to the ChudPresence Activities repositories.');
      return;
    }
    if (!granted) throw new Error('Catalog access was not granted. You can keep using cached or local Activities.');
    const result = await fetchCatalog({ force: true });
    catalog = result.catalog;
    describeCatalog(false, result.fetchedAt);
    renderCategories();
    const warnings = result.warnings || [];
    setNotice(catalogNotice, warnings.length
      ? `Loaded ${catalog.activities.length} Activities. ${warnings.join(' ')}`
      : automatic ? '' : `Loaded ${catalog.activities.length} Activities from the ChudPresence V1 and V2 repositories.`, warnings.length ? 'error' : 'success');
    await refreshInstalled();
  } catch (error) {
    const cached = await readCatalogCache().catch(() => ({ catalog: null, fetchedAt: 0 }));
    catalog = cached.catalog;
    describeCatalog(Boolean(catalog), cached.fetchedAt);
    renderCategories();
    if (catalog) {
      setNotice(catalogNotice, `Could not refresh the repository. Showing the cached catalog. ${error.message}`, 'error');
    } else {
      setNotice(catalogNotice, `${error.message} Local Activity loading remains available in Developer.`, 'error');
    }
    renderAll();
  } finally {
    button.disabled = false;
  }
}

async function ensureActivityPermissions(matches, noticeElement = catalogNotice) {
  if (isFirefox) {
    if (!userScriptsAvailable) {
      // Firefox marks userScripts as optional-only, so request it by itself.
      const scriptsGranted = await api.permissions.request({ permissions: ['userScripts'] });
      if (!scriptsGranted) throw new Error('The Firefox User Scripts permission was not granted.');
      if (typeof api.userScripts?.execute !== 'function') throw new Error(USER_SCRIPTS_UNAVAILABLE);
      userScriptsAvailable = true;
      nextPermissionStep = 'User Scripts allowed · click the action again to approve site access';
      await refreshInstalled();
      const message = 'Firefox granted User Scripts access. Click the action again to approve this Activity’s site/network access and continue.';
      if (noticeElement) setNotice(noticeElement, message, 'success');
      else setLibraryStatus(message, 'on');
      return false;
    }

    // Request the Activity's declared site and network origins separately.
    nextPermissionStep = '';
    const hostsAllowed = await requestHostPermissions(matches, api);
    if (!hostsAllowed) throw new Error('The Activity’s declared site or network access was not granted. It was not installed.');
    return true;
  }
  if (!userScriptsAvailable || !api.userScripts?.execute) {
    const message = `Activity scripts are unavailable in ${browserName}. ${USER_SCRIPTS_SETTINGS_HINT} Then reload this page.`;
    if (noticeElement) setNotice(noticeElement, message, 'error');
    showUserScriptsDialog();
    throw new Error(message);
  }
  nextPermissionStep = '';
  const hostsAllowed = await requestHostPermissions(matches, api);
  if (!hostsAllowed) throw new Error('The Activity’s declared site or network access was not granted. It was not installed.');
  return true;
}

function requestedActivityOrigins(activity) {
  const matches = activity.siteAccess === 'user-configured'
    ? installed.find(record => record.id === activity.id)?.matches || [] : activity.matches || [];
  return [...matches, ...(activity.network || [])];
}

async function installPackage(activityPackage) {
  if (!await ensureActivityPermissions(
    requestedActivityOrigins(activityPackage.metadata),
    developerNotice,
  )) return null;
  const result = await extensionMessage({ type: 'ACTIVITY_INSTALL', activityPackage });
  await refreshInstalled();
  return result;
}

/** Install or update a catalog Activity. Resolves to { ok } and, when it did not install, the reason. */
async function installRepositoryActivity(entry, { stayInView = false, acceptedMissingFeatures = false } = {}) {
  try {
    const compatibility = compatibilityMessage(entry);
    if (compatibility) throw new Error(compatibility);
    const missing = missingFeatures(entry);
    if (missing && !acceptedMissingFeatures && hasNewlyMissingFeatures(entry, missing)) {
      const update = installed.some(({ id }) => id === entry.id);
      showMissingFeaturesDialog(entry, missing,
        () => installRepositoryActivity(entry, { stayInView, acceptedMissingFeatures: true }), { update });
      return { ok: false, error: 'Waiting for your choice.' };
    }
    // Request declared site access from this click before downloading the package.
    if (!await ensureActivityPermissions(requestedActivityOrigins(entry))) return { ok: false, error: 'Finish allowing access, then update it again.' };
    setNotice(catalogNotice, `Downloading ${entry.name}…`);
    let activityPackage;
    try {
      activityPackage = await downloadActivity(entry.id, catalog);
    } catch (error) {
      if (error.code !== 'catalog_metadata_mismatch') throw error;
      const previousOrigins = requestedActivityOrigins(entry).sort();
      const refreshed = await fetchCatalog({ force: true });
      catalog = refreshed.catalog;
      describeCatalog(false, refreshed.fetchedAt);
      renderCategories();
      renderAll();
      const updatedEntry = catalog.activities.find((item) => item.id === entry.id);
      if (!updatedEntry) throw new Error(`${entry.name} is no longer in the catalog.`);
      const updatedOrigins = requestedActivityOrigins(updatedEntry).sort();
      if (JSON.stringify(previousOrigins) !== JSON.stringify(updatedOrigins)) {
        throw new Error('The Activity permissions changed. Review the updated catalog entry and install again.');
      }
      const updatedCompatibility = compatibilityMessage(updatedEntry);
      if (updatedCompatibility) throw new Error(updatedCompatibility);
      activityPackage = await downloadActivity(entry.id, catalog);
    }
    const updating = installed.some(({ id }) => id === entry.id);
    const result = await extensionMessage({
      type: 'ACTIVITY_INSTALL',
      activityPackage: { ...activityPackage, sourceType: 'repository' },
    });
    setNotice(catalogNotice, updating ? `${result.name} updated to ${formatVersion(result.version)}.`
      : `${result.name} ${formatVersion(result.version)} installed.`, 'success');
    await refreshInstalled();
    if (stayInView) return { ok: true };
    selectedActivities.set('installed', entry.id);
    showView('installed');
    setInspectorOpen(true);
    focusInspector();
    return { ok: true };
  } catch (error) {
    setNotice(catalogNotice, error.message, 'error');
    setLibraryStatus('Activity installation failed', 'error');
    return { ok: false, error: error.message };
  }
}

async function toggleActivity(record) {
  try {
    if (!record.enabled && !await ensureActivityPermissions([
      ...record.matches,
      ...(record.network || []),
    ], null)) return;
    await extensionMessage({ type: 'ACTIVITY_SET_ENABLED', id: record.id, enabled: !record.enabled });
    await refreshInstalled();
  } catch (error) {
    setLibraryStatus(error.message, 'error');
  }
}

async function removeActivity(record, { stayInView = false } = {}) {
  try {
    await extensionMessage({ type: 'ACTIVITY_REMOVE', id: record.id });
    await refreshInstalled();
    if (stayInView) {
      setNotice(catalogNotice, `${record.name} removed.`, 'success');
      if (!activityRows().length) document.getElementById(`tab-${currentView}`)?.focus({ preventScroll: true });
      return;
    }
    if (inspector.classList.contains('is-open') && activityRows().length) {
      focusInspector();
      return;
    }
    setInspectorOpen(false);
    const target = activityRows().find((row) => row.dataset.activityId === selectedActivities.get(currentView))?.querySelector('.activity-select')
      || document.getElementById(`tab-${currentView}`);
    target.focus({ preventScroll: true });
  } catch (error) {
    setLibraryStatus(error.message, 'error');
  }
}

async function reloadActivity(record) {
  try {
    const result = await extensionMessage({ type: 'ACTIVITY_RELOAD', id: record.id });
    await refreshInstalled();
    setNotice(catalogNotice, `${record.name} reloaded in ${result.reloadedFrames} active frame${result.reloadedFrames === 1 ? '' : 's'}.`, 'success');
  } catch (error) {
    setLibraryStatus(error.message || 'Could not reload this Activity.', 'error');
  }
}

function filesForLocalPackage() {
  const files = [...(localFiles.files || [])];
  return {
    metadataFile: files.find((file) => file.name === 'metadata.json'),
    sourceFile: files.find((file) => file.name === 'activity.js'),
    iconFile: files.find((file) => file.name === 'icon.png'),
    bannerFile: files.find((file) => ACTIVITY_BANNER_FILES.includes(file.name)),
  };
}

async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

// A banner is a package file rather than metadata, so choosing one is all a local package needs.
async function readActivityBanner(file) {
  if (!file) return '';
  if (file.size > MAX_ACTIVITY_BANNER_BYTES) {
    throw new Error(`Activity banner exceeds the ${Math.round(MAX_ACTIVITY_BANNER_BYTES / 1024)} KB size limit.`);
  }
  const banner = `data:${activityBannerType(file.name)};base64,${await fileBase64(file)}`;
  validateActivityBanner(banner);
  return banner;
}

async function readActivityIcon(file) {
  if (!file) return '';
  if (file.size > MAX_ACTIVITY_ICON_BYTES) throw new Error('Activity icon exceeds the 256 KB size limit.');
  return validateActivityIcon(`data:image/png;base64,${await fileBase64(file)}`);
}

async function updateSelectedFiles() {
  const revision = ++localSelectionRevision;
  const { metadataFile, sourceFile, iconFile, bannerFile } = filesForLocalPackage();
  pendingLocalPackage = null;
  loadLocalButton.disabled = true;
  if (!metadataFile || !sourceFile) {
    selectedFiles.textContent = 'Choose metadata.json and activity.js together.';
    return;
  }
  try {
    const [metadataText, source, icon] = await Promise.all([
      metadataFile.text(), sourceFile.text(), readActivityIcon(iconFile),
    ]);
    if (revision !== localSelectionRevision) return;
    // As installing does; fields this version does not know are named below instead.
    const metadata = validateActivityMetadata(JSON.parse(metadataText), { lenient: true });
    validateActivitySource(source);
    if (Boolean(metadata.icon) !== Boolean(icon)) {
      throw new Error('Choose icon.png when metadata.json declares an icon, and include the metadata field when using an icon.');
    }
    const banner = await readActivityBanner(bannerFile);
    if (revision !== localSelectionRevision) return;
    pendingLocalPackage = {
      metadata, source, ...(icon ? { icon: `data:image/png;base64,${icon}` } : {}), ...(banner ? { banner } : {}), sourceType: 'local',
    };
    const missing = missingActivityFeatures(metadata, extensionVersion());
    const unread = unknownActivityMetadataFields(metadata);
    selectedFiles.textContent = [
      `${metadata.name} ${formatVersion(metadata.version)} ready to load.`,
      ...(missing ? [`Until ChudPresence ${formatVersion(missing.recommendedVersion)}, it runs without ${
        missing.features.length ? missing.features.map((feature) => feature.name).join(', ') : 'some of its features'}.`] : []),
      ...(unread.length ? [`Not used by this version: ${unread.join(', ')}.`] : []),
    ].join(' ');
    loadLocalButton.disabled = false;
  } catch (error) {
    if (revision !== localSelectionRevision) return;
    selectedFiles.textContent = error.message || 'Those files are not a valid Activity package.';
  }
}

async function loadLocalActivity() {
  loadLocalButton.disabled = true;
  try {
    if (!pendingLocalPackage) throw new Error('Select and validate metadata.json and activity.js first.');
    const { metadata } = pendingLocalPackage;
    if (!await installPackage(pendingLocalPackage)) return;
    setNotice(developerNotice, `${metadata.name} ${formatVersion(metadata.version)} loaded locally.`, 'success');
    selectedActivities.set('installed', metadata.id);
    showView('installed');
    setInspectorOpen(true);
    focusInspector();
  } catch (error) {
    setNotice(developerNotice, error.message || 'Could not load this Activity.', 'error');
  } finally {
    loadLocalButton.disabled = !pendingLocalPackage;
  }
}

async function initialize() {
  configureUserScriptsDialog(document);
  document.getElementById('firefox-setup-link').hidden = false;
  const tabs = [...document.querySelectorAll('.tab')];
  for (const button of tabs) {
    button.addEventListener('click', () => showView(button.dataset.view));
    button.addEventListener('keydown', (event) => {
      const current = tabs.indexOf(button);
      const next = ['ArrowRight', 'ArrowDown'].includes(event.key) ? (current + 1) % tabs.length
        : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? (current + tabs.length - 1) % tabs.length
          : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
      if (next < 0) return;
      event.preventDefault();
      showView(tabs[next].dataset.view);
      tabs[next].focus({ preventScroll: true });
      tabs[next].scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    });
  }
  document.getElementById('refresh-catalog').addEventListener('click', refreshCatalog);
  document.getElementById('close-user-scripts-dialog').addEventListener('click', () => userScriptsDialog.close());
  // Each dialog's choice is taken before it closes. One closed another way, such as with Esc,
  // counts as Skip during Update all. The close event arrives after close(), and by then the
  // dialog may already be open again for the next update.
  const reviewDialogs = [
    [missingFeaturesDialog, 'cancel-missing-features', 'confirm-missing-features',
      () => pendingMissingFeaturesAction, () => { pendingMissingFeaturesAction = null; }],
    [newAccessDialog, 'cancel-new-access', 'confirm-new-access',
      () => pendingNewAccess, () => { pendingNewAccess = null; }],
  ];
  for (const [dialog, cancelId, confirmId, pending, clear] of reviewDialogs) {
    const choose = (choice) => {
      const action = pending()?.[choice];
      clear();
      dialog.close();
      // Run from this click so the browser's permission request keeps its user gesture.
      action?.();
    };
    document.getElementById(cancelId).addEventListener('click', () => choose('decline'));
    document.getElementById(confirmId).addEventListener('click', () => choose('proceed'));
    dialog.addEventListener('close', () => {
      if (dialog.open || !pending()) return;
      const { decline } = pending();
      clear();
      decline?.();
    });
  }
  document.getElementById('review-new-access').addEventListener('click', () => {
    const id = pendingNewAccess?.id;
    pendingNewAccess = null;
    newAccessDialog.close();
    if (id && activityRows().some((row) => row.dataset.activityId === id)) selectActivity(id, { open: true });
  });
  document.getElementById('update-all').addEventListener('click', () => { void updateAllActivities(); });
  document.getElementById('open-extension-details').addEventListener('click', async () => {
    try {
      const granted = await openUserScriptsSettings(api);
      if (isFirefox) {
        if (!granted) throw new Error('Firefox did not grant the User Scripts permission.');
        userScriptsDialog.close();
        await refreshInstalled();
      }
    } catch (error) {
      const message = isFirefox
        ? `Activities are still off. Choose Set up Activities above to try again. ${error.message || USER_SCRIPTS_UNAVAILABLE}`
        : `${browserName} could not open extension settings automatically. Open ${extensionsPageUrl}. ${USER_SCRIPTS_SETTINGS_HINT}`;
      setLibraryStatus(message, 'error');
      userScriptsDialog.close();
    }
  });
  document.getElementById('inspector-close').addEventListener('click', closeInspector);
  inspector.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented && !userScriptsDialog.open && !missingFeaturesDialog.open
        && !newAccessDialog.open) {
      event.preventDefault();
      closeInspector();
    }
  });
  for (const layout of ['grid', 'list']) {
    document.getElementById(`layout-${layout}`).addEventListener('click', () => {
      libraryLayout.classList.toggle('is-list', layout === 'list');
      for (const choice of ['grid', 'list']) {
        const button = document.getElementById(`layout-${choice}`);
        button.setAttribute('aria-pressed', String(choice === layout));
        button.classList.toggle('is-active', choice === layout);
      }
    });
  }
  globalThis.addEventListener?.('resize', moveTabIndicator);
  // The orbit leans a little toward the cursor.
  const hero = document.getElementById('library-hero');
  hero?.addEventListener('pointermove', (event) => {
    if (!hero.style || event.pointerType !== 'mouse' || prefersReducedMotion()) return;
    const box = hero.getBoundingClientRect();
    hero.style.setProperty('--tilt-x', `${(((event.clientX - box.left) / box.width - .5) * 10).toFixed(2)}deg`);
    hero.style.setProperty('--tilt-y', `${((.5 - (event.clientY - box.top) / box.height) * 8).toFixed(2)}deg`);
  });
  hero?.addEventListener('pointerleave', () => {
    hero.style?.removeProperty('--tilt-x');
    hero.style?.removeProperty('--tilt-y');
  });
  // "/" jumps to the catalog search from anywhere outside a field.
  document.addEventListener?.('keydown', (event) => {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || currentView !== 'discover'
        || inspector.classList.contains('is-open') || userScriptsDialog.open || missingFeaturesDialog.open || newAccessDialog.open
        || event.target?.closest?.('input, textarea, select, [contenteditable]')) return;
    event.preventDefault();
    searchInput.focus();
  });
  searchInput.addEventListener('input', renderDiscover);
  categoryFilter.addEventListener('change', renderDiscover);
  localFiles.addEventListener('change', updateSelectedFiles);
  loadLocalButton.addEventListener('click', loadLocalActivity);
  developerEnabled.addEventListener('change', async () => {
    developerPanel.hidden = !developerEnabled.checked;
    renderAll();
    await api.storage.local.set({ developerMode: developerEnabled.checked });
  });
  for (const control of [logActivity, logKind, logLevel]) {
    control.addEventListener('change', () => renderDeveloperConsole({ force: true }));
  }
  logPause.addEventListener('change', () => renderDeveloperConsole({ force: true, capture: !logPause.checked }));
  logOutput.addEventListener('focus', () => renderDeveloperConsole());
  logOutput.addEventListener('blur', () => renderDeveloperConsole());
  document.getElementById('developer-copy-logs').addEventListener('click', copyDeveloperLogs);
  document.getElementById('developer-select-logs').addEventListener('click', selectDeveloperLogs);
  clearLogsButton.addEventListener('click', clearDeveloperLogs);

  const [cache, localSettings] = await Promise.all([
    readCatalogCache().catch(() => ({ catalog: null, fetchedAt: 0 })),
    api.storage.local.get('developerMode').catch(() => ({})),
  ]);
  catalog = cache.catalog;
  describeCatalog(Boolean(catalog), cache.fetchedAt);
  developerEnabled.checked = localSettings.developerMode === true;
  developerPanel.hidden = !developerEnabled.checked;
  renderCategories();
  await refreshInstalled().catch((error) => setLibraryStatus(error.message, 'error'));
  setInterval(() => {
    const editingSetting = document.activeElement?.closest('.activity-settings');
    if (!document.hidden && !editingSetting && !clearLogsButton.disabled) {
      refreshInstalled({ polling: true }).catch(() => {});
    }
  }, 3000);
  renderAll();
  if (catalog) {
    setNotice(catalogNotice, '');
  } else {
    setNotice(catalogNotice, 'Connect to the ChudPresence V1 and V2 catalogs, or load an Activity locally in Developer.');
  }
  const requested = new URL(location.href).searchParams;
  const requestedView = requested.get('view');
  if (['discover', 'installed', 'updates', 'developer'].includes(requestedView)) showView(requestedView);
  // A suggestion prompt sends the person here to finish adding its Activity.
  const requestedActivity = requested.get('activity');
  const showRequestedActivity = () => {
    if (requestedView !== 'discover' || !catalog?.activities?.some((entry) => entry.id === requestedActivity)) return false;
    selectActivity(requestedActivity, { open: true });
    return true;
  };
  const shownRequestedActivity = showRequestedActivity();
  await refreshCatalog({ automatic: true });
  if (requestedActivity && !shownRequestedActivity) showRequestedActivity();
  // The popup's Update all sends the person here for the updates it left for review.
  if (requestedView === 'updates' && requested.get('review') === '1') {
    globalThis.history?.replaceState?.(null, '', 'activities.html?view=updates');
    void updateAllActivities({ reviewOnly: true });
  }
}

initialize().catch((error) => setLibraryStatus(error.message || 'Activity Library could not start.', 'error'));

import { browserApi, isFirefox, FIREFOX_ONBOARDING_KEY } from './platform/browser-api.js';
import { DEFAULT_SETTINGS, normalizeSettings } from './core/settings.js';
import { activityOptionKey, activityOptionMessage, activityOptionValue, readActivityOption, renderActivityOptions, writeActivityOption } from './activity-settings-ui.js';
import { createPopupPriorityEditor } from './popup-priority.js';
import { createPopupLink } from './popup-link.js';
import { createPopupUpdates } from './popup-updates.js';
import { createSiteSuggestionControl } from './site-suggestions-ui.js';

// Toolbar popups can be outside the browser's windows focus model. This port
// reports only this trusted popup's native focus and its owning browser window.
const foregroundPort = chrome.runtime.connect({ name: 'foreground-popup' });
let foregroundWindowId = null;
function reportPopupFocus() {
  if (foregroundWindowId === null) return;
  try { foregroundPort.postMessage({ windowId: foregroundWindowId, focused: document.hasFocus() }); } catch {}
}
chrome.windows.getCurrent().then(window => { foregroundWindowId = window.id; reportPopupFocus(); }).catch(() => {});
window.addEventListener('focus', reportPopupFocus);
window.addEventListener('blur', reportPopupFocus);

const activityView = document.getElementById('activity-view');
const settingsView = document.getElementById('settings-view');
const activityTab = document.getElementById('activity-tab');
const settingsTab = document.getElementById('settings-tab');
const linkTab = document.getElementById('link-tab');
const linkView = document.getElementById('link-view');
const linkPanel = createPopupLink({ document, api: chrome,
  onChange: () => { void refresh(); void refreshInstalledActivities().catch(() => {}); } });
const form = document.getElementById('settings-form');
const saveStatus = document.getElementById('save-status');
const artEl = document.getElementById('art');
const artFallback = document.getElementById('art-fallback');
const titleEl = document.getElementById('title');
const artistEl = document.getElementById('artist');
const albumLine = document.getElementById('album-line');
const albumEl = document.getElementById('album');
const kickerEl = document.getElementById('kicker');
const hintEl = document.getElementById('hint');
const presenceState = document.getElementById('presence-state');
const discordAction = document.getElementById('discord-action');
const settingsDiscordAction = document.getElementById('settings-discord-action');
const discordStatus = document.getElementById('discord-status');
const discordAccountMenu = document.getElementById('discord-accounts');
const discordAccountList = document.getElementById('discord-account-list');
const settingsAccountList = document.getElementById('settings-account-list');
const discordAddAccount = document.getElementById('discord-add-account');
const discordDisconnect = document.getElementById('discord-disconnect');
const accountNotices = [document.getElementById('discord-notice'), document.getElementById('settings-account-notice')];
const publishAllRow = document.getElementById('publish-all-row');
const publishAllSummary = document.getElementById('publish-all-summary');
discordAccountMenu.hidden = true;
const activeServiceIcon = document.getElementById('active-service-icon');
const artGlow = document.getElementById('art-glow');
const quickEnabled = document.getElementById('quick-enabled');
const stage = document.getElementById('now');
let failedArtwork = '';
let lastState = null;
let installedActivities = [];
let currentActivityTab = null;
const currentActivityTabReady = (globalThis.browser || globalThis.chrome).tabs?.query?.({ active: true, currentWindow: true })
  .then(tabs => { currentActivityTab = tabs[0] || null; }).catch(() => {});
let formHasLoaded = false;
let saveTimer = 0;
let lastDelivery = {};
let accountBusy = false;
let accountError = '';
let renderedAccounts = '';
const failedAvatars = new Set();
const priorityEditor = createPopupPriorityEditor({ document, sendMessage: activityMessage, onApplied: () => { void refresh(); } });
const updatesNotice = createPopupUpdates({ document, api: chrome, sendMessage: activityMessage,
  onUpdated: () => refreshInstalledActivities().catch(() => {}) });
const siteSuggestionControl = createSiteSuggestionControl({
  api: chrome,
  send: activityMessage,
  toggle: document.getElementById('site-suggestions'),
  status: document.getElementById('site-suggestions-status'),
  notice: document.getElementById('site-suggestions-notice'),
  restore: document.getElementById('site-suggestions-restore'),
  unhide: document.getElementById('site-suggestions-unhide'),
});

function setSafeIcon(image, icon) {
  image.onerror = () => {
    image.onerror = null;
    if (image.getAttribute('src') !== 'icons/icon32.png') image.src = 'icons/icon32.png';
  };
  image.src = icon || 'icons/icon32.png';
}

function installedActivity(id) {
  return installedActivities.find((activity) => activity.id === id);
}

function sourceIcon(track) {
  const activity = installedActivity(track?.activityId);
  return activity?.icon || 'icons/icon32.png';
}

function sourceName(track) {
  return track?.activityName || 'Playback';
}

function isYouTubeMusicTrack(track) {
  return track?.activityId === 'youtube-music' || track?.source === 'youtubeMusic';
}

/** Music gets its own stage layout; video and other Activities keep theirs. */
function isMusicTrack(state) {
  return state.finalPresenceIntent?.type === 'listening' || state.track?.kind === 'song';
}

/** The album, when the Activity reports one that does not just repeat the title or artist line. */
function albumText(track, title, artist) {
  const album = String(track?.media?.album || track?.album || '').trim();
  const repeats = (text) => text.trim().toLocaleLowerCase() === album.toLocaleLowerCase();
  return album && !repeats(title) && !repeats(artist) ? album : '';
}

function showYouTubeMusicPauseMark(track, title) {
  if (!title || !isYouTubeMusicTrack(track)) return false;
  if (track.playback?.state) return track.playback.state === 'paused';
  return track.playing === false;
}

function renderInstalledActivityTiles() {
  const serviceGrid = document.querySelector('.service-grid');
  serviceGrid.querySelectorAll('[data-activity-id]').forEach((tile) => tile.remove());
  for (const activity of installedActivities) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = `service-tile activity-service-tile ${activity.enabled ? 'enabled' : 'disabled'}`;
    tile.dataset.activityId = activity.id;
    tile.setAttribute('aria-label', `${activity.name}, ${activity.enabled ? 'enabled' : 'disabled'}. Open settings.`);
    const icon = document.createElement('img');
    icon.alt = '';
    setSafeIcon(icon, activity.icon);
    const copy = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = activity.name;
    const status = document.createElement('small');
    status.textContent = activity.enabled ? 'On' : 'Off';
    copy.append(name, status);
    const stateMark = document.createElement('i');
    stateMark.setAttribute('aria-hidden', 'true');
    tile.append(icon, copy, stateMark);
    tile.addEventListener('click', () => showActivitySettings(activity.id));
    serviceGrid.append(tile);
  }
  document.getElementById('service-empty').hidden = installedActivities.length > 0;
}

/** Mark the Activity that currently supplies the presence preview. */
function renderLiveActivityTile(liveId) {
  for (const tile of document.querySelector('.service-grid').querySelectorAll('[data-activity-id]')) {
    const live = Boolean(liveId) && tile.dataset.activityId === liveId;
    const enabled = tile.classList.contains('enabled');
    tile.classList.toggle('is-live', live);
    const status = tile.querySelector('small');
    if (status) status.textContent = live ? 'Live' : enabled ? 'On' : 'Off';
  }
}

/**
 * Wide artwork (video thumbnails) fills the stage; square artwork (covers) sits beside the title; tall artwork
 * (movie, show, and anime posters) stands uncropped beside the title.
 */
function artworkShape(activityType = '', assumed = '') {
  const { naturalWidth: width, naturalHeight: height } = artEl;
  if (width && height) {
    if (width >= height * 1.25) return 'wide';
    return height >= width * 1.2 ? 'poster' : 'square';
  }
  // Until the image reports its size, music is assumed to be a cover.
  return assumed || (activityType === 'listening' ? 'square' : 'wide');
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, '0');
  return total >= 3600 ? `${Math.floor(total / 3600)}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

/** Show media position the way Discord's progress bar will; hidden for live or untimed activity. */
function renderProgress(track, active, playing) {
  const row = document.getElementById('presence-progress');
  const playback = track?.playback || {};
  const position = Number(playback.position ?? track?.position) || 0;
  const duration = Number(playback.duration ?? track?.duration) || 0;
  const timed = active && duration > 0 && position <= duration && !(playback.live ?? track?.live) && !playback.elapsed;
  row.hidden = !timed;
  if (!timed) return;
  row.classList.toggle('is-paused', !playing);
  const bar = document.getElementById('progress-bar');
  bar.max = duration;
  bar.value = position;
  document.getElementById('progress-elapsed').textContent = formatClock(position);
  document.getElementById('progress-total').textContent = formatClock(duration);
}

function renderInstalledActivitySettings(openActivityId = '') {
  const container = document.getElementById('activity-settings');
  const section = document.getElementById('activity-settings-section');
  const openIds = new Set([...container.querySelectorAll('.service-settings-card[open]')]
    .map((card) => card.dataset.activityId));
  if (openActivityId) openIds.add(openActivityId);
  container.replaceChildren();
  section.hidden = installedActivities.length === 0;

  const template = document.getElementById('service-settings-template');
  for (const activity of installedActivities) {
    const card = template.content.firstElementChild.cloneNode(true);
    card.classList.add('activity-settings-card');
    card.dataset.activityId = activity.id;
    card.open = openIds.has(activity.id);
    setSafeIcon(card.querySelector('.service-summary-icon img'), activity.icon);
    card.querySelector('.setting-copy strong').textContent = activity.name;
    card.querySelector('.setting-copy small').textContent = activity.description ||
      (activity.matches?.length ? activity.matches.join(', ') : 'Installed Activity');
    card.classList.toggle('is-disabled', !activity.enabled);

    const master = card.querySelector('.service-master input');
    master.checked = activity.enabled === true;
    master.dataset.activityId = activity.id;
    master.dataset.activityEnabled = activity.id;
    master.setAttribute('aria-label', `Enable ${activity.name}`);
    master.addEventListener('click', (event) => event.stopPropagation());

    // The same panel the Library shows. Its changes reach the form's change listener.
    card.querySelector('.service-options').replaceChildren(renderActivityOptions({ document, activity, sites: {
      api: globalThis.browser || globalThis.chrome, sendMessage: activityMessage, currentTab: currentActivityTab,
      onChanged: () => refreshInstalledActivities(activity.id),
    } }));
    container.append(card);
  }
}

async function activityMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || 'Could not update the Activity.');
  return response.result;
}

async function refreshInstalledActivities(openActivityId = '') {
  await currentActivityTabReady;
  const priorityRevision = priorityEditor.revision;
  const state = await activityMessage({ type: 'ACTIVITY_LIBRARY_STATE' });
  installedActivities = Array.isArray(state?.installed) ? state.installed : [];
  priorityEditor.update(state, priorityRevision);
  {
    const stored = await chrome.storage.local.get(FIREFOX_ONBOARDING_KEY).catch(() => ({}));
    const needsPermission = state.userScriptsPermission !== true;
    document.getElementById('firefox-setup-card').hidden = !needsPermission && stored[FIREFOX_ONBOARDING_KEY]?.completed === true;
    document.getElementById('firefox-setup-help').hidden = false;
    document.getElementById('firefox-setup-label').textContent = needsPermission ? 'Set up ChudPresence' : 'Continue setup';
    document.getElementById('firefox-setup-copy').textContent = needsPermission
      ? 'Enable Activities to add YouTube and start detecting playback.'
      : 'Try an Activity, then connect Discord when you’re ready.';
  }
  renderInstalledActivityTiles();
  renderInstalledActivitySettings(openActivityId);
  updatesNotice.update(installedActivities);
  if (lastState) renderDashboard(lastState);
  return installedActivities;
}

async function showActivitySettings(id) {
  showView('settings');
  try {
    await refreshInstalledActivities(id);
  } catch (error) {
    setSaveFeedback('error', error.message || 'Could not refresh installed Activities.');
  }
  const card = [...document.querySelectorAll('#activity-settings .service-settings-card')]
    .find((item) => item.dataset.activityId === id);
  if (card) {
    card.open = true;
    card.querySelector('summary')?.focus();
    card.scrollIntoView?.({ block: 'nearest' });
  }
}

function showView(view) {
  for (const [name, panel, tab] of [['activity', activityView, activityTab], ['settings', settingsView, settingsTab], ['link', linkView, linkTab]]) {
    panel.hidden = view !== name;
    tab.classList.toggle('is-active', view === name);
    tab.setAttribute('aria-pressed', String(view === name));
    if (view === name) panel.scrollTop = 0;
  }
  document.body.dataset.view = view;
}

function renderForm(settings) {
  const normalized = normalizeSettings(settings);
  for (const [key, value] of Object.entries(normalized)) {
    const input = form.elements.namedItem(key);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = value;
    else input.value = value;
  }
  formHasLoaded = true;
}

function readForm() {
  const settings = {};
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    const input = form.elements.namedItem(key);
    settings[key] = typeof fallback === 'boolean' ? Boolean(input?.checked) : String(input?.value || '').trim();
  }
  return settings;
}

/** Saved Discord accounts as the worker reports them. Tokens never reach the popup. */
function savedAccounts(delivery, authenticated) {
  const accounts = Array.isArray(delivery.accounts)
    ? delivery.accounts.filter(account => typeof account?.id === 'string' && account.id)
      .map(account => ({
        id: account.id,
        username: String(account.username || 'Discord account'),
        active: account.active === true,
        reconnectRequired: account.reconnectRequired === true,
        refreshError: account.refreshError || '',
        avatarUrl: typeof account.avatarUrl === 'string' && account.avatarUrl.startsWith('https://cdn.discordapp.com/avatars/')
          ? account.avatarUrl : '',
      }))
    : [];
  // A worker from before saved accounts reports only the connected user.
  if (!accounts.length && authenticated) {
    return [{ id: '', username: delivery.user?.username || 'Discord account', active: true }];
  }
  return accounts;
}

function setButtonText(button, text) {
  const textNode = button.querySelector('span');
  if (textNode) textNode.textContent = text;
  else button.textContent = text;
}

/** The Discord profile picture over a coloured initial, which stays if the picture is missing or fails. */
function accountAvatar(account) {
  const avatar = document.createElement('i');
  let hash = 0;
  for (const character of account.id || account.username) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  avatar.className = `account-avatar tone-${hash % 6}`;
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = [...account.username.trim()][0]?.toLocaleUpperCase() || '?';
  if (account.avatarUrl && !failedAvatars.has(account.avatarUrl)) {
    const image = document.createElement('img');
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    image.decoding = 'async';
    image.addEventListener('error', () => {
      failedAvatars.add(account.avatarUrl);
      image.remove();
      avatar.classList.remove('has-image');
    });
    image.src = account.avatarUrl;
    avatar.classList.add('has-image');
    avatar.append(image);
  }
  return avatar;
}

function accountRow(account) {
  const item = document.createElement('li');
  const option = document.createElement('button');
  option.type = 'button';
  option.className = 'account-option';
  option.dataset.accountId = account.id;
  if (account.reconnectRequired) option.dataset.reconnect = 'true';
  else if (account.active) option.setAttribute('aria-current', 'true');
  else option.dataset.accountSwitch = account.id;
  option.setAttribute('aria-label', account.reconnectRequired ? `Reconnect ${account.username}`
    : account.active ? `${account.username}, sharing now` : `Switch to ${account.username}`);
  option.disabled = accountBusy;
  const name = document.createElement('span');
  name.className = 'account-name';
  name.textContent = account.username;
  const state = document.createElement('span');
  state.className = 'account-state';
  state.textContent = account.reconnectRequired ? 'Reconnect' : account.active ? 'Active' : 'Switch';
  option.append(accountAvatar(account), name, state);
  item.append(option);
  return item;
}

/** Experimental mirroring: what a non-active account is doing, from the worker's mirror status. */
function mirrorStateText(mirrorState) {
  switch (mirrorState?.state) {
    case 'link': return ['Sharing through ChudPresence Link', 'is-mirrored'];
    case 'active': return ['Also sharing', 'is-mirrored'];
    case 'pending': return ['Starting to share…', 'is-mirrored'];
    case 'rate-limited': return ['Waiting for Discord to allow updates', 'is-warning'];
    case 'error': return [`Couldn't share${mirrorState.message ? `: ${mirrorState.message}` : ''}`, 'is-warning'];
    case 'clearing': return ['Clearing shared activity…', ''];
    default: return ['Saved', ''];
  }
}

function settingsAccountRow(account, mirrorState) {
  const item = document.createElement('li');
  item.className = 'settings-account';
  item.dataset.accountId = account.id;
  const copy = document.createElement('span');
  copy.className = 'setting-copy';
  const name = document.createElement('strong');
  name.textContent = account.username;
  const state = document.createElement('small');
  const [mirrorText, mirrorClass] = account.reconnectRequired ? ['Reconnect required', 'is-warning']
    : account.refreshError ? [`Renewal delayed (${account.refreshError})`, 'is-warning']
    : account.active
    ? [mirrorState?.state === 'link' ? 'Active account · through ChudPresence Link' : 'Active account', '']
    : mirrorStateText(mirrorState);
  state.textContent = mirrorText;
  state.title = mirrorText;
  if (mirrorClass) state.classList.add(mirrorClass);
  state.classList.toggle('is-active', account.active && !mirrorClass);
  copy.append(name, state);
  item.append(accountAvatar(account), copy);
  if (!account.active || account.reconnectRequired) {
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'small-action';
    use.dataset.action = 'use';
    if (account.reconnectRequired) use.dataset.reconnect = 'true';
    else use.dataset.accountSwitch = account.id;
    use.textContent = account.reconnectRequired ? 'Reconnect' : 'Use';
    use.setAttribute('aria-label', `${use.textContent} ${account.username}`);
    use.disabled = accountBusy;
    item.append(use);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'text-button account-remove';
  remove.dataset.accountRemove = account.id;
  remove.dataset.accountActive = String(account.active);
  remove.textContent = 'Remove';
  remove.setAttribute('aria-label', `Remove ${account.username} from ChudPresence`);
  remove.disabled = accountBusy;
  item.append(remove);
  return item;
}

// Chromium arms a browser-close deletion for each sharing account, as for the
// active one; nothing runs after a crash. Firefox has no such backup: it clears
// every account as the sharing page is about to close, which a forced quit skips.
function mirrorCloseNote(sharing) {
  if (isFirefox) return 'Closing Firefox clears them too, unless it crashes or is forced to quit.';
  if (sharing.some(account => account.backup !== true)) {
    return 'If the browser closes, some may keep the last activity until Discord expires it.';
  }
  return 'Closing the browser clears them too, except after a crash.';
}

// linkIds: accounts ChudPresence Link publishes to through local Discord. With
// an older Link (handoff false), local publishing pauses every other account.
function mirrorSummary(accounts, active, mirror, local, handoff, linkIds) {
  if (accounts.length < 2) return 'Add another Discord account to use this.';
  if (!mirror.enabled) return 'Share your activity on every saved account, not just the active one.';
  if ((local && !handoff) || mirror.suspended) return 'Paused while ChudPresence Link publishes through local Discord.';
  if (!active) return 'Choose an active account to start sharing on all of them.';
  const sharing = (Array.isArray(mirror.accounts) ? mirror.accounts : [])
    .filter(account => account?.state === 'active' && !linkIds.has(account.id));
  const throughLink = accounts.filter(account => !account.active && linkIds.has(account.id)).length;
  const note = sharing.length ? ` ${mirrorCloseNote(sharing)}` : '';
  const total = sharing.length + throughLink;
  const linkNote = throughLink ? ` ${throughLink === total ? 'All' : throughLink} through ChudPresence Link.` : '';
  return total
    ? `Also sharing on ${total} other account${total === 1 ? '' : 's'}.${linkNote}${note}`
    : `Your other accounts share when there is activity.${note || ` ${mirrorCloseNote(sharing)}`}`;
}

/** Accounts ChudPresence Link publishes to now, from the worker's Link status. */
function linkAccountIds(delivery) {
  const link = delivery?.link;
  if (link?.transport !== 'local' || !Array.isArray(link.accounts)) return new Set();
  return new Set(link.accounts.filter(account => typeof account?.id === 'string' && account.state !== 'blocked').map(account => account.id));
}

function setAccountMenuOpen(open) {
  discordAccountMenu.hidden = !open;
  if (discordAction.dataset.action === 'accounts') discordAction.setAttribute('aria-expanded', String(open));
}

function renderDiscord(delivery = {}) {
  lastDelivery = delivery;
  const authenticated = (delivery.headlessAuthenticated ?? delivery.authenticated) === true;
  const local = delivery.link?.transport === 'local';
  const accounts = savedAccounts(delivery, authenticated);
  const active = accounts.find(account => account.active) || null;
  const mirror = delivery.mirror && typeof delivery.mirror === 'object' ? delivery.mirror : {};
  const handoff = local && delivery.link?.accountHandoff === true;
  const linkIds = linkAccountIds(delivery);
  const mirrorStates = new Map((Array.isArray(mirror.accounts) ? mirror.accounts : [])
    .filter(state => typeof state?.id === 'string')
    .map(state => [state.id, mirror.enabled ? { state: String(state.state || ''), message: String(state.message || '') } : null]));
  for (const id of linkIds) mirrorStates.set(id, { state: 'link', message: '' });
  publishAllRow.hidden = accounts.length === 0;
  publishAllSummary.textContent = mirrorSummary(accounts, active, mirror, local, handoff, linkIds);
  // Rebuild account elements only on change, so the once-a-second refresh keeps
  // focus and hover and does not reload profile pictures.
  const signature = JSON.stringify([accounts, accountBusy, local, [...mirrorStates]]);
  const accountsChanged = signature !== renderedAccounts;
  renderedAccounts = signature;

  if (accounts.length) {
    // The chip names the publishing account and opens the account switcher.
    discordAction.dataset.action = 'accounts';
    discordAction.dataset.state = active && !active.reconnectRequired ? 'active' : 'choose';
    if (accountsChanged) {
      const label = document.createElement('span');
      label.textContent = active?.reconnectRequired ? 'Reconnect' : active ? active.username : 'Choose account';
      discordAction.replaceChildren(...(active ? [accountAvatar(active)] : []), label);
    }
    discordAction.setAttribute('aria-label', active
      ? `Discord account: ${active.username}. Switch or add accounts.` : 'Choose a saved Discord account');
    discordAction.setAttribute('aria-expanded', String(!discordAccountMenu.hidden));
  } else {
    discordAction.dataset.action = 'connect';
    delete discordAction.dataset.state;
    if (accountsChanged) {
      const label = document.createElement('span');
      label.textContent = local ? 'Connect fallback' : 'Connect';
      discordAction.replaceChildren(label);
    }
    discordAction.removeAttribute('aria-label');
    discordAction.removeAttribute('aria-expanded');
    discordAccountMenu.hidden = true;
  }
  settingsDiscordAction.dataset.action = accounts.length ? 'add' : 'connect';
  setButtonText(settingsDiscordAction, accounts.length ? 'Add account' : local ? 'Connect fallback' : 'Connect');
  discordDisconnect.hidden = !active;
  discordDisconnect.textContent = local ? 'Disconnect fallback' : 'Disconnect';
  if (active) discordDisconnect.setAttribute('aria-label', `Disconnect ${active.username}`);
  for (const button of [discordAction, settingsDiscordAction, discordAddAccount, discordDisconnect]) button.disabled = accountBusy;

  document.getElementById('discord-title').textContent = local ? 'Local Discord connected'
    : active?.reconnectRequired ? 'Reconnect Discord'
    : authenticated ? 'Discord connected' : accounts.length ? 'Choose a Discord account' : 'Connect Discord';
  discordStatus.textContent = accountBusy ? discordStatus.textContent
    : active?.reconnectRequired ? `${active.username} · Reconnect required`
    : handoff && active ? `Sharing as ${active.username}${linkIds.has(active.id) ? ' through ChudPresence Link' : ''}`
    : local ? `Using ChudPresence Link${active ? ` · fallback ${active.username}` : ''}`
      : active ? `Sharing as ${active.username}` : accounts.length ? 'No account selected' : 'Not connected';
  document.getElementById('discord-dot').classList.toggle('on', delivery.available === true);

  const notice = accountError || delivery.notice || '';
  for (const element of accountNotices) {
    element.textContent = notice;
    element.hidden = !notice;
    element.classList.toggle('is-error', Boolean(accountError));
  }

  if (!accountsChanged) return;
  discordAccountList.replaceChildren(...accounts.map(accountRow));
  settingsAccountList.replaceChildren(...accounts.map(account => settingsAccountRow(account, mirrorStates.get(account.id))));
  settingsAccountList.hidden = accounts.length === 0;
}

function renderDashboard(state) {
  lastState = state;
  const settings = normalizeSettings(state.settings);
  const track = state.track;
  const source = sourceName(track);
  const enabled = settings.enabled !== false;
  const title = track?.media?.title || track?.title || '';
  const playing = track?.playback ? track.playback.state === 'playing' : Boolean(track?.playing);
  const artist = track?.media?.artist || track?.media?.creator || track?.media?.series ||
    track?.artist || track?.album || '';
  const reportedArtwork = typeof track?.artwork === 'string' ? track.artwork : track?.artwork?.large || '';
  // A report without artwork reaches Discord with the Activity's logo, so the
  // preview shows that logo too. Logos are square.
  const logoArtwork = reportedArtwork ? '' : state.finalPresenceIntent?.assets?.largeImage || '';
  const shownArtwork = reportedArtwork || logoArtwork;
  const artwork = shownArtwork === failedArtwork ? '' : shownArtwork;
  const active = enabled && Boolean(title);
  const music = Boolean(title) && isMusicTrack(state);
  const album = music ? albumText(track, title, artist || source) : '';

  document.body.dataset.enabled = String(enabled);
  document.getElementById('brand-status').textContent = !enabled ? 'Activity paused' : active ? `${source} active` : 'Ready to share';
  // On air: sharing through Discord. Preview: detecting locally with no Discord connection yet.
  const air = !enabled ? 'off' : state.delivery?.available === true ? 'on' : 'preview';
  document.body.dataset.air = air;
  quickEnabled.checked = enabled;
  document.getElementById('quick-enabled-label').textContent = { off: 'Off air', on: 'On air', preview: 'Preview' }[air];
  setSafeIcon(activeServiceIcon, sourceIcon(track));
  presenceState.classList.toggle('active', active);
  presenceState.replaceChildren(document.createElement('i'), active ? 'Active' : enabled ? 'Waiting' : 'Paused');

  if (title) {
    kickerEl.textContent = playing ? `Now playing · ${source}` : `Paused · ${source}`;
    titleEl.textContent = title;
    artistEl.textContent = artist || source;
    if (artwork) {
      if (artEl.getAttribute('src') !== artwork) {
        artEl.src = artwork;
        artGlow.src = artwork;
      }
      stage.dataset.art = artworkShape(state.finalPresenceIntent?.type, logoArtwork ? 'square' : '');
      artEl.hidden = false;
      artGlow.hidden = !enabled;
      artFallback.hidden = true;
    } else {
      artEl.hidden = true;
      artGlow.hidden = true;
      artFallback.hidden = false;
    }
  } else {
    kickerEl.textContent = enabled ? 'Nothing playing' : 'Activity sharing paused';
    titleEl.textContent = enabled ? 'Open a supported streaming site' : 'ChudPresence is turned off';
    artistEl.textContent = enabled ? 'Your activity preview will appear here.' : 'Enable it in Settings when you are ready.';
    artEl.removeAttribute('src');
    artGlow.removeAttribute('src');
    artEl.hidden = true;
    artGlow.hidden = true;
    artFallback.hidden = false;
  }
  albumEl.textContent = album;
  albumEl.title = album;
  albumLine.hidden = !album;
  stage.dataset.media = music ? 'music' : 'other';
  renderProgress(track, active, playing);
  renderLiveActivityTile(active ? track?.activityId : '');

  const showPauseMark = showYouTubeMusicPauseMark(track, title);
  document.getElementById('pause-mark').hidden = !showPauseMark;
  document.getElementById('service-mark').hidden = showPauseMark || !title;
  stage.dataset.state = active ? playing ? 'active' : 'held' : enabled ? 'waiting' : 'paused';
  if (!title || !artwork) stage.dataset.art = title ? 'missing' : 'none';

  titleEl.title = titleEl.textContent;
  artistEl.title = artistEl.textContent;
  // Keep an account change's progress text until it finishes.
  if (!accountBusy) {
    const mirror = state.delivery?.mirror;
    // Other saved accounts sharing now, directly or through ChudPresence Link.
    const linkIds = linkAccountIds(state.delivery);
    const others = savedAccounts(state.delivery || {}, true).filter(account => !account.active);
    const mirrored = others.filter(account => linkIds.has(account.id) || (mirror?.enabled === true && Array.isArray(mirror.accounts) &&
      mirror.accounts.some(entry => entry?.id === account.id && entry.state === 'active'))).length;
    hintEl.textContent = (state.delivery?.message || (state.delivery?.authenticated ? 'Ready to share activity.' : 'Share what you are watching or listening to.')) +
      (mirrored ? ` Also on ${mirrored} other account${mirrored === 1 ? '' : 's'}.` : '');
  }
  renderDiscord(state.delivery);
  if (state.delivery?.link) linkPanel.render(state.delivery.link);
  renderLocalDiagnostics(state);
  if (!formHasLoaded) renderForm(settings);
}

function diagnosticSummary(value) {
  if (!value) return 'None';
  if (typeof value === 'string') return value;
  const time = value.timestamp ? new Date(value.timestamp).toLocaleTimeString() : '';
  const label = value.title || value.reason || value.state || value.source || value.kind || 'Recorded';
  return time ? `${label} · ${time}` : label;
}

function renderLocalDiagnostics(state) {
  const diagnostics = state.activityDiagnostics || {};
  const intent = state.finalPresenceIntent;
  document.getElementById('local-visibility').textContent = diagnostics.visibility || 'Unknown';
  document.getElementById('local-playback').textContent = diagnostics.playbackState ||
    state.track?.playback?.state || (state.track?.playing ? 'playing' : state.track?.title ? 'paused' : 'No report');
  document.getElementById('local-last-report').textContent = diagnosticSummary(diagnostics.lastReport);
  document.getElementById('local-last-clear').textContent = diagnosticSummary(diagnostics.lastClear);
  document.getElementById('local-presence-intent').textContent = intent
    ? `${intent.details || intent.name || 'Activity'}${intent.state ? ` · ${intent.state}` : ''}`
    : 'Nothing selected';
  const cleanup = state.delivery?.shutdownCleanup || {};
  const backup = {
    deferred: 'Armed (deferred + exit fallback)',
    'exit-fallback': 'Armed (exit fallback only)',
    unavailable: 'Unavailable',
  }[cleanup.state] || 'Not armed';
  document.getElementById('discord-cleanup-backup').textContent = cleanup.reason
    ? `${backup} · ${cleanup.reason}` : backup;
  const lastClear = state.delivery?.lastCleanupAttempt;
  document.getElementById('discord-cleanup-last').textContent = lastClear
    ? diagnosticSummary({
      ...lastClear,
      title: `${lastClear.source === 'document' ? 'Document exit' : 'Worker'}: ${lastClear.state}${lastClear.httpStatus ? ` (HTTP ${lastClear.httpStatus})` : ''}`,
    }) : 'None';
}

async function refresh() {
  const priorityRevision = priorityEditor.revision;
  try {
    const state = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (state?.ok === false) throw new Error(state.error || 'Could not load current presence state.');
    if (state) {
      renderDashboard(state.result || state);
      priorityEditor.update(state.result || state, priorityRevision);
    }
  } catch {
    hintEl.textContent = 'Reload the extension if this panel stays empty.';
  }
}

function setSaveFeedback(kind, message) {
  clearTimeout(saveTimer);
  saveStatus.textContent = message;
  saveStatus.classList.toggle('saved', kind === 'saved');
  saveStatus.classList.toggle('error', kind === 'error');
  if (kind === 'saved') {
    saveTimer = setTimeout(() => {
      saveStatus.textContent = 'Saved locally';
      saveStatus.classList.remove('saved');
    }, 1400);
  }
}

/** `key` is `enabled` for the card's switch, or an option key such as `preference:showPaused`. */
function restoreActivityControl(id, key, fallbackValue) {
  const input = [...document.querySelectorAll('#activity-settings input, #activity-settings select')]
    .find((control) => control.dataset.activityId === id &&
      (key === 'enabled' ? control.dataset.activityEnabled === id : activityOptionKey(control) === key));
  if (!input) return;
  if (key === 'enabled') input.checked = Boolean(fallbackValue);
  else writeActivityOption(input, fallbackValue);
  input.disabled = false;
}

/** Save a built-in presence option or one of the Activity's own settings. */
async function updateActivityOption(input) {
  const option = readActivityOption(input);
  if (!option) return;
  const { activityId, value } = option;
  const key = activityOptionKey(option);
  const previous = activityOptionValue(installedActivity(activityId), option);
  input.disabled = true;
  try {
    await activityMessage(activityOptionMessage(option));
  } catch (error) {
    const refreshed = await refreshInstalledActivities(activityId).then(() => true, () => false);
    const current = refreshed ? installedActivity(activityId) : null;
    restoreActivityControl(activityId, key, current ? activityOptionValue(current, option) : previous);
    await refresh();
    setSaveFeedback('error', error.message || 'Could not save this setting.');
    return;
  }

  let refreshError = null;
  try {
    await refreshInstalledActivities(activityId);
  } catch (error) {
    refreshError = error;
    restoreActivityControl(activityId, key, value);
  }
  await refresh();
  if (refreshError) setSaveFeedback('error', `Saved, but Activity state could not refresh: ${refreshError.message}`);
  else setSaveFeedback('saved', 'Saved');
}

async function updateActivityEnabled(input) {
  const id = input.dataset.activityEnabled;
  const enabled = input.checked;
  const previous = installedActivity(id)?.enabled === true;
  input.disabled = true;
  try {
    await activityMessage({ type: 'ACTIVITY_SET_ENABLED', id, enabled });
  } catch (error) {
    const refreshed = await refreshInstalledActivities(id).then(() => true, () => false);
    const current = refreshed ? installedActivity(id) : null;
    restoreActivityControl(id, 'enabled', current ? current.enabled === true : previous);
    await refresh();
    setSaveFeedback('error', error.message || 'Could not update Activity.');
    return;
  }

  let refreshError = null;
  try {
    await refreshInstalledActivities(id);
  } catch (error) {
    refreshError = error;
    restoreActivityControl(id, 'enabled', enabled);
  }
  await refresh();
  if (refreshError) setSaveFeedback('error', `Saved, but Activity state could not refresh: ${refreshError.message}`);
  else setSaveFeedback('saved', 'Saved');
}

async function saveSettings() {
  clearTimeout(saveTimer);
  const settings = readForm();
  await chrome.storage.local.set(settings);
  document.body.dataset.enabled = String(settings.enabled);
  setSaveFeedback('saved', 'Saved');
}

/** Connect, switch, or remove a Discord account. One account change runs at a time. */
async function updateDiscordAccount(message, pendingText) {
  if (accountBusy) return;
  accountBusy = true;
  accountError = '';
  discordStatus.textContent = pendingText;
  hintEl.textContent = pendingText;
  renderDiscord(lastDelivery);
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.ok) throw new Error(result?.error || 'Could not update the Discord connection.');
    accountBusy = false;
    setAccountMenuOpen(false);
    renderDiscord({ ...(result.delivery || {}), authenticated: result.setup?.authenticated });
    await refresh();
  } catch (error) {
    accountBusy = false;
    accountError = error.message || 'Could not update the Discord connection.';
    hintEl.textContent = accountError;
    renderDiscord(lastDelivery);
  }
}

function connectDiscordAccount() {
  return updateDiscordAccount({ type: 'CONNECT_DISCORD' }, 'Waiting for Discord…');
}

function accountName(accountId) {
  return savedAccounts(lastDelivery, true).find(account => account.id === accountId)?.username || 'that account';
}

function switchDiscordAccount(accountId) {
  return updateDiscordAccount({ type: 'SWITCH_DISCORD_ACCOUNT', accountId }, `Switching to ${accountName(accountId)}…`);
}

function removeDiscordAccount(button) {
  const accountId = button.dataset.accountRemove;
  // Removing the active account is a disconnect: its presence is cleared first.
  if (button.dataset.accountActive === 'true' || !accountId) {
    return updateDiscordAccount({ type: 'DISCONNECT_DISCORD' }, 'Disconnecting…');
  }
  return updateDiscordAccount({ type: 'REMOVE_DISCORD_ACCOUNT', accountId }, `Removing ${accountName(accountId)}…`);
}

/** Account rows are rebuilt on change, so their buttons are handled by delegation. */
function handleAccountListClick(event) {
  const button = event.target?.closest?.('button');
  if (!button || button.disabled) return;
  if (button.dataset.reconnect) return connectDiscordAccount();
  if (button.dataset.accountSwitch) return switchDiscordAccount(button.dataset.accountSwitch);
  if ('accountRemove' in button.dataset) return removeDiscordAccount(button);
}

activityTab.addEventListener('click', () => showView('activity'));
linkTab.addEventListener('click', () => { showView('link'); void linkPanel.refresh(); });
document.getElementById('show-activity').addEventListener('click', () => showView('activity'));
settingsTab.addEventListener('click', () => {
  showView('settings');
  // Settings is not polled: pick up current account and mirror state on opening.
  void refresh();
  void siteSuggestionControl.refresh();
  refreshInstalledActivities().catch((error) => {
    setSaveFeedback('error', error.message || 'Could not refresh installed Activities.');
  });
});
document.getElementById('manage-services').addEventListener('click', () => {
  showView('settings');
  const firstService = document.querySelector('.service-settings-card');
  if (firstService) firstService.open = true;
  refreshInstalledActivities().catch((error) => {
    setSaveFeedback('error', error.message || 'Could not refresh installed Activities.');
  });
});

form.addEventListener('change', (event) => {
  if (event.target.dataset.activityEnabled) {
    return updateActivityEnabled(event.target);
  }
  if (activityOptionKey(event.target)) {
    return updateActivityOption(event.target);
  }
  if (!event.target.name) return;
  // Settings is not polled, so show the experimental toggle's effect right away;
  // the worker's mirror status replaces this on the next refresh.
  if (event.target.name === 'publishToAllAccounts') {
    renderDiscord({ ...lastDelivery, mirror: { ...(lastDelivery.mirror || {}), enabled: event.target.checked === true } });
  }
  return saveSettings().catch(() => {
    saveStatus.classList.remove('saved');
    saveStatus.textContent = 'Could not save';
  });
});

document.getElementById('reset').addEventListener('click', () => {
  renderForm(DEFAULT_SETTINGS);
  saveSettings().catch(() => { saveStatus.textContent = 'Could not restore defaults'; });
});

discordAction.addEventListener('click', () => {
  if (discordAction.dataset.action !== 'accounts') return connectDiscordAccount();
  accountError = '';
  setAccountMenuOpen(discordAccountMenu.hidden);
  renderDiscord(lastDelivery);
});
settingsDiscordAction.addEventListener('click', connectDiscordAccount);
discordAddAccount.addEventListener('click', connectDiscordAccount);
discordDisconnect.addEventListener('click', () => updateDiscordAccount({ type: 'DISCONNECT_DISCORD' }, 'Disconnecting…'));
discordAccountList.addEventListener('click', handleAccountListClick);
settingsAccountList.addEventListener('click', handleAccountListClick);
discordAccountMenu.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  setAccountMenuOpen(false);
  discordAction.focus();
});
artEl.addEventListener('error', () => {
  failedArtwork = artEl.getAttribute('src') || '';
  artEl.hidden = true;
  artGlow.hidden = true;
  artFallback.hidden = false;
  stage.dataset.art = 'missing';
});
artEl.addEventListener('load', () => {
  if (!artEl.hidden) stage.dataset.art = artworkShape();
});
artGlow.addEventListener('error', () => { artGlow.hidden = true; });
// The app bar switch mirrors the Enable ChudPresence setting and saves through the same form.
quickEnabled.addEventListener('change', () => {
  const input = form.elements.namedItem('enabled');
  if (!input || !formHasLoaded) { quickEnabled.checked = document.body.dataset.enabled !== 'false'; return; }
  input.checked = quickEnabled.checked;
  return saveSettings().then(refresh, () => {
    saveStatus.classList.remove('saved');
    saveStatus.textContent = 'Could not save';
    return refresh();
  });
});
activeServiceIcon.addEventListener('error', () => {
  if (activeServiceIcon.getAttribute('src') !== 'icons/icon32.png') activeServiceIcon.src = 'icons/icon32.png';
});

if (location.hash === '#settings') showView('settings');
if (location.hash === '#link') { showView('link'); void linkPanel.refresh(); }
refresh();
refreshInstalledActivities().catch(() => {});
void updatesNotice.refresh();
void siteSuggestionControl.refresh();
setInterval(() => {
  if (['activity', 'link'].includes(document.body.dataset.view)) refresh();
}, 1000);
setInterval(() => {
  if (document.body.dataset.view === 'link') void linkPanel.refresh();
}, 10000);

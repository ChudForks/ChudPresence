import { fetchCatalog, readCatalogCache } from './core/activity-repository.js';
import { availableActivityUpdates, updateReviewReason } from './core/activity-updates.js';

// The catalog access the Activity Library asks for. The popup only checks whether it is
// granted: opening a popup cannot prompt for it.
const CATALOG_ORIGINS = ['https://raw.githubusercontent.com/*', 'https://api.github.com/*'];
// The popup looks for new Activity versions at most this often. Opening the Library always does.
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const UPDATE_CHECKED_KEY = 'activityUpdateCheckedAt';
const SHOWN_ICONS = 3;

function nameList(names) {
  if (names.length <= 2) return names.join(' and ');
  if (names.length === 3) return `${names[0]}, ${names[1]}, and ${names[2]}`;
  return `${names[0]}, ${names[1]}, and ${names.length - 2} more`;
}

// Why one update waits for the Library, said to the person.
const REVIEW_TEXT = {
  access: 'changes what it can access',
  local: 'replaces your local copy',
  features: 'turns off a feature until ChudPresence updates',
};

// The Library's Updates tab, asking about each update left for review one at a time.
export const REVIEW_PAGE = 'activities.html?view=updates&review=1';

/**
 * The popup's notice that installed Activities have newer versions in the catalog. Update all
 * asks the worker to apply the updates that change nothing about an Activity's access, then
 * opens the Library's Updates tab, which asks about each of the others in turn and lists what
 * changes before updating. Browser permission prompts never open from the popup.
 */
export function createPopupUpdates({
  document, api, sendMessage, onUpdated = () => {},
  openReview = () => api.tabs?.create?.({ url: api.runtime?.getURL?.(REVIEW_PAGE) || REVIEW_PAGE }),
  readCache = readCatalogCache, fetchFresh = fetchCatalog, now = () => Date.now(),
}) {
  const card = document.getElementById('updates-card');
  const icons = document.getElementById('updates-icons');
  const title = document.getElementById('updates-title');
  const copy = document.getElementById('updates-copy');
  const review = document.getElementById('updates-review');
  const status = document.getElementById('updates-status');
  const updateAll = document.getElementById('updates-all');
  let catalog = null;
  let installed = null;
  let checking = null;
  let busy = false;
  // What the last Update all did, shown until the popup closes.
  let result = null;
  let renderedKey = '';

  function extensionVersion() {
    try { return api.runtime?.getManifest?.()?.version || '0.0.0'; } catch { return '0.0.0'; }
  }

  function updates() {
    const version = extensionVersion();
    return catalog && installed ? availableActivityUpdates(catalog, installed, version)
      .map((update) => ({ ...update, reason: updateReviewReason(update.record, update.entry, version) })) : [];
  }

  /** What the last Update all did: `done` for the updates applied, `problem` for what went wrong. */
  function outcome() {
    if (!result) return { done: '', problem: '' };
    if (result.error) return { done: '', problem: result.error };
    const updated = result.updated || [];
    const failed = result.failed || [];
    return {
      done: updated.length === 1 ? `Updated ${updated[0].name} to v${updated[0].version}.`
        : updated.length ? `Updated ${updated.length} Activities.` : '',
      problem: failed.length === 1 ? `Couldn't update ${failed[0].name}: ${failed[0].error}`
        : failed.length ? `Couldn't update ${nameList(failed.map(({ name }) => name))}. Try them again in the Library.` : '',
    };
  }

  function showIcons(records) {
    icons.replaceChildren(...records.slice(0, SHOWN_ICONS).map((record) => {
      const icon = document.createElement('img');
      icon.alt = '';
      icon.onerror = () => {
        icon.onerror = null;
        icon.src = 'icons/icon32.png';
      };
      icon.src = record.icon || 'icons/icon32.png';
      return icon;
    }));
  }

  function render() {
    const list = updates();
    const ready = list.filter(({ reason }) => !reason);
    const waiting = list.filter(({ reason }) => reason);
    const key = JSON.stringify([list.map(({ entry, record, reason }) => [entry.id, entry.version, record.name, record.icon, reason]),
      busy, result]);
    if (key === renderedKey) return list;
    renderedKey = key;
    card.hidden = !list.length && !result;
    if (card.hidden) return list;
    const { done, problem } = outcome();
    // With updates left, the card lists them and the status line says what Update all did.
    // With none left, the title and copy say it, and the status line keeps only a problem.
    status.textContent = list.length ? [done, problem].filter(Boolean).join(' ') : done ? problem : '';
    status.hidden = !status.textContent;
    status.classList.toggle('is-error', Boolean(problem));
    if (!list.length) {
      title.textContent = !done ? 'Activity updates did not finish'
        : result.updated.length === 1 ? `${result.updated[0].name} is up to date` : 'Activities are up to date';
      copy.textContent = done || problem;
      showIcons([]);
      review.hidden = true;
      updateAll.hidden = true;
      return list;
    }
    const names = list.map(({ record }) => record.name);
    title.textContent = list.length === 1 ? `${names[0]} has an update` : `${list.length} Activity updates`;
    copy.textContent = list.length === 1
      ? `Version ${list[0].entry.version} ${list[0].reason ? REVIEW_TEXT[list[0].reason] : 'is ready'}`
      : ready.length ? nameList(names) : `${nameList(names)} need review`;
    showIcons(list.map(({ record }) => record));
    // Some can update here and some wait for the Library: name the ones that wait.
    review.hidden = !(waiting.length && ready.length);
    review.textContent = review.hidden ? '' : `${nameList(waiting.map(({ record }) => record.name))} ${waiting.length === 1 ? 'needs' : 'need'} review`;
    review.title = review.hidden ? '' : 'Review them one at a time in the Activity Library';
    updateAll.hidden = false;
    updateAll.disabled = busy;
    updateAll.textContent = busy ? 'Updating…' : list.length === 1 ? 'Update' : 'Update all';
    updateAll.setAttribute('aria-label', busy ? `Updating ${nameList(ready.map(({ record }) => record.name))}`
      : !ready.length ? `Review ${nameList(names)} in the Activity Library`
        : waiting.length ? `Update ${nameList(ready.map(({ record }) => record.name))}, then review the rest in the Activity Library`
          : `Update ${nameList(names)}`);
    return list;
  }

  async function check() {
    const cached = await readCache().catch(() => ({ catalog: null, fetchedAt: 0 }));
    catalog = cached.catalog || null;
    render();
    const stored = await Promise.resolve(api.storage?.local?.get?.(UPDATE_CHECKED_KEY)).catch(() => null);
    const lastCheck = Math.max(Number(cached.fetchedAt) || 0, Number(stored?.[UPDATE_CHECKED_KEY]) || 0);
    if (now() - lastCheck < UPDATE_CHECK_INTERVAL_MS) return;
    const allowed = await Promise.resolve(api.permissions?.contains?.({ origins: CATALOG_ORIGINS })).catch(() => false);
    if (allowed !== true) return;
    // Recorded before the request, so a failing check is not retried each time the popup opens.
    await Promise.resolve(api.storage?.local?.set?.({ [UPDATE_CHECKED_KEY]: now() })).catch(() => {});
    const fresh = await fetchFresh({ force: true }).catch(() => null);
    if (fresh?.catalog) {
      catalog = fresh.catalog;
      render();
    }
  }

  /**
   * Update all: the worker applies what needs no review, then the Library opens for the rest.
   * When something failed, the popup stays open to say so, and the review line still opens the
   * Library.
   */
  async function applyUpdates() {
    if (busy) return;
    const list = updates();
    const ready = list.filter(({ reason }) => !reason);
    const waiting = list.filter(({ reason }) => reason);
    if (!ready.length) {
      if (waiting.length) openReview();
      return;
    }
    busy = true;
    result = null;
    const hadFocus = document.activeElement === updateAll;
    render();
    try {
      result = await sendMessage({ type: 'ACTIVITY_UPDATE_ALL',
        updates: ready.map(({ entry }) => ({ id: entry.id, version: entry.version })) });
    } catch (error) {
      result = { error: error?.message || 'Could not update Activities.', updated: [], failed: [] };
    }
    busy = false;
    await Promise.resolve(onUpdated()).catch(() => {});
    render();
    if (waiting.length && !result.error && !result.failed?.length) {
      openReview();
      return;
    }
    // The button goes away once nothing is left for it; keep focus on the card.
    if (hadFocus && updateAll.hidden) card.focus?.();
  }

  updateAll.addEventListener('click', () => { void applyUpdates(); });

  return {
    /** Show updates for the installed Activities the popup has just read. */
    update(next) {
      installed = Array.isArray(next) ? next : [];
      return render();
    },
    /** Read the cached catalog, and refresh it from GitHub when it is old and catalog access is granted. */
    refresh() {
      checking ??= check().finally(() => { checking = null; });
      return checking;
    },
    /** Apply every update that needs no review, then open the Library for the rest. */
    updateAll: applyUpdates,
  };
}

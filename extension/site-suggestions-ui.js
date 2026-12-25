// Turning Activity suggestions on and off from an extension page. The popup's
// Settings and the setup guide share this; the background owns the mode itself
// (core/site-suggestions.js).
import { SITE_SUGGESTION_ORIGINS } from './core/site-suggestions.js';

/**
 * Ask the browser for access to all websites, then turn suggestions on. Call it
 * straight from a click: nothing is awaited before the browser's request.
 */
export async function enableSiteSuggestions({ api, send }) {
  // The browser may close the popup while its request is open. Record the
  // turn-on first so the background can finish it when access is granted.
  let remembered;
  try { remembered = Promise.resolve(send({ type: 'SITE_SUGGESTIONS_PENDING' })).catch(() => {}); }
  catch { remembered = Promise.resolve(); }
  let granted = false;
  try { granted = await api.permissions.request({ origins: [...SITE_SUGGESTION_ORIGINS] }); }
  catch { granted = false; }
  await remembered;
  if (!granted) {
    await Promise.resolve(send({ type: 'SITE_SUGGESTIONS_PENDING', cancel: true })).catch(() => {});
    return { declined: true };
  }
  return send({ type: 'SITE_SUGGESTIONS_SET', enabled: true });
}

/** Ask the browser to give installed Activities back their own website access. */
export async function restoreActivityAccess({ api, origins }) {
  if (!Array.isArray(origins) || !origins.length) return true;
  try { return await api.permissions.request({ origins: [...origins] }); } catch { return false; }
}

/**
 * Turn suggestions off. The background removes access to all websites. An
 * Activity added while that access was on may have had no access of its own,
 * so ask for it back while this click still counts as one.
 */
export async function disableSiteSuggestions({ api, send }) {
  const state = await send({ type: 'SITE_SUGGESTIONS_SET', enabled: false });
  if (!state?.missingOrigins?.length) return state;
  if (!await restoreActivityAccess({ api, origins: state.missingOrigins })) return state;
  return { ...await send({ type: 'SITE_SUGGESTIONS_STATE' }).catch(() => state), restored: true };
}

function listNames(names) {
  if (names.length <= 1) return names.join('');
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
}

/** What to tell someone about Activities left without website access, or ''. */
export function missingAccessMessage(state) {
  const names = (state?.accessMissing || []).map((item) => item.name).filter(Boolean);
  if (!names.length) return '';
  return `${listNames(names)} ${names.length === 1 ? 'needs' : 'need'} website access again to keep working. Choose Restore access to allow it.`;
}

/**
 * Wire a suggestions switch (a checkbox) or button and its helpers. Elements
 * other than `toggle` are optional.
 */
export function createSiteSuggestionControl({ api, send, toggle, status, notice, restore, unhide, onState = () => {} }) {
  const isCheckbox = toggle.type === 'checkbox';
  let state = null;
  let busy = false;
  let message = '';
  let tone = '';

  function say(text = '', kind = '') {
    message = text;
    tone = kind;
  }

  function render() {
    const enabled = state?.enabled === true;
    if (isCheckbox) toggle.checked = enabled;
    else toggle.textContent = busy ? (enabled ? 'Turning off…' : 'Waiting for your browser…')
      : enabled ? 'Turn off suggestions' : 'Turn on suggestions';
    toggle.disabled = busy || !state;
    toggle.setAttribute?.('aria-busy', String(busy));
    if (status) {
      status.textContent = !state ? 'Checking suggestions…'
        : enabled ? state.catalogReady ? 'On · Sites you visit are checked against the Activity catalog, on this device.'
          : 'On · Getting the list of supported sites from the Activity catalog…'
          : 'Off · No websites are checked.';
    }
    const missing = missingAccessMessage(state);
    if (notice) {
      const text = message || missing;
      notice.textContent = text;
      notice.hidden = !text;
      if (notice.dataset) notice.dataset.tone = message ? tone : 'warning';
    }
    if (restore) {
      restore.hidden = !state?.missingOrigins?.length;
      restore.disabled = busy;
    }
    if (unhide) {
      const count = state?.hiddenSites?.length || 0;
      unhide.hidden = !count;
      unhide.disabled = busy;
      unhide.textContent = `Show suggestions again on ${count} hidden site${count === 1 ? '' : 's'}`;
    }
    onState(state);
  }

  async function refresh() {
    try {
      state = await send({ type: 'SITE_SUGGESTIONS_STATE' });
    } catch (error) {
      state = null;
      say(`Could not check Activity suggestions. ${error.message || ''}`.trim(), 'error');
    }
    render();
    return state;
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    say();
    render();
    try {
      await operation();
    } catch (error) {
      say(error.message || 'Could not update Activity suggestions.', 'error');
    } finally {
      busy = false;
      render();
    }
  }

  async function change() {
    const want = isCheckbox ? toggle.checked === true : state?.enabled !== true;
    await run(async () => {
      if (want) {
        const result = await enableSiteSuggestions({ api, send });
        if (result?.declined) {
          say('Suggestions stay off: your browser didn’t grant access to all websites.', 'error');
          await refresh();
          return;
        }
        state = result;
        say('Suggestions are on. When a site you visit has an Activity, ChudPresence offers to add it.', 'success');
      } else {
        const result = await disableSiteSuggestions({ api, send });
        state = result;
        say(result?.missingOrigins?.length ? '' : result?.restored
          ? 'Suggestions are off. Access to all websites was removed, and your Activities kept their own sites.'
          : 'Suggestions are off, and access to all websites was removed.', 'success');
      }
    });
  }

  toggle.addEventListener(isCheckbox ? 'change' : 'click', change);
  restore?.addEventListener('click', () => run(async () => {
    const granted = await restoreActivityAccess({ api, origins: state?.missingOrigins || [] });
    state = await send({ type: 'SITE_SUGGESTIONS_STATE' });
    if (!granted) say('Website access wasn’t granted. Those Activities stay paused until you allow it.', 'error');
    else say('Website access restored.', 'success');
  }));
  unhide?.addEventListener('click', () => run(async () => {
    state = await send({ type: 'SITE_SUGGESTIONS_CLEAR_HIDDEN' });
    say('Hidden sites can show suggestions again.', 'success');
  }));

  return {
    refresh,
    get state() { return state; },
  };
}

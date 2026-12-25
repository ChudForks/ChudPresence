import { DISCORD_CLIENT_ID, discordRedirectUrl } from '../config.js';

const API_BASE = 'https://discord.com/api/v10';
const AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
// Saved accounts: { activeId, accounts: [{ id, accessToken, refreshToken, expiresAt, scope, user, addedAt }] }.
const ACCOUNTS_STORAGE_KEY = 'discordAccounts';
// The single-account record from earlier versions. It is migrated on first read.
const LEGACY_AUTH_STORAGE_KEY = 'discordAuth';
const AUTH_CLIENT_ID_STORAGE_KEY = 'discordAuthClientId';
const PENDING_STORAGE_KEY = 'discordPendingOAuth';
const SCOPES = ['openid', 'sdk.social_layer_presence'];
const REQUEST_TIMEOUT_MS = 15_000;
const CDN_ORIGIN = 'https://cdn.discordapp.com';
const PROFILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// After any attempt, including a failed one, wait before reading the profile again.
const PROFILE_RETRY_MS = 15 * 60 * 1000;
const HOUR = 3_600_000;
const CHECK_ALARM = 'discord-oauth-check';
const RETRY_PREFIX = 'discord-oauth-retry:';
const MAX_RETRIES = 5;
const OAUTH_CODES = new Set(['invalid_grant', 'invalid_client', 'invalid_request', 'invalid_scope',
  'unauthorized_client', 'unsupported_grant_type', 'server_error', 'temporarily_unavailable']);
export const MAX_DISCORD_ACCOUNTS = 10;

let accounts = [];
let activeAccountId = '';
let initialization = null;
const refreshPromises = new Map();
const profileRefreshes = new Map();
const profileAttempts = new Map();
// Removing an account invalidates its token refreshes that are still in flight.
const accountVersions = new Map();

export class DiscordRateLimitError extends Error {
  constructor(retryAfterMs) {
    const delay = Math.max(1_000, Math.ceil(Number(retryAfterMs) || 5_000));
    super(`Discord is rate limiting requests. Retrying in ${Math.ceil(delay / 1_000)} seconds.`);
    this.name = 'DiscordRateLimitError';
    this.status = 429;
    this.retryAfterMs = delay;
  }
}

/**
 * Whether Discord refused the request itself: a 4xx other than authorization,
 * permission, timeout, or rate limit. Sending the same request again would fail
 * the same way, while a different one (a changed presence) may succeed.
 */
export function isRequestRejected(error) {
  const status = error?.status;
  return Number.isInteger(status) && status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
}

export function rateLimitErrorFromResponse(response, result = {}) {
  const retryAfterSeconds = Number(result?.retry_after ?? response.headers.get('retry-after'));
  return new DiscordRateLimitError(
    Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1_000 : 5_000,
  );
}

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function randomBase64Url(size) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

async function sha256Base64Url(value) {
  const encoded = new TextEncoder().encode(value);
  return base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)));
}

// Only for accounts whose Discord user ID is unknown. It is a local key, not a secret.
function localAccountId() {
  return `local-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function findAccount(accountId) {
  return accountId ? accounts.find(account => account.id === accountId) || null : null;
}

function accountVersion(accountId) {
  return accountVersions.get(accountId) || 0;
}

function accountName(account) {
  return account?.user?.username || 'Discord account';
}

function needsReconnect(account) {
  return account.reconnectRequired || (!account.refreshToken && Date.now() >= account.expiresAt);
}

// A custom avatar on Discord's CDN, rebuilt from the user ID and avatar hash so
// no other address is ever stored or loaded. Default avatars fall back to initials.
function avatarUrl(userId, hash) {
  if (!/^\d{1,25}$/.test(String(userId || '')) || !/^(?:a_)?[0-9a-f]{8,64}$/i.test(String(hash || ''))) return '';
  return `${CDN_ORIGIN}/avatars/${userId}/${hash}.png?size=64`;
}

function avatarFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const match = url.origin === CDN_ORIGIN &&
      url.pathname.match(/^\/avatars\/(\d{1,25})\/((?:a_)?[0-9a-f]{8,64})\.(?:png|jpe?g|webp|gif)$/i);
    return match ? avatarUrl(match[1], match[2]) : '';
  } catch {
    return '';
  }
}

function normalizeUser(user) {
  if (!user || typeof user !== 'object') return null;
  return {
    id: String(user.id || ''),
    username: String(user.username || '') || 'Discord user',
    avatarUrl: avatarFromUrl(user.avatarUrl),
  };
}

function normalizeAccount(value) {
  if (!value || typeof value !== 'object' || typeof value.accessToken !== 'string' || !value.accessToken) return null;
  const user = normalizeUser(value.user);
  return {
    id: String(value.id || user?.id || '') || localAccountId(),
    accessToken: value.accessToken,
    refreshToken: typeof value.refreshToken === 'string' ? value.refreshToken : '',
    expiresAt: Number(value.expiresAt) || 0,
    refreshAt: Number(value.refreshAt) || (Number(value.expiresAt) || 0) - 48 * HOUR,
    reconnectRequired: value.reconnectRequired === true,
    retryAt: Number(value.retryAt) || 0,
    retries: Number(value.retries) || 0,
    refreshError: OAUTH_CODES.has(value.refreshError) ? value.refreshError : '',
    scope: typeof value.scope === 'string' ? value.scope : SCOPES.join(' '),
    user,
    addedAt: Number(value.addedAt) || Date.now(),
    profileCheckedAt: Number(value.profileCheckedAt) || 0,
  };
}

async function persistAccounts() {
  if (accounts.length) {
    await chrome.storage.local.set({
      [ACCOUNTS_STORAGE_KEY]: { activeId: activeAccountId, accounts },
      [AUTH_CLIENT_ID_STORAGE_KEY]: DISCORD_CLIENT_ID,
    });
  } else {
    await chrome.storage.local.remove([ACCOUNTS_STORAGE_KEY, LEGACY_AUTH_STORAGE_KEY, AUTH_CLIENT_ID_STORAGE_KEY]);
  }
}

async function loadAccounts() {
  const stored = await chrome.storage.local.get([ACCOUNTS_STORAGE_KEY, LEGACY_AUTH_STORAGE_KEY, AUTH_CLIENT_ID_STORAGE_KEY]);
  // Credentials issued to another Discord application cannot be used by this build.
  const sameClient = stored[AUTH_CLIENT_ID_STORAGE_KEY] === DISCORD_CLIENT_ID;
  const saved = sameClient ? stored[ACCOUNTS_STORAGE_KEY] : null;
  const legacy = sameClient ? normalizeAccount(stored[LEGACY_AUTH_STORAGE_KEY]) : null;
  const loaded = [];
  for (const value of Array.isArray(saved?.accounts) ? saved.accounts : []) {
    const account = normalizeAccount(value);
    if (account && !loaded.some(existing => existing.id === account.id)) loaded.push(account);
  }
  let activeId = loaded.some(account => account.id === saved?.activeId) ? saved.activeId : '';
  if (legacy && !loaded.some(account => account.id === legacy.id)) {
    loaded.push(legacy);
    if (!activeId) activeId = legacy.id;
  }
  accounts = loaded.slice(0, MAX_DISCORD_ACCOUNTS);
  activeAccountId = findAccount(activeId) ? activeId : '';
  const hadCredentials = Boolean(stored[ACCOUNTS_STORAGE_KEY] || stored[LEGACY_AUTH_STORAGE_KEY]);
  if (stored[LEGACY_AUTH_STORAGE_KEY] || (hadCredentials && !accounts.length)) {
    await persistAccounts();
    if (accounts.length) await chrome.storage.local.remove(LEGACY_AUTH_STORAGE_KEY);
  }
}

async function tokenRequest(parameters, accountId = '') {
  const version = accountVersion(accountId);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const body = new URLSearchParams({ client_id: DISCORD_CLIENT_ID, ...parameters });
  const response = await fetch(`${API_BASE}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal,
  });
  const result = await response.json().catch(() => ({}));
  signal.throwIfAborted();
  if (accountId && (version !== accountVersion(accountId) || !findAccount(accountId))) {
    throw new Error('Discord authorization was disconnected. Connect again.');
  }
  if (!response.ok) {
    if (response.status === 429) throw rateLimitErrorFromResponse(response, result);
    // Keep provider text and request data out of diagnostics. An OAuth 400
    // is not a rejection of the presence payload (see isRequestRejected).
    const code = OAUTH_CODES.has(result?.error) ? result.error : '';
    const error = new Error(`Discord OAuth failed (${response.status}${code ? ', ' + code : ''}).`);
    error.oauthCode = code;
    error.oauthStatus = response.status;
    throw error;
  }
  if (typeof result?.access_token !== 'string' || !result.access_token.trim()) {
    throw new Error('Discord returned an incomplete OAuth response.');
  }

  const expiresIn = Number(result.expires_in);
  const lifetimeSeconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
  // Refresh early without extending a short-lived token past its expiration.
  const refreshMarginSeconds = Math.min(60, lifetimeSeconds / 10);
  const account = findAccount(accountId);
  const expiration = Date.now() + lifetimeSeconds * 1000;
  const credentials = {
    accessToken: result.access_token,
    refreshToken: typeof result.refresh_token === 'string' && result.refresh_token.trim()
      ? result.refresh_token : account?.refreshToken || '',
    expiresAt: expiration - refreshMarginSeconds * 1000,
    // Reserve up to the last third for scheduled renewal. On-demand access
    // can still use a valid token if proactive renewal temporarily fails.
    refreshAt: expiration - Math.min(48 * HOUR, lifetimeSeconds * 1000 / 3),
    reconnectRequired: false, retryAt: 0, retries: 0, refreshError: '',
    scope: result.scope || SCOPES.join(' '),
  };
  if (!account) return credentials;
  Object.assign(account, credentials);
  // A rotated token may be single-use. Retry the write, never the exchange.
  await persistAccounts().catch(() => persistAccounts());
  return account.accessToken;
}

function reconnectError(account) {
  return new Error(`Reconnect ${accountName(account)} to Discord to continue sharing.`);
}

async function renewAccount(account) {
  const version = accountVersion(account.id);
  try {
    return await tokenRequest({ grant_type: 'refresh_token', refresh_token: account.refreshToken }, account.id);
  } catch (error) {
    if (version !== accountVersion(account.id) || findAccount(account.id) !== account) throw error;
    const status = error.oauthStatus;
    account.refreshError = error.oauthCode || '';
    if ([400, 401, 403].includes(status) && error.oauthCode === 'invalid_grant') {
      account.reconnectRequired = true;
      account.retryAt = 0;
      await persistAccounts();
      throw reconnectError(account);
    }
    const transient = error instanceof DiscordRateLimitError || status >= 500 || status === 408 ||
      ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name) ||
      ['server_error', 'temporarily_unavailable'].includes(error.oauthCode);
    if (transient && account.retries < MAX_RETRIES) {
      // Let the worker sleep between retries. Keep Discord's longer cooldowns.
      const delay = 30_000 * 2 ** account.retries * (1 + Math.random() / 4);
      account.retries++;
      account.retryAt = Date.now() + Math.ceil(Math.max(delay, error.retryAfterMs || 0));
      await chrome.alarms.create(RETRY_PREFIX + account.id, { when: account.retryAt });
    } else {
      account.retries = 0;
      account.retryAt = Date.now() + Math.max(15 * 60_000, error.retryAfterMs || 0);
    }
    await persistAccounts();
    throw error;
  }
}

function refreshAccessToken(accountId) {
  const account = findAccount(accountId);
  if (account?.reconnectRequired) return Promise.reject(reconnectError(account));
  if (!account?.refreshToken) {
    return Promise.reject(new Error(`The Discord sign-in for ${accountName(account)} expired. Add the account again.`));
  }
  let pending = refreshPromises.get(accountId);
  if (!pending) {
    if (account.retryAt > Date.now()) {
      const detail = account.refreshError ? ` (${account.refreshError})` : '';
      return Promise.reject(new Error(`Discord token renewal delayed${detail}. Will try again later.`));
    }
    pending = renewAccount(account).finally(() => {
      if (refreshPromises.get(accountId) === pending) refreshPromises.delete(accountId);
    });
    refreshPromises.set(accountId, pending);
  }
  return pending;
}

async function checkAccounts(retryId = '', onRenewed) {
  await initializeAuth();
  const now = Date.now();
  await Promise.allSettled(accounts.map(async account => {
    if (account.reconnectRequired || !account.refreshToken) return;
    if (retryId && (account.id !== retryId || !account.retries)) return;
    if (account.retryAt > now) {
      if (account.retries) await chrome.alarms.create(RETRY_PREFIX + account.id, { when: account.retryAt });
      return;
    }
    if (account.retries || now >= account.refreshAt) {
      await refreshAccessToken(account.id);
      await onRenewed?.(account.id);
    }
  }));
}

export function registerTokenRenewal(onRenewed) {
  const check = id => checkAccounts(id, onRenewed).catch(() => {});
  chrome.runtime.onStartup.addListener(() => check());
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === CHECK_ALARM) return check();
    if (name.startsWith(RETRY_PREFIX)) return check(name.slice(RETRY_PREFIX.length));
  });
  // Recreating the alarm on each service-worker wake would postpone it indefinitely.
  void chrome.alarms.get(CHECK_ALARM).then(async alarm => {
    if (alarm) return;
    await chrome.alarms.create(CHECK_ALARM, { periodInMinutes: 360 });
    await check();
  }).catch(() => {});
}

export function initializeAuth() {
  if (!initialization) {
    initialization = loadAccounts().catch((error) => {
      initialization = null;
      throw error;
    });
  }
  return initialization;
}

export function getRedirectUrl() {
  return discordRedirectUrl();
}

export function getClientId() {
  return DISCORD_CLIENT_ID;
}

/** Account state for extension pages. It never includes tokens. */
export function getAuthState() {
  const active = findAccount(activeAccountId);
  return {
    configured: true,
    authenticated: Boolean(active?.accessToken && !needsReconnect(active)),
    user: active?.user || null,
    activeAccountId: active?.id || '',
    accounts: accounts.map(account => ({
      id: account.id,
      username: accountName(account),
      active: account.id === activeAccountId,
      ...(needsReconnect(account) ? { reconnectRequired: true } : {}),
      ...(account.refreshError ? { refreshError: account.refreshError } : {}),
      ...(account.user?.avatarUrl ? { avatarUrl: account.user.avatarUrl } : {}),
    })),
  };
}

export function getActiveAccountId() {
  return activeAccountId;
}

export function hasAccount(accountId) {
  return Boolean(findAccount(accountId));
}

export async function getAccessToken(forceRefresh = false, accountId = undefined) {
  await initializeAuth();
  const id = accountId ?? activeAccountId;
  const account = findAccount(id);
  if (!account?.accessToken) throw new Error('Connect Discord first.');
  if (needsReconnect(account)) throw reconnectError(account);
  if (!forceRefresh && Date.now() < account.expiresAt) return account.accessToken;
  return refreshAccessToken(id);
}

/** Confirm a saved account can sign in, refreshing its token when it has expired. */
export async function ensureAccountReady(accountId) {
  await getAccessToken(false, accountId);
}

// Requests stay with the account that was active when they started, including a
// retry after a token refresh, even if the user switches accounts meanwhile.
export async function discordRequest(path, options = {}, retry = true, accountId = undefined) {
  await initializeAuth();
  const id = accountId ?? activeAccountId;
  const accessToken = await getAccessToken(false, id);
  const signal = options.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    signal,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  if (response.status === 401 && retry && findAccount(id)?.refreshToken) {
    if (findAccount(id)?.accessToken === accessToken) await getAccessToken(true, id);
    return discordRequest(path, options, false, id);
  }
  if (response.status === 204) return null;

  const result = await response.json().catch(() => ({}));
  signal.throwIfAborted();
  if (response.status === 429) throw rateLimitErrorFromResponse(response, result);
  if (!response.ok) {
    const error = new Error(result.message || `Discord API failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return result;
}

// Profile reads use the given token directly: a missing permission must not
// look like an expired token and trigger a refresh.
async function getWithToken(path, accessToken) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  });
  const result = await response.json();
  signal.throwIfAborted();
  return response.ok && result && typeof result === 'object' ? result : null;
}

async function fetchProfile(accessToken) {
  const info = await getWithToken('/oauth2/userinfo', accessToken).catch(() => null);
  if (!info) return null;
  const id = String(info.sub || '');
  // Discord documents the avatar as the user object's ID and avatar hash, read
  // with the profile permission. When this authorization cannot read the user
  // object, the sign-in profile's picture is the fallback, then the initial.
  const user = id ? await getWithToken('/users/@me', accessToken).catch(() => null) : null;
  const documented = Boolean(user) && String(user.id || '') === id;
  return {
    id,
    username: info.preferred_username || info.nickname || info.name || (documented && user.username) || info.sub || 'Discord user',
    avatarUrl: documented ? avatarUrl(id, user.avatar) : avatarFromUrl(info.picture),
  };
}

async function revokeToken(token, tokenType) {
  if (!token) return;
  const body = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    token,
    token_type_hint: tokenType,
  });
  await fetch(`${API_BASE}/oauth2/token/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => {});
}

async function saveAuthorizedAccount(credentials, user) {
  // Signing in to a saved account again replaces its credentials in place.
  const existing = user?.id ? findAccount(user.id) : null;
  const profileCheckedAt = user ? Date.now() : 0;
  if (existing) {
    accountVersions.set(existing.id, accountVersion(existing.id) + 1);
    refreshPromises.delete(existing.id);
    Object.assign(existing, credentials, { user, profileCheckedAt });
    await persistAccounts();
    return existing.id;
  }
  if (accounts.length >= MAX_DISCORD_ACCOUNTS) {
    await revokeToken(credentials.refreshToken || credentials.accessToken,
      credentials.refreshToken ? 'refresh_token' : 'access_token');
    throw new Error(`ChudPresence can keep up to ${MAX_DISCORD_ACCOUNTS} Discord accounts. Remove one before adding another.`);
  }
  const account = { id: user?.id || localAccountId(), ...credentials, user, addedAt: Date.now(), profileCheckedAt };
  accounts.push(account);
  await persistAccounts();
  return account.id;
}

/**
 * Sign in to a Discord account and save it. The active account does not change:
 * the presence publisher switches only after clearing the current account's session.
 */
export async function authorize() {
  await initializeAuth();
  const verifier = randomBase64Url(64);
  const state = randomBase64Url(24);
  const challenge = await sha256Base64Url(verifier);
  const pending = { verifier, state, createdAt: Date.now() };
  await chrome.storage.session.set({ [PENDING_STORAGE_KEY]: pending });

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', DISCORD_CLIENT_ID);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', getRedirectUrl());
  url.searchParams.set('scope', SCOPES.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');

  try {
    const redirect = await chrome.identity.launchWebAuthFlow({ url: url.toString(), interactive: true });
    if (!redirect) throw new Error('Discord authorization was cancelled.');
    const callback = new URL(redirect);
    if (callback.searchParams.get('state') !== state) throw new Error('Discord OAuth state mismatch.');
    const code = callback.searchParams.get('code');
    if (!code) {
      throw new Error(callback.searchParams.get('error_description') || 'Discord did not return an authorization code.');
    }

    const credentials = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: getRedirectUrl(),
    });
    const user = await fetchProfile(credentials.accessToken).catch(() => null);
    const accountId = await saveAuthorizedAccount(credentials, user);
    return { accountId, ...getAuthState() };
  } finally {
    await chrome.storage.session.remove(PENDING_STORAGE_KEY);
  }
}

/**
 * Refresh a saved account's username and avatar from Discord, at most once a day.
 * Accounts saved before avatars, or whose avatar changed, pick it up this way.
 * Resolves to whether anything shown for the account changed.
 */
export async function refreshAccountProfile(accountId, { maxAgeMs = PROFILE_MAX_AGE_MS } = {}) {
  await initializeAuth();
  const account = findAccount(accountId);
  if (!account || (account.profileCheckedAt && Date.now() - account.profileCheckedAt < maxAgeMs)) return false;
  if (!profileRefreshes.has(accountId)) {
    // The popup asks every second while open; a failing read must not repeat that often.
    if (Date.now() - (profileAttempts.get(accountId) ?? -Infinity) < PROFILE_RETRY_MS) return false;
    profileAttempts.set(accountId, Date.now());
    const version = accountVersion(accountId);
    const pending = (async () => {
      const profile = await fetchProfile(await getAccessToken(false, accountId));
      const current = findAccount(accountId);
      if (!profile || !current || version !== accountVersion(accountId)) return false;
      // Never attach another Discord user's profile to this saved account.
      if (current.user?.id && profile.id !== current.user.id) return false;
      const before = JSON.stringify(current.user);
      current.user = { id: profile.id, username: profile.username, avatarUrl: profile.avatarUrl };
      current.profileCheckedAt = Date.now();
      await persistAccounts();
      return JSON.stringify(current.user) !== before;
    })().finally(() => profileRefreshes.delete(accountId));
    profileRefreshes.set(accountId, pending);
  }
  return profileRefreshes.get(accountId);
}

export async function setActiveAccount(accountId) {
  await initializeAuth();
  if (accountId && !findAccount(accountId)) throw new Error('That Discord account is no longer saved. Add it again.');
  activeAccountId = accountId || '';
  await persistAccounts();
}

/** Forget a saved account and revoke its authorization. Local removal never waits on Discord. */
export async function removeSavedAccount(accountId) {
  await initializeAuth();
  const account = findAccount(accountId);
  if (!account) return;
  const token = account.refreshToken || account.accessToken;
  const tokenType = account.refreshToken ? 'refresh_token' : 'access_token';
  // Local sign-out must succeed even when Discord is offline or rate limiting.
  // Invalidate any refresh still in flight before removing the credentials.
  accountVersions.set(accountId, accountVersion(accountId) + 1);
  refreshPromises.delete(accountId);
  accounts = accounts.filter(saved => saved !== account);
  if (activeAccountId === accountId) activeAccountId = '';
  await persistAccounts();
  await revokeToken(token, tokenType);
}

/** Sign out of the active account. Other saved accounts are kept. */
export async function revokeAuthorization() {
  await initializeAuth();
  if (activeAccountId) await removeSavedAccount(activeAccountId);
}

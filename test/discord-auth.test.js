import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { DiscordRateLimitError, isRequestRejected, rateLimitErrorFromResponse } from '../extension/discord/auth.js';
import { discordRedirectUrl } from '../extension/config.js';

const source = (await readFile(new URL('../extension/discord/auth.js', import.meta.url), 'utf8'))
  .replace(/^import[^\n]+\r?\n/gm, '')
  .replace(/^export /gm, '');

const CLIENT_ID = '123456789012345678';

function createAuthHarness(expiresIn, { fetchResponse, signalApi = AbortSignal, storage, authorizeCode = 'code' } = {}) {
  const clientId = CLIENT_ID;
  const local = storage || {
    discordAuthClientId: clientId,
    discordAuth: { accessToken: 'expired-access', refreshToken: 'refresh', expiresAt: 0 },
  };
  const session = {};
  const fetches = [];
  const alarms = new Map();
  let startup, alarm;
  let requests = 0;
  let now = 1_000_000;
  class DateAt extends Date { static now() { return now; } }
  const storageArea = (data) => ({
    async get(keys) { return Object.fromEntries([].concat(keys).map((key) => [key, structuredClone(data[key])])); },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; },
  });
  const context = vm.createContext({
    DISCORD_CLIENT_ID: clientId,
    discordRedirectUrl: () => 'https://extension-id.chromiumapp.org/discord',
    Date: DateAt,
    AbortSignal: signalApi,
    URL, URLSearchParams, TextEncoder, Uint8Array, crypto: webcrypto, btoa,
    chrome: {
      runtime: { onStartup: { addListener(fn) { startup = fn; } } },
      alarms: {
        onAlarm: { addListener(fn) { alarm = fn; } },
        async get(name) { return alarms.get(name); },
        async create(name, options) { alarms.set(name, options); },
      },
      storage: { local: storageArea(local), session: storageArea(session) },
      identity: {
        async launchWebAuthFlow({ url }) {
          const state = new URL(url).searchParams.get('state');
          return `https://extension-id.chromiumapp.org/discord?code=${authorizeCode}&state=${state}`;
        },
      },
    },
    async fetch(url, options) {
      requests += 1;
      fetches.push({ url, ...options });
      if (fetchResponse) return fetchResponse(url, options);
      return {
        ok: true,
        async json() { return { access_token: `access-${requests}`, refresh_token: 'refresh', expires_in: expiresIn }; },
      };
    },
  });
  vm.runInContext(`${source}\nglobalThis.authTest = { getAccessToken, getAuthState, revokeAuthorization, discordRequest,
    authorize, ensureAccountReady, setActiveAccount, removeSavedAccount, getActiveAccountId, hasAccount, refreshAccountProfile,
    registerTokenRenewal, checkAccounts };`, context);
  return { ...context.authTest, local, fetches, alarms, startup: () => startup(), fire: name => alarm({ name }),
    elapse(ms) { now += ms; }, get requests() { return requests; } };
}

// Plain data from the vm realm, for deep comparisons.
const plain = value => JSON.parse(JSON.stringify(value));

function savedAccounts(activeId = 'main') {
  return {
    discordAuthClientId: CLIENT_ID,
    discordAccounts: {
      activeId,
      accounts: [
        { id: 'main', accessToken: 'main-access', refreshToken: 'main-refresh', expiresAt: 0, user: { id: 'main', username: 'main' } },
        { id: 'alt', accessToken: 'alt-access', refreshToken: 'alt-refresh', expiresAt: 0, user: { id: 'alt', username: 'alt' } },
      ],
    },
  };
}

// Answers each token refresh with the refresh token it was given, so tests can see which account refreshed.
function refreshResponder(extra = () => null) {
  return (url, options) => {
    const handled = extra(url, options);
    if (handled) return handled;
    if (url.endsWith('/oauth2/token')) {
      const refreshToken = options.body.get('refresh_token');
      return { ok: true, async json() { return { access_token: `fresh-${refreshToken}`, refresh_token: refreshToken, expires_in: 3600 }; } };
    }
    return { ok: true, status: 200, async json() { return {}; } };
  };
}

test('checks every saved account at startup and six-hour intervals, renewing seven-day tokens two days early', async () => {
  const day = 86_400_000;
  const storage = savedAccounts();
  storage.discordAccounts.accounts[1].expiresAt = 1_000_000 + 8 * day;
  const h = createAuthHarness(7 * 86400, { storage });
  h.registerTokenRenewal();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.alarms.get('discord-oauth-check').periodInMinutes, 360);
  assert.equal(h.requests, 1);
  h.elapse(5 * day - 1);
  await h.startup();
  assert.equal(h.requests, 1);
  h.elapse(1);
  await Promise.all([h.fire('discord-oauth-check'), h.startup()]);
  assert.equal(h.requests, 2);
  h.elapse(day);
  await h.startup();
  assert.equal(h.requests, 3);
  assert.equal(h.fetches[2].body.get('refresh_token'), 'alt-refresh');
  assert.equal(h.getActiveAccountId(), 'main');
  assert.ok(h.fetches.every(request => request.url === 'https://discord.com/api/v10/oauth2/token'));
});

test('short lifetimes use a proportional renewal window across worker wakes', async () => {
  const first = createAuthHarness(3600);
  await first.getAccessToken();
  const next = createAuthHarness(3600, { storage: first.local });
  next.elapse(2_399_999);
  await next.checkAccounts();
  assert.equal(next.requests, 0);
  next.elapse(1);
  await next.checkAccounts();
  assert.equal(next.requests, 1);
});

test('only invalid_grant requires reconnect, survives restart and clears on sign-in to the same account', async () => {
  const storage = savedAccounts();
  const h = createAuthHarness(3600, { storage, fetchResponse(url, options) {
    const error = options.body.get('refresh_token') === 'main-refresh' ? 'invalid_grant' : 'invalid_client';
    return { ok: false, status: 400, async json() { return { error, error_description: 'private-secret' }; } };
  } });
  await h.checkAccounts();
  assert.equal(h.getAuthState().authenticated, false);
  assert.equal(h.getAuthState().accounts[0].reconnectRequired, true);
  assert.equal(h.getAuthState().accounts[1].reconnectRequired, undefined);
  assert.equal(h.getAuthState().accounts[1].refreshError, 'invalid_client');
  assert.doesNotMatch(JSON.stringify(h.getAuthState()), /private-secret|main-refresh/);
  assert.equal(h.alarms.size, 0);
  const next = createAuthHarness(3600, { storage, fetchResponse(url) {
    return { ok: true, async json() { return url.endsWith('/oauth2/token')
      ? { access_token: 'new', refresh_token: 'rotated', expires_in: 3600 } : { sub: 'main' }; } };
  } });
  await assert.rejects(next.getAccessToken(), /Reconnect/);
  await next.checkAccounts();
  assert.equal(next.requests, 0);
  await next.authorize();
  assert.equal(await next.getAccessToken(), 'new');
  assert.equal(next.getAuthState().accounts.length, 2);
  assert.equal(next.getAuthState().accounts[0].reconnectRequired, undefined);
});

test('temporary failures back off for five retries, respect Retry-After and leave valid access usable', async () => {
  const storage = savedAccounts();
  storage.discordAccounts.accounts.pop();
  storage.discordAccounts.accounts[0].expiresAt = 1_000_000 + 3600000;
  let attempts = 0;
  const h = createAuthHarness(3600, { storage, fetchResponse() {
    attempts++;
    if (attempts === 1) return { ok: false, status: 429, async json() { return { retry_after: 120 }; } };
    if (attempts === 2) throw new TypeError('Offline');
    return { ok: false, status: 503, async json() { return {}; } };
  } });
  h.alarms.set('discord-oauth-check', {});
  h.registerTokenRenewal();
  await h.startup();
  let now = 1_000_000;
  const key = 'discord-oauth-retry:main';
  assert.equal(h.alarms.get(key).when, now + 120_000);
  assert.equal(await h.getAccessToken(), 'main-access');
  for (let i = 0; i < 5; i++) {
    const { when } = h.alarms.get(key);
    assert.ok(when - now >= 30000 * 2 ** i);
    await h.startup();
    assert.equal(attempts, i + 1);
    h.elapse(when - now);
    now = when;
    h.alarms.delete(key);
    await h.fire(key);
  }
  assert.equal(attempts, 6);
  assert.equal(h.alarms.has(key), false);
  assert.equal(h.getAuthState().authenticated, true);
});

test('a late scheduled refresh cannot invalidate a newer interactive sign-in', async () => {
  const storage = savedAccounts();
  storage.discordAccounts.accounts.pop();
  let finish;
  const h = createAuthHarness(3600, { storage, fetchResponse(url, options) {
    if (options.body?.get('grant_type') === 'refresh_token') return new Promise(resolve => { finish = resolve; });
    return { ok: true, async json() { return url.endsWith('/oauth2/token')
      ? { access_token: 'fresh', refresh_token: 'new-refresh', expires_in: 3600 } : { sub: 'main' }; } };
  } });
  const pending = h.checkAccounts();
  await new Promise(resolve => setImmediate(resolve));
  await h.authorize();
  finish({ ok: false, status: 400, async json() { return { error: 'invalid_grant' }; } });
  await pending;
  assert.equal(await h.getAccessToken(), 'fresh');
  assert.equal(storage.discordAccounts.accounts[0].refreshToken, 'new-refresh');
});

test('a failed proactive renewal resumes after restart and uses the replacement token on the next exchange', async () => {
  const storage = savedAccounts();
  storage.discordAccounts.accounts.pop();
  const first = createAuthHarness(3600, { storage, fetchResponse() { throw new TypeError('Offline'); } });
  await first.checkAccounts();
  const next = createAuthHarness(3600, { storage, fetchResponse: refreshResponder(() =>
    ({ ok: true, async json() { return { access_token: 'access', refresh_token: 'rotated', expires_in: 3600 }; } })) });
  await next.checkAccounts();
  assert.equal(next.requests, 0);
  assert.ok(next.alarms.has('discord-oauth-retry:main'));
  next.elapse(40_000);
  await next.checkAccounts('main');
  assert.equal(storage.discordAccounts.accounts[0].retries, 0);
  const restarted = createAuthHarness(3600, { storage });
  await restarted.getAccessToken(true);
  assert.equal(restarted.fetches[0].body.get('refresh_token'), 'rotated');
});

test('derives the OAuth callback from this Chromium extension identity', () => {
  assert.equal(discordRedirectUrl({
    getRedirectURL: (path) => `https://example-extension.chromiumapp.org/${path}`,
  }), 'https://example-extension.chromiumapp.org/discord');
  assert.throws(() => discordRedirectUrl({}), /identity API is unavailable/);
});

test('uses Discord retry_after values for rate-limit errors', () => {
  const error = rateLimitErrorFromResponse(
    { headers: new Headers({ 'retry-after': '0.25' }) },
    { retry_after: 2.4 },
  );

  assert.ok(error instanceof DiscordRateLimitError);
  assert.equal(error.retryAfterMs, 2_400);
  assert.equal(error.status, 429);
});

test('uses a safe minimum retry delay when Discord omits retry_after', () => {
  const error = rateLimitErrorFromResponse({ headers: new Headers() });
  assert.equal(error.retryAfterMs, 5_000);
});

test('treats only a refused request, not sign-in, permission, timeout, rate limit, server, or network trouble, as rejected', () => {
  const withStatus = status => Object.assign(new Error('Discord API failed.'), { status });
  for (const status of [400, 404, 413, 422]) assert.equal(isRequestRejected(withStatus(status)), true, String(status));
  for (const status of [401, 403, 408, 429, 500, 503]) assert.equal(isRequestRejected(withStatus(status)), false, String(status));
  assert.equal(isRequestRejected(new TypeError('Failed to fetch')), false);
  assert.equal(isRequestRejected(new DiscordRateLimitError(5_000)), false);
  assert.equal(isRequestRejected(null), false);
});

for (const expiresIn of [30, 60]) {
  test(`refreshes a ${expiresIn}-second token before reusing it after expiration`, async () => {
    const harness = createAuthHarness(expiresIn);
    assert.equal(await harness.getAccessToken(), 'access-1');
    harness.elapse(expiresIn * 1000 + 1);
    assert.equal(await harness.getAccessToken(), 'access-2');
    assert.equal(harness.requests, 2);
  });
}

test('keeps the usual sixty-second refresh margin for an hour-long token', async () => {
  const harness = createAuthHarness(3600);
  assert.equal(await harness.getAccessToken(), 'access-1');
  harness.elapse(3_539_000);
  assert.equal(await harness.getAccessToken(), 'access-1');
  harness.elapse(1000);
  assert.equal(await harness.getAccessToken(), 'access-2');
});

test('revocation clears local credentials first and finishes even when Discord times out', async () => {
  let revocation;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const controller = new AbortController();
  const harness = createAuthHarness(3600, {
    signalApi: { timeout(ms) { assert.equal(ms, 15_000); return controller.signal; } },
    fetchResponse(url, options) {
      revocation = { url, options };
      markStarted();
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
    },
  });
  const revoking = harness.revokeAuthorization();
  await started;
  assert.equal(harness.getAuthState().authenticated, false);
  assert.equal(harness.local.discordAuth, undefined);
  assert.equal(harness.local.discordAccounts, undefined);
  assert.equal(harness.local.discordAuthClientId, undefined);
  assert.ok(revocation.url.endsWith('/oauth2/token/revoke'));
  assert.equal(revocation.options.body.get('token_type_hint'), 'refresh_token');
  assert.equal(revocation.options.body.get('token'), 'refresh');
  assert.ok(revocation.options.signal instanceof AbortSignal);
  await assert.rejects(harness.getAccessToken(), /Connect Discord first/);
  controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  await revoking;
});

test('a token refresh finishing after disconnect cannot restore authentication', async () => {
  let finishRefresh;
  let markRefreshing;
  const started = new Promise(resolve => { markRefreshing = resolve; });
  const harness = createAuthHarness(3600, { fetchResponse(url) {
    if (url.endsWith('/oauth2/token/revoke')) return Promise.reject(new TypeError('Offline'));
    markRefreshing();
    return new Promise(resolve => { finishRefresh = resolve; });
  } });
  const refreshing = harness.getAccessToken();
  await started;
  await harness.revokeAuthorization();
  const rejected = assert.rejects(refreshing, /disconnected/);
  finishRefresh({ ok: true, async json() { return { access_token: 'late-access', expires_in: 3600 }; } });
  await rejected;
  assert.equal(harness.getAuthState().authenticated, false);
  assert.equal(harness.local.discordAuth, undefined);
  assert.equal(harness.local.discordAccounts, undefined);
});

for (const phase of ['refresh', 'presence', 'refresh body', 'presence body']) {
  test(`aborts a stalled Discord ${phase} request so sign-out cannot remain queued forever`, async () => {
    const controller = new AbortController();
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const delays = [];
    const harness = createAuthHarness(3600, {
      signalApi: { timeout(ms) { delays.push(ms); return controller.signal; } },
      fetchResponse(url, options) {
        if (phase.startsWith('presence') && url.endsWith('/oauth2/token')) {
          return { ok: true, async json() { return { access_token: 'fresh', expires_in: 3600 }; } };
        }
        assert.equal(options.signal, controller.signal);
        const stall = () => {
          markStarted();
          return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
        };
        return phase.endsWith('body') ? { ok: true, status: 200, json: stall } : stall();
      },
    });
    const request = phase.startsWith('refresh') ? harness.getAccessToken() : harness.discordRequest('/users/@me/headless-sessions');
    const rejected = assert.rejects(request, /timed out/);
    await started;
    assert.ok(delays.every(ms => ms === 15_000));
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
    await rejected;
    if (phase.startsWith('refresh')) assert.equal(harness.local.discordAccounts.accounts[0].accessToken, 'expired-access');
  });
}

test('migrates the earlier single-account record into the saved accounts as the active account', async () => {
  const harness = createAuthHarness(3600, { storage: {
    discordAuthClientId: CLIENT_ID,
    discordAuth: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 2_000_000, user: { id: '42', username: 'legacy' } },
  } });
  assert.equal(await harness.getAccessToken(), 'old-access');
  assert.equal(harness.requests, 0);
  assert.equal(harness.local.discordAuth, undefined);
  assert.equal(harness.local.discordAccounts.activeId, '42');
  assert.equal(harness.local.discordAccounts.accounts[0].refreshToken, 'old-refresh');
  assert.deepEqual(plain(harness.getAuthState().accounts), [{ id: '42', username: 'legacy', active: true }]);
  // Account state goes to extension pages, so it must never carry credentials.
  assert.doesNotMatch(JSON.stringify(harness.getAuthState()), /old-access|old-refresh/);
});

test('discards saved accounts issued to another Discord application', async () => {
  const harness = createAuthHarness(3600, { storage: { ...savedAccounts(), discordAuthClientId: 'another-application' } });
  await assert.rejects(harness.getAccessToken(), /Connect Discord first/);
  assert.equal(harness.local.discordAccounts, undefined);
  assert.equal(harness.local.discordAuthClientId, undefined);
});

test('checking a saved account refreshes only that account and keeps the active one', async () => {
  const harness = createAuthHarness(3600, { storage: savedAccounts(), fetchResponse: refreshResponder() });
  await harness.ensureAccountReady('alt');
  const [main, alt] = harness.local.discordAccounts.accounts;
  assert.equal(alt.accessToken, 'fresh-alt-refresh');
  assert.equal(main.accessToken, 'main-access');
  assert.equal(harness.getActiveAccountId(), 'main');
  assert.deepEqual(harness.fetches.map(request => request.body.get('refresh_token')), ['alt-refresh']);
  await assert.rejects(harness.setActiveAccount('missing'), /no longer saved/);
  assert.equal(harness.getActiveAccountId(), 'main');
});

test('a request keeps the account it started with, including its retry after a token refresh', async () => {
  const storage = savedAccounts();
  storage.discordAccounts.accounts[0].expiresAt = 2_000_000;
  let rejected = false;
  const harness = createAuthHarness(3600, { storage, fetchResponse: refreshResponder((url) => {
    if (!url.endsWith('/users/@me/headless-sessions')) return null;
    if (rejected) return { ok: true, status: 200, async json() { return { token: 'session' }; } };
    rejected = true;
    // The user switches accounts while this request is waiting for Discord.
    void harness.setActiveAccount('alt');
    return { ok: false, status: 401, async json() { return {}; } };
  }) });
  await harness.discordRequest('/users/@me/headless-sessions', { method: 'POST', body: '{}' });
  const sessionRequests = harness.fetches.filter(request => request.url.endsWith('/users/@me/headless-sessions'));
  assert.deepEqual(sessionRequests.map(request => request.headers.Authorization), ['Bearer main-access', 'Bearer fresh-main-refresh']);
  const refreshes = harness.fetches.filter(request => request.url.endsWith('/oauth2/token'));
  assert.deepEqual(refreshes.map(request => request.body.get('refresh_token')), ['main-refresh']);
  assert.equal(harness.getActiveAccountId(), 'alt');
  assert.equal(harness.local.discordAccounts.accounts[1].accessToken, 'alt-access');
});

test('adding an account keeps the active one, and signing in again updates a saved account in place', async () => {
  const storage = savedAccounts();
  storage.discordAccounts.accounts.pop();
  let userId = 'second';
  const harness = createAuthHarness(3600, { storage, fetchResponse(url, options) {
    if (url.endsWith('/oauth2/token')) {
      assert.equal(options.body.get('grant_type'), 'authorization_code');
      return { ok: true, async json() { return { access_token: `new-${userId}`, refresh_token: `new-${userId}-refresh`, expires_in: 3600 }; } };
    }
    if (url.endsWith('/oauth2/userinfo')) {
      assert.equal(options.headers.Authorization, `Bearer new-${userId}`);
      return { ok: true, async json() { return { sub: userId, preferred_username: `${userId}-name` }; } };
    }
    throw new Error(`Unexpected request to ${url}`);
  } });
  const added = await harness.authorize();
  assert.equal(added.accountId, 'second');
  assert.equal(harness.getActiveAccountId(), 'main');
  assert.deepEqual(plain(harness.getAuthState().accounts), [
    { id: 'main', username: 'main', active: true },
    { id: 'second', username: 'second-name', active: false },
  ]);

  userId = 'main';
  assert.equal((await harness.authorize()).accountId, 'main');
  const [main] = harness.local.discordAccounts.accounts;
  assert.equal(harness.local.discordAccounts.accounts.length, 2);
  assert.equal(main.accessToken, 'new-main');
  assert.equal(main.refreshToken, 'new-main-refresh');
  assert.equal(main.user.username, 'main-name');
  assert.equal(harness.local.discordAccounts.activeId, 'main');
});

test('refuses an account beyond the saved-account limit and revokes its new authorization', async () => {
  const accounts = Array.from({ length: 10 }, (_, index) => ({
    id: `user-${index}`, accessToken: `access-${index}`, expiresAt: 2_000_000, user: { id: `user-${index}`, username: `user ${index}` },
  }));
  const harness = createAuthHarness(3600, {
    storage: { discordAuthClientId: CLIENT_ID, discordAccounts: { activeId: 'user-0', accounts } },
    fetchResponse(url) {
      if (url.endsWith('/oauth2/token')) {
        return { ok: true, async json() { return { access_token: 'extra-access', refresh_token: 'extra-refresh', expires_in: 3600 }; } };
      }
      if (url.endsWith('/oauth2/userinfo')) return { ok: true, async json() { return { sub: 'extra', preferred_username: 'extra' }; } };
      return { ok: true, status: 200, async json() { return {}; } };
    },
  });
  await assert.rejects(harness.authorize(), /up to 10 Discord accounts/);
  assert.equal(harness.hasAccount('extra'), false);
  assert.equal(harness.local.discordAccounts.accounts.length, 10);
  const revocation = harness.fetches.find(request => request.url.endsWith('/oauth2/token/revoke'));
  assert.equal(revocation.body.get('token'), 'extra-refresh');
});

test('removing an inactive account revokes only its token; signing out of the active one leaves none active', async () => {
  const harness = createAuthHarness(3600, { storage: savedAccounts(), fetchResponse: refreshResponder() });
  await harness.removeSavedAccount('alt');
  assert.equal(harness.getActiveAccountId(), 'main');
  assert.deepEqual(plain(harness.getAuthState().accounts), [{ id: 'main', username: 'main', active: true }]);
  assert.equal(harness.fetches.length, 1);
  assert.ok(harness.fetches[0].url.endsWith('/oauth2/token/revoke'));
  assert.equal(harness.fetches[0].body.get('token'), 'alt-refresh');

  await harness.revokeAuthorization();
  assert.equal(harness.getAuthState().authenticated, false);
  assert.equal(harness.fetches.at(-1).body.get('token'), 'main-refresh');
  assert.equal(harness.local.discordAccounts, undefined);
});

const jsonResponse = (body, status = 200) => ({ ok: status < 400, status, async json() { return body; } });
const AVATAR_HASH = '0123456789abcdef0123456789abcdef';

function signInHarness(profile, userResponse = null) {
  return createAuthHarness(3600, { storage: { discordAuthClientId: CLIENT_ID }, fetchResponse(url, options) {
    if (url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 });
    if (url.endsWith('/oauth2/userinfo')) return jsonResponse(profile);
    if (url.endsWith('/users/@me') && userResponse) {
      assert.equal(options.headers.Authorization, 'Bearer new-access');
      return userResponse;
    }
    throw new Error(`Unexpected request to ${url}`);
  } });
}

const refused = () => jsonResponse({ message: '401: Unauthorized' }, 401);
const picture = hash => `https://cdn.discordapp.com/avatars/123/${hash}.gif?size=1024`;

test('sign-in builds the avatar from the user ID and avatar hash Discord documents for the profile permission', async () => {
  for (const [userResponse, expected] of [
    [jsonResponse({ id: '123', avatar: AVATAR_HASH }), `https://cdn.discordapp.com/avatars/123/${AVATAR_HASH}.png?size=64`],
    // Animated avatars are shown as their static frame, at a size that suits the popup.
    [jsonResponse({ id: '123', avatar: `a_${AVATAR_HASH}` }), `https://cdn.discordapp.com/avatars/123/a_${AVATAR_HASH}.png?size=64`],
    // No custom avatar: the account keeps its initial rather than a stale picture claim.
    [jsonResponse({ id: '123', avatar: null }), undefined],
    [jsonResponse({ id: '123', avatar: '../attachments/tracker' }), undefined],
  ]) {
    const harness = signInHarness({ sub: '123', preferred_username: 'pictured', picture: picture('f'.repeat(32)) }, userResponse);
    await harness.authorize();
    assert.equal(plain(harness.getAuthState().accounts)[0].avatarUrl, expected);
    assert.equal(plain(harness.getAuthState().accounts)[0].username, 'pictured');
  }
});

test('when the user object cannot be read, sign-in falls back to the profile picture, then the initial', async () => {
  for (const [userResponse, profilePicture, expected] of [
    [refused(), picture(AVATAR_HASH), `https://cdn.discordapp.com/avatars/123/${AVATAR_HASH}.png?size=64`],
    [refused(), undefined, undefined],
    // A user object for anyone else is ignored.
    [jsonResponse({ id: '456', avatar: 'e'.repeat(32) }), picture(AVATAR_HASH), `https://cdn.discordapp.com/avatars/123/${AVATAR_HASH}.png?size=64`],
  ]) {
    const harness = signInHarness({ sub: '123', preferred_username: 'plain', picture: profilePicture }, userResponse);
    await harness.authorize();
    assert.equal(plain(harness.getAuthState().accounts)[0].avatarUrl, expected);
    // A refused profile read must not be mistaken for an expired token.
    assert.equal(harness.fetches.filter(request => request.url.endsWith('/oauth2/token')).length, 1);
  }
});

test('ignores fallback profile pictures that are not custom avatars on Discord’s CDN', async () => {
  for (const value of [
    `https://example.com/avatars/123/${AVATAR_HASH}.png`,
    `http://cdn.discordapp.com/avatars/123/${AVATAR_HASH}.png`,
    'https://cdn.discordapp.com/embed/avatars/3.png',
    'https://cdn.discordapp.com/avatars/123/../../attachments/1/2/tracker.png',
    `https://cdn.discordapp.com/avatars/123/${AVATAR_HASH}.svg`,
    null,
  ]) {
    const harness = signInHarness({ sub: '123', preferred_username: 'plain', picture: value }, refused());
    await harness.authorize();
    assert.equal(plain(harness.getAuthState().accounts)[0].avatarUrl, undefined, String(value));
  }
});

test('refreshing a profile picks up a new name and avatar at most once a day, and never from another user', async () => {
  let sub = '111';
  const harness = createAuthHarness(3600, {
    storage: { discordAuthClientId: CLIENT_ID, discordAccounts: { activeId: '111', accounts: [
      { id: '111', accessToken: 'access-111', refreshToken: 'refresh-111', expiresAt: 1e15, user: { id: '111', username: 'old-name' } },
      { id: '222', accessToken: 'access-222', expiresAt: 1e15, profileCheckedAt: 1_000_000,
        user: { id: '222', username: 'stored', avatarUrl: 'https://example.com/tracker.png' } },
    ] } },
    fetchResponse(url) {
      if (url.endsWith('/oauth2/userinfo')) return jsonResponse({ sub, preferred_username: 'new-name' });
      if (url.endsWith('/users/@me')) return jsonResponse({ id: sub, avatar: AVATAR_HASH });
      throw new Error(`Unexpected request to ${url}`);
    },
  });
  assert.equal(await harness.refreshAccountProfile('111'), true);
  assert.deepEqual(plain(harness.getAuthState().accounts), [
    { id: '111', username: 'new-name', active: true, avatarUrl: `https://cdn.discordapp.com/avatars/111/${AVATAR_HASH}.png?size=64` },
    // A saved address that is not a Discord avatar is dropped when it is loaded.
    { id: '222', username: 'stored', active: false },
  ]);
  assert.equal(harness.local.discordAccounts.accounts[0].profileCheckedAt, 1_000_000);
  assert.equal(await harness.refreshAccountProfile('111'), false);
  assert.equal(await harness.refreshAccountProfile('222'), false);
  // One profile read and one user-object read.
  assert.equal(harness.requests, 2);

  harness.elapse(24 * 60 * 60 * 1000);
  sub = '999';
  assert.equal(await harness.refreshAccountProfile('111'), false);
  assert.equal(harness.requests, 4);
  assert.equal(harness.getAuthState().accounts[0].username, 'new-name');
});

test('a failed profile read waits fifteen minutes before trying again', async () => {
  let online = false;
  const harness = createAuthHarness(3600, {
    storage: { discordAuthClientId: CLIENT_ID, discordAccounts: { activeId: '111', accounts: [
      { id: '111', accessToken: 'access-111', expiresAt: 1e15, user: { id: '111', username: 'name' } },
    ] } },
    fetchResponse(url) {
      if (!online) return Promise.reject(new TypeError('Offline'));
      if (url.endsWith('/oauth2/userinfo')) return jsonResponse({ sub: '111', preferred_username: 'name' });
      return jsonResponse({ id: '111', avatar: AVATAR_HASH });
    },
  });
  assert.equal(await harness.refreshAccountProfile('111'), false);
  assert.equal(harness.requests, 1);
  for (let poll = 0; poll < 5; poll += 1) assert.equal(await harness.refreshAccountProfile('111'), false);
  harness.elapse(14 * 60 * 1000);
  assert.equal(await harness.refreshAccountProfile('111'), false);
  assert.equal(harness.requests, 1);

  online = true;
  harness.elapse(60 * 1000);
  assert.equal(await harness.refreshAccountProfile('111'), true);
  assert.equal(harness.getAuthState().accounts[0].avatarUrl, `https://cdn.discordapp.com/avatars/111/${AVATAR_HASH}.png?size=64`);
});

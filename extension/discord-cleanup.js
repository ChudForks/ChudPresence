const PORT_NAME = 'discord-shutdown-cleanup';
const DELETE_ENDPOINT = 'https://discord.com/api/v10/users/@me/headless-sessions/delete';
// The active account's request. Accounts mirrored by "Publish to all accounts"
// use their own keys, so each request is armed, replaced and disarmed alone.
const ACTIVE_KEY = 'active';
const MAX_KEY_LENGTH = 128;
// One request per saved account (ChudPresence keeps up to ten), and the active
// account always has room. With bounded credentials every request stays under
// about 4 KiB: all of them, plus one replacement being swapped in, fit well
// inside fetchLater's 64 KiB quota for one destination origin and the 64 KiB
// limit on keepalive request bodies in flight.
const MAX_REQUESTS = 10;
const MAX_CREDENTIAL_LENGTH = 2_048;

const deferredAborts = new Map();
const exitRequests = new Map();
// Set while the worker closes this idle document: no new request may be armed
// into a page that is about to send every armed request as it closes.
let sealed = false;
let activePort = null;

function reportCleanup(key, state, httpStatus = null) {
  try {
    activePort?.postMessage({ type: 'CLEANUP_EVENT', key, state, httpStatus });
  } catch {
    // Shutdown can disconnect the worker before this diagnostic arrives.
  }
}

function reply(port, requestId, result) {
  port.postMessage({ replyTo: requestId, ...result });
}

function armedKeys() {
  return new Set([...exitRequests.keys(), ...deferredAborts.keys()]);
}

function validKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH;
}

function validCredential(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CREDENTIAL_LENGTH;
}

function hasRoom(key) {
  const keys = armedKeys();
  if (key === ACTIVE_KEY || keys.has(key)) return true;
  keys.delete(ACTIVE_KEY);
  return keys.size < MAX_REQUESTS - 1;
}

function disarm(key) {
  deferredAborts.get(key)?.abort();
  deferredAborts.delete(key);
  exitRequests.delete(key);
}

function arm(key, accessToken, sessionToken) {
  if (!validKey(key)) return { ok: false, error: 'Invalid Discord cleanup key.' };
  if (!validCredential(accessToken) || !validCredential(sessionToken)) {
    return { ok: false, error: 'Missing Discord cleanup credentials.' };
  }
  if (!hasRoom(key)) return { ok: false, error: 'Too many Discord cleanup requests.' };

  const body = new Blob([JSON.stringify({ token: sessionToken })], { type: 'application/json' });
  const request = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body,
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  };
  // Keep an immediate document-exit fallback even when deferred fetch is
  // unavailable or cannot reserve quota. No storage or worker message is
  // needed to start this request during browser shutdown.
  exitRequests.set(key, request);
  if (typeof globalThis.fetchLater !== 'function') {
    return { ok: true, armed: true, supported: false, reason: 'unsupported' };
  }

  const nextAbort = new AbortController();
  try {
    globalThis.fetchLater(DELETE_ENDPOINT, {
      ...request,
      signal: nextAbort.signal,
    });
  } catch (error) {
    nextAbort.abort();
    const reason = ['QuotaExceededError', 'TypeError', 'NotAllowedError'].includes(error?.name) ? error.name : 'Error';
    return { ok: true, armed: true, supported: false, reason };
  }

  // Keep this account's previous request armed until its replacement is known
  // to exist. Other accounts' requests are never touched.
  deferredAborts.get(key)?.abort();
  deferredAborts.set(key, nextAbort);
  return { ok: true, armed: true, supported: true };
}

globalThis.addEventListener('pagehide', () => {
  // The active account goes first; each account's request is independent.
  const requests = [...exitRequests].sort(([left], [right]) => Number(right === ACTIVE_KEY) - Number(left === ACTIVE_KEY));
  exitRequests.clear();
  for (const [key, request] of requests) {
    // Leave deferred requests armed as a second chance until a normal cleanup
    // has confirmed deletion. Both requests target the same session.
    try {
      const deletion = fetch(DELETE_ENDPOINT, { ...request, keepalive: true });
      reportCleanup(key, 'started');
      void deletion.then((response) => {
        reportCleanup(key, response.ok ? 'confirmed' : 'failed', response.status);
      }).catch(() => reportCleanup(key, 'failed'));
    } catch {
      reportCleanup(key, 'failed');
      // The worker's persisted session token remains available for a retry.
    }
  }
});

function handle(message) {
  const key = message.key ?? ACTIVE_KEY;
  switch (message.type) {
    case 'ARM':
      if (sealed && message.unseal !== true) return { ok: true, armed: false, closing: true };
      sealed = false;
      return arm(key, message.accessToken, message.sessionToken);
    case 'DISARM':
      disarm(key);
      return { ok: true, supported: typeof globalThis.fetchLater === 'function', remaining: armedKeys().size };
    case 'SEAL':
      sealed = armedKeys().size === 0;
      return { ok: true, sealed, remaining: armedKeys().size };
    case 'UNSEAL':
      sealed = false;
      return { ok: true };
    default:
      return null;
  }
}

function connect() {
  const port = chrome.runtime.connect({ name: PORT_NAME });
  activePort = port;

  port.onMessage.addListener((message) => {
    const requestId = message?.requestId;
    if (!requestId) return;
    const result = handle(message);
    if (result) reply(port, requestId, result);
  });

  port.onDisconnect.addListener(() => {
    if (activePort === port) activePort = null;
    setTimeout(connect, 250);
  });
}

connect();

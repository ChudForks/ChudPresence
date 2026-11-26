const DOCUMENT_PATH = 'discord-cleanup.html';
const DOCUMENT_URL = globalThis.chrome?.runtime?.getURL(DOCUMENT_PATH) || '';
const PORT_NAME = 'discord-shutdown-cleanup';
const RESPONSE_TIMEOUT_MS = 3_000;
// The active account's request. Each other account uses its own key, so its
// request is armed, replaced, and disarmed without touching the active one.
const ACTIVE_KEY = 'active';
const MAX_KEY_LENGTH = 128;

let cleanupPort = null;
let documentOperation = Promise.resolve();
let nextRequestId = 1;
const connectionWaiters = new Set();
const pendingResponses = new Map();
const cleanupObservers = new Set();
const activitySandboxLeases = new Set();

function serializeDocumentOperation(operation) {
  const result = documentOperation.then(operation);
  documentOperation = result.catch(() => {});
  return result;
}

function cleanupKey(key) {
  if (key === undefined) return ACTIVE_KEY;
  if (typeof key !== 'string' || !key || key.length > MAX_KEY_LENGTH) {
    throw new TypeError('Discord cleanup key must be a bounded string.');
  }
  return key;
}

/** Observe the active account's document-exit deletions. */
export function onShutdownCleanup(listener) {
  cleanupObservers.add(listener);
}

function rejectPendingResponses(message) {
  for (const { reject, timer } of pendingResponses.values()) {
    clearTimeout(timer);
    reject(new Error(message));
  }
  pendingResponses.clear();
}

globalThis.chrome?.runtime?.onConnect?.addListener((port) => {
  if (port.name !== PORT_NAME || port.sender?.url !== DOCUMENT_URL) return;

  cleanupPort = port;
  for (const resolve of connectionWaiters) resolve(port);
  connectionWaiters.clear();

  port.onMessage.addListener((message) => {
    if (message?.type === 'CLEANUP_EVENT' && ['started', 'confirmed', 'failed'].includes(message.state)) {
      // Diagnostics describe the active account; other accounts' deletions
      // are not recorded.
      if ((message.key ?? ACTIVE_KEY) !== ACTIVE_KEY) return;
      const httpStatus = Number.isInteger(message.httpStatus) && message.httpStatus >= 100 && message.httpStatus <= 599
        ? message.httpStatus : null;
      for (const observer of cleanupObservers) observer({ state: message.state, httpStatus });
      return;
    }
    const pending = pendingResponses.get(message?.replyTo);
    if (!pending) return;
    pendingResponses.delete(message.replyTo);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message);
    else pending.reject(new Error(message.error || 'Discord cleanup command failed.'));
  });

  port.onDisconnect.addListener(() => {
    if (cleanupPort !== port) return;
    cleanupPort = null;
    rejectPendingResponses('Discord cleanup document disconnected.');
  });
});

async function hasCleanupDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [DOCUMENT_URL],
  });
  return contexts.length > 0;
}

async function createCleanupDocument() {
  if (await hasCleanupDocument()) return;
  await chrome.offscreen.createDocument({
    url: DOCUMENT_PATH,
    reasons: ['BLOBS', 'WORKERS'],
    justification: 'Keep deferred Discord cleanup with a Blob request body and run isolated Activity sandbox workers.',
  });
}

export function ensureCleanupDocument() {
  return serializeDocumentOperation(createCleanupDocument);
}

export async function acquireActivitySandboxDocument(key) {
  if (typeof key !== 'string' || !key || key.length > 256) throw new TypeError('Activity sandbox document lease requires a bounded string key.');
  activitySandboxLeases.add(key);
  try { await ensureCleanupDocument(); }
  catch (error) { activitySandboxLeases.delete(key); throw error; }
}

export function releaseActivitySandboxDocument(key) {
  // Keep the shared document alive after the last sandbox exits: a restarted
  // service worker may not know whether its Discord shutdown fallback is armed.
  // A normal Discord disarm can close an idle document safely.
  return activitySandboxLeases.delete(key);
}

function waitForCleanupPort() {
  if (cleanupPort) return Promise.resolve(cleanupPort);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      connectionWaiters.delete(onConnect);
      reject(new Error('Discord cleanup document did not connect.'));
    }, RESPONSE_TIMEOUT_MS);
    const onConnect = (port) => {
      clearTimeout(timer);
      resolve(port);
    };
    connectionWaiters.add(onConnect);
  });
}

async function postCommand(command) {
  const port = await waitForCleanupPort();
  const requestId = nextRequestId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingResponses.delete(requestId);
      reject(new Error('Discord cleanup command timed out.'));
    }, RESPONSE_TIMEOUT_MS);
    pendingResponses.set(requestId, { resolve, reject, timer });
    try {
      port.postMessage({ ...command, requestId });
    } catch (error) {
      clearTimeout(timer);
      pendingResponses.delete(requestId);
      reject(error);
    }
  });
}

async function sendCommand(command) {
  await ensureCleanupDocument();
  return postCommand(command);
}

/**
 * Arm one deletion request in the offscreen document, replacing only the
 * request armed under the same key. Without a key it is the active account's.
 */
export async function armShutdownCleanup(accessToken, sessionToken, key = ACTIVE_KEY) {
  const command = { type: 'ARM', key: cleanupKey(key), accessToken, sessionToken };
  let result = await sendCommand(command);
  if (result.closing) {
    // Another disarm sealed the idle document to close it. Arm in a fresh one
    // once that close finishes; no close can run while this is queued.
    result = await serializeDocumentOperation(async () => {
      await createCleanupDocument();
      return postCommand({ ...command, unseal: true });
    });
  }
  // The document also owns a pagehide/keepalive fallback. Closing it when
  // fetchLater is unsupported would send cleanup while presence is active.
  return {
    armed: result.armed === true,
    deferred: result.supported === true,
    reason: ['unsupported', 'QuotaExceededError', 'TypeError', 'NotAllowedError', 'Error'].includes(result.reason)
      ? result.reason : '',
  };
}

// Closing the document sends every request still armed in it, so it closes
// only when the page itself confirms that none is.
async function closeIdleDocument() {
  if (activitySandboxLeases.size || !await hasCleanupDocument()) return;
  const { sealed } = await postCommand({ type: 'SEAL' });
  if (!sealed) return;
  // Acquisition marks a lease before entering this queue. Check again after
  // sealing so no live worker is closed while that round trip awaits.
  if (activitySandboxLeases.size) {
    await postCommand({ type: 'UNSEAL' });
    return;
  }
  const port = cleanupPort;
  await chrome.offscreen.closeDocument();
  // A replacement document must not be mistaken for this closed one.
  if (cleanupPort === port) {
    cleanupPort = null;
    rejectPendingResponses('Discord cleanup document closed.');
  }
}

/** Disarm the request under this key (the active account's by default). */
export async function disarmShutdownCleanup(key = ACTIVE_KEY) {
  const target = cleanupKey(key);
  if (!await hasCleanupDocument()) return;
  const result = await sendCommand({ type: 'DISARM', key: target });
  // Other accounts' requests keep the document open.
  if (result.remaining > 0) return;
  await serializeDocumentOperation(closeIdleDocument);
}

// Which catalog versions update an installed Activity, and what each update can reach that
// the installed version cannot. The Activity Library and the popup share these.
import { compareActivityVersions, isSupportedActivityApiVersion, missingActivityFeatures } from './activity-validator.js';

/** Why this version of ChudPresence cannot install a catalog entry, or '' when it can. */
export function catalogEntryCompatibility(entry, extensionVersion) {
  if (!isSupportedActivityApiVersion(entry?.apiVersion)) return `Requires Activity API v${entry?.apiVersion}`;
  if (entry.minExtensionVersion && compareActivityVersions(extensionVersion, entry.minExtensionVersion) < 0) {
    return `Requires ChudPresence v${entry.minExtensionVersion} or newer`;
  }
  // The catalog loader could not read this entry, so it cannot be installed.
  if (entry.unsupportedBy !== undefined) return 'Requires a newer version of ChudPresence';
  return '';
}

export function hasNewerCatalogVersion(entry, record) {
  // Local packages can share a catalog ID, including locally downgraded copies.
  return Boolean(record && entry?.id === record.id && compareActivityVersions(entry.version, record.version) > 0);
}

/** The installed Activities with a newer catalog version this ChudPresence can install, in catalog order. */
export function availableActivityUpdates(catalog, installed, extensionVersion) {
  const records = new Map((Array.isArray(installed) ? installed : []).map((record) => [record?.id, record]));
  return (catalog?.activities || []).flatMap((entry) => {
    const record = records.get(entry?.id);
    return record && !catalogEntryCompatibility(entry, extensionVersion) && hasNewerCatalogVersion(entry, record)
      ? [{ entry, record }] : [];
  });
}

function parseMatchPattern(pattern) {
  if (pattern === '<all_urls>') return { scheme: '*', host: '*', path: '/*' };
  const match = /^([a-z*]+):\/\/([^/]*)(\/.*)$/i.exec(typeof pattern === 'string' ? pattern : '');
  return match ? { scheme: match[1].toLowerCase(), host: match[2].toLowerCase(), path: match[3] } : null;
}

/** Whether every address `narrow` matches is also matched by `broad`. */
export function matchPatternCovers(broad, narrow) {
  if (broad === narrow) return true;
  const outer = parseMatchPattern(broad);
  const inner = parseMatchPattern(narrow);
  if (!outer || !inner) return false;
  if (outer.scheme !== inner.scheme && !(outer.scheme === '*' && ['http', 'https'].includes(inner.scheme))) return false;
  if (outer.host !== '*') {
    if (inner.host === '*') return false;
    if (outer.host.startsWith('*.')) {
      const domain = outer.host.slice(2);
      const host = inner.host.startsWith('*.') ? inner.host.slice(2) : inner.host;
      if (host !== domain && !host.endsWith(`.${domain}`)) return false;
    } else if (outer.host !== inner.host) return false;
  }
  // A wildcard in the narrow path is matched like any other character, so it is covered only
  // where the broad path also has one.
  const path = new RegExp(`^${outer.path.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return path.test(inner.path);
}

function captureText(name, capture) {
  return `${name}: ${capture.read}${capture.attribute ? ' ' + capture.attribute : ''}${capture.path ? ' at ' + capture.path.join('.') : ''} from ${capture.selector}${capture.all ? ' (all matches)' : ''}`;
}

// A capture is the same read while it keeps its name and the kind of value it reads. A new
// selector for the same value is how Activities keep up with a site's changes.
function captureKey(prefix, name, capture) {
  return `${prefix}:${name}:${capture.read}:${capture.attribute || ''}:${capture.all ? 'all' : 'one'}`;
}

/** What a V2 Activity's page access lets it read, one item per read. */
export function pageAccessReads(pageAccess, settings) {
  if (!pageAccess || typeof pageAccess !== 'object') return [];
  const reads = [];
  if (pageAccess.url) reads.push({ key: 'url', text: 'Page origin and path' });
  if (pageAccess.title === true) reads.push({ key: 'title', text: 'Page title (the text on the browser tab)' });
  else if (pageAccess.title?.setting) {
    const gate = Array.isArray(settings) ? settings.find((setting) => setting?.id === pageAccess.title.setting) : null;
    reads.push({ key: `title:${pageAccess.title.setting}`,
      text: `Page title (the text on the browser tab), only while its “${gate?.label || pageAccess.title.setting}” setting is on` });
  }
  if (pageAccess.media) reads.push({ key: 'media', text: 'Media playback and visibility' });
  for (const name of Array.isArray(pageAccess.queryParameters) ? pageAccess.queryParameters : []) {
    reads.push({ key: `query:${name}`, text: `Query parameter: ${name}` });
  }
  for (const [name, capture] of Object.entries(pageAccess.selectors || {})) {
    reads.push({ key: captureKey('selector', name, capture), text: captureText(name, capture) });
  }
  for (const [name, scope] of Object.entries(pageAccess.mediaScopes || {})) {
    reads.push({ key: `scope:${name}`,
      text: `${name}: single-player container ${scope.container}, up to ${scope.ancestors} ancestors${scope.exclude ? ', stop at ' + scope.exclude : ''}` });
    for (const [field, capture] of Object.entries(scope.selectors || {})) {
      reads.push({ key: captureKey(`scope:${name}`, field, capture), text: captureText(`${name}.${field}`, capture) });
    }
  }
  return reads;
}

/**
 * How a catalog version's access differs from the installed Activity's. What it adds:
 * - `sites`: websites or pages it runs on, beyond the ones the installed version covers
 * - `network`: addresses it can send requests to
 * - `pageReads`: what a sandboxed (V2) Activity reads from pages
 * - `trustedCode`: a sandboxed Activity becomes trusted V1 code, which can read whole pages
 * `removed` holds the sites, network addresses and page reads it no longer uses, and
 * `sandboxed` says a trusted V1 Activity becomes a sandboxed V2 one.
 * Servers a person adds to a user-configured Activity are theirs, so they never change here.
 */
export function activityUpdateAccess(record, entry) {
  const covered = (patterns, pattern) => patterns.some((existing) => matchPatternCovers(existing, pattern));
  const configured = entry?.siteAccess === 'user-configured' || record?.siteAccess === 'user-configured';
  const installedSites = configured || !Array.isArray(record?.matches) ? [] : record.matches;
  const updateSites = configured || !Array.isArray(entry?.matches) ? [] : entry.matches;
  const installedNetwork = Array.isArray(record?.network) ? record.network : [];
  const updateNetwork = Array.isArray(entry?.network) ? entry.network : [];
  const wasSandboxed = record?.apiVersion === 2;
  const isSandboxed = entry?.apiVersion === 2;
  let pageReads = [];
  let removedReads = [];
  if (wasSandboxed && isSandboxed) {
    const before = pageAccessReads(record.pageAccess, record.settings);
    const after = pageAccessReads(entry.pageAccess, entry.settings);
    const beforeKeys = new Set(before.map(({ key }) => key));
    const afterKeys = new Set(after.map(({ key }) => key));
    const gatedTitle = after.find(({ key }) => key.startsWith('title:'));
    // A title read only while a setting is on is narrower than one that is always read.
    pageReads = after.filter(({ key }) => !beforeKeys.has(key) && !(key.startsWith('title:') && beforeKeys.has('title')))
      .map(({ text }) => text);
    removedReads = before.filter(({ key }) => !afterKeys.has(key) && !(key.startsWith('title:') && afterKeys.has('title')))
      .map(({ key, text }) => key === 'title' && gatedTitle
        ? `${text}, now ${gatedTitle.text.slice(gatedTitle.text.indexOf('only while'))}` : text);
  }
  return {
    sites: updateSites.filter((pattern) => !covered(installedSites, pattern)),
    network: updateNetwork.filter((pattern) => !covered(installedNetwork, pattern)),
    pageReads,
    trustedCode: wasSandboxed && !isSandboxed,
    removed: {
      sites: installedSites.filter((pattern) => !covered(updateSites, pattern)),
      network: installedNetwork.filter((pattern) => !covered(updateNetwork, pattern)),
      pageReads: removedReads,
    },
    sandboxed: !wasSandboxed && isSandboxed,
  };
}

export function hasNewActivityAccess(access) {
  return Boolean(access && (access.trustedCode || access.sites?.length || access.network?.length || access.pageReads?.length));
}

/** Whether an update adds or gives up any access. */
export function hasActivityAccessChanges(access) {
  return hasNewActivityAccess(access) || Boolean(access && (access.sandboxed
    || access.removed?.sites?.length || access.removed?.network?.length || access.removed?.pageReads?.length));
}

/**
 * Why an update should be reviewed in the Activity Library rather than applied by Update all,
 * or '' when it can be applied as it is:
 * - 'access': it adds or gives up access, which the Library lists before updating
 * - 'local': it replaces a package the person loaded from their own files
 * - 'features': it would turn off a feature the installed copy has, which the Library names first
 */
export function updateReviewReason(record, entry, extensionVersion) {
  return updateReviewReasons(record, entry, extensionVersion)[0] || '';
}

/** Every reason an update waits for review, in the order the Library asks about them. */
export function updateReviewReasons(record, entry, extensionVersion) {
  const reasons = [];
  if (hasActivityAccessChanges(activityUpdateAccess(record, entry))) reasons.push('access');
  if (!record?.source?.type || record.source.type === 'local') reasons.push('local');
  const missing = missingActivityFeatures(entry, extensionVersion);
  if (missing) {
    const known = new Set((record?.missingFeatures?.features || []).map((feature) => feature.name.toLowerCase()));
    if (!record?.missingFeatures || missing.features.some((feature) => !known.has(feature.name.toLowerCase()))) reasons.push('features');
  }
  return reasons;
}

/** The access an update adds, then the access it gives up, as titled lists in the order the Library shows them. */
export function activityUpdateAccessGroups(access) {
  if (!access) return [];
  const removed = access.removed || {};
  return [
    ...(access.trustedCode ? [{ change: 'added', kind: 'code', title: 'Leaves the sandbox',
      detail: 'This version is trusted V1 code. It can read whole pages on its websites instead of only the fields it declares.', items: [] }] : []),
    ...(access.sites?.length ? [{ change: 'added', kind: 'sites', title: 'Runs on new websites or pages', items: access.sites }] : []),
    ...(access.network?.length ? [{ change: 'added', kind: 'network', title: 'Sends requests to new addresses', items: access.network }] : []),
    ...(access.pageReads?.length ? [{ change: 'added', kind: 'reads', title: 'Reads more from pages', items: access.pageReads }] : []),
    ...(access.sandboxed ? [{ change: 'removed', kind: 'code', title: 'Moves into the sandbox',
      detail: 'This version is a sandboxed V2 Activity. It reads only the page fields it declares.', items: [] }] : []),
    ...(removed.sites?.length ? [{ change: 'removed', kind: 'sites', title: 'No longer runs on these websites or pages', items: removed.sites }] : []),
    ...(removed.network?.length ? [{ change: 'removed', kind: 'network', title: 'No longer sends requests to these addresses', items: removed.network }] : []),
    ...(removed.pageReads?.length ? [{ change: 'removed', kind: 'reads', title: 'Reads less from pages', items: removed.pageReads }] : []),
  ];
}

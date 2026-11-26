import {
  isSupportedActivityApiVersion,
  MAX_ACTIVITY_SOURCE_BYTES,
  activityBannerType,
  compareActivityVersions,
  isActivityBannerImage,
  isActivityId,
  isSemanticVersion,
  validateActivityExtensionFeatures,
  validateMatchPattern,
  validateActivityMetadata,
  validateActivitySource,
} from './activity-validator.js';
import { ACTIVITY_KIND_VALUES } from './activity-contract.generated.js';
import {
  ACTIVITY_BANNER_FILES, MAX_ACTIVITY_BANNER_BYTES, MAX_ACTIVITY_ICON_BYTES, MAX_ACTIVITY_METADATA_BYTES,
} from './activity-contract.generated.js';
import { validateActivityV2PageAccess } from './activity-v2-page.js';
import { settingsUiProblem } from './activity-settings.js';
import { hasConfiguredSiteAccess } from './activity-sites.js';

// Moved to the validator, which checks versions in metadata; kept here for existing callers.
export { compareActivityVersions };

export const ACTIVITY_REPOSITORIES = Object.freeze([
  'ChudPresence-Activities',
  'ChudPresence-Activities-V2',
].map((name) => Object.freeze({
  owner: 'ChudForks',
  name,
  branch: 'main',
  baseUrl: `https://raw.githubusercontent.com/ChudForks/${name}/main/`,
  rawBaseUrl: `https://raw.githubusercontent.com/ChudForks/${name}/`,
  apiBaseUrl: `https://api.github.com/repos/ChudForks/${name}/`,
  catalogPath: 'catalog.json',
})));

export const ACTIVITY_REPOSITORY = ACTIVITY_REPOSITORIES[0];

function repositoryId(repository) {
  return `${repository.owner}/${repository.name}`;
}

export function getActivityRepository(id) {
  return ACTIVITY_REPOSITORIES.find((repository) => repositoryId(repository) === id);
}

function validRevision(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function validCatalogSource(source) {
  return source && getActivityRepository(source.repository) && validRevision(source.revision);
}

function catalogSources(catalog) {
  return catalog?.sources || (validRevision(catalog?.revision)
    ? [{ repository: repositoryId(ACTIVITY_REPOSITORY), revision: catalog.revision }]
    : []);
}

const CATALOG_CACHE_KEY = 'activityCatalogCache';
const CATALOG_FETCHED_KEY = 'activityCatalogFetchedAt';
const MAX_CATALOG_BYTES = 1024 * 1024;
const MAX_METADATA_BYTES = MAX_ACTIVITY_METADATA_BYTES;
const MAX_ICON_BYTES = MAX_ACTIVITY_ICON_BYTES;
const DEFAULT_MEDIA_KINDS = new Set(ACTIVITY_KIND_VALUES);

function extensionApi() {
  return globalThis.browser || globalThis.chrome;
}

function safeRepositoryPath(path, activityId, filename) {
  return typeof path === 'string' && path === `activities/${activityId}/${filename}`;
}

/** The banner filename a catalog entry points at, or '' when its path is not package-local. */
function catalogBannerFile(entry) {
  return ACTIVITY_BANNER_FILES.find((file) => safeRepositoryPath(entry?.banner, entry?.id, file)) || '';
}

function validStringList(value, maxItems, maxLength, pattern = null) {
  return Array.isArray(value) && value.length <= maxItems && new Set(value).size === value.length &&
    value.every((item) => typeof item === 'string' && item.trim() === item && item.length > 0 &&
      item.length <= maxLength && (!pattern || pattern.test(item)));
}

function validHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function canonicalJson(value) {
  return JSON.stringify(value, (_key, nested) => {
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return nested;
    return Object.fromEntries(Object.keys(nested).sort().map((key) => [key, nested[key]]));
  });
}

// What is kept of a catalog entry this version cannot read: only fields checked
// here, so nothing unchecked from that entry is stored, shown, or installed.
// unsupportedBy records the version that could not read it; the entry is listed
// as incompatible. Returns null when even these fields cannot be trusted.
function unsupportedCatalogEntry(entry, extensionVersion) {
  if (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 80 ||
      !isSemanticVersion(entry.version) || !Number.isInteger(entry.apiVersion) || entry.apiVersion < 1) return null;
  const icon = safeRepositoryPath(entry.icon, entry.id, 'icon.png') && /^[a-f0-9]{64}$/i.test(entry.iconSha256 || '');
  return {
    id: entry.id, name: entry.name, version: entry.version, apiVersion: entry.apiVersion,
    ...(typeof entry.description === 'string' && entry.description.length <= 500 ? { description: entry.description } : {}),
    ...(isSemanticVersion(entry.minExtensionVersion) ? { minExtensionVersion: entry.minExtensionVersion } : {}),
    ...(typeof entry.category === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(entry.category) ? { category: entry.category } : {}),
    ...(icon ? { icon: entry.icon, iconSha256: entry.iconSha256 } : {}),
    ...(entry.catalogSource !== undefined ? { catalogSource: entry.catalogSource } : {}),
    unsupportedBy: extensionVersion,
  };
}

// Throws when an entry is invalid. A lenient check, for the running extension,
// accepts settings UI fields a later version added, as installing does.
function checkCatalogEntry(entry, { lenient = false } = {}) {
  if (!safeRepositoryPath(entry.metadata, entry.id, 'metadata.json') ||
      !safeRepositoryPath(entry.entry, entry.id, 'activity.js') ||
      !/^[a-f0-9]{64}$/i.test(entry.metadataSha256 || '') ||
      !/^[a-f0-9]{64}$/i.test(entry.sha256 || '')) {
    throw new Error(`The catalog entry for ${entry.id} has invalid paths or integrity hashes.`);
  }
  if (typeof entry.name !== 'string' || typeof entry.description !== 'string' ||
      typeof entry.version !== 'string' || !Number.isInteger(entry.apiVersion) || entry.apiVersion < 1 ||
      entry.name.length > 80 || entry.description.length > 500 ||
      !isSemanticVersion(entry.version) ||
      !Array.isArray(entry.matches) || entry.matches.length < 1 || entry.matches.length > 32 ||
      new Set(entry.matches).size !== entry.matches.length || !entry.matches.every(validateMatchPattern)) {
    throw new Error(`The catalog entry for ${entry.id} is missing required display or API fields.`);
  }
  if (entry.siteAccess !== undefined && (!hasConfiguredSiteAccess(entry) ||
      (entry.frames !== undefined && entry.frames !== 'top'))) {
    throw new Error(`The catalog entry for ${entry.id} has invalid user-configured site access.`);
  }
  if (entry.minExtensionVersion !== undefined && !isSemanticVersion(entry.minExtensionVersion)) {
    throw new Error(`The catalog entry for ${entry.id} has an invalid minimum extension version.`);
  }
  if (entry.apiVersion === 2) {
    try { validateActivityV2PageAccess(entry.pageAccess); }
    catch { throw new Error(`The catalog entry for ${entry.id} has invalid page access declarations.`); }
  }
  if (entry.network !== undefined &&
      (!Array.isArray(entry.network) || entry.network.length > 32 ||
       new Set(entry.network).size !== entry.network.length ||
       !entry.network.every(validateMatchPattern) ||
       entry.network.some((pattern) => /^(?:https:\/\/)(?:\*\.)?(?:[^/]*\.)?(?:discord\.com|discordapp\.com|discordapp\.net)\//i.test(pattern)))) {
    throw new Error(`The catalog entry for ${entry.id} has invalid network permissions.`);
  }
  if (entry.category !== undefined &&
      (typeof entry.category !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(entry.category))) {
    throw new Error(`The catalog entry for ${entry.id} has an invalid category.`);
  }
  if (entry.defaultMediaKind !== undefined &&
      !DEFAULT_MEDIA_KINDS.has(entry.defaultMediaKind)) {
    throw new Error(`The catalog entry for ${entry.id} has an invalid default media kind.`);
  }
  if (entry.settingsUi !== undefined && settingsUiProblem(entry.settingsUi, { lenient })) {
    throw new Error(`The catalog entry for ${entry.id} has invalid settings UI labels, hidden options, or alternative display.`);
  }
  try { validateActivityExtensionFeatures(entry, { lenient }); }
  catch (error) { throw new Error(`The catalog entry for ${entry.id} is invalid: ${error.message}`); }
  if (entry.author !== undefined &&
      (!entry.author || typeof entry.author !== 'object' || Array.isArray(entry.author) ||
       typeof entry.author.name !== 'string' || !entry.author.name.trim() || entry.author.name.length > 80 ||
       Object.keys(entry.author).some((key) => !['name', 'url'].includes(key)) ||
       (entry.author.url !== undefined && !validHttpsUrl(entry.author.url)))) {
    throw new Error(`The catalog entry for ${entry.id} has an invalid author.`);
  }
  if (entry.aliases !== undefined && !validStringList(entry.aliases, 32, 80)) {
    throw new Error(`The catalog entry for ${entry.id} has invalid aliases.`);
  }
  if (entry.tags !== undefined && !validStringList(entry.tags, 32, 32, /^[a-z0-9][a-z0-9-]{0,31}$/)) {
    throw new Error(`The catalog entry for ${entry.id} has invalid tags.`);
  }
  if (entry.excludeMatches !== undefined &&
      (!Array.isArray(entry.excludeMatches) || entry.excludeMatches.length > 32 ||
       new Set(entry.excludeMatches).size !== entry.excludeMatches.length || !entry.excludeMatches.every(validateMatchPattern))) {
    throw new Error(`The catalog entry for ${entry.id} has invalid excludeMatches.`);
  }
  if (entry.contributors !== undefined &&
      (!Array.isArray(entry.contributors) || entry.contributors.length > 16 || entry.contributors.some((person) =>
        !person || typeof person !== 'object' || Array.isArray(person) || typeof person.name !== 'string' ||
        !person.name.trim() || person.name.length > 80 || Object.keys(person).some((key) => !['name', 'url'].includes(key)) ||
        (person.url !== undefined && !validHttpsUrl(person.url))))) {
    throw new Error(`The catalog entry for ${entry.id} has invalid contributors.`);
  }
  for (const field of ['serviceUrl', 'homepage', 'repository']) {
    if (entry[field] !== undefined && !validHttpsUrl(entry[field])) {
      throw new Error(`The catalog entry for ${entry.id} has an invalid ${field}.`);
    }
  }
  if ((entry.icon === undefined && entry.iconSha256 !== undefined) ||
      (entry.icon !== undefined &&
       (!safeRepositoryPath(entry.icon, entry.id, 'icon.png') || !/^[a-f0-9]{64}$/i.test(entry.iconSha256 || '')))) {
    throw new Error(`The catalog entry for ${entry.id} has an invalid icon path or integrity hash.`);
  }
  if ((entry.banner === undefined && entry.bannerSha256 !== undefined) ||
      (entry.banner !== undefined &&
       (!catalogBannerFile(entry) || !/^[a-f0-9]{64}$/i.test(entry.bannerSha256 || '')))) {
    throw new Error(`The catalog entry for ${entry.id} has an invalid banner path or integrity hash.`);
  }
}

/**
 * Validate a catalog. Without extensionVersion every entry must be fully valid,
 * which is what authoring tools want. With the running extensionVersion, one
 * entry this version cannot read (typically an Activity using a later API
 * addition) no longer rejects the catalog: that entry is reduced to the checked
 * fields of unsupportedCatalogEntry and listed as incompatible, or left out
 * when it has no usable name and version. Every other entry loads as usual.
 * Catalog format, repository sources, and entry IDs are always strict.
 */
export function validateCatalog(value, { extensionVersion = '' } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 ||
      !Array.isArray(value.activities) || value.activities.length > 2000) {
    throw new Error('The Activities repository catalog has an unsupported format.');
  }
  if (value.revision !== undefined && !validRevision(value.revision)) {
    throw new Error('The Activities repository catalog has an invalid repository revision.');
  }
  if (value.sources !== undefined && (!Array.isArray(value.sources) ||
      value.sources.length > ACTIVITY_REPOSITORIES.length ||
      !value.sources.every(validCatalogSource) ||
      new Set(value.sources.map((source) => source.repository)).size !== value.sources.length)) {
    throw new Error('The Activities catalog has invalid repository sources.');
  }
  const lenient = isSemanticVersion(extensionVersion);
  const seen = new Set();
  let activities = null;
  for (const [index, entry] of value.activities.entries()) {
    if (!entry || typeof entry !== 'object' || !isActivityId(entry.id) || seen.has(entry.id)) {
      throw new Error('The Activities repository catalog contains an invalid or duplicate entry.');
    }
    seen.add(entry.id);
    if ((entry.catalogSource !== undefined && !validCatalogSource(entry.catalogSource)) ||
        (value.sources !== undefined && !value.sources.some((source) =>
          source.repository === entry.catalogSource?.repository && source.revision === entry.catalogSource?.revision))) {
      throw new Error(`The catalog entry for ${entry.id} has an invalid repository source.`);
    }
    let checked = entry;
    if (entry.unsupportedBy !== undefined) {
      // Only this loader writes unsupportedBy, into its cache. It is kept only as
      // the exact reduced entry for the running version. One written by another
      // version is stale and is left out until the next refresh lists it again.
      if (!lenient) throw new Error(`The catalog entry for ${entry.id} is marked as unsupported.`);
      const reduced = unsupportedCatalogEntry(entry, extensionVersion);
      if (entry.unsupportedBy !== extensionVersion || !reduced || canonicalJson(reduced) !== canonicalJson(entry)) checked = null;
    } else {
      try { checkCatalogEntry(entry, { lenient }); }
      catch (error) {
        if (!lenient) throw error;
        checked = unsupportedCatalogEntry(entry, extensionVersion);
      }
    }
    if (checked !== entry) activities ??= value.activities.slice(0, index);
    if (activities && checked) activities.push(checked);
  }
  return activities ? { ...value, activities } : value;
}

function repositoryUrl(path, baseUrl) {
  const url = new URL(path, baseUrl);
  const base = new URL(baseUrl);
  if (!ACTIVITY_REPOSITORIES.some((repository) => base.href.startsWith(repository.rawBaseUrl)) ||
      url.origin !== base.origin || !url.pathname.startsWith(base.pathname) || url.search || url.hash) {
    throw new Error('Activity repository path is outside the configured repository.');
  }
  return url;
}

async function responseText(path, maxBytes, baseUrl) {
  const url = repositoryUrl(path, baseUrl);
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json, text/plain;q=0.9' },
  });
  if (!response.ok) throw new Error(`Activity repository returned HTTP ${response.status}.`);
  const declaredSize = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) throw new Error('Repository file exceeds its size limit.');
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error('Repository file exceeds its size limit.');
  return text;
}

async function responseBytes(path, maxBytes, baseUrl, { type = 'image/png', label = 'icon' } = {}) {
  const url = repositoryUrl(path, baseUrl);
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: type },
  });
  if (!response.ok) throw new Error(`Activity repository returned HTTP ${response.status}.`);
  const declaredSize = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) throw new Error(`Repository ${label} exceeds its size limit.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new Error(`Repository ${label} exceeds its size limit.`);
  return bytes;
}

async function sha256(value) {
  const input = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const bytes = await crypto.subtle.digest('SHA-256', input);
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function repositoryRevision(repository) {
  const response = await fetch(new URL(`commits/${repository.branch}`, repository.apiBaseUrl), {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!response.ok) throw new Error(`Could not resolve the Activities repository revision (HTTP ${response.status}).`);
  const result = await response.json();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(result?.sha || '')) {
    throw new Error('The Activities repository returned an invalid commit revision.');
  }
  return result.sha.toLowerCase();
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

// The running extension's version, or '' where it is unknown (strict validation).
function runningExtensionVersion() {
  try {
    const version = extensionApi()?.runtime?.getManifest?.()?.version;
    return isSemanticVersion(version) ? version : '';
  } catch { return ''; }
}

function storageApi() {
  const storage = extensionApi()?.storage?.local;
  if (!storage) throw new Error('Extension storage is unavailable.');
  return storage;
}

export async function readCatalogCache() {
  const result = await storageApi().get([CATALOG_CACHE_KEY, CATALOG_FETCHED_KEY]);
  const catalog = result[CATALOG_CACHE_KEY];
  if (!catalog) return { catalog: null, fetchedAt: 0 };
  try {
    return { catalog: validateCatalog(catalog, { extensionVersion: runningExtensionVersion() }), fetchedAt: Number(result[CATALOG_FETCHED_KEY]) || 0 };
  } catch {
    return { catalog: null, fetchedAt: 0 };
  }
}

export async function fetchCatalog({ force = false } = {}) {
  const cached = await readCatalogCache();
  if (!force && cached.catalog?.sources?.length === ACTIVITY_REPOSITORIES.length) {
    return { ...cached, fromCache: true, warnings: [] };
  }
  const results = await Promise.allSettled(ACTIVITY_REPOSITORIES.map(async (repository) => {
    const revision = await repositoryRevision(repository);
    const immutableBase = `${repository.rawBaseUrl}${revision}/`;
    const text = await responseText(repository.catalogPath, MAX_CATALOG_BYTES, immutableBase);
    const catalog = validateCatalog({ ...JSON.parse(text), revision }, { extensionVersion: runningExtensionVersion() });
    const source = { repository: repositoryId(repository), revision };
    return { source, activities: catalog.activities.map((entry) => ({ ...entry, catalogSource: source })) };
  }));
  const sources = [];
  const activities = new Map();
  const warnings = [];
  for (const [index, result] of results.entries()) {
    const id = repositoryId(ACTIVITY_REPOSITORIES[index]);
    let sourceCatalog;
    if (result.status === 'fulfilled') {
      sourceCatalog = result.value;
    } else {
      const source = catalogSources(cached.catalog).find((source) => source.repository === id);
      warnings.push(`Could not refresh ${id}. ${source ? 'Using its cached Activities. ' : ''}${result.reason.message}`);
      if (!source) continue;
      sourceCatalog = { source, activities: cached.catalog.activities
        .filter((entry) => (entry.catalogSource?.repository || repositoryId(ACTIVITY_REPOSITORY)) === id)
        .map((entry) => ({ ...entry, catalogSource: source })) };
    }
    sources.push(sourceCatalog.source);
    // Activity IDs are shared across the library. Prefer the V2 repository on a collision.
    for (const entry of sourceCatalog.activities) {
      // An entry this version cannot read never replaces one it can.
      if (entry.unsupportedBy === undefined || !activities.has(entry.id)) activities.set(entry.id, entry);
    }
  }
  if (results.every((result) => result.status === 'rejected')) throw new Error(warnings.join(' '));
  const catalog = validateCatalog({ schemaVersion: 1, sources, activities: [...activities.values()] },
    { extensionVersion: runningExtensionVersion() });
  const fetchedAt = Date.now();
  await storageApi().set({
    [CATALOG_CACHE_KEY]: catalog,
    [CATALOG_FETCHED_KEY]: fetchedAt,
  });
  return { catalog, fetchedAt, fromCache: false, warnings };
}

export function activityCatalogIconUrl({ id, icon, catalogSource }) {
  if (!isActivityId(id) || !safeRepositoryPath(icon, id, 'icon.png')) return '';
  if (catalogSource !== undefined && !validCatalogSource(catalogSource)) return '';
  const repository = catalogSource ? getActivityRepository(catalogSource.repository) : ACTIVITY_REPOSITORY;
  const baseUrl = catalogSource ? `${repository.rawBaseUrl}${catalogSource.revision}/` : repository.baseUrl;
  return new URL(icon, baseUrl).href;
}

/** The address of a catalog Activity's banner at its pinned repository revision. */
export function activityCatalogBannerUrl({ id, banner, catalogSource }) {
  if (!isActivityId(id) || !catalogBannerFile({ id, banner })) return '';
  if (catalogSource !== undefined && !validCatalogSource(catalogSource)) return '';
  const repository = catalogSource ? getActivityRepository(catalogSource.repository) : ACTIVITY_REPOSITORY;
  const baseUrl = catalogSource ? `${repository.rawBaseUrl}${catalogSource.revision}/` : repository.baseUrl;
  return new URL(banner, baseUrl).href;
}

export async function downloadActivity(activityId, catalog) {
  const entry = catalog?.activities?.find((item) => item.id === activityId);
  if (!entry) throw new Error(`Activity ${activityId} is not present in the catalog.`);
  if (entry.unsupportedBy !== undefined) throw new Error('This Activity needs a newer version of ChudPresence.');
  if (entry.catalogSource !== undefined && !validCatalogSource(entry.catalogSource)) {
    throw new Error('Activity catalog does not identify a valid repository source.');
  }
  const repository = entry.catalogSource ? getActivityRepository(entry.catalogSource.repository) : ACTIVITY_REPOSITORY;
  const revision = entry.catalogSource?.revision || catalog.revision || await repositoryRevision(repository);
  if (!validRevision(revision)) {
    throw new Error('Activity catalog does not identify a valid repository revision.');
  }
  const immutableBase = `${repository.rawBaseUrl}${revision}/`;
  const bannerFile = catalogBannerFile(entry);
  if (entry.banner !== undefined && !bannerFile) throw new Error('Activity catalog has an invalid banner path.');
  const [metadataText, source, iconBytes, bannerBytes] = await Promise.all([
    responseText(entry.metadata, MAX_METADATA_BYTES, immutableBase),
    responseText(entry.entry, MAX_ACTIVITY_SOURCE_BYTES, immutableBase),
    entry.icon ? responseBytes(entry.icon, MAX_ICON_BYTES, immutableBase) : Promise.resolve(null),
    bannerFile ? responseBytes(entry.banner, MAX_ACTIVITY_BANNER_BYTES, immutableBase,
      { type: activityBannerType(bannerFile), label: 'banner' }) : Promise.resolve(null),
  ]);
  if (await sha256(metadataText) !== entry.metadataSha256.toLowerCase()) {
    throw new Error('Activity metadata integrity check failed.');
  }
  if (await sha256(source) !== entry.sha256.toLowerCase()) {
    throw new Error('Activity code integrity check failed.');
  }
  if (iconBytes && await sha256(iconBytes) !== entry.iconSha256.toLowerCase()) {
    throw new Error('Activity icon integrity check failed.');
  }
  if (bannerBytes && (await sha256(bannerBytes) !== entry.bannerSha256.toLowerCase() ||
      !isActivityBannerImage(bannerFile, bannerBytes))) {
    throw new Error('Activity banner integrity check failed.');
  }
  let metadata;
  let packageMetadata;
  try {
    packageMetadata = JSON.parse(metadataText);
    metadata = validateActivityMetadata(packageMetadata, { lenient: true });
  } catch (error) {
    throw new Error(`Activity metadata is invalid: ${error.message}`);
  }
  validateActivitySource(source);
  const comparableFields = ['name', 'description', 'version', 'apiVersion', 'minExtensionVersion',
    'recommendedExtensionVersion', 'optionalFeatures', 'matches',
    'category', 'aliases', 'tags', 'excludeMatches', 'author', 'contributors',
    'serviceUrl', 'homepage', 'repository', 'presence', 'defaultMediaKind',
    'frames', 'network', 'settings', 'settingsUi', 'pageAccess', 'siteAccess'];
  const mismatch = comparableFields.find((field) =>
    canonicalJson(packageMetadata[field]) !== canonicalJson(entry[field]));
  if (!isSupportedActivityApiVersion(metadata.apiVersion) || metadata.id !== entry.id ||
      mismatch || Boolean(metadata.icon) !== Boolean(iconBytes)) {
    const field = metadata.id !== entry.id ? 'id' : mismatch || 'icon or API version';
    const error = new Error(`Activity metadata does not match its catalog entry (${field}). Refresh the catalog and try again.`);
    error.code = 'catalog_metadata_mismatch';
    throw error;
  }
  const icon = iconBytes ? `data:image/png;base64,${bytesToBase64(iconBytes)}` : undefined;
  const banner = bannerBytes ? `data:${activityBannerType(bannerFile)};base64,${bytesToBase64(bannerBytes)}` : undefined;
  return {
    metadata,
    metadataSource: metadataText,
    source,
    ...(icon ? { icon } : {}),
    ...(banner ? { banner } : {}),
    sourceType: 'repository',
    provenance: {
      repository: repositoryId(repository),
      revision: revision.toLowerCase(),
      codeSha256: entry.sha256.toLowerCase(),
      metadataSha256: entry.metadataSha256.toLowerCase(),
      ...(iconBytes ? { iconSha256: entry.iconSha256.toLowerCase() } : {}),
      ...(bannerBytes ? { bannerSha256: entry.bannerSha256.toLowerCase() } : {}),
    },
  };
}

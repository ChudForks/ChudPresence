import {
  HIDEABLE_PRESENCE_OPTIONS,
  settingsUiProblem,
  validateActivitySettingDefinitions,
} from './activity-settings.js';
import { validateActivityV2PageAccess } from './activity-v2-page.js';
import { hasConfiguredSiteAccess } from './activity-sites.js';
import {
  ACTIVITY_API_VERSION,
  ACTIVITY_BANNER_FILES,
  ACTIVITY_ID_PATTERN,
  ACTIVITY_KIND_VALUES,
  ACTIVITY_METADATA_FIELDS,
  ACTIVITY_SEMVER_PATTERN,
  SUPPORTED_ACTIVITY_API_VERSIONS as CONTRACT_SUPPORTED_ACTIVITY_API_VERSIONS,
  MAX_ACTIVITY_BANNER_BYTES,
  MAX_ACTIVITY_ICON_BYTES,
  MAX_ACTIVITY_METADATA_BYTES,
  MAX_ACTIVITY_REPORT_BYTES,
  MAX_ACTIVITY_SOURCE_BYTES,
  MAX_ACTIVITY_TEXT_LENGTH,
  MAX_ACTIVITY_URL_LENGTH,
  PRESENCE_KIND_VALUES,
  REPORT_ALTERNATIVE_DISPLAY_FIELDS as CONTRACT_REPORT_ALTERNATIVE_DISPLAY_FIELDS,
  REPORT_ARTWORK_FIELDS as CONTRACT_REPORT_ARTWORK_FIELDS,
  REPORT_DISPLAY_FIELDS as CONTRACT_REPORT_DISPLAY_FIELDS,
  REPORT_MEDIA_FIELDS as CONTRACT_REPORT_MEDIA_FIELDS,
  REPORT_PLAYBACK_FIELDS as CONTRACT_REPORT_PLAYBACK_FIELDS,
  REPORT_PLAYBACK_STATE_VALUES,
  REPORT_STATUS_DISPLAY_VALUES,
  REPORT_VISIBILITY_VALUES,
  REPORT_FOCUS_POLICY_VALUES,
} from './activity-contract.generated.js';

export const LATEST_ACTIVITY_API_VERSION = 2;
export {
  ACTIVITY_API_VERSION, ACTIVITY_BANNER_FILES, MAX_ACTIVITY_BANNER_BYTES, MAX_ACTIVITY_ICON_BYTES,
  MAX_ACTIVITY_REPORT_BYTES, MAX_ACTIVITY_SOURCE_BYTES,
};
export const SUPPORTED_ACTIVITY_API_VERSIONS = Object.freeze([...CONTRACT_SUPPORTED_ACTIVITY_API_VERSIONS, 2]);
// Keep the original export for callers that need to generate current metadata.
const ACTIVITY_ID = new RegExp(ACTIVITY_ID_PATTERN);
const ACTIVITY_KINDS = new Set(ACTIVITY_KIND_VALUES);
const PRESENCE_KINDS = new Set(PRESENCE_KIND_VALUES);

export function isSupportedActivityApiVersion(version) {
  return SUPPORTED_ACTIVITY_API_VERSIONS.includes(version);
}
const REPORT_TEXT_LIMIT = MAX_ACTIVITY_TEXT_LENGTH;
const REPORT_URL_LIMIT = MAX_ACTIVITY_URL_LENGTH;
const REPORT_MEDIA_FIELDS = new Set(CONTRACT_REPORT_MEDIA_FIELDS);
const REPORT_PLAYBACK_FIELDS = new Set(CONTRACT_REPORT_PLAYBACK_FIELDS);
const REPORT_DISPLAY_FIELDS = new Set(CONTRACT_REPORT_DISPLAY_FIELDS);
const REPORT_ALTERNATIVE_DISPLAY_FIELDS = new Set(CONTRACT_REPORT_ALTERNATIVE_DISPLAY_FIELDS);
const REPORT_ARTWORK_FIELDS = new Set(CONTRACT_REPORT_ARTWORK_FIELDS);
const REPORT_VISIBILITY = new Set(REPORT_VISIBILITY_VALUES);
const REPORT_FOCUS_POLICIES = new Set(REPORT_FOCUS_POLICY_VALUES);
const REPORT_PLAYBACK_STATES = new Set(REPORT_PLAYBACK_STATE_VALUES);
const REPORT_STATUS_DISPLAY = new Set(REPORT_STATUS_DISPLAY_VALUES);
// The saved Status display choices, which statusFields maps to lines.
const REPORT_STATUS_CHOICES = new Set(['app', 'artist', 'track']);
const PROTECTED_NETWORK_DOMAINS = ['discord.com', 'discordapp.com', 'discordapp.net'];
const METADATA_FIELDS = new Set(ACTIVITY_METADATA_FIELDS);
const SEMVER = new RegExp(ACTIVITY_SEMVER_PATTERN);
// Page reads added after Activity API v2 first shipped, and the first extension
// version that reads them. An earlier extension cannot read a catalog entry that
// declares one, so a package using one must state that version as its minimum.
const PAGE_ACCESS_MINIMUMS = Object.freeze({ title: '2.2.0' });
// The first extension version that reads recommendedExtensionVersion and
// optionalFeatures. Earlier versions refuse metadata that has them.
const EXTENSION_FEATURES_MINIMUM = '2.2.0';

// Forward compatibility. Parts of the contract that only change how a presence
// looks are open to later additions: with { lenient: true }, which the running
// extension uses, a field this version does not know there is ignored instead of
// refused, so an Activity built for a later version still runs here without that
// addition. Strict validation, the default and what authoring tools use, still
// refuses such fields, which catches misspellings. Known fields keep their checks
// either way. Everything else, such as websites, network, page reads, frames, and
// settings, stays closed: ignoring an addition there could let an Activity run or
// read more than its author meant.
const PRESENCE_FIELDS = new Set(['kind', 'navigationGraceMs', 'logo']);
const SETTINGS_UI_FIELDS = new Set(['statusLabels', 'hiddenOptions', 'alternativeDisplay']);
const ALTERNATIVE_DISPLAY_UI_FIELDS = new Set(['label', 'description']);
const OPTIONAL_FEATURE_FIELDS = new Set(['name', 'description', 'minExtensionVersion']);
const REPORT_FIELDS = new Set(['kind', 'media', 'playback', 'display', 'alternativeDisplay', 'artwork', 'buttons',
  'visibility', 'focusPolicy']);
const MAX_OPTIONAL_FEATURES = 16;

/**
 * Compare two semantic versions: negative when left is older, positive when it is
 * newer, zero when they are the same release. A prerelease sorts before its release.
 */
export function compareActivityVersions(left, right) {
  const parse = (version) => {
    const match = String(version).match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[^+]+)?$/);
    return match && {
      core: match.slice(1, 4).map((part) => BigInt(part)),
      prerelease: match[4] ? match[4].split('.') : null,
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return String(left).localeCompare(String(right));
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  }
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    if (a.prerelease[index] === b.prerelease[index]) continue;
    const aNumeric = /^\d+$/.test(a.prerelease[index]);
    const bNumeric = /^\d+$/.test(b.prerelease[index]);
    if (aNumeric && bNumeric) return BigInt(a.prerelease[index]) < BigInt(b.prerelease[index]) ? -1 : 1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    // SemVer uses ASCII ordering, independent of the browser's locale.
    return a.prerelease[index] < b.prerelease[index] ? -1 : 1;
  }
  return 0;
}

// Whether a release version is at least the given major.minor.patch. A
// prerelease of that same version counts as earlier.
function atLeastVersion(version, minimum) {
  const match = isSemanticVersion(version) ? version.match(SEMVER) : null;
  if (!match) return false;
  const wanted = minimum.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const part = Number(match[index + 1]);
    if (part !== wanted[index]) return part > wanted[index];
  }
  return !match[4];
}

function fail(message) {
  throw new TypeError(message);
}

export function validateActivityIcon(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') fail('Activity icon must be a PNG data URL.');
  if (value.length > Math.ceil(MAX_ACTIVITY_ICON_BYTES * 4 / 3) + 64) {
    fail(`Activity icon must be no larger than ${MAX_ACTIVITY_ICON_BYTES} bytes.`);
  }
  const match = value.match(/^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) fail('Activity icon must be a base64 PNG data URL.');
  let binary;
  try {
    binary = atob(match[1]);
  } catch {
    fail('Activity icon contains invalid base64 data.');
  }
  if (!binary.length || binary.length > MAX_ACTIVITY_ICON_BYTES) {
    fail(`Activity icon must be between 1 byte and ${MAX_ACTIVITY_ICON_BYTES} bytes.`);
  }
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (signature.some((byte, index) => binary.charCodeAt(index) !== byte)) {
    fail('Activity icon must be a valid PNG image.');
  }
  return match[1];
}

// A banner is a package file, not package metadata: extensions released before banners
// reject unknown metadata fields, and ignore a file their catalog entry merely lists.
// Banner artwork may be photographic, so it accepts the three raster formats every
// supported browser decodes. Each is recognized by its leading bytes, never by its name.
const BANNER_FORMATS = Object.freeze({
  'banner.png': { type: 'image/png', matches: (bytes) => [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte) },
  'banner.jpg': { type: 'image/jpeg', matches: (bytes) => [255, 216, 255].every((byte, index) => bytes[index] === byte) },
  'banner.webp': { type: 'image/webp', matches: (bytes) =>
    [82, 73, 70, 70].every((byte, index) => bytes[index] === byte) &&
    [87, 69, 66, 80].every((byte, index) => bytes[index + 8] === byte) },
});

export function isActivityBannerFile(value) {
  return typeof value === 'string' && ACTIVITY_BANNER_FILES.includes(value) && Object.hasOwn(BANNER_FORMATS, value);
}

/** The media type a package's banner file must have, or '' for an unknown filename. */
export function activityBannerType(filename) {
  return isActivityBannerFile(filename) ? BANNER_FORMATS[filename].type : '';
}

/** Whether these bytes are a banner of the format its filename declares, within the size limit. */
export function isActivityBannerImage(filename, bytes) {
  return isActivityBannerFile(filename) && bytes?.length > 0 && bytes.length <= MAX_ACTIVITY_BANNER_BYTES &&
    BANNER_FORMATS[filename].matches(bytes);
}

/** Validate a banner data URL: a PNG, JPEG, or WebP image whose bytes are the format its type names. */
export function validateActivityBanner(value) {
  if (value === undefined || value === null || value === '') return null;
  const limit = `${Math.round(MAX_ACTIVITY_BANNER_BYTES / 1024)} KB`;
  if (typeof value !== 'string') fail('Activity banner must be an image data URL.');
  if (value.length > Math.ceil(MAX_ACTIVITY_BANNER_BYTES * 4 / 3) + 64) fail(`Activity banner must be no larger than ${limit}.`);
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) fail('Activity banner must be a base64 PNG, JPEG, or WebP data URL.');
  const type = match[1];
  const format = Object.values(BANNER_FORMATS).find((candidate) => candidate.type === type);
  let binary;
  try {
    binary = atob(match[2]);
  } catch {
    fail('Activity banner contains invalid base64 data.');
  }
  if (!binary.length || binary.length > MAX_ACTIVITY_BANNER_BYTES) fail(`Activity banner must be no larger than ${limit}.`);
  const head = Uint8Array.from(binary.slice(0, 16), (character) => character.charCodeAt(0));
  if (!format.matches(head)) fail(`Activity banner is not a valid ${type} image.`);
  return { type, data: match[2] };
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cleanHttpsUrl(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > REPORT_URL_LIMIT) {
    fail(`${field} must be a string no longer than ${REPORT_URL_LIMIT} characters.`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(`${field} must be a valid HTTPS URL.`);
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    fail(`${field} must be a valid HTTPS URL.`);
  }
  return parsed.toString();
}

function validateStringList(value, field, { maxItems = 32, maxLength = 80, pattern = null } = {}) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > maxItems || new Set(value).size !== value.length ||
      !value.every((item) => typeof item === 'string' && item.trim() === item && item.length > 0 &&
        item.length <= maxLength && (!pattern || pattern.test(item)))) {
    fail(`Activity ${field} must contain up to ${maxItems} unique strings no longer than ${maxLength} characters.`);
  }
}

function validHost(host) {
  if (host === '*') return false;
  const normalized = host.startsWith('*.') ? host.slice(2) : host;
  if (!normalized || normalized.length > 253 || normalized.includes('*')) return false;
  return normalized.split('.').every((label) =>
    label.length > 0 && label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
  );
}

export function isActivityId(value) {
  return typeof value === 'string' && ACTIVITY_ID.test(value);
}

export function isSemanticVersion(value) {
  if (typeof value !== 'string') return false;
  const match = value.match(SEMVER);
  if (!match) return false;
  return !match[4] || match[4].slice(1).split('.').every((identifier) =>
    !/^\d+$/.test(identifier) || identifier === '0' || !identifier.startsWith('0'),
  );
}

export function validateMatchPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 256) return false;
  const match = pattern.match(/^(https):\/\/([^/]+)\/(.*)$/i);
  if (!match || !validHost(match[2])) return false;
  const path = match[3];
  if (!path || path.includes('\\') || path.includes('#')) return false;
  return !/[?]/.test(path) && /^[-a-z0-9_.*%!$&'()+,;=:@/]*$/i.test(path);
}

function protectedNetworkPattern(pattern) {
  const match = pattern.match(/^https:\/\/([^/]+)\//i);
  if (!match) return false;
  const host = match[1].toLowerCase().replace(/^\*\./, '');
  return PROTECTED_NETWORK_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Fields in the open parts of metadata (presence, settingsUi, and optionalFeatures
 * entries) that this version does not know, as paths such as
 * settingsUi.someLaterOption. An unknown hiddenOptions ID is listed as
 * settingsUi.hiddenOptions: id. Lenient validation keeps these fields and nothing
 * reads them, so they take effect once a version that knows them runs the same
 * package; strict validation refuses them.
 */
export function unknownActivityMetadataFields(metadata) {
  const unknown = [];
  const keys = (value, known, path) => {
    if (!isPlainObject(value)) return;
    for (const key of Object.keys(value)) if (!known.has(key)) unknown.push(`${path}.${key}`);
  };
  if (!isPlainObject(metadata)) return unknown;
  keys(metadata.presence, PRESENCE_FIELDS, 'presence');
  const ui = metadata.settingsUi;
  keys(ui, SETTINGS_UI_FIELDS, 'settingsUi');
  if (isPlainObject(ui)) {
    keys(ui.statusLabels, REPORT_STATUS_CHOICES, 'settingsUi.statusLabels');
    keys(ui.alternativeDisplay, ALTERNATIVE_DISPLAY_UI_FIELDS, 'settingsUi.alternativeDisplay');
    if (Array.isArray(ui.hiddenOptions)) {
      for (const id of ui.hiddenOptions) {
        if (typeof id === 'string' && !HIDEABLE_PRESENCE_OPTIONS.includes(id)) unknown.push(`settingsUi.hiddenOptions: ${id}`);
      }
    }
  }
  if (Array.isArray(metadata.optionalFeatures)) {
    metadata.optionalFeatures.forEach((feature, index) => keys(feature, OPTIONAL_FEATURE_FIELDS, `optionalFeatures[${index}]`));
  }
  return unknown;
}

/**
 * The extension version in which every feature of an Activity works: its
 * recommendedExtensionVersion, or else the newest version its optionalFeatures
 * name. '' when it names neither.
 */
export function recommendedActivityExtensionVersion(activity) {
  if (isSemanticVersion(activity?.recommendedExtensionVersion)) return activity.recommendedExtensionVersion;
  let newest = '';
  for (const feature of Array.isArray(activity?.optionalFeatures) ? activity.optionalFeatures : []) {
    const version = isPlainObject(feature) ? feature.minExtensionVersion : undefined;
    if (isSemanticVersion(version) && (!newest || compareActivityVersions(version, newest) > 0)) newest = version;
  }
  return newest;
}

/**
 * What an Activity goes without on this extension version. null when every
 * feature works here, and also when this version is older than the Activity's
 * minExtensionVersion, which refuses the Activity instead. Otherwise the version
 * that turns everything on and the optionalFeatures newer than this one, each
 * with its trimmed name, any description, and the version it needs. The list is
 * empty when the Activity names a recommended version without listing features.
 */
export function missingActivityFeatures(activity, extensionVersion) {
  const recommendedVersion = recommendedActivityExtensionVersion(activity);
  if (!recommendedVersion || !isSemanticVersion(extensionVersion) ||
      compareActivityVersions(extensionVersion, recommendedVersion) >= 0) return null;
  if (isSemanticVersion(activity.minExtensionVersion) &&
      compareActivityVersions(extensionVersion, activity.minExtensionVersion) < 0) return null;
  const features = (Array.isArray(activity.optionalFeatures) ? activity.optionalFeatures : [])
    .filter((feature) => isPlainObject(feature) && typeof feature.name === 'string' && feature.name.trim() &&
      isSemanticVersion(feature.minExtensionVersion) &&
      compareActivityVersions(extensionVersion, feature.minExtensionVersion) < 0)
    .map((feature) => ({
      name: feature.name.trim(),
      ...(typeof feature.description === 'string' && feature.description.trim()
        ? { description: feature.description.trim() } : {}),
      minExtensionVersion: feature.minExtensionVersion,
    }));
  return { recommendedVersion, features };
}

/**
 * Check recommendedExtensionVersion and optionalFeatures. Shared with catalog
 * entries, which carry the same fields. A lenient check ignores fields a later
 * version added to a feature.
 */
export function validateActivityExtensionFeatures(metadata, { lenient = false } = {}) {
  const recommended = metadata.recommendedExtensionVersion;
  const features = metadata.optionalFeatures;
  if (recommended === undefined && features === undefined) return;
  if (!atLeastVersion(metadata.minExtensionVersion, EXTENSION_FEATURES_MINIMUM)) {
    fail(`Activity recommendedExtensionVersion and optionalFeatures need minExtensionVersion ${EXTENSION_FEATURES_MINIMUM} or newer.`);
  }
  const minimum = metadata.minExtensionVersion;
  if (recommended !== undefined) {
    if (!isSemanticVersion(recommended)) fail('Activity recommendedExtensionVersion must use semantic version format.');
    if (compareActivityVersions(recommended, minimum) <= 0) {
      fail('Activity recommendedExtensionVersion must be newer than its minExtensionVersion.');
    }
  }
  if (features === undefined) return;
  if (!Array.isArray(features) || features.length < 1 || features.length > MAX_OPTIONAL_FEATURES) {
    fail(`Activity optionalFeatures must list between 1 and ${MAX_OPTIONAL_FEATURES} features.`);
  }
  const names = new Set();
  for (const feature of features) {
    if (!isPlainObject(feature) || typeof feature.name !== 'string' || !feature.name.trim() || feature.name.length > 80) {
      fail('Each Activity optionalFeatures entry needs a name of up to 80 characters.');
    }
    const name = feature.name.trim();
    const unsupported = Object.keys(feature).find((key) => !OPTIONAL_FEATURE_FIELDS.has(key));
    if (!lenient && unsupported) fail(`Activity optionalFeatures ${name} contains unsupported field ${unsupported}.`);
    if (names.has(name.toLowerCase())) fail(`Activity optionalFeatures lists ${name} more than once.`);
    names.add(name.toLowerCase());
    if (feature.description !== undefined && (typeof feature.description !== 'string' ||
        !feature.description.trim() || feature.description.length > 160)) {
      fail(`Activity optionalFeatures ${name} description must be a non-empty string up to 160 characters.`);
    }
    if (!isSemanticVersion(feature.minExtensionVersion)) {
      fail(`Activity optionalFeatures ${name} needs a minExtensionVersion in semantic version format.`);
    }
    // A feature every supported version has is not optional.
    if (compareActivityVersions(feature.minExtensionVersion, minimum) <= 0) {
      fail(`Activity optionalFeatures ${name} must need a newer ChudPresence than the Activity's minExtensionVersion.`);
    }
    if (recommended !== undefined && compareActivityVersions(feature.minExtensionVersion, recommended) > 0) {
      fail(`Activity optionalFeatures ${name} needs a newer ChudPresence than recommendedExtensionVersion.`);
    }
  }
}

/**
 * Validate package metadata and return it with defaults applied. Strict by
 * default. The running extension passes { lenient: true } so that fields a later
 * version added to the open parts of metadata are kept and ignored instead of
 * refused (see unknownActivityMetadataFields).
 */
export function validateActivityMetadata(metadata, { lenient = false } = {}) {
  if (!isPlainObject(metadata)) fail('Activity metadata must be a JSON object.');
  for (const key of Object.keys(metadata)) {
    if (!METADATA_FIELDS.has(key) && !(metadata.apiVersion === 2 && key === 'pageAccess')) {
      fail(`Activity metadata contains unsupported field ${key}.`);
    }
  }
  if (new TextEncoder().encode(JSON.stringify(metadata)).byteLength > MAX_ACTIVITY_METADATA_BYTES) {
    fail(`Activity metadata exceeds the ${Math.round(MAX_ACTIVITY_METADATA_BYTES / 1024)} KB size limit.`);
  }
  const required = ['id', 'name', 'description', 'version', 'apiVersion', 'matches', 'entry'];
  for (const key of required) {
    if (!(key in metadata)) fail(`Activity metadata is missing ${key}.`);
  }
  if (!isActivityId(metadata.id)) fail('Activity ID must match ^[a-z0-9][a-z0-9-]{1,63}$.');
  if (typeof metadata.name !== 'string' || !metadata.name.trim() || metadata.name.length > 80) {
    fail('Activity name must be a non-empty string up to 80 characters.');
  }
  if (typeof metadata.description !== 'string' || !metadata.description.trim() || metadata.description.length > 500) {
    fail('Activity description must be a non-empty string up to 500 characters.');
  }
  if (!isSemanticVersion(metadata.version)) {
    fail('Activity version must use semantic version format (for example, 1.0.0).');
  }
  if (!isSupportedActivityApiVersion(metadata.apiVersion)) {
    fail(`Activity API version ${metadata.apiVersion} is not supported.`);
  }
  if (metadata.minExtensionVersion !== undefined && !isSemanticVersion(metadata.minExtensionVersion)) {
    fail('Activity minExtensionVersion must use semantic version format.');
  }
  if (metadata.siteAccess !== undefined && (!hasConfiguredSiteAccess(metadata) ||
      (metadata.frames !== undefined && metadata.frames !== 'top'))) {
    fail('User-configured sites require a V1 top-frame Activity.');
  }
  if (!Array.isArray(metadata.matches) || metadata.matches.length < 1 || metadata.matches.length > 32) {
    fail('Activity matches must contain between 1 and 32 HTTPS site patterns.');
  }
  if (new Set(metadata.matches).size !== metadata.matches.length || !metadata.matches.every(validateMatchPattern)) {
    fail('Activity contains an invalid or duplicate HTTPS site match pattern.');
  }
  const network = metadata.network === undefined ? [] : metadata.network;
  if (!Array.isArray(network) || network.length > 32 || new Set(network).size !== network.length ||
      !network.every(validateMatchPattern)) {
    fail('Activity network must contain at most 32 unique HTTPS site patterns.');
  }
  if (network.some(protectedNetworkPattern)) {
    fail('Activities cannot declare Discord network endpoints.');
  }
  if (typeof metadata.entry !== 'string' || metadata.entry !== 'activity.js') {
    fail('Activity entry must be the package-local file activity.js.');
  }
  if (metadata.icon !== undefined && (typeof metadata.icon !== 'string' || metadata.icon !== 'icon.png')) {
    fail('Activity icon must be the package-local file icon.png.');
  }
  if (metadata.category !== undefined &&
      (typeof metadata.category !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(metadata.category))) {
    fail('Activity category must be a short lowercase identifier.');
  }
  if (metadata.defaultMediaKind !== undefined && !ACTIVITY_KINDS.has(metadata.defaultMediaKind)) {
    fail('Activity defaultMediaKind must be a supported media kind.');
  }
  validateStringList(metadata.aliases, 'aliases');
  validateStringList(metadata.tags, 'tags', { maxLength: 32, pattern: /^[a-z0-9][a-z0-9-]{0,31}$/ });
  const excludeMatches = metadata.excludeMatches === undefined ? [] : metadata.excludeMatches;
  if (!Array.isArray(excludeMatches) || excludeMatches.length > 32 || new Set(excludeMatches).size !== excludeMatches.length ||
      !excludeMatches.every(validateMatchPattern)) {
    fail('Activity excludeMatches must contain at most 32 unique HTTPS URL patterns.');
  }
  if (metadata.contributors !== undefined &&
      (!Array.isArray(metadata.contributors) || metadata.contributors.length > 16 || metadata.contributors.some((person) =>
        !isPlainObject(person) || typeof person.name !== 'string' || !person.name.trim() || person.name.length > 80 ||
        Object.keys(person).some((key) => key !== 'name' && key !== 'url') ||
        (person.url !== undefined && typeof cleanHttpsUrl(person.url, 'contributor url') !== 'string')))) {
    fail('Activity contributors must contain up to 16 people with names and optional HTTPS URLs.');
  }
  if (metadata.author !== undefined &&
      (!isPlainObject(metadata.author) || typeof metadata.author.name !== 'string' ||
       !metadata.author.name.trim() || metadata.author.name.length > 80 ||
       Object.keys(metadata.author).some((key) => key !== 'name' && key !== 'url'))) {
    fail('Activity author must contain a name and may contain only a profile URL.');
  }
  if (metadata.author?.url !== undefined) cleanHttpsUrl(metadata.author.url, 'url');
  for (const field of ['repository', 'homepage', 'serviceUrl']) {
    if (metadata[field] !== undefined) cleanHttpsUrl(metadata[field], 'url');
  }
  if (metadata.presence !== undefined &&
      (!isPlainObject(metadata.presence) ||
       (!lenient && Object.keys(metadata.presence).some((key) => !PRESENCE_FIELDS.has(key))) ||
       (metadata.presence.kind !== undefined && !PRESENCE_KINDS.has(metadata.presence.kind)))) {
    fail('Activity presence contains an unsupported field or kind.');
  }
  // Discord rejects a presence whose image address is longer than 256 characters.
  if (metadata.presence?.logo !== undefined &&
      (typeof metadata.presence.logo !== 'string' || !metadata.presence.logo ||
       metadata.presence.logo.length > 256 || cleanHttpsUrl(metadata.presence.logo, 'presence.logo').length > 256)) {
    fail('Activity presence.logo must be an HTTPS URL of at most 256 characters.');
  }
  if (metadata.presence?.navigationGraceMs !== undefined &&
      (!Number.isInteger(metadata.presence.navigationGraceMs) || metadata.presence.navigationGraceMs < 0 ||
       metadata.presence.navigationGraceMs > 5000)) {
    fail('Activity presence.navigationGraceMs must be an integer between 0 and 5000.');
  }
  if (metadata.settingsUi !== undefined) {
    const problem = settingsUiProblem(metadata.settingsUi, { lenient });
    if (problem) fail(problem);
  }
  validateActivityExtensionFeatures(metadata, { lenient });
  if (metadata.executionWorld !== undefined && metadata.executionWorld !== 'USER_SCRIPT') {
    fail('Only the isolated USER_SCRIPT execution world is currently supported.');
  }
  if (metadata.frames !== undefined && !['top', 'all'].includes(metadata.frames)) {
    fail('Activity frames must be top or all.');
  }
  const settings = validateActivitySettingDefinitions(metadata.settings ?? []);
  const pageAccess = metadata.apiVersion === 2 ? validateActivityV2PageAccess(metadata.pageAccess) : undefined;
  for (const [field, minimum] of Object.entries(PAGE_ACCESS_MINIMUMS)) {
    if (pageAccess?.[field] !== undefined && !atLeastVersion(metadata.minExtensionVersion, minimum)) {
      fail(`Activity pageAccess.${field} needs minExtensionVersion ${minimum} or newer.`);
    }
  }
  const titleSetting = pageAccess?.title?.setting;
  if (titleSetting !== undefined && !settings.some((setting) => setting.id === titleSetting && setting.type === 'boolean')) {
    fail('Activity pageAccess.title must name one of its own boolean settings.');
  }
  return {
    ...metadata,
    id: metadata.id,
    name: metadata.name.trim(),
    description: metadata.description.trim(),
    matches: [...metadata.matches],
    network: [...network],
    settings,
    ...(metadata.apiVersion === 2 ? { pageAccess } : {}),
    executionWorld: 'USER_SCRIPT',
    frames: metadata.frames || 'top',
  };
}

export function validateActivitySource(source) {
  if (typeof source !== 'string' || !source.trim()) fail('Activity source must be a non-empty JavaScript string.');
  const byteLength = new TextEncoder().encode(source).byteLength;
  if (byteLength > MAX_ACTIVITY_SOURCE_BYTES) {
    fail(`Activity source exceeds the ${MAX_ACTIVITY_SOURCE_BYTES / 1024} KB size limit.`);
  }
  return source;
}

function cleanText(value, field, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(`${field} must be a non-empty string up to ${REPORT_TEXT_LIMIT} characters.`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length > REPORT_TEXT_LIMIT) {
    fail(`${field} must be a string up to ${REPORT_TEXT_LIMIT} characters.`);
  }
  const normalized = value.trim();
  if (required && !normalized) fail(`${field} must be a non-empty string up to ${REPORT_TEXT_LIMIT} characters.`);
  return normalized;
}

// A report field or value this version does not know. Strict normalization refuses it; a
// lenient one leaves it out of the normalized report and records its path.
function unknownReportField(context, path, message) {
  if (!context.lenient) fail(message);
  context.ignored?.push(path);
}

function normalizeReportTextObject(value, allowed, path, context) {
  if (!isPlainObject(value)) fail(`${path} must be a JSON object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) unknownReportField(context, `${path}.${key}`, `${path} contains unsupported field ${key}.`);
  }
}

function normalizeMedia(value, context) {
  normalizeReportTextObject(value, REPORT_MEDIA_FIELDS, 'media', context);
  const media = {};
  for (const field of REPORT_MEDIA_FIELDS) {
    if (field === 'season' || field === 'episode') continue;
    const cleaned = cleanText(value[field], `media.${field}`, { required: field === 'title' });
    if (cleaned !== undefined) media[field] = cleaned;
  }
  for (const field of ['season', 'episode']) {
    if (value[field] === undefined || value[field] === null) continue;
    if (!Number.isInteger(value[field]) || value[field] < 0 || value[field] > 10_000) {
      fail(`media.${field} must be an integer between 0 and 10000.`);
    }
    media[field] = value[field];
  }
  return media;
}

function normalizePlayback(value = {}, context) {
  if (value === undefined) value = {};
  normalizeReportTextObject(value, REPORT_PLAYBACK_FIELDS, 'playback', context);
  const playback = { state: 'playing', position: 0, duration: 0, live: false, rate: 1 };
  if (value.state !== undefined) {
    if (typeof value.state !== 'string' || !REPORT_PLAYBACK_STATES.has(value.state)) {
      fail('playback.state must be playing, paused, or stopped.');
    }
    playback.state = value.state;
  }
  if (value.live !== undefined) {
    if (typeof value.live !== 'boolean') fail('playback.live must be a boolean.');
    playback.live = value.live;
  }
  for (const field of ['position', 'duration']) {
    if (value[field] === undefined) continue;
    if (typeof value[field] !== 'number' || !Number.isFinite(value[field]) || value[field] < 0 || value[field] > 31_536_000) {
      fail(`playback.${field} must be a finite number between 0 and one year in seconds.`);
    }
    playback[field] = value[field];
  }
  if (value.rate !== undefined) {
    if (typeof value.rate !== 'number' || !Number.isFinite(value.rate) || value.rate < 0 || value.rate > 16) {
      fail('playback.rate must be a finite number between 0 and 16.');
    }
    playback.rate = value.rate;
  }
  return playback;
}

function defaultDisplay(kind, media) {
  switch (kind) {
    case 'song': return { details: media.title, state: media.artist || '' };
    case 'episode': return { details: media.series || media.title, state: media.title };
    case 'stream': return { details: media.title, state: media.creator || media.channel || '' };
    case 'game': return { details: media.game || media.title, state: media.category || '' };
    case 'video': return { details: media.title, state: media.creator || media.channel || '' };
    case 'movie': return { details: media.title, state: '' };
    default: return { details: media.title, state: media.subtitle || '' };
  }
}

function normalizeDisplay(value, kind, media, path, context) {
  if (value === undefined) value = {};
  normalizeReportTextObject(value, REPORT_DISPLAY_FIELDS, path, context);
  const display = defaultDisplay(kind, media);
  for (const field of ['details', 'state']) {
    if (value[field] === undefined) continue;
    const cleaned = cleanText(value[field], `${path}.${field}`) || '';
    display[field] = cleaned;
  }
  for (const field of ['detailsUrl', 'stateUrl']) {
    const url = cleanHttpsUrl(value[field], `${path}.${field}`);
    if (url) display[field] = url;
  }
  // The line a status option shows. A line name this version does not know is a later
  // addition, which a lenient check ignores; anything else that is not a known line is refused.
  const statusLine = (line, field) => {
    const message = `${path}.${field} must be name, details, or state.`;
    if (REPORT_STATUS_DISPLAY.has(line)) return line;
    if (!isLaterOptionName(line)) fail(message);
    unknownReportField(context, `${path}.${field}: ${line}`, message);
    return undefined;
  };
  display.statusDisplay = value.statusDisplay === undefined ? 'details' : statusLine(value.statusDisplay, 'statusDisplay') || 'details';
  if (value.statusDisplayOverride !== undefined) {
    const line = statusLine(value.statusDisplayOverride, 'statusDisplayOverride');
    if (line) display.statusDisplayOverride = line;
  }
  if (value.hideState !== undefined) {
    if (typeof value.hideState !== 'boolean') fail(`${path}.hideState must be a boolean.`);
    display.hideState = value.hideState;
  }
  if (value.statusFields !== undefined) {
    const fields = value.statusFields;
    const message = `${path}.statusFields may map only app, artist, and track to name, details, or state.`;
    if (!isPlainObject(fields)) fail(message);
    const statusFields = {};
    for (const [choice, line] of Object.entries(fields)) {
      if (!isLaterOptionName(line)) fail(message);
      if (!REPORT_STATUS_CHOICES.has(choice)) unknownReportField(context, `${path}.statusFields.${choice}`, message);
      else if (!REPORT_STATUS_DISPLAY.has(line)) unknownReportField(context, `${path}.statusFields.${choice}: ${line}`, message);
      else statusFields[choice] = line;
    }
    if (Object.keys(statusFields).length) display.statusFields = statusFields;
  }
  return display;
}

// Whether a value could name a status line or option a later version added.
function isLaterOptionName(value) {
  return typeof value === 'string' && /^[a-z][A-Za-z0-9]{0,31}$/.test(value);
}

/**
 * The lines an Activity offers for its alternative layout, used in place of `display` while
 * the person has Alternative display on. Each Activity decides what they hold: `name`
 * replaces the Activity name in Discord's heading, and `largeText` the artwork text.
 */
function normalizeAlternativeDisplay(value, kind, media, context) {
  normalizeReportTextObject(value, REPORT_ALTERNATIVE_DISPLAY_FIELDS, 'alternativeDisplay', context);
  const { name, largeText, ...rest } = value;
  // Fields display accepts but the alternative layout does not, and later additions, were
  // already refused or recorded above.
  const lines = Object.fromEntries(Object.entries(rest).filter(([key]) => REPORT_ALTERNATIVE_DISPLAY_FIELDS.has(key)));
  const alternative = normalizeDisplay(lines, kind, media, 'alternativeDisplay', context);
  if (name !== undefined) alternative.name = cleanText(name, 'alternativeDisplay.name', { required: true });
  if (largeText !== undefined) {
    alternative.largeText = largeText === '' ? '' : cleanText(largeText, 'alternativeDisplay.largeText');
  }
  return alternative;
}

function normalizeArtwork(value, context) {
  if (value === undefined) value = {};
  normalizeReportTextObject(value, REPORT_ARTWORK_FIELDS, 'artwork', context);
  const artwork = {};
  for (const field of ['large', 'largeUrl', 'small']) {
    const url = cleanHttpsUrl(value[field], `artwork.${field}`);
    if (url) artwork[field] = url;
  }
  for (const field of ['largeText', 'smallText']) {
    const cleaned = value[field] === '' ? '' : cleanText(value[field], `artwork.${field}`);
    if (cleaned !== undefined) artwork[field] = cleaned;
  }
  return artwork;
}

function normalizeButtons(value, context) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2) fail('buttons must contain at most two items.');
  return value.map((button, index) => {
    const message = `button ${index + 1} must contain only label and url.`;
    if (!isPlainObject(button)) fail(message);
    for (const key of Object.keys(button)) {
      if (key !== 'label' && key !== 'url') unknownReportField(context, `buttons[${index}].${key}`, message);
    }
    const label = cleanText(button.label, `button ${index + 1} label`, { required: true });
    if (label.length > 32) fail(`button ${index + 1} label must be 1 to 32 characters.`);
    const url = cleanHttpsUrl(button.url, `button ${index + 1} url`);
    if (!url) fail(`button ${index + 1} must have a valid HTTPS URL.`);
    return { label, url };
  });
}

// Known fields keep their checks in a lenient normalization too, so a kind, visibility, or
// focusPolicy this version does not know still refuses the report rather than sharing it.
function normalizeActivityReportV1(report, context) {
  if (!isPlainObject(report)) fail('Activity report must be a JSON object.');
  for (const key of Object.keys(report)) {
    if (!REPORT_FIELDS.has(key)) unknownReportField(context, key, `Activity report contains unsupported field ${key}.`);
  }
  if (typeof report.kind !== 'string' || !ACTIVITY_KINDS.has(report.kind)) {
    fail('kind must be one of the supported generic Activity kinds.');
  }
  const media = normalizeMedia(report.media, context);
  const normalized = {
    kind: report.kind,
    media,
    playback: normalizePlayback(report.playback, context),
    display: normalizeDisplay(report.display, report.kind, media, 'display', context),
    ...(report.alternativeDisplay !== undefined
      ? { alternativeDisplay: normalizeAlternativeDisplay(report.alternativeDisplay, report.kind, media, context) }
      : {}),
    artwork: normalizeArtwork(report.artwork, context),
    buttons: normalizeButtons(report.buttons, context),
    visibility: report.visibility === undefined ? 'normal' : report.visibility,
  };
  if (typeof normalized.visibility !== 'string' || !REPORT_VISIBILITY.has(normalized.visibility)) {
    fail('visibility must be normal, idle, private, or ad.');
  }
  if (report.focusPolicy !== undefined) {
    if (!REPORT_FOCUS_POLICIES.has(report.focusPolicy)) fail('focusPolicy must be foreground or background.');
    normalized.focusPolicy = report.focusPolicy;
  }
  const encoded = new TextEncoder().encode(JSON.stringify(normalized)).byteLength;
  if (encoded > MAX_ACTIVITY_REPORT_BYTES) fail('Activity report exceeds the 16 KB size limit.');
  return normalized;
}

function normalizeActivityReportV2(report, context) {
  if (!isPlainObject(report)) fail('Activity report must be a JSON object.');
  const input = { ...report };
  let name;
  let elapsed;
  if (isPlainObject(report.display)) {
    input.display = { ...report.display };
    name = input.display.name;
    delete input.display.name;
  }
  if (isPlainObject(report.playback)) {
    input.playback = { ...report.playback };
    elapsed = input.playback.elapsed;
    delete input.playback.elapsed;
  }
  const normalized = normalizeActivityReportV1(input, context);
  if (name !== undefined) {
    normalized.display.name = cleanText(name, 'display.name', { required: true });
  }
  if (elapsed !== undefined) {
    if (typeof elapsed !== 'boolean') fail('playback.elapsed must be a boolean.');
    if (elapsed && (normalized.kind !== 'generic' || normalized.playback.live || normalized.playback.duration)) {
      fail('Elapsed page activities require kind generic, no live playback, and no duration.');
    }
    normalized.playback.elapsed = elapsed;
  }
  if (new TextEncoder().encode(JSON.stringify(normalized)).byteLength > MAX_ACTIVITY_REPORT_BYTES) {
    fail('Activity report exceeds the 16 KB size limit.');
  }
  return normalized;
}

const REPORT_NORMALIZERS = new Map([
  [1, normalizeActivityReportV1],
  [2, normalizeActivityReportV2],
]);

/**
 * Validate an Activity report and return the presence data built from it. Strict by default.
 * The running extension passes { lenient: true }: a field or status line name a later version
 * added to a report is then left out instead of refusing the report, and its path is pushed
 * to `ignored` when that array is given.
 */
export function normalizeActivityReport(report, apiVersion = LATEST_ACTIVITY_API_VERSION, { lenient = false, ignored } = {}) {
  if (!isSupportedActivityApiVersion(apiVersion)) {
    fail(`Activity API version ${apiVersion} is not supported.`);
  }
  const normalize = REPORT_NORMALIZERS.get(apiVersion);
  if (!normalize) fail(`Activity API version ${apiVersion} has no report normalizer.`);
  return normalize(report, { lenient, ignored: Array.isArray(ignored) ? ignored : undefined });
}

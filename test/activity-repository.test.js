import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVITY_REPOSITORIES, activityCatalogBannerUrl, activityCatalogIconUrl, compareActivityVersions,
  downloadActivity, fetchCatalog, readCatalogCache, validateCatalog,
} from '../extension/core/activity-repository.js';

const originalFetch = globalThis.fetch;

test('orders Activity updates by SemVer precedence rather than locale collation', () => {
  const versions = ['1.0.0-1', '1.0.0-Z', '1.0.0-a-b', '1.0.0-alpha', '1.0.0-alpha.2',
    '1.0.0-alpha.10', '1.0.0-beta', '1.0.0'];
  for (let index = 1; index < versions.length; index += 1) {
    assert.equal(compareActivityVersions(versions[index - 1], versions[index]), -1);
    assert.equal(compareActivityVersions(versions[index], versions[index - 1]), 1);
  }
  assert.equal(compareActivityVersions('1.0.0+new-build', '1.0.0+old-build'), 0);
  assert.equal(compareActivityVersions('1.0.0-alpha.9007199254740993', '1.0.0-alpha.9007199254740992'), 1);
});

async function sha256(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createFixture({ id = 'youtube-music', apiVersion = 1 } = {}) {
  const metadata = JSON.stringify({
    id,
    name: 'YouTube Music',
    description: 'Show current music playback.',
    version: '1.0.0',
    apiVersion,
    matches: ['https://music.youtube.com/*'],
    entry: 'activity.js',
    icon: 'icon.png',
    ...(apiVersion === 2 ? { pageAccess: { selectors: { title: { selector: 'h1', read: 'text' } } } } : {}),
  });
  const source = 'ChudPresence.report({ kind: "song", media: { title: "Song" } });';
  const icon = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const files = new Map([
    ['metadata.json', metadata],
    ['activity.js', source],
    ['icon.png', icon],
  ]);
  return { metadata, source, icon, files };
}

async function entryFor(fixture, overrides = {}) {
  const metadata = JSON.parse(fixture.metadata);
  const metadataFields = ['author', 'contributors', 'category', 'aliases', 'tags', 'matches', 'excludeMatches',
    'serviceUrl', 'homepage', 'repository', 'presence', 'defaultMediaKind', 'frames', 'network', 'settings', 'settingsUi',
    'pageAccess', 'minExtensionVersion'];
  return {
    id: metadata.id,
    name: metadata.name,
    description: metadata.description,
    version: metadata.version,
    apiVersion: metadata.apiVersion,
    ...Object.fromEntries(metadataFields.filter((field) => metadata[field] !== undefined).map((field) => [field, metadata[field]])),
    entry: `activities/${metadata.id}/activity.js`,
    metadata: `activities/${metadata.id}/metadata.json`,
    sha256: await sha256(fixture.source),
    metadataSha256: await sha256(fixture.metadata),
    icon: `activities/${metadata.id}/icon.png`,
    iconSha256: await sha256(fixture.icon),
    ...overrides,
  };
}

test('validates expanded catalog metadata and carries it into the verified package', async () => {
  const fixture = createFixture();
  const metadata = JSON.parse(fixture.metadata);
  metadata.aliases = ['YT Music', 'YTM'];
  metadata.tags = ['music', 'streaming'];
  metadata.defaultMediaKind = 'song';
  metadata.excludeMatches = ['https://music.youtube.com/shorts/*'];
  metadata.contributors = [{ name: 'Sample Author', url: 'https://example.com/author' }];
  metadata.serviceUrl = 'https://music.youtube.com/';
  metadata.settingsUi = { statusLabels: { app: 'YouTube Music', artist: 'Artist', track: 'Song title' } };
  fixture.metadata = JSON.stringify(metadata);
  fixture.files.set('metadata.json', fixture.metadata);
  stubRepositoryFetch(fixture);
  try {
    const entry = await entryFor(fixture);
    const catalog = validateCatalog({ schemaVersion: 1, revision: 'c'.repeat(40), activities: [entry] });
    assert.deepEqual(catalog.activities[0].aliases, metadata.aliases);
    const activityPackage = await downloadActivity('youtube-music', catalog);
    assert.deepEqual(activityPackage.metadata.tags, metadata.tags);
    assert.deepEqual(activityPackage.metadata.excludeMatches, metadata.excludeMatches);
    assert.equal(activityPackage.metadata.defaultMediaKind, 'song');
    assert.equal(activityPackage.metadata.serviceUrl, metadata.serviceUrl);
    assert.deepEqual(activityPackage.metadata.settingsUi, metadata.settingsUi);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('compares nested catalog metadata by value regardless of object key order', async () => {
  const fixture = createFixture();
  const metadata = JSON.parse(fixture.metadata);
  metadata.settings = [{
    id: 'displayMode', type: 'select', label: 'Display mode', default: 'artist',
    options: [{ label: 'Artist', value: 'artist' }, { label: 'Album', value: 'album' }],
  }];
  fixture.metadata = JSON.stringify(metadata);
  fixture.files.set('metadata.json', fixture.metadata);
  stubRepositoryFetch(fixture);
  try {
    const entry = await entryFor(fixture, {
      settings: [{
        options: [{ value: 'artist', label: 'Artist' }, { value: 'album', label: 'Album' }],
        default: 'artist', label: 'Display mode', type: 'select', id: 'displayMode',
      }],
    });
    const activityPackage = await downloadActivity('youtube-music', {
      revision: 'c'.repeat(40), activities: [entry],
    });
    assert.deepEqual(activityPackage.metadata.settings, metadata.settings);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function stubRepositoryFetch(fixture) {
  globalThis.fetch = async (url) => {
    const file = new URL(url).pathname.split('/').at(-1);
    const body = fixture.files.get(file);
    return body === undefined
      ? new Response('', { status: 404 })
      : new Response(body, { status: 200 });
  };
}

test('downloads and verifies an Activity service icon with its package', async () => {
  const fixture = createFixture();
  stubRepositoryFetch(fixture);
  try {
    const activityPackage = await downloadActivity('youtube-music', {
      revision: 'a'.repeat(40),
      activities: [await entryFor(fixture)],
    });
    assert.equal(activityPackage.metadata.icon, 'icon.png');
    assert.equal(activityPackage.icon, `data:image/png;base64,${Buffer.from(fixture.icon).toString('base64')}`);
    assert.equal(activityPackage.source, fixture.source);
    assert.deepEqual(activityPackage.provenance, {
      repository: 'ChudForks/ChudPresence-Activities',
      revision: 'a'.repeat(40),
      codeSha256: await sha256(fixture.source),
      metadataSha256: await sha256(fixture.metadata),
      iconSha256: await sha256(fixture.icon),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function bannerFixture() {
  const fixture = createFixture();
  const banner = Uint8Array.from([82, 73, 70, 70, 8, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 32]);
  fixture.files.set('banner.webp', banner);
  const entry = await entryFor(fixture, { banner: 'activities/youtube-music/banner.webp', bannerSha256: await sha256(banner) });
  return { fixture, banner, entry };
}

test('downloads and verifies the package banner its catalog entry lists', async () => {
  const { fixture, banner, entry } = await bannerFixture();
  stubRepositoryFetch(fixture);
  try {
    const catalog = validateCatalog({ schemaVersion: 1, revision: 'a'.repeat(40), activities: [entry] });
    const activityPackage = await downloadActivity('youtube-music', catalog);
    assert.equal(Object.hasOwn(activityPackage.metadata, 'banner'), false, 'the banner is a package file, not metadata');
    assert.equal(activityPackage.banner, `data:image/webp;base64,${Buffer.from(banner).toString('base64')}`);
    assert.equal(activityPackage.provenance.bannerSha256, await sha256(banner));
    assert.equal(activityCatalogBannerUrl(entry), `${ACTIVITY_REPOSITORIES[0].baseUrl}${entry.banner}`);
    const catalogSource = { repository: 'ChudForks/ChudPresence-Activities-V2', revision: 'b'.repeat(40) };
    assert.equal(activityCatalogBannerUrl({ ...entry, catalogSource }),
      `${ACTIVITY_REPOSITORIES[1].rawBaseUrl}${'b'.repeat(40)}/${entry.banner}`);

    await assert.rejects(downloadActivity('youtube-music', {
      revision: 'a'.repeat(40), activities: [{ ...entry, bannerSha256: '0'.repeat(64) }],
    }), /Activity banner integrity check failed/);

    // The bytes must be the format the filename names, even when their hash matches the catalog.
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    fixture.files.set('banner.webp', png);
    await assert.rejects(downloadActivity('youtube-music', {
      revision: 'a'.repeat(40), activities: [{ ...entry, bannerSha256: await sha256(png) }],
    }), /Activity banner integrity check failed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('rejects catalog banners outside the package or without an integrity hash', async () => {
  const { entry } = await bannerFixture();
  const catalog = (overrides) => ({ schemaVersion: 1, revision: 'a'.repeat(40), activities: [{ ...entry, ...overrides }] });
  assert.doesNotThrow(() => validateCatalog(catalog({})));
  for (const banner of ['banner.webp', '../banner.webp', 'activities/another-activity/banner.webp',
    'activities/youtube-music/banner.gif', 'activities/youtube-music/art/banner.webp',
    'https://example.com/banner.webp', 7]) {
    assert.throws(() => validateCatalog(catalog({ banner })), /invalid banner path or integrity hash/, String(banner));
    assert.equal(activityCatalogBannerUrl({ ...entry, banner }), '');
  }
  assert.throws(() => validateCatalog(catalog({ bannerSha256: undefined })), /invalid banner path or integrity hash/);
  assert.throws(() => validateCatalog(catalog({ bannerSha256: 'abc' })), /invalid banner path or integrity hash/);
  assert.throws(() => validateCatalog(catalog({ banner: undefined })), /invalid banner path or integrity hash/);
  assert.equal(activityCatalogBannerUrl({ ...entry, banner: undefined }), '');
});

test('rejects a service icon that fails its catalog integrity hash', async () => {
  const fixture = createFixture();
  stubRepositoryFetch(fixture);
  try {
    await assert.rejects(downloadActivity('youtube-music', {
      revision: 'a'.repeat(40),
      activities: [await entryFor(fixture, { iconSha256: '0'.repeat(64) })],
    }), /Activity icon integrity check failed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('keeps future Activity API versions readable in mixed catalogs', async () => {
  const fixture = createFixture();
  const currentEntry = await entryFor(fixture);
  const futureEntry = await entryFor(fixture, {
    id: 'future-activity',
    apiVersion: 2,
    minExtensionVersion: '1.12.0',
    metadata: 'activities/future-activity/metadata.json',
    entry: 'activities/future-activity/activity.js',
    icon: 'activities/future-activity/icon.png',
  });
  const catalog = validateCatalog({ schemaVersion: 1, revision: 'b'.repeat(40), activities: [currentEntry, futureEntry] });
  assert.equal(catalog.activities.length, 2);
  assert.equal(catalog.activities[1].apiVersion, 2);
  assert.equal(catalog.activities[1].minExtensionVersion, '1.12.0');
});

test('rejects unsafe catalog network permissions before an install prompt', async () => {
  const fixture = createFixture();
  const base = await entryFor(fixture);
  for (const network of [
    ['https://discord.com/api/*'],
    ['https://api.example.com/*', 'https://api.example.com/*'],
    ['http://api.example.com/*'],
  ]) {
    assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [{ ...base, network }] }),
      /invalid network permissions/);
  }
});

test('rejects invalid catalog status labels and hidden options before downloading an Activity', async () => {
  const base = await entryFor(createFixture());
  for (const settingsUi of [
    { statusLabels: { unknown: 'Unknown' } },
    { statusLabels: { track: '   ' } },
    { statusLabels: { track: 42 } },
    { hiddenOptions: ['showPaused', 'showPaused'] },
    { hiddenOptions: ['showAlbum'] },
    { hiddenOptions: 'showPaused' },
    { other: true },
  ]) {
    assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [{ ...base, settingsUi }] }),
      /invalid settings UI labels, hidden options, or alternative display/);
  }
  const settingsUi = { hiddenOptions: ['showPaused', 'showButtons'], statusLabels: { app: 'Search' } };
  assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [{ ...base, settingsUi }] }).activities[0].settingsUi, settingsUi);
});

test('rejects catalog display or permission fields that disagree with verified metadata', async () => {
  const fixture = createFixture();
  stubRepositoryFetch(fixture);
  try {
    const base = await entryFor(fixture);
    for (const override of [
      { name: 'Misleading Activity' },
      { network: ['https://api.example.com/*'] },
      { settings: [{ id: 'enabled', type: 'boolean', label: 'Enabled', default: true }] },
      { settingsUi: { statusLabels: { track: 'Video title' } } },
    ]) {
      await assert.rejects(downloadActivity('youtube-music', {
        revision: 'a'.repeat(40),
        activities: [{ ...base, ...override }],
      }), (error) => error.code === 'catalog_metadata_mismatch' &&
        /Activity metadata does not match its catalog entry/.test(error.message));
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refuses to install a catalog package requiring an unsupported API version', async () => {
  const fixture = createFixture();
  const metadata = JSON.parse(fixture.metadata);
  metadata.apiVersion = 999;
  fixture.metadata = JSON.stringify(metadata);
  fixture.files.set('metadata.json', fixture.metadata);
  stubRepositoryFetch(fixture);
  try {
    await assert.rejects(downloadActivity('youtube-music', {
      revision: 'a'.repeat(40),
      activities: [await entryFor(fixture, { apiVersion: 999 })],
    }), /Activity API version 999 is not supported/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('v2 catalog page declarations are checked before asking for website permissions', async () => {
  const fixture = createFixture();
  const entry = await entryFor(fixture, { apiVersion: 2, pageAccess: {
    selectors: { secret: { selector: 'input[value^="x"]', read: 'text' } },
  } });
  assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [entry] }), /invalid page access declarations/);
});

async function catalogFixture(t, { cache = {} } = {}) {
  const originalChrome = globalThis.chrome;
  const originalBrowser = globalThis.browser;
  const storage = structuredClone(cache);
  globalThis.browser = undefined;
  globalThis.chrome = { storage: { local: {
    get: async () => structuredClone(storage),
    set: async (value) => Object.assign(storage, structuredClone(value)),
  } } };
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.chrome = originalChrome;
    globalThis.browser = originalBrowser;
  });
  const fixtures = [createFixture(), createFixture({ id: 'google', apiVersion: 2 })];
  const catalogs = await Promise.all(fixtures.map(async (fixture) => ({ schemaVersion: 1, activities: [await entryFor(fixture)] })));
  const revisions = ['a'.repeat(40), 'b'.repeat(40)];
  const failures = new Set();
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const href = String(url);
    requests.push(href);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    for (const [index, repository] of ACTIVITY_REPOSITORIES.entries()) {
      if (href === `${repository.apiBaseUrl}commits/main`) {
        return failures.has(index) ? new Response('', { status: 503 }) : Response.json({ sha: revisions[index] });
      }
      const base = `${repository.rawBaseUrl}${revisions[index]}/`;
      if (!href.startsWith(base)) continue;
      if (href === `${base}catalog.json`) return Response.json(catalogs[index]);
      const entry = catalogs[index].activities.find((entry) => href.startsWith(`${base}activities/${entry.id}/`));
      if (!entry) break;
      const file = new URL(url).pathname.split('/').at(-1);
      return new Response(fixtures[index].files.get(file));
    }
    throw new Error(`Unexpected repository request: ${href}`);
  };
  return { storage, fixtures, catalogs, revisions, failures, requests };
}

test('merges V1 and V2 catalogs, caches their sources, and downloads from each immutable revision', async (t) => {
  const fixture = await catalogFixture(t);
  const result = await fetchCatalog();
  assert.equal(result.fromCache, false);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.catalog.activities.map((entry) => entry.id), ['youtube-music', 'google']);
  assert.deepEqual(result.catalog.sources, [
    { repository: 'ChudForks/ChudPresence-Activities', revision: fixture.revisions[0] },
    { repository: 'ChudForks/ChudPresence-Activities-V2', revision: fixture.revisions[1] },
  ]);
  for (const [index, entry] of result.catalog.activities.entries()) {
    const activityPackage = await downloadActivity(entry.id, result.catalog);
    assert.equal(activityPackage.metadata.apiVersion, index + 1);
    assert.equal(activityPackage.provenance.repository, result.catalog.sources[index].repository);
    assert.equal(activityPackage.provenance.revision, fixture.revisions[index]);
    assert.equal(activityPackage.source, fixture.fixtures[index].source);
    assert.ok(activityPackage.icon.startsWith('data:image/png;base64,'));
    assert.equal(activityCatalogIconUrl(entry), `${ACTIVITY_REPOSITORIES[index].rawBaseUrl}${fixture.revisions[index]}/${entry.icon}`);
  }
  const requestCount = fixture.requests.length;
  assert.deepEqual((await readCatalogCache()).catalog, result.catalog);
  assert.equal((await fetchCatalog()).fromCache, true);
  assert.equal(fixture.requests.length, requestCount);
  assert.equal(fixture.requests.some((url) => url.includes('/main/catalog.json')), false);
});

test('upgrades the existing V1 cache when fetching both repositories', async (t) => {
  const legacyEntry = await entryFor(createFixture());
  const legacyCatalog = { schemaVersion: 1, revision: 'c'.repeat(40), activities: [legacyEntry] };
  const fixture = await catalogFixture(t, { cache: { activityCatalogCache: legacyCatalog, activityCatalogFetchedAt: 123 } });
  assert.deepEqual(await readCatalogCache(), { catalog: legacyCatalog, fetchedAt: 123 });
  const result = await fetchCatalog();
  assert.equal(result.fromCache, false);
  assert.equal(result.catalog.sources.length, 2);
  assert.equal(fixture.requests.length, 4);
});

test('keeps cached V2 Activities when that repository fails while refreshing V1', async (t) => {
  const fixture = await catalogFixture(t);
  const initial = await fetchCatalog();
  fixture.failures.add(1);
  fixture.revisions[0] = 'c'.repeat(40);
  const refreshed = await fetchCatalog({ force: true });
  assert.equal(refreshed.catalog.activities.length, 2);
  assert.equal(refreshed.catalog.sources[0].revision, fixture.revisions[0]);
  assert.deepEqual(refreshed.catalog.activities[1], initial.catalog.activities[1]);
  assert.match(refreshed.warnings[0], /ChudPresence-Activities-V2.*Using its cached Activities/);
  assert.deepEqual((await readCatalogCache()).catalog, refreshed.catalog);
  const cached = structuredClone(fixture.storage);
  fixture.failures.add(0);
  await assert.rejects(fetchCatalog({ force: true }), /Could not refresh/);
  assert.deepEqual(fixture.storage, cached);
});

test('loads either available repository on first refresh and retries the missing catalog', async (t) => {
  const fixture = await catalogFixture(t);
  fixture.failures.add(0);
  const partial = await fetchCatalog();
  assert.deepEqual(partial.catalog.activities.map((entry) => entry.id), ['google']);
  assert.match(partial.warnings[0], /ChudPresence-Activities.*HTTP 503/);
  fixture.failures.clear();
  assert.equal((await fetchCatalog()).catalog.activities.length, 2);
});

test('prefers the V2 repository when both catalogs declare the same Activity ID', async (t) => {
  const fixture = await catalogFixture(t);
  fixture.catalogs[1].activities = [await entryFor(fixture.fixtures[0], { apiVersion: 2 })];
  const result = await fetchCatalog();
  assert.equal(result.catalog.activities.length, 1);
  assert.equal(result.catalog.activities[0].catalogSource.repository, 'ChudForks/ChudPresence-Activities-V2');
});

test('rejects untrusted catalog sources and paths escaping the pinned repository revision', async (t) => {
  const fixture = await catalogFixture(t);
  const { catalog } = await fetchCatalog();
  const entry = catalog.activities[1];
  for (const source of [
    { ...entry.catalogSource, repository: 'someone/ChudPresence-Activities-V2' },
    { ...entry.catalogSource, revision: 'main' },
  ]) {
    const invalidEntry = { ...entry, catalogSource: source };
    assert.throws(() => validateCatalog({ ...catalog, activities: [invalidEntry] }), /invalid repository source/);
    const requestsBefore = fixture.requests.length;
    await assert.rejects(downloadActivity(entry.id, { ...catalog, activities: [invalidEntry] }), /valid repository source/);
    assert.equal(activityCatalogIconUrl(invalidEntry), '');
    assert.equal(fixture.requests.length, requestsBefore);
  }
  assert.throws(() => validateCatalog({ ...catalog, sources: [catalog.sources[0]], activities: [entry] }), /invalid repository source/);
  for (const path of ['../../../ChudPresence-Activities/main/metadata.json', '../main/metadata.json', 'https://example.com/metadata.json']) {
    await assert.rejects(downloadActivity(entry.id, { ...catalog, activities: [{ ...entry, metadata: path }] }), /outside the configured repository/);
  }
  assert.equal(activityCatalogIconUrl({ ...entry, icon: '../icon.png' }), '');
});

test('V2 downloads enforce code, metadata, and icon hashes', async (t) => {
  const fixture = await catalogFixture(t);
  const { catalog } = await fetchCatalog();
  const entry = catalog.activities[1];
  for (const [field, message] of [
    ['sha256', /Activity code integrity check failed/],
    ['metadataSha256', /Activity metadata integrity check failed/],
    ['iconSha256', /Activity icon integrity check failed/],
  ]) {
    await assert.rejects(downloadActivity(entry.id, { ...catalog, activities: [{ ...entry, [field]: '0'.repeat(64) }] }), message);
  }
});

async function futureEntryFor(overrides = {}) {
  return entryFor(createFixture({ id: 'future-activity', apiVersion: 2 }), {
    minExtensionVersion: '9.0.0', category: 'video', pageAccess: { url: true, hologram: { depth: 3 } }, ...overrides,
  });
}

// The only fields kept from an entry the running version cannot read.
function reducedEntry(entry, extensionVersion, fields = ['description', 'minExtensionVersion', 'category', 'icon', 'iconSha256', 'catalogSource']) {
  return {
    id: entry.id, name: entry.name, version: entry.version, apiVersion: entry.apiVersion,
    ...Object.fromEntries(fields.filter((field) => entry[field] !== undefined).map((field) => [field, entry[field]])),
    unsupportedBy: extensionVersion,
  };
}

test('an entry this version cannot read is listed as incompatible and the rest of the catalog loads', async () => {
  const current = await entryFor(createFixture());
  const future = await futureEntryFor();
  const input = { schemaVersion: 1, revision: 'a'.repeat(40), activities: [current, future] };
  const before = structuredClone(input);

  const catalog = validateCatalog(input, { extensionVersion: '2.2.0' });
  assert.deepEqual(input, before, 'the fetched catalog must not be modified');
  assert.equal(catalog.activities[0], current);
  assert.deepEqual(catalog.activities[1], reducedEntry(future, '2.2.0'));
  // Nothing unchecked survives: no page reads, websites, network origins, or package paths.
  for (const field of ['pageAccess', 'matches', 'network', 'entry', 'metadata', 'sha256', 'metadataSha256', 'settings']) {
    assert.equal(Object.hasOwn(catalog.activities[1], field), false, field);
  }
  assert.equal(JSON.stringify(catalog).includes('hologram'), false);
  // A catalog that needed no change keeps its identity, including one already processed.
  assert.equal(validateCatalog(catalog, { extensionVersion: '2.2.0' }), catalog);
  const plain = { schemaVersion: 1, activities: [current] };
  assert.equal(validateCatalog(plain, { extensionVersion: '2.2.0' }), plain);

  // Authoring tools pass no version and stay strict, as does an unreadable version.
  for (const options of [undefined, {}, { extensionVersion: '' }, { extensionVersion: 'not-a-version' }, { extensionVersion: 9 }]) {
    assert.throws(() => validateCatalog(input, options), /invalid page access declarations/, JSON.stringify(options));
  }
});

test('an unreadable entry is reduced whether or not it declares a newer ChudPresence', async () => {
  const current = await entryFor(createFixture());
  const options = { extensionVersion: '2.2.0' };
  for (const overrides of [
    {}, { minExtensionVersion: undefined }, { minExtensionVersion: '2.2.0' }, { minExtensionVersion: '1.0.0' },
    { pageAccess: { url: true }, defaultMediaKind: 'hologram' }, { pageAccess: { url: true }, network: ['https://discord.com/*'] },
    { pageAccess: { url: true }, matches: [] }, { pageAccess: { url: true }, sha256: 'short' },
    { pageAccess: { url: true }, banner: 'activities/future-activity/banner.avif', bannerSha256: 'a'.repeat(64) },
    { pageAccess: { url: true }, settingsUi: { hiddenOptions: 'showPaused' } },
    { pageAccess: { url: true }, minExtensionVersion: '2.2.0', recommendedExtensionVersion: '2.1.0' },
  ]) {
    const future = await futureEntryFor(overrides);
    const input = { schemaVersion: 1, activities: [future, current] };
    assert.deepEqual(validateCatalog(input, options).activities, [reducedEntry(future, '2.2.0'), current], JSON.stringify(overrides));
    assert.throws(() => validateCatalog(input), /future-activity/, JSON.stringify(overrides));
  }
  // Fields that cannot themselves be checked are dropped from the reduced entry.
  const messy = await futureEntryFor({ description: 'x'.repeat(501), minExtensionVersion: 'soon', category: 'Not A Category',
    icon: 'https://example.com/icon.png' });
  assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [messy] }, options).activities,
    [reducedEntry(messy, '2.2.0', [])]);
  // Without a usable name, version, and API version there is nothing to list, so the entry is left out.
  for (const overrides of [{ name: 7 }, { name: '   ' }, { name: 'x'.repeat(81) }, { version: 'latest' }, { apiVersion: '2' }, { apiVersion: 0 }]) {
    const broken = await futureEntryFor(overrides);
    assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [broken, current] }, options).activities, [current], JSON.stringify(overrides));
  }
  // An entry this version can read is never reduced.
  const readable = await futureEntryFor({ pageAccess: { url: true } });
  assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [readable] }, options).activities, [readable]);
});

test('settings UI additions from a later version keep a catalog entry installable', async () => {
  const options = { extensionVersion: '2.2.0' };
  for (const settingsUi of [{ layout: 'grid' }, { hiddenOptions: ['showPaused', 'showChapters'] },
    { alternativeDisplay: { description: 'Series first', icon: 'tv' } }, { statusLabels: { app: 'Site', album: 'Album' } }]) {
    const later = await futureEntryFor({ pageAccess: { url: true }, minExtensionVersion: '2.2.0', settingsUi });
    assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [later] }, options).activities, [later], JSON.stringify(settingsUi));
    // Authoring tools stay strict, which catches misspelled fields.
    assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [later] }), /invalid settings UI/, JSON.stringify(settingsUi));
  }
});

test('catalog entries carry a recommended version and the optional features it adds', async () => {
  const options = { extensionVersion: '2.2.0' };
  const recommended = {
    pageAccess: { url: true }, minExtensionVersion: '2.2.0', recommendedExtensionVersion: '2.3.0',
    optionalFeatures: [{ name: 'Alternative display', description: 'Names the series first.', minExtensionVersion: '2.3.0' }],
  };
  const entry = await futureEntryFor(recommended);
  assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [entry] }, options).activities, [entry]);
  assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [entry] }).activities, [entry]);
  for (const overrides of [
    { minExtensionVersion: '2.1.0' }, { minExtensionVersion: undefined }, { recommendedExtensionVersion: 'next' },
    { recommendedExtensionVersion: '2.2.0' }, { optionalFeatures: [] },
    { optionalFeatures: [{ name: 'Alternative display', minExtensionVersion: '2.2.0' }] },
    { optionalFeatures: [{ name: 'Alternative display', minExtensionVersion: '2.4.0' }] },
  ]) {
    const invalid = await futureEntryFor({ ...recommended, ...overrides });
    assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [invalid] }), /future-activity is invalid/, JSON.stringify(overrides));
    assert.equal(validateCatalog({ schemaVersion: 1, activities: [invalid] }, options).activities[0].unsupportedBy, '2.2.0');
  }
});

test('catalog format, sources, and entry IDs stay strict when unreadable entries are tolerated', async () => {
  const current = await entryFor(createFixture());
  const options = { extensionVersion: '2.2.0' };
  for (const overrides of [{ id: 'Not Valid' }, { id: current.id }]) {
    const future = await futureEntryFor(overrides);
    assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [current, future] }, options), /invalid or duplicate entry/);
  }
  const foreign = await futureEntryFor({ catalogSource: { repository: 'someone/else', revision: 'a'.repeat(40) } });
  assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [foreign] }, options), /invalid repository source/);
  assert.throws(() => validateCatalog({ schemaVersion: 2, activities: [current] }, options), /unsupported format/);
  assert.throws(() => validateCatalog({ schemaVersion: 1, activities: [current, null] }, options), /invalid or duplicate entry/);
});

test('a reduced entry is accepted only as this loader wrote it, for the version that wrote it', async () => {
  const current = await entryFor(createFixture());
  const options = { extensionVersion: '2.2.0' };
  const reduced = reducedEntry(await futureEntryFor(), '2.2.0');
  const kept = { schemaVersion: 1, activities: [current, reduced] };
  assert.equal(validateCatalog(kept, options), kept);
  // After ChudPresence is updated the entry is stale: it is left out until the next refresh.
  assert.deepEqual(validateCatalog(kept, { extensionVersion: '2.3.0' }).activities, [current]);
  assert.throws(() => validateCatalog(kept), /marked as unsupported/);
  // It cannot carry anything beyond the checked fields, and a readable entry cannot be marked.
  for (const forged of [
    { ...reduced, pageAccess: { hologram: true } }, { ...reduced, matches: ['https://example.com/*'] },
    { ...reduced, network: ['https://example.com/*'] }, { ...reduced, entry: 'activities/future-activity/activity.js' },
    { ...reduced, name: 7 }, { ...reduced, unsupportedBy: true }, { ...reduced, unsupportedBy: '9.0.0' },
    { ...reduced, description: 'x'.repeat(501) }, { ...current, unsupportedBy: '2.2.0' },
  ]) {
    const others = forged.id === current.id ? [] : [current];
    assert.deepEqual(validateCatalog({ schemaVersion: 1, activities: [...others, forged] }, options).activities, others,
      JSON.stringify(forged).slice(0, 120));
  }
});

test('fetching lists a newer Activity as incompatible instead of failing the repository refresh', async (t) => {
  const fixture = await catalogFixture(t);
  let version = '2.2.0';
  globalThis.chrome.runtime = { getManifest: () => ({ version }) };
  const future = await futureEntryFor();
  fixture.catalogs[1].activities.push(future);
  // An unreadable V2 entry must not replace the readable V1 entry with the same ID.
  fixture.catalogs[1].activities.push(await entryFor(createFixture({ apiVersion: 2 }), { pageAccess: { hologram: true } }));

  const result = await fetchCatalog();
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.catalog.activities.map((entry) => entry.id), ['youtube-music', 'google', 'future-activity']);
  assert.equal(result.catalog.activities[0].apiVersion, 1);
  assert.equal(Object.hasOwn(result.catalog.activities[0], 'unsupportedBy'), false);
  const listed = result.catalog.activities[2];
  assert.deepEqual(listed, reducedEntry({ ...future, catalogSource: result.catalog.sources[1] }, '2.2.0'));
  assert.deepEqual((await readCatalogCache()).catalog, result.catalog);
  // The compatible Activities still download; the unreadable one is refused before any request.
  assert.equal((await downloadActivity('google', result.catalog)).metadata.id, 'google');
  const requests = fixture.requests.length;
  await assert.rejects(downloadActivity('future-activity', result.catalog), /needs a newer version of ChudPresence/);
  assert.equal(fixture.requests.length, requests);

  // Once ChudPresence is updated, the cached copy drops the reduced entry until the next refresh.
  version = '2.3.0';
  assert.deepEqual((await readCatalogCache()).catalog.activities.map((entry) => entry.id), ['youtube-music', 'google']);

  // A version that cannot be read falls back to strict validation, as before this change.
  version = undefined;
  const strict = await fetchCatalog({ force: true });
  assert.match(strict.warnings.join(' '), /ChudPresence-Activities-V2.*invalid page access declarations/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activityUpdateAccess,
  activityUpdateAccessGroups,
  availableActivityUpdates,
  catalogEntryCompatibility,
  hasActivityAccessChanges,
  hasNewActivityAccess,
  matchPatternCovers,
  updateReviewReason,
  updateReviewReasons,
} from '../extension/core/activity-updates.js';

const v2 = (overrides = {}) => ({
  id: 'demo', name: 'Demo', version: '1.0.0', apiVersion: 2,
  matches: ['https://www.demo.test/*'], network: [], pageAccess: { url: true, selectors: {} },
  ...overrides,
});

test('a broader match pattern covers narrower ones; a wildcard in the narrow pattern needs one in the broad', () => {
  assert.equal(matchPatternCovers('https://*.demo.test/*', 'https://demo.test/*'), true);
  assert.equal(matchPatternCovers('https://*.demo.test/*', 'https://music.demo.test/watch*'), true);
  assert.equal(matchPatternCovers('https://*.demo.test/*', 'https://*.music.demo.test/*'), true);
  assert.equal(matchPatternCovers('*://www.demo.test/*', 'https://www.demo.test/*'), true);
  assert.equal(matchPatternCovers('<all_urls>', 'https://other.test/*'), true);
  assert.equal(matchPatternCovers('https://www.demo.test/watch*', 'https://www.demo.test/watch?v=1'), true);
  assert.equal(matchPatternCovers('https://www.demo.test/watch*', 'https://www.demo.test/*'), false);
  assert.equal(matchPatternCovers('https://demo.test/*', 'https://*.demo.test/*'), false);
  assert.equal(matchPatternCovers('https://*.demo.test/*', 'https://notdemo.test/*'), false);
  assert.equal(matchPatternCovers('https://www.demo.test/*', 'http://www.demo.test/*'), false);
  assert.equal(matchPatternCovers('https://www.demo.test/a.b', 'https://www.demo.test/aXb'), false, 'a dot is literal');
});

test('an update lists only websites and network addresses the installed version does not cover', () => {
  const record = v2({ matches: ['https://*.demo.test/*'], network: ['https://api.demo.test/*'] });
  const entry = v2({ version: '1.1.0',
    matches: ['https://music.demo.test/*', 'https://other.test/*'],
    network: ['https://api.demo.test/v2/*', 'https://images.cdn.test/*'] });
  const access = activityUpdateAccess(record, entry);
  assert.deepEqual(access.sites, ['https://other.test/*']);
  assert.deepEqual(access.network, ['https://images.cdn.test/*']);
  assert.deepEqual(access.pageReads, []);
  assert.equal(access.trustedCode, false);
  assert.equal(hasNewActivityAccess(access), true);
  assert.equal(hasNewActivityAccess(activityUpdateAccess(record, { ...record, version: '1.2.0' })), false);
});

test('servers a person added to a user-configured Activity never count as new websites', () => {
  const record = { id: 'jellyfin', version: '1.0.0', apiVersion: 1, siteAccess: 'user-configured',
    matches: ['https://media.home.test/*'], network: [] };
  const entry = { ...record, version: '1.1.0', matches: ['https://*/*'], network: ['https://images.jellyfin.test/*'] };
  assert.deepEqual(activityUpdateAccess(record, entry), {
    sites: [], network: ['https://images.jellyfin.test/*'], pageReads: [], trustedCode: false,
    removed: { sites: [], network: [], pageReads: [] }, sandboxed: false });
});

test('an update lists the websites, addresses and page reads it gives up, which are access changes too', () => {
  const record = v2({
    matches: ['https://www.demo.test/*', 'https://old.demo.test/*'], network: ['https://api.demo.test/*'],
    pageAccess: { url: true, title: true, media: true, selectors: {} },
  });
  const entry = v2({ version: '1.1.0', matches: ['https://www.demo.test/*'], network: [],
    settings: [{ id: 'showTitle', type: 'boolean', label: 'Show title', default: false }],
    pageAccess: { url: true, title: { setting: 'showTitle' }, selectors: {} } });
  const access = activityUpdateAccess(record, entry);
  assert.deepEqual(access.removed, {
    sites: ['https://old.demo.test/*'],
    network: ['https://api.demo.test/*'],
    pageReads: ['Page title (the text on the browser tab), now only while its “Show title” setting is on', 'Media playback and visibility'],
  });
  assert.equal(hasNewActivityAccess(access), false);
  assert.equal(hasActivityAccessChanges(access), true);
  assert.deepEqual(activityUpdateAccessGroups(access).map(({ change, kind }) => `${change}:${kind}`),
    ['removed:sites', 'removed:network', 'removed:reads']);
  const unchanged = activityUpdateAccess(record, { ...record, version: '1.2.0' });
  assert.equal(hasActivityAccessChanges(unchanged), false);
});

test('sandboxed updates list new page reads, but a new selector for the same value is not new access', () => {
  const record = v2({
    settings: [{ id: 'showTitle', type: 'boolean', label: 'Show page title', default: false }],
    pageAccess: {
      url: true, title: { setting: 'showTitle' }, queryParameters: ['v'],
      selectors: { title: { selector: 'h1.title', read: 'text', all: false } },
    },
  });
  const entry = v2({ version: '1.1.0', settings: record.settings, pageAccess: {
    url: true, media: true, title: true, queryParameters: ['v', 'list'],
    selectors: {
      title: { selector: 'h1.new-title', read: 'text', all: false },
      author: { selector: '.author', read: 'attribute', attribute: 'title', all: false },
    },
  } });
  assert.deepEqual(activityUpdateAccess(record, entry).pageReads, [
    'Page title (the text on the browser tab)',
    'Media playback and visibility',
    'Query parameter: list',
    'author: attribute title from .author',
  ]);
  // Reading every match where one was read before is more.
  const allTitles = v2({ version: '1.2.0', pageAccess: { ...record.pageAccess,
    selectors: { title: { selector: 'h1.title', read: 'text', all: true } } } });
  assert.deepEqual(activityUpdateAccess(record, allTitles).pageReads, ['title: text from h1.title (all matches)']);
});

test('a title read only while a setting is on is narrower than one that is always read', () => {
  const record = v2({ pageAccess: { url: true, title: true } });
  const entry = v2({ version: '1.1.0', settings: [{ id: 'showTitle', type: 'boolean', label: 'Show title', default: false }],
    pageAccess: { url: true, title: { setting: 'showTitle' } } });
  assert.deepEqual(activityUpdateAccess(record, entry).pageReads, []);
});

test('leaving the sandbox is new access; moving into it is not', () => {
  const sandboxed = v2();
  const trusted = { ...sandboxed, version: '2.0.0', apiVersion: 1, pageAccess: undefined };
  const leaving = activityUpdateAccess(sandboxed, trusted);
  assert.equal(leaving.trustedCode, true);
  assert.deepEqual(activityUpdateAccessGroups(leaving).map(({ kind }) => kind), ['code']);
  const entering = activityUpdateAccess({ ...trusted, version: '1.0.0' }, { ...sandboxed, version: '2.0.0' });
  assert.equal(hasNewActivityAccess(entering), false);
  assert.equal(entering.sandboxed, true);
  assert.deepEqual(activityUpdateAccessGroups(entering).map(({ change, kind }) => `${change}:${kind}`), ['removed:code']);
});

test('available updates are newer catalog versions this ChudPresence can install', () => {
  const installed = [
    { id: 'older', version: '1.0.0' }, { id: 'same', version: '1.0.0' }, { id: 'newer', version: '2.0.0' },
    { id: 'needs-extension', version: '1.0.0' }, { id: 'unsupported-api', version: '1.0.0' }, { id: 'unreadable', version: '1.0.0' },
  ];
  const catalog = { activities: [
    { id: 'older', version: '1.1.0', apiVersion: 1 },
    { id: 'same', version: '1.0.0', apiVersion: 1 },
    { id: 'newer', version: '1.5.0', apiVersion: 1 },
    { id: 'needs-extension', version: '1.1.0', apiVersion: 1, minExtensionVersion: '9.0.0' },
    { id: 'unsupported-api', version: '1.1.0', apiVersion: 99 },
    { id: 'unreadable', version: '1.1.0', apiVersion: 1, unsupportedBy: '2.2.0' },
    { id: 'not-installed', version: '1.1.0', apiVersion: 1 },
  ] };
  assert.deepEqual(availableActivityUpdates(catalog, installed, '2.2.0').map(({ entry }) => entry.id), ['older']);
  assert.deepEqual(availableActivityUpdates(null, installed, '2.2.0'), []);
  assert.equal(catalogEntryCompatibility(catalog.activities[3], '2.2.0'), 'Requires ChudPresence v9.0.0 or newer');
  assert.equal(catalogEntryCompatibility(catalog.activities[4], '2.2.0'), 'Requires Activity API v99');
});

test('Update all leaves for the Library an update that changes access, replaces a local copy, or turns off a feature', () => {
  const record = v2({ source: { type: 'repository' }, missingFeatures: null });
  const same = v2({ version: '1.1.0' });
  assert.equal(updateReviewReason(record, same, '2.2.0'), '');
  assert.equal(updateReviewReason({ ...record, source: { type: 'bundled' } }, same, '2.2.0'), '');
  assert.equal(updateReviewReason(record, { ...same, network: ['https://api.demo.test/*'] }, '2.2.0'), 'access');
  assert.equal(updateReviewReason({ ...record, source: { type: 'local' } }, same, '2.2.0'), 'local');
  assert.equal(updateReviewReason({ ...record, source: undefined }, same, '2.2.0'), 'local');
  const limited = { ...same, recommendedExtensionVersion: '2.4.0', optionalFeatures: [{ name: 'Chapters', minExtensionVersion: '2.4.0' }] };
  assert.equal(updateReviewReason(record, limited, '2.2.0'), 'features');
  const alreadyMissing = { ...record, missingFeatures: { recommendedVersion: '2.4.0', features: [{ name: 'Chapters', minExtensionVersion: '2.4.0' }] } };
  assert.equal(updateReviewReason(alreadyMissing, limited, '2.2.0'), '', 'a feature already off is not news');
});

test('an update can wait for review for several reasons, listed in the order the Library asks', () => {
  const record = v2({ source: { type: 'local' }, missingFeatures: null });
  const entry = v2({ version: '1.1.0', network: ['https://api.demo.test/*'], recommendedExtensionVersion: '2.4.0',
    optionalFeatures: [{ name: 'Chapters', minExtensionVersion: '2.4.0' }] });
  assert.deepEqual(updateReviewReasons(record, entry, '2.2.0'), ['access', 'local', 'features']);
  assert.equal(updateReviewReason(record, entry, '2.2.0'), 'access');
  assert.deepEqual(updateReviewReasons({ ...record, source: { type: 'repository' } }, v2({ version: '1.1.0' }), '2.2.0'), []);
});

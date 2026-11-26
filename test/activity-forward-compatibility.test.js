import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVITY_API_VERSION,
  missingActivityFeatures,
  normalizeActivityReport,
  recommendedActivityExtensionVersion,
  unknownActivityMetadataFields,
  validateActivityMetadata,
} from '../extension/core/activity-validator.js';

// The running extension validates leniently, so an Activity built for a later version runs
// here without that version's additions. Authoring tools validate strictly.

function metadata(overrides = {}) {
  return {
    id: 'sample-activity',
    name: 'Sample Activity',
    description: 'A sample website observer.',
    version: '1.2.3',
    apiVersion: ACTIVITY_API_VERSION,
    matches: ['https://example.com/*'],
    entry: 'activity.js',
    ...overrides,
  };
}

test('lenient metadata keeps presentation fields a later version added and keeps everything else closed', () => {
  for (const apiVersion of [1, 2]) {
    const later = metadata({
      apiVersion, ...(apiVersion === 2 ? { pageAccess: { url: true } } : {}),
      presence: { kind: 'video', banner: 'wide' },
      settingsUi: {
        layout: 'grid', hiddenOptions: ['showPaused', 'showChapters'], statusLabels: { app: 'Site', album: 'Album' },
        alternativeDisplay: { description: 'Series first', icon: 'tv' },
      },
    });
    const normalized = validateActivityMetadata(later, { lenient: true });
    // Kept as written, so a version that knows them uses them without a reinstall.
    assert.deepEqual(normalized.settingsUi, later.settingsUi);
    assert.deepEqual(normalized.presence, later.presence);
    assert.deepEqual(unknownActivityMetadataFields(later), [
      'presence.banner', 'settingsUi.layout', 'settingsUi.statusLabels.album',
      'settingsUi.alternativeDisplay.icon', 'settingsUi.hiddenOptions: showChapters',
    ]);
    assert.throws(() => validateActivityMetadata(later), /presence contains an unsupported field/);
    assert.throws(() => validateActivityMetadata({ ...later, presence: undefined }), /settingsUi may contain only/);
    assert.deepEqual(unknownActivityMetadataFields(metadata({ apiVersion })), []);
  }
  // Known fields keep their checks, and a wrong type is no later addition.
  for (const invalid of [
    { presence: { kind: 'hologram' } }, { presence: { navigationGraceMs: 9000, later: true } },
    { settingsUi: { hiddenOptions: 'showPaused' } }, { settingsUi: { hiddenOptions: ['showPaused', 'showPaused'] } },
    { settingsUi: { hiddenOptions: ['Not An Id'] } }, { settingsUi: { statusLabels: { app: '' } } },
    { settingsUi: { alternativeDisplay: { label: 'x'.repeat(81), icon: 'tv' } } }, { settingsUi: [] },
  ]) {
    assert.throws(() => validateActivityMetadata(metadata(invalid), { lenient: true }), /presence|settingsUi/, JSON.stringify(invalid));
  }
  // Top-level fields, websites, page reads, settings, and people stay closed.
  for (const closed of [
    metadata({ permissions: ['tabs'] }), metadata({ apiVersion: 2, pageAccess: { url: true, cookies: true } }),
    metadata({ settings: [{ id: 'label', type: 'string', label: 'Label', default: '', secret: true }] }),
    metadata({ author: { name: 'Someone', email: 'someone@example.com' } }),
  ]) {
    assert.throws(() => validateActivityMetadata(closed, { lenient: true }), undefined, JSON.stringify(closed));
  }
});

test('an Activity names the version that turns on every feature and the features that need it', () => {
  const features = [
    { name: 'Alternative display', description: 'Names the series first.', minExtensionVersion: '2.3.0' },
    { name: 'Chapters', minExtensionVersion: '2.4.0' },
  ];
  const limited = metadata({ minExtensionVersion: '2.2.0', recommendedExtensionVersion: '2.4.0', optionalFeatures: features });
  assert.deepEqual(validateActivityMetadata(limited).optionalFeatures, features);
  assert.equal(recommendedActivityExtensionVersion(limited), '2.4.0');
  // Without a recommended version, the newest feature's version turns everything on.
  const derived = metadata({ minExtensionVersion: '2.2.0', optionalFeatures: features });
  validateActivityMetadata(derived);
  assert.equal(recommendedActivityExtensionVersion(derived), '2.4.0');
  assert.equal(recommendedActivityExtensionVersion(metadata()), '');

  assert.deepEqual(missingActivityFeatures(limited, '2.2.0'), {
    recommendedVersion: '2.4.0',
    features: [
      { name: 'Alternative display', description: 'Names the series first.', minExtensionVersion: '2.3.0' },
      { name: 'Chapters', minExtensionVersion: '2.4.0' },
    ],
  });
  assert.deepEqual(missingActivityFeatures(limited, '2.3.0'), {
    recommendedVersion: '2.4.0', features: [{ name: 'Chapters', minExtensionVersion: '2.4.0' }],
  });
  assert.deepEqual(missingActivityFeatures(limited, '2.4.0-beta.1').features.map(({ name }) => name), ['Chapters']);
  for (const version of ['2.4.0', '2.10.0', '3.0.0']) assert.equal(missingActivityFeatures(limited, version), null, version);
  // Below the minimum the Activity is refused, not limited.
  assert.equal(missingActivityFeatures(limited, '2.1.3'), null);
  assert.deepEqual(missingActivityFeatures(metadata({ minExtensionVersion: '2.2.0', recommendedExtensionVersion: '2.3.0' }), '2.2.0'),
    { recommendedVersion: '2.3.0', features: [] });
  assert.equal(missingActivityFeatures(metadata(), '2.2.0'), null);

  for (const [overrides, message] of [
    [{ minExtensionVersion: undefined }, /need minExtensionVersion 2\.2\.0 or newer/],
    [{ minExtensionVersion: '2.1.3' }, /need minExtensionVersion 2\.2\.0 or newer/],
    [{ minExtensionVersion: '2.2.0-beta' }, /need minExtensionVersion 2\.2\.0 or newer/],
    [{ recommendedExtensionVersion: 'soon' }, /semantic version/],
    [{ recommendedExtensionVersion: '2.2.0' }, /newer than its minExtensionVersion/],
    [{ recommendedExtensionVersion: '2.3.5' }, /Chapters needs a newer ChudPresence than recommendedExtensionVersion/],
    [{ optionalFeatures: [] }, /between 1 and 16/],
    [{ optionalFeatures: Array.from({ length: 17 }, (_, index) => ({ name: `F${index}`, minExtensionVersion: '2.3.0' })) },
      /between 1 and 16/],
    [{ optionalFeatures: [{ name: ' ', minExtensionVersion: '2.3.0' }] }, /needs a name/],
    [{ optionalFeatures: [features[0], { ...features[0], name: 'alternative display ' }] }, /more than once/],
    [{ optionalFeatures: [{ ...features[0], description: '' }] }, /description/],
    [{ optionalFeatures: [{ name: 'Chapters' }] }, /semantic version format/],
    [{ optionalFeatures: [{ name: 'Chapters', minExtensionVersion: '2.2.0' }] }, /must need a newer ChudPresence/],
    [{ optionalFeatures: [{ name: 'Chapters', minExtensionVersion: '2.3.0', since: 'later' }] }, /unsupported field since/],
  ]) {
    assert.throws(() => validateActivityMetadata({ ...limited, ...overrides }), message, JSON.stringify(overrides));
  }
  // A later version's fields in a feature are kept when validating leniently.
  const laterFeature = { ...limited, optionalFeatures: [{ name: 'Chapters', minExtensionVersion: '2.3.0', icon: 'list' }] };
  assert.deepEqual(validateActivityMetadata(laterFeature, { lenient: true }).optionalFeatures, laterFeature.optionalFeatures);
  assert.deepEqual(unknownActivityMetadataFields(laterFeature), ['optionalFeatures[0].icon']);
});

test('lenient reports leave out fields and status lines a later version added and list what they left out', () => {
  for (const apiVersion of [1, 2]) {
    const report = {
      kind: 'episode', media: { title: 'The 5 Spirit Guardians', series: 'Black Clover', network: 'TV' },
      display: { details: 'Black Clover', state: 'Episode 1', statusDisplay: 'subtitle', statusDisplayOverride: 'largeText',
        statusFields: { app: 'name', album: 'details', artist: 'largeText' }, layout: 'compact' },
      alternativeDisplay: { name: 'Black Clover', statusDisplay: 'name', badge: 'new' },
      playback: { state: 'playing', chapter: 3 },
      artwork: { large: 'https://example.com/a.png', medium: 'https://example.com/m.png' },
      buttons: [{ label: 'Watch', url: 'https://example.com/watch', icon: 'play' }],
      overlay: { kind: 'later' },
    };
    const ignored = [];
    const normalized = normalizeActivityReport(report, apiVersion, { lenient: true, ignored });
    assert.deepEqual(ignored, [
      'overlay', 'media.network', 'playback.chapter', 'display.layout', 'display.statusDisplay: subtitle',
      'display.statusDisplayOverride: largeText', 'display.statusFields.album', 'display.statusFields.artist: largeText',
      'alternativeDisplay.statusDisplay', 'alternativeDisplay.badge', 'artwork.medium', 'buttons[0].icon',
    ]);
    assert.equal(normalized.display.statusDisplay, 'details');
    assert.equal(Object.hasOwn(normalized.display, 'statusDisplayOverride'), false);
    assert.deepEqual(normalized.display.statusFields, { app: 'name' });
    assert.deepEqual(normalized.alternativeDisplay, {
      details: 'Black Clover', state: 'The 5 Spirit Guardians', statusDisplay: 'details', name: 'Black Clover',
    });
    assert.deepEqual(normalized.buttons, [{ label: 'Watch', url: 'https://example.com/watch' }]);
    for (const text of ['later', 'TV', 'compact', 'medium', 'play', 'badge']) {
      assert.equal(JSON.stringify(normalized).includes(`"${text}"`), false, text);
    }
    // Strict normalization, the default, refuses the same report.
    assert.throws(() => normalizeActivityReport(report, apiVersion), /unsupported field/);
    // Fields that decide what is shared, and wrong types, refuse the report either way.
    for (const invalid of [
      { kind: 'podcast' }, { visibility: 'hidden' }, { focusPolicy: 'visible' }, { media: { series: 'No title' } },
      { display: { statusDisplay: 7 } }, { display: { statusFields: { artist: '' } } }, { display: { statusFields: [] } },
      { playback: { state: 'buffering' } }, { artwork: { large: 'http://example.com/a.png' } }, { buttons: [{ label: 'x' }] },
    ]) {
      assert.throws(() => normalizeActivityReport({ ...report, ...invalid }, apiVersion, { lenient: true }),
        undefined, JSON.stringify(invalid));
    }
  }
  // A V1 Activity's V2-only fields are left out leniently.
  const ignored = [];
  const v1 = normalizeActivityReport({ kind: 'generic', media: { title: 'query' }, display: { name: 'Google' },
    playback: { elapsed: true } }, 1, { lenient: true, ignored });
  assert.deepEqual(ignored, ['playback.elapsed', 'display.name']);
  assert.equal(Object.hasOwn(v1.display, 'name'), false);
});

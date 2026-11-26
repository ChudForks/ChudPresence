import assert from 'node:assert/strict';
import test from 'node:test';
import { createPresenceIntent } from '../extension/core/presence.js';
import { normalizeActivityReport } from '../extension/core/activity-validator.js';
import { buildHeadlessActivity } from '../extension/discord/activity-builder.js';

test('media timers convert playback speed to wall time for V1 and V2 reports', () => {
  for (const apiVersion of [1, 2]) {
    for (const [rate, start, end] of [[2, 970, 1060], [0.5, 880, 1240], [1, 940, 1120]]) {
      const report = normalizeActivityReport({
        kind: 'video', media: { title: 'Playback speed fixture' },
        playback: { state: 'playing', position: 60, duration: 180, rate },
      }, apiVersion);
      const intent = createPresenceIntent(report, 1_000_000);
      assert.deepEqual(intent.timestamps, { start, end });
      assert.deepEqual(buildHeadlessActivity(intent, '123456789012345678').timestamps,
        { start: start * 1000, end: end * 1000 });

      const live = { ...report, playback: { ...report.playback, live: true } };
      assert.deepEqual(createPresenceIntent(live, 1_000_000).timestamps, { start });
      const paused = { ...report, playback: { ...report.playback, state: 'paused' } };
      assert.equal(createPresenceIntent(paused, 1_000_000).timestamps, null);
    }
    for (const rate of [0, Number.MIN_VALUE, 1e-12]) {
      const stalled = normalizeActivityReport({
        kind: 'video', media: { title: 'Stalled playback' },
        playback: { state: 'playing', position: 60, duration: 180, rate },
      }, apiVersion);
      assert.equal(createPresenceIntent(stalled, 1_000_000).timestamps, null);
      assert.equal(createPresenceIntent({ ...stalled, playback: { ...stalled.playback, live: true } }, 1_000_000).timestamps, null);
    }
  }
});

test('browsing elapsed timers remain wall time independently of media playback rate', () => {
  const report = normalizeActivityReport({
    kind: 'generic', media: { title: 'Browsing' },
    playback: { state: 'playing', elapsed: true, position: 60, rate: 2 },
  }, 2);
  assert.deepEqual(createPresenceIntent(report, 1_000_000).timestamps, { start: 940 });
});

test('V1 and V2 browsing can override the saved status line and omit all second-line fallbacks', () => {
  for (const apiVersion of [1, 2]) {
    const report = normalizeActivityReport({
      kind: 'generic', media: { title: 'Browsing Anikoto', creator: 'Fallback creator' },
      display: { details: 'Browsing Anikoto', state: '', statusDisplayOverride: 'name', hideState: true,
        stateUrl: 'https://example.com/creator' },
      artwork: { large: 'https://anikototv.to/AnikotoTheme/assets/images/favicon.png', largeText: 'Anikoto' },
    }, apiVersion);
    for (const statusDisplay of ['app', 'artist', 'track']) {
      const settings = { statusDisplay };
      const intent = createPresenceIntent({ ...report, activityName: 'Anikoto', activityId: 'anikoto' }, 100_000, settings);
      assert.equal(intent.statusDisplayType, 'name');
      assert.equal(intent.name, 'Anikoto');
      assert.equal(intent.details, 'Browsing Anikoto');
      assert.equal(intent.state, '');
      assert.equal(intent.stateUrl, undefined);
      assert.equal(intent.assets.largeImage, report.artwork.large);
      assert.deepEqual(settings, { statusDisplay });
      const activity = buildHeadlessActivity(intent, '1549066134706323548');
      assert.equal(activity.status_display_type, 0);
      assert.equal(Object.hasOwn(activity, 'state'), false);
      assert.equal(Object.hasOwn(activity, 'state_url'), false);
    }
  }
});

test('display controls are opt-in and a later playback report restores saved preferences', () => {
  for (const apiVersion of [1, 2]) {
    const playback = normalizeActivityReport({
      kind: 'episode', media: { title: 'Episode 9', series: 'Yani Neko' },
      display: { details: 'Yani Neko', state: 'Episode 9' },
      playback: { state: 'paused', position: 120, duration: 1422 },
    }, apiVersion);
    const intent = createPresenceIntent({ ...playback, activityName: 'Anikoto' }, 100_000, { statusDisplay: 'track' });
    assert.equal(intent.statusDisplayType, 'state');
    assert.equal(intent.state, 'Episode 9 • Paused');
    const explicitFalse = createPresenceIntent({ ...playback, display: { ...playback.display, hideState: false } }, 100_000);
    assert.equal(explicitFalse.state, 'Episode 9 • Paused');
    const hidden = createPresenceIntent({ ...playback, display: { ...playback.display, hideState: true } }, 100_000);
    assert.equal(hidden.state, '');
    for (const statusDisplayOverride of ['name', 'state', 'details']) {
      const overridden = createPresenceIntent({ ...playback, display: { ...playback.display, statusDisplayOverride } }, 100_000, { statusDisplay: 'app' });
      assert.equal(overridden.statusDisplayType, statusDisplayOverride);
    }
  }
});

test('Alternative display swaps in the lines each Activity wrote for its alternative layout', () => {
  for (const apiVersion of [1, 2]) {
    const report = normalizeActivityReport({
      kind: 'episode', media: { title: 'The 5 Spirit Guardians', series: 'Black Clover' },
      display: { details: 'Black Clover', detailsUrl: 'https://www.crunchyroll.com/series/GRE50KV36',
        state: 'Season 1 Part 4, Episode 1' },
      alternativeDisplay: { name: 'Black Clover', details: 'The 5 Spirit Guardians', state: 'Season 1 Part 4, Episode 1',
        statusFields: { app: 'name', artist: 'name', track: 'details' }, largeText: 'Season 1 Part 4' },
      artwork: { large: 'https://example.com/poster.png', largeText: 'The 5 Spirit Guardians' },
      playback: { state: 'playing', position: 60, duration: 1430 },
    }, apiVersion);
    const track = { ...report, activityName: 'Crunchyroll' };
    const discord = (settings, value = track) =>
      buildHeadlessActivity(createPresenceIntent(value, 100_000, settings), '1549066134706323548');

    const usual = discord({ statusDisplay: 'app' });
    assert.equal(usual.name, 'Crunchyroll');
    assert.equal(usual.details, 'Black Clover');
    assert.equal(usual.details_url, 'https://www.crunchyroll.com/series/GRE50KV36');
    assert.equal(usual.assets.large_text, 'The 5 Spirit Guardians');

    const alternative = discord({ statusDisplay: 'app', alternativeDisplay: true });
    assert.equal(alternative.name, 'Black Clover');
    assert.equal(alternative.details, 'The 5 Spirit Guardians');
    assert.equal(alternative.state, 'Season 1 Part 4, Episode 1');
    // Links and other lines come only from the alternative layout.
    assert.equal(Object.hasOwn(alternative, 'details_url'), false);
    assert.equal(alternative.assets.large_text, 'Season 1 Part 4');
    assert.equal(alternative.assets.large_image, 'https://example.com/poster.png');
    assert.equal(alternative.status_display_type, 0);
    assert.equal(discord({ statusDisplay: 'artist', alternativeDisplay: true }).status_display_type, 0);
    assert.equal(discord({ statusDisplay: 'track', alternativeDisplay: true }).status_display_type, 2);
    // A paused marker still follows the second line.
    const paused = { ...track, playback: { ...track.playback, state: 'paused' } };
    assert.equal(discord({ alternativeDisplay: true }, paused).state, 'Season 1 Part 4, Episode 1 • Paused');
    // With artwork off, the Activity logo keeps the alternative name as its text.
    const logo = createPresenceIntent(track, 100_000,
      { alternativeDisplay: true, showArtwork: false, logo: 'https://example.com/logo.png' });
    assert.equal(logo.assets.largeImage, 'https://example.com/logo.png');
    assert.equal(logo.assets.largeText, 'Black Clover');
  }
});

test('reports without alternative lines keep their usual lines while Alternative display is on', () => {
  const report = normalizeActivityReport({
    kind: 'generic', media: { title: 'Browsing Crunchyroll' }, display: { details: 'Browsing Crunchyroll', hideState: true },
  });
  const intent = createPresenceIntent({ ...report, activityName: 'Crunchyroll' }, 100_000, { alternativeDisplay: true });
  assert.equal(intent.name, 'Crunchyroll');
  assert.equal(intent.details, 'Browsing Crunchyroll');
  assert.equal(intent.state, '');
});

test('a report can choose the line for each saved status choice, and an override still wins', () => {
  for (const apiVersion of [1, 2]) {
    // A movie with its year on the second line: the artist choice shows the title, not the year.
    const movie = normalizeActivityReport({
      kind: 'movie', media: { title: 'Scarface' },
      display: { details: 'Scarface', state: '1983', statusFields: { artist: 'details' } },
      playback: { state: 'playing', position: 132, duration: 10190 },
    }, apiVersion);
    const shown = (statusDisplay, report = movie) =>
      createPresenceIntent({ ...report, activityName: 'Netflix' }, 100_000, { statusDisplay }).statusDisplayType;
    assert.deepEqual(['app', 'artist', 'track'].map((choice) => shown(choice)), ['name', 'details', 'details']);
    const intent = createPresenceIntent({ ...movie, activityName: 'Netflix' }, 100_000, { statusDisplay: 'artist' });
    const activity = buildHeadlessActivity(intent, '1549066134706323548');
    assert.equal(activity.status_display_type, 2);
    assert.equal(activity.details, 'Scarface');
    assert.equal(activity.state, '1983');
    // Choices the map leaves out keep the usual lines.
    const unmapped = { ...movie, display: { ...movie.display, statusFields: { track: 'state' } } };
    assert.deepEqual(['app', 'artist', 'track'].map((choice) => shown(choice, unmapped)), ['name', 'state', 'state']);
    const overridden = { ...movie, display: { ...movie.display, statusDisplayOverride: 'name' } };
    assert.deepEqual(['app', 'artist', 'track'].map((choice) => shown(choice, overridden)), ['name', 'name', 'name']);
  }
});

test('generic v2 pages preserve mode names, empty state and elapsed time through Discord formatting', () => {
  const report = normalizeActivityReport({
    kind: 'generic', media: { title: 'test' },
    display: { name: 'Google Images', details: 'Searching for : test', state: '', statusDisplay: 'name' },
    playback: { state: 'playing', elapsed: true, position: 11 },
    artwork: { large: 'https://www.google.com/images/branding/googleg/2x/googleg_standard_color_128dp.png', largeText: 'Google' },
  }, 2);
  const intent = createPresenceIntent({ ...report, activityName: 'Google', activityId: 'google' }, 100_000);
  assert.equal(intent.name, 'Google Images');
  assert.equal(intent.details, 'Searching for : test');
  assert.equal(intent.type, 'playing');
  assert.equal(intent.state, '');
  assert.equal(intent.statusDisplayType, 'name');
  assert.deepEqual(intent.timestamps, { start: 89 });
  const activity = buildHeadlessActivity(intent, '1549066134706323548');
  assert.equal(activity.name, 'Google Images');
  assert.equal(activity.type, 0);
  assert.equal(Object.hasOwn(activity, 'state'), false);
  assert.deepEqual(activity.timestamps, { start: 89000 });
  const hidden = createPresenceIntent(report, 100_000, { showArtwork: false, showTimestamps: false });
  assert.equal(hidden.assets, null);
  assert.deepEqual(hidden.timestamps, { start: 100 });
});

test('explicitly empty artwork text omits the music card album line through the V1 pipeline', () => {
  for (const album of [undefined, 'Stale album metadata']) {
    const report = normalizeActivityReport({
      kind: 'song',
      media: { title: 'Boulevard of Broken Dreams', artist: 'Green Day', ...(album ? { album } : {}) },
      playback: { state: 'playing', position: 168, duration: 260 },
      artwork: {
        large: 'https://cdn.example.com/cover.png',
        largeText: '',
        largeUrl: 'https://soundcloud.com/green-day/boulevard-of-broken-dreams',
      },
    });
    assert.equal(report.artwork.largeText, '');
    const intent = createPresenceIntent({ ...report, activityName: 'SoundCloud' }, 1_000_000);
    const activity = buildHeadlessActivity(intent, '123456789012345678');
    assert.equal(intent.assets.largeText, '');
    assert.equal(activity.details, 'Boulevard of Broken Dreams');
    assert.equal(activity.state, 'Green Day');
    assert.equal(Object.hasOwn(activity.assets, 'large_text'), false);
    assert.equal(activity.assets.large_image, report.artwork.large);
    assert.equal(activity.assets.large_url, report.artwork.largeUrl);
    assert.deepEqual(activity.timestamps, { start: 832000, end: 1092000 });
  }
});

test('omitted artwork text retains the album or title fallback', () => {
  for (const album of [undefined, 'An Album']) {
    const report = normalizeActivityReport({
      kind: 'song', media: { title: 'A Song', ...(album ? { album } : {}) },
      artwork: { large: 'https://cdn.example.com/cover.png' },
    });
    const intent = createPresenceIntent({ ...report, activityName: 'Music' });
    const activity = buildHeadlessActivity(intent, '123456789012345678');
    assert.equal(activity.assets.large_text, album || 'A Song');
  }
});

function intentWithoutSource(intent) {
  const { source, ...formatting } = intent;
  return formatting;
}

test('formats a song Activity through the generic presence path', () => {
  const intent = createPresenceIntent({
    source: 'sample-activity',
    activityName: 'Sample Music Activity',
    kind: 'song',
    title: 'A Song',
    artist: 'An Artist',
    album: 'An Album',
    artwork: 'https://example.com/art.jpg',
    url: 'https://music.example.com/watch?id=abcdefghijk',
    playing: true,
    position: 30,
    duration: 210,
  }, 1_000_000);

  assert.deepEqual(intent, {
    name: 'Sample Music Activity',
    type: 'listening',
    details: 'A Song',
    state: 'An Artist',
    statusDisplayType: 'name',
    timestamps: { start: 970, end: 1180 },
    assets: { largeImage: 'https://example.com/art.jpg', largeText: 'An Album' },
    buttons: [
      { label: 'Open', url: 'https://music.example.com/watch?id=abcdefghijk' },
    ],
    source: 'sample-activity',
  });
});

test('formats normalized Activity reports independently of their registered Activity ID', () => {
  const report = normalizeActivityReport({
    kind: 'episode',
    media: { title: 'The Adventure Begins', series: 'Example Series', season: 1, episode: 3 },
    playback: { state: 'playing', position: 120, duration: 1440 },
    artwork: { large: 'https://example.com/episode.jpg', largeText: 'The Adventure Begins' },
    buttons: [{ label: 'Watch', url: 'https://watch.example.com/episode/3' }],
  });
  const first = createPresenceIntent({
    ...report, activityId: 'crunchyroll', activityName: 'Example Activity', source: 'activity',
  }, 1_000_000);
  const second = createPresenceIntent({
    ...report, activityId: 'another-site', activityName: 'Example Activity', source: 'activity',
  }, 1_000_000);

  assert.deepEqual(intentWithoutSource(first), intentWithoutSource(second));
  assert.equal(first.type, 'watching');
  assert.equal(first.details, 'Example Series');
  assert.equal(first.state, 'The Adventure Begins');
  assert.deepEqual(first.timestamps, { start: 880, end: 2320 });
  assert.deepEqual(first.buttons, [{ label: 'Watch', url: 'https://watch.example.com/episode/3' }]);
});

test('passes clickable song, artist, and album URLs through the presence intent', () => {
  const intent = createPresenceIntent({
    ...normalizeActivityReport({
      kind: 'song',
      media: { title: 'Track', artist: 'Artist', album: 'Album' },
      display: {
        detailsUrl: 'https://music.example.com/watch?v=1',
        stateUrl: 'https://music.example.com/artist/1',
      },
      artwork: {
        large: 'https://cdn.example.com/cover.png',
        largeUrl: 'https://music.example.com/album/1',
      },
    }),
    activityName: 'Music',
  }, 1_000_000);
  assert.equal(intent.detailsUrl, 'https://music.example.com/watch?v=1');
  assert.equal(intent.stateUrl, 'https://music.example.com/artist/1');
  assert.equal(intent.assets.largeUrl, 'https://music.example.com/album/1');

  const hiddenArtwork = createPresenceIntent({
    ...normalizeActivityReport({
      kind: 'song', media: { title: 'Track' },
      artwork: { largeUrl: 'https://music.example.com/album/1' },
    }),
    activityName: 'Music',
  }, 1_000_000, { showArtwork: false });
  assert.equal(hiddenArtwork.assets, null);
});

test('uses generic song, movie, and stream report semantics', () => {
  const song = createPresenceIntent({
    ...normalizeActivityReport({ kind: 'song', media: { title: 'Song', artist: 'Artist', album: 'Album' } }),
    activityName: 'Music Activity',
  });
  assert.equal(song.type, 'listening');
  assert.equal(song.details, 'Song');
  assert.equal(song.state, 'Artist');

  const movie = createPresenceIntent({
    ...normalizeActivityReport({ kind: 'movie', media: { title: 'Movie' } }),
    activityName: 'Film Activity',
  });
  assert.equal(movie.type, 'watching');
  assert.equal(movie.details, 'Movie');

  const stream = createPresenceIntent({
    ...normalizeActivityReport({
      kind: 'stream', media: { title: 'Live show', creator: 'Creator' },
      buttons: [{ label: 'Watch', url: 'https://stream.example.com/live' }],
      playback: { live: true, position: 30 },
    }),
    activityName: 'Stream Activity',
  }, 1_000_000);
  assert.equal(stream.type, 'watching');
  assert.equal(stream.streamUrl, undefined);
  assert.equal(stream.state, 'Creator • Live');
});

test('applies installed Activity status, artwork, timer, and button preferences', () => {
  const intent = createPresenceIntent({
    source: 'sample-activity',
    activityName: 'Sample Music Activity',
    kind: 'song',
    title: 'A Song',
    artist: 'An Artist',
    artwork: 'https://example.com/art.jpg',
    url: 'https://music.example.com/watch?id=abcdefghijk',
    playing: true,
    position: 30,
    duration: 210,
  }, 1_000_000, {
    statusDisplay: 'track',
    showArtwork: false,
    showTimestamps: false,
    showButtons: false,
  });

  assert.equal(intent.statusDisplayType, 'details');
  assert.equal(intent.assets, null);
  assert.deepEqual(intent.timestamps, { start: 1000 });
  assert.deepEqual(intent.buttons, []);
});

test('with Artwork off, an Activity logo replaces its artwork', () => {
  const logo = 'https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities/main/activities/netflix/icon.png';
  const track = {
    activityId: 'netflix',
    activityName: 'Netflix',
    kind: 'episode',
    media: { title: 'Episode', series: 'Series' },
    playback: { state: 'paused', position: 30, duration: 1200 },
    display: { details: 'Series', state: 'Episode' },
    artwork: { large: 'https://occ.nflxso.net/art.jpg', largeText: 'S1:E2', small: 'https://example.com/pause.png' },
    buttons: [],
    visibility: 'normal',
  };
  assert.deepEqual(createPresenceIntent(track, 1_000_000, { showArtwork: false, logo }).assets,
    { largeImage: logo, largeText: 'Netflix' }, 'the logo is shown alone, labeled with the Activity');
  assert.equal(createPresenceIntent(track, 1_000_000, { showArtwork: true, logo }).assets.largeImage, track.artwork.large,
    'artwork still wins while Artwork is on');
  assert.equal(createPresenceIntent(track, 1_000_000, { showArtwork: false, logo: 'http://example.com/logo.png' }).assets, null,
    'an unsafe logo address is not sent');
});

test('the Activity logo stands in for missing, unsafe, or overlong artwork', () => {
  const logo = 'https://raw.githubusercontent.com/ChudForks/ChudPresence-Activities/main/activities/anikoto/icon.png';
  const pause = 'https://example.com/pause.png';
  const tooLong = `https://example.com/${'a'.repeat(240)}.jpg`;
  const intent = (artwork, settings = { logo }) => createPresenceIntent({
    activityId: 'anikoto',
    activityName: 'Anikoto',
    kind: 'episode',
    media: { title: 'Episode', series: 'Series' },
    playback: { state: 'paused', position: 30, duration: 1200 },
    display: { details: 'Series', state: 'Episode' },
    artwork,
    buttons: [],
    visibility: 'normal',
  }, 1_000_000, settings);

  assert.deepEqual(intent({ small: pause, smallText: 'Paused' }).assets,
    { largeImage: logo, largeText: 'Anikoto', smallImage: pause, smallText: 'Paused' },
    'missing artwork keeps its paused badge beside the logo');
  assert.deepEqual(intent({ large: 'http://example.com/poster.jpg', largeText: 'S1:E2' }).assets,
    { largeImage: logo, largeText: 'S1:E2' }, 'an unsafe poster gives way to the logo, keeping its text');
  assert.equal(intent({ large: tooLong }).assets.largeImage, logo, 'Discord would reject a poster address this long');
  assert.equal(intent({ large: 'https://example.com/poster.jpg', small: tooLong }).assets.smallImage, undefined,
    'an overlong badge is left out rather than rejecting the presence');
  assert.equal(intent({ large: 'https://example.com/poster.jpg' }).assets.largeImage, 'https://example.com/poster.jpg');
  assert.equal(intent({}, {}).assets, null, 'without a logo, missing artwork still sends no image');
});

test('forwards a paused album-art badge as the small image', () => {
  const intent = createPresenceIntent({
    activityId: 'youtube-music',
    activityName: 'YouTube Music',
    kind: 'song',
    media: { title: 'A Song', artist: 'An Artist', album: 'An Album' },
    playback: { state: 'paused', position: 12, duration: 180 },
    display: { details: 'A Song', state: 'An Artist' },
    artwork: {
      large: 'https://example.com/cover.png',
      largeText: 'An Album',
      small: 'https://example.com/pause.png',
      smallText: 'Paused',
    },
    visibility: 'normal',
  }, 1_000_000);

  assert.equal(intent.timestamps, null);
  assert.equal(intent.state, 'An Artist • Paused');
  assert.deepEqual(intent.assets, {
    largeImage: 'https://example.com/cover.png',
    largeText: 'An Album',
    smallImage: 'https://example.com/pause.png',
    smallText: 'Paused',
  });
});

test('omits timers while paused and rejects unsafe URLs', () => {
  const intent = createPresenceIntent({
    kind: 'episode',
    media: { title: 'Episode title', series: 'Series title' },
    playback: { state: 'paused', position: 0, duration: 0, live: false, rate: 1 },
    display: { details: 'Series title', state: 'Episode title', statusDisplay: 'details' },
    artwork: { large: 'http://example.com/art.jpg' },
    buttons: [{ label: 'Unsafe', url: 'http://example.com/watch' }],
    visibility: 'normal',
    activityName: 'Crunchyroll',
  });

  assert.equal(intent.timestamps, null);
  assert.equal(intent.assets, null);
  assert.deepEqual(intent.buttons, []);
  assert.equal(intent.details, 'Series title');
  assert.equal(intent.state, 'Episode title • Paused');
});

test('uses generic Activity reports for YouTube Shorts and live streams', () => {
  const short = createPresenceIntent({
    activityId: 'youtube',
    activityName: 'YouTube',
    source: 'activity',
    ...normalizeActivityReport({
      kind: 'video',
      media: { title: 'A Short', creator: 'A Creator' },
      playback: { state: 'playing', position: 5, duration: 20 },
      display: { details: 'A Short', state: 'A Creator' },
      artwork: { large: 'https://example.com/short.jpg', largeText: 'A Short' },
      buttons: [
        { label: 'Watch Short', url: 'https://www.youtube.com/shorts/abcdefghijk' },
        { label: 'View channel', url: 'https://www.youtube.com/@creator' },
      ],
    }),
  }, 1_000_000, { statusDisplay: 'artist' });

  assert.equal(short.name, 'YouTube');
  assert.equal(short.details, 'A Short');
  assert.equal(short.state, 'A Creator');
  assert.equal(short.statusDisplayType, 'state');
  assert.deepEqual(short.buttons, [
    { label: 'Watch Short', url: 'https://www.youtube.com/shorts/abcdefghijk' },
    { label: 'View channel', url: 'https://www.youtube.com/@creator' },
  ]);

  const live = createPresenceIntent({
    activityId: 'youtube',
    activityName: 'YouTube',
    source: 'activity',
    ...normalizeActivityReport({
      kind: 'stream',
      media: { title: 'Live now', creator: 'A Channel' },
      playback: { state: 'playing', position: 90, live: true },
      display: { details: 'Live now', state: 'A Channel' },
      buttons: [{ label: 'Watch on YouTube', url: 'https://www.youtube.com/watch?v=abcdefghijk' }],
    }),
  }, 1_000_000, { statusDisplay: 'track' });

  assert.equal(live.state, 'A Channel • Live');
  assert.equal(live.statusDisplayType, 'details');
  assert.deepEqual(live.timestamps, { start: 910 });
});

test('series and episode status choices follow the content in either display order', () => {
  for (const apiVersion of [1, 2]) {
    for (const [display, seriesField, episodeField, episodeText] of [
      [undefined, 'details', 'state', 'The Adventure Begins'],
      [{ details: 'Example Series', state: 'Season 1, Episode 3' }, 'details', 'state', 'Season 1, Episode 3'],
      [{ details: 'The Adventure Begins', state: 'Example Series' }, 'state', 'details', 'The Adventure Begins'],
    ]) {
      const report = normalizeActivityReport({
        kind: 'episode',
        media: { title: 'The Adventure Begins', series: 'Example Series', season: 1, episode: 3 },
        ...(display ? { display } : {}),
      }, apiVersion);
      const series = createPresenceIntent(report, 1_000_000, { statusDisplay: 'artist' });
      const episode = createPresenceIntent(report, 1_000_000, { statusDisplay: 'track' });
      assert.equal(series.statusDisplayType, seriesField);
      assert.equal(series[series.statusDisplayType], 'Example Series');
      assert.equal(episode.statusDisplayType, episodeField);
      assert.equal(episode[episode.statusDisplayType], episodeText);
      assert.equal(createPresenceIntent(report, 1_000_000, { statusDisplay: 'app' }).statusDisplayType, 'name');
      const overridden = { ...report, display: { ...report.display, statusDisplayOverride: 'name' } };
      assert.equal(createPresenceIntent(overridden, 1_000_000, { statusDisplay: 'artist' }).statusDisplayType, 'name');
    }
  }
});

test('uses Activity-authored Crunchyroll display overrides without a provider branch', () => {
  const episode = createPresenceIntent({
    activityId: 'crunchyroll',
    activityName: 'Crunchyroll',
    ...normalizeActivityReport({
      kind: 'episode',
      media: { title: 'The Adventure Begins', series: 'Example Series', season: 1, episode: 3 },
      display: { details: 'Example Series', state: 'Season 1, Episode 3', statusDisplay: 'details' },
      artwork: { large: 'https://example.com/episode.jpg', largeText: 'The Adventure Begins' },
      buttons: [
        { label: 'Watch on Crunchyroll', url: 'https://www.crunchyroll.com/watch/ABC123' },
        { label: 'View series', url: 'https://www.crunchyroll.com/series/XYZ789' },
      ],
    }),
  }, 1_000_000);

  assert.equal(episode.details, 'Example Series');
  assert.equal(episode.state, 'Season 1, Episode 3');
  assert.equal(episode.assets.largeText, 'The Adventure Begins');
  assert.equal(episode.statusDisplayType, 'details');
  assert.deepEqual(episode.buttons, [
    { label: 'Watch on Crunchyroll', url: 'https://www.crunchyroll.com/watch/ABC123' },
    { label: 'View series', url: 'https://www.crunchyroll.com/series/XYZ789' },
  ]);

  const movie = createPresenceIntent({
    activityId: 'crunchyroll',
    activityName: 'Crunchyroll',
    ...normalizeActivityReport({
      kind: 'movie',
      media: { title: 'Example Movie' },
      buttons: [{ label: 'Watch movie', url: 'https://www.crunchyroll.com/watch/MOVIE123' }],
    }),
  });
  assert.equal(movie.details, 'Example Movie');
  assert.equal(movie.state, 'Crunchyroll');
  assert.deepEqual(movie.buttons, [
    { label: 'Watch movie', url: 'https://www.crunchyroll.com/watch/MOVIE123' },
  ]);
});

test('uses Activity-authored 67Movies display without a provider branch', () => {
  const episode = createPresenceIntent({
    activityId: '67movies',
    activityName: '67Movies',
    source: 'activity',
    ...normalizeActivityReport({
      kind: 'episode',
      media: {
        title: 'Episode title',
        series: 'Series name',
        season: 2,
        episode: 4,
        subtitle: 'Season 2, Episode 4',
      },
      display: { details: 'Series name', state: 'Season 2, Episode 4' },
      artwork: {
        large: 'https://image.tmdb.org/t/p/w500/still.jpg',
        largeText: 'Season 2, Episode 4 • Episode title',
      },
      buttons: [
        { label: 'Watch on 67Movies', url: 'https://67movies.st/watch/tv/123/2/4' },
        { label: 'Open 67Movies', url: 'https://67movies.st/' },
      ],
    }),
  }, 1_000_000);

  assert.equal(episode.name, '67Movies');
  assert.equal(episode.type, 'watching');
  assert.equal(episode.details, 'Series name');
  assert.equal(episode.state, 'Season 2, Episode 4');
  assert.equal(episode.assets.largeText, 'Season 2, Episode 4 • Episode title');
  assert.deepEqual(episode.buttons, [
    { label: 'Watch on 67Movies', url: 'https://67movies.st/watch/tv/123/2/4' },
    { label: 'Open 67Movies', url: 'https://67movies.st/' },
  ]);

  const movie = createPresenceIntent({
    activityId: '67movies',
    activityName: '67Movies',
    source: 'activity',
    ...normalizeActivityReport({
      kind: 'movie',
      media: { title: 'Example Movie', subtitle: '2024' },
      buttons: [
        { label: 'Watch movie', url: 'https://67movies.st/watch/movie/456' },
        { label: 'Open 67Movies', url: 'https://67movies.st/' },
      ],
    }),
  });
  assert.equal(movie.details, 'Example Movie');
  assert.equal(movie.state, '67Movies');
  assert.equal(movie.buttons[0].label, 'Watch movie');
});

test('uses dedicated 67Movies episode and movie layouts', () => {
  const episode = createPresenceIntent({
    activityName: '67Movies',
    presenceKind: 'video',
    source: 'movies67',
    kind: 'episode',
    title: 'Episode title',
    artist: 'Series name',
    album: 'Season 2, Episode 4',
    artwork: 'https://image.tmdb.org/t/p/w500/still.jpg',
    url: 'https://67movies.st/watch/tv/123/2/4',
    playing: true,
    display: {
      details: 'Series name', state: 'Episode title',
      largeText: 'Season 2, Episode 4 • Episode title',
      statusFields: { app: 'name', series: 'details', episode: 'state' },
    },
    buttons: [
      { label: 'Watch on 67Movies', url: 'https://67movies.st/watch/tv/123/2/4' },
      { label: 'Open 67Movies', url: 'https://67movies.st/' },
    ],
  }, 1_000_000, { statusDisplay: 'episode' });

  assert.equal(episode.details, 'Series name');
  assert.equal(episode.state, 'Episode title');
  assert.equal(episode.assets.largeText, 'Season 2, Episode 4 • Episode title');
  assert.equal(episode.statusDisplayType, 'state');
  assert.deepEqual(episode.buttons, [
    { label: 'Watch on 67Movies', url: 'https://67movies.st/watch/tv/123/2/4' },
    { label: 'Open 67Movies', url: 'https://67movies.st/' },
  ]);

  const movie = createPresenceIntent({
    activityName: '67Movies',
    presenceKind: 'video',
    source: 'movies67',
    kind: 'movie',
    title: 'Movie title',
    url: 'https://67movies.st/watch/movie/456',
    playing: false,
    display: {
      details: 'Movie title', state: '67Movies', largeText: 'Movie title',
      statusFields: { app: 'name', series: 'details', episode: 'state' },
    },
    buttons: [
      { label: 'Watch movie', url: 'https://67movies.st/watch/movie/456' },
      { label: 'Open 67Movies', url: 'https://67movies.st/' },
    ],
  });
  assert.equal(movie.details, 'Movie title');
  assert.equal(movie.state, '67Movies • Paused');
  assert.deepEqual(movie.buttons, [
    { label: 'Watch movie', url: 'https://67movies.st/watch/movie/456' },
    { label: 'Open 67Movies', url: 'https://67movies.st/' },
  ]);
});

test('uses a generic Activity report for Twitch live presence', () => {
  const live = createPresenceIntent({
    activityId: 'twitch',
    activityName: 'Twitch',
    source: 'activity',
    kind: 'stream',
    media: { title: 'Ranked with friends', creator: 'Streamer' },
    playback: { state: 'playing', position: 75, duration: 0, live: true },
    artwork: { large: 'https://static-cdn.jtvnw.net/preview.jpg', largeText: 'Ranked with friends' },
    display: { details: 'Ranked with friends', state: 'Streamer', statusDisplay: 'details' },
    buttons: [{ label: 'Watch on Twitch', url: 'https://www.twitch.tv/streamer' }],
    visibility: 'normal',
  }, 1_000_000, { statusDisplay: 'artist' });

  assert.equal(live.name, 'Twitch');
  assert.equal(live.type, 'watching');
  assert.equal(live.streamUrl, undefined);
  assert.equal(live.state, 'Streamer • Live');
  assert.equal(live.statusDisplayType, 'state');
  assert.deepEqual(live.timestamps, { start: 925 });
  assert.deepEqual(live.buttons, [
    { label: 'Watch on Twitch', url: 'https://www.twitch.tv/streamer' },
  ]);
});

test('uses a generic Activity report for Kick VOD presence', () => {
  const vod = createPresenceIntent({
    activityId: 'kick',
    activityName: 'Kick',
    presenceKind: 'video',
    source: 'activity',
    kind: 'video',
    media: { title: 'A past broadcast', creator: 'Streamer' },
    playback: { state: 'playing', position: 40, duration: 120, live: false },
    artwork: { large: 'https://images.kick.com/video.jpg', largeText: 'A past broadcast' },
    display: { details: 'A past broadcast', state: 'Streamer', statusDisplay: 'details' },
    buttons: [
      { label: 'Watch on Kick', url: 'https://kick.com/streamer/videos/01234567-89ab-cdef-0123-456789abcdef' },
      { label: 'Visit channel', url: 'https://kick.com/streamer' },
    ],
    visibility: 'normal',
  }, 1_000_000, { statusDisplay: 'track' });

  assert.equal(vod.name, 'Kick');
  assert.equal(vod.details, 'A past broadcast');
  assert.equal(vod.state, 'Streamer');
  assert.equal(vod.statusDisplayType, 'details');
  assert.deepEqual(vod.buttons, [
    { label: 'Watch on Kick', url: 'https://kick.com/streamer/videos/01234567-89ab-cdef-0123-456789abcdef' },
    { label: 'Visit channel', url: 'https://kick.com/streamer' },
  ]);
});

test('does not create presence for idle, ad, or untitled tracks', () => {
  assert.equal(createPresenceIntent(null), null);
  assert.equal(createPresenceIntent({ idle: true, title: 'Idle' }), null);
  assert.equal(createPresenceIntent({ ad: true, title: 'Ad' }), null);
  assert.equal(createPresenceIntent({ playing: true }), null);
});

test('honors presence detail preferences', () => {
  const intent = createPresenceIntent({
    source: 'youtube',
    title: 'Video',
    artwork: 'https://example.com/art.jpg',
    url: 'https://www.youtube.com/watch?v=abcdefghijk',
    playing: true,
    position: 5,
    duration: 60,
  }, 1_000_000, {
    showArtwork: false,
    showTimestamps: false,
    showButtons: false,
  });

  assert.equal(intent.assets, null);
  assert.deepEqual(intent.timestamps, { start: 1000 });
  assert.deepEqual(intent.buttons, []);
});

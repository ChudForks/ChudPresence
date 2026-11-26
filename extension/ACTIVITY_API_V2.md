# Activity API v2

V2 keeps programmable JavaScript and V1-compatible presence reports while removing an
Activity's direct access to the website and the browser. Set `apiVersion: 2` in
`metadata.json` and ship `activity.js` as before. Load the files in the Library's
Developer view. The v1 packages and canonical v1 contract remain supported.

Starting in extension **2.0.5**, V1 and V2 reports may set
`focusPolicy: 'foreground'` for browsing presence. The core publishes that
report only while its tab is selected in the focused browser window. Page
focus is not required, so toolbar popups and the address bar can keep presence.
Switching tabs or leaving the browser suppresses it immediately; returning
restores a still-valid retained report. No extra tab-reading permission is used.
The trusted runtime supplies native top-page focus over its authenticated port,
and ChudPresence's own popup supplies its native focus. These signals cover
browsers that report `WINDOW_ID_NONE` for toolbar UI. They are not exposed as
guest capabilities. Native page blur/hidden or popup blur/disconnect revokes the
corresponding signal. If another extension's popup makes both window and page
focus unavailable, the core fails closed; no universal popup detector is used.

Omitting `focusPolicy`, or setting `'background'`, preserves existing playback
behavior. Choose the policy per report, including in Activities that switch
between browsing and playback. Foreground Activities should report valid page
data even when the document is blurred or hidden; the core handles eligibility.
Keep explicit clears for unsupported routes, invalid data and teardown: they
remove the report, as do tab/document retirement and freshness expiration.
Declare `minExtensionVersion: '2.0.5'` when using this field.

The extension's user-configured priority list uses existing report fields.
Media kinds (`song`, `video`, `movie`, `episode`, and `stream`) use their playback
state. Generic elapsed page reports and foreground reports without a media kind
are classified as browsing/page activity. A foreground video remains media;
`focusPolicy` still controls eligibility independently of ranking. Legacy generic
reports without page signals retain their playback classification. Activity code
does not assign its own numeric priority. Users can reorder the rules in
**extension popup → Settings → Activity priority**, including rules for particular Activities.

Activities contain JavaScript, including functions, closures, regular
expressions, promises, and custom selection and formatting logic.

## Execution boundary

The trusted extension loads a pinned, locally bundled QuickJS WebAssembly
interpreter inside a dedicated extension worker for each live Activity document.
An extension host document owns those workers (Chromium offscreen document or
Firefox background iframe); a separate v2 `USER_SCRIPT`
world collects only approved page snapshots. Package JavaScript never enters
the website's execution world. It executes inside the interpreter and has no browser `document`,
`window`, `chrome`, `browser`, `navigator`, cookies, local/session storage,
network APIs, DOM nodes, host functions, module loader, or WebAssembly API.
`Function` and constructor chains create functions inside the guest interpreter.
They cannot recover browser globals.

The only native bridge accepts a bounded JSON string and returns a guest string.
Async service results also cross as JSON. The guest never receives the extension
ownership capability or another Activity's storage namespace. Source travels as
data from the background to its worker, never evaluated by native browser
JavaScript. The page broker's CSP denies native string evaluation, WASM
compilation, and direct network connections. The extension's own policy allows
locally bundled WASM; strict website policies cannot block interpreter startup.
No new extension permissions are added.

Each guest owns a separate WASM instance with a 32 MiB linear-memory ceiling;
QuickJS heap/stack limits are 16 MiB/256 KiB. Each interpreter entry and promise
drain has a 50 ms deadline, at most 256 pending jobs, 16 outstanding requests,
and 30 requests per 10 seconds. Each entry includes its microtasks in the same
budget. Execution and memory failures dispose the VM and clear its presence.
Requests that exceed broker quotas are rejected.
The parent additionally terminates a worker that fails to complete startup in
five seconds or an update/promise resumption in two seconds, including native
engine operations. At most 16 live v2 document sessions run per extension; idle
workers expire after 120 seconds without snapshots. Chromium's shared offscreen
document preserves its private Discord cleanup lifecycle. Firefox's event-page
host has no unload cleanup: actual tab/document close events retain the shared
keepalive deletion path. Workers never receive Discord credentials. These safeguards are not an operating-system process
quota; selector evaluation and aggregate browser memory remain browser-managed.

Supported desktop platforms are Chromium 135+ and Firefox 153+. Firefox's native
`userScripts.execute` and message-sender `documentId` requirements are enforced by
its minimum version; Activity API versions and package contracts are identical.
Request Firefox's optional User Scripts permission from Activity Library before
installing Activities. See [Firefox installation and permissions](../ChudPresence-Firefox/README.md).

## Declare page reads

Page access defaults to none. All reads are fixed in package metadata and visible
on the Activity's Library card. Package code cannot introduce new selectors at
runtime. A metadata/source change goes through package installation again.

```json
{
  "id": "example-video-v2",
  "name": "Example Video",
  "description": "Report playback from public player metadata.",
  "version": "1.0.0",
  "apiVersion": 2,
  "matches": ["https://example.com/*"],
  "entry": "activity.js",
  "pageAccess": {
    "url": true,
    "media": true,
    "selectors": {
      "title": { "selector": "main h1", "read": "text" },
      "creators": { "selector": ".player .creator", "read": "text", "all": true },
      "artwork": { "selector": "meta[property='og:image']", "read": "attribute", "attribute": "content" },
      "episode": { "selector": "script[type='application/ld+json']", "read": "json", "path": ["episode"] },
      "shadowTitle": { "selector": "site-player >>> .title", "read": "text" }
    }
  }
}
```

`text` traverses public text, excluding forms, inputs, editables, hidden elements,
scripts, styles, templates, and marked authentication/payment containers.
`attribute` allows only `title`, `alt`, `aria-label`, `href`, `src`, `poster`,
`content`, and `datetime`. URL attributes are HTTPS-only and lose credentials,
query strings, and fragments. `content` is limited to known public social/title
metadata, such as `og:image`; a CSRF meta element cannot provide its content.

A container is marked when its `id`, `class`, `name`, `autocomplete`, or `role`
contains a sign-in, payment, or secret-value name such as `login`, `checkout`,
`token`, or `cookie` as a separate part. Nothing inside a marked container is
read. On `<html>` and `<body>`, names for a page's purpose (`login`, `checkout`,
`sessions`) still mark the whole page. From extension 2.2.0, a secret-value name
marks the whole page only when it is an entire name, such as `class="tokens"`.
A longer page-wide flag, such as `enable-spacing-tokens` or
`cookie-consent-open`, no longer hides every read on the page. The rule for
containers below `<body>` is unchanged.

`json` reads only typed `application/json` or `application/ld+json` script blocks
and requires an explicit nonempty own-property path. Credential keys and
prototype paths are rejected, nested credential keys are omitted, and output is
bounded. It does not execute script text or read arbitrary page globals.
Recognizable credential strings are redacted from all string reads. This includes
Bearer/JWT/Discord tokens and credential assignments; embedded URL queries and
fragments are removed.

Selectors support combinators, classes, IDs, nested `:is`, `:where`, `:not`,
`:has`, structural/nth pseudos, and `>>>` to traverse open shadow roots. Attribute
predicates use a fixed public allowlist. `value`, `content`, arbitrary `data-*`,
CSS escapes, and stateful pseudos are rejected. These restrictions also prevent
probing a secret value by checking whether an element matches a selector.

Each snapshot allows 32 declarations, 32 matches per declaration (`all: true`),
128 successful element reads, 4,096 characters per string, 64 KiB of captured
values, and 16 media elements. Missing/filtered scalar reads return `null`;
`all` reads return arrays. JSON parsing, traversal depth, scanned candidates, and
text traversal are bounded. Exhausted budgets can omit later values.

Media snapshots expose playback state and geometry, plus a sanitized poster:
`currentTime`, `duration`, `paused`, `ended`, `playbackRate`, `muted`, `visible`,
and `rect`. They omit signed playback sources. When `url` is declared,
`page.info()` exposes `origin`, `pathname`, and the document's `visibilityState`
(`visible`, `hidden`, or `prerender`). Visibility changes trigger an immediate
snapshot, including when an earlier update is still in flight.

For search/video routes, explicitly declare `queryParameters: ["q", "v"]` in
`pageAccess` and read `page.info().query.q` or `.v`. Only the first value for each
declared key is exposed (missing keys are `null`), with credential-pattern
filtering. `page.info().queryDuplicates`, when present, lists only declared key
names that occur more than once; additional values are never exposed. This works
independently of `url: true`. Up to 16 unique public
parameter names are allowed; credential/OAuth names such as `token`, `code`,
`state`, `key`, and `SAMLResponse` are rejected. Undeclared query values and the
URL fragment stay inaccessible.

## Read the page title (extension 2.2.0)

Declare `title` in `pageAccess` to read the title shown on the browser tab as
`page.info().title`. It is undeclared by default and works independently of
`url: true`.

```json
{
  "settings": [
    { "id": "shareTitle", "type": "boolean", "label": "Show the page title", "default": false }
  ],
  "pageAccess": { "title": { "setting": "shareTitle" } }
}
```

`"title": true` reads the title on every snapshot. Use it when the title is the
public name of what the page shows, such as a video or an article.
`"title": { "setting": "<id>" }` names one of the Activity's own boolean
settings. The host then releases the title only while the user has that setting
on. With it off, `page.info().title` is absent: the package never receives the
title, so it does not need to read the setting itself. Use the gated form with
`default: false` whenever a title can describe something personal, such as a
conversation, a document, or a search. Changing the setting takes effect on the
next snapshot.

Only the top document's title is read; a framed document has none. The value is
one line of at most 512 characters with whitespace collapsed, and passes through
the same credential redaction as every other string read. An empty title is
omitted. The Library's declared-page-access review lists the title and names
its setting. A site's suffix, such as ` - Example`, is left for the package to
remove. Packages using `title` must require `minExtensionVersion: '2.2.0'` or
newer. Package validation rejects one that does not, because earlier extensions
reject the declaration.

## Publishing a package that needs a newer extension

A package names two versions of ChudPresence:

- `minExtensionVersion` is the earliest version that runs it at all. Earlier
  versions refuse to install or run it. Raise it when the Activity is not worth
  using without a newer feature.
- `recommendedExtensionVersion` (extension 2.2.0) is the version in which every
  feature works. Versions from `minExtensionVersion` up to it run the Activity
  without the features they lack.

`optionalFeatures` (extension 2.2.0) names those features, each with the
version that has it, so an earlier version can say what will be missing:

```json
{
  "minExtensionVersion": "2.2.0",
  "recommendedExtensionVersion": "2.4.0",
  "optionalFeatures": [
    { "name": "Alternative display", "description": "Names the series in Discord's heading.", "minExtensionVersion": "2.3.0" },
    { "name": "Chapters", "minExtensionVersion": "2.4.0" }
  ]
}
```

On ChudPresence 2.3.0, the Library page for this Activity says that Chapters
stays off until ChudPresence 2.4.0. Installing it first asks the person, who
chooses **Install anyway** or **Not now**. An update asks only when it would
leave out a feature that the installed copy does not already lack. The features turn on once
ChudPresence updates, without reinstalling the Activity. Each feature needs a
`name` of up to 80 characters, unique within the package, and a
`minExtensionVersion` newer than the package's own and no newer than
`recommendedExtensionVersion`. `description` is optional, up to 160
characters. Without `recommendedExtensionVersion`, the newest feature version
is used. Both fields need `minExtensionVersion` 2.2.0 or newer, because earlier
versions reject them.

### What an earlier version ignores

From extension 2.2.0, a field ChudPresence does not know in these places is
ignored, not refused, so the rest of the Activity still works:

- in reports: any field, at the top level or inside `media`, `playback`,
  `display`, `alternativeDisplay`, `artwork`, or a button, and a status line
  name it does not know in `statusDisplay`, `statusDisplayOverride`, or
  `statusFields`;
- in metadata: fields inside `presence`, `settingsUi` (including its
  `statusLabels` and `alternativeDisplay`), and `optionalFeatures` entries, and
  `settingsUi.hiddenOptions` IDs.

Ignored report fields are left out of the presence. Ignored metadata fields are
kept with the installed package and take effect when ChudPresence updates. The
Developer view lists both. The fields themselves still need the right types and
limits: a report whose `media.title` is missing, or whose `kind`, `visibility`,
or `focusPolicy` this version does not know, is refused as before.

Everything else stays strict: top-level metadata fields, websites, network
origins, page reads, frames, and settings. Ignoring an addition there could let
an Activity run on more pages, or read more, than its author meant, so a
package that uses a later addition there needs that version as its
`minExtensionVersion`. Do the same for a report field that limits when a
presence is shared, as `focusPolicy` does: an earlier version would ignore it
and share the presence anyway.

Authoring tools validate strictly, so a misspelled field is still caught before
publishing. Extensions before 2.2.0 refuse every field they do not know.

### Catalog entries this version cannot read

Always set `minExtensionVersion` when a package uses a field added in a later
extension version that an earlier one cannot ignore. For `pageAccess`
additions, package validation enforces it. From extension 2.2.0, one catalog
entry that the running version cannot read no longer rejects the catalog:

- That entry is listed as requiring a newer ChudPresence and cannot be
  installed. This holds whether or not it declares `minExtensionVersion`.
- Only its name, description, version, API version, minimum version, category,
  and icon are kept. Its websites, page reads, network origins, and package
  files are not stored or shown, since this version cannot check them.
- An entry without a usable name and version is left out.
- Every other Activity in the catalog loads and installs as usual.

Extensions before 2.2.0 have no such tolerance. One catalog entry with a
`pageAccess` field they do not know makes them reject that repository's whole
refresh and keep their cached Activities. Publish a package that uses `title`,
or any later `pageAccess` field, only when that is acceptable for users who are
still on an earlier version.

## Bind metadata to a native player (extension 2.0.2)

Declare `media: true` and up to four `mediaScopes` to read public text or
attributes from the nearest matching ancestor of each video/audio element:

```json
{
  "media": true,
  "mediaScopes": {
    "card": {
      "container": ".reel-card",
      "ancestors": 16,
      "exclude": ".application-root",
      "selectors": {
        "caption": { "selector": ".caption", "read": "text" },
        "creator": { "selector": "header a", "read": "attribute", "attribute": "href" }
      }
    }
  }
}
```

`media.getAll()` retains its existing DOM order and adds `readyState`,
`visibleArea` (pixels clipped to the viewport), and `scopes` only when scopes
are declared. For example, `player.scopes.card` is either `null`, or
`{ reads: { caption: "Example", creator: "https://example.com/creator/" }, rejected: [] }`.
Playback and scoped reads belong to the same native element; no DOM identity,
node, persistent handle, page globals or execution capability crosses the sandbox.

The broker walks at most 16 ancestors and stops before HTML, BODY, MAIN,
`role="main"`, an excluded boundary or a hidden/sensitive container. The nearest
matching container must contain exactly one native player, counting hidden
players and players inside open shadow roots. Ambiguity fails closed. Reads
are limited to that container's descendants, including explicitly declared open
shadow traversal. Scoped JSON reads are not supported. `dir` joins the public
selector-attribute allowlist for caption layouts; it is not a new readable attribute.

Missing captures return `null` (or `[]` with `all`). Hidden, sensitive, oversized,
out-of-boundary or budget-limited captures additionally list their name in
`rejected`. A scalar uses its first matching element and does not skip an invalid
first candidate. Scoped text rejects hidden/sensitive descendants rather than
silently dropping them. Packages can therefore distinguish an absent caption
from an invalid caption and clear when winning-card metadata is rejected.
The ordinary public-string and URL sanitizers apply to every value.

All page and scoped declarations share the existing **32 captures, 128 reads
and 64 KiB captured-value budget** per snapshot. Scoped work additionally shares
512 selected candidates, 256 ancestor steps and 2048 inspected card descendants;
these limits do not multiply per player. Native discovery retains the existing
16-player cap. Scope budgets are spent on the largest visible players first;
output media order stays unchanged. Packages should select their player before
validating its metadata and clear on an invalid winner. They must not select a
smaller player merely because its metadata is complete.

Scopes are fixed metadata, displayed in the Library's declared-page-access
review, and supplied through normal package installation. Adding them requires
reimporting the updated package. Existing packages gain no scoped reads.

## Write an Activity

The host updates the snapshot approximately every two seconds, including SPA
route changes. Chromium can throttle background timers. Keep callbacks short;
select and format data with ordinary JavaScript. For example:

```js
ChudPresence.onUpdate(async () => {
  const title = ChudPresence.page.read('title') || ChudPresence.page.read('shadowTitle');
  const player = ChudPresence.media.getAll().find(media => media.visible && !media.ended);
  if (!title || !player) { await ChudPresence.clear(); return; }
  const artwork = ChudPresence.page.read('artwork');
  await ChudPresence.report({
    kind: 'video',
    media: { title },
    playback: {
      state: player.paused ? 'paused' : 'playing',
      position: player.currentTime,
      duration: player.duration,
      rate: player.playbackRate
    },
    ...(artwork ? { artwork: { large: artwork } } : {})
  });
});
```

`onUpdate(callback)` also passes the current deeply frozen JSON snapshot to the
callback and returns an unsubscribe function. Snapshot reads are synchronous.
Settings, storage, reports, clearing, logging, and network services are async:

| API | Result |
| --- | --- |
| `ChudPresence.apiVersion` | `2` |
| `page.read(name)` / `page.info()` / `media.getAll()` | Current snapshot data |
| `report(report)` / `clear()` | Validated V1-compatible reports and V2 presentation options / clear |
| `settings.get(id)` / `settings.getAll()` | Activity-defined settings |
| `storage.get(key)` / `set(key, value)` / `remove(key)` / `clear()` | Activity-scoped JSON storage, 64 KiB total |
| `net.fetch(url, options)` | `{ status, ok, contentType, data }` |
| `log.debug/info/warn/error(...args)` | Redacted local diagnostics, up to eight values and 4 KiB |

ChudPresence shows its own presence options for every Activity: `showPaused`,
`statusDisplay`, `showArtwork`, `showTimestamps`, and `showButtons`, plus
`alternativeDisplay` for Activities that declare an alternative layout (see
[Alternative display](#alternative-display)). They are applied when the presence
is built, so an Activity does not need settings of its own for them and cannot
install with settings that use those IDs.

Packages that still run on ChudPresence before 2.2.0 (no `minExtensionVersion`,
or one below 2.2.0) may keep a boolean setting named `showPaused`, `showArtwork`,
`showTimestamps`, or `showButtons`, as Activities published before 2.2.0 do. It
folds into the presence option of the same name: the settings panel shows the
option alone, and the package reads the option's value under its own setting ID,
with a settings change event when the option changes. If the setting was off,
the option starts off. Remove the setting when the package requires 2.2.0.

An Activity that never uses one of these options can leave it out of its settings
with `settingsUi.hiddenOptions` (extension 2.2.0), for example
`"settingsUi": { "hiddenOptions": ["showPaused"] }` for one that never reports
paused playback. Each ID may appear once. The option's saved value is kept, and it
still applies if the Activity reports that kind of data. The catalog build requires
`minExtensionVersion` 2.2.0 or newer with this field.

Extension 2.2.0 shows the Activity's logo whenever its presence has no usable
artwork: with `showArtwork` off, or when a report has no `artwork.large`, one that
is not HTTPS, or one longer than 256 characters, which Discord would reject.
Discord then shows the Activity's logo rather than ChudPresence's. With
`showArtwork` on, the report's other artwork fields, such as a small paused badge,
stay with the logo. The logo is `presence.logo` in metadata, a public HTTPS address
of at most 256 characters, for example
`"presence": { "logo": "https://example.com/logo.png" }`. Without one, a catalog
install uses its `icon.png` from the catalog revision it was installed from, and a
local package has no logo, so its presence has no image then. The catalog build
requires `minExtensionVersion` 2.2.0 or newer with `presence.logo`. An Activity whose
artwork is always its own logo can hide `showArtwork`.

V2 reports additionally accept `display.name` (a nonempty name up to 256
characters) to label modes of one Activity. `kind: 'generic'` page activities can
set `playback.elapsed: true` with `position` in seconds to show an elapsed timer
without a Live label. They must omit duration (or use zero) and cannot set
`live: true`. Their empty `display.state` stays omitted in Discord. For example:

```js
await ChudPresence.report({
  kind: 'generic', media: { title: 'Submitted query' },
  display: { name: 'Search Images', details: 'Searching for : Submitted query', state: '', statusDisplay: 'name' },
  playback: { state: 'playing', elapsed: true, position: 12 }
});
```

Use guest `Date.now()` and a closure to measure the current page session, resetting
it when query, mode, readiness or visibility changes. These fields add no page or
browser authority. Mode names and elapsed timers remain V2-only.

Extension **2.0.3** also adds shared V1/V2 presentation controls:
`display.statusDisplayOverride: 'name'` forces the compact status to show the
application/mode name even when the saved preference selects a media line.
The other accepted values are `details` and `state`. `display.hideState: true`
omits the second text line and its link, including fallback text and Live/Paused
markers. Both options are per-report and opt-in; omitting them on a subsequent
playback report restores normal formatting and the saved preference.
They do not alter saved settings or bypass artwork/button preferences.
Packages using them should require `minExtensionVersion: '2.0.3'`.

```js
await ChudPresence.report({
  kind: 'generic', media: { title: 'Browsing Example' },
  display: { details: 'Browsing Example', statusDisplayOverride: 'name', hideState: true },
  artwork: { large: 'https://example.com/logo.png', largeText: 'Example' },
});
```

Extension **2.2.0** adds `display.statusFields`, shared by V1 and V2. It
chooses the line each saved Status display choice shows for that report, while
the user's choice still applies. Keys are the choices `app`, `artist`, and
`track`; values are `name`, `details`, or `state`. Choices left out keep the
usual mapping, and `statusDisplayOverride` takes precedence. For example, a
movie whose second line is its year can send `statusFields: { artist: 'details' }`
so the artist choice shows the title instead of the year. Older extensions
reject reports with this field, so packages using it should require
`minExtensionVersion: '2.2.0'`.

### Alternative display

Extension **2.2.0** lets an Activity offer a second layout, shared by V1 and V2,
which people switch on with **Alternative display** in its settings. Each
Activity decides what the layout shows. Declare it with
`"settingsUi": { "alternativeDisplay": { "description": "..." } }`, where the
optional `label` (up to 80 characters) and `description` (up to 120) say what this
Activity's layout shows. The switch appears only for Activities that declare it.

Reports then carry the layout's lines in a top-level `alternativeDisplay` object.
While the switch is on, ChudPresence uses it in place of `display`: `name`
replaces the Activity name in Discord's heading, `largeText` replaces
`artwork.largeText`, and `details`, `detailsUrl`, `state`, `stateUrl`,
`hideState`, `statusFields`, and `statusDisplayOverride` work as they do in
`display`. Fields left out are not taken from `display`; `details` and `state`
default as they would in a report without `display`. For example, a series
can be named in the heading, with the episode and its season below it:

```js
return {
  kind: 'episode', media: { title: 'The 5 Spirit Guardians', series: 'Black Clover' },
  display: { details: 'Black Clover', state: 'Season 1 Part 4, Episode 1' },
  alternativeDisplay: { name: 'Black Clover', details: 'The 5 Spirit Guardians',
    state: 'Season 1 Part 4, Episode 1', statusFields: { app: 'name', artist: 'name', track: 'details' } },
};
```

Reports without `alternativeDisplay` keep their usual lines while the switch is
on. Activity code never reads the switch, so always send both layouts. Older
extensions reject these fields, so packages using them should require
`minExtensionVersion: '2.2.0'`.

### Presence during navigation

Starting in extension 2.0.1, a V2 package may declare
`"presence": { "kind": "generic", "navigationGraceMs": 4000 }` in metadata.
The optional grace is an integer from **0 to 5000 ms**, defaulting to zero.
The same metadata option is available to V1 packages starting in extension
**2.0.4**, with the same bounds and destination checks.
The extension retains the outgoing presence for at most that duration when a
top-level link, form submission or other Navigation API event identifies a new
document within the package's declared matches (and outside its exclusions).
A replacement report cancels the deadline and updates the presence directly.
Repeated unload signals do not extend it. Without a valid navigation hint, the
existing immediate document-exit cleanup remains in force.

The outgoing guest is stopped immediately; this option delays only its presence
removal. Tab removal overrides the grace immediately, including if the outgoing
document has already been retired. Activity teardown, disabling sharing, and a
closing/failure clear also bypass the pending navigation deadline. Late old
documents and canceled deadlines cannot erase replacement reports. The browser
close backup retains its existing immediate cleanup behavior.

This is an extension-enforced metadata preference, not a guest timer or an
arbitrary delay argument to `clear()`. In-page DOM loading gaps can be handled
inside the Activity using short, bounded retention across `onUpdate` snapshots.
An unsupported route or hidden page should still clear rather than retaining
stale content indefinitely.

The network broker retains v1's declared HTTPS path/origin permissions, user host
permission checks, GET/POST support, limited headers/body/response sizes,
concurrency bounds, and timeouts. Browser credentials are omitted, redirects
are rejected, and no referrer is sent. Discord endpoints remain reserved for
extension core. Activities supply their own request data; user/extension login
credentials are never supplied by the broker. Anonymous network results are
still untrusted external data. Prefer declaring narrow network paths.

No guest timers are installed; updates are host-controlled. Save long-lived
state in scoped storage. Disabling, removing, reloading, leaving the matched
route, destroying the document, or exhausting execution limits tears down the
guest. A failed guest stays stopped until an explicit reload or a new document;
polling does not retry failing source. Storage survives updates. V1-specific `page.execute`, direct DOM access,
and native lifecycle/navigation helpers require migration to snapshots and
`onUpdate`. There is no opt-in switch to re-enable native page execution in v2.

For custom players, select public DOM/JSON metadata, open shadow roots, native
media state, and anonymous API data, then combine them in JavaScript. If a site
requires a new protected capability, extend the trusted broker with a narrow,
reviewed data operation rather than adding an arbitrary-code bridge. This keeps
package logic flexible without granting access to the site's credential stores.

## Library banner (extension 2.2.0)

A package may ship one banner image for the Activity Library. Place a file
named `banner.webp`, `banner.jpg`, or `banner.png` beside `metadata.json`;
nothing is added to the metadata. The file must be the format its name says
and at most 256 KB, and a package keeps only one. A banner is optional: a
package without one keeps the glow drawn from its icon. V1 and V2 packages
carry banners the same way.

The Library shows the banner in two places with different shapes, always
filling the space and cropping from the centre:

| Place | Shape | What shows |
| --- | --- | --- |
| Activity card | about 2:1, down to 1.6:1 on narrow cards | The full height, with the left and right edges trimmed. The image fades out toward the Activity's name, so the upper half is what reads. |
| Activity page heading | about 3.4:1 on a laptop, wider on large displays, taller than wide on phones | The full width with the top and bottom trimmed on desktop. The name, description and controls sit over the lower half, under a dark scrim. |

Choosing and preparing a banner:

- **Size**: 1600 × 640 pixels (5:2). That shape sits between the card and the
  heading, so neither view crops much.
- **Safe area**: keep the subject inside the central 800 × 320 pixels. That
  area shows in every desktop view. Treat everything outside it as background
  that may be cut off.
- **Subject**: show what the site is like, not its logo. The icon already sits
  on top of the banner, and a second logo competes with it. Avoid text: it is
  cropped differently in each view and collides with the Activity's name.
- **Tone**: the Library is dark and its text is white. Prefer mid-tone or dark
  images in the site's own colours, and keep bright or busy areas out of the
  lower left, where the name sits, and the top corners, where the card shows
  the icon and the status badge.
- **Detail**: the card is about 440 pixels wide. Large shapes and colour carry
  at that size; fine detail does not.
- **Format**: WebP at quality 80 to 90 or JPEG suits photographs, gradients
  and rendered artwork, usually in 40 to 120 KB. Keep PNG for flat artwork
  with few colours. Use an opaque, still image.
- **Rights**: use artwork you made or are licensed to distribute. A service's
  brand guidelines usually cover its logo and colours, not its shows, films,
  or album covers.

To preview a banner, load the package in **Activity Library → Developer →
Load local Activity**, choosing the banner file together with `metadata.json`
and `activity.js`, then look at the card and open the Activity's page.

The catalog lists each banner's path and `bannerSha256`. The extension
verifies a catalog banner against that hash, stores it with the installed
Activity, and never fetches it again while that version is installed.

A banner needs no `minExtensionVersion`. It is a package file and a catalog
field, not package metadata, so extensions before **2.2.0** install and update
the same package and leave the banner out. Do not add a `banner` field to
`metadata.json`: every extension version rejects metadata fields it does not
know.

## Security limits and validation

This separates code execution from page authority; it cannot classify every
piece of page data. A website can display a credential as ordinary public text,
use an unrecognized field name, or put secrets in URL paths. An Activity can
publish or transmit data it is allowed to read, including private visible text.
Filtering is defense in depth, not proof that arbitrary selected data is public.
Review declarations and install packages you trust with those selected fields.
V1 retains its broader trusted-code model, so installing V1 alongside V2 does
not sandbox the V1 Activity. Browser/WASM/QuickJS vulnerabilities remain part of
the trusted computing base; keep pinned dependencies reviewed and updated.

The JSON contracts are in `schemas/activity-api-v2.json` and
`schemas/activity-v2.schema.json`; the V2 report schema is
`schemas/activity-v2-report.schema.json`. TypeScript declarations are in
`schemas/activity-api-v2.d.ts`. The runtime additionally validates selector
grammar, key safety, byte budgets, and DOM context; schema validation alone is
insufficient. Generate contracts with `node scripts/generate-v2-contract.mjs` and
the locally embedded VM with `npm run build:v2-engine`.

Run `npm ci`, `npm run check`, `npm test`, and `npm run build`. The optional
`node scripts/test-v2-browser.mjs` checks the actual unpacked extension, real
userScripts/WASM execution, private-data exclusions, guest escapes, storage,
presence, and interruption using an isolated browser profile and synthetic
HTTPS fixtures. It needs Playwright; see its environment overrides in the script.

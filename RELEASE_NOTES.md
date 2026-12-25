# ChudPresence 2.2.1

- Update Activities directly from their cards on the Activity Library's
  **Updates** tab, or update everything at once with **Update all** from the
  popup's update card or the Updates tab. Updates that do not change an
  Activity's access install right away in the background; updates that add or
  remove website, network, or page access, switch between trusted V1 and
  sandboxed V2, replace a locally loaded package, or turn off a feature the
  installed version has are shown one at a time for review before installing.
- New optional **Suggest Activities** setting (off by default) in the popup's
  **Settings** and as an optional step 4 in the setup guide. While on,
  ChudPresence checks the HTTPS address of the selected tab locally against its
  cached Activity catalog (never in private windows, never sending addresses
  anywhere) and shows a prompt on supported sites offering **Add Activity** or
  **Don't show again**. Turning it on requests optional `https://*/*` access
  and uses the `scripting` permission to show the prompt; turning it off
  removes that access and offers **Restore access** for any installed Activity
  that relied on it.
- Discord accounts now renew their tokens automatically in the background at
  startup and every six hours (including inactive accounts and while sharing is
  off), retry temporary failures with browser alarms, and stay saved through
  transient OAuth errors instead of disappearing — prompting you to reconnect
  only when authorization actually expires. Browser-close cleanup refreshes
  automatically after token rotation.
- Updated `PRIVACY.md` for **Suggest Activities**, local token renewal,
  SweetFox (replacing 67Movies), and shared TMDB API key ownership and privacy
  limits for SweetFox and Jellyfin.
- Removed the temporary pre-2.2.0 legacy Activity settings handoff now that all
  published Activities in the V1 and V2 catalogs have been updated for 2.2.0.
  Minimum and recommended extension version checks continue to handle
  compatibility.

# ChudPresence 2.2.0

- You can connect several Discord accounts and switch which one shares your
  activity from the popup, without signing in again. Switching removes your
  presence from the previous account first. Settings lists your saved
  accounts so you can use, add, or remove them. An existing connection
  becomes the first saved account. Accounts show their Discord profile
  picture, or their initial when there is no custom avatar.
- Experimental: **Publish to all accounts** in Settings shares your
  activity on every saved Discord account at once, not just the active
  one. It is off by default. Settings shows whether each account is
  sharing. Closing the browser clears the other accounts too, as it does
  the active one.
- With ChudPresence Link 0.5 or newer, your saved
  accounts keep working while linked. Accounts signed in to a Discord app on
  your PC (Discord, PTB, or Canary) share through Link, and the others keep
  sharing directly, so **Publish to all accounts** and switching accounts no
  longer pause while Link publishes. Each account's own session is removed
  before Link takes it, and Link confirms it cleared an account before
  ChudPresence shares on it again, so no account shows your activity twice.
  Settings marks the accounts sharing through Link. Older Link versions keep
  the previous behavior.
- Firefox: closing the browser clears your Discord activity again. Recent
  Firefox versions drop an extension's requests once the browser starts to
  quit, so the activity stayed until Discord expired it or you opened the
  page again. ChudPresence now clears it as the page is about to close.
- Each Activity's settings are now in one place. Its card under the popup's
  **Settings** and its page in the Activity Library show the same panel: its
  servers when it uses them, Discord presence options such as
  **Show while paused** and **Artwork**, then any settings the Activity adds
  itself. Before, the popup showed only the presence options and the Library
  only the Activity's own settings. Settings stay editable while an Activity
  is turned off, so you can choose them before it first runs.
- Activities can include a banner image. The Activity Library shows it on the
  Activity's card and across the heading of its page. Banners are optional:
  an Activity without one looks as it did before.
- Banners from the catalog are verified against the catalog's integrity hash
  and kept on this device with the installed Activity. Local packages can
  include one from the Developer view.
- Updated the bundled YouTube Activity to 1.1.0, which adds a banner, names
  its own logo, and shows browsing: the section you are in, such as
  Subscriptions or Searching YouTube (never the search text), or the
  channel you are viewing. **Show while browsing YouTube** in its settings
  turns this off.
- Sandboxed (V2) Activities can ask to read the page title, the text on the
  browser tab. An Activity can tie this to one of its own settings, and then
  ChudPresence only hands it the title while you have that setting on. The
  Activity Library lists the title under **Declared page access** and names
  the setting.
- Activities can choose which line each **Status display** choice shows. For
  example, a movie whose second line is its release year can show the movie
  title, not the year, when you pick the series or artist choice.
- Activities can offer an **Alternative display**: a second layout you can
  switch on in the Activity's settings. Each Activity decides what it shows and
  describes it next to the switch. The Crunchyroll Activity uses it to show
  "Watching" with the series name, then the episode, then its season part and
  episode number. The switch only appears for Activities that offer one, and it
  is off by default.
- Activities no longer repeat ChudPresence's presence options as settings of
  their own. Anikoto, Crunchyroll, Disney+, Hulu, SoundCloud, and YouTube
  Music each had a **Show artwork** switch beside **Artwork**, and their
  next versions remove it. Until those are published, the versions in the
  catalog still install and work: their settings show **Artwork** alone, and
  it turns their own switch on and off with it. If you had turned theirs off,
  **Artwork** starts off for that Activity, so its artwork stays hidden, and
  updating keeps your choice. Activities made for ChudPresence 2.2.0 or newer
  that repeat one of these options cannot be installed or updated.
- When there is no artwork to show, Discord now shows the Activity's own
  logo, such as the Netflix logo for Netflix, instead of ChudPresence's.
  That covers **Artwork** switched off, a title with no artwork, and an
  image Discord cannot use, such as an address too long for it, which
  before could stop the presence from appearing at all. Every official
  Activity with an **Artwork** switch now names its logo, so this works
  however the Activity was installed; others fall back to their icon from
  the catalog. A local package that names no logo still shows no artwork.
  These Activity versions need ChudPresence 2.2.0. The popup's now-playing
  card shows the same logo when the Activity sends no artwork of its own,
  such as while browsing, instead of an empty frame.
- An Activity can now hide presence options it never uses. With their latest
  versions, ChatGPT, Claude, Gemini, Grok, and Google no longer show
  **Show while paused**, since they never pause, and Google and Prime Video
  no longer show **Action buttons**, since they send none. ChatGPT, Claude,
  Gemini, Grok, Google, and Instagram no longer show **Artwork** either,
  since their artwork is always their logo. A hidden option keeps its saved
  value.
- An Activity in the catalog that this version cannot read, such as one built
  for a newer ChudPresence, no longer stops the rest of the catalog from
  loading. It is listed as requiring a newer version and cannot be installed
  until you update; every other Activity installs as usual.
- Activities built for a newer ChudPresence can still run on this one,
  without the features this version lacks. An Activity can name the version
  it needs at minimum and the version where everything works. In between, its
  Library page lists the features that stay off, and installing it asks first.
  Those features turn on once ChudPresence updates, without reinstalling the
  Activity. Below its minimum, an Activity still cannot be installed.
- Fixed sandboxed Activities reading nothing from the page on sites whose
  `<body>` carries a design flag such as `enable-spacing-tokens` or
  `cookie-consent-open`. Sign-in, checkout, and payment pages stay unreadable,
  and so does any part of a page marked as holding secrets.
- ChudPresence sends far fewer requests to Discord, so Discord rate limits it
  less often. A new song, episode, or video, a pause, or a seek still shows on
  Discord right away. An activity that has not changed is no longer sent again
  every few seconds; it is refreshed every five minutes so it stays visible.
  When an update fails, ChudPresence retries after a short wait that grows
  with each failure, up to five minutes, instead of on every update, and the
  status shows when it will try again. The retry sends whatever is playing by
  then. If Discord refused that activity itself, a different one, such as the
  next song, does not wait. **Publish to all accounts** follows the same rules
  for each account.
- Sandboxed (V2) Activities start again on their own after a tab has been
  quiet. When a page sends ChudPresence nothing for two minutes, for example
  a paused video in a background tab the browser has frozen, its Discord
  activity is still cleared. When the page wakes up, the Activity now runs
  again and shows on Discord only if it has something to show, as it would
  after a reload. Before, it stayed stopped in that tab until you reloaded the
  page. An Activity that stops with an error still waits for a reload.

# ChudPresence 2.1.3

- Setup and Activity Library guidance now use Chrome, Brave, or Edge names
  and extension settings addresses to match the current browser.
- Added support for the official Jellyfin V1 Activity, including HTTP/HTTPS
  server setup from the popup or Activity Library. It runs only on servers
  explicitly added by the user while the Activity is enabled; installation
  alone starts no page detection.
- Saved server scopes preserve protocol, port, and reverse-proxy base paths,
  survive Activity updates, and can be removed individually. Existing static
  Activity matches and V2 restrictions remain compatible.
- Kept ChudPresence Link's browser identity intact when an approved local
  Jellyfin server needs loopback website permission.

# ChudPresence 2.1.2

- Added a first-run setup page for Chromium browsers. It opens on first install and guides you through allowing User Scripts, connecting Discord, and trying the included YouTube Activity.
- Setup (Chromium and Firefox) now puts Connect Discord at step 2. Discord sign-in is optional only when the ChudPresence Link desktop app is paired, and the page links to its GitHub download and the Microsoft Store.
- The popup setup card and the Activity Library setup notice and guide link now appear in Chromium too.

# ChudPresence 2.1.1

- Fixed Series and Episode status selection for episode layouts, including
  Crunchyroll, regardless of which value appears on the first display line.
- Updated the bundled YouTube Activity to 1.0.6. Buffering is reported as
  non-playing until playback resumes, with immediate updates for playback events.
- Popup playback and visibility diagnostics now follow the selected presence
  tab. Activity report and clear history are labeled separately.
- Added GPL-3.0-only licensing and copyright notices to the repository and all
  browser packages.

## Compatibility and limitations

Discord's Headless Sessions transport remains experimental. Behavior can vary
by website and browser; immediate presence clearing cannot be guaranteed after
a crash or network outage. See the [V2 security limits](extension/ACTIVITY_API_V2.md#security-limits-and-validation)
for Activity access boundaries.

See [installation instructions](README.md#manual-installation) for browser setup. Activity
packages update separately from the extension. Existing locally loaded
Activities retain their stored source until you load updated package files.

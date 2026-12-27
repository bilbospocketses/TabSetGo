# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Historical release notes prior to this file live in [changes.txt](changes.txt).

## [Unreleased]

## [4.1.1] - 2026-12-27

### Added

- Options: a **Disconnect** button for every sync provider with something
  stored on this machine (WebDAV server details and app password, cloud
  tokens, the synced folder's handle), whether it is the active provider or
  not. The engine could disconnect before, but no page asked it to, so a
  stored WebDAV password could not be removed. A disconnect cuts off requests
  under way, nothing is sent after it, and only the active provider's
  disconnect turns sync off.
- Options: a line that says what the chosen provider is connected to, or that
  it is not connected. An error or the last sync time no longer hides that.
- The `identity` permission, which the Dropbox, OneDrive and Google Drive
  sign-ins need. Without it they would have failed once their client IDs are
  filled in. Chrome lists no warning for it.
- chore: Dependabot version updates for npm and github-actions (weekly,
  grouped) (#17)
- chore: OpenSSF Scorecard workflow — weekly supply-chain scoring with SARIF
  results on the Security tab (#19)
- docs: SECURITY.md (private advisory reporting flow), CONTRIBUTING.md, and
  CODEOWNERS (#19)
- Repo hardening (settings-side, no files): branch ruleset requiring the
  `e2e` + `CodeQL` + `Scorecard analysis` checks with signed commits and
  squash-only merges; tag ruleset protecting `v*` releases; CodeQL default
  setup; Actions allowlist with enforced SHA pinning
- ci: American-spelling gate inside the required `e2e` job — fails a PR whose
  added lines or commit messages use British spelling; runs
  bilbospocketses/american-spelling pinned to v1.0.2

### Changed

- The WebDAV app password and the cloud providers' tokens are stored encrypted
  (WebCrypto AES-GCM, 256 bit, a fresh IV for each write) in `storage.local`.
  The key is made in the browser, can't be exported by a script, and is kept in
  IndexedDB. It is in the same browser profile as the data, so this does not
  protect against someone who copies the whole profile. Sign-ins stored by
  earlier versions are taken over at the worker's start. If the key is gone,
  nothing is sent and the options page asks to connect again.
- WebDAV and the cloud providers are not used from a private window, which
  has no access to that key, and Browser sync runs in the normal windows' worker
  only. The normal windows go on syncing. Sync is also
  set up in normal windows only: the options page of a private window says so
  in place of the controls.
- `minimum_chrome_version` is 104, the first version with the `favicon`
  permission.
- The store zip no longer carries the e2e suite's test provider, the source
  maps, or the unminified Font Awesome sheet.
- PRIVACY.md, README.md, SECURITY.md, the store texts, the OAuth guide and the
  texts on the options and welcome pages now say what sync stores and sends,
  and what each permission is for. In particular, neither site icons nor
  redirects need `<all_urls>`; only sync does. They quote Chrome's current
  permission warnings and no longer promise a focused address bar, which the
  browser decides.
- docs: store-listing.md describes one upload. 4.1.1 is the first version to go
  to the stores.
- The welcome page's intro describes the sync picker, and its pictures are
  regenerated from the current options page.
- test: the e2e suite no longer fails for running slow. Every fixed sleep
  waits instead on the storage write, page state or event it stood in for,
  and every bound (including Playwright's 30 s default) is now a 120 s hang
  guard. A guard that trips prints `HUNG`, names what it waited on, and fails
  the run. Each scenario first arms the sync engine's 2 s debounced push and
  waits for it to run, so a push left over from the step before can't
  overwrite the next step's state, and the engine's 15-minute sync alarm is
  cleared at launch. S4a, an absence check, waits ten times the mirror latency
  S4b measures (at least 1.2 s). S7c now waits for the pull's own push to land
  first, so it passes only when a local url edit is pushed, and S8a turns
  WebDAV on with no push pending, so it passes only on the first sync's seed.
- ci: the e2e job no longer stops for taking long. Its 15-minute
  `timeout-minutes` is gone; each step that installs, downloads or tests runs
  under a watchdog that stops it only when, for 20 minutes, it has printed no
  line and the runner has received under 4 MiB, prints a hang record, and
  reports the step's duration as a notice. The watchdog script is a copy of
  `bilbospocketses/streamflex`'s.
- docs: store-listing.md and oauth-setup.md rewritten as step-by-step
  walkthroughs with clean copy/paste blocks and per-version permission
  justifications (#16)
- build(deps): actions group bumps — checkout 7.0.1, scorecard-action 2.4.4,
  codeql-action 4.37.3 (#20)

### Removed

- The optional `tabs` permission and its switches. "Open in a new window" on
  the Apps page works without it.
- `upgraded/3.1.js`, left over from the page removed in 4.0.0.

### Fixed

- An update copied `storage.sync` over this machine's settings whenever browser
  sync had ever been on, because the flag there is never cleared. That
  replaced the redirect URL with an old one and turned the background mirror
  on again. Only a fresh install restores from `storage.sync` now.
- Two machines with different URLs and the same change time, as after an update
  from 4.0, wrote over each other at every sync. Both now end up with one.
- An edit or import here was undone if the value it replaced carried a later
  time, from a machine whose clock is ahead. It now always counts as later than
  what it replaces.
- An edit made within a second after a sync had changed the same setting was not
  recognized as one, and a later sync could undo it. Edits are told from the
  extension's own writes by their value now. An import can no longer be
  overwritten by a sync that is under way.
- The background mirror ran on its old flag alone, which 4.1.0 could leave on
  with another provider, or none, in use. It runs for Browser sync only now, and
  copies only the synced settings. Before, it also copied the sync document,
  which nothing read, and whatever else a 4.0 machine keeps in `storage.sync`,
  its sync switch included.
- With a private window open, two workers served one storage: each took what the
  other had pulled for an edit made here, gave it the current time and sent it
  back, so it could win over a newer change of another machine. Only the worker
  of the normal windows stamps, pulls and pushes now. A change or an import in
  a private window is still sent, by that worker.
- The Apps page stayed blank if storage answered before the page had been read
  to its end, or failed at once. 4.1.0 has the first of the two, but only a test
  that forced the order showed it there; 400 ordinary openings did not. A read
  that failed later, or an answer that could not be used, left it blank too.
- With Browser sync on, a change from another machine was copied as it came, so
  an older URL could replace a newer one here. Its change times are compared
  now, as with every other provider. Changes from a 4.0 machine, which carry
  no times, are copied as before.
- Choosing Off or another provider ends what is still under way with the old
  one, a Connect included. Before, a slow answer could still change the
  settings, or start an upload, after sync was turned off.
- A fresh install that took over Browser sync from the browser account showed
  "Off" while the background mirror ran, so another machine's URL still arrived
  and changes made here went nowhere. It now shows Browser sync, works both
  ways, and brings the settings with their own change times, so it cannot
  replace a newer one. A machine 4.1.0 left in that state is really off now.
- A URL left empty on purpose (the Apps page) was replaced by an old synced
  one at the next new tab. Only a URL that is missing from `storage.local` is
  healed now, and saving an empty field stores the empty URL.
- A fresh install stored an empty URL with a current time stamp. Connecting it
  to a sync provider then replaced the URL there, and so on every other
  machine, with the empty one. An install stores none now, and at the first
  exchange with a provider a filled URL wins over an empty one, whichever side
  has it and whichever is newer. That covers machines installed before, too. If
  the provider has no file yet, the exchange counts as the first one only once
  its upload has worked. Afterwards, a URL cleared on purpose is synced as
  before.
- WebDAV: the browser could answer a read of the settings file from its own
  cache, for a tenth of the file's age, if the server sends `Last-Modified` and
  no caching rule. A change from another machine then arrived late, and an old
  URL could be uploaded over it. Every read asks the server now.
- An upload that failed was shown as "Last synced", because the next read that
  worked removed the error. The error stays now until an upload has worked or
  none is needed, and the open options page shows how the upload went.
- Synced folder and WebDAV: an upload that broke off before anything was written
  could leave an empty file, and sync with that provider then stopped with an
  error. An empty file counts as none now.
- Loading a settings file said "Options saved!" when the file was not one of
  TabSetGo's, and nothing at all when it was not JSON. The options page now says
  that it was not loaded.
- The Apps page kept its settings in `storage.sync` even with sync off. They
  are in `storage.local` now. The old values are taken over once; the copies
  in `storage.sync` stay for machines that have not updated.
- The welcome page preloaded six pictures that no longer exist, and its FAQ
  linked to an old address of the extensions page.
- `scripts/intro-shots.mjs` clicked the sync checkbox that 4.1.0 removed.

## [4.1.0] - 2026-07-25

### Removed

- Unused vendored libraries no longer ship: the extension pages load only
  `angular-loader.min.js` and `angular.min.js`, but the package carried the
  entire AngularJS family (scenario test harness, mocks, sanitize, route,
  touch, resource, cookies, animate, unminified builds, `errors.json`) plus
  jQuery 1.10.2. All of it is gone — smaller install, and it clears the
  code-scanning alerts those dead files generated. The repo's `example.html`
  demo (not part of the package) also no longer pulls jQuery from a
  plain-HTTP CDN; it is self-contained now.

### Added

- Universal settings sync across all Chromium browsers via pluggable
  providers: Browser sync (Chrome-only roaming, as before), a synced local
  folder (rides the OneDrive / Google Drive for Desktop / Dropbox / Syncthing
  desktop clients), WebDAV (Nextcloud, ownCloud, Synology, or any server),
  plus Dropbox, OneDrive, and Google Drive cloud providers (these activate
  once their one-time app registrations in `docs/oauth-setup.md` are
  completed). Per-key last-writer-wins merge; `storage.local` stays
  authoritative and new tabs never wait on the network.
- Settings export/import as a JSON file — imports deliberately win over
  synced values everywhere.

### Changed

- The sync checkbox became a provider picker with per-provider status,
  connect flows, and a Sync now button. The synced-folder row self-disables
  with an explanation (and citations) in browsers that remove the File
  System Access API, such as Brave.

### Fixed

- The host permissions shipped since the MV3 migration gave no access to any
  website: `*://*` and `file://` are invalid match patterns that Chrome
  silently ignores, and `file:///` covers local files only. The WebDAV and
  cloud providers need that access for their cross-origin requests. Now
  `<all_urls>`. (Corrected in 4.1.1: this entry also blamed the patterns for
  missing favicons, which need only the `favicon` permission.)

## [4.0.0] - 2026-07-25

### Added

- Theme system: follows the OS by default with a System / Light / Dark choice
  in options, applied across the new tab, options, and welcome pages via CSS
  tokens with a pre-paint stamp (no white flash on new tabs). The choice
  roams with the sync opt-in like other settings.
- `PRIVACY.md` — no collection, no transmission, no remote code.
- Store submission tooling: `scripts/package.ps1` builds the runtime-only
  submission zip, `docs/store-listing.md` carries the listing copy, privacy
  disclosures, and per-store walkthroughs, and `scripts/store-shots.mjs`
  captures the 1280×800 listing screenshots (light + dark) in
  `docs/store-assets/`.

### Changed

- Options page modernized into labeled setting cards with plain-language
  helper text under every control; quick saves became chips.
- Legacy images modernized: official Octicons GitHub mark and hand-authored
  chevrons rendered as theme-aware CSS masks, orphaned 2012-era art removed,
  welcome intro previews regenerated from the live UI
  (`scripts/intro-shots.mjs`).

- Rebranded to **TabSetGo** — a hard fork of
  [New Tab Redirect](https://github.com/jimschubert/NewTab-Redirect) by
  Jim Schubert (MIT, with attribution). New name, new icons, and rewritten
  in-app pages: the donation page and personal contact details are gone, bug
  reports go to this repository's issue tracker, and the legacy one-shot
  `upgraded/3.1.html` page (unreachable since v3.2) was removed.

### Fixed

- The background mirror copied incoming sync changes into local storage even
  with the sync option turned off (loose equality let boolean `false`
  through), so another machine could silently overwrite this machine's
  redirect URL. Sync is now strictly opt-in everywhere.
- The sync checkbox state itself never reached `storage.sync`, so the
  install-time restore on a second machine could never trigger. Toggling sync
  now persists the flag to both storage areas.
- Legacy string values of the sync flag (`"true"`/`"false"` from
  pre-storage-API versions) put the options page in the wrong mode — a
  missing or string-`"false"` flag counted as sync-*on*. Flags are normalized
  to booleans at worker start and options load, and sync only engages on an
  explicit `true`.

### Added

- Playwright E2E harness (`tests/e2e/`) covering the storage self-heal,
  same-value-save repair, and the normal local-mode redirect, plus a GitHub
  Actions workflow running it on every push and pull request.

## [3.2.0] - 2026-07-25

### Fixed

- Redirect URL ignored (the New Tab Redirect apps page shown instead) when the
  local copy of settings was lost while the synced copy survived. The new tab
  page now falls back to `storage.sync` and repairs `storage.local`, so the
  next tab takes the fast path again.
  ([upstream #235](https://github.com/jimschubert/NewTab-Redirect/issues/235))
- Clicking **Save** without changing the URL could not repair a broken state:
  options saved only to `storage.sync` and the background mirror relies on
  `storage.onChanged`, which Chrome does not fire for same-value writes.
  Options now always write `storage.local` (what the new tab page reads)
  directly, plus `storage.sync` when the sync option is enabled.
- Crash in the background service worker's initial setup (`JSON.parse` called
  on an object), which could leave a fresh install without default settings.

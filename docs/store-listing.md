# Store submission guide — Chrome Web Store & Edge Add-ons

A step-by-step walkthrough for publishing TabSetGo to both stores. Work each
store's section from top to bottom. The listing text both stores ask for is
staged once in [Shared listing content](#shared-listing-content) and
[Privacy answers](#privacy-answers) so you paste the same answers into both
consoles.

**Copy/paste convention used in this document:** every piece of text you need
to paste into a store form sits in a fenced block like this:

```text
Example — copy exactly what is inside the box, nothing else.
```

On GitHub, hover over a block and click the copy icon in its top-right corner
to grab the exact text with no markdown markers. Paragraphs inside the blocks
are intentionally single long lines: they paste into store text fields without
stray mid-paragraph line breaks.

## Step 1 — Build the zip

1. Open PowerShell in the repo root.
2. Run:

```powershell
pwsh scripts/package.ps1
```

3. The package lands at `dist/TabSetGo-v<version>.zip` (runtime files only —
   no docs, tests, or CI). Upload the **same zip to both stores**.

## Shared listing content

### Name and summary — already inside the zip

Both stores read the extension **name** and the **short summary** from the
uploaded zip's `manifest.json` (`name` and `description` fields), so there is
nothing to paste for these. For reference, the shipped values are:

- **Name:** TabSetGo
- **Summary** (≤132 chars; also paste it manually if a console shows an
  editable "short description" field):

```text
Ready, set, go: every new tab opens the URL you choose. Self-healing settings and optional cross-device sync.
```

### Category — a dropdown, not a text field

- Chrome Web Store: **Productivity → Tools**
- Edge Add-ons: **Productivity**

### Detailed description — paste into both stores

The two versions differ in what they can sync, so each has its own text. Paste
the one for the zip you are uploading.

When uploading **v4.0.0**:

```text
TabSetGo replaces your browser's new tab page with any URL you choose — a website, an internal dashboard, a chrome:// page, or even a local HTML file you built yourself. Leave the URL blank to get TabSetGo's built-in Apps page: a clean new tab with a focused address bar, optional top sites, and an optional bookmarks bar.

Settings are stored locally and are self-healing: if the browser ever loses the local copy of your URL (interrupted writes, profile hiccups), TabSetGo restores it from the copy in your browser's sync storage, if there is one. Syncing your URL through your browser account is off until you turn it on.

TabSetGo is free and open source (MIT): https://github.com/bilbospocketses/TabSetGo
It is a maintained hard fork of "New Tab Redirect" by Jim Schubert, with attribution — rebuilt to fix the long-standing "extension forgets my URL" bug (upstream issue #235) and the sync-clobber bug (#229).

No data is collected, and the extension contacts no server. Your settings live in browser storage: your URL and theme on this machine, and in your browser account's sync storage if you turn sync on; the Apps page's display settings always in that sync storage.
```

When uploading **v4.1.1**:

```text
TabSetGo replaces your browser's new tab page with any URL you choose — a website, an internal dashboard, a chrome:// page, or even a local HTML file you built yourself. Leave the URL blank to get TabSetGo's built-in Apps page: a clean new tab with a focused address bar, optional top sites, and an optional bookmarks bar.

Settings are stored locally and are self-healing: if the browser ever loses the local copy of your URL (interrupted writes, profile hiccups), TabSetGo restores it from the copy in your browser's sync storage, if there is one. Syncing your settings across devices is off until you turn it on.

And sync isn't limited to Chrome. Pick where your settings go: your browser account (roams in Chrome only), a synced folder (OneDrive, Google Drive for Desktop, Dropbox, Syncthing; not in browsers that remove folder access, such as Brave), or your own WebDAV server (Nextcloud and friends). You can also download your settings as a file and load them anywhere.

TabSetGo is free and open source (MIT): https://github.com/bilbospocketses/TabSetGo
It is a maintained hard fork of "New Tab Redirect" by Jim Schubert, with attribution — rebuilt to fix the long-standing "extension forgets my URL" bug (upstream issue #235) and the sync-clobber bug (#229).

Every permission is explained on the extension's options page. No data is collected, and we run no servers. With sync off, your settings stay in this browser and the extension contacts no one. With sync on, it sends your settings to the place you chose, and only there. Sign-ins for sync are stored in this browser until you disconnect.
```

The v4.1.1 text leaves out the direct Dropbox, OneDrive and Google Drive
providers: they stay disabled until their client IDs are in
[`js/sync/config.js`](../js/sync/config.js). Add them once a version ships with
the IDs (see [`docs/oauth-setup.md`](oauth-setup.md)).

### Screenshots — upload to both stores

All three live in `docs/store-assets/` at 1280×800:

| File | Shows |
|---|---|
| `options-light.png` | Options page, light theme |
| `options-dark.png` | Options page, dark theme |
| `welcome.png` | Welcome page |

Upload the light **and** dark options shots so both themes are represented.

### Store icon

The in-package icons ship inside the zip. If a console asks you to upload a
store-listing icon separately, use `images/icon128.png`; if it wants a larger
size, the 512 px master is `docs/store-assets/icon512.png`.

### Privacy policy URL — paste into both stores

```text
https://github.com/bilbospocketses/TabSetGo/blob/master/PRIVACY.md
```

## Privacy answers

Both stores ask some form of these questions. Chrome's are on the item's
**Privacy** tab; Edge's are spread across **Properties** and the submission
form.

### Single purpose

```text
Replaces the browser's new tab page with a user-chosen URL.
```

### Data collection

"No data is collected" and "nothing is transmitted" are two different claims.
The first always holds: no analytics, no server of ours. The second holds only
with sync off. With sync on, the extension sends the user's settings and their
change times to the provider the user chose, with the sign-in the user gave it.

Chrome's
[user data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)
asks for disclosure even of data that is only stored or processed on the user's
machine. For the "Data usage" checklist that means:

- **v4.0.0:** stores no sign-in.
- **v4.1.1:** tick **Authentication information**. The extension stores the
  WebDAV user name and app password (and cloud sign-in tokens, once those
  providers are enabled) and sends them to the provider the user chose.
- **Both:** the optional top sites and bookmarks lists are shown on the Apps
  page and are neither stored nor sent. Read the checklist's own wording and
  decide whether they count before you submit.

Then tick the three certification statements (data is not sold or transferred
to third parties, not used for purposes unrelated to the single purpose, not
used to determine creditworthiness).

### Remote code

Answer **No** — all scripts are bundled with the extension (AngularJS is
vendored). No code is loaded from the network.

### Permission justifications — check which version you are uploading

The console shows one justification box per permission **found in the uploaded
zip**, so the set differs by version:

- **v4.0.0 zip:** `storage`, `favicon`, host permissions
  (`file:///`, `file://`, `*://*`), and four optional permissions (`tabs`,
  `topSites`, `management`, `bookmarks`).
- **v4.1.1 zip:** adds `alarms` and `identity`, host permissions widen to
  `<all_urls>`, and the optional `tabs` is gone.

`storage` — when uploading **v4.0.0**:

```text
Saves the user's redirect URL and preferences.
```

`storage` — when uploading **v4.1.1**:

```text
Saves the user's redirect URL and preferences and, if the user connects a sync provider, the sign-in for it.
```

`favicon`:

```text
Renders site icons for bookmarks and top sites on the built-in Apps page and for the quick links on the options page.
```

Host permissions — when uploading **v4.0.0**:

```text
No feature of this version uses them. They are left over from the Manifest V3 migration: two of the three patterns (file:// and *://*) are invalid and ignored by the browser, and the third (file:///) covers local files, which the extension never reads. Redirecting to a local file depends on the user's "Allow access to file URLs" switch.
```

Host permissions — when uploading **v4.1.1**:

```text
Used only by sync, which is off until the user turns it on: the extension sends the user's own settings directly to the sync provider the user connected. A user's own WebDAV server can be at any address, so the hosts cannot be listed in advance. Redirecting new tabs and showing site icons do not use this access, and the extension does not read or change web pages.
```

`alarms` — **v4.1.1 only** (the box will not appear for the 4.0.0 upload):

```text
Checks the user's sync provider for newer settings every 15 minutes. The timer is set whenever the extension's service worker starts; with sync off it does nothing when it fires.
```

`identity` — **v4.1.1 only**:

```text
Opens the provider's sign-in window (chrome.identity.launchWebAuthFlow) when the user connects Dropbox, OneDrive, or Google Drive for sync. The extension does not request the user's browser account or email address.
```

Optional permission `tabs` — **v4.0.0 only**:

```text
Enables opening an app from the built-in Apps page in a new window. Requested at runtime only if the user enables the feature, and can be denied or revoked at any time from the options page.
```

Optional permissions `topSites` / `management` / `bookmarks` (one box each;
the same answer fits all three):

```text
Powers optional features of the built-in Apps page (top sites, bookmarks bar, installed-apps list). Requested at runtime only if the user enables the feature, and can be denied or revoked at any time from the options page.
```

Heads-up: broad host permissions can draw a closer review. If a reviewer asks
about v4.1.1, the WebDAV answer above is the reason: the user's own server can
be at any address.

## Chrome Web Store — walkthrough

### One-time account setup

1. Go to https://chrome.google.com/webstore/devconsole
2. Sign in with the Google account that should **own the listing**. Ownership
   is permanent-ish (transfers are painful) — choose deliberately.
3. Pay the one-time $5 developer registration fee when prompted.
4. In the console's **Account** tab, complete the trader declaration. For a
   free, open-source, personal extension declare **non-trader** (flip to
   trader only if it ever monetizes).

### Create and submit the item

1. On the Developer Dashboard, click **+ New item** (top right).
2. Upload `dist/TabSetGo-v4.0.0.zip` (drag it in or browse to it).
3. Open the **Store listing** tab:
   - Paste the [detailed description](#detailed-description--paste-into-both-stores)
     (the **v4.0.0** text).
   - Category: **Productivity → Tools**.
   - Language: English.
   - Upload the three [screenshots](#screenshots--upload-to-both-stores).
   - Title and summary are already filled from the zip's manifest.
4. Open the **Privacy** tab and work top to bottom with the
   [privacy answers](#privacy-answers): single purpose, one justification per
   permission (use the **v4.0.0** variants), data-usage checkboxes,
   remote-code answer, and the privacy policy URL.
5. Open the **Distribution** tab: visibility **Public**, all regions, free
   (no in-app purchases).
6. Click **Submit for review** (top right). Leaving "publish automatically
   after review" enabled is the usual choice.
7. Review typically clears in **1–3 days** for simple extensions; the broad
   host permissions may add scrutiny (see the heads-up above).
8. Once live, note the listing URL — the 32-character tail is the extension's
   **store ID**, needed for the OAuth redirect URIs in
   [`docs/oauth-setup.md`](oauth-setup.md).

## Edge Add-ons — walkthrough

### One-time account setup — personal Microsoft account, NOT a work/AAD account

Microsoft requires the Partner Center **developer** account for Edge
extensions to be owned by a **personal Microsoft account (MSA)** — a
commercial AAD/Entra work account cannot enroll (Microsoft's own guidance on
MicrosoftEdge-Extensions issue #566 and the docs at
https://learn.microsoft.com/microsoft-edge/extensions/publish/aad-account).
If you ever land on a page telling you to "use a business account", you have
wandered into the *AI Cloud Partner Program* flow — wrong front door; use the
direct URL below.

1. Open a **fresh InPrivate window** (avoids sticky sign-in state from other
   Microsoft accounts).
2. Go directly to:

```text
https://partner.microsoft.com/en-us/dashboard/account/exp/enrollnow/msedgeaddons
```

3. Sign in with a **personal MSA** — a fresh, dedicated `@outlook.com`
   account is the recommended clean slate.
4. Register as **Individual** (the Company path requires a D-U-N-S number and
   has been extra fragile).
5. The **publisher display name** is free text — it can read `BoxTechs` even
   on an Individual registration.
6. Form gotchas: every field is manual entry (no autofill); the phone number
   wants its area code entered explicitly; and when the address-verification
   (AVS) dialog suggests a corrected address, explicitly accept or fix it —
   don't dismiss it.
7. If the **Accept and continue** button does nothing and the browser console
   shows a `ViewBage` error, the known Partner Center platform regression is
   back: reply on MicrosoftEdge-Extensions issue #566 and open a Partner
   Center support ticket.
8. Optional, afterward: link the BoxTechs Entra tenant to the account so
   work-account users can sign in too.

Registration is free — no fee.

### Create and submit the extension

1. In Partner Center, open the **Microsoft Edge** program → **Create new
   extension**.
2. Upload the **same zip** you sent to Chrome.
3. **Availability**: visibility **Public**.
4. **Properties**: category **Productivity**; paste the
   [privacy policy URL](#privacy-policy-url--paste-into-both-stores); point
   support/homepage links at the GitHub repo.
5. **Store listings**: paste the same
   [detailed description](#detailed-description--paste-into-both-stores) as
   for Chrome and upload the same
   [screenshots](#screenshots--upload-to-both-stores).
6. Optional but useful — in **Notes for certification**, paste the
   host-permission justification so the reviewer has the explanation up
   front.
7. Submit. Edge review typically takes **up to ~7 days**.
8. Once live, the listing URL's trailing segment is the **Edge store ID**,
   needed for [`docs/oauth-setup.md`](oauth-setup.md).

Note: Edge syncs the *list* of installed extensions across devices, but
extension storage does not roam, so Browser sync does nothing across machines
there. v4.0.0 has no other sync; v4.1.1 also offers a synced folder and WebDAV.

## After both listings are live

1. Update the README.md "Install" section with the two store links.
2. Tag `v4.0.0` and create a GitHub release with the shipped zip attached.
3. Register the two store extension IDs in the OAuth consoles — see
   [`docs/oauth-setup.md`](oauth-setup.md).
4. After the 4.0.0 listing is approved, upload `dist/TabSetGo-v4.1.1.zip` the
   same way, with the **v4.1.1** description, data-usage answers, and
   permission justifications (new `alarms` and `identity` boxes, the widened
   host permissions, and no `tabs`).

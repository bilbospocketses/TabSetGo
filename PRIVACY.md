# TabSetGo Privacy Policy

TabSetGo does not collect, sell, or share your data. We run no servers, and
nothing is ever sent to us.

With sync off, which is the default, the extension sends nothing to anyone
else either. If you turn sync on, it sends your settings to the place you
chose, and only there.

## What is stored on your machine

In your browser's extension storage (`chrome.storage.local`). The app password
and the sign-in tokens are encrypted; everything else is not:

- **Your settings:** your new tab address, the address bar setting, the theme,
  and the built-in Apps page's display settings.
- **Sync bookkeeping:** which provider you picked, when each synced setting
  last changed, the time and any error of the last sync, and two marks: whether
  the first sync with that provider is still to come, and whether the Apps
  page's settings from an earlier version were looked for. If you load a
  settings file in a private window, also when that was and which settings it
  held, until the normal windows have recorded it.
- **Install details:** when the extension was last installed or updated, and
  whether to show the welcome page.
- **WebDAV, if you connect it:** the server address, your user name, and your
  app password (encrypted), until you disconnect.
- **Dropbox, OneDrive, or Google Drive, if you connect one:** its sign-in
  tokens (encrypted), until you disconnect.

In your browser's other storage for the extension:

- **Synced folder, if you connect one:** a reference to the folder you picked
  (IndexedDB), until you disconnect.
- **The key for the encrypted sign-ins,** if you connect WebDAV or a cloud
  provider (IndexedDB). It is made in your browser, scripts can't export it,
  and it stays when you disconnect.
- **The theme:** a second copy (`localStorage`), so that pages open in the
  right colors.

**What the encryption does and doesn't do:** a sign-in can't simply be read in
the extension's storage. But the key lies in the same browser profile as the
encrypted sign-ins. Someone who copies the whole profile may get both. If the
key is lost, the options page asks you to connect again.

Versions up to 4.1.0 stored these sign-ins unencrypted. Version 4.1.1 encrypts
them when it starts. Your browser's own files may keep the old copy for some
time after that. If that worries you, replace the app password at your server.

**Disconnect** on the options page removes a provider's sign-in, server
details, or folder reference from this browser. Switching to another provider
or turning sync off does not remove them. Sync is set up, disconnected, and run
in normal windows only, not in a private one. A setting you change in a private
window is still sent, by the part that serves the normal windows.

## What sync sends, to whom, and when

**What:** your new tab address, the address bar setting, the theme, and the
time each of them last changed. The Apps page's settings are not synced.

**To whom:** only the provider you picked.

- **Browser sync:** the extension storage that your browser syncs with your
  browser account (`chrome.storage.sync`). It also holds a note that sync is
  on and when the extension was last installed or updated.
- **Synced folder:** a file, `tabsetgo-settings.json`, in the folder you
  picked. Whatever app syncs that folder sends the file on.
- **WebDAV:** the same file on your own server. Every request carries your user
  name and app password. Use an `https://` address: with `http://` they and
  your settings are sent unprotected, and others on the way can read them.
- **Dropbox, OneDrive, Google Drive:** a file in the app's own storage in your
  account, sent with your sign-in token. Version 4.1.1 ships with these three
  turned off.

**When:** about two seconds after you change one of these settings. The
extension also checks the provider for newer settings when its background part
starts, every 15 minutes, when you open the options page, when you connect or
click **Sync now**, and, with Browser sync, when a change from another machine
arrives. If the provider's copy is missing or older, it sends yours.

After you disconnect a provider, nothing more is sent to it. What is already
there stays there; delete it at the provider if you want it gone. Turning
Browser sync off also leaves its copy in your browser account's storage.

If Browser sync was ever on in your browser account, its copy may already be in
this browser when you install TabSetGo. Then the install takes those settings
over and turns Browser sync on here too. The options page shows it, and you can
turn it off there. While sync is off, TabSetGo uses the Browser sync copy only
when this machine has no new tab address stored.

Up to version 4.1.0, the Apps page's display settings were kept in
`chrome.storage.sync`, also with sync off. Version 4.1.1 copies them to this
machine once and no longer writes them there. The old copies stay.

## What TabSetGo never does

No analytics, telemetry, ads, or remote code. It does not read or change the
pages you visit.

## Permissions

- **Access to all websites** is used only by sync, to reach the provider you
  connect. Your own WebDAV server can be at any address.
- **Top sites, bookmarks, and management** (your installed apps) are optional
  and off until you allow them. They fill the built-in Apps page. TabSetGo
  neither stores these lists nor sends them anywhere.

The options page explains every permission.

## Settings files

**Download settings** saves a file with the same settings and change times that
sync sends. It contains no sign-in, server details, or password.

Questions or concerns: open an issue at
https://github.com/bilbospocketses/TabSetGo/issues

_Last updated: 2026-12-27 (v4.1.1: what sync stores and sends, encrypted sign-ins, Disconnect)_

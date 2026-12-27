// E2E coverage for the storage split-brain fix (upstream #235):
// the new tab page reads storage.local; options can save in sync mode; the
// background mirror never fires on same-value writes. These scenarios pin the
// self-heal + dual-write behavior so it can't regress.
// Scenario 1: broken state (sync.url present, local.url lost) must still redirect
// Scenario 2: a same-value Save in options must repair storage.local
// Scenario 3: regression — normal local-mode redirect still works
//
// No step fails for being slow. Each wait ends on the storage write, page
// state or event it is waiting for; its only bound is a hang guard far above
// any healthy time, and a guard that trips prints HUNG and names what it
// waited on. The one fixed window left is S4a's, an absence check (see there).
import { chromium } from 'playwright';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT_PATH = fileURLToPath(new URL('../..', import.meta.url));
const TARGET = 'https://example.com/';
const HANG_MS = 120_000;
const results = [];

// A Playwright call that runs into HANG_MS throws a TimeoutError naming the
// call and what it was waiting for.
process.on('uncaughtException', (e) => {
  if (e && e.name === 'TimeoutError') console.log(`HUNG ${e.message}`);
  else console.error(e);
  process.exit(1);
});

function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`);
}

// A tripped hang guard is a failure of its own: it is recorded like a failed
// assertion, so the run exits non-zero even where no assertion follows it.
function hung(what) {
  const name = `HUNG ${HANG_MS / 1000} s waiting for ${what}`;
  results.push({ name, pass: false });
  console.log(name);
}

// A navigation cut short is fine to ignore; a timeout never is.
function unlessTimeout(e) {
  if (e && e.name === 'TimeoutError') throw e;
}

const EXPIRED = Symbol('expired');

// Poll `probe` until it returns something truthy, and return that. A probe
// that throws (a page mid-reload) counts as not yet; one that never settles is
// cut off at the deadline. After HANG_MS it records HUNG (a FAIL, named after
// what it waited on) and returns undefined.
async function waitFor(what, probe) {
  const deadline = Date.now() + HANG_MS;
  for (;;) {
    let value;
    let guard;
    const expired = new Promise((r) => { guard = setTimeout(() => r(EXPIRED), Math.max(0, deadline - Date.now())); });
    try { value = await Promise.race([probe(), expired]); } catch { value = undefined; } finally { clearTimeout(guard); }
    if (value && value !== EXPIRED) return value;
    if (value === EXPIRED || Date.now() >= deadline) {
      hung(what);
      return undefined;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function launch() {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
    ],
  });
  context.setDefaultTimeout(HANG_MS);
  context.setDefaultNavigationTimeout(HANG_MS);
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: HANG_MS });
  const extId = new URL(sw.url()).host;
  // The install handler's initial setup writes storage.local (url '' among
  // it) whenever it gets there, which could land inside a later scenario's
  // state. usingStorageApi is written by that setup and by nothing else.
  await waitFor('the install-time initial settings (local.usingStorageApi)', () =>
    sw.evaluate(() => chrome.storage.local.get('usingStorageApi').then((i) => i.usingStorageApi === true)));
  // The engine's periodic pull (an alarm it creates at worker start, first
  // firing 15 min later) would sync at a moment of its own choosing in a slow
  // run. No scenario tests it, so take it out of the run. clear() answers true
  // only if the alarm existed, so a renamed alarm fails here, loudly.
  if (!(await sw.evaluate(() => chrome.alarms.clear('tabsetgo-sync')))) {
    throw new Error("the engine's 'tabsetgo-sync' alarm was not found to clear");
  }
  // What the install itself stored, before any scenario writes.
  const installed = await sw.evaluate(() => chrome.storage.local.get(null));
  return { context, extId, installed };
}

// Run storage ops from an extension page (has chrome.storage access).
async function storagePage(context, extId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/options.html`);
  await optionsReady(page);
  return page;
}

// The options page's load chain is: ask the engine to sync, then read storage
// into the form (url field, provider radio), then the sync status, then the
// providers' availability. The OAuth rows' "Coming soon." note is replaced only
// by that last answer, so once it has gone the whole chain is done. (A checked
// provider radio is no marker: the test-only 'fake' provider has no radio.)
// With `url`, also wait until the form shows that stored url.
async function optionsReady(page, url) {
  return waitFor(`the options page to finish loading${url === undefined ? '' : ` with url ${url}`}`, () =>
    page.evaluate((url) => {
      const field = document.querySelector('input[name="url"]');
      if (!field || (url !== undefined && field.value !== url)) return false;
      return ['dropbox', 'onedrive', 'gdrive'].every((id) => {
        const radio = document.querySelector(`.provider-list input[type="radio"][value="${id}"]`);
        const note = radio && radio.closest('.provider-row').querySelector('.provider-note');
        return note && note.textContent !== 'Coming soon.';
      });
    }, url));
}

async function readStorage(page) {
  return page.evaluate(async () => ({
    local: await chrome.storage.local.get(null),
    sync: await chrome.storage.sync.get(null),
  }));
}

function worker() {
  const [sw] = context.serviceWorkers();
  return sw;
}

// Why it exists: a debounce timer left over from the previous step can straddle
// setState's clear/set and stamp syncProvider 'off' over the new state.
//
// Empties both storage areas and leaves the sync engine idle, writing `sync`
// (if given) along the way.
//
// The engine debounces a push 2 s after any change to a synced key, and that
// push first migrates storage.local, writing syncProvider when it is unset. A
// push left over from an earlier step can fire in the middle of the next
// step's writes and stamp 'off' over the state it sets. So rather than sleep
// past it, this arms the debounce itself and waits for that push to run:
//  1. clear both areas, then write `sync`;
//  2. set a placeholder always-tab-update with syncProvider 'off', then remove
//     the placeholder: a synced-key change, so the engine stamps it and
//     re-arms its single push timer;
//  3. once that is armed, remove syncProvider and wait for the push's
//     migration to write it back ('off', since syncOptions is unset), and for
//     the push's own provider lookup to be answered;
//  4. clear storage.local (it holds no synced key, so nothing re-arms).
// syncProvider stays defined until step 3, so no earlier push can write the
// value step 3 waits for. It runs in the service worker, so it can wait on the
// engine's own listener (registered first, so it runs first) and on the
// worker's storage calls, which are answered in the order they are made.
//
// Before step 1, syncOptions is set false and settled: a background mirror
// chain already in flight (get the flag, get it again, set) finishes inside
// that settle, and any mirror chain that starts after it reads the flag off.
// Otherwise a late chain could copy syncOptions true into the emptied local,
// and the migration in step 3 would then write 'browser', not 'off'. The flag
// is not a synced key and the mirror ignores local changes, so writing it arms
// nothing.
async function quiesce(sync) {
  await drainEngine({ sync, empty: true });
}

// drainEngine({ empty: false }) runs only steps 2 and 3, on the state as it
// is: for a state with syncProvider 'off' and no always-tab-update, which it
// leaves as it found them (plus the engine's syncStamps).
async function drainEngine({ sync = null, empty }) {
  const stuck = await worker().evaluate(async ({ sync, empty, hangMs }) => {
    const local = chrome.storage.local;
    // Two chained round trips: the first is answered after every storage call
    // this worker made before it; the second, after the calls those answers
    // set off (the engine's get-then-set chains are two calls deep).
    const settle = async () => { await local.get(null); await local.get(null); };
    const nextLocalChange = (what, matches) => new Promise((resolve) => {
      const guard = setTimeout(() => {
        chrome.storage.onChanged.removeListener(listener);
        resolve(what);
      }, hangMs);
      function listener(changes, ns) {
        if (ns !== 'local' || !matches(changes)) return;
        clearTimeout(guard);
        chrome.storage.onChanged.removeListener(listener);
        settle().then(() => resolve(null));
      }
      chrome.storage.onChanged.addListener(listener);
    });

    // A worker that restarted re-created the engine's periodic-sync alarm;
    // its pull could write the 'off' that step 3 waits for. (Usually gone.)
    await chrome.alarms.clear('tabsetgo-sync');
    if (empty) {
      await local.set({ syncOptions: false });
      await settle();
      await local.clear();
      await chrome.storage.sync.clear();
      // syncOptions is unset, so the background mirror leaves local alone.
      if (sync) await chrome.storage.sync.set(sync);
    }
    await local.set({ 'always-tab-update': 'quiesce', syncProvider: 'off' });
    const armed = nextLocalChange('the sync engine to stamp a synced-key change',
      (c) => c['always-tab-update'] && c['always-tab-update'].oldValue === 'quiesce');
    await local.remove('always-tab-update');
    let stuck = await armed;
    if (!stuck) {
      const pushed = nextLocalChange('the debounced push to run (its migration re-writes syncProvider)',
        (c) => c.syncProvider && c.syncProvider.newValue === 'off');
      await local.remove('syncProvider');
      stuck = await pushed;
    }
    if (empty) await local.clear();
    return stuck;
  }, { sync: sync || null, empty, hangMs: HANG_MS });
  if (stuck) hung(stuck);
}

async function setState(page, { local, sync }) {
  await quiesce(sync);
  if (local) await page.evaluate(async (local) => { await chrome.storage.local.set(local); }, local);
}

// The real #235 state: sync.url present, local.url gone, and NO pending sync
// change event (writing sync fires onChanged -> the background mirror repairs
// local, which is the healthy path, not the bug). quiesce() seeds sync with the
// mirror off and waits for the engine to go idle, which also proves the
// background has handled that sync write; local.url is never written. Assert
// the precondition so the repro can't silently degrade.
async function breakState(page, extraLocal) {
  await quiesce({ url: TARGET });
  if (extraLocal) await page.evaluate(async (extraLocal) => { await chrome.storage.local.set(extraLocal); }, extraLocal);
  const pre = await readStorage(page);
  if (pre.local.url !== undefined) throw new Error('precondition failed: local.url still present');
  if (pre.sync.url !== TARGET) throw new Error('precondition failed: sync.url missing');
}

// main.html either redirects to the stored url or, when there is none,
// bootstraps Angular to render the apps page (redirect.js resumes the
// bootstrap only on that path). Wait for whichever happens; a redirect that
// never comes is caught by the apps page rendering, not by a timeout.
async function openNewTab(context, extId) {
  const page = await context.newPage();
  const outcome = new Promise((resolve) => {
    let failures = 0;
    const failed = () => { if (++failures === 2) resolve(null); };
    page.waitForURL(TARGET, { waitUntil: 'commit', timeout: HANG_MS }).then(() => resolve('redirected'), failed);
    page.waitForFunction(() => location.protocol === 'chrome-extension:' &&
      document.readyState !== 'loading' && !document.querySelector('[ng-cloak]'),
    null, { polling: 100, timeout: HANG_MS }).then(() => resolve('apps page'), failed);
  });
  // The redirect cuts this navigation short, which goto reports as an error.
  await page.goto(`chrome-extension://${extId}/main.html`).catch(unlessTimeout);
  if (!(await outcome)) hung(`main.html to redirect to ${TARGET} or render the apps page`);
  const finalUrl = page.url();
  await page.close();
  return finalUrl;
}

async function localState(page) {
  return page.evaluate(() => chrome.storage.local.get(null));
}

const { context, extId, installed } = await launch();
console.log(`Extension loaded: ${extId}`);
const consoleLines = [];
const keepLine = (m) => consoleLines.push(m.text());
context.on('console', keepLine);
context.serviceWorkers().forEach((w) => w.on('console', keepLine));
context.on('serviceworker', (w) => w.on('console', keepLine));
const ops = await storagePage(context, extId);

// --- Scenario 1: #235 broken state -> new tab should still redirect
await breakState(ops); // local.url absent, sync.url present, no pending event
let url = await openNewTab(context, extId);
record('S1 redirect falls back to sync.url', url === TARGET, `landed on ${url}`);
await waitFor('the redirect to heal local.url', async () => (await localState(ops)).url === TARGET);
let store = await readStorage(ops);
record('S1 self-heals storage.local.url', store.local.url === TARGET,
  `local.url=${JSON.stringify(store.local.url)}`);

// --- Scenario 2: same-value Save repairs storage.local
await breakState(ops, { syncOptions: true, syncProvider: 'browser' });
await ops.reload();
await optionsReady(ops, TARGET);
const fieldVal = await ops.inputValue('input[name="url"]');
record('S2 options shows synced URL', fieldVal === TARGET, `field=${fieldVal}`);
await ops.click('button[title="Save"]'); // no edit: same-value save
await waitFor('the Save to write local.url', async () => (await localState(ops)).url === TARGET);
store = await readStorage(ops);
record('S2 same-value Save writes storage.local.url', store.local.url === TARGET,
  `local.url=${JSON.stringify(store.local.url)}`);

// --- Scenario 3: regression — plain local-mode redirect
await setState(ops, { local: { url: TARGET, syncOptions: false } });
url = await openNewTab(context, extId);
record('S3 normal local-mode redirect works', url === TARGET, `landed on ${url}`);

// --- Scenario 4: the background mirror respects the sync opt-in
// S4b runs first: it measures how long the mirror takes to copy a sync change
// into local, and S4a's absence window is sized from it.
await setState(ops, { local: { url: 'https://a.example/', syncOptions: true } });
// Writing local.url arms the engine's debounced push, which writes 'a' to
// sync. Let it land first, or it could arrive after 'b' and win.
await waitFor('the debounced browser push of url a',
  async () => (await readStorage(ops)).sync.syncDoc?.settings?.url === 'https://a.example/');
const mirrorMs = await ops.evaluate(async (hangMs) => {
  const t0 = performance.now();
  const mirrored = new Promise((resolve) => {
    const guard = setTimeout(() => {
      chrome.storage.onChanged.removeListener(listener);
      resolve(null);
    }, hangMs);
    function listener(changes, ns) {
      if (ns === 'local' && changes.url && changes.url.newValue === 'https://b.example/') {
        clearTimeout(guard);
        chrome.storage.onChanged.removeListener(listener);
        resolve(performance.now() - t0);
      }
    }
    chrome.storage.onChanged.addListener(listener);
  });
  await chrome.storage.sync.set({ url: 'https://b.example/' });
  return mirrored;
}, HANG_MS);
if (mirrorMs === null) hung('the background mirror to copy sync.url b into local');
store = await readStorage(ops);
record('S4b sync ON: incoming sync change mirrors to local',
  store.local.url === 'https://b.example/',
  `local.url=${JSON.stringify(store.local.url)} mirror=${mirrorMs === null ? 'none' : mirrorMs.toFixed(0) + ' ms'}`);
// Mirroring 'b' into local.url armed another debounced browser push. Let it
// land too, so no push is left in flight when the next quiesce starts.
await waitFor('the debounced browser push of url b',
  async () => (await readStorage(ops)).sync.syncDoc?.settings?.url === 'https://b.example/');

// S4a is an absence check: with sync off the mirror must do nothing, and doing
// nothing writes nothing, so no event or storage value marks "the mirror has
// decided". Wait a window instead, ten times what the mirror took to act in
// S4b and at least 1.2 s. A slower box widens the window with it; a slow
// mirror can only make this pass when it should fail, never fail correct code.
const s4aWindowMs = Math.round(Math.max(1200, 10 * (mirrorMs ?? 0)));
await setState(ops, { local: { url: 'https://a.example/', syncOptions: false } });
await ops.evaluate(async () => { await chrome.storage.sync.set({ url: 'https://b.example/' }); });
// timing: allow -- absence window, calibrated to 10x the measured S4b mirror latency (1.2 s floor); a slow box can only false-pass it, never fail correct code
await new Promise((r) => setTimeout(r, s4aWindowMs));
store = await readStorage(ops);
record('S4a sync OFF: incoming sync change does not clobber local',
  store.local.url === 'https://a.example/',
  `local.url=${JSON.stringify(store.local.url)} window=${s4aWindowMs} ms`);

// --- Scenario 5: legacy string flags normalize; sync is strictly opt-in
// (4.1: the checkbox became a provider picker; assertions target the radios)
async function selectedProvider() {
  return ops.evaluate(() => {
    const el = document.querySelector('.provider-list input[type="radio"]:checked');
    return el ? el.value : null;
  });
}
await setState(ops, { local: { url: TARGET, syncOptions: 'true' } });
await ops.reload();
await optionsReady(ops, TARGET);
store = await readStorage(ops);
record('S5a legacy "true" flag normalizes and maps to browser provider',
  store.local.syncOptions === true && (await selectedProvider()) === 'browser',
  `syncOptions=${JSON.stringify(store.local.syncOptions)} picker=${await selectedProvider()}`);

await setState(ops, { local: { url: TARGET, syncOptions: 'false' } });
await ops.reload();
await optionsReady(ops, TARGET);
store = await readStorage(ops);
record('S5b legacy "false" flag normalizes and reads as sync off',
  store.local.syncOptions === false && (await selectedProvider()) === 'off',
  `syncOptions=${JSON.stringify(store.local.syncOptions)} picker=${await selectedProvider()}`);

await setState(ops, { local: { url: TARGET } });
await ops.reload();
await optionsReady(ops, TARGET);
record('S5c missing flag defaults to sync off',
  (await selectedProvider()) === 'off', `picker=${await selectedProvider()}`);

// --- Scenario 6: theme system (system-follow, explicit override, all pages)
async function bgLuminance(page) {
  return page.evaluate(() => {
    const c = getComputedStyle(document.body).backgroundColor.match(/\d+/g).map(Number);
    return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  });
}

// theme.js paints from its localStorage copy first, then applies the value
// from chrome.storage.local when its read returns. A read made by the test
// from the same page is answered after that one, and its callback runs after
// theme.js's, so once it returns the page shows the stored theme.
async function themeSettled(page) {
  await page.evaluate(() => chrome.storage.local.get(null));
}

await setState(ops, { local: { url: TARGET, syncOptions: false } });
let themePage = await context.newPage();
await themePage.emulateMedia({ colorScheme: 'dark' });
await themePage.goto(`chrome-extension://${extId}/options.html`);
await themeSettled(themePage);
record('S6a system mode follows OS dark', (await bgLuminance(themePage)) < 0.3,
  `lum=${(await bgLuminance(themePage)).toFixed(2)}`);
await themePage.emulateMedia({ colorScheme: 'light' });
await waitFor('the page to turn light after the OS switch', async () => (await bgLuminance(themePage)) > 0.7);
record('S6a system mode follows OS light', (await bgLuminance(themePage)) > 0.7,
  `lum=${(await bgLuminance(themePage)).toFixed(2)}`);
await themePage.close();

// S6b: explicit choice beats the OS and persists across reload
await setState(ops, { local: { url: TARGET, syncOptions: false } });
themePage = await context.newPage();
await themePage.emulateMedia({ colorScheme: 'light' });
await themePage.goto(`chrome-extension://${extId}/options.html`);
await themePage.click('input[ng-model="theme"][value="dark"]');
await waitFor('the page to turn dark after choosing Dark', async () => (await bgLuminance(themePage)) < 0.3);
record('S6b explicit dark beats OS light', (await bgLuminance(themePage)) < 0.3,
  `lum=${(await bgLuminance(themePage)).toFixed(2)}`);
await themePage.reload();
await themeSettled(themePage);
record('S6b explicit dark persists across reload', (await bgLuminance(themePage)) < 0.3,
  `lum=${(await bgLuminance(themePage)).toFixed(2)}`);
await themePage.close();
await ops.evaluate(async () => { await chrome.storage.local.remove('theme'); });

// S6c: dark tokens apply on the new tab (apps) page and welcome page
await setState(ops, { local: { url: '', syncOptions: false } }); // empty url -> apps page renders
for (const path of ['main.html', 'welcome.html']) {
  themePage = await context.newPage();
  await themePage.emulateMedia({ colorScheme: 'dark' });
  await themePage.goto(`chrome-extension://${extId}/${path}`).catch(unlessTimeout);
  await themeSettled(themePage);
  record(`S6c dark tokens on ${path}`, (await bgLuminance(themePage)) < 0.3,
    `lum=${(await bgLuminance(themePage)).toFixed(2)}`);
  await themePage.close();
}

// --- Scenario 7: sync engine (migration, LWW merge, debounced push)
await setState(ops, { local: { url: TARGET, syncOptions: true } });
await ops.evaluate(async () => {
  await chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }).catch(() => {});
});
await waitFor('the engine to migrate syncOptions to a provider',
  async () => (await localState(ops)).syncProvider === 'browser');
store = await readStorage(ops);
record('S7a legacy syncOptions migrates to browser provider',
  store.local.syncProvider === 'browser',
  `syncProvider=${JSON.stringify(store.local.syncProvider)}`);

await setState(ops, {
  local: {
    url: 'https://a.example/', theme: 'dark',
    __testFakeProvider: true, syncProvider: 'fake', syncOptions: false,
  },
});
// The seed write stamps url and theme and arms the debounced push; wait until
// that push has sent the stamped doc, so it cannot land on the remote below.
await waitFor('the debounced push of the seeded settings to the fake provider', async () => {
  const local = await localState(ops);
  const remote = local.__fakeRemote;
  const stamps = local.syncStamps || {};
  return !!local.syncLastPush && !!remote &&
    remote.stamps.url === (stamps.url || 0) && remote.stamps.theme === (stamps.theme || 0);
});
await ops.evaluate(async () => {
  await chrome.storage.local.set({
    syncStamps: { url: 1000, theme: 5000 },
    __fakeRemote: {
      version: 1, updatedAt: 2000,
      settings: { url: 'https://b.example/', theme: 'light' },
      stamps: { url: 2000, theme: 400 },
    },
  });
  await chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }).catch(() => {});
});
// The merge writes both keys in one set, so once url shows b the theme
// decision has been made too.
await waitFor('the pull to apply the newer remote url', async () => (await localState(ops)).url === 'https://b.example/');
store = await readStorage(ops);
record('S7b LWW: newer remote key applies locally',
  store.local.url === 'https://b.example/', `url=${JSON.stringify(store.local.url)}`);
record('S7b LWW: newer local key survives remote',
  store.local.theme === 'dark', `theme=${JSON.stringify(store.local.theme)}`);
// The pull found the local theme newer and armed a push of its own, which
// would carry the url S7c writes next. Let it land first (the remote's theme
// turns dark), so S7c passes only on its own edit's push. Landing also puts
// that edit past the engine's 1 s window for ignoring its own writes, inside
// which the edit would not be stamped at all.
await waitFor("the pull's debounced push of the newer local theme",
  async () => (await localState(ops)).__fakeRemote?.settings?.theme === 'dark');

await ops.evaluate(async () => {
  await chrome.storage.local.set({ url: 'https://c.example/' });
});
await waitFor('the debounced push of url c',
  async () => (await localState(ops)).__fakeRemote?.settings?.url === 'https://c.example/');
store = await readStorage(ops);
record('S7c local change pushes to provider (debounced)',
  !!store.local.__fakeRemote && store.local.__fakeRemote.settings.url === 'https://c.example/',
  `remote.url=${JSON.stringify(store.local.__fakeRemote && store.local.__fakeRemote.settings.url)}`);

// --- Scenario 7d/7e: import wins everywhere; export produces the doc
await ops.reload();
await optionsReady(ops, 'https://c.example/');
await ops.setInputFiles('#import-file', {
  name: 'tabsetgo-settings.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({
    version: 1, updatedAt: 1,
    settings: { url: 'https://d.example/', theme: 'light' },
    stamps: { url: 1, theme: 1 },
  })),
});
await waitFor('the import to write url d and theme light', async () => {
  const local = await localState(ops);
  return local.url === 'https://d.example/' && local.theme === 'light';
});
store = await readStorage(ops);
record('S7d import wins despite older stamps in the file',
  store.local.url === 'https://d.example/' && store.local.theme === 'light',
  `url=${JSON.stringify(store.local.url)} theme=${JSON.stringify(store.local.theme)}`);
// The import arms the debounced push; let it land before Scenario 8.
await waitFor('the debounced push of the imported settings',
  async () => (await localState(ops)).__fakeRemote?.settings?.url === 'https://d.example/');

const downloadPromise = ops.waitForEvent('download', { timeout: HANG_MS })
  .catch(() => { hung('the settings download'); return null; });
await ops.click('button[title="Download settings"]').catch(() => {});
const download = await downloadPromise;
let exported = null;
if (download) {
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  try { exported = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* bad json */ }
}
record('S7e export downloads the sync document',
  !!exported && exported.version === 1 && exported.settings.url === 'https://d.example/',
  `exported=${exported ? 'doc v' + exported.version : 'none'}`);

// --- Scenario 8: WebDAV provider, real roundtrip against a local server
const { createServer } = await import('node:http');
const davStore = new Map();
const davRequests = []; // methods, in the order the server handled them
const dav = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method === 'PUT') {
      davStore.set(req.url, Buffer.concat(chunks));
      res.statusCode = 201;
      res.end();
    } else if (req.method === 'GET') {
      const body = davStore.get(req.url);
      if (!body) { res.statusCode = 404; res.end(); }
      else { res.statusCode = 200; res.end(body); }
    } else { res.statusCode = 405; res.end(); }
    davRequests.push(req.method);
  });
});
await new Promise((r) => dav.listen(0, '127.0.0.1', r));
const davBase = `http://127.0.0.1:${dav.address().port}/sync`;

function davUrl() {
  try { return JSON.parse(davStore.get('/sync/tabsetgo-settings.json').toString('utf8')).settings.url; }
  catch { return null; }
}

// Write the settings with the provider off, and drain the debounced push that
// the url write arms (with no provider it sends nothing). Turning WebDAV on
// writes no synced key, so the only request that can then PUT the file is the
// first sync's seed: its pull finds no file (404) and pushes local in its
// place, and the message is answered after that PUT.
await setState(ops, {
  local: {
    url: 'https://e.example/',
    syncProvider: 'off',
    webdavConfig: { baseUrl: davBase, username: 'u', appPassword: 'p' },
  },
});
await drainEngine({ empty: false });
await ops.evaluate(async () => {
  await chrome.runtime.sendMessage({ type: 'tabsetgo-sync-set-provider', id: 'webdav' }).catch(() => {});
});
const seededUrl = davUrl();
record('S8a WebDAV seeds the remote file on first sync',
  seededUrl === 'https://e.example/' && davRequests.join() === 'GET,PUT',
  `remote.url=${JSON.stringify(seededUrl)} requests=${davRequests.join() || 'none'}`);

// No push is armed now (the url write's push was drained above, and the seed
// is pushed directly), so nothing can overwrite the newer file below.
davStore.set('/sync/tabsetgo-settings.json', Buffer.from(JSON.stringify({
  version: 1, updatedAt: 9999999999999,
  settings: { url: 'https://f.example/' },
  stamps: { url: 9999999999999 },
})));
await ops.evaluate(async () => {
  await chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }).catch(() => {});
});
await waitFor('the WebDAV pull to apply url f', async () => (await localState(ops)).url === 'https://f.example/');
store = await readStorage(ops);
record('S8b WebDAV pull applies newer remote settings',
  store.local.url === 'https://f.example/', `url=${JSON.stringify(store.local.url)}`);
dav.close();

// --- Scenario 9: OAuth providers gate cleanly + PKCE vector
await setState(ops, { local: { url: TARGET } });
await ops.reload();
// optionsReady also waits for the providers' availability answer, so the
// disabled state below is the engine's verdict, not the page's initial one.
await optionsReady(ops, TARGET);
const pickerDisabled = await ops.evaluate(() => {
  const out = {};
  for (const id of ['dropbox', 'onedrive', 'gdrive']) {
    const el = document.querySelector(`.provider-list input[type="radio"][value="${id}"]`);
    out[id] = el ? el.disabled : null;
  }
  return out;
});
record('S9a unconfigured OAuth providers are disabled in the picker',
  pickerDisabled.dropbox === true && pickerDisabled.onedrive === true && pickerDisabled.gdrive === true,
  JSON.stringify(pickerDisabled));

const pkce = await worker().evaluate(async () => {
  return self.TabSetGoSync.oauth.challengeFor('test');
});
record('S9b PKCE S256 challenge matches known vector',
  pkce === 'n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg', `challenge=${pkce}`);

// --- Scenario 10: an address left empty on purpose stays empty; only a lost
// one is healed (Scenario 1 is the lost one)
const appsPage = `chrome-extension://${extId}/main.html`;
await setState(ops, { sync: { url: TARGET }, local: { url: '', syncOptions: false } });
url = await openNewTab(context, extId);
store = await readStorage(ops);
record('S10a an empty address opens the Apps page, never an old synced address',
  url === appsPage && store.local.url === '',
  `landed on ${url} local.url=${JSON.stringify(store.local.url)}`);

// The toast is the page's own sign that a Save was written. It shows for 3.5 s,
// so catch it as it appears, not by polling.
async function saveAndSettle(page) {
  await page.evaluate(() => {
    const toast = document.querySelector('.saved');
    window.__saved = new Promise((resolve) => {
      new MutationObserver((_, observer) => {
        if (toast.classList.contains('show-saved')) { observer.disconnect(); resolve(true); }
      }).observe(toast, { attributes: true, attributeFilter: ['class'] });
    });
  });
  await page.click('button[title="Save"]');
  return waitFor('the "Options saved!" toast', () => page.evaluate(() => window.__saved));
}

await setState(ops, { sync: { url: TARGET } }); // local.url absent, sync off
await ops.reload();
await optionsReady(ops, '');
await saveAndSettle(ops);
store = await readStorage(ops);
url = await openNewTab(context, extId);
record('S10b saving an empty address stores the choice',
  store.local.url === '' && url === appsPage,
  `local.url=${JSON.stringify(store.local.url)} landed on ${url}`);

// A WebDAV server that can hold its answers back, for the states in between.
const slowRequests = []; // { method, closed } in order of arrival
const held = [];
let hold = false;
let slowFile = null;
const slowDav = createServer((req, res) => {
  const entry = { method: req.method, closed: false };
  slowRequests.push(entry);
  res.on('close', () => { entry.closed = !res.writableEnded; });
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const answer = () => {
      if (req.method === 'PUT') { slowFile = Buffer.concat(chunks).toString('utf8'); res.statusCode = 201; res.end(); }
      else if (slowFile === null) { res.statusCode = 404; res.end(); }
      else { res.statusCode = 200; res.end(slowFile); }
    };
    if (hold) held.push(answer); else answer();
  });
});
await new Promise((r) => slowDav.listen(0, '127.0.0.1', r));
const slowConfig = { baseUrl: `http://127.0.0.1:${slowDav.address().port}/sync`, username: 'u', appPassword: 'secret' };
function release() {
  hold = false;
  held.splice(0).forEach((answer) => answer());
}

// The options page asks for a sync before it shows the stored address. A Save
// pressed while that sync still hangs must not store the empty field.
await setState(ops, { local: { url: TARGET, syncProvider: 'off', webdavConfig: slowConfig } });
await drainEngine({ empty: false });
await ops.evaluate(() => chrome.storage.local.set({ syncProvider: 'webdav' }));
hold = true;
await ops.reload();
await waitFor('the page to ask the WebDAV server for the settings', async () => held.length > 0);
await saveAndSettle(ops);
store = await readStorage(ops);
record('S10c a Save before the page has loaded keeps the stored address',
  store.local.url === TARGET, `local.url=${JSON.stringify(store.local.url)}`);
release();
await optionsReady(ops, TARGET);

// --- Scenario 11: a fresh install stores no address of its own (S11b, in the
// second browser below, is what a stored one would do)
record('S11a a fresh install leaves the address unset, not empty',
  !('url' in installed), `local=${JSON.stringify(installed)}`);

// --- Scenario 12: the Apps page's settings live in storage.local
const OLD_APPS = {
  'ntr.enable_top': false, 'ntr.enable_bookmarks': false,
  'ntr.bookmark_count': 7, 'ntr.top_count': 6,
};
async function openAppsPage(init) {
  const page = await context.newPage();
  if (init) await page.addInitScript(init);
  await page.goto(appsPage);
  return page;
}
// The page shows its defaults (10) until its stored settings are read, and it
// sets up its two watches only after that; `ready` says what it must show.
async function appsShow(page, what, bookmarks, top) {
  await waitFor(`the Apps page to show ${what}`, () => page.evaluate(([bookmarks, top]) =>
    document.querySelector('input[ng-model="bookmark_count"]').value === String(bookmarks) &&
    document.querySelector('input[ng-model="top_count"]').value === String(top), [bookmarks, top]));
}
function pick(items) {
  return Object.fromEntries(Object.entries(items).filter(([k]) => k.startsWith('ntr.')));
}
function sameApps(a, b) {
  return Object.keys(OLD_APPS).every((k) => a[k] === b[k]);
}

await setState(ops, { sync: OLD_APPS, local: { url: '', syncOptions: false } });
let apps = await openAppsPage();
await appsShow(apps, 'the old settings', 7, 6);
store = await readStorage(ops);
record('S12a the Apps settings are taken over from sync into local',
  sameApps(store.local, OLD_APPS) && sameApps(store.sync, OLD_APPS),
  `local=${JSON.stringify(pick(store.local))}`);

await apps.click('#app-prefs a');
await apps.evaluate(() => {
  const scope = angular.element(document.querySelector('[ng-controller]')).scope();
  // The number fields are disabled without the bookmarks right, which headless
  // Chromium cannot grant, so the edit goes in through the page's own scope.
  scope.$apply(() => { scope.bookmark_count = 9; });
});
await apps.click('.dialog button.pull-right');
await waitFor('the Apps settings to be saved', async () => {
  const s = await readStorage(ops);
  return s.local['ntr.bookmark_count'] === 9 || s.sync['ntr.bookmark_count'] === 9;
});
store = await readStorage(ops);
record('S12b with sync off the Apps page writes local and leaves storage.sync alone',
  store.local['ntr.bookmark_count'] === 9 && sameApps(store.sync, OLD_APPS),
  `local=${store.local['ntr.bookmark_count']} sync=${store.sync['ntr.bookmark_count']}`);
await apps.close();
apps = await openAppsPage();
await appsShow(apps, 'the edited setting', 9, 6);
store = await readStorage(ops);
record('S12c the old value does not come back over a later one',
  store.local['ntr.bookmark_count'] === 9, `local=${store.local['ntr.bookmark_count']}`);
await apps.close();

await setState(ops, { sync: OLD_APPS, local: { url: '', syncOptions: false, 'ntr.top_count': 12 } });
apps = await openAppsPage();
await waitFor('the Apps page to show the old bookmark count', () => apps.evaluate(() =>
  document.querySelector('input[ng-model="bookmark_count"]').value === '7'));
store = await readStorage(ops);
record('S12d a setting local already has is not replaced by the old one',
  store.local['ntr.top_count'] === 12 && store.local['ntr.bookmark_count'] === 7,
  `top=${store.local['ntr.top_count']} bookmarks=${store.local['ntr.bookmark_count']}`);
await apps.close();

// A read of storage.sync that fails: tabs.get of a tab that isn't there answers
// with chrome.runtime.lastError set, and the page's callback sees just that.
await setState(ops, { sync: OLD_APPS, local: { url: '', syncOptions: false } });
apps = await openAppsPage(() => {
  window.__failedReads = 0;
  chrome.storage.sync.get = (query, cb) => chrome.tabs.get(2147483646, () => { window.__failedReads++; cb(undefined); });
});
await waitFor('the Apps page to ask for the old settings and fail', () => apps.evaluate(() => window.__failedReads > 0));
// Same page, same storage: a read made now is answered after any write the
// page's own callback made.
const afterFailure = await apps.evaluate(() => chrome.storage.local.get(null));
await apps.close();
apps = await openAppsPage();
await appsShow(apps, 'the old settings at the next opening', 7, 6);
store = await readStorage(ops);
record('S12e a failed read of sync is tried again at the next opening',
  Object.keys(pick(afterFailure)).length === 0 && sameApps(store.local, OLD_APPS),
  `after failure=${JSON.stringify(pick(afterFailure))} next=${JSON.stringify(pick(store.local))}`);
await apps.close();

// --- Scenario 13: Disconnect, and a connection status nothing hides
const disconnectButton = (label) => `button[title="Disconnect ${label}"]`;
async function clickDisconnect(label) {
  const button = await ops.$(disconnectButton(label));
  if (!button) return false;
  await button.click();
  return true;
}

// Not the active provider: the password goes, the active provider stays.
await setState(ops, {
  local: { url: TARGET, syncProvider: 'browser', syncOptions: true, webdavConfig: slowConfig },
});
await ops.reload();
await optionsReady(ops, TARGET);
let clicked = await clickDisconnect('WebDAV');
if (clicked) {
  await waitFor('the WebDAV button to go once nothing is stored', async () => !(await ops.$(disconnectButton('WebDAV'))));
}
store = await readStorage(ops);
record('S13a Disconnect removes a stored WebDAV password while another provider is active',
  clicked && !('webdavConfig' in store.local) &&
    store.local.syncProvider === 'browser' && store.local.syncOptions === true,
  `button=${clicked} config=${'webdavConfig' in store.local} provider=${store.local.syncProvider}`);

// The active provider, with an edit's debounced push still armed: the edit and
// the disconnect go out together, then a timer armed after the engine's, with
// the same delay, marks the moment that push has had its turn.
slowRequests.length = 0;
slowFile = null;
await setState(ops, { local: { url: TARGET, syncProvider: 'off', webdavConfig: slowConfig } });
await drainEngine({ empty: false });
await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-set-provider', id: 'webdav' }));
const seeded = slowRequests.map((r) => r.method).join();
await worker().evaluate(() => { self.__pushesDue = new Promise((resolve) => {
  chrome.storage.onChanged.addListener(function listener(changes, ns) {
    if (ns !== 'local' || !changes.syncStamps) return;
    chrome.storage.onChanged.removeListener(listener);
    const local = chrome.storage.local;
    const settle = () => local.get(null).then(() => local.get(null));
    settle().then(() => setTimeout(() => settle().then(settle).then(() => resolve(true)), 2000));
  });
}); });
const reply = await ops.evaluate(async () => {
  await chrome.storage.local.set({ url: 'https://after.example/' });
  return chrome.runtime.sendMessage({ type: 'tabsetgo-sync-disconnect', id: 'webdav' });
});
const atDisconnect = slowRequests.length;
await waitFor('the debounced push to have had its turn', () => worker().evaluate(() => self.__pushesDue));
store = await readStorage(ops);
record('S13b after a disconnect nothing more is sent, the armed push included',
  seeded === 'GET,PUT' && reply?.ok === true && slowRequests.length === atDisconnect &&
    store.local.syncProvider === 'off' && !('webdavConfig' in store.local) && !store.local.syncLastError,
  `seeded=${seeded} after=${slowRequests.length - atDisconnect} provider=${store.local.syncProvider} error=${store.local.syncLastError}`);

// The server hangs: the button must be there before the page's first sync is
// answered, and the request under way is cut off, not left to finish.
await setState(ops, { local: { url: TARGET, syncProvider: 'off', webdavConfig: slowConfig } });
await drainEngine({ empty: false });
await ops.evaluate(() => chrome.storage.local.set({ syncProvider: 'webdav' }));
slowRequests.length = 0;
hold = true;
await ops.reload();
await waitFor('the page to ask the hanging server', async () => held.length > 0);
await waitFor('the Disconnect button while the server hangs', () => ops.$(disconnectButton('WebDAV')));
clicked = await clickDisconnect('WebDAV');
if (clicked) await waitFor('the request to the hanging server to be cut off', async () => slowRequests[0].closed);
const cutOff = slowRequests[0].closed;
release();
await optionsReady(ops, TARGET);
store = await readStorage(ops);
record('S13c Disconnect works while the server hangs and cuts off the open request',
  clicked && cutOff && slowRequests.length === 1 && !('webdavConfig' in store.local) &&
    store.local.syncProvider === 'off' && !store.local.syncLastError,
  `button=${clicked} cut off=${cutOff} requests=${slowRequests.length} provider=${store.local.syncProvider} error=${store.local.syncLastError}`);
slowDav.close();

// A cloud sign-in being renewed while the person disconnects: the late answer
// must not store the sign-in again, nor go on to send the settings. No client
// ID ships, so the worker gets one for this row, and a fetch that waits.
await setState(ops, {
  local: {
    url: TARGET, syncProvider: 'dropbox',
    oauthTokens: { dropbox: { accessToken: 'old', refreshToken: 'r', expiresAt: 1 }, onedrive: { accessToken: 'keep' } },
  },
});
await worker().evaluate(() => {
  self.__realFetch = self.fetch;
  self.__asked = [];
  self.TabSetGoSync.config.dropboxClientId = 'test';
  self.fetch = (address) => {
    self.__asked.push(new URL(address).host);
    return new Promise((resolve) => {
      self.__answer = () => resolve(new Response(JSON.stringify({ access_token: 'late', expires_in: 1000 })));
    });
  };
});
await ops.evaluate(() => { window.__synced = chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }); });
await waitFor('the engine to ask for a new Dropbox token', () => worker().evaluate(() => self.__asked.length === 1));
await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-disconnect', id: 'dropbox' }));
await worker().evaluate(async () => {
  self.__answer();
  // Past the answer's own chain: json(), then a get and a set of the tokens.
  for (let i = 0; i < 4; i++) await chrome.storage.local.get(null);
});
const asked = await worker().evaluate(() => {
  self.fetch = self.__realFetch;
  self.TabSetGoSync.config.dropboxClientId = '';
  if (self.__asked.length > 1) self.__answer(); // let the stray request end
  return self.__asked;
});
store = await readStorage(ops);
const kept = await worker().evaluate(() => self.TabSetGoSync.oauth.getTokens('onedrive'));
record('S13d a sign-in renewed during a disconnect is not stored again',
  !store.local.oauthTokens?.dropbox && !!store.local.oauthTokens?.onedrive && kept?.accessToken === 'keep' &&
    asked.join() === 'api.dropboxapi.com',
  `tokens=${JSON.stringify(store.local.oauthTokens)} asked=${asked.join()}`);

// The stored folder is a handle in IndexedDB. The picker needs a person, so the
// handle here is the extension's own private folder, which is the same type.
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });
const folderHandle = (put) => ops.evaluate((put) => new Promise((resolve, reject) => {
  navigator.storage.getDirectory().then((dir) => {
    const open = indexedDB.open('tabsetgo-sync', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('handles');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('handles', 'readwrite');
      const handles = tx.objectStore('handles');
      if (put) handles.put(dir, 'folder');
      const read = handles.get('folder');
      tx.oncomplete = () => { open.result.close(); resolve(!!read.result); };
      tx.onerror = () => reject(tx.error);
    };
  }, reject);
}), put);
await folderHandle(true);
await ops.reload();
await optionsReady(ops, TARGET);
clicked = await clickDisconnect('Synced folder');
if (clicked) {
  await waitFor('the folder button to go once nothing is stored', async () => !(await ops.$(disconnectButton('Synced folder'))));
}
record('S13e Disconnect forgets the synced folder, also while sync is off',
  clicked && !(await folderHandle(false)), `button=${clicked} handle left=${await folderHandle(false)}`);

// A provider picked but never connected, with an error and a sync time left
// from before: both may show, neither may hide "not connected".
await setState(ops, {
  local: { url: TARGET, syncProvider: 'webdav', syncLastError: 'boom', syncLastPull: 1700000000000 },
});
await ops.reload();
await optionsReady(ops, TARGET);
const card = await ops.evaluate(() => document.querySelector('.provider-list').closest('.setting-card').innerText);
record('S13f "Not connected" shows next to an old error',
  /not connected/i.test(card) && card.includes('boom'), JSON.stringify(card.split('\n').filter((l) => /connected|boom/i.test(l))));
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });

// --- Scenario 18: a fresh install that takes over Browser sync shows it (S18b
// and S18c, on a real install, are in the second browser below)
// The engine's first step stores 'off' when no provider is stored. It is asked
// for before and after the restore in one go, so a step that had already read
// "none" would write its 'off' last if nothing kept the two apart.
await setState(ops, {});
const restored = await worker().evaluate(async () => {
  const { engine } = self.TabSetGoSync;
  if (!engine.restoreBrowserSync) return 'no restore in the engine';
  await Promise.all([engine.status(), engine.restoreBrowserSync({}), engine.status()]);
  return (await chrome.storage.local.get('syncProvider')).syncProvider;
});
record("S18a the engine's late 'off' never overwrites a restored Browser sync", restored === 'browser', `provider=${restored}`);
// What such an install left behind in 4.1.0: "Off" on the page, the mirror on.
await setState(ops, { local: { url: TARGET, syncProvider: 'off', syncOptions: true } });
await ops.reload();
await optionsReady(ops, TARGET);
store = await readStorage(ops);
record('S18d "Off" on the page means the background mirror is off too',
  (await selectedProvider()) === 'off' && store.local.syncOptions === false,
  `picker=${await selectedProvider()} syncOptions=${store.local.syncOptions}`);
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });

// --- Scenario 19: the first connect to a provider. A filled address wins over
// an empty one there, whichever side has it and whatever the change times say;
// two filled ones are settled by time, and so is everything after that first
// exchange, an address cleared on purpose included.
let blankFile = null;
let blankFails = false;
const blankRequests = []; // { method, url } in order of arrival
const blankHeld = [];
let blankHold = false;
const blankDav = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    blankRequests.push({ method: req.method, url: req.method === 'PUT' ? JSON.parse(body).settings.url : undefined });
    const answer = () => {
      if (blankFails) { res.statusCode = 500; res.end(); }
      else if (req.method === 'PUT') { blankFile = body; res.statusCode = 201; res.end(); }
      else { res.statusCode = blankFile === null ? 404 : 200; res.end(blankFile || ''); }
    };
    if (blankHold) blankHeld.push(answer); else answer();
  });
});
await new Promise((r) => blankDav.listen(0, '127.0.0.1', r));
const blankOpts = { baseUrl: `http://127.0.0.1:${blankDav.address().port}/sync`, username: 'u', appPassword: 'p' };
const remoteDoc = (url, at) => ({ version: 1, updatedAt: at, settings: { url }, stamps: { url: at } });
const remoteUrl = () => (blankFile === null ? null : JSON.parse(blankFile).settings.url);

// A machine with sync off, its address last changed at `at`, and the engine idle.
async function beforeConnect(url, at) {
  await setState(ops, { local: { url, syncProvider: 'off' } });
  await drainEngine({ empty: false });
  await ops.evaluate((at) => chrome.storage.local.set({ syncProvider: 'off', syncStamps: { url: at } }), at);
  blankRequests.length = 0;
}
const turnOn = (id) => ops.evaluate((id) => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-set-provider', id }), id);
const connectBlank = () => ops.evaluate((opts) =>
  chrome.runtime.sendMessage({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }), blankOpts);
// Another setting changed here and seen at the provider: whatever push the
// connect had armed has gone out with it, or before it.
let flip = false;
async function editReaches(what, read) {
  flip = !flip;
  await ops.evaluate((v) => chrome.storage.local.set({ 'always-tab-update': v }), flip);
  await waitFor(`an edit to reach ${what}`, async () => (await read())?.settings?.['always-tab-update'] === flip);
}
const atServer = async () => JSON.parse(blankFile);
const FILLED = 'https://filled.example/';
const OTHER = 'https://other.example/';

blankFile = JSON.stringify(remoteDoc(FILLED, 1000));
await beforeConnect('', 5000);
await connectBlank();
await editReaches('the WebDAV file', atServer);
store = await readStorage(ops);
record('S19a first connect: an empty address here, though newer, takes the filled one there',
  store.local.url === FILLED && remoteUrl() === FILLED,
  `local.url=${JSON.stringify(store.local.url)} remote.url=${JSON.stringify(remoteUrl())}`);

// Right after that first exchange, an address cleared on purpose is synced ...
await ops.reload();
await optionsReady(ops);
await ops.fill('input[name="url"]', '');
await ops.click('button[title="Save"]');
await waitFor('the cleared address to reach the WebDAV file', async () => remoteUrl() === '');
await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
store = await readStorage(ops);
record('S19b after it, clearing the address on purpose is synced as before',
  store.local.url === '' && remoteUrl() === '',
  `local.url=${JSON.stringify(store.local.url)} remote.url=${JSON.stringify(remoteUrl())}`);
// ... and so is one cleared on another machine.
await ops.evaluate((url) => chrome.storage.local.set({ url }), FILLED);
await waitFor('the address to be back in the WebDAV file', async () => remoteUrl() === FILLED);
blankFile = JSON.stringify(remoteDoc('', 9999999999999));
await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
store = await readStorage(ops);
record('S19c after it, an address cleared on another machine arrives as before',
  store.local.url === '', `local.url=${JSON.stringify(store.local.url)}`);

blankFile = JSON.stringify(remoteDoc('', 5000));
await beforeConnect(FILLED, 1000);
await connectBlank();
await waitFor('the first exchange to settle the address', async () =>
  remoteUrl() === FILLED || (await localState(ops)).url === '');
store = await readStorage(ops);
record('S19d first connect: a filled address here goes over an empty, newer one there',
  store.local.url === FILLED && remoteUrl() === FILLED && JSON.parse(blankFile).stamps.url > 5000,
  `local.url=${JSON.stringify(store.local.url)} remote.url=${JSON.stringify(remoteUrl())} remote stamp=${JSON.parse(blankFile).stamps.url}`);

blankFile = JSON.stringify(remoteDoc(OTHER, 5000));
await beforeConnect(FILLED, 1000);
await connectBlank();
const newerThere = (await readStorage(ops)).local.url;
blankFile = JSON.stringify(remoteDoc(OTHER, 1000));
await beforeConnect(FILLED, 5000);
await connectBlank();
await waitFor('the newer address to reach the WebDAV file', async () => remoteUrl() === FILLED);
store = await readStorage(ops);
record('S19e first connect: of two filled addresses the newer one wins, on either side',
  newerThere === OTHER && store.local.url === FILLED,
  `newer there: local.url=${JSON.stringify(newerThere)}; newer here: local.url=${JSON.stringify(store.local.url)} remote.url=${JSON.stringify(remoteUrl())}`);

blankFile = JSON.stringify(remoteDoc('', 1000));
await beforeConnect('', 5000);
await connectBlank();
await editReaches('the WebDAV file', atServer);
store = await readStorage(ops);
record('S19f first connect: two empty addresses stay empty',
  store.local.url === '' && remoteUrl() === '',
  `local.url=${JSON.stringify(store.local.url)} remote.url=${JSON.stringify(remoteUrl())}`);

// The first exchange is the first one that works, not the first one tried.
blankFile = JSON.stringify(remoteDoc(FILLED, 1000));
await beforeConnect('', 5000);
await ops.evaluate((cfg) => chrome.storage.local.set({ webdavConfig: cfg }), blankOpts);
blankFails = true;
await turnOn('webdav');
const failedOnce = blankRequests.length > 0 && !!(await localState(ops)).syncLastError;
blankFails = false;
await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
store = await readStorage(ops);
record('S19g a first connect that fails is still the first one when it works',
  failedOnce && store.local.url === FILLED,
  `failed once=${failedOnce} local.url=${JSON.stringify(store.local.url)}`);

// An edit made while the first answer is still on its way arms a push. That
// push must not send the empty address ahead of the exchange.
blankFile = JSON.stringify(remoteDoc(FILLED, 1000));
await beforeConnect('', 5000);
await ops.evaluate((cfg) => chrome.storage.local.set({ webdavConfig: cfg }), blankOpts);
blankHold = true;
await ops.evaluate(() => { window.__on = chrome.runtime.sendMessage({ type: 'tabsetgo-sync-set-provider', id: 'webdav' }); });
await waitFor('the first exchange to ask the server', async () => blankHeld.length === 1);
await ops.evaluate(() => chrome.storage.local.set({ theme: 'dark' }));
await waitFor('the armed push to have its turn', async () => blankHeld.length === 2);
const early = blankRequests.map((r) => r.method).join();
blankHold = false;
blankHeld.splice(0).forEach((answer) => answer());
await ops.evaluate(() => window.__on);
await waitFor('the edit to reach the WebDAV file', async () => JSON.parse(blankFile).settings.theme === 'dark');
store = await readStorage(ops);
record('S19h an edit during the first exchange does not send an empty address ahead of it',
  early === 'GET,GET' && store.local.url === FILLED && !blankRequests.some((r) => r.url === ''),
  `requests before the answer=${early} local.url=${JSON.stringify(store.local.url)} remote.url=${JSON.stringify(remoteUrl())}`);

// Browser sync: the same, with storage.sync as the other side, with the sync
// document and, as a 4.0 machine leaves it, with the plain keys only.
const browserFirst = async (url, at, sync) => {
  await beforeConnect(url, at);
  await ops.evaluate((sync) => chrome.storage.sync.set(sync), sync);
  await turnOn('browser');
  await editReaches('storage.sync', async () => (await readStorage(ops)).sync.syncDoc);
  const s = await readStorage(ops);
  return { local: s.local.url, raw: s.sync.url, doc: s.sync.syncDoc.settings.url };
};
const viaDoc = await browserFirst('', 5000, { url: FILLED, syncDoc: remoteDoc(FILLED, 1000) });
const viaKeys = await browserFirst('', 5000, { url: FILLED });
const viaHere = await browserFirst(FILLED, 1000, { url: '', syncDoc: remoteDoc('', 5000) });
record('S19i first connect to Browser sync: the filled address wins there too',
  [viaDoc, viaKeys, viaHere].every((s) => s.local === FILLED && s.raw === FILLED && s.doc === FILLED),
  JSON.stringify({ viaDoc, viaKeys, viaHere }));
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });
blankDav.close();

// --- Scenario 21: choosing Off or another provider ends what is under way with
// the old one. The server below holds each answer until a row gives it.
const lateRequests = []; // { method, path, answer(status, body), body } in order of arrival
let lateHolds = false; // GETs only; a PUT is always answered
let lateFile = null;
const lateDav = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const answer = (status, body = '') => { res.statusCode = status; res.end(body); };
    lateRequests.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString('utf8'), answer });
    if (lateHolds && req.method === 'GET') return;
    if (req.method === 'PUT') { lateFile = Buffer.concat(chunks).toString('utf8'); answer(201); }
    else answer(lateFile === null ? 404 : 200, lateFile || '');
  });
});
await new Promise((r) => lateDav.listen(0, '127.0.0.1', r));
const lateOpts = (path) => ({ baseUrl: `http://127.0.0.1:${lateDav.address().port}/${path}`, username: 'u', appPassword: 'p' });
const LATE = JSON.stringify(remoteDoc('https://late.example/', 9999999999999));
// A message to the worker whose reply is awaited later, by name.
const send = (name, msg) => ops.evaluate(([name, msg]) => {
  window[name] = chrome.runtime.sendMessage(msg);
  return true;
}, [name, msg]);
const replyTo = (name) => waitFor(`the worker's reply (${name})`, () => ops.evaluate((name) => window[name], name));
// WebDAV on and settled, then one more sync whose GET the server holds.
async function hangingSync() {
  lateHolds = false;
  lateFile = null;
  await setState(ops, { local: { url: FILLED, syncProvider: 'off' } });
  await drainEngine({ empty: false });
  await ops.evaluate((opts) => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }), lateOpts('a'));
  lateRequests.length = 0;
  lateHolds = true;
  await send('__late', { type: 'tabsetgo-sync-now' });
  await waitFor('the GET that the server holds', async () => lateRequests.length === 1);
  return lateRequests[0];
}

let hanging = await hangingSync();
await turnOn('off');
lateHolds = false;
hanging.answer(404);
await replyTo('__late'); // the old run is over, and with it any seed it sent
store = await readStorage(ops);
record('S21a Off while a request hangs: its late "no file yet" uploads nothing',
  lateRequests.map((r) => r.method).join() === 'GET' && store.local.syncProvider === 'off' && !store.local.syncLastError,
  `requests=${lateRequests.map((r) => r.method).join()} provider=${store.local.syncProvider} error=${store.local.syncLastError}`);

hanging = await hangingSync();
await ops.evaluate((sync) => chrome.storage.sync.set(sync), { url: OTHER, syncDoc: remoteDoc(OTHER, 9999999999000) });
await turnOn('browser');
const chosenUrl = (await localState(ops)).url;
hanging.answer(200, LATE);
await replyTo('__late');
store = await readStorage(ops);
record('S21b a switch while a request hangs: the old provider\'s late address is not applied',
  chosenUrl === OTHER && store.local.url === OTHER && store.local.syncProvider === 'browser',
  `after the switch=${JSON.stringify(chosenUrl)} after the late answer=${JSON.stringify(store.local.url)}`);

// Dropbox has no client ID here, so its first exchange is still to come.
hanging = await hangingSync();
await turnOn('dropbox');
hanging.answer(404);
await replyTo('__late');
store = await readStorage(ops);
record("S21c the old provider's late answer leaves the new one's first exchange to it",
  store.local.syncProvider === 'dropbox' && store.local.syncFirstExchange === true && lateRequests.length === 1,
  `provider=${store.local.syncProvider} first exchange still open=${store.local.syncFirstExchange} requests=${lateRequests.length}`);

lateHolds = false;
await setState(ops, { local: { url: FILLED, syncProvider: 'off' } });
await drainEngine({ empty: false });
lateRequests.length = 0;
lateHolds = true;
await send('__connect', { type: 'tabsetgo-sync-connect', id: 'webdav', opts: lateOpts('a') });
await waitFor('the GET of the Connect', async () => lateRequests.length === 1);
await turnOn('off');
lateHolds = false;
lateRequests[0].answer(404);
const connectReply = await replyTo('__connect');
store = await readStorage(ops);
record('S21d Off in the middle of a Connect stays Off',
  connectReply?.ok === false && store.local.syncProvider === 'off' && !store.local.webdavConfig && lateRequests.length === 1,
  `reply=${JSON.stringify(connectReply)} provider=${store.local.syncProvider} stored=${!!store.local.webdavConfig} requests=${lateRequests.length}`);

// A sync that has read "WebDAV" but has sent nothing yet when Off is chosen.
await hangingSync();
lateRequests[0].answer(404);
lateHolds = false;
await replyTo('__late');
lateRequests.length = 0;
await worker().evaluate(() => {
  const dav = self.TabSetGoSync.providers.get('webdav');
  const real = dav.isAvailable;
  self.__asked = new Promise((asked) => {
    dav.isAvailable = () => {
      dav.isAvailable = real;
      asked(true);
      return new Promise((go) => { self.__go = go; }).then(() => real());
    };
  });
});
await send('__late', { type: 'tabsetgo-sync-now' });
await worker().evaluate(() => self.__asked);
await turnOn('off');
await worker().evaluate(() => self.__go());
await replyTo('__late');
store = await readStorage(ops);
record('S21e a sync that was about to start when Off was chosen sends nothing',
  lateRequests.length === 0 && store.local.syncProvider === 'off', `requests=${lateRequests.length} provider=${store.local.syncProvider}`);

// Off and on again while the first request still hangs. The new run is the
// first exchange, so the filled address there wins over the empty one here;
// the old run's answer must neither end it nor take its place.
hanging = await hangingSync();
await turnOn('off');
await ops.evaluate(() => chrome.storage.local.set({ url: '' }));
await send('__again', { type: 'tabsetgo-sync-set-provider', id: 'webdav' });
await waitFor('the GET of the new run', async () => lateRequests.filter((r) => r.method === 'GET').length === 2);
const renewedGet = lateRequests.filter((r) => r.method === 'GET')[1];
hanging.answer(404);
await replyTo('__late');
const openStill = (await localState(ops)).syncFirstExchange;
lateHolds = false;
renewedGet.answer(200, JSON.stringify(remoteDoc(FILLED, 1000)));
await replyTo('__again');
store = await readStorage(ops);
record('S21f Off and on again: the new run works, and the old one ends without touching it',
  openStill === true && store.local.url === FILLED && store.local.syncFirstExchange === false && !store.local.syncLastError &&
    !lateRequests.some((r) => r.method === 'PUT' && JSON.parse(r.body).settings.url === ''),
  `first exchange open after the old answer=${openStill} url=${JSON.stringify(store.local.url)} error=${store.local.syncLastError}`);

// Connected to another server while the old one still owes an answer.
hanging = await hangingSync();
lateHolds = false;
const moved = await ops.evaluate((opts) =>
  chrome.runtime.sendMessage({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }), lateOpts('b'));
hanging.answer(200, LATE);
await replyTo('__late');
store = await readStorage(ops);
record("S21g a Connect to another server: the old server's late address is not applied",
  moved?.ok === true && store.local.url === FILLED && store.local.webdavConfig?.baseUrl === lateOpts('b').baseUrl,
  `reply=${JSON.stringify(moved)} url=${JSON.stringify(store.local.url)}`);

// Connect clicked again, with another address, while the first still waits.
await setState(ops, { local: { url: FILLED, syncProvider: 'off' } });
await drainEngine({ empty: false });
lateFile = null;
lateRequests.length = 0;
lateHolds = true;
await send('__connect', { type: 'tabsetgo-sync-connect', id: 'webdav', opts: lateOpts('a') });
await waitFor('the GET of the first Connect', async () => lateRequests.length === 1);
lateHolds = false;
const second21 = await ops.evaluate((opts) =>
  chrome.runtime.sendMessage({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }), lateOpts('b'));
lateRequests[0].answer(404);
const first21 = await replyTo('__connect');
store = await readStorage(ops);
record('S21h of two Connects the later one counts',
  second21?.ok === true && first21?.ok === false && store.local.webdavConfig?.baseUrl === lateOpts('b').baseUrl &&
    store.local.syncProvider === 'webdav',
  `first=${JSON.stringify(first21)} second=${JSON.stringify(second21)} stored=${store.local.webdavConfig?.baseUrl.split('/').pop()}`);
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });
lateDav.close();

// --- Scenario 22: Browser sync is on and another machine's change arrives. With
// a sync document the change times decide; a machine with 4.0 sends none.
// The worker counts what the browser provider is asked for, and `quiet` waits
// until a push armed by now has had its turn and has ended: a timer set after
// the engine's, with the same delay, then the end of all the worker has under
// way. That is known, not guessed: the engine's work is one chain of storage
// calls and of pushes and pulls of the provider in use (a push holds all it
// needs, the request included), and each of those is kept in a list until it
// has ended. A round trip to storage lets what follows one start.
await worker().evaluate(() => {
  const { local, sync } = chrome.storage;
  const trip = [sync.get.bind(sync), local.get.bind(local)];
  const underWay = new Set();
  const follow = (target, name) => {
    const real = target[name];
    target[name] = function (...args) {
      const last = args.length - 1;
      let answer;
      let call;
      if (typeof args[last] === 'function') {
        const callback = args[last];
        call = new Promise((ended) => { args[last] = (...a) => { try { callback(...a); } finally { ended(); } }; });
        answer = real.apply(target, args);
      } else {
        call = answer = real.apply(target, args);
      }
      const entry = Promise.resolve(call).catch(() => {}).then(() => { underWay.delete(entry); });
      underWay.add(entry);
      return answer;
    };
  };
  for (const area of [local, sync]) for (const name of ['get', 'set', 'remove']) follow(area, name);
  for (const id of ['browser', 'webdav']) for (const name of ['pull', 'push']) follow(self.TabSetGoSync.providers.get(id), name);
  self.__allEnded = async () => {
    do {
      await Promise.all(underWay);
      for (const get of trip) await get('nothing');
    } while (underWay.size);
  };
});
async function quiet() {
  const counts = await worker().evaluate(async (hangMs) => {
    let guard;
    // timing: allow -- hang guard, cleared when the turn has ended; it trips only if something under way never ends, and is then a failure
    const expired = new Promise((r) => { guard = setTimeout(() => r(null), hangMs); });
    const turn = async () => {
      await self.__allEnded();
      // timing: allow -- absence window; armed after the engine's own 2 s push timer with the same delay, so a push armed by now has fired first
      await new Promise((r) => setTimeout(r, 2000));
      await self.__allEnded();
      return { pulls: self.__pulls, pushes: self.__pushes };
    };
    try { return await Promise.race([turn(), expired]); } finally { clearTimeout(guard); }
  }, HANG_MS);
  if (!counts) hung('what the worker has under way to end');
  return counts || {};
}
const HERE = 'https://here.example/';
async function browserSyncOn(url, at) {
  await setState(ops, { local: { url, syncProvider: 'off' } });
  await drainEngine({ empty: false });
  await ops.evaluate((sync) => chrome.storage.sync.set(sync), { url, syncOptions: true, syncDoc: remoteDoc(url, at) });
  await ops.evaluate((at) => chrome.storage.local.set({ syncProvider: 'browser', syncOptions: true, syncStamps: { url: at } }), at);
  await quiet();
  await worker().evaluate(() => {
    const browser = self.TabSetGoSync.providers.get('browser');
    self.__real = self.__real || { pull: browser.pull, push: browser.push };
    self.__pulls = 0;
    self.__pushes = 0;
    browser.pull = (...a) => { self.__pulls++; return self.__real.pull(...a); };
    browser.push = (...a) => { self.__pushes++; return self.__real.push(...a); };
  });
}
// What another machine's push looks like when the browser brings it.
const arrives = (url, at) => ops.evaluate((sync) => chrome.storage.sync.set(sync), { url, syncOptions: true, syncDoc: remoteDoc(url, at) });
const syncDocUrl = async () => (await readStorage(ops)).sync.syncDoc?.settings?.url;

await browserSyncOn(HERE, 5000);
await arrives(OTHER, 1000);
await waitFor('the older document to be answered or taken', async () =>
  (await syncDocUrl()) === HERE || (await localState(ops)).url === OTHER);
store = await readStorage(ops);
record('S22a an older address from another machine does not replace the newer one here',
  store.local.url === HERE && store.local.syncStamps.url === 5000 && store.sync.syncDoc.settings.url === HERE,
  `local.url=${JSON.stringify(store.local.url)} stamp=${store.local.syncStamps.url} account=${JSON.stringify(store.sync.syncDoc.settings.url)}`);

await browserSyncOn(HERE, 5000);
await arrives(OTHER, 9000);
await waitFor('the newer document to be taken', async () => (await localState(ops)).url === OTHER);
let counts = await quiet();
store = await readStorage(ops);
record('S22b a newer one is taken with its own change time, not stamped as an edit made here',
  store.local.url === OTHER && store.local.syncStamps.url === 9000 && counts.pushes === 0,
  `local.url=${JSON.stringify(store.local.url)} stamp=${store.local.syncStamps.url} pushes=${counts.pushes}`);

await browserSyncOn(HERE, 5000);
await ops.evaluate((url) => chrome.storage.sync.set({ url }), OTHER);
await waitFor('the plain key to be mirrored', async () => (await localState(ops)).url === OTHER);
store = await readStorage(ops);
record('S22c the plain keys of a 4.0 machine are taken as before',
  store.local.url === OTHER, `local.url=${JSON.stringify(store.local.url)}`);
await waitFor('the push that follows it, as before', async () => (await syncDocUrl()) === OTHER);

// An edit here is pushed, and that push comes back as a change of storage.sync.
await browserSyncOn(HERE, 5000);
await ops.evaluate((url) => chrome.storage.local.set({ url }), FILLED);
await waitFor('the edit to reach storage.sync', async () => (await syncDocUrl()) === FILLED);
const stampOfEdit = (await localState(ops)).syncStamps.url;
await quiet();
counts = await quiet();
store = await readStorage(ops);
record("S22d the engine's own push does not come back as an edit, and does not go round",
  counts.pushes === 1 && store.local.url === FILLED && store.local.syncStamps.url === stampOfEdit,
  `pushes=${counts.pushes} pulls=${counts.pulls} stamp kept=${store.local.syncStamps.url === stampOfEdit}`);

// Two machines with the same change time and different addresses would answer
// each other for ever if each kept its own.
await browserSyncOn(HERE, 0);
await arrives(OTHER, 0);
await waitFor('the address with the same change time to be settled', async () => (await localState(ops)).url === OTHER ||
  (await syncDocUrl()) === HERE);
counts = await quiet();
store = await readStorage(ops);
record('S22e with equal change times the address that arrives is taken and not answered',
  store.local.url === OTHER && counts.pushes === 0 && store.sync.syncDoc.settings.url === OTHER,
  `local.url=${JSON.stringify(store.local.url)} account=${JSON.stringify(store.sync.syncDoc.settings.url)} pushes=${counts.pushes}`);

// storage.sync changes while it is not the active provider. The other one is
// the test provider, which would answer a pull (local.syncLastPull shows it),
// with the mirror's flag still on, as 4.1.0 could leave it.
async function arrivesUnasked(syncProvider, syncOptions) {
  await setState(ops, { local: { url: HERE, syncProvider: 'off', __testFakeProvider: true, __fakeRemote: remoteDoc(FILLED, 9999999999999) } });
  await drainEngine({ empty: false });
  await ops.evaluate((state) => chrome.storage.local.set(state), { syncProvider, syncOptions });
  await arrives(OTHER, 9999999999999);
  await quiet();
  return localState(ops);
}
const withOff = await arrivesUnasked('off', false);
const withOther = await arrivesUnasked('fake', true);
await ops.evaluate(() => chrome.storage.sync.remove(['syncDoc', 'url']));
await quiet();
const afterRemoval = await localState(ops);
record('S22f while Browser sync is not the one that is on, its changes do nothing here',
  [withOff, withOther, afterRemoval].every((l) => l.url === HERE && !l.syncLastPull && !l.syncLastError),
  `off=${JSON.stringify(withOff.url)} another=${JSON.stringify(withOther.url)} pulled=${!!withOther.syncLastPull} after a removal=${JSON.stringify(afterRemoval.url)}`);

// The document taken out of storage.sync, with Browser sync on: nothing arrives.
await browserSyncOn(HERE, 5000);
await ops.evaluate(() => chrome.storage.sync.remove(['syncDoc', 'url']));
counts = await quiet();
store = await readStorage(ops);
record('S22g a removed document is no change to take: the address here stays',
  store.local.url === HERE && counts.pulls === 0 && counts.pushes === 0,
  `local.url=${JSON.stringify(store.local.url)} pulls=${counts.pulls} pushes=${counts.pushes}`);
await worker().evaluate(() => {
  Object.assign(self.TabSetGoSync.providers.get('browser'), self.__real);
});

// --- Scenario 27: what the background mirror copies, and when it runs
await browserSyncOn(HERE, 5000);
await arrives(OTHER, 9000);
await waitFor('the newer document to be taken', async () => (await localState(ops)).url === OTHER);
await quiet();
const withDoc = await localState(ops);
// a document of a later kind, which this version can't read: its plain keys count
await ops.evaluate((sync) => chrome.storage.sync.set(sync), { url: FILLED, syncDoc: { version: 2, something: 'else' } });
await waitFor('the plain key beside it to be mirrored', async () => (await localState(ops)).url === FILLED);
await quiet();
const withLater = await localState(ops);
record('S27a the sync document itself is never copied into storage.local',
  !('syncDoc' in withDoc) && !('syncDoc' in withLater) && withLater.url === FILLED,
  `after a document=${'syncDoc' in withDoc} after one of a later version=${'syncDoc' in withLater}`);

// 4.1.0 could leave the mirror's flag on with another provider, or none, in
// use. The plain key arrives before the engine has had reason to tidy up.
async function plainKeyArrives(state) {
  await setState(ops, { local: { url: HERE, syncProvider: 'off' } });
  await drainEngine({ empty: false });
  await ops.evaluate(async (state) => {
    await chrome.storage.local.remove('syncProvider');
    await chrome.storage.local.set(state);
  }, state);
  await ops.evaluate((url) => chrome.storage.sync.set({ url }), OTHER);
  await quiet();
  return (await localState(ops)).url;
}
const mirroredFor = {
  off: await plainKeyArrives({ syncOptions: true, syncProvider: 'off' }),
  webdav: await plainKeyArrives({ syncOptions: true, syncProvider: 'webdav' }),
  browser: await plainKeyArrives({ syncOptions: true, syncProvider: 'browser' }),
  'just updated from 4.0': await plainKeyArrives({ syncOptions: true }),
};
record('S27b the mirror runs only while Browser sync is the provider, or on a machine just updated from 4.0',
  mirroredFor.off === HERE && mirroredFor.webdav === HERE &&
    mirroredFor.browser === OTHER && mirroredFor['just updated from 4.0'] === OTHER, JSON.stringify(mirroredFor));

// A 4.0 machine keeps more in storage.sync: its sync switch and its Apps page's
// settings. Only the address of what arrives here is one of the synced settings.
await setState(ops, { local: { url: HERE, syncProvider: 'off' } });
await drainEngine({ empty: false });
await ops.evaluate(() => chrome.storage.local.set({ syncProvider: 'browser', syncOptions: true, 'old.apps.setting': 'mine' }));
await ops.evaluate((url) => chrome.storage.sync.set({ url, syncOptions: false, 'old.apps.setting': 'theirs' }), OTHER);
await waitFor('the plain key to be mirrored', async () => (await localState(ops)).url === OTHER);
await quiet();
const beside = await localState(ops);
record("S27c the mirror copies the synced settings only, not another machine's sync switch or Apps page settings",
  beside.url === OTHER && beside.syncOptions === true && beside['old.apps.setting'] === 'mine',
  `url=${JSON.stringify(beside.url)} syncOptions=${beside.syncOptions} apps=${beside['old.apps.setting']}`);
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });

// --- Scenario 28: equal change times, and edits that no pull may undo
let sharedFile = null;
const sharedPuts = []; // the documents written, in order
const sharedDav = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method === 'PUT') { sharedFile = Buffer.concat(chunks).toString('utf8'); sharedPuts.push(sharedFile); res.statusCode = 201; res.end(); }
    else { res.statusCode = sharedFile === null ? 404 : 200; res.end(sharedFile || ''); }
  });
});
await new Promise((r) => sharedDav.listen(0, '127.0.0.1', r));
const sharedConfig = { baseUrl: `http://127.0.0.1:${sharedDav.address().port}/sync`, username: 'u', appPassword: 'p' };
const sharedUrl = () => JSON.parse(sharedFile).settings.url;

// One turn of a machine that shares the file: its stored address and time are
// put in place, it pulls once, a push armed by that goes out, and what it then
// has is what it comes back with the next time.
async function machineTurn(machine, first = false) {
  await beforeConnect(machine.url, machine.at);
  sharedPuts.length = 0;
  await ops.evaluate((s) => chrome.storage.local.set(s),
    { webdavConfig: sharedConfig, syncProvider: 'webdav', syncFirstExchange: first });
  await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
  await quiet();
  const local = await localState(ops);
  machine.url = local.url;
  machine.at = local.syncStamps.url;
  return sharedPuts.length;
}
async function twoMachines(at) {
  const one = { url: HERE, at };
  const two = { url: OTHER, at };
  sharedFile = JSON.stringify(remoteDoc(HERE, at)); // as the first one has pushed it
  for (const machine of [two, one, two, one]) await machineTurn(machine);
  const met = one.url === two.url && sharedUrl() === one.url;
  const later = [];
  for (const machine of [two, one]) later.push(await machineTurn(machine));
  return { met, one: one.url, two: two.url, file: sharedUrl(), pushesAfter: later.join() };
}
const metAtZero = await twoMachines(0);
record('S28a two machines whose times are both 0 end up with one address and stop pushing',
  metAtZero.met && metAtZero.pushesAfter === '0,0', JSON.stringify(metAtZero));
const metAtFive = await twoMachines(5000);
record('S28b two machines with the same time, not 0, end up with one address and stop pushing',
  metAtFive.met && metAtFive.pushesAfter === '0,0', JSON.stringify(metAtFive));

const newcomer = { url: HERE, at: 0 };
sharedFile = JSON.stringify(remoteDoc(OTHER, 0));
await machineTurn(newcomer, true);
record('S28c with equal times the first exchange keeps the address of this machine',
  newcomer.url === HERE && sharedUrl() === HERE, `local.url=${JSON.stringify(newcomer.url)} file=${JSON.stringify(sharedUrl())}`);

// Browser sync with nothing but the plain keys of a 4.0 machine in the account.
await beforeConnect(HERE, 0);
await ops.evaluate((sync) => chrome.storage.sync.set(sync), { url: OTHER, syncOptions: true });
await ops.evaluate(() => chrome.storage.local.set({ syncProvider: 'browser', syncOptions: true, syncFirstExchange: false }));
await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
await waitFor('the plain keys to be answered or taken', async () =>
  (await syncDocUrl()) !== undefined || (await localState(ops)).url === OTHER);
await quiet();
store = await readStorage(ops);
record('S28d plain keys without times do not replace the address here, and their mark is kept nowhere',
  store.local.url === HERE && store.sync.syncDoc?.settings?.url === HERE &&
    !JSON.stringify(store.local).includes('plain') && !JSON.stringify(store.sync).includes('plain'),
  `local.url=${JSON.stringify(store.local.url)} account=${JSON.stringify(store.sync.syncDoc?.settings?.url)}`);

// An edit made right after a pull has written the same key. The pull and the
// edit go out from one place, so the edit follows it at once.
const EDITED = 'https://edited.example/';
async function editAfterPull(hereAt, thereAt) {
  await beforeConnect(HERE, hereAt);
  sharedFile = JSON.stringify(remoteDoc(OTHER, thereAt));
  await ops.evaluate((s) => chrome.storage.local.set(s),
    { webdavConfig: sharedConfig, syncProvider: 'webdav', syncFirstExchange: false });
  const took = await ops.evaluate(async (edited) => {
    await chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' });
    const { url } = await chrome.storage.local.get('url');
    await chrome.storage.local.set({ url: edited });
    return url;
  }, EDITED);
  for (let i = 0; i < 2; i++) await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
  await quiet();
  const local = await localState(ops);
  return { took, url: local.url, stamped: local.syncStamps.url > Math.max(hereAt, thereAt), file: sharedUrl() };
}
const editKept = (e) => e.took === OTHER && e.url === EDITED && e.stamped && e.file === EDITED;
const editAtZero = await editAfterPull(0, 0);
record('S28e an edit right after a pull survives the next ones and reaches the file (both times 0)', editKept(editAtZero), JSON.stringify(editAtZero));
const editLater = await editAfterPull(1000, 5000);
record('S28f an edit right after a pull survives the next ones and reaches the file (a newer time there)', editKept(editLater), JSON.stringify(editLater));

// The same after a change that Browser sync has brought: then the other machine
// changes its theme only, so the address and time just replaced arrive again.
await browserSyncOn(HERE, 1000);
await ops.evaluate(() => {
  window.__edit = new Promise((resolve) => {
    chrome.storage.onChanged.addListener(function listener(c, ns) {
      if (ns !== 'local' || !c.url) return;
      chrome.storage.onChanged.removeListener(listener);
      chrome.storage.local.set({ url: 'https://edited.example/' }).then(() => resolve(c.url.newValue));
    });
  });
});
await arrives(OTHER, 5000);
const tookFirst = await ops.evaluate(() => window.__edit);
await ops.evaluate((sync) => chrome.storage.sync.set(sync), {
  url: OTHER, theme: 'dark', syncOptions: true,
  syncDoc: { version: 1, updatedAt: 6000, settings: { url: OTHER, theme: 'dark' }, stamps: { url: 5000, theme: 6000 } },
});
await waitFor('the theme of the second change to be taken', async () => (await localState(ops)).theme === 'dark');
await quiet();
store = await readStorage(ops);
record('S28g an edit right after an arriving change survives the next one and reaches the account',
  tookFirst === OTHER && store.local.url === EDITED && store.sync.syncDoc.settings.url === EDITED,
  `took=${JSON.stringify(tookFirst)} local.url=${JSON.stringify(store.local.url)} account=${JSON.stringify(store.sync.syncDoc.settings.url)}`);

// An import while a pull has read the settings but not yet written: the pull is
// held there, and let go once an import that does not wait would be done.
await beforeConnect(HERE, 1000);
sharedFile = JSON.stringify(remoteDoc(OTHER, 5000));
await ops.evaluate((s) => chrome.storage.local.set(s),
  { webdavConfig: sharedConfig, syncProvider: 'webdav', syncFirstExchange: false });
await worker().evaluate(() => {
  const area = chrome.storage.local;
  const real = area.get;
  self.__reading = new Promise((reading) => {
    area.get = function (keys, ...rest) {
      const answer = real.call(area, keys, ...rest);
      if (!Array.isArray(keys) || !keys.includes('url') || !keys.includes('syncStamps')) return answer;
      area.get = real;
      return answer.then((items) => { reading(true); return new Promise((go) => { self.__goOn = () => go(items); }); });
    };
  });
});
await send('__pull', { type: 'tabsetgo-sync-now' });
await worker().evaluate(() => self.__reading);
await send('__import', { type: 'tabsetgo-sync-import', doc: { version: 1, updatedAt: 1, settings: { url: EDITED }, stamps: { url: 1 } } });
await worker().evaluate(async () => { for (let i = 0; i < 6; i++) await chrome.storage.local.get(null); });
await worker().evaluate(() => self.__goOn());
await replyTo('__pull');
await replyTo('__import');
await quiet();
const afterImport = await localState(ops);
record('S28h an import during a pull is not overwritten by it and reaches the file',
  afterImport.url === EDITED && sharedUrl() === EDITED, `local.url=${JSON.stringify(afterImport.url)} file=${JSON.stringify(sharedUrl())}`);

// Storing an edit's change time fails once. The edit is still sent with a new
// time, and what the engine remembers of it does not outweigh a later change.
await beforeConnect(HERE, 1000);
sharedFile = JSON.stringify(remoteDoc(HERE, 1000));
await ops.evaluate((s) => chrome.storage.local.set(s),
  { webdavConfig: sharedConfig, syncProvider: 'webdav', syncFirstExchange: false });
await worker().evaluate(() => {
  const area = chrome.storage.local;
  const real = area.set;
  self.__failed = false;
  area.set = function (items, ...rest) {
    if (Object.keys(items).join() !== 'syncStamps') return real.call(area, items, ...rest);
    area.set = real;
    self.__failed = true;
    return Promise.reject(new Error('the disk is full'));
  };
});
await ops.evaluate((url) => chrome.storage.local.set({ url }), EDITED);
await quiet();
await quiet();
const sentAnyway = { url: sharedUrl(), newer: JSON.parse(sharedFile).stamps.url > 1000 };
sharedFile = JSON.stringify(remoteDoc(OTHER, 9999999999999));
await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
await quiet();
const afterLater = await localState(ops);
record("S28i an edit whose change time could not be stored is sent all the same, and holds back no later change",
  (await worker().evaluate(() => self.__failed)) && sentAnyway.url === EDITED && sentAnyway.newer &&
    afterLater.url === OTHER && afterLater.syncStamps.url === 9999999999999 && sharedUrl() === OTHER,
  `sent=${JSON.stringify(sentAnyway)} after a later change=${JSON.stringify(afterLater.url)} stamp=${afterLater.syncStamps.url}`);

// --- Scenario 29: the other machine's clock is ahead, so the value that is
// replaced here carries a time this machine has not reached. The new one must
// count as later all the same, and by one step only, or it is pushed for ever.
const AHEAD = Date.now() + 3600_000;
const onFile = { webdavConfig: sharedConfig, syncProvider: 'webdav', syncFirstExchange: false };
const theirs = () => ({ url: OTHER, at: AHEAD });
async function replaces(how) {
  await beforeConnect(OTHER, AHEAD);
  sharedFile = JSON.stringify(remoteDoc(OTHER, AHEAD));
  await ops.evaluate((s) => chrome.storage.local.set(s), onFile);
  await how();
  for (let i = 0; i < 2; i++) await syncIt();
  await quiet();
  const local = await localState(ops);
  const here = { url: local.url, at: local.syncStamps.url };
  const file = JSON.parse(sharedFile);
  const there = theirs();
  const pushes = [await machineTurn(there), await machineTurn({ ...here })];
  return { url: here.url, steps: here.at - AHEAD, file: file.settings.url, there: there.url, pushesAfter: pushes.join() };
}
const syncIt = () => ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
const editIt = (url) => ops.evaluate((url) => chrome.storage.local.set({ url }), url);
const wins = (r) => r.url === EDITED && r.steps === 1 && r.file === EDITED && r.there === EDITED && r.pushesAfter === '0,0';
const editAhead = await replaces(() => editIt(EDITED));
record('S29a an edit of a value with a time ahead of the clock here survives, and the other machine takes it', wins(editAhead), JSON.stringify(editAhead));
const importAhead = await replaces(() => ops.evaluate((url) => chrome.runtime.sendMessage({
  type: 'tabsetgo-sync-import', doc: { version: 1, updatedAt: 1, settings: { url }, stamps: { url: 1 } },
}), EDITED));
record('S29b an import over such a value wins everywhere, too', wins(importAhead), JSON.stringify(importAhead));

// Browser sync brings the replaced value once more, with a change of theme. In
// the first round the edit's time could not be stored before that (its write
// fails), in the second it was.
async function arrivesAgain(stampFails) {
  await browserSyncOn(OTHER, AHEAD);
  if (stampFails) {
    await worker().evaluate(() => {
      const area = chrome.storage.local;
      const real = area.set;
      area.set = function (items, ...rest) {
        if (Object.keys(items).join() !== 'syncStamps') return real.call(area, items, ...rest);
        area.set = real;
        return Promise.reject(new Error('the disk is full'));
      };
    });
  }
  await editIt(EDITED);
  await worker().evaluate(async () => { for (let i = 0; i < 6; i++) await chrome.storage.local.get(null); });
  const stampBefore = (await localState(ops)).syncStamps.url;
  await ops.evaluate((sync) => chrome.storage.sync.set(sync), {
    url: OTHER, theme: 'dark', syncOptions: true,
    syncDoc: { version: 1, updatedAt: AHEAD + 5, settings: { url: OTHER, theme: 'dark' }, stamps: { url: AHEAD, theme: AHEAD + 5 } },
  });
  await waitFor('the theme that came with it to be taken', async () => (await localState(ops)).theme === 'dark');
  await quiet();
  const settled = await quiet();
  for (let i = 0; i < 3; i++) await syncIt();
  const later = await quiet();
  const s = await readStorage(ops);
  return {
    stored: stampBefore !== AHEAD, url: s.local.url, steps: s.local.syncStamps.url - AHEAD,
    account: s.sync.syncDoc.settings.url, pushesAfter: later.pushes - settled.pushes,
  };
}
const survives = (r) => r.url === EDITED && r.steps === 1 && r.account === EDITED && r.pushesAfter === 0;
const notStored = await arrivesAgain(true);
record('S29c the replaced value arriving before the time of the edit is stored does not undo it, and pushes stop',
  !notStored.stored && survives(notStored), JSON.stringify(notStored));
const isStored = await arrivesAgain(false);
record('S29d the replaced value arriving after it is stored does not undo it either', isStored.stored && survives(isStored), JSON.stringify(isStored));

// Two machines edit in turn, one with its clock an hour ahead.
sharedFile = JSON.stringify(remoteDoc(OTHER, AHEAD));
const fast = theirs();
const slow = { url: HERE, at: 1000 };
await machineTurn(slow); // takes the fast one's address and time
await beforeConnect(slow.url, slow.at);
await ops.evaluate((s) => chrome.storage.local.set(s), onFile);
for (const url of ['https://slow-1.example/', 'https://slow-2.example/']) await editIt(url);
await quiet();
await syncIt();
await quiet();
Object.assign(slow, { url: (await localState(ops)).url, at: (await localState(ops)).syncStamps.url });
await machineTurn(fast);
const fastTook = fast.url;
const pushesLeft = [await machineTurn(slow), await machineTurn(fast)];
record('S29e two machines whose clocks differ end up with the last edit and stop pushing',
  fastTook === 'https://slow-2.example/' && slow.url === fast.url && sharedUrl() === fast.url && pushesLeft.join() === '0,0',
  JSON.stringify({ slow: slow.url, fast: fast.url, file: sharedUrl(), pushesAfter: pushesLeft.join() }));

// --- Scenario 30: the engine knows its own writes by their value, for a second
// after each. A value answers for one change only: saved again by the person
// within that second, it is an edit. "Within that second" is not left to the
// speed of the box: the worker's one-second timers are held, so a value the
// engine has listed stays listed until the row lets its timer go. `heard` is
// what the worker was told of the address, in order.
const VALUE_A = 'https://value-a.example/';
const VALUE_B = 'https://value-b.example/';
async function holdSecond() {
  await beforeConnect(HERE, 1000);
  sharedFile = JSON.stringify(remoteDoc(HERE, 1000));
  await ops.evaluate((s) => chrome.storage.local.set(s), onFile);
  await worker().evaluate(() => {
    self.__realTimeout = self.setTimeout;
    self.__seconds = []; // the held timers: { go, gone }
    self.setTimeout = (work, ms, ...rest) => {
      if (ms !== 1000) return self.__realTimeout(work, ms, ...rest);
      const timer = { gone: false, go: () => { timer.gone = true; work(); } };
      return self.__seconds.push(timer);
    };
    self.__heard = [];
    self.__listen = (c, ns) => { if (ns === 'local' && c.url) self.__heard.push(c.url.newValue); };
    chrome.storage.onChanged.addListener(self.__listen);
  });
}
async function letSecondGo() {
  await worker().evaluate(() => {
    self.setTimeout = self.__realTimeout;
    chrome.storage.onChanged.removeListener(self.__listen);
    self.__seconds.filter((s) => !s.gone).forEach((s) => s.go());
  });
}
const heard = () => worker().evaluate(() => self.__heard);
// The file holds `url` with a later time, and the engine takes it.
async function engineWrites(url, at) {
  const before = (await heard()).length;
  sharedFile = JSON.stringify(remoteDoc(url, at));
  await syncIt();
  await waitFor(`the worker to hear its own write of ${url}`, async () => (await heard()).length === before + 1);
}
const ownFacts = async () => {
  const local = await localState(ops);
  return {
    heard: (await heard()).map((u) => u.split('.')[0].split('-').pop()).join(), url: local.url, at: local.syncStamps.url,
    file: sharedUrl(), puts: sharedPuts.length, secondsOver: await worker().evaluate(() => self.__seconds.filter((s) => s.gone).length),
  };
};

await holdSecond();
await engineWrites(VALUE_A, 10_000);
await engineWrites(VALUE_B, 20_000);
sharedPuts.length = 0;
await editIt(VALUE_A);
await waitFor('the worker to hear the edit', async () => (await heard()).length === 3);
await quiet();
const goneBack = await ownFacts();
await letSecondGo();
record('S30a going back to a value the engine wrote a moment ago is an edit: later than what it replaces, and sent',
  goneBack.heard === 'a,b,a' && goneBack.secondsOver === 0 && goneBack.url === VALUE_A && goneBack.at > 20_000 &&
    goneBack.file === VALUE_A && goneBack.puts === 1, JSON.stringify(goneBack));

await holdSecond();
sharedPuts.length = 0;
await engineWrites(VALUE_A, 10_000);
await quiet();
const ownOnly = await ownFacts();
await letSecondGo();
record("S30b the engine's own write is no edit: it keeps its time and nothing is sent",
  ownOnly.heard === 'a' && ownOnly.secondsOver === 0 && ownOnly.url === VALUE_A && ownOnly.at === 10_000 && ownOnly.puts === 0,
  JSON.stringify(ownOnly));

// The engine writes A, B and A again. The timer of the first A goes off after
// the second A is listed and before its change is heard.
await holdSecond();
await engineWrites(VALUE_A, 10_000);
await engineWrites(VALUE_B, 20_000);
sharedPuts.length = 0;
await worker().evaluate((again) => {
  const area = chrome.storage.local;
  const real = area.set;
  area.set = function (items, ...rest) {
    if (items.url === again) {
      area.set = real;
      self.__seconds[0].go();
    }
    return real.call(area, items, ...rest);
  };
}, VALUE_A);
await engineWrites(VALUE_A, 30_000);
await quiet();
const twice = await ownFacts();
await letSecondGo();
record("S30c the timer of an earlier write of a value leaves a later write of it on the list",
  twice.heard === 'a,b,a' && twice.secondsOver === 1 && twice.at === 30_000 && twice.puts === 0, JSON.stringify(twice));
await worker().evaluate(() => { Object.assign(self.TabSetGoSync.providers.get('browser'), self.__real); });
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });
sharedDav.close();

// --- Scenario 31: exchanges that work by half. The server answers reads and
// refuses uploads, as with a folder that is not there yet, a read-only share or
// a full disk; the file is there and empty; or the answer to a read is one that
// the browser may keep.
let halfFile = null;
let halfRefuses = 0; // the status each PUT is answered with; 0 takes it
let halfHeaders = {};
const halfRequests = []; // { method, url } in order of arrival
const halfDav = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    halfRequests.push({ method: req.method, url: req.method === 'PUT' ? JSON.parse(body).settings.url : undefined });
    if (req.method === 'PUT') {
      if (!halfRefuses) halfFile = body;
      res.statusCode = halfRefuses || 201;
      res.end();
    } else {
      Object.entries(halfHeaders).forEach(([name, value]) => res.setHeader(name, value));
      res.statusCode = halfFile === null ? 404 : 200;
      res.end(halfFile || '');
    }
  });
});
await new Promise((r) => halfDav.listen(0, '127.0.0.1', r));
const halfOpts = (path = 'sync') => ({ baseUrl: `http://127.0.0.1:${halfDav.address().port}/${path}`, username: 'u', appPassword: 'p' });
const connectHalf = (path) => ops.evaluate((opts) =>
  chrome.runtime.sendMessage({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }), halfOpts(path));
const halfUrl = () => (halfFile === null ? null : JSON.parse(halfFile).settings.url);
// The address in the text of a settings file; null if the text is none.
const urlIn = (text) => {
  try { return JSON.parse(text).settings.url; } catch { return null; }
};

// This machine's address is empty and newer. Its first upload is refused; then
// another machine has put its address there, and the next exchange comes by each
// of the ways there are.
async function afterRefused(comes) {
  halfFile = null;
  halfRefuses = 409;
  await beforeConnect('', 5000);
  await connectHalf();
  const error = (await localState(ops)).syncLastError;
  halfFile = JSON.stringify(remoteDoc(FILLED, 1000));
  halfRefuses = 0;
  halfRequests.length = 0;
  await comes();
  await waitFor('the next exchange to settle the address', async () => (await localState(ops)).url === FILLED || halfUrl() === '');
  await quiet();
  return {
    error, url: (await localState(ops)).url, file: halfUrl(), emptySent: halfRequests.filter((r) => r.url === '').length,
  };
}
const nextExchange = {
  'Sync now': await afterRefused(() => syncIt()),
  'the alarm': await afterRefused(() => worker().evaluate(() => chrome.alarms.create('tabsetgo-sync', { when: Date.now() }))),
  'a pending push': await afterRefused(() => ops.evaluate(() => chrome.storage.local.set({ theme: 'dark' }))),
};
record('S31a a first connect whose upload was refused is still the first one: the filled address of another machine wins',
  Object.values(nextExchange).every((r) => /409/.test(r.error) && r.url === FILLED && r.file === FILLED && r.emptySent === 0),
  JSON.stringify(nextExchange));

// The synced folder: the extension's own private folder, as in S13e.
const folderFile = (text) => ops.evaluate(async (text) => {
  const dir = await navigator.storage.getDirectory();
  const file = await dir.getFileHandle('tabsetgo-settings.json', { create: true });
  if (text !== undefined) {
    const writable = await file.createWritable();
    await writable.write(text);
    await writable.close();
  }
  return (await file.getFile()).text();
}, text);
await beforeConnect(FILLED, 1000);
await folderHandle(true);
await folderFile('');
await turnOn('folder');
const overEmpty = { file: await folderFile(), error: (await localState(ops)).syncLastError };
record('S31b an empty file in the synced folder, as an upload cut off in the middle leaves it, is no file yet',
  !overEmpty.error && urlIn(overEmpty.file) === FILLED, JSON.stringify(overEmpty));
await folderFile('{"version":1,');
await syncIt();
await quiet();
const overDamaged = { file: await folderFile(), error: (await localState(ops)).syncLastError };
record('S31c a damaged file there is an error and is not written over',
  !!overDamaged.error && overDamaged.file === '{"version":1,', JSON.stringify(overDamaged));
await ops.evaluate(async () => {
  await chrome.runtime.sendMessage({ type: 'tabsetgo-sync-disconnect', id: 'folder' });
  await (await navigator.storage.getDirectory()).removeEntry('tabsetgo-settings.json');
});

// The same on a WebDAV server, at a first connect: the disk was full, so the
// upload is refused, and a file of 0 bytes is what it leaves.
halfFile = null;
halfRefuses = 507;
await beforeConnect(FILLED, 1000);
await connectHalf();
const whenFull = (await localState(ops)).syncLastError;
halfFile = '';
halfRefuses = 0;
await syncIt();
const overBlank = { before: whenFull, file: halfFile, error: (await localState(ops)).syncLastError };
record('S31h an empty file on a WebDAV server is no file yet, either: the first connect goes on and ends the error',
  /507/.test(overBlank.before) && urlIn(overBlank.file) === FILLED && !overBlank.error, JSON.stringify(overBlank));

// A file unchanged for 30 days, from a server that says so and gives no rule for
// keeping it: a browser may then answer a read for 3 days from what it has.
halfHeaders = { 'Last-Modified': new Date(Date.now() - 30 * 86400_000).toUTCString() };
halfFile = JSON.stringify(remoteDoc(HERE, 1000));
await beforeConnect(HERE, 1000);
halfRequests.length = 0;
await connectHalf('kept');
const readsAtConnect = halfRequests.length;
halfFile = JSON.stringify(remoteDoc(OTHER, 2000));
await syncIt();
store = await readStorage(ops);
record('S31d every read asks the server, so a change is seen though the browser could answer with the old file',
  readsAtConnect === 2 && halfRequests.map((r) => r.method).join() === 'GET,GET,GET' && store.local.url === OTHER,
  `reads at connect=${readsAtConnect} requests in all=${halfRequests.map((r) => r.method).join()} local.url=${JSON.stringify(store.local.url)}`);
halfHeaders = {};

// The options page is open and the person is typing. What the page says of the
// last sync follows the upload, which ends seconds after the page was drawn.
const syncLine = () => ops.evaluate(() => document.querySelector('.sync-actions .hint').textContent);
const lineSays = (start) => waitFor(`the options page to say "${start}"`, async () => (await syncLine()).startsWith(start));
const PUT_REFUSED = 'Last sync problem: WebDAV PUT failed: 507';
await beforeConnect(HERE, 5000);
halfFile = JSON.stringify(remoteDoc(OTHER, 1000));
halfRefuses = 507;
await ops.evaluate((cfg) => chrome.storage.local.set({ webdavConfig: cfg, syncProvider: 'webdav', syncFirstExchange: false }), halfOpts());
await ops.reload();
await optionsReady(ops, HERE);
await ops.fill('input[name="url"]', 'https://half-typed');
await quiet();
const firstLine = (await lineSays(PUT_REFUSED)) && await syncLine();
await ops.evaluate(() => {
  window.__errors = [];
  chrome.storage.onChanged.addListener((c, ns) => { if (ns === 'local' && c.syncLastError) window.__errors.push(c.syncLastError.newValue ?? null); });
});
await worker().evaluate(() => self.TabSetGoSync.engine.pullNow());
const lineMeanwhile = await syncLine();
await quiet();
const errorsMeanwhile = await ops.evaluate(() => window.__errors.length);
halfRefuses = 0;
await worker().evaluate(() => self.TabSetGoSync.engine.pullNow());
await quiet();
const uploaded = (await lineSays('Last synced ')) && await syncLine();
const typed = await ops.inputValue('input[name="url"]');
record('S31e a refused upload shows as a problem until one has worked, and the form is left as it is',
  firstLine === PUT_REFUSED && lineMeanwhile === PUT_REFUSED && errorsMeanwhile === 0 && !!uploaded &&
    halfUrl() === HERE && typed === 'https://half-typed',
  JSON.stringify({ firstLine, lineMeanwhile, errorsMeanwhile, uploaded, typed }));

// Connect, with the error of an earlier provider still there.
await beforeConnect(HERE, 5000);
await ops.evaluate(() => chrome.storage.local.set({ syncLastError: 'boom' }));
await ops.reload();
await optionsReady(ops, HERE);
halfFile = null;
halfRefuses = 507;
await connectHalf();
const connectRefused = (await lineSays(PUT_REFUSED)) && await syncLine();
halfRefuses = 0;
await connectHalf();
const connectWorked = (await lineSays('Last synced ')) && await syncLine();
record('S31f after Connect the page shows how its upload went, and no older error',
  !!connectRefused && !!connectWorked && halfUrl() === HERE, JSON.stringify({ connectRefused, connectWorked }));

// What an import in a private window leaves for this worker, twice: the second
// is there before the time of the first is stored, and its own can't be stored.
await beforeConnect(HERE, 1000);
await worker().evaluate(() => {
  const area = chrome.storage.local;
  const real = area.set;
  self.__stamping = new Promise((stamping) => {
    area.set = function (items, ...rest) {
      if (Object.keys(items).join() !== 'syncStamps') return real.call(area, items, ...rest);
      area.set = function (items, ...rest) {
        if (Object.keys(items).join() !== 'syncStamps') return real.call(area, items, ...rest);
        area.set = real;
        return Promise.reject(new Error('the disk is full'));
      };
      stamping(true);
      return new Promise((go) => { self.__goOn = () => go(real.call(area, items, ...rest)); });
    };
  });
});
await ops.evaluate(() => chrome.storage.local.set({ syncImported: { at: 1, keys: ['url'] } }));
await worker().evaluate(() => self.__stamping);
await ops.evaluate(() => chrome.storage.local.set({ syncImported: { at: 2, keys: ['theme'] } }));
await worker().evaluate(async () => { await self.__allEnded(); self.__goOn(); });
await quiet();
const twoImports = await localState(ops);
record("S31g what a later import has left stays, and so does one whose time could not be stored",
  twoImports.syncStamps.url > 1000 && twoImports.syncImported?.at === 2,
  `first one stamped=${twoImports.syncStamps.url > 1000} left=${JSON.stringify(twoImports.syncImported)}`);
await ops.evaluate(() => chrome.storage.local.set({ theme: 'light' })); // stored, so nothing of it is remembered
await quiet();
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });
halfDav.close();

// --- Scenario 32: loading a settings file that can't be used
const NOT_SETTINGS = 'This is not a TabSetGo settings file. Nothing was changed.';
const NOT_LOADED = 'The settings could not be loaded. Please try again.';
const settingsFile = (settings) => JSON.stringify({ version: 1, updatedAt: 1, settings, stamps: {} });
// What the page answers to a file: its error line and whether it said "Options
// saved!" since the file was given.
async function loadFile(page, content) {
  await page.evaluate(() => {
    const toast = document.querySelector('.saved');
    window.__toast = false;
    if (window.__toastWatch) window.__toastWatch.disconnect();
    window.__toastWatch = new MutationObserver(() => { if (toast.classList.contains('show-saved')) window.__toast = true; });
    window.__toastWatch.observe(toast, { attributes: true, attributeFilter: ['class'] });
  });
  await page.setInputFiles('#import-file', { name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from(content) });
  const look = () => page.evaluate(() => {
    const line = document.querySelector('.import-error');
    return { error: line && line.offsetParent !== null ? line.textContent : '', saved: window.__toast };
  });
  await waitFor('the page to answer to the file', async () => { const l = await look(); return l.error !== '' || l.saved; });
  return look();
}
await ops.reload();
await optionsReady(ops, TARGET);
const asksWorker = (how) => ops.evaluate((how) => {
  const { runtime } = chrome;
  window.__send = window.__send || runtime.sendMessage;
  runtime.sendMessage = how === 'as it is' ? window.__send : (msg) => {
    if (msg.type !== 'tabsetgo-sync-import') return window.__send.call(runtime, msg);
    return how === 'no answer' ? Promise.resolve(undefined)
      : Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
  };
}, how);
const refusedFiles = {
  'not JSON': await loadFile(ops, 'url = https://no.example/'),
  'another JSON file': await loadFile(ops, '{"name":"something else"}'),
};
await asksWorker('no answer');
refusedFiles['no answer'] = await loadFile(ops, settingsFile({ url: OTHER }));
await asksWorker('no worker');
refusedFiles['no worker'] = await loadFile(ops, settingsFile({ url: OTHER }));
await asksWorker('as it is');
await worker().evaluate(() => {
  const area = chrome.storage.local;
  const real = area.set;
  area.set = function (items, ...rest) {
    if (!items.url) return real.call(area, items, ...rest);
    area.set = real;
    return Promise.reject(new Error('the disk is full'));
  };
});
refusedFiles['not stored'] = await loadFile(ops, settingsFile({ url: OTHER }));
const urlAfterRefused = (await localState(ops)).url;
record('S32a a settings file that is not loaded is an error in plain words, and nothing says "Options saved!"',
  Object.entries(refusedFiles).every(([why, r]) => !r.saved && r.error === (/JSON/.test(why) ? NOT_SETTINGS : NOT_LOADED)) &&
    urlAfterRefused === TARGET, JSON.stringify(refusedFiles));
await loadFile(ops, '[]');
const goodFile = await loadFile(ops, settingsFile({ url: OTHER }));
await optionsReady(ops, OTHER);
record('S32b a good one after it is loaded and takes the error away',
  goodFile.saved && goodFile.error === '' && (await localState(ops)).url === OTHER, JSON.stringify(goodFile));
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });

// --- Scenario 20: the WebDAV password and the cloud tokens are stored encrypted
const SECRETS = ['dav-secret-1', 'dav-secret-2', 'access-secret-1', 'refresh-secret-1', 'access-secret-2', 'other-secret-1'];
const vaultSeen = []; // { method, auth, body } in order of arrival
let vaultFile = null;
const vaultDav = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    vaultSeen.push({ method: req.method, auth: req.headers.authorization, body });
    if (req.method === 'PUT') { vaultFile = body; res.statusCode = 201; res.end(); }
    else { res.statusCode = vaultFile === null ? 404 : 200; res.end(vaultFile || ''); }
  });
});
await new Promise((r) => vaultDav.listen(0, '127.0.0.1', r));
const vaultBase = `http://127.0.0.1:${vaultDav.address().port}/sync`;
const auth = (password) => 'Basic ' + Buffer.from(`u:${password}`).toString('base64');
// A secret as such, or as the header that carries it.
const showsSecret = (text) => SECRETS.filter((s) => text.includes(s) || text.includes(Buffer.from(`u:${s}`).toString('base64')));
const rawLocal = async () => JSON.stringify(await localState(ops));
const connectVault = (appPassword) => ops.evaluate((opts) =>
  chrome.runtime.sendMessage({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }), { baseUrl: vaultBase, username: 'u', appPassword });
const syncNow = () => ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
// Read a stored secret the way the engine does. (Null where there is no such code.)
const readSecret = (name) => worker().evaluate((name) =>
  (self.TabSetGoSync.secrets ? self.TabSetGoSync.secrets.read(name) : null), name);
async function connectionText() {
  await ops.reload();
  await optionsReady(ops);
  return ops.evaluate(() => document.querySelector('.sync-connection').textContent);
}
const browserCdp = await context.browser().newBrowserCDPSession();
const workerTargets = async () => (await browserCdp.send('Target.getTargets')).targetInfos
  .filter((i) => i.type === 'service_worker' && i.url.includes(extId));
// Stop the worker, as the browser does with an idle one, and wake it again.
async function restartWorker() {
  await worker().evaluate(() => { self.__before = true; });
  for (const target of await workerTargets()) await browserCdp.send('Target.closeTarget', { targetId: target.targetId });
  await waitFor('the worker to stop', async () => (await workerTargets()).length === 0);
  await ops.evaluate(() => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-status' }));
  await waitFor('a new worker', () => worker().evaluate(() => !self.__before));
}
// The stored key: how many there are, and what it allows.
const keyFacts = () => ops.evaluate(() => new Promise((resolve, reject) => {
  indexedDB.databases().then((all) => {
    if (!all.some((d) => d.name === 'tabsetgo-secrets')) { resolve(null); return; }
    const open = indexedDB.open('tabsetgo-secrets');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const read = open.result.transaction('keys').objectStore('keys').getAll();
      read.onerror = () => reject(read.error);
      read.onsuccess = async () => {
        open.result.close();
        const [key] = read.result;
        const exported = key && await crypto.subtle.exportKey('raw', key).then(() => true, () => false);
        resolve({ count: read.result.length, name: key?.algorithm.name, length: key?.algorithm.length, extractable: key?.extractable, exported });
      };
    };
  }, reject);
}));
const forgetKey = () => ops.evaluate(() => new Promise((resolve, reject) => {
  const gone = indexedDB.deleteDatabase('tabsetgo-secrets');
  gone.onsuccess = () => resolve(true);
  gone.onerror = () => reject(gone.error);
}));

await setState(ops, { local: { url: 'https://vault.example/', syncProvider: 'off' } });
await drainEngine({ empty: false });
const vaultReply = await connectVault('dav-secret-1');
let raw = await rawLocal();
const facts = await keyFacts();
await restartWorker();
vaultSeen.length = 0;
await syncNow();
const rawAfter = await rawLocal();
record('S20a a connected WebDAV password is not readable in storage.local, also after a worker restart',
  vaultReply?.ok === true && showsSecret(raw).length === 0 && showsSecret(rawAfter).length === 0 &&
    vaultSeen.length > 0 && vaultSeen.every((r) => r.auth === auth('dav-secret-1')),
  `shown=${showsSecret(raw).join() || 'none'} after restart=${showsSecret(rawAfter).join() || 'none'} server got the password=${vaultSeen.length > 0 && vaultSeen.every((r) => r.auth === auth('dav-secret-1'))}`);
record('S20b the key is AES-GCM, 256 bit, one, and cannot be exported',
  facts?.count === 1 && facts.name === 'AES-GCM' && facts.length === 256 && facts.extractable === false && facts.exported === false,
  JSON.stringify(facts));

const boxes = [];
for (let i = 0; i < 2; i++) {
  await connectVault('dav-secret-1');
  boxes.push((await localState(ops)).webdavConfig.appPassword);
}
const ivBytes = boxes.map((b) => (b.iv ? Buffer.from(b.iv, 'base64').length : 0));
record('S20c the same password is encrypted with a fresh 12-byte IV every time',
  ivBytes.join() === '12,12' && boxes[0].iv !== boxes[1].iv && boxes[0].data !== boxes[1].data,
  `iv bytes=${ivBytes.join()} different=${boxes[0].iv !== boxes[1].iv}`);

// The worker and a page both start without a key. The page has found none and
// made its own, and is held there until the worker, which finds none either,
// has made one too and encrypted with it. Only then does the page go on to
// store its key: it must drop it and use the worker's.
await forgetKey();
await ops.addScriptTag({ url: `chrome-extension://${extId}/js/sync/secrets.js` }).catch(() => {});
await worker().evaluate(() => {
  const channel = new BroadcastChannel('key-race');
  self.__race = new Promise((resolve) => {
    channel.onmessage = async () => {
      const box = self.TabSetGoSync.secrets ? await self.TabSetGoSync.secrets.seal('race', 'other-secret-1') : null;
      channel.postMessage('sealed');
      resolve(box);
    };
  });
});
const boxOfPage = await ops.evaluate(async () => {
  const vault = self.TabSetGoSync?.secrets;
  const channel = new BroadcastChannel('key-race');
  const sealed = new Promise((resolve) => { channel.onmessage = resolve; });
  if (!vault) { channel.postMessage('made'); return null; }
  const make = crypto.subtle.generateKey.bind(crypto.subtle);
  crypto.subtle.generateKey = async (...args) => {
    const key = await make(...args);
    channel.postMessage('made');
    await sealed;
    return key;
  };
  try { return await vault.seal('race', 'other-secret-1'); } finally { delete crypto.subtle.generateKey; channel.close(); }
});
const sealedBoth = [await worker().evaluate(() => self.__race), boxOfPage];
const openBoth = (boxes) => Promise.all(boxes.map((b) =>
  self.TabSetGoSync.secrets.open('race', b).catch((e) => e.kind)));
const openedByWorker = sealedBoth[0] && sealedBoth[1] ? await worker().evaluate(openBoth, sealedBoth) : [];
const openedByPage = sealedBoth[0] && sealedBoth[1] ? await ops.evaluate(openBoth, sealedBoth) : [];
const oneKey = await keyFacts();
record('S20d worker and page starting without a key end up with one, and nothing is encrypted with another',
  [...openedByWorker, ...openedByPage].join() === Array(4).fill('other-secret-1').join() && oneKey?.count === 1,
  `keys=${oneKey?.count} opened=${[...openedByWorker, ...openedByPage].map((v) => (v === 'other-secret-1' ? 'yes' : v)).join()}`);

// Plain sign-ins of an earlier version, sync off: a worker start is enough.
const PLAIN_TOKENS = {
  dropbox: { accessToken: 'access-secret-1', refreshToken: 'refresh-secret-1', expiresAt: 1 },
  onedrive: { accessToken: 'other-secret-1', refreshToken: 'refresh-secret-1', expiresAt: 1 },
};
const plainLocal = {
  url: 'https://vault.example/', syncProvider: 'off',
  webdavConfig: { baseUrl: vaultBase, username: 'u', appPassword: 'dav-secret-2' },
  oauthTokens: PLAIN_TOKENS,
};
await setState(ops, { local: plainLocal });
await forgetKey();
await restartWorker();
await waitFor('the plain sign-ins to be replaced', async () => showsSecret(await rawLocal()).length === 0);
raw = await rawLocal();
const readBack = [await readSecret('webdav'), await readSecret('dropbox'), await readSecret('onedrive')];
record('S20e plain sign-ins are taken over at the next worker start, sync on or off, and stay usable',
  showsSecret(raw).length === 0 &&
    readBack[0] === 'dav-secret-2' && ['dropbox', 'onedrive'].every((id, i) =>
    Object.entries(PLAIN_TOKENS[id]).every(([k, v]) => readBack[i + 1]?.[k] === v)),
  `shown=${showsSecret(raw).join() || 'none'} read back=${readBack.map((r) => !!r).join()}`);

// The same with IndexedDB failing halfway: the plain sign-in must stay until
// its replacement stands, and sync goes on with it.
const breakIndexedDb = (on) => worker().evaluate((on) => {
  if (on) {
    self.__open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function () { throw new DOMException('Internal error', 'UnknownError'); };
  } else IDBFactory.prototype.open = self.__open;
}, on);
await setState(ops, { local: plainLocal });
await drainEngine({ empty: false });
await forgetKey();
await breakIndexedDb(true);
await ops.evaluate(() => chrome.storage.local.set({ syncProvider: 'webdav' }));
vaultSeen.length = 0;
await syncNow();
const half = await localState(ops);
const usedMeanwhile = vaultSeen.length > 0 && vaultSeen.every((r) => r.auth === auth('dav-secret-2'));
await breakIndexedDb(false);
await syncNow();
raw = JSON.stringify((await localState(ops)).webdavConfig);
record('S20f an interrupted takeover loses nothing and is finished later',
  half.webdavConfig?.appPassword === 'dav-secret-2' && usedMeanwhile && showsSecret(raw).length === 0 &&
    (await readSecret('webdav')) === 'dav-secret-2',
  `kept meanwhile=${half.webdavConfig?.appPassword === 'dav-secret-2'} used meanwhile=${usedMeanwhile} finished=${showsSecret(raw).length === 0}`);

// IndexedDB fails for a moment, with an encrypted sign-in stored.
const sealedNow = JSON.stringify((await localState(ops)).webdavConfig);
await breakIndexedDb(true);
vaultSeen.length = 0;
await syncNow();
const duringError = await localState(ops);
const sentDuring = vaultSeen.length;
await breakIndexedDb(false);
await syncNow();
await waitFor('the upload that follows to end the error', async () => !(await localState(ops)).syncLastError);
store = await readStorage(ops);
record('S20g a passing IndexedDB error sends nothing, throws nothing away, and is over by itself',
  sentDuring === 0 && JSON.stringify(duringError.webdavConfig) === sealedNow && !!duringError.syncLastError &&
    !/connect again/i.test(duringError.syncLastError) &&
    vaultSeen.length > 0 && vaultSeen.every((r) => r.auth === auth('dav-secret-2')) && !store.local.syncLastError,
  `sent=${sentDuring} during=${JSON.stringify(duringError.syncLastError)} after=${store.local.syncLastError} requests after=${vaultSeen.length}`);

// The key is gone, or the stored data is damaged: say so, send nothing.
async function whenUnreadable() {
  vaultSeen.length = 0;
  await syncNow();
  const text = await connectionText(); // loading the page asks for a sync, too
  const local = await localState(ops);
  return {
    sent: vaultSeen.length, text, url: local.url, provider: local.syncProvider, kept: !!local.webdavConfig,
    keys: (await keyFacts())?.count || 0, button: !!(await ops.$(disconnectButton('WebDAV'))),
  };
}
const saysReconnect = (s) => s.sent === 0 && /not connected/i.test(s.text) && /enter your server details/i.test(s.text) &&
  s.url === 'https://vault.example/' && s.provider === 'webdav' && s.kept && s.button;
await forgetKey();
const noKey = await whenUnreadable();
const backAgain = await connectVault('dav-secret-1');
vaultSeen.length = 0;
await syncNow();
const worksAgain = vaultSeen.length > 0 && vaultSeen.every((r) => r.auth === auth('dav-secret-1'));
await ops.evaluate(async () => {
  const { webdavConfig } = await chrome.storage.local.get('webdavConfig');
  if (webdavConfig.appPassword.data) webdavConfig.appPassword.data = btoa('x'.repeat(40));
  await chrome.storage.local.set({ webdavConfig });
});
const damaged = await whenUnreadable();
const backTwice = await connectVault('dav-secret-1');
vaultSeen.length = 0;
await syncNow();
await waitFor('the upload that follows to end the error', async () => !(await localState(ops)).syncLastError);
record('S20h with the key gone or the data damaged, the page asks to connect again and nothing is sent',
  saysReconnect(noKey) && noKey.keys === 0 && saysReconnect(damaged), JSON.stringify({ noKey, damaged }));
record('S20i connecting again works', backAgain?.ok === true && worksAgain && backTwice?.ok === true &&
  vaultSeen.length > 0 && vaultSeen.every((r) => r.auth === auth('dav-secret-1')) && !(await localState(ops)).syncLastError,
  `after a lost key=${worksAgain} after damage=${vaultSeen.length > 0}`);

// A cloud sign-in that is renewed: neither the old nor the new token shows.
await setState(ops, { local: { url: TARGET, syncProvider: 'dropbox', oauthTokens: { dropbox: PLAIN_TOKENS.dropbox } } });
await worker().evaluate(() => {
  self.__realFetch = self.fetch;
  self.__bearer = [];
  self.TabSetGoSync.config.dropboxClientId = 'test';
  self.fetch = async (address, init) => {
    if (address.includes('oauth2/token')) return new Response(JSON.stringify({ access_token: 'access-secret-2', expires_in: 14400 }));
    self.__bearer.push(init.headers.Authorization);
    return new Response('{}', { status: address.includes('download') ? 409 : 200 });
  };
});
await syncNow();
raw = await rawLocal();
await restartWorker();
const renewed = await readSecret('dropbox');
const rawRestarted = await rawLocal();
// the restart took the stand-ins with it; what it had sent is gone, the token is not
record('S20m a renewed cloud token is not readable in storage.local, also after a worker restart',
  showsSecret(raw).length === 0 && showsSecret(rawRestarted).length === 0 &&
    renewed?.accessToken === 'access-secret-2' && renewed?.refreshToken === 'refresh-secret-1',
  `shown=${showsSecret(raw).join() || 'none'} after restart=${showsSecret(rawRestarted).join() || 'none'} readable by the engine=${!!renewed}`);

// Browser sync on, with a WebDAV password and tokens stored too, and an edit.
await setState(ops, { local: { ...plainLocal, syncProvider: 'browser', syncOptions: true } });
await ops.evaluate(() => chrome.storage.local.set({ theme: 'dark' }));
await waitFor('the edit to reach storage.sync', async () => (await readStorage(ops)).sync.syncDoc?.settings?.theme === 'dark');
const everywhere = {
  'storage.sync': JSON.stringify((await readStorage(ops)).sync),
  'the synced file': vaultSeen.map((r) => r.body).join('\n') + vaultFile,
  'the console': consoleLines.join('\n'),
};
const leaks = Object.entries(everywhere).filter(([, text]) => showsSecret(text).length > 0).map(([where]) => where);
record('S20j no secret reaches storage.sync, the synced file or the console',
  leaks.length === 0 && consoleLines.length > 0 && vaultFile !== null, `leaks=${leaks.join() || 'none'} console lines=${consoleLines.length}`);
await setState(ops, { local: { url: TARGET, syncProvider: 'off' } });
vaultDav.close();

// --- Scenario 14: the cloud sign-in's browser API is there
const redirectUrl = await worker().evaluate(() =>
  (chrome.identity ? chrome.identity.getRedirectURL('dropbox') : 'no chrome.identity'));
record('S14 chrome.identity answers with the sign-in redirect address',
  redirectUrl === `https://${extId}.chromiumapp.org/dropbox`, redirectUrl);

// --- Scenario 15: "Open in a new window" needs no optional right
await setState(ops, { local: { url: '', syncOptions: false } });
apps = await openAppsPage();
await waitFor('the Apps page to render', () => apps.evaluate(() => !document.querySelector('[ng-cloak]')));
// The apps list needs the management right, which headless Chromium cannot
// grant, so the row renders the page's own app tile for a made-up app.
await apps.evaluate((appLaunchUrl) => {
  angular.element(document.body).injector().invoke(['$compile', '$rootScope', ($compile, $rootScope) => {
    const scope = $rootScope.$new();
    scope.app = { id: 'x', name: 'Example', type: 'hosted_app', appLaunchUrl, icons: [] };
    scope.permissions = {};
    const tile = $compile('<div id="tile"><chrome-app app="app" permissions="permissions"></chrome-app></div>')(scope);
    angular.element(document.body).append(tile);
    scope.$digest();
  }]);
}, `chrome-extension://${extId}/changes.txt`);
await waitFor('the app tile to render', () => apps.$('#tile [chrome-new-tab]'));
const rights = await ops.evaluate(() => chrome.permissions.getAll());
const windowLink = await apps.$('#tile [chrome-new-window]');
let windows = null;
if (windowLink) {
  const opened = context.waitForEvent('page', { timeout: HANG_MS }).catch(() => { hung('the new window'); return null; });
  await windowLink.evaluate((el) => el.click()); // the links show on hover only
  const page = await opened;
  windows = await ops.evaluate(() => chrome.windows.getAll({ populate: true }).then((all) => all.map((w) => w.tabs.length)));
  if (page) await page.close();
}
const optional = await ops.evaluate(() => chrome.runtime.getManifest().optional_permissions);
record('S15 "Open in a new window" works without the tabs right',
  !!windows && windows.length === 2 && windows.includes(1) &&
    !rights.permissions.includes('tabs') && !optional.includes('tabs'),
  `link=${!!windowLink} tabs per window=${JSON.stringify(windows)} optional=${optional.join()}`);
await apps.close();

// --- Scenario 24: redirect.js starts the Apps page whenever its answer comes.
// Angular can only be started once the page has been read to its end, and
// storage may answer before that. `how` forces the order for redirect.js's own
// read (the one that asks for 'tab.selected'); every other read is the real one.
// The page's controller asks for the granted permissions once per start.
async function appsPageWhen(how, answer) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([how, answer]) => {
    const get = chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get = (keys, cb) => {
      if (!Array.isArray(keys) || !keys.includes('tab.selected')) return get(keys, cb);
      window.__asked = document.readyState;
      if (how === 'throws') throw new Error('storage is not there');
      if (how === 'first') return cb(answer);
      return addEventListener('load', () => setTimeout(() => cb(answer), 0));
    };
    const getAll = chrome.permissions.getAll.bind(chrome.permissions);
    window.__starts = 0;
    chrome.permissions.getAll = (cb) => { window.__starts++; return getAll(cb); };
    chrome.tabs.getCurrent = () => { window.__redirectAt = document.readyState; };
  }, [how, answer]);
  await page.goto(appsPage);
  // Past the load event and one timer turn, so the last of the three orders has
  // been through it too; starting Angular is one synchronous step.
  await page.evaluate(() => new Promise((r) => setTimeout(() => setTimeout(r, 0), 0)));
  const seen = await page.evaluate(() => ({
    asked: window.__asked, starts: window.__starts, redirectAt: window.__redirectAt,
    rendered: !document.querySelector('[ng-cloak]'),
  }));
  await page.close();
  return { ...seen, errors };
}
await setState(ops, { local: { url: '', syncOptions: false } });
const wellStarted = (s) => s.asked === 'loading' && s.rendered && s.starts === 1 && s.errors.length === 0;
const answeredFirst = await appsPageWhen('first', { url: '' });
record('S24a the Apps page renders, once, when storage answers before the page is read to its end',
  wellStarted(answeredFirst), JSON.stringify(answeredFirst));
const thrown = await appsPageWhen('throws');
record('S24b the Apps page renders, once, when asking storage fails at once', wellStarted(thrown), JSON.stringify(thrown));
const answeredLast = await appsPageWhen('last', { url: '' });
record('S24c the Apps page renders, once, when storage answers after the page has loaded',
  wellStarted(answeredLast), JSON.stringify(answeredLast));
const filledFirst = await appsPageWhen('first', { url: 'https://example.com/', 'always-tab-update': true });
record('S24d a filled address is followed at once, without waiting for the page',
  filledFirst.redirectAt === 'loading' && filledFirst.starts === 0, JSON.stringify(filledFirst));

// --- Scenario 26: an answer that comes after the page has loaded, and is no
// answer. tabs.get of a tab that isn't there calls back with
// chrome.runtime.lastError set, which is what a failed read looks like.
async function appsPageAfter(kind) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.addInitScript((kind) => {
    const local = chrome.storage.local.get.bind(chrome.storage.local);
    const fails = (cb) => chrome.tabs.get(2147483646, () => { cb(undefined); window.__done = true; });
    const says = (cb, items) => { try { cb(items); } finally { window.__done = true; } };
    const loaded = (work) => addEventListener('load', () => setTimeout(work, 0));
    chrome.storage.local.get = (keys, cb) => {
      if (!Array.isArray(keys) || !keys.includes('tab.selected')) return local(keys, cb);
      if (kind === 'local fails') return loaded(() => fails(cb));
      if (kind === 'local bad') return loaded(() => says(cb, { url: 5 })); // no text: following it throws
      if (kind === 'start fails') {
        return loaded(() => {
          window.__calls = 0;
          angular.resumeBootstrap = () => { window.__calls++; throw new Error('Angular did not start'); };
          says(cb, { url: '' });
        });
      }
      return cb({}); // the address is not there: storage.sync is asked
    };
    chrome.storage.sync.get = (keys, cb) => loaded(() => (kind === 'sync fails' ? fails(cb) : says(cb, { url: 5 })));
    const getAll = chrome.permissions.getAll.bind(chrome.permissions);
    window.__starts = 0;
    chrome.permissions.getAll = (cb) => { window.__starts++; return getAll(cb); };
  }, kind);
  await page.goto(appsPage);
  await waitFor(`the late answer (${kind})`, () => page.evaluate(() => window.__done === true));
  const seen = await page.evaluate(() => ({
    rendered: !document.querySelector('[ng-cloak]'), starts: window.__starts, calls: window.__calls,
  }));
  await page.close();
  return { ...seen, errors };
}
const once26 = (s) => s.rendered && s.starts === 1;
const localFails = await appsPageAfter('local fails');
record('S26a a late error of storage.local ends on the Apps page', once26(localFails) && localFails.errors.length === 0, JSON.stringify(localFails));
const localBad = await appsPageAfter('local bad');
record("S26b an error in handling storage.local's answer ends on the Apps page and shows on the console",
  once26(localBad) && localBad.errors.length === 1, JSON.stringify(localBad));
const syncBad = await appsPageAfter('sync bad');
record("S26c an error in handling storage.sync's answer ends on the Apps page and shows on the console",
  once26(syncBad) && syncBad.errors.length === 1, JSON.stringify(syncBad));
const syncFails = await appsPageAfter('sync fails');
record('S26d a late error of storage.sync ends on the Apps page, as before', once26(syncFails), JSON.stringify(syncFails));
const startFails = await appsPageAfter('start fails');
record("S26e an error in Angular's own start is not hidden and starts nothing twice",
  startFails.calls === 1 && startFails.errors.length === 1 && startFails.errors[0].includes('Angular did not start'), JSON.stringify(startFails));

// --- Scenario 16: the welcome page asks for nothing that isn't there
const welcome = await context.newPage();
await welcome.goto(`chrome-extension://${extId}/welcome.html`);
const missing = await welcome.evaluate(async () => {
  const names = preloadImages.map((name) => 'images/screenshots/' + name);
  const found = await Promise.all(names.map((name) => fetch(name).then((r) => r.ok, () => false)));
  return names.filter((_, i) => !found[i]);
});
record('S16a every picture the welcome page preloads is in the package', missing.length === 0, `missing=${missing.join() || 'none'}`);
const extensionsTab = context.waitForEvent('page', { timeout: HANG_MS }).catch(() => { hung('the extensions tab'); return null; });
await welcome.evaluate(() => [...document.querySelectorAll('#faq_page a')].find((a) => a.textContent.includes('chrome://extensions')).click());
const extensionsPage = await extensionsTab;
const asksFor = await welcome.evaluate(() =>
  [...document.querySelectorAll('#faq_page a[href^="chrome:"]')].map((a) => a.getAttribute('href')));
record('S16b the FAQ link opens the extensions page by its own address',
  !!extensionsPage && asksFor.length > 0 && asksFor.every((href) => /^chrome:\/\/extensions\/?$/.test(href)),
  `links=${asksFor.join()} opened=${extensionsPage && extensionsPage.url()}`);
if (extensionsPage) await extensionsPage.close();
await welcome.close();

await context.close();

// --- Scenario 17: a real update. Loading a copy of the extension with a raised
// version over the older one makes Chromium fire onInstalled with reason
// "update". (--load-extension can't: it reports "install" at every start.)
const work = mkdtempSync(join(tmpdir(), 'tabsetgo-e2e-'));
const copy = join(work, 'extension');
for (const item of ['manifest.json', 'main.html', 'options.html', 'welcome.html', 'changes.txt', 'css', 'fonts', 'images', 'js']) {
  cpSync(join(EXT_PATH, item), join(copy, item), { recursive: true });
}
const shipped = JSON.parse(readFileSync(join(copy, 'manifest.json'), 'utf8'));
let second;
let cdp;
async function openSecond() {
  second = await chromium.launchPersistentContext(join(work, 'profile'), {
    channel: 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
  });
  second.setDefaultTimeout(HANG_MS);
  second.setDefaultNavigationTimeout(HANG_MS);
  cdp = await second.browser().newBrowserCDPSession();
}
await openSecond();
async function loadVersion(version, extraRights = []) {
  writeFileSync(join(copy, 'manifest.json'),
    JSON.stringify({ ...shipped, version, permissions: [...shipped.permissions, ...extraRights] }));
  return (await cdp.send('Extensions.loadUnpacked', { path: copy })).id;
}
// Extension pages close when their extension is updated, so each step opens
// its own. changes.txt runs no script; options.html is only for its storage.
async function inExtension(id, fn, arg) {
  const page = await second.newPage();
  await waitFor('the extension to open a page', () => page.goto(`chrome-extension://${id}/changes.txt`).then(() => true));
  try { return await page.evaluate(fn, arg); } finally { await page.close(); }
}
const stored = (id) => inExtension(id, async () => ({
  local: await chrome.storage.local.get(null),
  sync: await chrome.storage.sync.get(null),
}));

// 4.1.0 with `tabs` granted, as a person of that version may have it.
const copyId = await loadVersion('4.1.0', ['tabs']);
await waitFor('the install-time initial settings of the copy',
  () => inExtension(copyId, () => chrome.storage.local.get('usingStorageApi').then((i) => i.usingStorageApi === true)));

// S11b: this machine is new; the person's WebDAV file has their address, saved
// long before this install.
const fileAuth = []; // the Authorization header of each request
const files = createServer((req, res) => {
  fileAuth.push(req.headers.authorization);
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method === 'PUT') { remoteFile = Buffer.concat(chunks).toString('utf8'); res.statusCode = 201; res.end(); }
    else { res.statusCode = remoteFile ? 200 : 404; res.end(remoteFile || ''); }
  });
});
let remoteFile = JSON.stringify({
  version: 1, updatedAt: 1000, settings: { url: 'https://mine.example/' }, stamps: { url: 1000 },
});
await new Promise((r) => files.listen(0, '127.0.0.1', r));
const fileConfig = { baseUrl: `http://127.0.0.1:${files.address().port}/sync`, username: 'u', appPassword: 'update-secret-9' };
const connected = await inExtension(copyId, (opts) =>
  chrome.runtime.sendMessage({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }), fileConfig);
let state = await stored(copyId);
record('S11b a new machine takes the address from its sync provider',
  connected?.ok === true && state.local.url === 'https://mine.example/' &&
    JSON.parse(remoteFile).settings.url === 'https://mine.example/',
  `local.url=${JSON.stringify(state.local.url)} remote.url=${JSON.stringify(JSON.parse(remoteFile).settings.url)}`);

// The update handler ends by writing lastInstall, after anything else it
// writes: to local while sync is off, to sync while browser sync is on.
async function updateTo(version, seed, area) {
  await inExtension(copyId, async (seed) => {
    // sync first and with the mirror off, so that it stays out of local
    await chrome.storage.local.set({ syncOptions: false, syncProvider: 'off' });
    await chrome.storage.sync.clear();
    await chrome.storage.sync.set(seed.sync);
    await chrome.storage.local.clear();
    await chrome.storage.local.set(seed.local);
  }, seed);
  await loadVersion(version);
  await waitFor(`the update to ${version} to be handled (${area}.lastInstall)`, async () => {
    const at = (await stored(copyId))[area].lastInstall;
    return !!at && at !== 5;
  });
  return stored(copyId);
}
// What browser sync leaves behind for good once it was ever on.
const LEFTOVER = {
  url: 'https://old.example/', syncOptions: true, lastInstall: 5,
  syncDoc: { version: 1, updatedAt: 1, settings: { url: 'https://old.example/' }, stamps: { url: 1 } },
};

state = await updateTo('4.1.0.1', {
  sync: { ...LEFTOVER, ...OLD_APPS },
  local: { url: 'https://mine.example/', syncOptions: false, syncProvider: 'off', lastInstall: 5, usingStorageApi: true },
}, 'local');
record('S17a an update keeps the address, whatever an old browser sync left behind',
  state.local.url === 'https://mine.example/', `local.url=${JSON.stringify(state.local.url)}`);
record('S17b an update leaves sync off',
  state.local.syncProvider === 'off' && state.local.syncOptions === false,
  `provider=${state.local.syncProvider} syncOptions=${state.local.syncOptions}`);
const rightsAfter = await inExtension(copyId, () => chrome.permissions.getAll());
record('S17c an update drops a tabs right granted before, and the extension still runs',
  !rightsAfter.permissions.includes('tabs') && !shipped.optional_permissions.includes('tabs'),
  `rights=${rightsAfter.permissions.join()}`);

// The Apps settings: the page shows them after the update, from local.
await inExtension(copyId, () => chrome.storage.local.set({ url: '' }));
apps = await second.newPage();
await apps.goto(`chrome-extension://${copyId}/main.html`);
await appsShow(apps, 'the settings from before the update', 7, 6);
await apps.close();
state = await stored(copyId);
record('S17d an update keeps the Apps settings, now in local',
  sameApps(state.local, OLD_APPS), `local=${JSON.stringify(pick(state.local))}`);

state = await updateTo('4.1.0.2', {
  sync: LEFTOVER,
  local: {
    url: 'https://mine.example/', syncOptions: false, syncProvider: 'webdav', webdavConfig: fileConfig,
    lastInstall: 5, usingStorageApi: true,
  },
}, 'local');
fileAuth.length = 0;
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
state = await stored(copyId);
const basic = (user, password) => 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
record('S17e an update keeps the WebDAV provider, its sign-in and the address',
  state.local.syncProvider === 'webdav' && state.local.syncOptions === false &&
    state.local.webdavConfig?.baseUrl === fileConfig.baseUrl && state.local.webdavConfig?.username === 'u' &&
    fileAuth.length > 0 && fileAuth.every((a) => a === basic('u', 'update-secret-9')) &&
    !state.local.syncLastError && state.local.url === 'https://mine.example/',
  `provider=${state.local.syncProvider} syncOptions=${state.local.syncOptions} local.url=${JSON.stringify(state.local.url)}`);

await waitFor('the plain password to be replaced', async () =>
  !JSON.stringify((await stored(copyId)).local).includes('update-secret-9'));
state = await stored(copyId);
record('S20k after an update from a plain password, storage.local no longer shows it',
  !JSON.stringify(state).includes('update-secret-9') && !!state.local.webdavConfig?.appPassword,
  `webdavConfig=${JSON.stringify(state.local.webdavConfig)}`);

// A private window has the same storage.local but an IndexedDB of its own, so
// it finds no key there. It must not take the key for lost, nor make one.
const extensions = await second.newPage();
await extensions.goto('chrome://extensions');
await extensions.evaluate(async (id) => {
  await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
  await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: id, incognitoAccess: true });
}, copyId);
await waitFor('the extension to be allowed in private windows',
  () => inExtension(copyId, () => chrome.extension.isAllowedIncognitoAccess()));
const sealedBefore = (await stored(copyId)).local.webdavConfig;
await inExtension(copyId, (url) => { chrome.windows.create({ incognito: true, url }); }, `chrome-extension://${copyId}/options.html`);
const privatePage = await waitFor('the private window', async () => second.pages().find((p) => p.url().endsWith('/options.html')));
await waitFor('the private options page to answer', () => privatePage.evaluate(() =>
  !!document.querySelector('.sync-connection')?.textContent));
const inPrivate = await privatePage.evaluate(async () => ({
  incognito: chrome.extension.inIncognitoContext,
  text: document.querySelector('.sync-connection').textContent,
  now: await chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }),
  databases: (await indexedDB.databases()).map((d) => d.name),
}));
await privatePage.close();
await extensions.close();
fileAuth.length = 0;
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
state = await stored(copyId);
record('S20l a private window neither makes a key nor calls the stored sign-in lost',
  inPrivate.incognito === true && /private window/i.test(inPrivate.text) &&
    !inPrivate.databases.includes('tabsetgo-secrets') &&
    JSON.stringify(state.local.webdavConfig) === JSON.stringify(sealedBefore) && !state.local.syncLastError &&
    fileAuth.length > 0 && fileAuth.every((a) => a === basic('u', 'update-secret-9')),
  `private: ${JSON.stringify(inPrivate)} error=${state.local.syncLastError}`);

// S23: what is set up there would change the normal windows' sync, so the
// worker refuses it, and the page says so where the controls would be.
const NORMAL_WINDOW = 'Sync is set up in a normal window.';
const openOptions = async (incognito) => {
  if (incognito) await inExtension(copyId, (url) => { chrome.windows.create({ incognito: true, url }); }, `chrome-extension://${copyId}/options.html`);
  else await (await second.newPage()).goto(`chrome-extension://${copyId}/options.html`);
  const page = await waitFor(`the options page (private: ${incognito})`, async () => second.pages().find((p) => p.url().endsWith('/options.html')));
  await optionsReady(page);
  return page;
};
const syncCard = (page) => page.evaluate((sentence) => {
  const visible = (e) => e.offsetParent !== null;
  const cards = [...document.querySelectorAll('.setting-card')].filter((c) =>
    visible(c) && c.querySelector('h3')?.textContent === 'Sync across devices');
  return {
    incognito: chrome.extension.inIncognitoContext,
    cards: cards.length,
    says: cards.some((c) => c.innerText.includes(sentence)),
    controls: cards.flatMap((c) => [...c.querySelectorAll('input, button')]).filter(visible).map((e) => e.title || e.value || e.type),
  };
}, NORMAL_WINDOW);
const normalPage = await openOptions(false);
const cardNormal = await syncCard(normalPage);
await normalPage.close();
const beforePrivate = await stored(copyId);
const privateAgain = await openOptions(true);
const cardPrivate = await syncCard(privateAgain);
record('S23a in a private window the options page shows one sentence instead of the sync controls',
  cardPrivate.incognito === true && cardPrivate.cards === 1 && cardPrivate.says && cardPrivate.controls.length === 0 &&
    cardNormal.incognito === false && cardNormal.cards === 1 && !cardNormal.says && ['off', 'webdav', 'Sync now', 'Disconnect WebDAV'].every((c) => cardNormal.controls.includes(c)),
  `private=${JSON.stringify(cardPrivate)} normal=${JSON.stringify(cardNormal)}`);
const refusals = await privateAgain.evaluate(async (opts) => {
  const ask = (msg) => chrome.runtime.sendMessage(msg);
  return {
    'set-provider': await ask({ type: 'tabsetgo-sync-set-provider', id: 'off' }),
    connect: await ask({ type: 'tabsetgo-sync-connect', id: 'webdav', opts }),
    disconnect: await ask({ type: 'tabsetgo-sync-disconnect', id: 'webdav' }),
  };
}, fileConfig);
await privateAgain.close();
state = await stored(copyId);
const setUp = (s) => JSON.stringify([s.local.syncProvider, s.local.syncOptions, s.local.webdavConfig, s.local.syncFirstExchange]);
record('S23b the worker of a private window refuses to choose, connect or disconnect, and changes nothing',
  Object.values(refusals).every((r) => r.ok === false && r.error === NORMAL_WINDOW) &&
    setUp(state) === setUp(beforePrivate) && state.local.syncProvider === 'webdav' && !!state.local.webdavConfig,
  `${JSON.stringify(refusals)} unchanged=${setUp(state) === setUp(beforePrivate)}`);

// S25: a private window has a worker of its own beside the normal one, and both
// hear every change of the shared storage. Only the normal one may stamp, pull
// and push. `answered` waits until the private worker is through with the
// changes it has heard so far: it handles them in turn with its messages, and
// what a change sets off there is two storage calls deep.
const byPrivate = await openOptions(true);
const askPrivate = (msg) => byPrivate.evaluate((msg) => chrome.runtime.sendMessage(msg), msg);
const answered = async () => { for (let i = 0; i < 3; i++) await askPrivate({ type: 'tabsetgo-sync-status' }); };
// Both workers stopped, as the browser does with idle ones.
async function stopWorkers() {
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos
    .filter((i) => i.type === 'service_worker' && i.url.includes(copyId));
  for (const target of await targets()) await cdp.send('Target.closeTarget', { targetId: target.targetId });
  await waitFor('both workers to stop', async () => (await targets()).length === 0);
}
const inFile = () => JSON.parse(remoteFile);
const FAR = 9999999990000;

remoteFile = JSON.stringify(remoteDoc('https://remote.example/', FAR));
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
await answered();
state = await stored(copyId);
record('S25a what the normal worker pulls keeps its change time while a private window is open',
  state.local.url === 'https://remote.example/' && state.local.syncStamps.url === FAR,
  `local.url=${JSON.stringify(state.local.url)} stamp=${state.local.syncStamps.url}`);

// Changed in the private options page, with both workers asleep.
await inExtension(copyId, () => chrome.storage.local.set({ syncStamps: { url: 1000 } }));
remoteFile = JSON.stringify(remoteDoc('https://remote.example/', 1000));
await byPrivate.evaluate(() => {
  window.__stamps = [];
  chrome.storage.onChanged.addListener((c, ns) => { if (ns === 'local' && c.syncStamps) window.__stamps.push(c.syncStamps.newValue.url); });
});
await stopWorkers();
const editedFrom = Date.now();
await byPrivate.fill('input[name="url"]', 'https://private-edit.example/');
await byPrivate.click('button[title="Save"]');
await waitFor('the address changed in the private window to reach the file', async () => inFile().settings.url === 'https://private-edit.example/');
await answered();
state = await stored(copyId);
const stampsSeen = [...new Set(await byPrivate.evaluate(() => window.__stamps))];
record('S25b an address changed in a private window is stamped once and sent by the normal worker',
  state.local.syncStamps.url >= editedFrom && inFile().stamps.url === state.local.syncStamps.url && stampsSeen.length === 1,
  `stamps written=${stampsSeen.length} in the file=${inFile().stamps.url === state.local.syncStamps.url}`);

// An import there of the very address this machine has: no value changes, but
// an import wins everywhere, so its time must reach the file all the same. The
// normal worker is awake: one that starts would sync anyway.
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-status' }));
const beforeImport = inFile().stamps.url;
const imported = await askPrivate({
  type: 'tabsetgo-sync-import',
  doc: { version: 1, updatedAt: 1, settings: { url: 'https://private-edit.example/' }, stamps: { url: 1 } },
});
await waitFor('the import to reach the file with a new time', async () => inFile().stamps.url > beforeImport);
state = await stored(copyId);
record('S25c an import in a private window wins everywhere, also where the value was the same',
  imported?.ok === true && inFile().stamps.url > beforeImport && inFile().settings.url === 'https://private-edit.example/' &&
    state.local.syncStamps.url === inFile().stamps.url,
  `reply=${JSON.stringify(imported)} newer in the file=${inFile().stamps.url > beforeImport}`);

// The same import over a value whose time is ahead of the clock here.
const ahead = Date.now() + 3600_000;
remoteFile = JSON.stringify(remoteDoc('https://ahead.example/', ahead));
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
const tookAhead = (await stored(copyId)).local;
await askPrivate({
  type: 'tabsetgo-sync-import',
  doc: { version: 1, updatedAt: 1, settings: { url: 'https://private-edit.example/' }, stamps: { url: 1 } },
});
await waitFor("the normal worker to stamp the import", async () => (await stored(copyId)).local.syncStamps.url !== ahead);
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
await waitFor('the import to reach the file or to be undone', async () =>
  inFile().settings.url === 'https://private-edit.example/' || (await stored(copyId)).local.url === 'https://ahead.example/');
state = await stored(copyId);
record('S29f an import in a private window over a value with a time ahead of the clock here wins everywhere',
  tookAhead.url === 'https://ahead.example/' && tookAhead.syncStamps.url === ahead &&
    state.local.url === 'https://private-edit.example/' && inFile().settings.url === 'https://private-edit.example/' &&
    inFile().stamps.url === ahead + 1,
  `took=${JSON.stringify(tookAhead.url)} local.url=${JSON.stringify(state.local.url)} file=${JSON.stringify(inFile().settings.url)} steps=${inFile().stamps.url - ahead}`);
// What an import there leaves for the normal worker goes once the times are
// stored, and its going is no edit. One without any synced setting leaves none.
await byPrivate.evaluate(() => {
  window.__marks = [];
  chrome.storage.onChanged.addListener((c, ns) => {
    if (ns !== 'local') return;
    if (c.syncImported) window.__marks.push(c.syncImported.newValue ? `import of ${c.syncImported.newValue.keys.join() || 'nothing'}` : 'gone');
    if (c.syncStamps) window.__marks.push('stamped');
  });
});
const withoutAny = await askPrivate({ type: 'tabsetgo-sync-import', doc: { version: 1, updatedAt: 1, settings: { other: 1 }, stamps: {} } });
await askPrivate({ type: 'tabsetgo-sync-import', doc: { version: 1, updatedAt: 1, settings: { theme: 'dark' }, stamps: {} } });
await waitFor('that import to reach the file', async () => inFile().settings.theme === 'dark');
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-status' }));
const marks = await byPrivate.evaluate(() => window.__marks.join('; '));
state = await stored(copyId);
record('S25f what an import in a private window leaves for the normal worker is removed once it is stamped',
  withoutAny?.ok === true && marks === 'import of theme; stamped; gone' && !('syncImported' in state.local), `${marks}`);
const privateLoad = await loadFile(byPrivate, 'not JSON');
record('S25g a file that is not loaded shows its error in a private window, too',
  privateLoad.error === NOT_SETTINGS && !privateLoad.saved, JSON.stringify(privateLoad));

// S25d below starts from this address.
await inExtension(copyId, () => chrome.storage.local.set({ url: 'https://private-edit.example/' }));

// Browser sync, which a private window could reach: a newer document lies in
// storage.sync (put there with the mirror off, so that nobody was told).
await inExtension(copyId, async (sync) => {
  await chrome.storage.local.set({ syncProvider: 'off', syncOptions: false, syncFirstExchange: false });
  await chrome.storage.sync.clear();
  await chrome.storage.sync.set(sync);
}, { url: 'https://account.example/', syncOptions: true, syncDoc: remoteDoc('https://account.example/', FAR) });
await answered();
await inExtension(copyId, () => chrome.storage.local.set({ syncProvider: 'browser', syncOptions: true }));
const nowThere = await askPrivate({ type: 'tabsetgo-sync-now' });
await answered();
const afterPrivate = await stored(copyId);
await inExtension(copyId, () => chrome.runtime.sendMessage({ type: 'tabsetgo-sync-now' }));
state = await stored(copyId);
record('S25d the private worker pulls nothing and does not say it did; the normal one does',
  nowThere?.ok === false && afterPrivate.local.url === 'https://private-edit.example/' &&
    state.local.url === 'https://account.example/' && state.local.syncStamps.url === FAR,
  `reply=${JSON.stringify(nowThere)} after it=${JSON.stringify(afterPrivate.local.url)} after the normal one=${JSON.stringify(state.local.url)}`);

// Just updated from 4.0: only the old flag is there. The private page's status
// is right, but the stored provider is the normal worker's to write.
await inExtension(copyId, async () => {
  await chrome.storage.local.set({ syncOptions: true });
  await chrome.storage.local.remove('syncProvider');
});
const privateStatus = await askPrivate({ type: 'tabsetgo-sync-status' });
state = await stored(copyId);
record('S25e the private worker tells the provider right and stores none',
  privateStatus?.provider === 'browser' && !('syncProvider' in state.local),
  `status=${privateStatus?.provider} stored=${JSON.stringify(state.local.syncProvider)}`);
await byPrivate.close();

state = await updateTo('4.1.0.3', {
  sync: { ...LEFTOVER, url: 'https://mine.example/', syncDoc: undefined },
  local: { url: 'https://mine.example/', syncOptions: true, syncProvider: 'browser', lastInstall: 5, usingStorageApi: true },
}, 'sync');
record('S17f an update keeps browser sync on for a person who has it on',
  state.local.syncProvider === 'browser' && state.local.syncOptions === true && state.local.url === 'https://mine.example/',
  `provider=${state.local.syncProvider} syncOptions=${state.local.syncOptions} local.url=${JSON.stringify(state.local.url)}`);

// S18b, S18c: a machine that has nothing yet, while the browser account holds
// Browser sync from another one. Loaded into a new start of the browser, the
// copy is a fresh install; its storage.sync is still there, as the browser's
// own sync would have brought it. The raw url is older than the one in the
// sync document, so a restore that stamped it "now" would push it over that.
async function freshInstall(sync) {
  await inExtension(copyId, async (sync) => {
    await chrome.storage.local.set({ syncOptions: false, syncProvider: 'off', url: 'https://gone.example/' });
    await chrome.storage.sync.clear();
    await chrome.storage.sync.set(sync);
    await chrome.storage.local.clear();
  }, sync);
  // Clearing a synced key arms the engine's push, whose first step stores
  // 'off' again. Once that is there the engine is idle, and stays so when
  // the rest, which holds no synced key, is cleared too.
  await waitFor('the engine to go idle before the reinstall', async () => (await stored(copyId)).local.syncProvider === 'off');
  await inExtension(copyId, () => chrome.storage.local.clear());
  const left = Object.keys((await stored(copyId)).local);
  if (left.length) throw new Error(`precondition failed: storage.local still has ${left}`);
  await second.close();
  await openSecond();
  await loadVersion(shipped.version);
  await waitFor('the fresh install to be handled (local.lastInstall)', async () => !!(await stored(copyId)).local.lastInstall);
}
await freshInstall({
  url: 'https://older.example/', syncOptions: true, lastInstall: 5,
  syncDoc: { version: 1, updatedAt: 1000, settings: { url: 'https://newer.example/' }, stamps: { url: 1000 } },
});
await waitFor('the address from the browser account', async () => !!(await stored(copyId)).local.url);
const picker = await second.newPage();
await picker.goto(`chrome-extension://${copyId}/options.html`);
await optionsReady(picker);
const picked = await picker.evaluate(() => document.querySelector('.provider-list input:checked')?.value);
await picker.close();
state = await stored(copyId);
record('S18b a fresh install that takes over Browser sync shows it as picked',
  picked === 'browser' && state.local.syncProvider === 'browser' && state.local.syncOptions === true,
  `picker=${picked} provider=${state.local.syncProvider} syncOptions=${state.local.syncOptions}`);
// An edit here must reach the account (that is what picked means), and the push
// that carries it must not carry an older address with it.
await inExtension(copyId, () => chrome.storage.local.set({ 'always-tab-update': true }));
await waitFor("the new machine's edit to reach the browser account",
  async () => (await stored(copyId)).sync.syncDoc?.settings?.['always-tab-update'] === true);
state = await stored(copyId);
record("S18c a fresh install does not replace the other machine's newer address",
  state.local.url === 'https://newer.example/' && state.sync.syncDoc.settings.url === 'https://newer.example/' &&
    state.sync.syncDoc.settings['always-tab-update'] === true,
  `local.url=${JSON.stringify(state.local.url)} sync.url=${JSON.stringify(state.sync.syncDoc.settings.url)} edit=${state.sync.syncDoc.settings['always-tab-update']}`);

await second.close();
files.close();
rmSync(work, { recursive: true, force: true });

const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

/*global chrome,importScripts*/
'use strict';
importScripts(
    'sync/doc.js',
    'sync/providers.js',
    'sync/config.js',
    'sync/secrets.js',
    'sync/oauth.js',
    'sync/providers/browser.js',
    'sync/providers/folder.js',
    'sync/providers/webdav.js',
    'sync/providers/dropbox.js',
    'sync/providers/onedrive.js',
    'sync/providers/gdrive.js',
    'sync/providers/fake.js',
    'sync/engine.js'
);
var slice = Array.prototype.slice;
var manifest = chrome.runtime.getManifest();
var allOptions = ["usingStorageApi", "url", "syncOptions", "lastInstall", "showWelcome", "upgrade_3.1", "always-tab-update"];

function log(){
    var args = slice.call(arguments);
    var msg = args.shift();
    msg = "(%s) " + msg;
    args.unshift(manifest.version);
    args.unshift(msg);

    console.log.apply(console, args);
}

function init() {
    log("background.js: init()");
}

// Pre-storage-API versions persisted syncOptions as a string; normalize so
// the strict boolean checks behave. Idempotent, runs at every worker start.
async function normalizeLegacyOptions() {
    if (self.TabSetGoSync.secrets.inPrivateWindow()) return; // the normal worker's to write
    var items = await chrome.storage.local.get('syncOptions');
    if (typeof items.syncOptions === 'string') {
        await chrome.storage.local.set({ 'syncOptions': items.syncOptions === 'true' });
    }
}

async function saveInitial() {
    log("background.js: Initial setup.");
    var options = {};
    var arr = await chrome.storage.local.get('syncOptions');
    if (Object.keys(arr).length) {
        log('Found existing options in storage');
        // storage.local.get resolves to a plain object; passing it through
        // JSON.parse threw a SyntaxError and aborted initial setup entirely.
        options = arr;
    }

    // by default, initial installs won't sync options
    options["syncOptions"] = false;
    options["usingStorageApi"] = true;
    options["showWelcome"] = true;

    // No url is written: an absent url already shows the built-in apps page,
    // while "" means the person chose that page (redirect.js heals the first
    // and never the second). A stamped "" from here would also win over the
    // address in a sync provider this machine is connected to later.

    options["lastInstall"] = +new Date();

    log("trying to save these options", options);
    save(options, "local");
}

// When installed, show welcome page
chrome.runtime.onInstalled.addListener(function (details) {

    var current = +new Date();
    var sixMonths = 15894000000; // milliseconds = 6.04 months.

    if (details.reason === "chrome_update") {
        return void 0;
    } else if (details.reason === "install" || details.reason === "update") {
        return retrieve(allOptions, "local", function (localQuery) {
            return retrieve(allOptions, "sync", function (query) {
                var canShowWelcome = true;
                log("Pulled sync options:", query);

                if((0+query.lastInstall) > 1){
                    var installed = parseInt(query.lastInstall, 10);

                    // 500s buffer between install and running listener should be safe
                    var listener5sBuffer = Math.abs(installed - current);
                    var listener5sBufferCheck = (listener5sBuffer > 500000);

                    // we must wait at least 6 months to show welcome page again
                    var installDiff = (current - installed);
                    var sixMonthCheck = (installDiff > sixMonths);

                    canShowWelcome =  listener5sBufferCheck && sixMonthCheck;

                    log(
                        'Can we show welcome by checks?(%s), ' +
                        'Installed: %d, %d ms between last install and listener, ' +
                        '%d ms since last install',
                        canShowWelcome, installed, listener5sBuffer, installDiff);
                }

                if (localQuery.showWelcome == false || query.showWelcome == false) {
                    log("User doesn't ever want to see the welcome page. canShowWelcome=false");
                    canShowWelcome = false;
                }

                var options = {};

                // A fresh install restores what browser sync brought from
                // another machine. An update never does: this machine has its
                // own settings by then, and sync.syncOptions stays true for
                // good once browser sync was ever on, so restoring here put an
                // old address back and turned sync on again.
                if (details.reason === "install" && query["syncOptions"]) {
                    log("restoring browser sync");
                    allOptions.forEach(function (elem) {
                        // the engine's first pull brings the synced settings
                        if (self.TabSetGoSync.doc.SETTINGS_KEYS.indexOf(elem) === -1) {
                            options[elem] = query[elem];
                        }
                    });

                    options["lastInstall"] = current;
                    self.TabSetGoSync.engine.restoreBrowserSync(options);
                } else if(details.reason === "install") {
                    // User hasn't previously installed, save defaults
                    log("saving initial setup (not syncing)");
                    saveInitial();
                }

                // be sure to save when we last installed (or updated)
                save({ "lastInstall": +new Date() }, "sync");

                log("Try to show welcome on %s: %s (should only show on install)", details.reason, canShowWelcome);
                // on initial install, or every 6 months, show Welcome Page
                if (canShowWelcome && details.reason === "install") {
                    log("background.js: showing welcome page");
                    return chrome.tabs.create({"url": "welcome.html" });
                }
            });
        });
    }
});

chrome.storage.onChanged.addListener(function (changes, namespace) {
    // With a private window open, the worker of the normal windows does this;
    // it hears the same change.
    if (self.TabSetGoSync.secrets.inPrivateWindow()) return;
    retrieve(["syncOptions", "syncProvider"], "local", function (items) {
        // sync is opt-in: mirror incoming sync changes only when enabled.
        // (The old loose-equality check let boolean false through, so other
        // machines could clobber local settings with sync turned off.)
        // The provider counts too: 4.1.0 could leave the flag on with another
        // one, or none, in use. A machine just updated from 4.0 has only the
        // flag until the engine has stored its provider.
        var syncEnabled = (items.syncOptions === true || items.syncOptions === "true") &&
            (items.syncProvider === undefined || items.syncProvider === "browser");
        if (!syncEnabled || namespace !== "sync") return;

        // A machine with 4.1 or later sends a document with the change times of
        // its settings. Then the engine decides which are newer; copied as they
        // are, an older address would replace a newer one. A 4.0 machine sends
        // only the plain keys, which are copied as ever.
        var doc = changes.syncDoc && changes.syncDoc.newValue;
        var hasTimes = !!doc && doc.version === 1;

        // The document itself is the engine's to read, from storage.sync.
        var saveObj = {};
        for (var key in changes) {
            if (changes.hasOwnProperty(key) && key !== "syncDoc" &&
                !(hasTimes && self.TabSetGoSync.doc.SETTINGS_KEYS.indexOf(key) !== -1)) {
                var change = changes[key];
                log('background.js: "%s|%s" changed. "%s" -> "%s"',
                    namespace,
                    key,
                    change.oldValue,
                    change.newValue);

                saveObj[key] = change.newValue;
            }
        }
        if(Object.keys(saveObj).length > 0) {
            log("Saving sync values locally");
            save(saveObj, "local");
        }
        if (hasTimes) {
            self.TabSetGoSync.engine.pullArrived();
        }
    });
});

function save(items, area) {
    chrome.storage.local.get(["syncOptions"], function (localQuery) {
        var syncEnabled = localQuery.syncOptions === true || localQuery.syncOptions === "true";
        if (!syncEnabled) {
            // if user doesn't want to sync, we'll always save to local
            area = "local";
        }

        log("Saving the following items to " + area + ":", items);
        chrome.storage[area].set(items);
    });
}

function retrieve(items, area, cb) {
    if ("function" !== typeof cb) {
        cb = function (items) {
            log("items:", items);
        };
    }

    chrome.storage[area].get(items, cb);
}

init();
normalizeLegacyOptions();
self.TabSetGoSync.engine.init();

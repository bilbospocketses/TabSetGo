/*global self,chrome */
// Sync engine. Runs in the MV3 service worker. storage.local stays the
// source of truth; the active provider is an opt-in roaming backup. The new
// tab redirect path never touches this code.
//
// With a private window open there are two workers on one storage.local. Only
// the one of the normal windows decides: it hears every change, a private
// window's too, and is woken for it. The private one stamps, pulls and pushes
// nothing; either would take the other's writes for edits by the person.
(function () {
    'use strict';
    var NS = self.TabSetGoSync = self.TabSetGoSync || {};
    var KEYS = NS.doc.SETTINGS_KEYS;

    var applying = {};      // key -> the engine's own writes not heard yet, see markApplying()
    var edited = {};        // key -> an edit whose time may not be stored yet, see timeOf()
    var pushTimer = null;
    var requests = {};      // provider id -> AbortController for what it has under way
    var leaving = {};       // the same, already aborted, while its disconnect runs
    var choices = 0;        // counts the choices of a provider
    var isPrivate = NS.secrets.inPrivateWindow;

    // Everything a provider sends carries its signal. While a disconnect runs,
    // the signal stays aborted, so nothing can start in between either.
    function signalFor(id) {
        if (leaving[id]) {
            return leaving[id].signal;
        }
        if (!requests[id]) {
            requests[id] = new AbortController();
        }
        return requests[id].signal;
    }

    // End what a provider has under way. What starts later gets a new signal.
    function cutOff(id) {
        if (requests[id]) {
            requests[id].abort(new Error('Sync was changed in the meantime.'));
            delete requests[id];
        }
    }

    // Whatever reads the provider and then writes it runs here, one at a time.
    // Otherwise a step that had read "no provider yet" could write its 'off'
    // over a provider that was stored in between.
    var providerWork = Promise.resolve();
    function oneAtATime(work) {
        var run = providerWork.then(work);
        providerWork = run.catch(function () {});
        return run;
    }

    // The legacy opt-in flag maps onto the browser provider; every other
    // provider (or none) keeps syncOptions false so the 4.0.x background
    // mirror and install-time restore stay strictly scoped to browser sync.
    // Always re-reads storage (no memo): storage can be cleared while the
    // worker is alive, and the check is one cheap read.
    function ensureMigrated() {
        return oneAtATime(migrate);
    }

    function isOn(syncOptions) {
        return syncOptions === true || syncOptions === 'true';
    }

    // The provider these items mean, also before migrate() has stored it.
    function providerIn(items) {
        return items.syncProvider === undefined
            ? (isOn(items.syncOptions) ? 'browser' : 'off')
            : items.syncProvider;
    }

    function migrate() {
        if (isPrivate()) {
            // its queue is not the normal worker's, so it could write over a
            // choice that one is just storing
            return Promise.resolve();
        }
        return chrome.storage.local.get(['syncProvider', 'syncOptions']).then(function (items) {
            var updates = {};
            var enabled = isOn(items.syncOptions);
            if (typeof items.syncOptions === 'string') {
                // pre-storage-API versions persisted the flag as a string
                updates.syncOptions = enabled;
            }
            if (items.syncProvider === undefined) {
                updates.syncProvider = providerIn(items);
            } else if (enabled && items.syncProvider !== 'browser') {
                // 4.1.0 left this behind on a fresh install: the page said
                // "Off" while the background mirror ran. The page is right.
                updates.syncOptions = false;
            }
            if (Object.keys(updates).length) {
                return chrome.storage.local.set(updates);
            }
        });
    }

    function activeProvider() {
        return ensureMigrated().then(function () {
            return chrome.storage.local.get(['syncProvider']);
        }).then(function (items) {
            var id = items.syncProvider;
            if (!id || id === 'off') {
                return null;
            }
            var provider = NS.providers.get(id);
            if (!provider) {
                return null;
            }
            return provider.isAvailable().then(function (avail) {
                return avail.ok ? provider : null;
            });
        });
    }

    function currentDoc() {
        return chrome.storage.local.get(KEYS.concat(['syncStamps'])).then(function (items) {
            var settings = {};
            KEYS.forEach(function (k) {
                if (items[k] !== undefined) {
                    settings[k] = items[k];
                }
            });
            var stamps = {};
            KEYS.forEach(function (k) {
                stamps[k] = timeOf(k, items.syncStamps);
            });
            return NS.doc.build(settings, stamps);
        });
    }

    // The moment `at`, or just after `time` if this machine's clock is behind.
    // The value that is replaced may carry the time of a machine whose clock is
    // ahead; stamped with less, the new one would be undone by the next pull.
    function laterThan(time, at) {
        return Math.max(at, time + 1);
    }

    // The change time of a key: the stored one, or that of an edit which may
    // not be stored yet. The edit's own is settled once, by whoever needs it
    // first, and is the same for every pull, push and stamp after that. Worked
    // out anew each time it would go on rising, and be pushed for ever.
    function timeOf(k, stored) {
        var time = (stored && stored[k]) || 0;
        var edit = edited[k];
        if (!edit) {
            return time;
        }
        if (edit.time === undefined) {
            edit.time = laterThan(Math.max(time, edit.after), edit.at);
        }
        return Math.max(time, edit.time);
    }

    function recordError(e) {
        return chrome.storage.local.set({
            'syncLastError': String((e && e.message) || e)
        });
    }

    // Runs `work(provider, signal)` with the active provider, if there is one,
    // and records an error. What fails because the person disconnected in the
    // middle of it is no error.
    function withActiveProvider(work) {
        if (isPrivate()) {
            return Promise.resolve();
        }
        var choice = choices;
        return activeProvider().then(function (provider) {
            if (choice !== choices) {
                // Another provider, or Off, was chosen while this one was
                // looked up. It has no signal yet that could have been cut.
                return withActiveProvider(work);
            }
            if (!provider) {
                return;
            }
            var signal = signalFor(provider.id);
            return Promise.resolve().then(function () {
                signal.throwIfAborted();
                return work(provider, signal);
            }).catch(function (e) {
                return chrome.storage.local.get(['syncProvider']).then(function (items) {
                    if (!signal.aborted && items.syncProvider === provider.id) {
                        return store(signal, { 'syncLastError': String((e && e.message) || e) });
                    }
                }).catch(function (late) {
                    if (!signal.aborted) {
                        throw late;
                    }
                });
            });
        }).catch(recordError);
    }

    // Everything a run stores about its provider goes through here. A choice
    // cuts the signals first and then waits for its turn in the same queue, so
    // a run either writes before the choice is stored, or not at all.
    function store(signal, items) {
        return oneAtATime(function () {
            signal.throwIfAborted();
            return chrome.storage.local.set(items);
        });
    }

    // Set when a provider is turned on, cleared by the first exchange with it
    // that works to its end: a merge, or an upload where there was no file.
    // Until then nothing is pushed over what is there, because that exchange
    // decides which side's address counts.
    function isFirstExchange() {
        return chrome.storage.local.get(['syncFirstExchange']).then(function (items) {
            return items.syncFirstExchange === true;
        });
    }

    function push(provider, signal) {
        return currentDoc().then(function (doc) {
            signal.throwIfAborted();
            return provider.push(doc, signal);
        }).then(function () {
            return store(signal, {
                'syncLastPush': Date.now(),
                'syncLastError': null,
                'syncFirstExchange': false
            });
        });
    }

    function pushNow() {
        return withActiveProvider(function (provider, signal) {
            return isFirstExchange().then(function (first) {
                return first ? pull(provider, signal) : push(provider, signal);
            });
        });
    }

    function schedulePush() {
        if (pushTimer) {
            clearTimeout(pushTimer);
        }
        pushTimer = setTimeout(function () {
            pushTimer = null;
            pushNow();
        }, 2000);
    }

    // The engine tells its own writes from edits by their value, not by the
    // moment: an edit made right after one is an edit. Each write answers for
    // one change and comes off the list when that is heard, so going back to a
    // value the engine has just written is an edit too. A write that changes
    // nothing is never heard; its timer takes it off, and only it.
    function markApplying(items) {
        KEYS.forEach(function (k) {
            if (items[k] === undefined) {
                return;
            }
            var write = { 'value': JSON.stringify(items[k]) };
            (applying[k] = applying[k] || []).push(write);
            setTimeout(function () { takeOff(k, write); }, 1000);
        });
    }

    function takeOff(k, write) {
        var at = applying[k].indexOf(write);
        if (at !== -1) {
            applying[k].splice(at, 1);
        }
    }

    // Whether this change is one of the engine's own writes. Asking takes the
    // write off the list, so ask once for each key and change.
    function takeOwnWrite(k, change) {
        var value = JSON.stringify(change.newValue);
        var write = (applying[k] || []).find(function (w) { return w.value === value; });
        if (write) {
            takeOff(k, write);
        }
        return !!write;
    }

    function pull(provider, signal, arrived) {
        return provider.pull(signal).then(function (remote) {
            // Read, but not yet through: a server can answer this and refuse
            // the upload. An older error goes when no upload is needed, or
            // once push() has worked.
            var done = store(signal, { 'syncLastPull': Date.now() });
            if (!remote) {
                // Nothing remote yet: seed it with our state. If that fails,
                // the next exchange is still the first one.
                return done.then(function () {
                    return push(provider, signal);
                });
            }
            return done.then(function () {
                // Read, merge and write in one turn of the queue. An edit's
                // stamp and an import take their turns there too, so that none
                // writes over what another has stored in between.
                return oneAtATime(function () {
                    return Promise.all([currentDoc(), isFirstExchange()]).then(function (both) {
                        signal.throwIfAborted();
                        var m = NS.doc.merge(both[0], remote, both[1], arrived);
                        markApplying(m.applyLocal);
                        return chrome.storage.local.set(Object.assign({}, m.applyLocal, {
                            'syncStamps': m.stamps,
                            'syncFirstExchange': false
                        }, m.pushNeeded ? {} : { 'syncLastError': null })).then(function () { return m.pushNeeded; });
                    });
                });
            }).then(function (pushNeeded) {
                if (pushNeeded) {
                    schedulePush();
                }
            });
        });
    }

    function pullNow() {
        return withActiveProvider(function (provider, signal) {
            return pull(provider, signal);
        });
    }

    // storage.sync has got a new sync document. Our own push shows up here too;
    // the merge then finds nothing to take and nothing to push.
    function pullArrived() {
        return withActiveProvider(function (provider, signal) {
            if (provider.id === 'browser') {
                return pull(provider, signal, true);
            }
        });
    }

    // Import deliberately wins everywhere: imported keys get a time later than
    // the one they replace.
    function importDoc(doc) {
        if (!doc || doc.version !== 1 || !doc.settings) {
            var e = new Error('not a TabSetGo settings file');
            e.kind = 'not settings';
            return Promise.reject(e);
        }
        if (isPrivate()) {
            // Leave the stamps and the push to the normal worker. A value that
            // is the same as before makes no change it could hear, so it is
            // told which keys were imported, and removes that when it is done.
            var given = {};
            KEYS.forEach(function (k) {
                if (doc.settings[k] !== undefined) {
                    given[k] = doc.settings[k];
                }
            });
            var keys = Object.keys(given);
            if (keys.length) {
                given.syncImported = { 'at': Date.now(), 'keys': keys };
            }
            return chrome.storage.local.set(given);
        }
        return oneAtATime(function () {
            return chrome.storage.local.get(['syncStamps']).then(function (items) {
                var stamps = items.syncStamps || {};
                var toSet = {};
                KEYS.forEach(function (k) {
                    if (doc.settings[k] !== undefined) {
                        toSet[k] = doc.settings[k];
                        stamps[k] = laterThan(timeOf(k, stamps), Date.now());
                    }
                });
                markApplying(toSet);
                toSet.syncStamps = stamps;
                return chrome.storage.local.set(toSet);
            });
        }).then(schedulePush);
    }

    function setProvider(id) {
        var valid = id === 'off' || !!NS.providers.get(id);
        if (!valid) {
            return Promise.reject(new Error('unknown provider: ' + id));
        }
        // Before the choice is stored, and in one go with taking its place in
        // the queue: end every run, a Connect to another provider included. The
        // same provider's older runs end too; they may belong to another server.
        choices++;
        Object.keys(requests).forEach(cutOff);
        return oneAtATime(function () {
            return chrome.storage.local.set({
                'syncProvider': id,
                'syncOptions': id === 'browser',
                'syncFirstExchange': id !== 'off'
            });
        }).then(function () {
            if (id !== 'off') {
                return pullNow();
            }
        });
    }

    // A fresh install, and the browser account has Browser sync from another
    // machine: turn it on here too, so that the options page shows what runs.
    // `extra` is stored along with it. The synced settings are not among them:
    // the pull brings those with their own change times, while a plain write
    // would stamp them "now" and win over a newer value of the other machine.
    function restoreBrowserSync(extra) {
        return oneAtATime(function () {
            return chrome.storage.local.get(['syncProvider']).then(function (items) {
                if (items.syncProvider && items.syncProvider !== 'off') {
                    return;     // already connected to something: leave it
                }
                return chrome.storage.local.set(Object.assign({}, extra, {
                    'syncProvider': 'browser',
                    'syncOptions': true,
                    'syncFirstExchange': true
                }));
            });
        }).then(pullNow);
    }

    // Connect stores the sign-in, then turns the provider on, unless the person
    // disconnected it or chose something else in the meantime.
    function connect(id, opts) {
        var provider = NS.providers.get(id);
        if (!provider) {
            return Promise.reject(new Error('unknown provider: ' + id));
        }
        // A Connect clicked again replaces one still under way.
        cutOff(id);
        var signal = signalFor(id);
        return provider.connect(opts, signal).then(function () {
            signal.throwIfAborted();
            return setProvider(id);
        });
    }

    // Forget what a provider has stored on this machine, whether it is the
    // active one or not: a WebDAV password outlives a change of provider. Only
    // the active provider's disconnect turns sync off. Its requests under way
    // are cut off, and once this resolves it sends nothing more.
    function disconnect(id) {
        var provider = NS.providers.get(id);
        if (!provider) {
            return Promise.reject(new Error('unknown provider: ' + id));
        }
        choices++;
        cutOff(id);
        var gate = leaving[id] = new AbortController();
        gate.abort(new Error('Sync was changed in the meantime.'));
        return oneAtATime(function () {
            return migrate().then(function () {
                return chrome.storage.local.get(['syncProvider']);
            }).then(function (items) {
                if (items.syncProvider === id) {
                    return chrome.storage.local.set({
                        'syncProvider': 'off',
                        'syncOptions': false,
                        'syncFirstExchange': false,
                        'syncLastPush': null,
                        'syncLastPull': null,
                        'syncLastError': null
                    });
                }
            });
        }).then(function () {
            return provider.disconnect();
        }).finally(function () {
            if (leaving[id] === gate) {
                delete leaving[id];
            }
        });
    }

    // The providers that have something stored on this machine to remove. One
    // that can't tell must not hide the others.
    function storedConnections() {
        return Promise.all(NS.providers.list().map(function (p) {
            var stored = p.stored ? p.stored().catch(function () { return false; }) : Promise.resolve(false);
            return stored.then(function (yes) {
                return yes ? { 'id': p.id, 'label': p.label } : null;
            });
        })).then(function (list) {
            return list.filter(Boolean);
        });
    }

    function status() {
        return ensureMigrated().then(function () {
            return Promise.all([
                chrome.storage.local.get(['syncProvider', 'syncOptions', 'syncLastPush', 'syncLastPull', 'syncLastError']),
                storedConnections()
            ]);
        }).then(function (results) {
            var items = results[0];
            var id = providerIn(items) || 'off';
            var provider = id === 'off' ? null : NS.providers.get(id);
            var base = {
                'provider': id,
                'lastPush': items.syncLastPush || null,
                'lastPull': items.syncLastPull || null,
                'lastError': items.syncLastError || null,
                'stored': results[1]
            };
            if (!provider) {
                return base;
            }
            return provider.status().catch(function (e) {
                return { 'connected': false, 'detail': String((e && e.message) || e) };
            }).then(function (s) {
                base.detail = s.detail;
                base.connected = s.connected;
                return base;
            });
        });
    }

    // What an import in a private window has told this worker is of no more use
    // once the times are stored. A later import's stays until its own are. The
    // removal is heard, too, but names no key, so nothing follows from it.
    function forgetImport(told) {
        return chrome.storage.local.get(['syncImported']).then(function (items) {
            if (JSON.stringify(items.syncImported) === JSON.stringify(told)) {
                return chrome.storage.local.remove('syncImported');
            }
        }).catch(function () {
            // left there, it does nothing; the next import replaces it
        });
    }

    chrome.storage.onChanged.addListener(function (changes, ns) {
        if (ns !== 'local' || isPrivate()) {
            return;
        }
        var imported = (changes.syncImported && changes.syncImported.newValue) || { 'keys': [] };
        var touched = KEYS.filter(function (k) {
            var isEdit = !!changes[k] && !takeOwnWrite(k, changes[k]);
            return isEdit || imported.keys.indexOf(k) !== -1;
        });
        if (!touched.length) {
            return;
        }
        // From here on the edit counts, also for a pull or push whose turn comes
        // before its time is stored. `after`: an earlier edit that isn't stored
        // yet may have been pushed already.
        var edits = {};
        touched.forEach(function (k) {
            edits[k] = edited[k] = { 'at': Date.now(), 'after': (edited[k] && edited[k].time) || 0 };
        });
        oneAtATime(function () {
            return chrome.storage.local.get(['syncStamps']).then(function (items) {
                var stamps = items.syncStamps || {};
                touched.forEach(function (k) { stamps[k] = timeOf(k, stamps); });
                return chrome.storage.local.set({ 'syncStamps': stamps });
            });
        }).then(function () {
            touched.forEach(function (k) {
                if (edited[k] === edits[k]) {
                    delete edited[k];
                }
            });
            if (imported.keys.length) {
                return forgetImport(imported);
            }
        }, function () {
            // The time could not be stored. Then `edited` is all that knows of
            // the edit, so the entry stays: the next push sends it and the next
            // merge stores it. After that it changes nothing, since a stored
            // time as late or later counts instead.
        }).then(schedulePush);
    });

    // What a private window's worker refuses. The first three would change the
    // provider and the sign-ins, which the normal windows use too; the last
    // would claim a sync that did not happen. (The options page has the same
    // sentence in place of the controls.)
    var NORMAL_ONLY = ['tabsetgo-sync-set-provider', 'tabsetgo-sync-connect', 'tabsetgo-sync-disconnect',
        'tabsetgo-sync-now'];

    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
        if (!msg || typeof msg.type !== 'string') {
            return false;
        }
        if (NORMAL_ONLY.indexOf(msg.type) !== -1 && isPrivate()) {
            sendResponse({ 'ok': false, 'error': 'Sync is set up in a normal window.' });
            return false;
        }
        if (msg.type === 'tabsetgo-sync-now') {
            pullNow().then(function () { sendResponse({ 'ok': true }); },
                function (e) { sendResponse({ 'ok': false, 'error': String(e) }); });
            return true;
        }
        if (msg.type === 'tabsetgo-sync-status') {
            status().then(sendResponse, function (e) { sendResponse({ 'error': String(e) }); });
            return true;
        }
        if (msg.type === 'tabsetgo-sync-set-provider') {
            setProvider(msg.id).then(function () { sendResponse({ 'ok': true }); },
                function (e) { sendResponse({ 'ok': false, 'error': String(e) }); });
            return true;
        }
        if (msg.type === 'tabsetgo-sync-import') {
            importDoc(msg.doc).then(function () { sendResponse({ 'ok': true }); },
                function (e) { sendResponse({ 'ok': false, 'error': String(e), 'kind': e && e.kind }); });
            return true;
        }
        if (msg.type === 'tabsetgo-sync-connect') {
            connect(msg.id, msg.opts).then(function () { sendResponse({ 'ok': true }); },
                function (e) { sendResponse({ 'ok': false, 'error': String((e && e.message) || e) }); });
            return true;
        }
        if (msg.type === 'tabsetgo-sync-list') {
            var visible = NS.providers.list().filter(function (p) { return p.id !== 'fake'; });
            Promise.all(visible.map(function (p) {
                return p.isAvailable().then(function (a) {
                    return { 'id': p.id, 'ok': a.ok, 'reason': a.reason || null };
                });
            })).then(function (list) { sendResponse({ 'providers': list }); },
                function (e) { sendResponse({ 'error': String(e) }); });
            return true;
        }
        if (msg.type === 'tabsetgo-sync-disconnect') {
            disconnect(msg.id).then(function () { sendResponse({ 'ok': true }); },
                function (e) { sendResponse({ 'ok': false, 'error': String((e && e.message) || e) }); });
            return true;
        }
        return false;
    });

    if (!isPrivate()) {
        chrome.alarms.create('tabsetgo-sync', { 'periodInMinutes': 15 });
    }
    chrome.alarms.onAlarm.addListener(function (alarm) {
        if (alarm.name === 'tabsetgo-sync') {
            pullNow();
        }
    });

    NS.engine = {
        'init': function () {
            // sign-ins stored by 4.1.0 and before, whatever provider is on
            NS.secrets.takeOverAll();
            return ensureMigrated().then(pullNow);
        },
        'pullNow': pullNow,
        'pullArrived': pullArrived,
        'pushNow': pushNow,
        'importDoc': importDoc,
        'setProvider': setProvider,
        'restoreBrowserSync': restoreBrowserSync,
        'status': status
    };
})();

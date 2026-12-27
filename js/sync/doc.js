/*global self */
// Sync document helpers. Loaded via importScripts into the service worker.
(function () {
    'use strict';
    var NS = self.TabSetGoSync = self.TabSetGoSync || {};

    var SETTINGS_KEYS = ['url', 'always-tab-update', 'theme'];

    function build(settings, stamps) {
        var doc = { 'version': 1, 'updatedAt': 0, 'settings': {}, 'stamps': {} };
        SETTINGS_KEYS.forEach(function (k) {
            if (settings[k] !== undefined) {
                doc.settings[k] = settings[k];
            }
            doc.stamps[k] = stamps[k] || 0;
            if (doc.stamps[k] > doc.updatedAt) {
                doc.updatedAt = doc.stamps[k];
            }
        });
        return doc;
    }

    // Per-key last-writer-wins. A remote value always fills a key that local
    // doesn't have at all (same self-heal intent as the new tab page's
    // read-time sync fallback).
    //
    // Equal times with different values must not leave each machine with its
    // own, or they write over each other at every pull:
    // - Both 0, as on two machines updated from 4.0: nobody knows which is
    //   later, and the remote value is taken.
    // - Any other time: the local value stays and becomes the later one, so the
    //   other machine takes it. It may be an edit that was never stamped.
    // Two remote sides can't settle it and leave the local value as it is: the
    // first exchange with a provider, and a document made of the plain keys of
    // a 4.0 machine (`remote.plain`), whose times are not known at all.
    //
    // `first` is the first exchange with a provider. There a filled address
    // wins over an empty one, whichever side has it and whatever the stamps
    // say: an empty one may be no more than "never set here", and taking it
    // would wipe the address on every machine.
    //
    // `arrived` is a document another machine has just sent through Browser
    // sync. There every tie takes the remote value: an answer would arrive at
    // the other one at once, and the two could go on without end.
    function merge(local, remote, first, arrived) {
        var applyLocal = {};
        var stamps = {};
        var pushNeeded = false;

        SETTINGS_KEYS.forEach(function (k) {
            var ls = (local.stamps && local.stamps[k]) || 0;
            var rs = (remote.stamps && remote.stamps[k]) || 0;
            var lv = local.settings ? local.settings[k] : undefined;
            var rv = remote.settings ? remote.settings[k] : undefined;

            if (first && k === 'url' && rv !== undefined && !lv !== !rv) {
                if (rv) {
                    applyLocal[k] = rv;
                    stamps[k] = rs;
                } else {
                    // later than the empty one, so that machines which have
                    // taken that one get the address back
                    stamps[k] = Math.max(ls, rs + 1);
                    pushNeeded = true;
                }
                return;
            }

            var tie = rs === ls && rv !== undefined && lv !== undefined && rv !== lv &&
                !first && !remote.plain;
            if (tie && !arrived && ls > 0) {
                stamps[k] = Math.max(Date.now(), ls + 1);
                pushNeeded = true;
                return;
            }

            var takeRemote = tie ||
                (rv !== undefined && rs > ls) ||
                (rv !== undefined && lv === undefined);

            if (takeRemote) {
                stamps[k] = rs > ls ? rs : ls;
                if (rv !== lv) {
                    applyLocal[k] = rv;
                }
            } else {
                stamps[k] = ls;
                if (lv !== undefined && (rs < ls || rv !== lv)) {
                    pushNeeded = true;
                }
            }
        });

        return { 'applyLocal': applyLocal, 'stamps': stamps, 'pushNeeded': pushNeeded };
    }

    NS.doc = {
        'SETTINGS_KEYS': SETTINGS_KEYS,
        'build': build,
        'merge': merge
    };
})();

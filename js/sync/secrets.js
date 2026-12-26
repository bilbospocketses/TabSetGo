/*global self,chrome,crypto,indexedDB,btoa,atob */
// The one place that encrypts and decrypts the sign-ins of the sync providers:
// the WebDAV app password and the cloud tokens. Everything that reads or
// writes one goes through read(), write() and remove().
//
// They stay in storage.local, encrypted with AES-GCM (256 bit, a fresh random
// IV for each write). The key is made in the browser, can't be exported by a
// script, and lies in IndexedDB. Key and data are in the same browser profile:
// this keeps a sign-in out of plain sight, not from someone who copies the
// whole profile.
(function () {
    'use strict';
    var NS = self.TabSetGoSync = self.TabSetGoSync || {};

    // A database of its own: 'tabsetgo-sync' (the folder handle) is opened with
    // a fixed version from the options page too.
    var DB = 'tabsetgo-secrets';
    var STORE = 'keys';
    var KEY = 'sign-ins';

    // A private window shares storage.local with the normal ones but has an
    // IndexedDB of its own, which is empty. It must not take that for a lost
    // key, nor make a key that the normal windows don't have.
    function inPrivateWindow() {
        return !!(chrome.extension && chrome.extension.inIncognitoContext);
    }

    function failure(message, kind) {
        var e = new Error(message);
        e.kind = kind;
        return e;
    }

    // The sign-in can't be decrypted any more, now or later.
    function lost() {
        return failure('The stored sign-in can\'t be read any more. Connect again.', 'lost');
    }

    // It can't be read at the moment. Nothing is decided by this.
    function passing() {
        return inPrivateWindow()
            ? failure('Sync sign-ins can\'t be used in a private window.', 'private')
            : failure('The browser\'s storage for the sign-in key didn\'t answer. TabSetGo tries again at the next sync.', 'passing');
    }

    // Run one transaction on the key store; `work` returns the request whose
    // result counts. Every failure here is a passing one: a missing key is not
    // a failure but an empty result.
    function withKeyStore(mode, work) {
        return new Promise(function (resolve, reject) {
            var opening = indexedDB.open(DB, 1);
            opening.onupgradeneeded = function () {
                opening.result.createObjectStore(STORE);
            };
            opening.onerror = function () { reject(opening.error); };
            opening.onsuccess = function () {
                var db = opening.result;
                var end = function (settle, value) {
                    db.close();
                    settle(value);
                };
                try {
                    // strict: the key must be on the disk before anything
                    // encrypted with it replaces a plain sign-in
                    var tx = db.transaction(STORE, mode, { 'durability': 'strict' });
                    var request = work(tx.objectStore(STORE));
                    tx.oncomplete = function () { end(resolve, request.result); };
                    tx.onabort = function () { end(reject, tx.error); };
                } catch (e) {
                    end(reject, e);
                }
            };
        }).catch(function () {
            throw passing();
        });
    }

    function storedKey() {
        if (inPrivateWindow()) {
            return Promise.reject(passing());
        }
        return withKeyStore('readonly', function (store) { return store.get(KEY); });
    }

    // The key to encrypt with; made if there is none. Two contexts may both
    // find none and both make one. The look and the write are one transaction,
    // and those run one after the other, so the first one stays. What counts is
    // always the key that is stored, never the one just made.
    function keyForSealing() {
        return storedKey().then(function (key) {
            if (key) {
                return key;
            }
            return crypto.subtle.generateKey({ 'name': 'AES-GCM', 'length': 256 }, false, ['encrypt', 'decrypt'])
                .then(function (made) {
                    return withKeyStore('readwrite', function (store) {
                        var look = store.get(KEY);
                        look.onsuccess = function () {
                            if (!look.result) {
                                store.put(made, KEY);
                            }
                        };
                        return look;
                    });
                })
                .then(storedKey)
                .then(function (winner) {
                    if (!winner) {
                        throw passing();
                    }
                    return winner;
                });
        });
    }

    function toBase64(buffer) {
        var bytes = new Uint8Array(buffer);
        var s = '';
        for (var i = 0; i < bytes.length; i++) {
            s += String.fromCharCode(bytes[i]);
        }
        return btoa(s);
    }

    function fromBase64(text) {
        var s = atob(text);
        var bytes = new Uint8Array(s.length);
        for (var i = 0; i < s.length; i++) {
            bytes[i] = s.charCodeAt(i);
        }
        return bytes;
    }

    // The name goes in as additional data, so that one provider's box can't be
    // read as another's.
    function params(name, iv) {
        return { 'name': 'AES-GCM', 'iv': iv, 'additionalData': new TextEncoder().encode(name) };
    }

    function seal(name, value) {
        return keyForSealing().then(function (key) {
            var iv = crypto.getRandomValues(new Uint8Array(12));
            var text = new TextEncoder().encode(JSON.stringify(value));
            return crypto.subtle.encrypt(params(name, iv), key, text).then(function (data) {
                return { 'v': 1, 'iv': toBase64(iv), 'data': toBase64(data) };
            });
        });
    }

    function open(name, box) {
        return storedKey().then(function (key) {
            if (!key) {
                throw lost();
            }
            return Promise.resolve().then(function () {
                return crypto.subtle.decrypt(params(name, fromBase64(box.iv)), key, fromBase64(box.data));
            }).then(function (text) {
                return JSON.parse(new TextDecoder().decode(text));
            }).catch(function () {
                throw lost();
            });
        });
    }

    function isSealed(raw) {
        return !!raw && raw.v === 1 && typeof raw.iv === 'string' && typeof raw.data === 'string';
    }

    // Versions up to 4.1.0 stored the password as a string and the tokens as an
    // object with an accessToken.
    function isPlain(raw) {
        return typeof raw === 'string' || (!!raw && typeof raw.accessToken === 'string');
    }

    // Where a sign-in stands in storage.local: one field of one stored object.
    var TOKENS = 'oauthTokens';
    function placeOf(name) {
        return name === 'webdav'
            ? { 'key': 'webdavConfig', 'field': 'appPassword' }
            : { 'key': TOKENS, 'field': name };
    }

    function rawIn(items, name) {
        var place = placeOf(name);
        return (items[place.key] || {})[place.field];
    }

    function getItems(name) {
        return chrome.storage.local.get([placeOf(name).key]);
    }

    function getRaw(name) {
        return getItems(name).then(function (items) {
            return rawIn(items, name);
        });
    }

    // Reading a stored object and writing it back runs one at a time. Two at
    // once would each put back what the other had changed, a sign-in removed by
    // Disconnect included. Encrypting is done before, outside.
    var lastChange = Promise.resolve();
    function change(name, work) {
        var place = placeOf(name);
        var run = lastChange.then(function () {
            return getItems(name);
        }).then(function (items) {
            var next = work(items);
            if (next === undefined) {
                return;                     // leave it as it is
            }
            if (next === null) {
                return chrome.storage.local.remove(place.key);
            }
            var payload = {};
            payload[place.key] = next;
            return chrome.storage.local.set(payload);
        });
        lastChange = run.catch(function () {});
        return run;
    }

    // Replace a plain sign-in with an encrypted one, in a single write, and
    // only once the encrypted one is known to open. Whatever goes wrong before
    // that leaves the plain one where it is, for the next try.
    function takeOver(name) {
        return getRaw(name).then(function (plain) {
            if (!isPlain(plain)) {
                return;
            }
            var before = JSON.stringify(plain);
            return seal(name, plain).then(function (box) {
                return open(name, box).then(function (opened) {
                    if (JSON.stringify(opened) !== before) {
                        throw passing();
                    }
                    return change(name, function (items) {
                        if (JSON.stringify(rawIn(items, name)) !== before) {
                            return undefined;   // changed or removed meanwhile
                        }
                        var next = Object.assign({}, items[placeOf(name).key]);
                        next[placeOf(name).field] = box;
                        return next;
                    });
                });
            });
        });
    }

    function takeOverAll() {
        return chrome.storage.local.get([TOKENS]).then(function (items) {
            return ['webdav'].concat(Object.keys(items[TOKENS] || {}));
        }).then(function (names) {
            return Promise.all(names.map(function (name) {
                return takeOver(name).catch(function () {});    // the next start or read tries again
            }));
        });
    }

    // The sign-in, or null if none is stored. Rejects with kind 'lost' if it
    // can't be decrypted, with another kind if that can't be told now.
    function read(name) {
        return readWith(name).then(function (found) {
            return found && found.value;
        });
    }

    // The same with what is stored next to it, from one and the same moment:
    // an address and a password read one after the other might belong to two
    // different servers. Resolves to { value, along } or null.
    function readWith(name) {
        return getItems(name).then(function (items) {
            var raw = rawIn(items, name);
            var along = items[placeOf(name).key];
            var found = function (value) { return { 'value': value, 'along': along }; };
            if (raw === undefined || raw === null) {
                return null;
            }
            if (isPlain(raw)) {
                return takeOver(name).catch(function () {}).then(function () { return found(raw); });
            }
            if (!isSealed(raw)) {
                throw lost();
            }
            return open(name, raw).then(found);
        });
    }

    // `along` is stored next to it, unencrypted (the WebDAV address and user
    // name). Nothing is written if the person disconnected in the meantime.
    function write(name, value, signal, along) {
        return seal(name, value).then(function (box) {
            return change(name, function (items) {
                signal.throwIfAborted();
                var place = placeOf(name);
                var next = Object.assign({}, items[place.key], along);
                next[place.field] = box;
                return next;
            });
        });
    }

    function remove(name) {
        return change(name, function (items) {
            var place = placeOf(name);
            var next = Object.assign({}, items[place.key]);
            delete next[place.field];
            return place.key === TOKENS && Object.keys(next).length ? next : null;
        });
    }

    function has(name) {
        return getRaw(name).then(function (raw) {
            return raw !== undefined && raw !== null;
        });
    }

    NS.secrets = {
        'seal': seal,
        'open': open,
        'read': read,
        'readWith': readWith,
        'write': write,
        'remove': remove,
        'has': has,
        'takeOverAll': takeOverAll,
        'inPrivateWindow': inPrivateWindow
    };
})();

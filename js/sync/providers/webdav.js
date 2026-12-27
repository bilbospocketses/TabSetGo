/*global self,chrome,fetch,btoa */
// WebDAV provider: one PUT/GET file on any WebDAV server (Nextcloud,
// ownCloud, Synology, Fastmail, generic). Basic auth with an app password.
// Host permissions exempt extension fetches from CORS, so servers without
// CORS headers work too.
(function () {
    'use strict';
    var NS = self.TabSetGoSync = self.TabSetGoSync || {};
    var FILE = 'tabsetgo-settings.json';

    // All that a request needs. Rejects if the stored password can't be read,
    // so that nothing is ever sent without it.
    function getConfig() {
        return NS.secrets.readWith('webdav').then(function (found) {
            return found && {
                'baseUrl': found.along.baseUrl,
                'username': found.along.username,
                'appPassword': found.value
            };
        });
    }

    function authHeaders(cfg) {
        return { 'Authorization': 'Basic ' + btoa(cfg.username + ':' + cfg.appPassword) };
    }

    function fileUrl(cfg) {
        return cfg.baseUrl.replace(/\/+$/, '') + '/' + FILE;
    }

    // Never from the browser's cache: where a server sends Last-Modified and no
    // caching rule, the browser would go on answering with the copy it has for
    // a tenth of the file's age.
    function get(cfg, signal) {
        return fetch(fileUrl(cfg), {
            'method': 'GET',
            'headers': authHeaders(cfg),
            'cache': 'no-store',
            'signal': signal
        });
    }

    NS.providers.register({
        'id': 'webdav',
        'label': 'WebDAV',

        'isAvailable': function () {
            if (NS.secrets.inPrivateWindow()) {
                return Promise.resolve({ 'ok': false, 'reason': 'not in a private window' });
            }
            return NS.secrets.has('webdav').then(function (yes) {
                return yes ? { 'ok': true } : { 'ok': false, 'reason': 'not configured' };
            });
        },

        'connect': function (opts, signal) {
            if (!opts || !opts.baseUrl) {
                return Promise.reject(new Error('a WebDAV folder URL is required'));
            }
            var cfg = {
                'baseUrl': String(opts.baseUrl).replace(/\/+$/, ''),
                'username': opts.username || '',
                'appPassword': opts.appPassword || ''
            };
            // Probe: 404 is fine (no file yet); auth errors are not.
            return get(cfg, signal)
                .then(function (res) {
                    if (res.status === 401 || res.status === 403) {
                        throw new Error('authentication failed (' + res.status + ')');
                    }
                    if (!res.ok && res.status !== 404) {
                        throw new Error('server responded ' + res.status);
                    }
                    signal.throwIfAborted();
                    return NS.secrets.write('webdav', cfg.appPassword, signal,
                        { 'baseUrl': cfg.baseUrl, 'username': cfg.username });
                });
        },

        'disconnect': function () {
            return NS.secrets.remove('webdav');
        },

        'stored': function () {
            return NS.secrets.has('webdav');
        },

        'pull': function (signal) {
            return getConfig().then(function (cfg) {
                if (!cfg) {
                    return null;
                }
                return get(cfg, signal)
                    .then(function (res) {
                        if (res.status === 404) {
                            return null;
                        }
                        if (!res.ok) {
                            throw new Error('WebDAV GET failed: ' + res.status);
                        }
                        return res.text();
                    }).then(function (text) {
                        // A full server can refuse an upload and leave a file
                        // of 0 bytes, which is no file yet either.
                        return text ? JSON.parse(text) : null;
                    });
            });
        },

        'push': function (doc, signal) {
            return getConfig().then(function (cfg) {
                if (!cfg) {
                    throw new Error('WebDAV is not configured');
                }
                return fetch(fileUrl(cfg), {
                    'method': 'PUT',
                    'headers': Object.assign({ 'Content-Type': 'application/json' }, authHeaders(cfg)),
                    'body': JSON.stringify(doc),
                    'signal': signal
                }).then(function (res) {
                    if (!res.ok) {
                        throw new Error('WebDAV PUT failed: ' + res.status);
                    }
                });
            });
        },

        'status': function () {
            return getConfig().then(function (cfg) {
                return cfg
                    ? { 'connected': true, 'detail': 'Syncing to ' + fileUrl(cfg) }
                    : { 'connected': false, 'detail': 'Enter your server details below.' };
            }, function (e) {
                return {
                    'connected': false,
                    'detail': e.kind === 'lost'
                        ? 'The stored password can\'t be read any more. Enter your server details below and click Connect.'
                        : e.message
                };
            });
        }
    });
})();

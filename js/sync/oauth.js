/*global self,chrome,crypto,fetch,btoa */
// Shared OAuth plumbing: PKCE, launchWebAuthFlow, and the tokens (stored
// encrypted, by secrets.js).
// launchWebAuthFlow is the one identity API that works identically across
// Chromium variants (Chrome, Edge, Brave, Opera) - unlike getAuthToken,
// which is tied to Chrome's Google sign-in.
(function () {
    'use strict';
    var NS = self.TabSetGoSync = self.TabSetGoSync || {};

    function base64url(bytes) {
        var s = '';
        for (var i = 0; i < bytes.length; i++) {
            s += String.fromCharCode(bytes[i]);
        }
        return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function challengeFor(verifier) {
        var data = new TextEncoder().encode(verifier);
        return crypto.subtle.digest('SHA-256', data).then(function (hash) {
            return base64url(new Uint8Array(hash));
        });
    }

    function pkcePair() {
        var raw = new Uint8Array(32);
        crypto.getRandomValues(raw);
        var verifier = base64url(raw);
        return challengeFor(verifier).then(function (challenge) {
            return { 'verifier': verifier, 'challenge': challenge };
        });
    }

    function buildUrl(base, params) {
        var q = Object.keys(params).map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
        }).join('&');
        return base + '?' + q;
    }

    // Runs the browser auth window and returns the raw redirect URL.
    function webAuthFlow(url, interactive) {
        return chrome.identity.launchWebAuthFlow({
            'url': url,
            'interactive': interactive !== false
        });
    }

    function paramsFrom(redirectUrl, fromFragment) {
        var u = new URL(redirectUrl);
        var raw = fromFragment ? u.hash.replace(/^#/, '') : u.search.replace(/^\?/, '');
        var out = {};
        raw.split('&').forEach(function (pair) {
            if (!pair) { return; }
            var kv = pair.split('=');
            out[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || '');
        });
        return out;
    }

    function postForm(url, params, signal) {
        var body = Object.keys(params).map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
        }).join('&');
        return fetch(url, {
            'method': 'POST',
            'headers': { 'Content-Type': 'application/x-www-form-urlencoded' },
            'body': body,
            'signal': signal
        }).then(function (res) {
            return res.json().then(function (json) {
                if (!res.ok) {
                    throw new Error(json.error_description || json.error || ('token endpoint said ' + res.status));
                }
                return json;
            });
        });
    }

    function getTokens(providerId) {
        return NS.secrets.read(providerId);
    }

    function setTokens(providerId, tokens, signal) {
        return NS.secrets.write(providerId, tokens, signal);
    }

    // What a cloud provider's status says once it is set up. A sign-in that
    // can't be decrypted any more counts as none.
    function connection(providerId, connectedDetail) {
        return getTokens(providerId).then(function (tokens) {
            return tokens
                ? { 'connected': true, 'detail': connectedDetail }
                : { 'connected': false, 'detail': 'Use the Connect account button below.' };
        }, function (e) {
            return {
                'connected': false,
                'detail': e.kind === 'lost'
                    ? 'The stored sign-in can\'t be read any more. Use the Connect account button below.'
                    : e.message
            };
        });
    }

    NS.oauth = {
        'base64url': base64url,
        'challengeFor': challengeFor,
        'pkcePair': pkcePair,
        'buildUrl': buildUrl,
        'webAuthFlow': webAuthFlow,
        'paramsFrom': paramsFrom,
        'postForm': postForm,
        'getTokens': getTokens,
        'setTokens': setTokens,
        'connection': connection,
        'redirectUri': function (providerId) {
            return chrome.identity.getRedirectURL(providerId);
        }
    };
})();

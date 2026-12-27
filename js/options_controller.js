(function(angular) {
    'use strict';

    var controllers = angular.module('newTab.controllers');

    controllers.controller('OptionsController', ['$scope', 'Storage', 'Permissions', '$log', 'popularPages', 'internalPages', '$timeout', '$q',
        function ($scope, Storage, Permissions, $log, popularPages, internalPages, $timeout, $q) {
            $scope.selected = 'url';
            $scope.popular = popularPages;
            $scope.internal = internalPages;
            $scope.optional_permissions = Permissions.OPTIONAL;
            $scope.required_permissions = Permissions.REQUIRED;

            // The sync engine (service worker) owns propagation; the options
            // page always reads and writes storage.local and just asks the
            // engine to pull before displaying.
            $scope.folderSupported = (typeof window.showDirectoryPicker === 'function');
            $scope.privateWindow = !!chrome.extension.inIncognitoContext;

            $scope.syncProviders = [
                { id: 'off', label: 'Off', note: 'Settings stay on this machine.', available: true },
                { id: 'browser', label: 'Browser sync', note: 'Roams with your browser account in Chrome only.', available: true },
                { id: 'folder', label: 'Synced folder',
                    note: $scope.folderSupported
                        ? 'A folder inside OneDrive, Google Drive, Dropbox, or anything else that syncs a folder.'
                        : 'Not available in this browser (see note below).',
                    available: $scope.folderSupported },
                { id: 'webdav', label: 'WebDAV', note: 'Nextcloud, ownCloud, Synology, or any WebDAV server.', available: true },
                { id: 'dropbox', label: 'Dropbox', note: 'Coming soon.', available: false },
                { id: 'onedrive', label: 'OneDrive', note: 'Coming soon.', available: false },
                { id: 'gdrive', label: 'Google Drive', note: 'Coming soon.', available: false }
            ];

            function sendSync(message) {
                return $q.when(chrome.runtime.sendMessage(message).catch(function () { return null; }));
            }

            // Three separate lines, so that none hides another: whether the
            // chosen provider is connected, how the last sync went, and which
            // providers have something stored here to remove.
            $scope.storedConnections = [];

            // How the last sync went is asked for from two places. An answer
            // that was asked for before the one on the page is out of date.
            var asked = 0;
            var shown = 0;
            function lastSyncLine() {
                var mine = ++asked;
                return function (lastError, lastPull) {
                    if (mine < shown) {
                        return;
                    }
                    shown = mine;
                    $scope.syncStatusText = lastError ? 'Last sync problem: ' + lastError
                        : lastPull ? 'Last synced ' + new Date(lastPull).toLocaleTimeString()
                        : '';
                };
            }

            function refreshSyncStatus() {
                var show = lastSyncLine();
                return sendSync({ 'type': 'tabsetgo-sync-status' }).then(function (s) {
                    $scope.storedConnections = (s && s.stored) || [];
                    $scope.syncConnectionText = (s && s.detail)
                        ? (s.connected ? '' : 'Not connected. ') + s.detail
                        : '';
                    show(s && s.lastError, s && s.lastPull);
                });
            }

            // An upload ends about two seconds after the sync that asked for
            // it, and only then is it known how that went. Only this line is
            // drawn again: the form may hold what the person is typing.
            chrome.storage.onChanged.addListener(function (changes, area) {
                if (area !== 'local' || !(changes.syncLastPush || changes.syncLastPull || changes.syncLastError)) {
                    return;
                }
                var show = lastSyncLine();
                $q.when(chrome.storage.local.get(['syncLastError', 'syncLastPull'])).then(function (items) {
                    show(items.syncLastError, items.syncLastPull);
                });
            });

            function refreshProviderAvailability() {
                return sendSync({ 'type': 'tabsetgo-sync-list' }).then(function (res) {
                    if (!res || !res.providers) {
                        return;
                    }
                    var byId = {};
                    res.providers.forEach(function (p) { byId[p.id] = p; });
                    $scope.syncProviders.forEach(function (row) {
                        if (row.id === 'dropbox' || row.id === 'onedrive' || row.id === 'gdrive') {
                            var info = byId[row.id];
                            row.available = !!(info && info.ok);
                            row.note = row.available
                                ? 'Connect your account below.'
                                : 'Needs a one-time app registration - see docs/oauth-setup.md in the repo.';
                        }
                    });
                });
            }

            function loadValues() {
                return Storage.getLocal(['syncProvider', 'theme', 'url', 'always-tab-update'])
                    .then(function (result) {
                        $scope.theme = (result.theme === 'light' || result.theme === 'dark') ? result.theme : 'system';
                        $scope.providerChoice = result.syncProvider || 'off';
                        $scope.url = result.url;
                        $scope.alwaysTabUpdate = result['always-tab-update'];
                        $scope.valuesLoaded = true;
                        return refreshSyncStatus();
                    })
                    .then(refreshProviderAvailability);
            }

            function getOptions() {
                return sendSync({ 'type': 'tabsetgo-sync-now' }).then(loadValues);
            }

            function getPermissions() {
                return Permissions.getAll()
                    .then(function (permissions) {
                        $scope.permissions = permissions;
                    });
            }

            $scope.save = function () {
                var options = {
                    // An empty field means the apps page, and storage drops an
                    // undefined value, so it is written as "". Before the
                    // stored url is on the page, leave it as it is.
                    'url': $scope.valuesLoaded ? ($scope.url || '') : $scope.url,
                    'always-tab-update': $scope.alwaysTabUpdate
                };
                // storage.local is the source of truth; the sync engine
                // observes the change and propagates to the active provider.
                var promise = Storage.saveLocal(options);
                promise.then(function () {
                    $scope.show_saved = true;
                    $timeout(function () {
                        $scope.show_saved = false;
                    }, 3500);
                });
            };

            $scope.quickSave = function (url, e) {
                e.preventDefault();
                $scope.url = url;
                $scope.save();
            };

            $scope.cancel = function () {
                return getOptions();
            };

            $scope.changeTheme = function (selected) {
                var theme = (selected === 'light' || selected === 'dark') ? selected : 'system';
                Storage.saveLocal({'theme': theme});
            };

            $scope.changeSyncProvider = function (id) {
                sendSync({ 'type': 'tabsetgo-sync-set-provider', 'id': id })
                    .then(loadValues);
            };

            $scope.syncNow = function () {
                sendSync({ 'type': 'tabsetgo-sync-now' }).then(loadValues);
            };

            $scope.disconnect = function (id) {
                sendSync({ 'type': 'tabsetgo-sync-disconnect', 'id': id }).then(function (res) {
                    return loadValues().then(function () {
                        if (!res || !res.ok) {
                            $scope.syncStatusText = 'Disconnect failed: ' +
                                ((res && res.error) || 'the extension did not answer');
                        }
                    });
                });
            };

            function storeFolderHandle(handle) {
                return new Promise(function (resolve, reject) {
                    var req = indexedDB.open('tabsetgo-sync', 1);
                    req.onupgradeneeded = function () {
                        req.result.createObjectStore('handles');
                    };
                    req.onerror = function () { reject(req.error); };
                    req.onsuccess = function () {
                        var tx = req.result.transaction('handles', 'readwrite');
                        tx.objectStore('handles').put(handle, 'folder');
                        tx.oncomplete = resolve;
                        tx.onerror = function () { reject(tx.error); };
                    };
                });
            }

            $scope.connectFolder = function () {
                // Picker needs a window + user gesture; store the handle where
                // the service worker's folder provider can reach it.
                window.showDirectoryPicker({ 'mode': 'readwrite' })
                    .then(function (handle) {
                        return storeFolderHandle(handle);
                    })
                    .then(function () {
                        return sendSync({ 'type': 'tabsetgo-sync-set-provider', 'id': 'folder' });
                    })
                    .then(function () {
                        loadValues();
                    })
                    .catch(function (e) {
                        if (e && e.name !== 'AbortError') {
                            $log.error('folder selection failed', e);
                        }
                    });
            };

            $scope.connectOAuth = function (id) {
                sendSync({ 'type': 'tabsetgo-sync-connect', 'id': id }).then(function (res) {
                    if (res && res.ok === false) {
                        $scope.syncStatusText = 'Connect failed: ' + res.error;
                        return null;
                    }
                    return loadValues();
                });
            };

            $scope.webdav = { 'baseUrl': '', 'username': '', 'appPassword': '' };

            $scope.connectWebdav = function () {
                sendSync({
                    'type': 'tabsetgo-sync-connect',
                    'id': 'webdav',
                    'opts': {
                        'baseUrl': $scope.webdav.baseUrl,
                        'username': $scope.webdav.username,
                        'appPassword': $scope.webdav.appPassword
                    }
                }).then(function (res) {
                    if (res && res.ok === false) {
                        $scope.syncStatusText = 'WebDAV: ' + res.error;
                        return null;
                    }
                    $scope.webdav.appPassword = '';
                    return loadValues();
                });
            };

            $scope.exportSettings = function () {
                Storage.getLocal(['url', 'always-tab-update', 'theme', 'syncStamps'])
                    .then(function (items) {
                        var settings = {};
                        ['url', 'always-tab-update', 'theme'].forEach(function (k) {
                            if (items[k] !== undefined) {
                                settings[k] = items[k];
                            }
                        });
                        var doc = {
                            'version': 1,
                            'updatedAt': Date.now(),
                            'settings': settings,
                            'stamps': items.syncStamps || {}
                        };
                        var blob = new Blob([JSON.stringify(doc, null, 2)], { 'type': 'application/json' });
                        var a = document.createElement('a');
                        a.href = URL.createObjectURL(blob);
                        a.download = 'tabsetgo-settings.json';
                        document.body.appendChild(a);
                        a.click();
                        document.body.removeChild(a);
                        $timeout(function () { URL.revokeObjectURL(a.href); }, 10000);
                    });
            };

            $scope.importSettingsClick = function () {
                document.getElementById('import-file').click();
            };

            var importInput = document.getElementById('import-file');
            if (importInput) {
                importInput.addEventListener('change', function () {
                    var file = importInput.files && importInput.files[0];
                    if (!file) {
                        return;
                    }
                    $scope.$apply(function () { $scope.importError = ''; });
                    file.text().then(function (text) {
                        var doc;
                        try {
                            doc = JSON.parse(text);
                        } catch (e) {
                            return { 'ok': false, 'kind': 'not settings' };
                        }
                        return chrome.runtime.sendMessage({ 'type': 'tabsetgo-sync-import', 'doc': doc });
                    }).catch(function (e) {
                        $log.error('import failed', e);
                        return null;
                    }).then(function (res) {
                        importInput.value = '';
                        $scope.$apply(function () {
                            if (!res || !res.ok) {
                                $scope.importError = res && res.kind === 'not settings'
                                    ? 'This is not a TabSetGo settings file. Nothing was changed.'
                                    : 'The settings could not be loaded. Please try again.';
                                return;
                            }
                            loadValues();
                            $scope.show_saved = true;
                            $timeout(function () { $scope.show_saved = false; }, 3500);
                        });
                    });
                });
            }

            $scope.changeRedirect = function (selected) {
                Storage.saveLocal({'always-tab-update': selected});
            };

            $scope.grant = function (permission) {
                chrome.permissions.request({
                    permissions: [permission]
                }, function (result) {
                    $scope.$apply(function () {
                        console.log(result);
                    });
                });
            };

            $scope.deny = function (permission) {
                Permissions.revoke(permission);
            };

            $scope.$on('PermissionRemoved', function (evt, changed) {
                if (!angular.isObject($scope.permissions)) {
                    return;
                }
                changed.forEach(function (permission) {
                    $scope.permissions[permission] = false;
                });
                getPermissions();
            });
            $scope.$on('PermissionAdded', function (evt, changed) {
                if (!angular.isObject($scope.permissions)) {
                    return;
                }
                changed.forEach(function (permission) {
                    $scope.permissions[permission] = true;
                });
                getPermissions();
            });

            // Not after the sync below: Disconnect must be there even while a
            // server keeps that sync waiting.
            refreshSyncStatus();
            getOptions();
            getPermissions();
        }
    ]);
})(angular);
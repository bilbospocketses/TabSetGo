/*global chrome,document,window */
(function init(angular) {
    "use strict";

    function redirect(url, items) {
        url = (0 !== url.indexOf("about:") && 0 !== url.indexOf("data:") && -1 === url.indexOf("://")) ? ("http://" + url) : url;
        if (/^http[s]?:/i.test(url) && items["always-tab-update"] !== true) {
            document.location.href = url;
        } else {
            chrome.tabs.getCurrent(function (tab) {
                // a keen user may open the extension's background page and set:
                // chrome.storage.local.set({'tab.selected': false});
                var selected = items["tab.selected"] === undefined ? true : (items["tab.selected"] == "true");
                chrome.tabs.update(tab.id, {
                    "url": url,
                    "highlighted": selected
                });
            });
        }
    }

    // Angular defines resumeBootstrap once the page has been read to its end.
    // An answer from storage can come before that, and this script itself runs
    // before it. Angular's own DOMContentLoaded listener is older than the one
    // here, so it has run by then.
    var started = false;
    function showAppsPage() {
        if (started) {
            return;
        }
        started = true;
        if (angular.resumeBootstrap) {
            angular.resumeBootstrap();
        } else {
            document.addEventListener("DOMContentLoaded", function () {
                angular.resumeBootstrap();
            });
        }
    }

    // The try below doesn't reach into an answer that comes later. An error of
    // Angular's own start is not ours to answer with another start.
    function orAppsPage(work) {
        return function (answer) {
            try {
                work(answer);
            } catch (e) {
                if (started) {
                    throw e;
                }
                console.error(e);
                showAppsPage();
            }
        };
    }

    try {
        chrome.storage.local.get(["url", "tab.selected", "always-tab-update"], orAppsPage(function (items) {
            if (chrome.runtime.lastError || !items) {
                return showAppsPage();
            }

            if (items.url) {
                return redirect(items.url, items);
            }

            // An empty url is a choice: the person cleared the address to get
            // the apps page. Only a url that isn't there at all is a lost one.
            if (items.url !== undefined) {
                return showAppsPage();
            }

            // The local copy of the url can be lost (interrupted writes, missed
            // service worker events, reinstalls) while the synced copy survives.
            // Chrome doesn't fire onChanged for same-value writes, so the
            // background mirror can never repair this state on its own. Fall
            // back to sync and heal local so the next tab takes the fast path. (#235)
            chrome.storage.sync.get(["url", "always-tab-update"], orAppsPage(function (synced) {
                if (chrome.runtime.lastError || !synced || !synced.url) {
                    return showAppsPage();
                }
                var repaired = { "url": synced.url };
                if (synced["always-tab-update"] !== undefined) {
                    repaired["always-tab-update"] = synced["always-tab-update"];
                }
                chrome.storage.local.set(repaired);
                redirect(synced.url, angular.extend({}, items, repaired));
            }));
        }));
    } catch(e){
        // If anything goes wrong with the redirection logic, fail to custom apps page.
        console.error(e);
        showAppsPage();
    }
})(angular);

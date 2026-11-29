/**
 * Injected into an extension's background script.
 *
 * Electron has no `chrome.downloads` and no `chrome.cookies`; download-manager
 * extensions register `chrome.downloads.onCreated` on startup and die on the
 * spot. This shim provides just enough of both APIs, backed by the browser's
 * loopback bridge, so those extensions keep working.
 *
 * `__LUMA_BASE__` is replaced with the bridge URL (which carries the per-run
 * token) when the extension copy is generated.
 */
(function () {
  if (typeof chrome === 'undefined') return;
  var BASE = '__LUMA_BASE__';
  if (!BASE || BASE.indexOf('__LUMA') === 0) return;

  var seq = 0;
  var items = new Map();
  var listeners = { created: [], changed: [], erased: [] };

  function fire(type, item) {
    var list = listeners[type] || [];
    for (var i = 0; i < list.length; i += 1) {
      try {
        list[i](item);
      } catch (error) {
        console.warn('[luma-compat] listener failed', error);
      }
    }
  }

  function poll() {
    fetch(BASE + '/events?since=' + seq, { cache: 'no-store' })
      .then(function (response) { return response.json(); })
      .then(function (data) {
        if (!data || typeof data.seq !== 'number') throw new Error('bad payload');
        seq = data.seq;
        (data.events || []).forEach(function (event) {
          if (!event || !event.item) return;
          items.set(event.item.id, event.item);
          fire(event.type, event.item);
        });
        setTimeout(poll, 250);
      })
      .catch(function () {
        setTimeout(poll, 1500);
      });
  }

  function action(id, verb) {
    return fetch(BASE + '/downloads/' + encodeURIComponent(id) + '/' + verb, { method: 'POST' })
      .then(function (response) {
        if (!response.ok) throw new Error('luma bridge ' + response.status);
      });
  }

  function eventTarget(store) {
    return {
      addListener: function (fn) { if (typeof fn === 'function' && store.indexOf(fn) < 0) store.push(fn); },
      removeListener: function (fn) {
        var index = store.indexOf(fn);
        if (index >= 0) store.splice(index, 1);
      },
      hasListener: function (fn) { return store.indexOf(fn) >= 0; },
    };
  }

  var downloads = {
    onCreated: eventTarget(listeners.created),
    onChanged: eventTarget(listeners.changed),
    onErased: eventTarget(listeners.erased),
    cancel: function (id) { return action(id, 'cancel'); },
    erase: function (query) { return action(query && query.id, 'erase'); },
    pause: function (id) { return action(id, 'pause'); },
    resume: function (id) { return action(id, 'resume'); },
    search: function (query) {
      var all = Array.from(items.values());
      if (query && typeof query.id === 'number') all = all.filter(function (item) { return item.id === query.id; });
      return Promise.resolve(all);
    },
    download: function () { return Promise.reject(new Error('chrome.downloads.download is not supported by Luma')); },
  };

  try {
    if (!chrome.downloads) {
      Object.defineProperty(chrome, 'downloads', { value: downloads, configurable: true, writable: true });
    }
  } catch (error) {
    try { chrome.downloads = downloads; } catch { /* frozen API object */ }
  }

  // Neither chrome.action nor chrome.browserAction exists in this kernel. The
  // toolbar click cannot open the extension's own options page here, but the
  // object has to exist or the extension's setup throws and stops.
  try {
    if (!chrome.action) {
      var noop = function () {};
      var action = chrome.browserAction || {
        onClicked: eventTarget([]),
        setTitle: noop,
        setIcon: noop,
        setBadgeText: noop,
        setBadgeBackgroundColor: noop,
        setPopup: noop,
        enable: noop,
        disable: noop,
      };
      Object.defineProperty(chrome, 'action', { value: action, configurable: true, writable: true });
    }
  } catch (error) {
    /* read-only API object */
  }

  try {
    if (!chrome.cookies) {
      Object.defineProperty(chrome, 'cookies', {
        configurable: true,
        writable: true,
        value: {
          getAll: function (details) {
            if (!details || !details.url) return Promise.resolve([]);
            return fetch(BASE + '/cookies?url=' + encodeURIComponent(details.url), { cache: 'no-store' })
              .then(function (response) { return response.json(); });
          },
        },
      });
    }
  } catch (error) {
    /* A read-only chrome.cookies cannot be replaced; the extension degrades. */
  }

  poll();
})();

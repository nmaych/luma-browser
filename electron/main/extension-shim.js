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

  /** Applies one bridge event to the local mirror and notifies listeners. */
  function applyEvent(event) {
    if (!event || !event.item) return;
    var item = event.item;
    var previous = items.get(item.id) || {};
    if (event.type === 'erased') {
      items.delete(item.id);
      fire('erased', item);
      return;
    }
    var merged = Object.assign({}, previous, item);
    items.set(item.id, merged);
    if (event.type === 'created') {
      fire('created', merged);
      return;
    }
    // chrome.downloads.onChanged hands listeners a delta, not the whole item.
    var delta = { id: item.id };
    ['state', 'filename', 'paused', 'url', 'finalUrl', 'totalBytes', 'receivedBytes', 'danger', 'error']
      .forEach(function (key) {
        if (item[key] !== undefined && item[key] !== previous[key]) {
          delta[key] = { previous: previous[key], current: item[key] };
        }
      });
    fire('changed', delta);
  }

  function poll() {
    bridgeFetch('/events?since=' + seq, { cache: 'no-store' })
      .then(function (response) { return response.json(); })
      .then(function (data) {
        if (!data || typeof data.seq !== 'number') throw new Error('bad payload');
        seq = data.seq;
        (data.events || []).forEach(applyEvent);
        setTimeout(poll, 250);
      })
      .catch(function () {
        setTimeout(poll, 1500);
      });
  }

  function downloadAction(id, verb) {
    return bridgeFetch('/downloads/' + encodeURIComponent(id) + '/' + verb, { method: 'POST' })
      .then(function (response) {
        if (!response.ok) throw new Error('luma bridge ' + response.status);
      });
  }

  /** Mirrors chrome.downloads.download: hands the URL to the browser. */
  function startDownload(request) {
    var options = request || {};
    if (!options.url) return Promise.reject(new Error('chrome.downloads.download: url required'));
    return bridgeFetch('/downloads/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: options.url, filename: options.filename || '' }),
    })
      .then(function (response) { return response.json(); })
      .then(function (data) {
        if (!data || !data.ok) throw new Error((data && data.error) || 'download rejected');
        return data.id;
      });
  }

  /** Mirrors chrome.notifications.create; the browser shows a native toast. */
  function pushNotification(options) {
    var info = options || {};
    return bridgeFetch('/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: info.title || '', message: info.message || info.body || '' }),
    }).then(function () { return 'luma-notification-' + Date.now(); });
  }

  /**
   * Native messaging cannot work here (this kernel's generated extension id is
   * not in any host allow-list). The companion extensions use it mainly to
   * launch their desktop app; that request goes through the bridge instead and
   * the calls resolve benignly so the extension keeps running.
   */
  function nativeMessagingStub() {
    var launch = function () { bridgeFetch('/launch', { cache: 'no-store' }).catch(function () {}); };
    return {
      connectNative: function () {
        launch();
        var store = [];
        return {
          postMessage: launch,
          disconnect: function () {},
          onMessage: eventTarget(store),
          onDisconnect: eventTarget([]),
        };
      },
      sendNativeMessage: function (_host, _message, callback) {
        launch();
        var result = {};
        if (typeof callback === 'function') setTimeout(function () { callback(result); }, 0);
        return Promise.resolve(result);
      },
    };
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

  // ---------------------------------------------------------------------
  // Request proxy
  //
  // Extension pages are bound by CORS. Companion apps answer the preflight
  // without allowing headers such as X-FlowDown-Extension, Cookie or Referer,
  // so a request that carries them never leaves the browser and the extension
  // concludes the app is offline. The main process performs those requests
  // instead and hands the response back as a real Response object.
  // ---------------------------------------------------------------------
  var nativeFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;

  /** Calls the browser bridge directly; never routed through the proxy. */
  function bridgeFetch(path, init) {
    return nativeFetch(BASE + path, init);
  }
  var SAFE_HEADERS = { accept: 1, 'accept-language': 1, 'content-language': 1, 'content-type': 1 };
  var SAFE_METHODS = { GET: 1, HEAD: 1, POST: 1 };

  function needsProxy(url, headers, method) {
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(url)) return true;
    if (!SAFE_METHODS[method]) return true;
    for (var key in headers) {
      if (!SAFE_HEADERS[String(key).toLowerCase()]) return true;
    }
    return false;
  }

  function decodeBase64(text) {
    var binary = atob(text);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function readHeaders(raw) {
    var headers = {};
    if (!raw) return headers;
    if (typeof raw.forEach === 'function' && typeof raw.get === 'function') {
      raw.forEach(function (value, key) { headers[key] = value; });
    } else if (Array.isArray(raw)) {
      raw.forEach(function (pair) { if (pair && pair.length > 1) headers[pair[0]] = pair[1]; });
    } else {
      Object.keys(raw).forEach(function (key) { headers[key] = raw[key]; });
    }
    return headers;
  }

  function proxyFetch(input, init) {
    if (!nativeFetch) return Promise.reject(new TypeError('fetch is unavailable'));
    var url = typeof input === 'string' ? input : (input && input.url) || String(input);
    var options = init || (typeof input === 'object' && input !== null ? input : {});
    var method = String(options.method || 'GET').toUpperCase();
    var headers = readHeaders(options.headers);
    if (!needsProxy(url, headers, method)) return nativeFetch(input, init);

    var payload = {
      url: url,
      method: method,
      headers: headers,
      body: typeof options.body === 'string' ? options.body : null,
      origin: (typeof location !== 'undefined' && location.origin) || '',
      timeoutMs: 60000,
    };
    return nativeFetch(BASE + '/proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function (response) { return response.json(); })
      .then(function (data) {
        if (!data || !data.ok) {
          throw new TypeError('Failed to fetch: ' + ((data && data.error) || 'proxy error'));
        }
        var status = data.status || 200;
        var empty = status === 204 || status === 205 || status === 304;
        var body = empty || !data.bodyBase64 ? null : decodeBase64(data.bodyBase64);
        return new Response(body, {
          status: status,
          statusText: data.statusText || '',
          headers: data.headers || {},
        });
      });
  }

  try {
    if (nativeFetch) globalThis.fetch = proxyFetch;
  } catch (error) {
    /* fetch is read-only: the extension keeps the native implementation */
  }

  var downloads = {
    onCreated: eventTarget(listeners.created),
    onChanged: eventTarget(listeners.changed),
    onErased: eventTarget(listeners.erased),
    cancel: function (id) { return downloadAction(id, 'cancel'); },
    erase: function (query) { return downloadAction(query && query.id, 'erase'); },
    pause: function (id) { return downloadAction(id, 'pause'); },
    resume: function (id) { return downloadAction(id, 'resume'); },
    open: function (id) { return downloadAction(id, 'open'); },
    show: function (id) { return downloadAction(id, 'show'); },
    showDefaultFolder: function () {
      return bridgeFetch('/downloads-folder', { method: 'POST' }).then(function () {});
    },
    // Luma has no download shelf; the call exists so extensions do not throw.
    setShelfEnabled: function () {},
    search: function (query) {
      var all = Array.from(items.values());
      if (query && typeof query.id === 'number') all = all.filter(function (item) { return item.id === query.id; });
      if (query && typeof query.filenameRegex === 'string') {
        try {
          var pattern = new RegExp(query.filenameRegex);
          all = all.filter(function (item) { return pattern.test(item.filename || item.filename_ || ''); });
        } catch { /* invalid regex: skip the filter */ }
      }
      return Promise.resolve(all);
    },
    download: startDownload,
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
      var actionStub = chrome.browserAction || {
        onClicked: eventTarget([]),
        setTitle: noop,
        setIcon: noop,
        setBadgeText: noop,
        setBadgeBackgroundColor: noop,
        setPopup: noop,
        enable: noop,
        disable: noop,
      };
      Object.defineProperty(chrome, 'action', { value: actionStub, configurable: true, writable: true });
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
            return bridgeFetch('/cookies?url=' + encodeURIComponent(details.url), { cache: 'no-store' })
              .then(function (response) { return response.json(); });
          },
        },
      });
    }
  } catch (error) {
    /* A read-only chrome.cookies cannot be replaced; the extension degrades. */
  }

  try {
    if (!chrome.notifications) {
      var clickListeners = [];
      Object.defineProperty(chrome, 'notifications', {
        configurable: true,
        writable: true,
        value: {
          create: function (idOrOptions, optionsOrCallback, maybeCallback) {
            // Chrome allows create(options), create(id, options) and a
            // trailing callback in both forms.
            var options = optionsOrCallback && typeof optionsOrCallback === 'object' ? optionsOrCallback : idOrOptions;
            var callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
            var result = pushNotification(options);
            if (typeof callback === 'function') result.then(callback, function () { callback(''); });
            return result;
          },
          update: function () { return Promise.resolve(true); },
          clear: function () { return Promise.resolve(true); },
          getAll: function () { return Promise.resolve({}); },
          getPermissionLevel: function () { return Promise.resolve('granted'); },
          onClicked: eventTarget(clickListeners),
          onButtonClicked: eventTarget([]),
          onClosed: eventTarget([]),
          onPermissionLevelChanged: eventTarget([]),
          onShowSettings: eventTarget([]),
        },
      });
    }
  } catch (error) {
    /* read-only API object */
  }

  try {
    if (chrome.runtime && !chrome.runtime.sendNativeMessage) {
      var stub = nativeMessagingStub();
      Object.defineProperty(chrome.runtime, 'connectNative', { value: stub.connectNative, configurable: true });
      Object.defineProperty(chrome.runtime, 'sendNativeMessage', { value: stub.sendNativeMessage, configurable: true });
    }
  } catch (error) {
    /* frozen chrome.runtime */
  }

  // Electron's chrome.tabs surface is partial; a query that would otherwise
  // throw now returns the focused page reported by the browser shell.
  try {
    if (chrome.tabs && typeof chrome.tabs.query !== 'function') {
      Object.defineProperty(chrome.tabs, 'query', {
        configurable: true,
        value: function (query, callback) {
          var result = bridgeFetch('/tab', { cache: 'no-store' })
            .then(function (response) { return response.json(); })
            .then(function (tab) {
              var info = tab && tab.url ? [tab] : [];
              if (query && query.url && info.length) {
                var patterns = [].concat(query.url);
                var matched = info.filter(function (entry) {
                  return patterns.some(function (pattern) {
                    var regex = pattern.replace(/[.+^${}()|[\]\\*?]/g, '\\$&').replace(/\\\*/g, '.*');
                    try { return new RegExp(regex).test(entry.url); } catch { return false; }
                  });
                });
                return matched;
              }
              return info;
            });
          if (typeof callback === 'function') result.then(callback, function () { callback([]); });
          return result;
        },
      });
    }
  } catch (error) {
    /* read-only API object */
  }

  // Opening a tab from the background page goes through the browser shell.
  try {
    if (chrome.tabs && typeof chrome.tabs.create !== 'function') {
      Object.defineProperty(chrome.tabs, 'create', {
        configurable: true,
        value: function (properties, callback) {
          var target = properties && properties.url;
          var result = typeof target === 'string'
            ? bridgeFetch('/open-url?url=' + encodeURIComponent(target), { cache: 'no-store' })
              .then(function (response) { return response.json(); })
              .then(function (data) {
                if (!data || !data.ok) throw new Error((data && data.error) || 'open failed');
                return { id: null, url: target, active: properties.active !== false };
              })
            : Promise.reject(new Error('chrome.tabs.create: url required'));
          if (typeof callback === 'function') result.then(callback, function () { callback(null); });
          return result;
        },
      });
    }
  } catch (error) {
    /* read-only API object */
  }

  // openOptionsPage is missing on some kernels; the browser opens the page
  // named in the manifest instead.
  try {
    if (chrome.runtime && typeof chrome.runtime.openOptionsPage !== 'function') {
      Object.defineProperty(chrome.runtime, 'openOptionsPage', {
        configurable: true,
        value: function (callback) {
          var manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : {};
          var page = manifest.options_page
            || (manifest.options_ui && manifest.options_ui.page)
            || 'options.html';
          var target = chrome.runtime.getURL(page);
          var result = bridgeFetch('/open-url?url=' + encodeURIComponent(target), { cache: 'no-store' })
            .then(function (response) { return response.json(); })
            .then(function (data) {
              if (!data || !data.ok) throw new Error((data && data.error) || 'open failed');
              return true;
            });
          if (typeof callback === 'function') result.then(callback, function () { callback(); });
          return result;
        },
      });
    }
  } catch (error) {
    /* frozen chrome.runtime */
  }

  poll();
})();

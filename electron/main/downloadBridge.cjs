/**
 * Loopback bridge for extension compatibility.
 *
 * Electron implements only a slice of Chrome's extension APIs; `chrome.downloads`
 * and `chrome.cookies` are missing entirely, which kills download-manager
 * extensions (their service worker throws on `chrome.downloads.onCreated`).
 *
 * This server lets a small shim injected into the extension talk to the browser:
 * it publishes download events, accepts cancel/erase calls and answers cookie
 * queries. It binds to 127.0.0.1 on a random port and every route sits behind a
 * per-run token that only the generated shim knows.
 */
const http = require('node:http');
const crypto = require('node:crypto');

const MAX_EVENTS = 400;

/**
 * @param {{
 *   cancelDownload: (id: string) => void,
 *   eraseDownload: (id: string) => void,
 *   pauseDownload: (id: string) => void,
 *   resumeDownload: (id: string) => void,
 *   getCookies: (url: string) => Promise<any[]>,
 *   launchDownloader: () => Promise<{ ok: boolean, error?: string }>,
 *   notify: (message: { title: string, message: string }) => void,
 *   openUrl: (url: string) => void,
 *   activeTab: () => Promise<{ id?: string, url?: string, title?: string, active?: boolean }>,
 *   startDownload: (request: { url: string, filename?: string }) => Promise<{ ok: boolean, id?: string, error?: string }>,
 *   proxyRequest: (request: { url: string, method: string, headers: Record<string, string>, body: string | null, origin: string, timeoutMs: number }) => Promise<{ ok: boolean, status?: number, statusText?: string, headers?: Record<string, string>, bodyBase64?: string, error?: string }>,
 *   log?: (line: string) => void,
 * }} hooks
 */
function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function createDownloadBridge(hooks) {
  const token = crypto.randomBytes(18).toString('hex');
  const prefix = `/luma/${token}`;
  /** @type {{ seq: number, type: string, item: any }[]} */
  const events = [];
  let seq = 0;
  /** @type {import('node:http').Server | null} */
  let server = null;
  /** @type {Promise<string> | null} */
  let readyPromise = null;

  const publish = (type, item) => {
    seq += 1;
    events.push({ seq, type, item });
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  };

  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': '*',
    });
    res.end(text);
  };

  const handle = async (req, res, url) => {
    const rest = url.pathname.slice(prefix.length);
    if (rest === '/ping') {
      json(res, 200, { ok: true, app: 'Luma', version: 1 });
      return;
    }
    if (rest === '/events') {
      const since = Number(url.searchParams.get('since') || 0) || 0;
      json(res, 200, { seq, events: events.filter((entry) => entry.seq > since) });
      return;
    }
    if (rest === '/cookies') {
      const target = String(url.searchParams.get('url') || '');
      if (!/^https?:/i.test(target)) {
        json(res, 400, { error: 'url required' });
        return;
      }
      try {
        const list = await hooks.getCookies(target);
        json(res, 200, list);
      } catch (error) {
        json(res, 500, { error: String(error && error.message) });
      }
      return;
    }
    if (rest === '/launch') {
      try {
        const result = await hooks.launchDownloader();
        json(res, 200, result);
      } catch (error) {
        json(res, 200, { ok: false, error: String(error && error.message) });
      }
      return;
    }
    if (rest === '/proxy') {
      // Extension pages cannot send headers such as X-FlowDown-Extension or
      // Cookie cross-origin: the target's CORS preflight rejects them. The
      // main process performs the request instead, where no CORS applies.
      try {
        const body = await readJson(req);
        const target = String(body.url || '');
        if (!/^https?:\/\//i.test(target)) {
          json(res, 400, { ok: false, error: 'unsupported url' });
          return;
        }
        const result = await hooks.proxyRequest({
          url: target,
          method: String(body.method || 'GET').toUpperCase(),
          headers: body.headers && typeof body.headers === 'object' ? body.headers : {},
          body: typeof body.body === 'string' ? body.body : null,
          origin: String(body.origin || ''),
          timeoutMs: Number(body.timeoutMs) || 30000,
        });
        json(res, 200, result);
      } catch (error) {
        json(res, 200, { ok: false, error: String(error && error.message) });
      }
      return;
    }
    if (rest === '/notify') {
      try {
        const body = await readJson(req);
        hooks.notify({
          title: String(body.title || ''),
          message: String(body.message || ''),
        });
        json(res, 200, { ok: true });
      } catch (error) {
        json(res, 200, { ok: false, error: String(error && error.message) });
      }
      return;
    }
    if (rest === '/open-url') {
      const target = String(url.searchParams.get('url') || '');
      if (!/^(chrome|moz)-extension:\/\//i.test(target) && !/^https?:\/\//i.test(target)) {
        json(res, 400, { ok: false, error: 'unsupported url' });
        return;
      }
      try {
        json(res, 200, (await hooks.openUrl(target)) || { ok: true });
      } catch (error) {
        json(res, 200, { ok: false, error: String(error && error.message) });
      }
      return;
    }
    if (rest === '/tab') {
      try {
        json(res, 200, await hooks.activeTab());
      } catch (error) {
        json(res, 200, {});
      }
      return;
    }
    if (rest === '/downloads/create') {
      try {
        const body = await readJson(req);
        const target = String(body.url || '');
        if (!/^https?:\/\//i.test(target) && !/^data:/i.test(target)) {
          json(res, 400, { ok: false, error: 'unsupported url' });
          return;
        }
        const result = await hooks.startDownload({ url: target, filename: String(body.filename || '') });
        json(res, 200, result);
      } catch (error) {
        json(res, 200, { ok: false, error: String(error && error.message) });
      }
      return;
    }
    if (rest === '/downloads-folder') {
      try {
        json(res, 200, hooks.openDownloadFolder());
      } catch (error) {
        json(res, 200, { ok: false, error: String(error && error.message) });
      }
      return;
    }
    const action = /^\/downloads\/([^/]+)\/(cancel|erase|pause|resume|open|show)$/.exec(rest);
    if (action) {
      const id = decodeURIComponent(action[1]);
      const verb = action[2];
      try {
        if (verb === 'cancel') hooks.cancelDownload(id);
        else if (verb === 'erase') hooks.eraseDownload(id);
        else if (verb === 'pause') hooks.pauseDownload(id);
        else if (verb === 'open') hooks.openDownload(id);
        else if (verb === 'show') hooks.showDownload(id);
        else hooks.resumeDownload(id);
        json(res, 200, { ok: true });
      } catch (error) {
        json(res, 500, { ok: false, error: String(error && error.message) });
      }
      return;
    }
    json(res, 404, { error: 'not found' });
  };

  return {
    publish,
    /**
     * Base URL including the token, e.g. http://127.0.0.1:51234/luma/abcd…
     * The injected shim appends /events, /cookies and /downloads/… to it.
     */
    baseUrl() {
      if (!server) return '';
      const address = server.address();
      if (!address || typeof address === 'string') return '';
      return `http://127.0.0.1:${address.port}${prefix}`;
    },
    /** Resolves once the server is listening, with the base URL. */
    ready() {
      return this.start();
    },
    start() {
      if (readyPromise) return readyPromise;
      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (!url.pathname.startsWith(prefix)) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, POST, OPTIONS',
            'access-control-allow-headers': '*',
          });
          res.end();
          return;
        }
        void handle(req, res, url).catch((error) => {
          try { json(res, 500, { error: String(error && error.message) }); } catch { /* closed */ }
        });
      });
      readyPromise = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const base = this.baseUrl();
          hooks.log?.(`[download-bridge] listening on ${base}`);
          resolve(base);
        });
      });
      return readyPromise;
    },
    stop() {
      if (!server) return;
      server.close();
      server = null;
    },
  };
}

module.exports = { createDownloadBridge };

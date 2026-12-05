/**
 * Recognition of URLs that belong to the operating system rather than to the
 * page. Kept in its own module so the rules are testable without booting
 * Electron — a misjudged scheme here blocks every link on the web.
 */

/**
 * Schemes that must never be handed to the OS. `file:` would let a page open a
 * local executable, and the rest are browser-internal or script carriers that
 * Windows would either reject or treat as an attack surface.
 */
const BLOCKED_EXTERNAL_SCHEMES = new Set([
  'file', 'javascript', 'data', 'vbscript', 'about', 'blob', 'filesystem',
  'chrome', 'chrome-extension', 'devtools', 'view-source', 'ms-msdt',
  'search-ms', 'res', 'jar', 'luma',
]);

/** Schemes the browser loads itself; they must never reach the OS launcher. */
const WEB_SCHEME = /^(https?|file|about|blob|data|devtools):/i;
const EXTERNAL_SCHEME = /^([a-z][a-z0-9+.-]{1,31}):/i;

/**
 * Returns the scheme to hand to the OS, or an empty string when the browser
 * should handle the URL itself.
 */
function externalSchemeOf(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const value = rawUrl.trim();
  if (!value || value.length > 8192) return '';
  if (WEB_SCHEME.test(value)) return '';
  const match = EXTERNAL_SCHEME.exec(value);
  if (!match) return '';
  const scheme = match[1].toLowerCase();
  return BLOCKED_EXTERNAL_SCHEMES.has(scheme) ? '' : scheme;
}

/** The page that asked, used as the permission scope like Chrome's origin. */
function protocolOriginOf(pageUrl) {
  try {
    const parsed = new URL(String(pageUrl || ''));
    if (parsed.protocol === 'file:') return 'file://';
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
  } catch {
    return '';
  }
}

module.exports = {
  BLOCKED_EXTERNAL_SCHEMES,
  EXTERNAL_SCHEME,
  WEB_SCHEME,
  externalSchemeOf,
  protocolOriginOf,
};

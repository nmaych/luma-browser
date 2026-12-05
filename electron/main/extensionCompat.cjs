/**
 * Prepares an unpacked extension for the compatibility shim.
 *
 * The shim has to run *before* the extension's own background script, and it
 * needs to know the bridge URL for this run, so the extension is copied into a
 * managed directory, the shim is written next to it and imported at the top of
 * the background script. The original folder is never modified.
 */
const fs = require('node:fs');
const path = require('node:path');

const SHIM_FILE = 'luma-compat.js';
const SHIM_SOURCE = path.join(__dirname, 'extension-shim.js');

/** Permissions that make an extension worth patching. */
function needsCompat(manifest) {
  const permissions = [
    ...(Array.isArray(manifest?.permissions) ? manifest.permissions : []),
    ...(Array.isArray(manifest?.optional_permissions) ? manifest.optional_permissions : []),
  ];
  // Downloads/cookies need the shim's API surface; nativeMessaging extensions
  // are desktop companions that hit the same CORS wall when they call their
  // app on 127.0.0.1, so they get the fetch proxy too.
  return ['downloads', 'cookies', 'nativeMessaging']
    .some((permission) => permissions.includes(permission));
}

function addHostPermission(manifest) {
  const host = 'http://127.0.0.1/*';
  if (Number(manifest.manifest_version) >= 3) {
    const list = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
    if (!list.includes(host)) manifest.host_permissions = [...list, host];
    return;
  }
  const list = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  if (!list.includes(host)) manifest.permissions = [...list, host];
}

/**
 * @param {string} sourceDir the installed extension folder
 * @param {string} folderName stable folder name, used as the copy's name
 * @param {string} runtimeRoot where generated copies live
 * @param {string} baseUrl bridge base URL, token included
 * @returns {string} the directory to load
 */
function prepareExtension(sourceDir, folderName, runtimeRoot, baseUrl) {
  if (!baseUrl) return sourceDir;
  const destination = path.join(runtimeRoot, folderName);
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(sourceDir, destination, { recursive: true });

  const manifestPath = path.join(destination, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const shim = fs.readFileSync(SHIM_SOURCE, 'utf8').replace("'__LUMA_BASE__'", JSON.stringify(baseUrl));
  fs.writeFileSync(path.join(destination, SHIM_FILE), shim, 'utf8');

  const background = manifest.background || {};
  const classicWorker = Number(manifest.manifest_version) >= 3
    && typeof background.service_worker === 'string'
    && background.type !== 'module';

  if (classicWorker) {
    // MV3 service workers are stopped when idle, and a stopped worker cannot
    // receive the polled events that stand in for chrome.downloads. Converting
    // this copy to an MV2 persistent background page keeps the shim alive; the
    // extension's own APIs (storage, runtime, downloads, cookies) are the same.
    const permissions = new Set([
      ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
      ...(Array.isArray(manifest.host_permissions) ? manifest.host_permissions : []),
      'http://127.0.0.1/*',
    ]);
    const converted = {
      manifest_version: 2,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      minimum_chrome_version: manifest.minimum_chrome_version,
      icons: manifest.icons,
      permissions: [...permissions],
      background: { scripts: [SHIM_FILE, background.service_worker], persistent: true },
      content_scripts: manifest.content_scripts,
      options_page: manifest.options_page,
      browser_action: manifest.action,
    };
    for (const key of Object.keys(converted)) {
      if (converted[key] === undefined) delete converted[key];
    }
    fs.writeFileSync(manifestPath, `${JSON.stringify(converted, null, 2)}\n`, 'utf8');
    return destination;
  }

  // MV2, module workers and extensions without a background script keep their
  // shape; the shim is imported at the top of the existing entry point.
  addHostPermission(manifest);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (typeof background.service_worker === 'string') {
    const workerPath = path.join(destination, background.service_worker);
    if (fs.existsSync(workerPath)) {
      const source = fs.readFileSync(workerPath, 'utf8');
      const top = background.type === 'module'
        ? `import './${SHIM_FILE}';\n`
        : `importScripts('${SHIM_FILE}');\n`;
      if (!source.startsWith(top)) fs.writeFileSync(workerPath, top + source, 'utf8');
    }
  } else if (Array.isArray(background.scripts)) {
    if (!background.scripts.includes(SHIM_FILE)) background.scripts.unshift(SHIM_FILE);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  return destination;
}

module.exports = { needsCompat, prepareExtension };

import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { needsCompat, prepareExtension } = require('../electron/main/extensionCompat.cjs');

function makeExtension(manifest: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-ext-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'background.js'), 'chrome.downloads.onCreated.addListener(function () {});\n');
  return dir;
}

describe('extension compatibility', () => {
  it('recognises extensions that need chrome.downloads or chrome.cookies', () => {
    expect(needsCompat({ permissions: ['downloads'] })).toBe(true);
    expect(needsCompat({ permissions: ['storage', 'cookies'] })).toBe(true);
    expect(needsCompat({ permissions: ['storage'] })).toBe(false);
  });

  it('converts an MV3 worker into a persistent MV2 page with the shim first', () => {
    const source = makeExtension({
      manifest_version: 3,
      name: 'Probe',
      version: '1.0',
      background: { service_worker: 'background.js' },
      permissions: ['downloads', 'storage'],
      host_permissions: ['<all_urls>'],
      action: { default_title: 'Probe' },
    });
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-runtime-'));
    const base = 'http://127.0.0.1:41234/luma/token123';

    const loaded = prepareExtension(source, 'probe', runtimeRoot, base);
    const manifest = JSON.parse(fs.readFileSync(path.join(loaded, 'manifest.json'), 'utf8'));

    expect(manifest.manifest_version).toBe(2);
    expect(manifest.background).toEqual({ scripts: ['luma-compat.js', 'background.js'], persistent: true });
    expect(manifest.permissions).toContain('http://127.0.0.1/*');
    expect(manifest.permissions).toContain('<all_urls>');
    expect(manifest.browser_action).toEqual({ default_title: 'Probe' });
    expect(manifest.host_permissions).toBeUndefined();

    const shim = fs.readFileSync(path.join(loaded, 'luma-compat.js'), 'utf8');
    expect(shim).toContain(`var BASE = ${JSON.stringify(base)};`);
    // The original folder stays untouched.
    expect(fs.readFileSync(path.join(source, 'background.js'), 'utf8')).not.toContain('importScripts');
  });

  it('keeps the shim off when there is no bridge address', () => {
    const source = makeExtension({ manifest_version: 3, name: 'Probe', version: '1.0', permissions: ['downloads'] });
    expect(prepareExtension(source, 'probe', os.tmpdir(), '')).toBe(source);
  });
});

import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { externalSchemeOf, protocolOriginOf } = require('../electron/main/externalProtocols.cjs');

describe('externalSchemeOf', () => {
  it('leaves every web scheme to the browser', () => {
    // Regression: http(s) used to be reported as an external scheme, which
    // cancelled the navigation and handed ordinary links to the OS browser.
    expect(externalSchemeOf('https://www.baidu.com/link?url=abc')).toBe('');
    expect(externalSchemeOf('http://example.com/a')).toBe('');
    expect(externalSchemeOf('HTTPS://EXAMPLE.COM/')).toBe('');
    expect(externalSchemeOf('file:///C:/page.html')).toBe('');
    expect(externalSchemeOf('about:blank')).toBe('');
    expect(externalSchemeOf('blob:https://example.com/uuid')).toBe('');
    expect(externalSchemeOf('data:text/html,<p>x</p>')).toBe('');
  });

  it('recognises schemes that belong to an installed application', () => {
    expect(externalSchemeOf('magnet:?xt=urn:btih:abc')).toBe('magnet');
    expect(externalSchemeOf('mailto:someone@example.com')).toBe('mailto');
    expect(externalSchemeOf('tel:+8613800000000')).toBe('tel');
    expect(externalSchemeOf('steam://run/730')).toBe('steam');
    expect(externalSchemeOf('thunder://QUFodHRw')).toBe('thunder');
    expect(externalSchemeOf('  qqdl://abc  ')).toBe('qqdl');
    expect(externalSchemeOf('my-app+v1://open')).toBe('my-app+v1');
  });

  it('refuses schemes that must never reach the OS', () => {
    expect(externalSchemeOf('javascript:alert(1)')).toBe('');
    expect(externalSchemeOf('vbscript:msgbox')).toBe('');
    expect(externalSchemeOf('chrome://settings')).toBe('');
    expect(externalSchemeOf('chrome-extension://abc/options.html')).toBe('');
    expect(externalSchemeOf('ms-msdt:/id')).toBe('');
    expect(externalSchemeOf('luma://settings')).toBe('');
  });

  it('ignores input that cannot be a URL', () => {
    expect(externalSchemeOf('')).toBe('');
    expect(externalSchemeOf('   ')).toBe('');
    expect(externalSchemeOf('no-scheme-here')).toBe('');
    expect(externalSchemeOf('/relative/path')).toBe('');
    expect(externalSchemeOf(undefined)).toBe('');
    expect(externalSchemeOf(42)).toBe('');
    expect(externalSchemeOf(`magnet:${'x'.repeat(9000)}`)).toBe('');
  });
});

describe('protocolOriginOf', () => {
  it('scopes a prompt to the page origin', () => {
    expect(protocolOriginOf('https://www.baidu.com/s?wd=x')).toBe('https://www.baidu.com');
    expect(protocolOriginOf('http://127.0.0.1:8901/index.html')).toBe('http://127.0.0.1:8901');
    expect(protocolOriginOf('file:///C:/page.html')).toBe('file://');
  });

  it('returns nothing for a page without an origin', () => {
    expect(protocolOriginOf('https://x').startsWith('https://')).toBe(true);
    expect(protocolOriginOf('data:text/html,x')).toBe('');
    expect(protocolOriginOf('')).toBe('');
    expect(protocolOriginOf(null)).toBe('');
  });
});

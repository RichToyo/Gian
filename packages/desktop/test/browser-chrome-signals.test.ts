import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BROWSER_FAVICON_DATA_MAX,
  BROWSER_FAVICON_URL_MAX,
  browserTabCycleDirection,
  pickBrowserFavicon,
} from '../src/browser-chrome-signals.js';

test('favicon: first http(s) or data image wins', () => {
  assert.equal(
    pickBrowserFavicon(['https://example.test/favicon.ico', 'https://example.test/other.png']),
    'https://example.test/favicon.ico',
  );
  assert.equal(
    pickBrowserFavicon(['chrome://favicon/x', 'file:///tmp/icon.png', 'http://example.test/a.png']),
    'http://example.test/a.png',
  );
  const data = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(pickBrowserFavicon([data, 'https://example.test/b.png']), data);
});

test('favicon: rejects other schemes, credentials, junk and oversize values', () => {
  assert.equal(pickBrowserFavicon([]), null);
  assert.equal(pickBrowserFavicon([42, null, '', 'not a url']), null);
  assert.equal(pickBrowserFavicon(['javascript:alert(1)', 'gian-browser://site/icon.png']), null);
  assert.equal(pickBrowserFavicon(['https://user:pass@example.test/icon.png']), null);
  assert.equal(pickBrowserFavicon(['data:text/html,<b>x</b>']), null);
  const longUrl = `https://example.test/${'a'.repeat(BROWSER_FAVICON_URL_MAX)}.png`;
  const bigData = `data:image/png;base64,${'A'.repeat(BROWSER_FAVICON_DATA_MAX)}`;
  assert.equal(pickBrowserFavicon([longUrl, bigData]), null);
  assert.equal(pickBrowserFavicon([longUrl, 'https://example.test/ok.ico']), 'https://example.test/ok.ico');
});

const key = (over: Partial<Parameters<typeof browserTabCycleDirection>[0]>) => ({
  type: 'keyDown', key: 'ArrowRight', meta: false, control: false, alt: false, shift: false, ...over,
});

test('tab cycle: only Cmd/Ctrl+Option+Left/Right while the panel is shown', () => {
  assert.equal(browserTabCycleDirection(key({ meta: true, alt: true }), true), 1);
  assert.equal(browserTabCycleDirection(key({ control: true, alt: true, key: 'ArrowLeft' }), true), -1);
  assert.equal(browserTabCycleDirection(key({ meta: true, alt: true }), false), null);
  assert.equal(browserTabCycleDirection(key({ meta: true, alt: true, type: 'keyUp' }), true), null);
});

test('tab cycle: leaves every other combo to the page', () => {
  // Option+Left/Right stays Back/Forward; Cmd+Left/Right stays text navigation.
  assert.equal(browserTabCycleDirection(key({ alt: true }), true), null);
  assert.equal(browserTabCycleDirection(key({ meta: true }), true), null);
  assert.equal(browserTabCycleDirection(key({ meta: true, alt: true, shift: true }), true), null);
  assert.equal(browserTabCycleDirection(key({ meta: true, alt: true, key: 'ArrowUp' }), true), null);
  assert.equal(browserTabCycleDirection(key({ meta: true, alt: true, key: 'i' }), true), null);
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MENUBAR_PREFERENCES, FileMenubarPreferences, formatTrayTitle, formatTrayTokens, isLocalMenubarOrigin, isMenubarResource, isMenubarSnapshotV2, menubarBounds, MenubarPanelAnchor, menubarRequestTimeout, menubarTheme, MENUBAR_MAX_HEIGHT, MENUBAR_WIDTH } from '../src/menubar-state.js';

describe('menubar Desktop local policy', () => {
  it('checks the active breakdown and rejects unexpected snapshot fields', () => {
    const totals = { inputTokens: 99, outputTokens: 1, cacheReadTokens: 96, cacheWriteTokens: 2,
      reasoningTokens: null, totalTokens: 100, activeTokens: 4 };
    const row = { ...totals, id: 'kimi', pluginId: 'kimi', label: 'Kimi' };
    const today = { ...totals, selection: DEFAULT_MENUBAR_PREFERENCES.selection, from: 1, to: 2, asOf: 2,
      timezone: 'UTC', trackingStartedAt: 1, generation: 1, revision: 1, coverage: 'complete',
      byAgent: [row], byModel: [], byProvider: [row], buckets: [{ from: 1, to: 2, tokens: 100, coverage: 'complete' }] };
    const snapshot = { asOf: 2, today, selectedRange: today, officialQuota: { asOf: 2, accounts: [] } };
    assert.ok(isMenubarSnapshotV2(snapshot));
    assert.equal(isMenubarSnapshotV2({ ...snapshot, pendingTotal: 1 }), false);
    assert.equal(isMenubarSnapshotV2({ ...snapshot, today: { ...today, activeTokens: 100 } }), false);
    assert.equal(isMenubarSnapshotV2({ ...snapshot, today: { ...today, byProvider: [{ ...row, extra: true }] } }), false);
  });
  it('passes on the stored settings of a Slack or custom theme, and nothing it cannot check', () => {
    const custom = { colors: ['#112233', '#445566', '#778899', '#AABBCC'], window_gradient: false, darker_sidebar: true };
    const surprise = 'slack-surprise-jade-60-indigo-gray-rose';
    const settings = { skin_light: surprise, skin_dark: 'custom', custom_theme: custom, window_gradient: true,
      rail_scrims: { [surprise]: { light: 'none' }, custom: { light: 'dark' } } };
    assert.deepEqual(menubarTheme(settings, 'light'), { id: surprise, custom: null, windowGradient: true, railScrim: 'none' });
    assert.deepEqual(menubarTheme(settings, 'dark'), { id: 'custom', custom, windowGradient: true, railScrim: null });
    // Catalog skins and malformed themes: no theme, so the catalog skin shows.
    for (const patch of [{ skin_dark: 'default-dark' }, { skin_dark: undefined }, { skin_dark: 7 }, { skin_dark: 'slack-<b>' }, { custom_theme: null },
      { custom_theme: { ...custom, colors: ['#112233'] } }, { custom_theme: { ...custom, extra: 1 } }]) {
      assert.equal(menubarTheme({ ...settings, ...patch }, 'dark'), null, JSON.stringify(patch));
    }
    // A malformed switch or pick reads as unset, as in the app.
    for (const railScrims of [null, 'custom', 4, [], { custom: null }, { custom: { dark: 'deep' } }, { custom: 'dark' }]) {
      assert.deepEqual(menubarTheme({ ...settings, window_gradient: 'on', rail_scrims: railScrims }, 'dark'),
        { id: 'custom', custom, windowGradient: null, railScrim: null }, JSON.stringify(railScrims));
    }
  });
  it('lets quota refresh finish its Host budget without slowing local snapshot failures', () => {
    assert.equal(menubarRequestTimeout('/api/agents/saved-codex/official-quota/refresh', 'POST'), 40_000);
    assert.equal(menubarRequestTimeout('/api/agents/saved-codex/official-quota/refresh', 'GET'), 12_000);
    for (const path of ['/api/menubar/snapshot', '/api/agents/official-quota', '/api/usage/clear',
      '/api/agents/a/official-quota/refresh/extra']) assert.equal(menubarRequestTimeout(path, 'POST'), 12_000);
  });
  it('keeps async panel positioning on the display whose tray was clicked', () => {
    const anchor = new MenubarPanelAnchor();
    const screen1Tray = { x: 800, y: 0, width: 20, height: 24 };
    const screen2Tray = { x: 2800, y: 0, width: 20, height: 24 };
    const screen1Area = { x: 0, y: 24, width: 1920, height: 1056 };
    const screen2Area = { x: 1920, y: 24, width: 1920, height: 1056 };
    const displayMatching = (tray: typeof screen1Tray) => tray.x >= 1920 ? screen2Area : screen1Area;

    anchor.capture(screen2Tray);
    for (const laterTrayBounds of [screen2Tray, screen1Tray, screen1Tray]) {
      const anchoredTray = anchor.current(laterTrayBounds);
      assert.equal(displayMatching(anchoredTray), screen2Area);
      const bounds = menubarBounds(anchoredTray, displayMatching(anchoredTray));
      assert.ok(bounds.x >= screen2Area.x && bounds.x + bounds.width <= screen2Area.x + screen2Area.width);
    }

    anchor.capture(screen1Tray);
    assert.equal(displayMatching(anchor.current(screen2Tray)), screen1Area);
  });
  it('clamps the content-sized panel to the design cap and available work area', () => {
    const area = { x: -1440, y: 24, width: 1440, height: 696 };
    for (const x of [-1500, -1440, -800, -20, 200]) {
      const bounds = menubarBounds({ x, y: 0, width: 20, height: 24 }, area);
      assert.ok(bounds.x >= area.x && bounds.x + bounds.width <= area.x + area.width);
      assert.ok(bounds.y >= area.y && bounds.y + bounds.height <= area.y + area.height);
    }
    assert.deepEqual(menubarBounds({ x: 0, y: 0, width: 20, height: 24 }, { x: 0, y: 24, width: 320, height: 500 }),
      { x: 0, y: 24, width: 320, height: 500 });
    assert.equal(menubarBounds({ x: 0, y: 0, width: 20, height: 24 }, area, 280).height, 280);
    assert.equal(menubarBounds({ x: 0, y: 0, width: 20, height: 24 }, area, 2_000).height, MENUBAR_MAX_HEIGHT);
    assert.equal(menubarBounds({ x: -800, y: 0, width: 20, height: 24 }, area, 280).width, MENUBAR_WIDTH);
    assert.equal(MENUBAR_WIDTH, 392);
    assert.equal(menubarBounds({ x: -800, y: 0, width: 20, height: 24 }, area, Number.NaN).height, 640);
  });
  it('ignores the retired badge preference even for existing profiles', () => {
    const legacy = { ...DEFAULT_MENUBAR_PREFERENCES, showTodoCount: true };
    assert.equal(formatTrayTitle(12_800_000, legacy), '12.8M');
    assert.equal(formatTrayTitle(0, DEFAULT_MENUBAR_PREFERENCES), '0');
    assert.equal(formatTrayTitle(12_800_000, { ...legacy, showTokens: false }), '');
  });
  it('ships the dedicated 20pt and Retina template PNGs with the Desktop', () => {
    for (const scale of [1, 2]) {
      const name = `gian-menubarTemplate${scale === 2 ? '@2x' : ''}.png`;
      const png = readFileSync(new URL(`../resources/${name}`, import.meta.url));
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16), 20 * scale);
      assert.equal(png.readUInt32BE(20), 20 * scale);
      assert.equal(png[25], 6, 'template PNG keeps an alpha channel');
    }
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.ok(manifest.build.files.includes('resources/gian-menubarTemplate*.png'));
  });
  it('allows the independent page/assets/icons but no Host API, WebSocket or arbitrary origin', () => {
    assert.equal(isLocalMenubarOrigin('http://127.0.0.1:8992'), true);
    assert.equal(isLocalMenubarOrigin('https://example.com'), false);
    assert.equal(isLocalMenubarOrigin('http://user:secret@localhost'), false);
    const entry = new URL('http://127.0.0.1:8992/menubar.html');
    for (const path of ['/menubar.html', '/assets/menubar.js', '/fonts/lato/LatoLatin-Regular.woff2', '/api/proxies/codex/logo/dark']) assert.equal(isMenubarResource(new URL(path, entry).href, entry), true);
    for (const url of ['http://127.0.0.1:8992/api/sessions', 'http://127.0.0.1:8992/fonts/lato/OFL.txt', 'http://127.0.0.1:8992/', 'http://127.0.0.1:8990/menubar.html',
      'https://example.com/menubar.html', 'file:///etc/passwd', 'ws://127.0.0.1:8992/ws', 'http://user:secret@127.0.0.1:8992/menubar.html']) {
      assert.equal(isMenubarResource(url, entry), false);
    }
  });
  it('persists menu preferences separately and formats only safe integer totals', () => {
    const root = mkdtempSync(join(tmpdir(), 'gian-menubar-prefs-'));
    try {
      const store = new FileMenubarPreferences(join(root, 'prefs.json'));
      assert.deepEqual(store.load(), DEFAULT_MENUBAR_PREFERENCES);
      const prefs = { showTokens: false, showTodoCount: true, selection: { mode: 'rolling', period: 'month' } } as const;
      store.save(prefs);
      assert.deepEqual(store.load(), prefs);
      assert.equal(formatTrayTokens(999), '999');
      assert.equal(formatTrayTokens(1_200), '1.2K');
      assert.equal(formatTrayTokens(Number.MAX_SAFE_INTEGER + 1), '?');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

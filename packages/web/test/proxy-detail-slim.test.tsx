import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductExecutor, ProxyCatalogEntry, UserAgentStatus } from '@gian/shared';
import { configureProxiesApi } from '../src/agents/proxy-adapter.js';
import { createFixtureProxiesApi, fixtureCatalog, type FixtureProxiesOptions } from '../harness/fixtures/proxy-fixtures.js';
import { homepageLabel, proxyHomepage } from '../src/agents/proxy-model.js';
import { invalidateAgentCache, loadProxyList, type ProxyItem, type ProxyPluginEntry } from '../src/api.js';
import { builtInAgentLogo, canonicalAgentPluginId } from '../src/components/agent-logos.js';
import { __resetFeedback } from '../src/feedback.js';
import { AgentsView } from '../src/views/AgentsView.js';
import { renderWithOperations } from './operation-test-utils.js';

// v0.8.3 WS-2: ProxyDetail for the slim 2-file signed catalog. No guide
// tabs and no catalog-docs fetcher; the product's external homepage only
// when the data has one; built-in local logos instead of catalog logo PNGs.

vi.mock('../src/bots/bots-store.js', async () => {
  const actual = await vi.importActual<typeof import('../src/bots/bots-store.js')>('../src/bots/bots-store.js');
  return { ...actual, refreshBots: vi.fn(async () => undefined) };
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function agent(overrides: Partial<UserAgentStatus> = {}): UserAgentStatus {
  return {
    id: 'ag-claude',
    name: 'Claude Code',
    pluginId: 'claude',
    proxy: 'claude',
    proxyName: 'Claude Code',
    ready: true,
    enabled: true,
    cliPath: null,
    home: { kind: 'managed', path: '/home/sample/.gian/homes/claude' },
    runtime: { kind: 'managed' },
    runningSessionCount: 0,
    defaults: { model: '', thinking: '', mode: '', options: {} },
    cli: { state: 'ready', path: '/home/sample/.gian/runtimes/claude/2.1.40/claude', version: '2.1.40', verifiedVersions: ['2.1.40'], source: 'managed' },
    plugin: { state: 'ready', version: '0.8.0', path: null, source: 'github-release', defaults: { model: '', thinking: '', mode: '', options: {} } },
    runtimeProfile: null,
    officialInstallUrl: '',
    ...overrides,
  } as UserAgentStatus;
}

/** Every URL the page requests through `fetch`. */
let requested: string[] = [];

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requested.push(url);
    if (url.startsWith('/api/capabilities')) return json({ version: '0.8.3', features: { agentLaunch: true, themeSkins: true } });
    if (url.startsWith('/api/agents/official-quota')) return json({ asOf: Date.now(), accounts: [] });
    if (url.startsWith('/api/agents')) return json({ agents: [agent()] });
    return json({});
  }));
}

/** A catalog item as an older Host still sends it: remote logo and guide URLs. */
function withLegacyAssets(item: ProxyItem): ProxyItem {
  const id = item.pluginId;
  return {
    ...item,
    logo: { light: `https://assets.example.invalid/${id}/logo-light.png`, dark: `https://assets.example.invalid/${id}/logo-dark.png` },
    documentation: {
      overview: `/api/proxies/${id}/docs/overview`,
      setup: `/api/proxies/${id}/docs/setup`,
      usage: `/api/proxies/${id}/docs/usage`,
      troubleshooting: `/api/proxies/${id}/docs/troubleshooting`,
    },
  };
}

let fixture: ReturnType<typeof createFixtureProxiesApi>;

function renderPage(options: FixtureProxiesOptions = {}) {
  fixture = createFixtureProxiesApi(options);
  configureProxiesApi(fixture);
  stubFetch();
  return renderWithOperations(<AgentsView />);
}

async function openProxy(pluginId: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId(`catalog-open-${pluginId}`));
  const panel = await screen.findByTestId('proxy-detail-panel');
  await waitFor(() => expect(panel.getAttribute('data-proxy')).toBe(pluginId));
  return panel;
}

describe('built-in Agent logos (0.8.3 WS-2)', () => {
  it('resolves the built-in logo by canonical pluginId, aliases included', () => {
    expect(builtInAgentLogo('claude')).toEqual({ light: '/api/proxies/claude/logo/light', dark: '/api/proxies/claude/logo/dark' });
    expect(builtInAgentLogo('dsh')).toEqual({ light: '/api/proxies/ai.deepseek.harness/logo/light', dark: '/api/proxies/ai.deepseek.harness/logo/dark' });
    expect(builtInAgentLogo('antigravity')?.light).toBe('/api/proxies/io.gian.antigravity/logo/light');
    expect(builtInAgentLogo('com.zhipu.zcode')?.dark).toBe('/api/proxies/com.zhipu.zcode/logo/dark');
    expect(canonicalAgentPluginId(' zcode ')).toBe('com.zhipu.zcode');
  });

  it('has no logo for a pluginId the app ships none for', () => {
    expect(builtInAgentLogo('io.acme.relay')).toBeNull();
    expect(builtInAgentLogo('')).toBeNull();
    expect(builtInAgentLogo(null)).toBeNull();
    expect(builtInAgentLogo(undefined)).toBeNull();
  });
});

describe('proxyHomepage (0.8.3 WS-2, slim-catalog-contract.md Frontend handoff)', () => {
  const legacy = (id: string, url: string): ProxyCatalogEntry =>
    ({ id: id as ProductExecutor, name: id, logo: { light: '', dark: '' }, tagline: '', officialInstallUrl: url });
  const plugin = (pluginId: string, homepageUrl?: string | null): ProxyPluginEntry =>
    (homepageUrl === undefined ? { pluginId } : { pluginId, homepageUrl });

  it('prefers plugins[].homepageUrl over the legacy officialInstallUrl', () => {
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('claude', 'https://catalog.example.com/claude')], [legacy('claude', 'https://legacy.example.com/claude')]))
      .toBe('https://catalog.example.com/claude');
    // Matched by canonical pluginId on both sides.
    expect(proxyHomepage({ pluginId: 'ai.deepseek.harness' }, [plugin('dsh', 'https://catalog.example.com/dsh')], [legacy('dsh', 'https://legacy.example.com/')]))
      .toBe('https://catalog.example.com/dsh');
  });

  it('falls back to the legacy officialInstallUrl only when the plugin has no homepageUrl (older Hosts)', () => {
    const fallback = 'https://legacy.example.com/claude';
    expect(proxyHomepage({ pluginId: 'claude' }, [], [legacy('claude', fallback)])).toBe(fallback);
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('claude')], [legacy('claude', fallback)])).toBe(fallback);
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('claude', null)], [legacy('claude', fallback)])).toBe(fallback);
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('claude', '  ')], [legacy('claude', fallback)])).toBe(fallback);
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('codex', 'https://catalog.example.com/codex')], [legacy('claude', fallback)])).toBe(fallback);
    expect(proxyHomepage({ pluginId: 'ai.deepseek.harness' }, [], [legacy('dsh', 'https://example.com/')])).toBe('https://example.com/');
    expect(proxyHomepage({ pluginId: 'io.gian.antigravity' }, [], [legacy('antigravity', 'https://example.org')])).toBe('https://example.org/');
  });

  it('keeps the https-only check on both sources, and never falls back from a present homepageUrl', () => {
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('claude', 'http://catalog.example.com')], [legacy('claude', 'https://legacy.example.com')])).toBeNull();
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('claude', 'javascript:alert(1)')], [])).toBeNull();
    expect(proxyHomepage({ pluginId: 'claude' }, [], [legacy('claude', 'http://example.com')])).toBeNull();
    expect(proxyHomepage({ pluginId: 'claude' }, [], [legacy('claude', 'javascript:alert(1)')])).toBeNull();
    expect(proxyHomepage({ pluginId: 'claude' }, [], [legacy('claude', 'https://')])).toBeNull();
  });

  it('is null when neither source has a link', () => {
    expect(proxyHomepage({ pluginId: 'grok' }, [plugin('grok')], [legacy('claude', 'https://example.com')])).toBeNull();
    expect(proxyHomepage({ pluginId: 'grok' }, [], [])).toBeNull();
    expect(proxyHomepage({ pluginId: 'claude' }, [plugin('claude')], [legacy('claude', '')])).toBeNull();
  });

  it('reads plugins[] from GET /api/proxies, and an older Host without it as none', async () => {
    const respond = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', respond({
      proxies: [], catalog: { source: { id: 'gian-official', sequence: 1, state: 'ready', error: null }, items: [] },
      plugins: [{ pluginId: 'claude', homepageUrl: 'https://catalog.example.com/claude', stable: {} }, { pluginId: 'codex', stable: {} }, { nope: true }],
    }));
    const list = await loadProxyList();
    expect(list.plugins?.map(entry => [entry.pluginId, entry.homepageUrl ?? null])).toEqual([['claude', 'https://catalog.example.com/claude'], ['codex', null]]);
    vi.stubGlobal('fetch', respond({ proxies: [], catalog: { source: { id: null, sequence: null, state: 'empty', error: null }, items: [] } }));
    expect((await loadProxyList()).plugins).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('labels a link with its host name', () => {
    expect(homepageLabel('https://www.example.com/docs/start')).toBe('example.com');
    expect(homepageLabel('https://docs.example.com/x')).toBe('docs.example.com');
  });
});

describe('ProxyDetail on the slim catalog (0.8.3 WS-2)', () => {
  beforeEach(() => {
    __resetFeedback();
    invalidateAgentCache();
    requested = [];
  });
  afterEach(() => {
    configureProxiesApi(null);
    vi.unstubAllGlobals();
  });

  it('shows no guides and requests no guide document or catalog logo, even when the Host still sends their URLs', async () => {
    const catalog = fixtureCatalog('installed');
    renderPage({ catalog: { ...catalog, items: catalog.items.map(withLegacyAssets) } });
    const panel = await openProxy('claude');

    for (const id of ['proxy-guides', 'proxy-guide-overview', 'proxy-guide-setup', 'proxy-guide-usage', 'proxy-guide-troubleshooting', 'proxy-guide-dialog']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    for (const label of ['Guides', 'Overview', 'Setup', 'Usage', 'Troubleshooting']) {
      expect(within(panel).queryByText(label)).toBeNull();
    }
    // The rest of the page is still there.
    expect(within(panel).getByTestId('proxy-card')).toBeTruthy();
    expect(within(panel).getByTestId('proxy-version').textContent).toContain('0.8.0');
    expect(within(panel).getByTestId('proxy-used-by')).toBeTruthy();
    expect(within(panel).getByTestId('proxy-actions')).toBeTruthy();

    // Open every Proxy: none of them reads a document or a catalog logo.
    for (const pluginId of ['codex', 'grok', 'kimi', 'claude']) await openProxy(pluginId);
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.filter(url => url.includes('/docs/'))).toEqual([]);
    expect(requested.filter(url => url.includes('/logo'))).toEqual([]);
    expect(requested.filter(url => url.includes('assets.example.invalid'))).toEqual([]);
    const images = [...document.querySelectorAll('img')].map(image => image.getAttribute('src') ?? '');
    expect(images.filter(src => src.includes('assets.example.invalid') || src.includes('/docs/'))).toEqual([]);
  });

  it('uses the built-in local logo, and its monogram when the image cannot load', async () => {
    const catalog = fixtureCatalog('installed');
    renderPage({ catalog: { ...catalog, items: catalog.items.map(withLegacyAssets) } });
    const panel = await openProxy('claude');
    const tile = within(panel).getByTestId('proxy-logo');
    expect(tile.getAttribute('data-logo')).toBe('built-in');
    const images = [...tile.querySelectorAll('img')];
    expect(images.map(image => image.getAttribute('src'))).toEqual(['/api/proxies/claude/logo/light', '/api/proxies/claude/logo/dark']);
    for (const image of images) fireEvent.error(image);
    expect(tile.querySelectorAll('img')).toHaveLength(0);
    expect([...tile.querySelectorAll('.agent-logo-fallback')].map(node => node.textContent)).toEqual(['C', 'C']);
  });

  it('falls back to the neutral Proxy icon when the app ships no logo', async () => {
    renderPage({ scenario: 'third-party' });
    const panel = await openProxy('io.acme.relay');
    const tile = within(panel).getByTestId('proxy-logo');
    expect(tile.getAttribute('data-logo')).toBe('fallback');
    expect(tile.querySelector('img')).toBeNull();
    expect(tile.querySelector('svg')).toBeTruthy();
    expect(within(panel).getByTestId('proxy-version').textContent).toContain('1.2.0');
  });

  it('shows the external homepage link only when the data has one', async () => {
    renderPage({ scenario: 'third-party' });
    let panel = await openProxy('claude');
    // Claude Code: the signed catalog's plugins[].homepageUrl wins over the legacy link.
    const link = within(panel).getByTestId('proxy-homepage') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://www.anthropic.com/claude-code');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.textContent).toBe('anthropic.com');
    expect(link.getAttribute('data-tip')).toBe('Open the Claude Code website in your browser');

    // Codex: its plugins[] entry has no homepageUrl, so the legacy officialInstallUrl shows.
    panel = await openProxy('codex');
    expect(within(panel).getByTestId('proxy-homepage').getAttribute('href')).toBe('https://github.com/openai/codex');

    // No legacy entry for Grok, none for the third-party Proxy.
    panel = await openProxy('grok');
    expect(within(panel).queryByTestId('proxy-homepage')).toBeNull();
    panel = await openProxy('io.acme.relay');
    expect(within(panel).queryByTestId('proxy-homepage')).toBeNull();
  });

  it('hides a homepage that is not https', async () => {
    renderPage({
      scenario: 'installed',
      plugins: [{ pluginId: 'claude', homepageUrl: 'http://example.com/claude' }],
      legacy: [{ id: 'codex' as ProductExecutor, name: 'Codex', logo: { light: '', dark: '' }, tagline: '', officialInstallUrl: 'http://example.com/codex' }],
    });
    let panel = await openProxy('codex');
    expect(within(panel).queryByTestId('proxy-homepage')).toBeNull();
    panel = await openProxy('claude');
    expect(within(panel).queryByTestId('proxy-homepage')).toBeNull();
  });

  it('uses the legacy link on an older Host that sends no plugins[] homepage', async () => {
    renderPage({ scenario: 'installed', plugins: [] });
    const panel = await openProxy('claude');
    expect(within(panel).getByTestId('proxy-homepage').getAttribute('href')).toBe('https://docs.anthropic.com/en/docs/claude-code');
  });

  it('keeps install, update and their states working without the guides', async () => {
    renderPage({ scenario: 'update' });
    let panel = await openProxy('claude');
    expect(panel.getAttribute('data-state')).toBe('update');
    expect(within(panel).getByTestId('proxy-about')).toBeTruthy();
    fireEvent.click(within(panel).getByTestId('proxy-action-update'));
    await waitFor(() => expect(fixture.calls).toContain('update:claude'));
    await waitFor(() => expect(screen.getByTestId('proxy-detail-panel').getAttribute('data-state')).toBe('installed'));

    panel = await openProxy('grok');
    expect(panel.getAttribute('data-state')).toBe('not-installed');
    expect(within(panel).getByTestId('proxy-logo').getAttribute('data-logo')).toBe('built-in');
    fireEvent.click(within(panel).getByTestId('proxy-action-install'));
    await waitFor(() => expect(fixture.calls).toContain('install:grok'));
    await waitFor(() => expect(screen.getByTestId('proxy-detail-panel').getAttribute('data-state')).toBe('installed'));
    expect(requested.filter(url => url.includes('/docs/') || url.includes('/logo'))).toEqual([]);
  });
});

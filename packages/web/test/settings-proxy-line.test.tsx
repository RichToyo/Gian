import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { loadHostCapabilities, type ProxyStatus } from '../src/api.js';
import { GeneralPage } from '../src/settings/pages/GeneralPage.js';

// Whether Gian goes through a proxy (v0.8.8): one line to read, at the end of
// Settings, General. The Host names the kinds, never an address.
const OFF = { http: false, https: false, socks: false, pac: false };
const NONE: ProxyStatus = { enabled: false, source: 'none', kinds: OFF };
const system = (kinds: Partial<ProxyStatus['kinds']>): ProxyStatus => ({ enabled: true, source: 'system', kinds: { ...OFF, ...kinds } });

let features: Record<string, unknown>;
let answer: () => Response;
let asked: string[];
/** The page of an older Host. */
let asOnMain: string | null;
const says = (body: unknown, status = 200) => { answer = () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); };

beforeEach(() => {
  features = { systemProxyStatus: true };
  asked = [];
  says(NONE);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    asked.push(url);
    return url === '/api/capabilities' ? new Response(JSON.stringify({ version: '0.8.8', features })) : answer();
  }));
});
const page = () => render(<GeneralPage item="general" config={null} patch={() => {}} navigate={() => {}} />);
const line = () => screen.queryByTestId('settings8-network')?.textContent ?? null;
const reads = () => asked.filter(url => url === '/api/settings/proxy-status').length;
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });

it.each<[string, ProxyStatus, string]>([
  ['none', NONE, 'NetworkProxyGian and its agents connect directly.None'],
  ['macOS', system({ http: true, https: true }), 'NetworkProxyGian and its agents use the proxy set in macOS.HTTP, HTTPS'],
  ['macOS, SOCKS', system({ socks: true }), 'NetworkProxyGian and its agents use the proxy set in macOS.SOCKS'],
  ['macOS, with an automatic one beside it', system({ http: true, pac: true }), 'NetworkProxyGian and its agents use the proxy set in macOS, but not its automatic configuration (PAC).HTTP'],
  ['macOS, only an automatic one, which the Host can’t use', system({ pac: true }), 'NetworkProxymacOS has an automatic proxy configuration (PAC). Gian can’t use one, so it and its agents connect directly.Not used'],
  ['named, and not in use', { enabled: false, source: 'system', kinds: { ...OFF, http: true } }, 'NetworkProxyGian and its agents connect directly.None'],
  ['variables', { enabled: true, source: 'environment', kinds: { ...OFF, https: true, socks: true } }, 'NetworkProxyGian and its agents use the proxy from the variables Gian was started with.HTTPS, SOCKS'],
])('%s', async (_name, status, words) => {
  says(status);
  page();
  await waitFor(() => expect(line()).toBe(words));
  expect(screen.getByTestId('settings8-network').querySelector('button, input, a')).toBeNull();
});

it('an older Host: no line, and no question for it', async () => {
  features = {};
  await loadHostCapabilities(); // what the tests before heard is kept
  page();
  await settle();
  expect(line()).toBeNull();
  expect(reads()).toBe(0);
  asOnMain = document.body.textContent;
  expect(asOnMain).toMatch(/Last view$/);
});

it('the Host became an older one: the line goes', async () => {
  await loadHostCapabilities();
  let now: (value: Response) => void = () => {};
  const usual = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) => (url === '/api/capabilities' ? new Promise<Response>(done => { now = done; }) : usual(url, init)));
  page();
  await waitFor(() => expect(line()).toMatch(/None$/));
  await act(async () => { now(new Response(JSON.stringify({ version: '0.8.7', features: {} }))); });
  await waitFor(() => expect(line()).toBeNull());
});

it.each<[string, () => void]>([
  ['refused', () => says({ error: 'demo' }, 500)], ['refused, with a status in it', () => says(system({ http: true }), 503)], ['not JSON', () => says('demo')], ['another shape', () => says({ enabled: true })],
  ['no answer', () => { answer = () => { throw new TypeError('demo'); }; }],
])('can’t be read (%s): no line and no error', async (_name, set) => {
  set();
  page();
  await waitFor(() => expect(reads()).toBe(1));
  await settle();
  expect(line()).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.body.textContent).toBe(asOnMain);
});

it('is read again when the window is in front again, and on no timer', async () => {
  const timer = vi.spyOn(window, 'setInterval');
  const { unmount } = page();
  await settle();
  expect(line()).toMatch(/None$/);
  expect(reads()).toBe(1);
  expect(timer).not.toHaveBeenCalled();
  says(system({ https: true }));
  act(() => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(line()).toMatch(/HTTPS$/));
  // What was known goes when it can't be read any more.
  says({}, 500);
  act(() => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(line()).toBeNull());
  const before = reads();
  unmount();
  window.dispatchEvent(new Event('focus'));
  expect(reads()).toBe(before);
});

it('two questions at once: the later answer counts', async () => {
  let first: (value: Response) => void = () => {};
  const fetcher = vi.mocked(fetch);
  const usual = fetcher.getMockImplementation()!;
  let n = 0;
  fetcher.mockImplementation((url, init) => (url === '/api/settings/proxy-status' && ++n === 1 ? new Promise<Response>(done => { first = done; }) : usual(url, init)));
  page();
  await waitFor(() => expect(n).toBe(1));
  says(system({ http: true }));
  act(() => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(line()).toMatch(/HTTP$/));
  await act(async () => { first(new Response(JSON.stringify(NONE))); });
  expect(line()).toMatch(/HTTP$/);
});

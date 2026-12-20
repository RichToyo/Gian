// Dev-only: `?mock=admin` replaces window.fetch for /v1/web/* with the mock
// API, so the console runs with sample data and no server. Only main.tsx
// imports this, behind import.meta.env.DEV, so production builds drop it.
// Options: &missing=status,logs,apns,…|v1  &signedout=1  &empty=1  &latency=ms
import { createMockAdmin, type MissingKey } from './server';

declare global { interface Window { __mockAdmin?: ReturnType<typeof createMockAdmin> } }

export function installMockAdmin(params: URLSearchParams) {
  const mock = createMockAdmin({
    missing: (params.get('missing') ?? '').split(',').filter(Boolean) as Array<MissingKey | 'v1'>,
    signedOut: params.get('signedout') === '1',
    empty: params.get('empty') === '1',
    latencyMs: Number(params.get('latency') ?? 60),
  });
  const real = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new URL(url, location.href).pathname.startsWith('/v1/web/') ? mock.fetch(input, init) : real(input, init);
  };
  window.__mockAdmin = mock;
}

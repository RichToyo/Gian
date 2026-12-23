import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetConnectorsAdapterForTests,
  addMcpEntry,
  buildRegistry,
  createHostConnectorsApi,
  isMcpOn,
  setBrowserUseEnabled,
  useBotMcpOptOuts,
  useBrowserUseStatus,
  useMcpRegistry,
} from '../src/connectors8/connectors-adapter.js';
import type { BotView } from '../src/bots/bots-client.js';
import { runCheckConnectorHealth, runTestConnector } from '../src/operations/connectors.js';

vi.mock('../src/operations/connectors.js', () => ({
  runCheckConnectorHealth: vi.fn(),
  runSetConnectorOptOut: vi.fn(),
  runTestConnector: vi.fn(),
}));

const hostRecord = {
  id: 'docs', name: 'Docs', transport: 'streamable-http', url: 'http://localhost/mcp',
  command: '', args: [], env_keys: [], enabled: true,
};

describe('connectors8 Host adapter', () => {
  beforeEach(() => {
    __resetConnectorsAdapterForTests();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ connectors: [hostRecord] }), { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('hydrates from GET /api/connectors and posts registrations to the Host', async () => {
    const { result } = renderHook(() => useMcpRegistry());
    await waitFor(() => expect(result.current).toHaveLength(1));
    expect(result.current[0]!.mcp).toMatchObject({ transport: 'http', url: hostRecord.url });
    act(() => {
      addMcpEntry({ name: 'Local tools', mcp: { transport: 'stdio', command: 'tools', envKeys: [], tools: [] } });
    });
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/connectors', expect.objectContaining({ method: 'POST' })));
    expect(localStorage.getItem('gian.v08.mcpRegistry')).toBeNull();
  });

  it('propagates failed health and test calls instead of inventing success', async () => {
    vi.mocked(runCheckConnectorHealth).mockRejectedValue(new Error('Host offline'));
    vi.mocked(runTestConnector).mockResolvedValue(null);
    const api = createHostConnectorsApi();
    await expect(api.checkHealth('docs')).rejects.toThrow('Host offline');
    await expect(api.test('docs')).rejects.toThrow('returned no result');
  });

  it('lights up Browser Use with live driver status, tools, and a persisted toggle', async () => {
    let enabled = true;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === '/api/browser-use/status' && (!init || init.method === 'GET')) {
        return new Response(JSON.stringify({ enabled, driver: 'agent-browser', tools: ['browser.tabs', 'browser.batch'] }), { status: 200 });
      }
      if (path === '/api/browser-use/status' && init?.method === 'PUT') {
        enabled = false;
        return new Response(JSON.stringify({ enabled, driver: 'unavailable', tools: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ connectors: [] }), { status: 200 });
    });
    const { result } = renderHook(() => useBrowserUseStatus());
    await waitFor(() => expect(result.current?.driver).toBe('agent-browser'));
    const browser = buildRegistry([], [], null).find(entry => entry.id === 'browser-use')!;
    expect(browser.reserved).toBeUndefined();
    expect(browser.mcp?.tools).toEqual(['browser.tabs', 'browser.batch']);
    const computer = buildRegistry([], [], null).find(entry => entry.id === 'computer-use')!;
    expect(computer.reserved).toBeUndefined();
    expect(computer.enabled).toBe(false);
    expect(computer.mcp?.tools).toHaveLength(0);
    await act(() => setBrowserUseEnabled(false));
    await waitFor(() => expect(result.current?.enabled).toBe(false));
  });

  it('hydrates per-bot opt-outs from bot.mcpOptOuts', async () => {
    const bot = { id: 'bot-1', mcpOptOuts: ['docs'] } as BotView;
    renderHook(() => useBotMcpOptOuts([bot]));
    await waitFor(() => expect(isMcpOn('docs', 'bot-1')).toBe(false));
    expect(isMcpOn('other', 'bot-1')).toBe(true);
  });
});

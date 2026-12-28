import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfficialQuotaSnapshot } from '@gian/shared';
import { AgentsView } from '../src/views/AgentsView.js';
import { renderWithOperations } from './operation-test-utils.js';
import { DEMO_NOW, makeQuotaAccount } from './menubar-fixtures.js';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Settings › Agents multi-window quota reuse (0.7.7 layout)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders multi-window quota, resetAt, +N more, separate balance, stale error, and non-flicker refresh', async () => {
    const initialQuota: OfficialQuotaSnapshot = {
      asOf: DEMO_NOW,
      accounts: [
        makeQuotaAccount({
          accountKey: 'acct-claude',
          agentIds: ['agent-claude'],
          pluginId: 'claude',
          label: 'Claude',
          status: 'stale',
          freshness: 'stale',
          error: 'timeout',
          fetchedAt: DEMO_NOW - 10 * 60_000,
          windows: [
            { id: '5h', label: '5h', usedRatio: 0.25, resetAt: DEMO_NOW + 90 * 60_000, windowDurationMinutes: 300 },
            { id: 'w-opus', label: 'Weekly Opus', usedRatio: 0.88, resetAt: DEMO_NOW + 2 * 86_400_000, windowDurationMinutes: 10_080 },
            { id: 'w-sonnet', label: 'Weekly Sonnet', usedRatio: 0.15, resetAt: DEMO_NOW + 2 * 86_400_000, windowDurationMinutes: 10_080 },
          ],
          balances: [{ currency: 'USD', total: '15.00', granted: null, toppedUp: '15.00' }],
        }),
      ],
    };

    let finishRefresh!: (res: Response) => void;
    let refreshCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('/api/agents/agent-claude/official-quota/refresh') && init?.method === 'POST') {
        refreshCalls += 1;
        return new Promise<Response>(resolve => { finishRefresh = resolve; });
      }
      if (url.startsWith('/api/agents/official-quota')) return json(initialQuota);
      if (url.startsWith('/api/agents')) {
        return json({
          agents: [{
            id: 'agent-claude',
            name: 'Claude',
            pluginId: 'claude',
            proxy: 'claude',
            proxyName: 'Claude Code',
            ready: true,
            enabled: true,
            cliPath: null,
            home: null,
            defaults: { model: '', thinking: '', mode: '', options: {} },
            cli: { state: 'ready', path: '/bin/claude', version: '2.0.0', source: 'managed' },
            plugin: { state: 'ready', version: '0.4.4', path: null, source: 'github-release', defaults: { model: '', thinking: '', mode: '', options: {} } },
            runtimeProfile: null,
            officialInstallUrl: '',
          }],
        });
      }
      if (url.startsWith('/api/proxies')) {
        return json({ proxies: [], catalog: { source: { id: null, sequence: null, state: 'empty', error: null }, items: [] } });
      }
      return json({});
    }));

    renderWithOperations(<AgentsView layout="settings" />);
    // 0.8.2 WS-4a: quota lives on the selected Agent's Usage tab.
    fireEvent.click(await screen.findByTestId('agent-tab-usage'));

    const quotaCard = await screen.findByTestId('agent-quota-agent-claude');
    expect(quotaCard).toHaveTextContent('Stale · Timed out');
    expect(quotaCard).toHaveTextContent('5h');
    expect(quotaCard).toHaveTextContent('75% left');
    expect(quotaCard).toHaveTextContent('Weekly Opus');
    expect(quotaCard).toHaveTextContent('12% left');
    expect(quotaCard).toHaveTextContent('$15.00');
    // M10.4 (PRD §§3.4–3.5): every simultaneous window, as in the avatar
    // popover, with the exact reset inline (the countdown is the hover).
    expect(quotaCard).toHaveTextContent('Weekly Sonnet');
    expect(screen.queryByRole('button', { name: '+1 more' })).toBeNull();
    const resets = [...quotaCard.querySelectorAll('[data-testid="quota-reset-exact"]')];
    expect(resets).toHaveLength(3);
    expect(resets.every(node => /^Resets /.test(node.textContent ?? ''))).toBe(true);
    expect(resets.map(node => node.getAttribute('data-tip'))).toContain('1h 30m');

    // Click refresh: old data remains visible (no skeleton), button spins & disables.
    const refreshBtn = screen.getByTestId('agent-quota-refresh-agent-claude');
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(refreshCalls).toBe(1));
    expect(refreshBtn).toBeDisabled();
    expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
    expect(refreshBtn.querySelector('.ui-spin')).not.toBeNull();
    expect(quotaCard).toHaveTextContent('75%');
    expect(quotaCard).not.toHaveTextContent('Loading');

    // Resolve refresh with fresh snapshot.
    finishRefresh(json({
      asOf: DEMO_NOW + 60_000,
      accounts: [
        makeQuotaAccount({
          accountKey: 'acct-claude',
          agentIds: ['agent-claude'],
          pluginId: 'claude',
          label: 'Claude',
          status: 'ready',
          freshness: 'fresh',
          error: null,
          fetchedAt: DEMO_NOW + 60_000,
          windows: [
            { id: '5h', label: '5h', usedRatio: 0.1, resetAt: DEMO_NOW + 90 * 60_000, windowDurationMinutes: 300 },
          ],
          balances: [{ currency: 'USD', total: '15.00', granted: null, toppedUp: '15.00' }],
        }),
      ],
    }));

    await waitFor(() => expect(quotaCard).toHaveTextContent('90%'));
    expect(quotaCard).toHaveTextContent('Just now');
    expect(refreshBtn).not.toBeDisabled();
  });
});

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OfficialQuotaSnapshot } from '@gian/shared';
import { QuotaSection } from '../src/menubar/QuotaSection.js';
import { DEMO_NOW, makeQuotaAccount } from './menubar-fixtures.js';

function makeQuota(overrides: Partial<OfficialQuotaSnapshot> = {}): OfficialQuotaSnapshot {
  return {
    asOf: DEMO_NOW,
    accounts: [
      makeQuotaAccount({
        fetchedAt: DEMO_NOW - 5 * 60_000,
        windows: [
          { id: '5h', label: '5h', usedRatio: 0.22, resetAt: DEMO_NOW + (2 * 60 + 15) * 60_000, windowDurationMinutes: 300 },
          { id: 'weekly', label: 'Weekly', usedRatio: 0.59, resetAt: new Date(2026, 9, 25, 8, 0, 0).getTime(), windowDurationMinutes: 10_080 },
        ],
      }),
      makeQuotaAccount({
        accountKey: 'acct-dsh',
        agentIds: ['dsh'],
        pluginId: 'dsh',
        label: 'DeepSeek',
        fetchedAt: DEMO_NOW - 10_000,
        windows: [],
        balances: [{ currency: 'CNY', total: '126.40', granted: '20.00', toppedUp: '106.40' }],
      }),
      makeQuotaAccount({
        accountKey: 'acct-kimi',
        agentIds: ['kimi'],
        pluginId: 'kimi',
        label: 'Kimi',
        eligibility: 'auth_required',
        status: 'auth_required',
        fetchedAt: null,
        freshness: 'none',
        windows: [],
      }),
    ],
    ...overrides,
  };
}

function renderSection(overrides: Partial<Parameters<typeof QuotaSection>[0]> = {}) {
  const props = {
    quota: makeQuota(),
    expanded: true,
    refreshing: new Set<string>(),
    loadState: 'ready' as const,
    refreshFailed: false,
    canRefresh: true,
    agentLabels: new Map([['codex', 'Codex'], ['codex-work', 'Codex Work']]),
    now: DEMO_NOW,
    onExpandedChange: vi.fn(),
    onRefresh: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
  return { ...render(<QuotaSection {...props} />), props };
}

const row = (container: HTMLElement, key: string) => container.querySelector(`[data-quota-row="${key}"]`) as HTMLElement;

describe('Official Quota section', () => {
  it('does not present a missing/loading response as an empty account list', () => {
    const { rerender, props } = renderSection({ quota: null, loadState: 'loading' });
    expect(screen.getByRole('status')).toHaveTextContent('Loading quota…');
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
    rerender(<QuotaSection {...props} loadState="error" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load quota.');
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading quota' }));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });

  it('keeps previously loaded rows on error, but does not show a previous empty result as current', () => {
    const { rerender, props } = renderSection({ loadState: 'error' });
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Showing the last loaded values.');
    rerender(<QuotaSection {...props} quota={{ asOf: DEMO_NOW, accounts: [] }} />);
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
  });

  it('is titled Official Quota, can be collapsed and reports expansion instead of querying', () => {
    const { props } = renderSection({ expanded: false });
    expect(screen.queryByText('ChatGPT')).toBeNull();
    const head = screen.getByRole('button', { name: /official quota/i });
    expect(head).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(head);
    expect(props.onExpandedChange).toHaveBeenCalledWith(true);
    expect(props.onRefresh).not.toHaveBeenCalled();
  });

  it('renders every window with its label, used ratio bar and reset time', () => {
    const { container } = renderSection();
    const chatgpt = row(container, 'acct-codex');
    expect(within(chatgpt).getByText('5h')).toBeInTheDocument();
    expect(within(chatgpt).getByText('22% used')).toBeInTheDocument();
    expect(within(chatgpt).getByText('Resets in 2h 15m')).toHaveAttribute('data-tip', expect.stringMatching(/^Resets /));
    expect(within(chatgpt).getByText('Weekly')).toBeInTheDocument();
    expect(within(chatgpt).getByText('59% used')).toBeInTheDocument();
    expect(within(chatgpt).getByText('Resets Sun 08:00')).toBeInTheDocument();
    const bars = chatgpt.querySelectorAll<HTMLElement>('.ui-meter i');
    expect([...bars].map(bar => bar.style.width)).toEqual(['22%', '59%']);
    // One quiet fill for every provider, none with a colour of its own.
    expect([...bars].map(bar => [bar.style.background, bar.parentElement!.className])).toEqual([['', 'ui-meter ui-tone-neutral'], ['', 'ui-meter ui-tone-neutral']]);
  });

  it('keeps long labels that differ only at the end distinguishable, with the full label as tooltip', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [makeQuotaAccount({ accountKey: 'acct-agy', windows: [
      { id: 'g5', label: 'Gemini Models 5h', usedRatio: 0.03, resetAt: null, windowDurationMinutes: 300 },
      { id: 'gw', label: 'Gemini Models Weekly', usedRatio: 0.44, resetAt: null, windowDurationMinutes: 10_080 },
    ] })] }) });
    const wins = [...row(container, 'acct-agy').querySelectorAll<HTMLElement>('[data-quota-window]')];
    expect(wins.map(win => win.querySelector('[data-win-part="tag"]')?.textContent)).toEqual(['5h', 'Weekly']);
    expect(wins.map(win => win.querySelector('[data-win-part="label"]')?.getAttribute('data-tip'))).toEqual(['Gemini Models 5h', 'Gemini Models Weekly']);
    expect(wins.map(win => win.getAttribute('aria-label'))).toEqual(['Gemini Models 5h: 3% used', 'Gemini Models Weekly: 44% used']);
  });

  it('marks near-limit windows amber from 80% and red from 95%', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [makeQuotaAccount({ windows: [
      { id: 'a', label: '5h', usedRatio: 0.79, resetAt: null, windowDurationMinutes: 300 },
      { id: 'b', label: 'Weekly', usedRatio: 0.82, resetAt: null, windowDurationMinutes: 10_080 },
      { id: 'c', label: 'Monthly', usedRatio: 0.96, resetAt: null, windowDurationMinutes: 43_200 },
    ] })] }) });
    const tones = [...row(container, 'acct-codex').querySelectorAll('[data-quota-window]')].map(win => win.getAttribute('data-quota-tone'));
    expect(tones).toEqual(['normal', 'warn', 'danger']);
    expect([...row(container, 'acct-codex').querySelectorAll('.ui-meter')].map(bar => bar.className.replace('ui-meter ', ''))).toEqual(['ui-tone-neutral', 'ui-tone-warning', 'ui-tone-danger']);
  });

  it('shows a null used ratio as not reported, without a bar', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [makeQuotaAccount({
      windows: [{ id: 'm', label: 'Monthly', usedRatio: null, resetAt: null, windowDurationMinutes: null }],
    })] }) });
    expect(screen.getByText('Not reported')).toBeInTheDocument();
    expect(container.querySelectorAll('.ui-meter')).toHaveLength(0);
  });

  it('keeps balances as decimal strings with granted and topped-up detail', () => {
    const { container } = renderSection();
    const deepseek = row(container, 'acct-dsh');
    expect(within(deepseek).getByText('Balance')).toBeInTheDocument();
    expect(within(deepseek).getByText('¥126.40')).toBeInTheDocument();
    expect(within(deepseek).getByText('Granted ¥20.00 · Topped up ¥106.40')).toBeInTheDocument();
  });

  it('matches accounts to local agents by agentIds, not by label', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [makeQuotaAccount({
      label: 'Codex Work', agentIds: ['codex', 'codex-work', 'not-local'],
    })] }) });
    const account = row(container, 'acct-codex');
    // "Codex Work" repeats the account label, so only the other match is listed.
    expect(within(account).getByText('Codex')).toBeInTheDocument();
    expect(within(account).getAllByText('Codex Work')).toHaveLength(1);
  });

  it('lists every matched local agent under a differently named account', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [makeQuotaAccount({
      label: 'ChatGPT Plus', agentIds: ['codex-work', 'codex'],
    })] }) });
    expect(within(row(container, 'acct-codex')).getByText('Codex Work, Codex')).toBeInTheDocument();
  });

  it('labels fresh, stale, unknown and error states distinctly', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [
      makeQuotaAccount({ accountKey: 'fresh', fetchedAt: DEMO_NOW - 3 * 60_000 }),
      makeQuotaAccount({ accountKey: 'stale', status: 'stale', freshness: 'stale', error: 'timeout' }),
      makeQuotaAccount({ accountKey: 'ready-stale', status: 'ready', freshness: 'stale', fetchedAt: DEMO_NOW - 20 * 60_000 }),
      makeQuotaAccount({ accountKey: 'unknown', status: 'unverified', eligibility: 'unverified', freshness: 'none', fetchedAt: null, windows: [] }),
      makeQuotaAccount({ accountKey: 'error', status: 'error', freshness: 'none', error: 'rate_limited', fetchedAt: null, windows: [] }),
    ] }) });
    const badge = (key: string) => row(container, key).getAttribute('data-quota-badge');
    const pill = (key: string) => within(row(container, key)).queryByTestId('mb-quota-badge')?.textContent ?? null;
    // Healthy data stays quiet: a muted age, no pill.
    expect(badge('fresh')).toBe('fresh');
    expect(pill('fresh')).toBeNull();
    expect(within(row(container, 'fresh')).getByText('3m ago')).toBeInTheDocument();
    // Coloured pills are reserved for Stale and Error.
    expect(badge('stale')).toBe('stale');
    expect(pill('stale')).toBe('Stale');
    expect(within(row(container, 'stale')).getByText('Timed out')).toBeInTheDocument();
    expect(badge('ready-stale')).toBe('stale');
    expect(pill('ready-stale')).toBe('Stale');
    expect(within(row(container, 'ready-stale')).getByText('20m ago')).toBeInTheDocument();
    // Nothing to show: one line at the end, and why.
    expect(badge('unknown')).toBe('unknown');
    expect(row(container, 'unknown').getAttribute('data-quota-unavailable')).toBe('Not checked yet');
    expect(row(container, 'unknown').closest('[role="list"]')).toHaveAccessibleName('Accounts without quota data');
    expect(badge('error')).toBe('error');
    expect(pill('error')).toBe('Error');
    expect(within(row(container, 'error')).getByText('Rate limited')).toBeInTheDocument();
  });

  it('lists the accounts without quota data at the end, a line each, keeping Check again', () => {
    const { container, props } = renderSection({ quota: makeQuota({ accounts: [
      makeQuotaAccount(),
      makeQuotaAccount({ accountKey: 'acct-team', agentIds: ['team'], pluginId: 'claude', label: 'Team',
        eligibility: 'auth_required', status: 'auth_required', freshness: 'none', fetchedAt: null, windows: [] }),
      makeQuotaAccount({ accountKey: 'acct-dsh', agentIds: ['dsh'], pluginId: 'dsh', label: 'Harness',
        eligibility: 'unsupported', status: 'unsupported', freshness: 'none', fetchedAt: null, windows: [] }),
    ] }) });
    const list = screen.getByRole('list', { name: 'Accounts without quota data' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map(item => [item.getAttribute('data-quota-row'), item.getAttribute('data-quota-unavailable')])).toEqual([
      ['acct-team', 'Sign in required'],
      ['acct-dsh', 'Not supported'],
    ]);
    expect([...container.querySelectorAll('[data-quota-row]')].map(one => one.getAttribute('data-quota-row'))).toEqual(['acct-codex', 'acct-team', 'acct-dsh']);
    expect(container.textContent).not.toMatch(/No quota data|unlimited/i);
    const check = within(list).getByRole('button', { name: 'Refresh Team' });
    expect(check).toHaveAttribute('data-tip', 'Check again');
    expect(within(list).queryByRole('button', { name: 'Refresh Harness' })).toBeNull();
    fireEvent.click(check);
    expect(props.onRefresh).toHaveBeenCalledWith('team');
  });

  it('never presents stale or unknown quota as unlimited', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [
      makeQuotaAccount({ accountKey: 'stale', status: 'stale', freshness: 'stale', windows: [], balances: [] }),
      makeQuotaAccount({ accountKey: 'unknown', status: 'unverified', eligibility: 'unverified', freshness: 'none', fetchedAt: null, windows: [] }),
    ] }) });
    expect(container.textContent).not.toMatch(/unlimited|no limit/i);
    // Stale keeps its sign; unknown says why it has no data.
    expect(within(row(container, 'stale')).getByText('Stale')).toBeInTheDocument();
    expect(row(container, 'stale').querySelectorAll('.ui-meter')).toHaveLength(0);
    expect(within(row(container, 'unknown')).getByText('Not checked yet')).toBeInTheDocument();
  });

  it('offers an explicit Refresh per agent that reports the agent id only on click', () => {
    const { props } = renderSection();
    expect(props.onRefresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh ChatGPT' }));
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect(props.onRefresh).toHaveBeenCalledWith('codex');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Kimi' }));
    expect(props.onRefresh).toHaveBeenLastCalledWith('kimi');
  });

  it('disables and spins Refresh while that agent is in flight, keeping retained values', () => {
    const { container } = renderSection({ refreshing: new Set(['codex']) });
    const button = screen.getByRole('button', { name: 'Refresh ChatGPT' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button.querySelector('.ui-spin')).not.toBeNull();
    expect(screen.getByText('22% used')).toBeInTheDocument();
    expect(within(row(container, 'acct-codex')).getByText('Refreshing…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh DeepSeek' })).not.toBeDisabled();
    expect(row(container, 'acct-codex')).toHaveAttribute('aria-busy', 'true');
  });

  it('disables Refresh while the Host reports a check in progress', () => {
    renderSection({ quota: makeQuota({ accounts: [makeQuotaAccount({ status: 'loading', freshness: 'none', windows: [] })] }) });
    expect(screen.getByRole('button', { name: 'Refresh ChatGPT' })).toBeDisabled();
    expect(screen.getByText('Checking…')).toBeInTheDocument();
  });

  it('hides Refresh for unsupported accounts, accounts without an agent, and on a v1 bridge', () => {
    const { rerender, props } = renderSection({ quota: makeQuota({ accounts: [
      makeQuotaAccount({ accountKey: 'acct-grok', agentIds: ['grok'], pluginId: 'grok', label: 'Grok',
        eligibility: 'unsupported', status: 'unsupported', fetchedAt: null, freshness: 'none', windows: [] }),
      makeQuotaAccount({ accountKey: 'acct-orphan', agentIds: [], label: 'Orphan' }),
    ] }) });
    expect(screen.getByText('Not supported')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /refresh grok/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /refresh orphan/i })).toBeNull();
    rerender(<QuotaSection {...props} quota={makeQuota()} canRefresh={false} />);
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^refresh /i })).toBeNull();
  });

  it('uses the built-in logo for known agents and a monogram for other plugins', () => {
    const { container } = renderSection({ quota: makeQuota({ accounts: [
      makeQuotaAccount(),
      makeQuotaAccount({ accountKey: 'acct-acme', agentIds: ['acme'], pluginId: 'io.acme.relay', label: 'Acme Relay' }),
    ] }) });
    const imgs = [...row(container, 'acct-codex').querySelectorAll('img')].map(img => img.getAttribute('src'));
    expect(imgs).toEqual(['/api/proxies/codex/logo/light', '/api/proxies/codex/logo/dark']);
    expect(row(container, 'acct-acme').querySelectorAll('img')).toHaveLength(0);
    expect(within(row(container, 'acct-acme')).getAllByText('A').length).toBeGreaterThan(0);
  });

  it('shows the English empty state when no installed official accounts exist', () => {
    renderSection({ quota: { asOf: DEMO_NOW, accounts: [] } });
    expect(screen.getByText('No official accounts on installed agents')).toBeInTheDocument();
  });

  it('shows the last successful update time in the header', () => {
    renderSection();
    expect(screen.getByText(/^Updated /)).toBeInTheDocument();
  });
});

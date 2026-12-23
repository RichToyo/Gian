import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MenubarSnapshot, OfficialQuotaSnapshot, UsageSelection } from '@gian/shared';
import { MenubarRoot } from '../src/menubar/MenubarRoot.js';
import type { MenubarSnapshotV2 } from '../src/menubar/v2-types.js';
import {
  DEMO_NOW, deferred, makeBridge, makeBridgeV2, makeQuotaAccount, makeSnapshot, makeSnapshotV2, quotaOf, type Deferred,
} from './menubar-fixtures.js';

async function flush(): Promise<void> {
  await act(async () => {});
}

const unverified = () => makeQuotaAccount({ status: 'unverified', eligibility: 'unverified', freshness: 'none', fetchedAt: null, windows: [] });

afterEach(() => { vi.restoreAllMocks(); });

describe('MenubarRoot — V2 bridge (getSnapshotV2)', () => {
  it('reads getSnapshotV2 and never the v1 snapshot or pending IPC', async () => {
    const { bridge } = makeBridgeV2();
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    expect(bridge.getSnapshotV2).toHaveBeenCalledWith({ mode: 'calendar', period: 'day' });
    expect(bridge.getSnapshot).not.toHaveBeenCalled();
    expect(bridge.getPending).not.toHaveBeenCalled();
    expect(bridge.navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('mb-range-total').querySelector('.mb-tnum')).toHaveTextContent('75K');
    expect(screen.getByText('Cache reads not reported')).toBeInTheDocument();
    expect(screen.queryByText('Todo')).toBeNull();
  });

  it('shows the snapshot’s Official Quota cache when it is newer than getQuota', async () => {
    const { bridge } = makeBridgeV2({
      getQuota: vi.fn(async () => ({ asOf: DEMO_NOW - 1, accounts: [] })),
      getSnapshotV2: vi.fn(async (selection: UsageSelection) => makeSnapshotV2(selection, {
        officialQuota: { asOf: DEMO_NOW, accounts: [makeQuotaAccount()] },
      })),
    });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.getByText('22% used')).toBeInTheDocument();
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
  });

  it('discards a late V2 response for a superseded selection', async () => {
    const pending = new Map<string, Deferred<MenubarSnapshotV2>>();
    const { bridge } = makeBridgeV2({
      getSnapshotV2: vi.fn((selection: UsageSelection) => {
        const key = `${selection.mode}:${selection.period}`;
        if (!pending.has(key)) pending.set(key, deferred<MenubarSnapshotV2>());
        return pending.get(key)!.promise;
      }),
    });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Rolling' }));
    await flush();
    pending.get('rolling:day')!.resolve(makeSnapshotV2({ mode: 'rolling', period: 'day' }));
    await flush();
    expect(screen.getByText('Last 24 hours')).toBeInTheDocument();
    pending.get('calendar:day')!.resolve(makeSnapshotV2({ mode: 'calendar', period: 'day' }));
    await flush();
    expect(screen.getByText('Last 24 hours')).toBeInTheDocument();
    expect(bridge.setPreferences).toHaveBeenCalledWith({ showTokens: true, showTodoCount: true, selection: { mode: 'rolling', period: 'day' } });
  });

  it('never refreshes quota on mount, open, quota or local changes, and sets no polling timer', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const { bridge, emit } = makeBridgeV2({ getQuota: vi.fn(async () => quotaOf(unverified())) });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    act(() => emit({ type: 'opened' }));
    act(() => emit({ type: 'quota' }));
    act(() => emit({ type: 'local' }));
    await flush();
    expect(bridge.refreshQuota).not.toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(screen.getByText('Not checked yet')).toBeInTheDocument();
  });

  it('refreshes one agent on an explicit click and ignores clicks while it is in flight', async () => {
    const flight = deferred<OfficialQuotaSnapshot>();
    const { bridge } = makeBridgeV2({
      getQuota: vi.fn(async () => quotaOf(unverified())),
      refreshQuota: vi.fn(() => flight.promise),
    });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    const button = screen.getByRole('button', { name: 'Refresh ChatGPT' });
    fireEvent.click(button);
    await flush();
    expect(bridge.refreshQuota).toHaveBeenCalledWith('codex');
    expect(screen.getByRole('button', { name: 'Refresh ChatGPT' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh ChatGPT' }));
    await flush();
    expect(bridge.refreshQuota).toHaveBeenCalledTimes(1);
    flight.resolve({ asOf: DEMO_NOW + 1, accounts: [makeQuotaAccount()] });
    await flush();
    expect(screen.getByRole('button', { name: 'Refresh ChatGPT' })).not.toBeDisabled();
    expect(screen.getByText('22% used')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('treats HTTP 409 (refresh already in flight) quietly: no error, one passive re-read, no retry', async () => {
    const getQuota = vi.fn().mockResolvedValueOnce(quotaOf(unverified()))
      .mockResolvedValue({ asOf: DEMO_NOW + 5, accounts: [makeQuotaAccount({ status: 'loading', freshness: 'none', windows: [] })] });
    const conflict = Object.assign(new Error('Official quota refresh already in progress'), { status: 409 });
    const { bridge } = makeBridgeV2({ getQuota, refreshQuota: vi.fn(async () => { throw conflict; }) });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh ChatGPT' }));
    await flush();
    await flush();
    expect(bridge.refreshQuota).toHaveBeenCalledTimes(1);
    expect(getQuota).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Checking…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh ChatGPT' })).toBeDisabled();
  });

  it('recognises a 409 that only survives in the IPC error message', async () => {
    const getQuota = vi.fn(async () => quotaOf(unverified()));
    const { bridge } = makeBridgeV2({ getQuota, refreshQuota: vi.fn(async () => {
      throw new Error("Error invoking remote method 'menubar:quota-refresh': Error: HTTP 409");
    }) });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh ChatGPT' }));
    await flush();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getQuota).toHaveBeenCalledTimes(2);
  });

  it('reports any other refresh failure locally and keeps the last known rows', async () => {
    const { bridge } = makeBridgeV2({ getQuota: vi.fn(async () => quotaOf(makeQuotaAccount())),
      refreshQuota: vi.fn(async () => { throw new Error('Menubar Host unavailable'); }) });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh ChatGPT' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Some quotas could not be refreshed.');
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.queryByText(/can’t reach the gian host/i)).toBeNull();
  });

  it('does not overwrite a refreshed account list with an older cache response', async () => {
    const cached = deferred<OfficialQuotaSnapshot>();
    const refreshed = deferred<OfficialQuotaSnapshot>();
    const { bridge, emit } = makeBridgeV2({
      getQuota: vi.fn().mockResolvedValueOnce({ asOf: 1, accounts: [unverified()] }).mockImplementation(() => cached.promise),
      getSnapshotV2: vi.fn(async (selection: UsageSelection) => makeSnapshotV2(selection, { officialQuota: { asOf: 0, accounts: [] } })),
      refreshQuota: vi.fn(() => refreshed.promise),
    });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh ChatGPT' }));
    await flush();
    act(() => emit({ type: 'quota' }));
    await flush();
    refreshed.resolve({ asOf: 3, accounts: [makeQuotaAccount()] });
    await flush();
    cached.resolve({ asOf: 2, accounts: [] });
    await flush();
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
  });

  it('rechecks sign-in-required accounts only through their explicit refresh button', async () => {
    const { bridge } = makeBridgeV2({ getQuota: vi.fn(async () => quotaOf(makeQuotaAccount({
      eligibility: 'auth_required', status: 'auth_required', freshness: 'none', windows: [],
    }))) });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    expect(bridge.refreshQuota).not.toHaveBeenCalled();
    expect(screen.getByText('Sign in required')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh ChatGPT' }));
    await flush();
    expect(bridge.refreshQuota).toHaveBeenCalledWith('codex');
  });

  it('opened resets Official Quota to expanded and re-reads caches without refreshing', async () => {
    const { bridge, emit } = makeBridgeV2();
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: /official quota/i }));
    await flush();
    expect(screen.getByRole('button', { name: /official quota/i })).toHaveAttribute('aria-expanded', 'false');
    act(() => emit({ type: 'opened' }));
    await flush();
    expect(screen.getByRole('button', { name: /official quota/i })).toHaveAttribute('aria-expanded', 'true');
    expect(bridge.getSnapshotV2).toHaveBeenCalledTimes(2);
    expect(bridge.refreshQuota).not.toHaveBeenCalled();
  });

  it('clears stats with the current generation and an idempotency key', async () => {
    const { bridge } = makeBridgeV2();
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByText('Clear Token Stats…'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await flush();
    expect(bridge.clearUsage).toHaveBeenCalledTimes(1);
    const input = (bridge.clearUsage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(input.generation).toBe(1);
    expect(input.idempotencyKey).toMatch(/^[a-zA-Z0-9_.:-]{1,128}$/);
  });
});

describe('MenubarRoot — v1 fallback (no getSnapshotV2)', () => {
  it('loads preferences, appearance and the v1 snapshot on mount', async () => {
    const { bridge } = makeBridge();
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    expect(bridge.getPreferences).toHaveBeenCalledTimes(1);
    expect(bridge.getAppearance).toHaveBeenCalledTimes(1);
    expect(bridge.getSnapshot).toHaveBeenCalledWith({ mode: 'calendar', period: 'day' });
    expect(document.body.dataset.theme).toBe('dark');
    expect(document.body.dataset.skin).toBe('default-dark');
    expect(document.body.dataset.glass).toBe('off');
    expect(document.body.style.getPropertyValue('--frame-opacity')).toBe('100');
  });

  it('mirrors a light or gradient skin with the skin\'s own mode, never the legacy warm theme', async () => {
    for (const [skin, glass, opacity, kind] of [
      ['default-light', true, 62, 'solid'],
      ['opaline', false, 100, 'gradient'],
    ] as const) {
      const { bridge } = makeBridge({ getAppearance: vi.fn(async () => ({ skin, glass, opacity })) });
      const { unmount } = render(<MenubarRoot bridge={bridge} />);
      await flush();
      expect(document.body.dataset.theme).toBe('light');
      expect(document.body.dataset.skin).toBe(skin);
      expect(document.body.dataset.sidebarKind).toBe(kind);
      expect(document.body.dataset.glass).toBe(glass ? 'on' : 'off');
      expect(document.body.style.getPropertyValue('--frame-opacity')).toBe(String(opacity));
      unmount();
    }
  });

  it('maps v1 totals into the active view and ignores the pending (Todo) fields', async () => {
    const snapshot = makeSnapshot({ mode: 'calendar', period: 'day' }, {
      pendingTotal: 5,
      pending: [{ sessionId: 's-1', revision: 'r1', title: 'Fictional pending task', agentId: 'codex', pluginId: 'codex', reason: 'approval' }],
    });
    const { bridge, emit } = makeBridge({ getSnapshot: vi.fn(async () => snapshot) });
    const { container } = render(<MenubarRoot bridge={bridge} />);
    await flush();
    act(() => emit({ type: 'local' }));
    await flush();
    expect(screen.getByTestId('mb-range-total').querySelector('.mb-tnum')).toHaveTextContent('171K');
    expect(screen.queryByText('Fictional pending task')).toBeNull();
    expect(container.textContent).not.toMatch(/\bTodo\b|\b5 pending/);
    expect(bridge.getPending).not.toHaveBeenCalled();
  });

  it('shows Official Quota read-only: no Refresh action and no refresh call', async () => {
    const { bridge, emit } = makeBridge({ getQuota: vi.fn(async () => quotaOf(makeQuotaAccount(),
      { ...unverified(), accountKey: 'acct-kimi', agentIds: ['kimi'], pluginId: 'kimi', label: 'Kimi' })) });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    act(() => emit({ type: 'opened' }));
    await flush();
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.getByText('Not checked yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^refresh /i })).toBeNull();
    expect(bridge.refreshQuota).not.toHaveBeenCalled();
  });

  it('discards a late v1 response for a superseded selection', async () => {
    const pending = new Map<string, Deferred<MenubarSnapshot>>();
    const { bridge } = makeBridge({
      getSnapshot: vi.fn((selection: UsageSelection) => {
        const key = `${selection.mode}:${selection.period}`;
        if (!pending.has(key)) pending.set(key, deferred<MenubarSnapshot>());
        return pending.get(key)!.promise;
      }),
    });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Rolling' }));
    await flush();
    pending.get('rolling:day')!.resolve(makeSnapshot({ mode: 'rolling', period: 'day' }));
    await flush();
    expect(screen.getByText('Last 24 hours')).toBeInTheDocument();
    pending.get('calendar:day')!.resolve(makeSnapshot({ mode: 'calendar', period: 'day' }));
    await flush();
    expect(screen.getByText('Last 24 hours')).toBeInTheDocument();
  });

  it('keeps Official Quota loading/error separate from a healthy local Host and provides a retry', async () => {
    const waiting = deferred<OfficialQuotaSnapshot>();
    const getQuota = vi.fn().mockImplementationOnce(() => waiting.promise)
      .mockResolvedValue({ asOf: 2, accounts: [makeQuotaAccount()] });
    const { bridge } = makeBridge({ getQuota });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    expect(screen.getByRole('status')).toHaveTextContent('Loading quota…');
    waiting.reject(new Error('quota list failed'));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load quota.');
    expect(screen.queryByText(/can’t reach the gian host/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading quota' }));
    await flush();
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(bridge.refreshQuota).not.toHaveBeenCalled();
  });

  it('keeps known rows when a later cache read fails and ignores superseded read errors', async () => {
    const late = deferred<OfficialQuotaSnapshot>();
    const getQuota = vi.fn().mockResolvedValueOnce({ asOf: 1, accounts: [makeQuotaAccount()] })
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValue({ asOf: 3, accounts: [makeQuotaAccount()] });
    const { bridge, emit } = makeBridge({ getQuota });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    act(() => emit({ type: 'quota' }));
    await flush();
    act(() => emit({ type: 'quota' }));
    await flush();
    late.reject(new Error('older request failed'));
    await flush();
    expect(screen.queryByRole('alert')).toBeNull();
    getQuota.mockRejectedValueOnce(new Error('new read failed'));
    act(() => emit({ type: 'quota' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Showing the last loaded values.');
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
  });

  it('does not clear local-data failure merely because the quota list succeeds', async () => {
    const { bridge } = makeBridge({ getSnapshot: vi.fn(async () => { throw new Error('local snapshot failed'); }) });
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    expect(screen.getByText(/can’t reach the gian host/i)).toBeInTheDocument();
    expect(screen.getByText('No official accounts on installed agents')).toBeInTheDocument();
  });

  it('calls hide on Escape', async () => {
    const { bridge } = makeBridge();
    render(<MenubarRoot bridge={bridge} />);
    await flush();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(bridge.hide).toHaveBeenCalledTimes(1);
  });
});

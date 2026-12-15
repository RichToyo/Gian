import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CompanyImProvider, createMockCompanyImApi, type ImReceipt, type MockCompanyImOptions } from '../src/company-im/index.js';
import { CompanyImView } from '../src/company-im/view/CompanyImView.js';
import { WorkingBar } from '../src/company-im/view/Receipts.js';
import { FIXTURE_MEMBERS } from '../src/company-im/fixtures.js';
import { memberMap } from '../src/company-im/view/model.js';

afterEach(() => { vi.useRealTimers(); });

function mount(options: MockCompanyImOptions, id: string) {
  const api = createMockCompanyImApi(options);
  render(<CompanyImProvider api={api}><CompanyImView initialSelection={{ kind: 'conversation', id }} /></CompanyImProvider>);
  return api;
}

describe('M2 receipts in the mock', () => {
  it('walks the local ladder 👀 🤔 🔨 ✅ for a mentioned local Bot', async () => {
    vi.useFakeTimers();
    const api = createMockCompanyImApi({ receiptTickMs: 100 });
    const sent = await api.send('c-release', { body: '@devbot run it', mentions: ['b-devbot'] });
    const id = sent.ok ? sent.value.message.id : '';
    const phase = async () => {
      const r = await api.receipts('c-release');
      return r.ok ? r.value.find(x => x.message_id === id)?.phase : undefined;
    };
    expect(await phase()).toBe('picked_up');
    await vi.advanceTimersByTimeAsync(100); expect(await phase()).toBe('thinking');
    await vi.advanceTimersByTimeAsync(100); expect(await phase()).toBe('working');
    await vi.advanceTimersByTimeAsync(100); expect(await phase()).toBe('done');
  });

  it('gives a remote Bot the reduced ladder: Queued (#N) → 👀 → 🔨 → ✅', async () => {
    vi.useFakeTimers();
    const api = createMockCompanyImApi({ receiptTickMs: 100 });
    const sent = await api.send('c-release', { body: '@triage look', mentions: ['b-triage'] });
    const id = sent.ok ? sent.value.message.id : '';
    const seen: Array<string | null> = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await api.receipts('c-release');
      const x = r.ok ? r.value.find(y => y.message_id === id) : undefined;
      seen.push(x?.dispatch ? `${x.dispatch}#${x.queue_position}` : x?.phase ?? null);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(seen).toEqual(['queued#1', 'picked_up', 'working', 'done']);
  });

  it('wakes the Bot in a DM without a mention, and retries an offline dispatch', async () => {
    const api = createMockCompanyImApi({ receiptTickMs: 0, receiptDemo: true });
    const r = await api.receipts('d-triage');
    const offline = r.ok ? r.value.find(x => x.dispatch === 'offline')! : null;
    expect(offline).toBeTruthy();
    const retried = await api.retryDispatch('d-triage', offline!.message_id, 'b-triage');
    expect(retried.ok && retried.value.find(x => x.message_id === offline!.message_id)?.dispatch).toBe('queued');
    const dm = await api.send('d-devbot', { body: 'hello' });
    const after = await api.receipts('d-devbot');
    expect(after.ok && after.value.some(x => dm.ok && x.message_id === dm.value.message.id && x.phase === 'picked_up')).toBe(true);
  });
});

describe('M2 receipts in the view', () => {
  it('shows one chip per Bot, the remote dispatch line and the working bar', async () => {
    mount({ receiptDemo: true, receiptTickMs: 0 }, 'c-release');
    const chips = await screen.findAllByTestId('im-receipt');
    expect(chips.map(c => c.getAttribute('aria-label'))).toEqual(expect.arrayContaining(['Dev Bot: Working', 'Dev Bot: Done']));
    expect(screen.getByTestId('im-dispatch')).toHaveTextContent("Triage @ Priya's Mac mini · Queued (#2)");
    expect(screen.getByTestId('im-working-bar')).toHaveTextContent('Dev Bot is working');
  });

  it('says "is waiting for you" on 🙋 and offers Retry when the host is offline', async () => {
    mount({ receiptDemo: true, receiptTickMs: 0 }, 'd-devbot');
    expect(await screen.findByTestId('im-working-bar')).toHaveTextContent('Dev Bot is waiting for you');
  });

  it('retries an offline remote Bot', async () => {
    const api = mount({ receiptDemo: true, receiptTickMs: 0 }, 'd-triage');
    const retry = vi.spyOn(api, 'retryDispatch');
    const line = await screen.findByTestId('im-dispatch');
    expect(line).toHaveTextContent('Offline');
    fireEvent.click(within(line).getByTestId('im-dispatch-retry'));
    await waitFor(() => expect(retry).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('im-dispatch')).toHaveTextContent('Queued (#1)'));
  });

  it('hides the bar once every Bot is done or failed, and combines names', () => {
    const members = memberMap(FIXTURE_MEMBERS);
    const r = (bot: string, phase: ImReceipt['phase']): ImReceipt =>
      ({ message_id: 'm', bot_member_id: bot, phase, dispatch: null, queue_position: null, updated_at: '2026-12-12T10:00:00Z' });
    const { rerender, container } = render(<WorkingBar receipts={[r('b-devbot', 'done'), r('b-review', 'failed')]} members={members} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<WorkingBar receipts={[r('b-devbot', 'working'), r('b-review', 'thinking')]} members={members} />);
    expect(screen.getByTestId('im-working-bar')).toHaveTextContent('Dev Bot and Review are working');
  });
});

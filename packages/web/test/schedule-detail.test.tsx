/**
 * The form of an automation (Issue #51) through the Codex-style structured
 * frequency card (2026-09-15 owner: Repeat = once/interval/custom, custom
 * compiles to cron, no raw cron input), the read-only "Runs in" row with the
 * Open chat jump, expected_revision + Idempotency-Key on save, and the 409
 * conflict notice + canonical reload. The details and their runs are in
 * automation-details.test.tsx.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { Session } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { useScheduleDetail } from '../src/controllers/use-schedules.js';
import { notifyScheduleChanged } from '../src/presentation/schedule-sync.js';
import { DefinitionForm } from '../src/views/ScheduleDetail.js';
import { mockFetch } from './setup.js';
import { createOperationHarness } from './operation-test-utils.js';
import {
  createFetchRouter,
  jsonResponse,
  makeSchedule,
  scheduleErrorResponse,
} from './schedule-fixtures.js';

const CONTROL_SESSION = {
  id: 'session-1',
  executor: 'claude',
  status: 'done',
} as unknown as Session;

/** The form over the Host's automation, read again after a save (as in the Edit sheet). */
function Form({ session, onOpenConversation }: { session: Session | null; onOpenConversation: (sessionId: string) => void }) {
  const detail = useScheduleDetail('sch-1');
  return detail.schedule && (
    <>
      <DefinitionForm schedule={detail.schedule} controlSession={session} onOpenConversation={onOpenConversation} onSaved={() => void detail.refresh()} />
      <output data-testid="revision">{detail.schedule.revision}</output>
    </>
  );
}

function renderDetail(harness: ReturnType<typeof createOperationHarness>, props: Partial<Parameters<typeof Form>[0]> = {}) {
  const ui: ReactElement = <LocaleProvider locale="en"><Form session={CONTROL_SESSION} onOpenConversation={() => undefined} {...props} /></LocaleProvider>;
  return render(ui, { wrapper: harness.wrapper });
}

/** Standard routes: definition GET and PATCH. */
function detailRouter(options: {
  schedule?: ReturnType<typeof makeSchedule>;
  patch?: (call: { body: unknown }) => Response;
} = {}) {
  const schedule = options.schedule ?? makeSchedule();
  return createFetchRouter([
    {
      match: (url, method) => url === '/api/schedules/sch-1' && method === 'PATCH',
      respond: call => options.patch
        ? options.patch(call)
        : jsonResponse({ ...schedule, revision: schedule.revision + 1 }),
    },
    {
      match: (url, method) => url.startsWith('/api/schedules/sch-1/runs') && method === 'GET',
      respond: () => jsonResponse({ runs: [], next_cursor: null }),
    },
    {
      match: (url, method) => url === '/api/schedules/sch-1' && method === 'GET',
      respond: () => jsonResponse(schedule),
    },
  ]);
}

describe('The form of an automation', () => {
  it('loads the definition, edits fields, and saves with expected_revision', async () => {
    const router = detailRouter();
    mockFetch(router.handler);
    renderDetail(createOperationHarness());

    const nameInput = await screen.findByTestId('schedule-field-name');
    expect(nameInput).toHaveValue('Nightly digest');
    // Immutable binding is rendered read-only in the "Runs in" row, next to
    // the Open chat jump — never as an input.
    expect(screen.getByTestId('schedule-conversation')).toHaveTextContent('Release watch — Claude · Gian');
    expect(screen.getByTestId('schedule-open-chat')).toBeEnabled();
    // It keeps the time zone it was made for (0.8, C5), wherever it is edited.
    expect(screen.getByTestId('schedule-field-timezone')).toHaveValue('Asia/Shanghai');

    const save = screen.getByTestId('schedule-save');
    expect(save).toBeDisabled();
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, 'Morning digest');
    expect(save).toBeEnabled();
    await userEvent.click(save);

    await waitFor(() => {
      expect(router.calls.some(call => call.method === 'PATCH')).toBe(true);
    });
    const patch = router.calls.find(call => call.method === 'PATCH')!;
    expect(patch.headers['idempotency-key']).toBeTruthy();
    expect(patch.body).toMatchObject({
      expected_revision: 3,
      name: 'Morning digest',
      trigger: { kind: 'cron', expression: '0 9 * * *' },
      timezone: 'Asia/Shanghai',
      misfire_policy: 'skip',
    });
    // Canonical reload follows the confirmed save.
    await waitFor(() => {
      expect(router.calls.filter(call => call.url === '/api/schedules/sch-1' && call.method === 'GET').length)
        .toBeGreaterThan(1);
    });
  });

  it('keeps what is typed in the moment the form appears', async () => {
    mockFetch(detailRouter().handler);
    const typed = new Promise<void>(resolve => {
      // Right after React put the field there, before its effects ran.
      const seen = new MutationObserver(() => {
        const input = screen.queryByTestId('schedule-field-name');
        if (!input) return;
        seen.disconnect();
        fireEvent.change(input, { target: { value: 'Typed at once' } });
        resolve();
      });
      seen.observe(document.body, { childList: true, subtree: true });
    });
    renderDetail(createOperationHarness());
    await typed;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(screen.getByTestId('schedule-field-name')).toHaveValue('Typed at once');
    expect(screen.getByTestId('schedule-save')).toBeEnabled();
  });

  it('an untouched form follows a change made elsewhere, the time zone too; a touched one stays', async () => {
    let schedule = makeSchedule();
    mockFetch(createFetchRouter([
      { match: url => url.includes('/runs'), respond: () => jsonResponse({ runs: [], next_cursor: null }) },
      { match: url => url === '/api/schedules/sch-1', respond: () => jsonResponse(schedule) },
    ]).handler);
    renderDetail(createOperationHarness());
    const name = await screen.findByTestId('schedule-field-name');
    const change = (over: Partial<typeof schedule>) => {
      schedule = { ...schedule, ...over, revision: schedule.revision + 1 };
      act(() => notifyScheduleChanged({ type: 'schedule:changed', reason: 'updated', schedule_id: 'sch-1', revision: schedule.revision }));
    };
    change({ name: 'Evening digest', timezone: 'Europe/Lisbon' });
    await waitFor(() => expect(name).toHaveValue('Evening digest'));
    expect(screen.getByTestId('schedule-field-timezone')).toHaveValue('Europe/Lisbon');
    await userEvent.type(name, '!');
    change({ name: 'Noon digest' });
    await waitFor(() => expect(screen.getByTestId('revision')).toHaveTextContent('5'));
    expect(name).toHaveValue('Evening digest!');
  });

  it('opens the control conversation from the Runs in row', async () => {
    const router = detailRouter();
    mockFetch(router.handler);
    const onOpenConversation = vi.fn();
    renderDetail(createOperationHarness(), { onOpenConversation });
    await screen.findByTestId('schedule-field-name');

    await userEvent.click(screen.getByTestId('schedule-open-chat'));
    expect(onOpenConversation).toHaveBeenCalledWith('session-1');
  });

  it('disables Open chat when the control conversation is gone', async () => {
    const router = detailRouter();
    mockFetch(router.handler);
    renderDetail(createOperationHarness(), { session: null });
    await screen.findByTestId('schedule-field-name');

    expect(screen.getByTestId('schedule-open-chat')).toBeDisabled();
  });

  it('edits all three repeat modes (custom compiles to cron)', async () => {
    const router = detailRouter();
    mockFetch(router.handler);
    renderDetail(createOperationHarness());
    await screen.findByTestId('schedule-field-name');

    // interval: value + unit → every_ms (2 hours).
    await userEvent.selectOptions(screen.getByTestId('schedule-repeat'), 'interval');
    const value = screen.getByTestId('schedule-trigger-interval-value');
    await userEvent.clear(value);
    await userEvent.type(value, '2');
    await userEvent.selectOptions(screen.getByTestId('schedule-trigger-interval-unit'), 'hours');
    await userEvent.click(screen.getByTestId('schedule-save'));
    await waitFor(() => {
      const patch = router.calls.find(call => call.method === 'PATCH');
      expect(patch?.body).toMatchObject({
        trigger: { kind: 'interval', every_ms: 7_200_000 },
      });
    });

    // once: datetime-local → RFC3339 instant.
    await userEvent.selectOptions(screen.getByTestId('schedule-repeat'), 'once');
    const at = screen.getByTestId('schedule-trigger-once-at');
    await userEvent.clear(at);
    await userEvent.type(at, '2026-10-01T08:30');
    await userEvent.click(screen.getByTestId('schedule-save'));
    await waitFor(() => {
      const patches = router.calls.filter(call => call.method === 'PATCH');
      const last = patches[patches.length - 1]!;
      expect((last.body as { trigger: { kind: string; at: string } }).trigger.kind).toBe('once');
      expect((last.body as { trigger: { at: string } }).trigger.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    // custom daily: structured time row → compiled cron expression.
    await userEvent.selectOptions(screen.getByTestId('schedule-repeat'), 'custom');
    await userEvent.selectOptions(screen.getByTestId('schedule-repeats'), 'daily');
    // jsdom sanitizes <input type="time"> per keystroke, so set the final
    // valid value in one change event instead of typing.
    fireEvent.change(screen.getByTestId('schedule-custom-time'), { target: { value: '09:30' } });
    await userEvent.click(screen.getByTestId('schedule-save'));
    await waitFor(() => {
      const patches = router.calls.filter(call => call.method === 'PATCH');
      expect(patches[patches.length - 1]!.body).toMatchObject({
        trigger: { kind: 'cron', expression: '30 9 * * *' },
      });
    });

    // custom hourly: every 2 hours at minute 5.
    await userEvent.selectOptions(screen.getByTestId('schedule-repeats'), 'hourly');
    // The onChange clamps empty strings back to the minimum while typing, so
    // set the final values with single change events.
    fireEvent.change(screen.getByTestId('schedule-custom-every'), { target: { value: '2' } });
    fireEvent.change(screen.getByTestId('schedule-custom-minute'), { target: { value: '5' } });
    await userEvent.click(screen.getByTestId('schedule-save'));
    await waitFor(() => {
      const patches = router.calls.filter(call => call.method === 'PATCH');
      expect(patches[patches.length - 1]!.body).toMatchObject({
        trigger: { kind: 'cron', expression: '5 */2 * * *' },
      });
    });
  });

  it('shows an unparseable cron read-only until converted to structured editing', async () => {
    const router = detailRouter({
      schedule: makeSchedule({ trigger: { kind: 'cron', expression: '0 9 * * 1-5' } }),
    });
    mockFetch(router.handler);
    renderDetail(createOperationHarness());
    await screen.findByTestId('schedule-field-name');

    // The raw expression renders read-only; the structured rows stay hidden.
    expect(screen.getByTestId('schedule-cron-raw')).toHaveTextContent('0 9 * * 1-5');
    expect(screen.queryByTestId('schedule-repeats')).toBeNull();

    await userEvent.click(screen.getByTestId('schedule-cron-convert'));
    expect(screen.getByTestId('schedule-repeats')).toBeInTheDocument();

    // Saving after the conversion compiles the default structured spec.
    await userEvent.click(screen.getByTestId('schedule-save'));
    await waitFor(() => {
      const patch = router.calls.find(call => call.method === 'PATCH');
      expect(patch?.body).toMatchObject({
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      });
    });
  });

  it('preserves an interval anchor when editing unrelated fields', async () => {
    const anchor = '2026-09-01T00:00:00.000Z';
    const router = detailRouter({
      schedule: makeSchedule({
        trigger: { kind: 'interval', every_ms: 3_600_000, anchor_at: anchor },
      }),
    });
    mockFetch(router.handler);
    renderDetail(createOperationHarness());

    const nameInput = await screen.findByTestId('schedule-field-name');
    await userEvent.type(nameInput, ' updated');
    await userEvent.click(screen.getByTestId('schedule-save'));

    await waitFor(() => {
      const patch = router.calls.find(call => call.method === 'PATCH');
      expect(patch?.body).toMatchObject({
        trigger: { kind: 'interval', every_ms: 3_600_000, anchor_at: anchor },
      });
    });
  });

  it('blocks an interval below the 5-minute floor', async () => {
    const router = detailRouter();
    mockFetch(router.handler);
    renderDetail(createOperationHarness());
    await screen.findByTestId('schedule-field-name');

    await userEvent.selectOptions(screen.getByTestId('schedule-repeat'), 'interval');
    const value = screen.getByTestId('schedule-trigger-interval-value');
    await userEvent.clear(value);
    await userEvent.type(value, '1');
    expect(screen.getByTestId('schedule-interval-hint')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('schedule-save'));
    expect(screen.getByTestId('schedule-form-error')).toHaveTextContent('minimum interval is 5 minutes');
    expect(router.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('shows the conflict notice and reloads canonical state on a 409', async () => {
    const router = detailRouter({
      patch: () => scheduleErrorResponse('SCHEDULE_REVISION_CONFLICT', 409, 'stale revision'),
    });
    mockFetch(router.handler);
    renderDetail(createOperationHarness());

    const nameInput = await screen.findByTestId('schedule-field-name');
    await userEvent.type(nameInput, 'x');
    await userEvent.click(screen.getByTestId('schedule-save'));

    await screen.findByTestId('schedule-conflict');
    expect(screen.getByTestId('schedule-conflict'))
      .toHaveTextContent('changed elsewhere');
    // The conflict reloads the canonical definition.
    await waitFor(() => {
      expect(router.calls.filter(call => call.url === '/api/schedules/sch-1' && call.method === 'GET').length)
        .toBeGreaterThan(1);
    });
  });

  it('renders archived schedules read-only', async () => {
    const router = detailRouter({
      schedule: makeSchedule({ status: 'archived', archived_at: '2026-09-02T00:00:00.000Z' }),
    });
    mockFetch(router.handler);
    renderDetail(createOperationHarness());
    const nameInput = await screen.findByTestId('schedule-field-name');
    expect(nameInput).toBeDisabled();
    expect(screen.queryByTestId('schedule-save')).toBeNull();
  });
});

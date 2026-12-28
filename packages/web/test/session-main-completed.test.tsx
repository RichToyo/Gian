import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { QueueEntry, TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { fakeResizeObserver, sized } from './scroller-layout.js';
import { clearComposerCapabilityCaches, fetchSteerCached } from '../src/components/composer/capabilities.js';

vi.mock('../src/api.js', () => {
  const never = () => new Promise<never>(() => {});
  return {
    loadChanged: never,
    loadProxyModels: never,
    loadProxyCapabilities: async () => ({ capabilities: { 'turn.steer': 1 } }),
    loadSlashCommands: never,
    loadSessionSlashCommands: never,
    loadNativeConfig: never,
    loadAgents: async () => [],
  };
});

beforeEach(async () => {
  clearComposerCapabilityCaches();
  await fetchSteerCached('codex');
});

const workspace: Workspace = {
  id: 'workspace-contract',
  name: 'Contract workspace',
  path: '/tmp/contract-workspace',
  sort_order: 0,
  hidden: 0,
  pinned: 0,
  created_at: '2026-08-08T00:00:00.000Z',
  updated_at: '2026-08-08T00:00:00.000Z',
};

const queuedFollowUp: QueueEntry[] = [{ id: 'queue-closed-session', text: 'queued follow-up' }];

function sessionCallbacks() {
  return {
    onSend: vi.fn(),
    onSendSkill: vi.fn(),
    onStop: vi.fn(),
    onApprove: vi.fn(),
    onQueueAdd: vi.fn(),
    onQueueRemove: vi.fn(),
    onQueueUpdate: vi.fn(),
    onQueueClear: vi.fn(),
    onQueueSendNow: vi.fn(),
    onSteer: vi.fn(),
    onSetMode: vi.fn(),
    onSetModel: vi.fn(),
    onSetEffort: vi.fn(),
    onSetServiceTier: vi.fn(),
    onSetNativeConfig: vi.fn(),
    onReopen: vi.fn(),
    onShowChanges: vi.fn(),
    onShowLastTurnChanges: vi.fn(),
  };
}

function sessionMainElement(
  session: Session,
  items: TranscriptItem[],
  queue: QueueEntry[],
  callbacks: ReturnType<typeof sessionCallbacks>,
) {
  return (
    <LocaleProvider locale="en">
      <SessionMain
        session={session}
        workspace={workspace}
        items={items}
        hydrated
        pending={false}
        queue={queue}
        workingTreeId={null}
        branch={null}
        {...callbacks}
      />
    </LocaleProvider>
  );
}

function expectReadOnlyQueue(): void {
  const drawer = screen.getByText('queued follow-up').closest('.queue-drawer');
  expect(drawer).not.toBeNull();
  const queueUi = within(drawer as HTMLElement);
  expect(queueUi.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();
  expect(queueUi.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
  expect(queueUi.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  expect(queueUi.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
}

function renderSession(session: Session, queue: QueueEntry[] = []) {
  const callbacks = sessionCallbacks();
  render(sessionMainElement(session, [], queue, callbacks));
  return callbacks;
}

describe('Session transcript isolation', () => {
  beforeEach(() => localStorage.clear());

  it('remounts transcript-local card state when the session changes', async () => {
    const callbacks = sessionCallbacks();
    const sessionA = sessionContractFixture({ id: 'session-a', status: 'done' });
    const sessionB = sessionContractFixture({ id: 'session-b', status: 'done' });
    const reasoning = (text: string): TranscriptItem => ({
      kind: 'reasoning', id: 'provider-reused-id', variant: 'full',
      text, ts: 1_000, turn: 1,
    });
    const view = render(sessionMainElement(sessionA, [reasoning('thought from A')], [], callbacks));

    await userEvent.click(screen.getByText('thought from A'));
    expect(view.container.querySelector('.trow-detail')).toHaveTextContent('thought from A');

    view.rerender(sessionMainElement(sessionB, [reasoning('thought from B')], [], callbacks));
    expect(screen.queryByText('thought from A')).not.toBeInTheDocument();
    expect(screen.getByText('thought from B')).toBeInTheDocument();
    expect(view.container.querySelector('.trow-detail')).toBeNull();
  });

  it('a transcript at its end stays there when a picture in the last answer arrives, but not what is unfolded by hand or searched', async () => {
    const { paint } = fakeResizeObserver();
    try {
      const thought: TranscriptItem = { kind: 'reasoning', id: 'r1', variant: 'full', text: 'a thought', ts: 1_000, turn: 1 };
      const answer: TranscriptItem = { kind: 'assistant', id: 'a1', text: 'Here it is.', exec: 'codex', ts: 2_000, turn: 1 };
      render(sessionMainElement(sessionContractFixture({ id: 'session-a', status: 'done' }), [thought, answer], [], sessionCallbacks()));
      const scroller = document.querySelector<HTMLElement>('.main-scroll')!;
      const box = sized(scroller, { view: 309, width: 600, all: 1408 });
      const list = scroller.firstElementChild!;
      const at = (top: number) => { scroller.scrollTop = top; fireEvent.scroll(scroller); };
      paint(scroller);
      at(1099);
      box.all += 240;
      paint(list);
      expect(scroller.scrollTop).toBe(1099 + 240);
      await userEvent.click(screen.getByText('a thought'));
      box.all += 60;
      paint(list);
      expect(scroller.scrollTop).toBe(1099 + 240);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a transcript left at its end stays there when the composer grows, one further up keeps its place', () => {
    const { paint } = fakeResizeObserver();
    try {
      renderSession(sessionContractFixture({ id: 'session-a', status: 'done' }));
      const scroller = document.querySelector<HTMLElement>('.main-scroll')!;
      const box = sized(scroller, { view: 309, width: 600, all: 1408 });
      paint(scroller);
      for (const [top, then] of [[1099, 1099 + 119], [366, 366]] as const) {
        box.view = 309;
        paint(scroller);
        scroller.scrollTop = top;
        fireEvent.scroll(scroller);
        box.view = 190;
        paint(scroller);
        expect(scroller.scrollTop).toBe(then);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('SES-COMPLETE-001: completed Session composer', () => {
  beforeEach(() => localStorage.clear());

  it('hard-disables input, exposes the reason, and offers the reopen action', async () => {
    const callbacks = renderSession(sessionContractFixture({
      status: 'done',
      completed_at: '2026-08-08T01:00:00.000Z',
    }), queuedFollowUp);

    expect(screen.getByText('This session is completed. Reopen it to send more messages.'))
      .toBeVisible();
    expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'false');
    // Not "Turn running — message will be queued…": nothing is running.
    expect(screen.getByRole('textbox'))
      .toHaveAttribute('aria-placeholder', 'Reopen this conversation to send a message');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add files and more' })).toBeDisabled();
    expectReadOnlyQueue();

    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(callbacks.onReopen).toHaveBeenCalledTimes(1);
    expect(callbacks.onSend).not.toHaveBeenCalled();
    expect(callbacks.onQueueAdd).not.toHaveBeenCalled();
  });

  it('keeps an ordinary completed turn editable when the user completion flag is absent', () => {
    renderSession(sessionContractFixture({ status: 'done', completed_at: null }));

    expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'true');
    expect(screen.queryByText('This session is completed. Reopen it to send more messages.'))
      .not.toBeInTheDocument();
  });
});

describe('WT-003: finalized worktree Session composer', () => {
  beforeEach(() => localStorage.clear());

  for (const outcome of ['merged', 'discarded'] as const) {
    it(`stays fully interactive after the worktree is ${outcome} (ADR-0080)`, async () => {
      renderSession(sessionContractFixture({
        status: 'done',
        branch: 'worktree/finalized',
        base_branch: 'main',
        worktree_path: null,
        worktree_outcome: outcome,
      }), queuedFollowUp);

      // A finalized worktree outcome is legacy metadata: no banner, and the
      // session resumes exactly like an ordinary open session.
      expect(document.querySelector('.session-banner')).not.toBeInTheDocument();
      expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'true');
      const drawer = screen.getByText('queued follow-up').closest('.queue-drawer');
      expect(drawer).not.toBeNull();
      const queueUi = within(drawer as HTMLElement);
      expect(await queueUi.findByRole('button', { name: 'Send now' })).toBeInTheDocument();
      expect(queueUi.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
      expect(queueUi.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
      expect(queueUi.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
    });
  }
});

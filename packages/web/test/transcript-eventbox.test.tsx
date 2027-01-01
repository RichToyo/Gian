// Stable Working / terminal Turn boundary (Issue #116), plus the unchanged
// Panel-2 event-feed projection and in-place row drill-down.

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AgentSpawnItem,
  ApprovalItem,
  CommandItem,
  DiffItem,
  FileReadItem,
  MsgItem,
  ReasoningItem,
  StatusItem,
  ToolItem,
  TranscriptItem,
} from '../src/types.js';
import { Transcript } from '../src/transcript/Transcript.js';
import { ChatContextPanel } from '../src/components/ChatContextPanel.js';
import { EventFeed } from '../src/transcript/EventFeed.js';
import { ChatPanelOpenContext } from '../src/presentation/chat-panel.js';

function userMsg(overrides: Partial<MsgItem> = {}): MsgItem {
  return { kind: 'user', id: 'u-1', text: 'do the thing', exec: 'claude', ts: 500, turn: 1, ...overrides };
}

function assistantMsg(overrides: Partial<MsgItem> = {}): MsgItem {
  return { kind: 'assistant', id: 'a-1', text: 'working on it', exec: 'claude', ts: 800, turn: 1, ...overrides };
}

function tool(overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    kind: 'tool', id: 'tool-1', name: 'Read', summary: '{"file_path":"/w/a.ts"}',
    status: 'success', output: 'file body', ts: 1_000, turn: 1, ...overrides,
  };
}

function command(overrides: Partial<CommandItem> = {}): CommandItem {
  return {
    kind: 'command', id: 'cmd-1', command: 'pnpm test', status: 'success',
    stdout: 'ok', ts: 2_000, turn: 1, ...overrides,
  };
}

function fileRead(overrides: Partial<FileReadItem> = {}): FileReadItem {
  return { kind: 'file-read', id: 'fr-1', path: '/w/a.ts', ts: 3_000, turn: 1, ...overrides };
}

function diff(overrides: Partial<DiffItem> = {}): DiffItem {
  return {
    kind: 'diff', id: 'diff-1',
    files: [{ path: 'a.ts', add: 6, del: 2, hunks: [] }],
    ts: 4_000, turn: 1, ...overrides,
  };
}

function reasoning(overrides: Partial<ReasoningItem> = {}): ReasoningItem {
  return {
    kind: 'reasoning', id: 'rs-1', variant: 'full', text: 'checking the reducer',
    ts: 5_000, turn: 1, ...overrides,
  };
}

function approval(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    kind: 'approval', id: 'appr-env-1', approvalId: 'appr-1',
    title: 'Run shell command', reason: '', cmd: 'pnpm dev:web',
    risk: 'medium', status: 'approved-once', category: 'command',
    ts: 6_000, turn: 1, ...overrides,
  };
}

function errorItem(overrides: Partial<StatusItem> = {}): StatusItem {
  return { kind: 'error', id: 'err-1', text: 'Turn failed: boom', ts: 7_000, turn: 1, ...overrides };
}

function turnEnd(overrides: Partial<StatusItem> = {}): StatusItem {
  return { kind: 'turn-end', id: 'te-1', text: 'Turn 1 · complete', ts: 63_000, turn: 1, ...overrides };
}

function renderTranscript(items: TranscriptItem[], pending = true) {
  return render(<Transcript items={items} pending={pending} onApprove={vi.fn()} />);
}

function workOf(container: HTMLElement): HTMLElement {
  const work = container.querySelector('[data-testid="turn-work"]');
  expect(work).not.toBeNull();
  return work as HTMLElement;
}

/** The steps are one line at first (v0.8.5); this opens them. */
function openWork(container: HTMLElement): HTMLElement {
  const work = workOf(container);
  fireEvent.click(within(work).getByTestId('turn-work-bar'));
  return work;
}

// ---------------------------------------------------------------------------
// In-flight folding — in-flight turns collect process rows into ONE box
// ---------------------------------------------------------------------------

describe('turn work boundary: live steps and terminal handoff', () => {
  it('a live turn is one line; opened, one line per stretch of work and of thinking', () => {
    const view = renderTranscript([
      userMsg(), assistantMsg(), tool({ name: 'Bash' }), command(), fileRead(), diff(), reasoning(),
    ]);
    expect(workOf(view.container)).toHaveAttribute('data-state', 'working');
    // The line says what happens now; nothing of the work lies loose.
    expect(workOf(view.container)).toHaveTextContent('Thinking: checking the reducer');
    expect(view.container.querySelectorAll('.trow, .activity, .think')).toHaveLength(0);
    const work = openWork(view.container);
    expect(screen.getByText('working on it')).toBeInTheDocument();

    // Four tool steps fold into ONE summary line, in the order they happened.
    const folds = within(work).getAllByTestId('activity-fold');
    expect(folds).toHaveLength(1);
    expect(folds[0]).toHaveTextContent('Called a tool, ran a command, read a file and edited a file');
    // Rows stay folded until asked for.
    expect(work.querySelectorAll('.trow')).toHaveLength(0);

    // The stretch still running is the thinking line: it shimmers and shows
    // the newest line of the trace.
    const thinking = within(work).getByTestId('thinking-line');
    expect(thinking).toHaveTextContent('Thinking');
    expect(thinking.querySelector('.think-label')).toHaveClass('shimmer');
    expect(thinking.querySelector('.think-preview')).toHaveTextContent('checking the reducer');
    expect(folds[0]!.querySelector('.activity-label')).not.toHaveClass('shimmer');
    expect(folds[0]!.compareDocumentPosition(thinking) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('names what is happening now on the stretch still running', () => {
    const view = renderTranscript([
      userMsg(), reasoning({ ts: 1_000 }), command({ status: 'running', stdout: '', ts: 2_000 }),
    ]);
    expect(workOf(view.container)).toHaveTextContent('Running pnpm test');
    const work = openWork(view.container);
    // The earlier thinking is finished: it reports how long it took.
    expect(within(work).getByTestId('thinking-line')).toHaveTextContent('Thought for 1s');
    expect(within(work).getByTestId('thinking-line').querySelector('.think-label')).not.toHaveClass('shimmer');
    const fold = within(work).getByTestId('activity-fold');
    expect(fold).toHaveTextContent('Running pnpm test');
    expect(fold.querySelector('.activity-label')).toHaveClass('shimmer');
  });

  it('a thinking line expands in place to a short scrollable trace and folds again', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    const view = render(
      <ChatPanelOpenContext.Provider value={open}>
        <Transcript
          items={[userMsg(), reasoning({ text: '**Plan**\n\nread the reducer first' }), tool({ ts: 6_000 })]}
          pending
          onApprove={vi.fn()}
        />
      </ChatPanelOpenContext.Provider>,
    );
    openWork(view.container);
    const line = screen.getByTestId('thinking-line');
    expect(screen.queryByTestId('thinking-body')).toBeNull();
    await user.click(within(line).getByRole('button'));
    const body = screen.getByTestId('thinking-body');
    expect(body).toHaveTextContent('read the reducer first');
    expect(body.querySelector('strong')).toHaveTextContent('Plan');
    // It opened inside the chat — never in a side panel.
    expect(open).not.toHaveBeenCalled();
    await user.click(within(line).getByRole('button'));
    expect(screen.queryByTestId('thinking-body')).toBeNull();
  });

  it('caps an open trace at about seven lines with fading edges', () => {
    const css = readFileSync('../chat-ui/styles/chat-ui.css', 'utf8');
    const rule = css.match(/\.think-scroll\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toContain('max-height: 8.75rem');
    expect(rule![1]).toContain('overflow-y: auto');
    expect(rule![1]).toMatch(/mask-image:\s*linear-gradient/);
  });

  it('keeps a pending approval inline after the steps', () => {
    const view = renderTranscript([userMsg(), tool(), approval({ status: 'pending' })]);
    const work = workOf(view.container);
    const card = screen.getByText('pnpm dev:web');
    expect(work.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps resolved approvals among the rows of their stretch', async () => {
    const user = userEvent.setup();
    const view = renderTranscript([userMsg(), tool(), approval({ status: 'approved-once' })]);
    const fold = within(openWork(view.container)).getByTestId('activity-fold');
    expect(fold).toHaveTextContent('Called a tool and asked you once');
    await user.click(within(fold).getByRole('button'));
    const rows = within(fold).getByTestId('activity-rows');
    expect(rows.querySelectorAll('.approval-line')).toHaveLength(1);
    expect(within(rows).getByText(/pnpm dev:web/)).toBeInTheDocument();
  });

  it('keeps errors and error-level notices inline', () => {
    const view = renderTranscript([
      userMsg(), tool(), errorItem(), {
        kind: 'auto-notice', id: 'an-1', variant: 'circuit-breaker',
        trigger: 'consecutive', consecutive: 3, total: 5, ts: 8_000, turn: 1,
      } as TranscriptItem,
    ]);
    expect(workOf(view.container)).not.toHaveTextContent(/boom|stopped/i);
    expect(screen.getByText(/boom/)).toBeInTheDocument();
    expect(screen.getAllByRole('alert').map(card => card.textContent)).toContainEqual(expect.stringMatching(/stopped/i));
  });

  // A notice with a bar stays where it came: the card, outside the steps, while the turn runs and after it.
  const limit = { code: 'CLAUDE_USAGE_LIMIT', title: 'Close to a usage limit', message: 'You have used 82% of your weekly limit.' };
  it.each([
    ['amber: a limit is near', { variant: 'notice', severity: 'warning', ...limit }, 'warning', /82% of your weekly limit/],
    ['red: a limit is used up', { variant: 'notice', severity: 'error', ...limit, message: 'Your 5-hour limit is used up.' }, 'danger', /limit is used up/],
    ['red: auto mode stopped', { variant: 'circuit-breaker', trigger: 'consecutive' }, 'danger', /3 consecutive denials/],
  ])('keeps a notice with a bar in sight, over several turns (%s)', (_what, is, tone, words) => {
    const notice = { kind: 'auto-notice', id: 'an-1', consecutive: 3, total: 5, ts: 1_500, turn: 1, ...is } as TranscriptItem;
    const bar = () => screen.getByText(words).closest('.cv-decision');
    const turn = [userMsg(), tool(), notice, assistantMsg({ id: 'a-1', text: 'The answer.', ts: 3_000 })];
    const view = renderTranscript(turn);
    const seen = (running: boolean) => {
      expect(bar()).toHaveAttribute('data-tone', tone);
      expect(bar()).toHaveAttribute('role', tone === 'danger' ? 'alert' : 'status');
      expect(workOf(view.container)).toHaveAttribute('data-state', running ? 'working' : 'worked');
      expect(workOf(view.container)).toHaveTextContent('1 step');
      expect(workOf(view.container)).not.toHaveTextContent(words);
      expect(bar()!.compareDocumentPosition(screen.getByText('The answer.')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    };
    seen(true);
    const over = [...turn, turnEnd({ ts: 4_000 })];
    view.rerender(<Transcript items={over} pending={false} onApprove={vi.fn()} />);
    seen(false);
    // Opened, the steps hold the tool and no notice.
    expect(within(openWork(view.container)).getByTestId('activity-fold')).toHaveTextContent(/^Called a tool/);
    expect(workOf(view.container)).not.toHaveTextContent(/notice/);
    view.rerender(<Transcript items={[...over, userMsg({ id: 'u-2', text: 'And then?', ts: 5_000, turn: 2 }), assistantMsg({ id: 'a-2', text: 'Nothing.', ts: 6_000, turn: 2 }), turnEnd({ id: 'te-2', ts: 7_000, turn: 2 })]} pending={false} onApprove={vi.fn()} />);
    expect(screen.getAllByText(words)).toHaveLength(1);
    expect(bar()!.compareDocumentPosition(screen.getByText('And then?')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a turn with nothing but such a notice has no steps', () => {
    const view = renderTranscript([userMsg(), { kind: 'auto-notice', id: 'an-1', variant: 'notice', severity: 'warning', ...limit, consecutive: 0, total: 0, ts: 1_500, turn: 1 } as TranscriptItem,
      assistantMsg({ text: 'The answer.', ts: 3_000 }), turnEnd({ ts: 4_000 })], false);
    expect(screen.getByRole('status')).toHaveTextContent('82%');
    expect(view.container.querySelector('[data-testid="turn-work"]')).toBeNull();
  });

  it('puts every live process message above the steps', () => {
    const view = renderTranscript([
      userMsg(), tool({ ts: 1_000 }), assistantMsg({ id: 'a-mid', text: 'mid-turn note', ts: 2_000 }),
    ]);
    const note = screen.getByText('mid-turn note');
    const work = workOf(view.container);
    expect(note.compareDocumentPosition(work) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('updates the same node as new events arrive, and an open stretch gains the new row', async () => {
    const user = userEvent.setup();
    const items = [userMsg(), tool({ id: 'tool-1', name: 'Read', ts: 1_000 })];
    const view = renderTranscript(items);
    const before = openWork(view.container);
    await user.click(within(before).getByTestId('activity-fold').querySelector('button')!);
    expect(within(before).getByTestId('activity-rows').querySelectorAll('.trow')).toHaveLength(1);
    view.rerender(<Transcript items={[...items, command({ ts: 2_000 })]} pending onApprove={vi.fn()} />);
    const after = workOf(view.container);
    expect(after).toBe(before);
    // Still open (the user's choice), now with both rows.
    expect(within(after).getByTestId('activity-rows').querySelectorAll('.trow')).toHaveLength(2);
  });

  it('lists EVERY row of a stretch once it is opened (no cap)', async () => {
    const user = userEvent.setup();
    const view = renderTranscript([
      userMsg(),
      ...Array.from({ length: 7 }, (_, index) => tool({
        id: `t-${index + 1}`,
        name: `Tool ${index + 1}`,
        ts: index + 1_000,
      })),
    ]);
    const fold = within(openWork(view.container)).getByTestId('activity-fold');
    await user.click(within(fold).getByRole('button'));
    const rows = within(fold).getByTestId('activity-rows');
    expect(rows.querySelectorAll('.trow')).toHaveLength(7);
    expect(within(rows).getByText('Tool 1')).toBeInTheDocument();
    expect(within(rows).getByText('Tool 7')).toBeInTheDocument();
  });

  it('reads "Worked for…" once the turn ends, with the time frozen', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(6_000);
      const items = [userMsg(), tool({ ts: 1_000 })];
      const view = renderTranscript(items);
      expect(workOf(view.container)).toHaveTextContent('Working for 5s');
      act(() => vi.advanceTimersByTime(2_000));
      expect(workOf(view.container)).toHaveTextContent('Working for 7s');
      view.rerender(<Transcript items={[...items, turnEnd({ ts: 9_000 })]} pending={false} onApprove={vi.fn()} />);
      expect(workOf(view.container)).toHaveTextContent('Worked for 8s');
      act(() => vi.advanceTimersByTime(5_000));
      expect(workOf(view.container)).toHaveTextContent('Worked for 8s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays the same line, under the final answer, when the turn ends after it', () => {
    const liveItems = [
      userMsg(), tool({ ts: 1_000 }), assistantMsg({ id: 'a-mid', text: 'process note', ts: 2_000 }),
    ];
    const view = renderTranscript(liveItems);
    const before = workOf(view.container);
    view.rerender(<Transcript items={[
      ...liveItems,
      assistantMsg({ id: 'a-final', text: 'final summary', ts: 3_000 }),
      turnEnd({ ts: 4_000 }),
    ]} pending={false} onApprove={vi.fn()} />);
    const after = workOf(view.container);
    expect(after).toBe(before);
    expect(after).toHaveAttribute('data-state', 'worked');
    expect(screen.getByText('process note').compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('final summary').compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows Failed and Stopped terminal variants', () => {
    const failed = renderTranscript([userMsg(), tool(), errorItem(), turnEnd({ outcome: 'failed' })], false);
    expect(workOf(failed.container)).toHaveTextContent('Failed after');
    failed.unmount();
    const stopped = renderTranscript([userMsg(), tool(), turnEnd({ outcome: 'stopped' })], false);
    expect(workOf(stopped.container)).toHaveTextContent('Stopped after');
  });

  it('steps left closed stay closed at the end; the line opens them', async () => {
    const user = userEvent.setup();
    const items = [userMsg(), reasoning({ ts: 900 }), tool({ ts: 1_000 })];
    const view = renderTranscript(items);

    view.rerender(<Transcript items={[...items, turnEnd({ ts: 3_000 })]} pending={false} onApprove={vi.fn()} />);
    const done = workOf(view.container);
    expect(done).toHaveAttribute('data-state', 'worked');
    expect(done.querySelector('[data-testid="turn-work-preview"]')).toBeNull();
    const head = within(done).getByRole('button', { name: /Worked for/ });
    expect(head).toHaveAttribute('aria-expanded', 'false');

    await user.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'true');
    const steps = within(done).getByTestId('turn-work-preview');
    expect(within(steps).getByTestId('thinking-line')).toHaveTextContent('Thought for');
    expect(within(steps).getByTestId('activity-fold')).toHaveTextContent('Called a tool');
    await user.click(head);
    expect(done.querySelector('[data-testid="turn-work-preview"]')).toBeNull();
  });

  it('keeps the streaming output under the running command row; it returns to a single line when the command ends', async () => {
    const user = userEvent.setup();
    const items = [userMsg(), command({ status: 'running', stdout: 'chunk 1\n', ts: 1_500 })];
    const view = renderTranscript(items);
    const fold = within(openWork(view.container)).getByTestId('activity-fold');
    await user.click(within(fold).getByRole('button'));
    const stream = fold.querySelector('.turn-work-live-stream .cmd-stream');
    expect(stream).not.toBeNull();
    expect(stream!.textContent).toContain('chunk 1');
    expect(stream!.querySelector('.cmd-cursor')).not.toBeNull();

    view.rerender(<Transcript
      items={[userMsg(), command({ status: 'success', stdout: 'chunk 1\n', ts: 1_500 })]}
      pending
      onApprove={vi.fn()}
    />);
    const after = within(workOf(view.container)).getByTestId('activity-fold');
    expect(after.querySelector('.turn-work-live-stream')).toBeNull();
    expect(within(after).getByText('pnpm test')).toBeInTheDocument();
  });

  it('a row expands to its detail in place and never opens a side panel', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    const view = render(
      <ChatPanelOpenContext.Provider value={open}>
        <Transcript
          items={[userMsg(), tool(), command()]}
          pending
          onApprove={vi.fn()}
        />
      </ChatPanelOpenContext.Provider>,
    );
    openWork(view.container);
    const fold = screen.getByTestId('activity-fold');
    await user.click(within(fold).getByRole('button'));
    await user.click(screen.getByText('pnpm test'));
    expect(open).not.toHaveBeenCalled();
    // The command's output opened under its row; the stretch stays open.
    expect(fold.querySelector('.trow-detail')).toHaveTextContent('ok');
    expect(within(fold).getByTestId('activity-rows')).toBeInTheDocument();
  });

  it('renders no boundary without process events and leaves idle dangling rows flat', () => {
    const messages = renderTranscript([userMsg(), assistantMsg()]);
    expect(messages.container.querySelector('[data-testid="turn-work"]')).toBeNull();
    messages.unmount();
    const dangling = render(<Transcript items={[userMsg(), reasoning(), tool()]} pending={false} onApprove={vi.fn()} />);
    expect(dangling.container.querySelector('[data-testid="turn-work"]')).toBeNull();
    expect(dangling.container.querySelectorAll('.cv-msg .trow')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Event feed drill-down — every panel-2 row expands IN PLACE
// ---------------------------------------------------------------------------

describe('event feed drill-down (in-place)', () => {
  function agentSpawn(overrides: Partial<AgentSpawnItem> = {}): AgentSpawnItem {
    return {
      kind: 'agent-spawn', id: 'agent-1', provider: 'claude',
      description: 'explore the reducer', status: 'done',
      startedAt: 1_000, updatedAt: 2_000, ts: 2_500, turn: 1, ...overrides,
    };
  }

  it('expands a tool row in place with input + output, and collapses again', async () => {
    const user = userEvent.setup();
    const view = render(<EventFeed items={[tool()]} />);

    await user.click(screen.getByText('Read'));
    const detail = view.container.querySelector('.trow-detail');
    expect(detail).not.toBeNull();
    expect(detail!).toHaveTextContent('"file_path": "/w/a.ts"');
    expect(detail!).toHaveTextContent('file body');

    await user.click(screen.getByText('Read'));
    expect(view.container.querySelector('.trow-detail')).toBeNull();
  });

  it('falls back to the raw item JSON for a tool row without any payload', async () => {
    const user = userEvent.setup();
    const view = render(<EventFeed items={[
      tool({ id: 'tool-x', name: 'Codex event: item/started', summary: '', output: undefined }),
    ]} />);

    await user.click(screen.getByText('Codex event: item/started'));
    const detail = view.container.querySelector('.trow-detail');
    expect(detail).toHaveTextContent('"kind": "tool"');
    expect(detail).toHaveTextContent('Codex event: item/started');
  });

  it('expands command output, reasoning text and search matches in place', async () => {
    const user = userEvent.setup();
    const view = render(<EventFeed items={[
      command(),
      reasoning(),
      {
        kind: 'file-search', id: 'fs-1', pattern: 'useWorkbench', searchKind: 'grep',
        matches: ['src/a.ts', 'src/b.ts'], ts: 5_500, turn: 1,
      } as TranscriptItem,
    ]} />);

    await user.click(screen.getByText('pnpm test'));
    const details = () => view.container.querySelectorAll('.trow-detail');
    expect(details()).toHaveLength(1);
    expect(details()[0]).toHaveTextContent('$ pnpm test');
    expect(details()[0]).toHaveTextContent('ok');

    await user.click(screen.getByText('checking the reducer'));
    expect(details()[1]).toHaveTextContent('checking the reducer');

    await user.click(screen.getByText('useWorkbench'));
    expect(details()[2]).toHaveTextContent('src/a.ts');
    expect(details()[2]).toHaveTextContent('src/b.ts');
  });

  it('expands a diff row with colored hunks; a hunk-less diff falls back to text', async () => {
    const user = userEvent.setup();
    const withHunks = diff({
      files: [{
        path: 'a.ts', add: 1, del: 1,
        hunks: [{
          header: '@@ -1,2 +1,2 @@',
          lines: [
            { kind: 'del', text: 'old line' },
            { kind: 'add', text: 'new line' },
          ],
        }],
      }],
    });
    const view = render(<EventFeed items={[withHunks]} />);

    await user.click(screen.getByText('a.ts'));
    const colored = view.container.querySelector('.trow-detail.diff');
    expect(colored).not.toBeNull();
    expect(colored!.querySelector('.dline.del')).toHaveTextContent('old line');
    expect(colored!.querySelector('.dline.add')).toHaveTextContent('new line');

    const view2 = render(<EventFeed items={[diff()]} />);
    await user.click(within(view2.container).getByText('a.ts'));
    const plain = view2.container.querySelector('.trow-detail');
    expect(plain).not.toBeNull();
    expect(plain).toHaveTextContent(/a\.ts\s+\+6 −2/);
  });

  it('expands an agent row in place with prompt + result (no panel navigation)', async () => {
    const user = userEvent.setup();
    const view = render(<EventFeed items={[agentSpawn({
      input: { prompt: 'Read the reducer and report risks.' },
      output: 'Found one stale transition.',
    })]} />);

    await user.click(screen.getByText('explore the reducer'));
    const detail = view.container.querySelector('.trow-detail');
    expect(detail).toHaveTextContent('status: done');
    expect(detail).toHaveTextContent('Read the reducer and report risks.');
    expect(detail).toHaveTextContent('Found one stale transition.');
  });

  it('keeps a resolved approval line static (already the full record)', () => {
    const view = render(<EventFeed items={[approval({ status: 'approved-once' })]} />);

    expect(view.container.querySelectorAll('.approval-line')).toHaveLength(1);
    expect(view.container.querySelector('.trow')).toBeNull();
    expect(view.container.querySelector('.trow-detail')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Panel-2 event feed — the same projection, live
// ---------------------------------------------------------------------------

describe('panel-2 event feed', () => {
  it('shows the complete turn even when the transcript preview is capped at five', () => {
    const tools = Array.from({ length: 7 }, (_, index) => tool({
      id: `t-${index + 1}`,
      name: `Tool ${index + 1}`,
      ts: index + 1_000,
    }));
    render(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1' }}
        items={[userMsg(), ...tools]}
        onClose={() => {}}
      />,
    );
    const feed = screen.getByTestId('chat-event-feed');
    expect(feed.querySelectorAll('.trow')).toHaveLength(7);
    expect(within(feed).getByText('Tool 1')).toBeInTheDocument();
    expect(within(feed).getByText('Tool 7')).toBeInTheDocument();
  });

  it('renders exactly the box predicate: process rows + resolved approvals of the turn', () => {
    render(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1' }}
        items={[
          userMsg(),
          assistantMsg(),
          tool(),
          approval({ status: 'approved-once' }),
          approval({ id: 'appr-env-2', approvalId: 'appr-2', status: 'pending', ts: 6_500 }),
          errorItem(),
          command({ id: 'cmd-other', command: 'other turn', ts: 8_000, turn: 2 }),
        ]}
        onClose={() => {}}
      />,
    );

    const feed = screen.getByTestId('chat-event-feed');
    expect(within(feed).getByText('Read')).toBeInTheDocument();
    expect(feed.querySelectorAll('.approval-line')).toHaveLength(1);
    // Pending approvals, errors, messages and OTHER turns stay out.
    expect(within(feed).queryByText(/boom/)).toBeNull();
    expect(within(feed).queryByText('working on it')).toBeNull();
    expect(within(feed).queryByText('other turn')).toBeNull();
    expect(feed.querySelectorAll('.approval-line')).toHaveLength(1);
  });

  it('re-projects live: a new event of the turn appears on rerender', () => {
    const base = [userMsg(), tool()];
    const view = render(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1' }}
        items={base}
        onClose={() => {}}
      />,
    );
    expect(within(screen.getByTestId('chat-event-feed')).queryByText('pnpm test')).toBeNull();

    view.rerender(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1' }}
        items={[...base, command()]}
        onClose={() => {}}
      />,
    );
    expect(within(screen.getByTestId('chat-event-feed')).getByText('pnpm test')).toBeInTheDocument();
  });

  it('shows the empty hint when the turn has no process events yet', () => {
    render(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1' }}
        items={[userMsg()]}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByTestId('chat-event-feed')).toBeNull();
    expect(screen.getByText('No process events in this turn yet.')).toBeInTheDocument();
  });

  it('anchors the requested row: scrolls it into view, flashes it, and expands only that row', async () => {
    const user = userEvent.setup();
    const scrollIntoView = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const view = render(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1', anchorId: '1:command:cmd-1' }}
        items={[userMsg(), tool(), command()]}
        onClose={() => {}}
      />,
    );
    const feed = screen.getByTestId('chat-event-feed');
    const row = within(feed).getByText('pnpm test').closest('.trow');
    expect(row).not.toBeNull();
    expect(row!).toHaveClass('is-anchor-flash');
    expect(row!).toHaveClass('open');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    // Other rows stay unflashed.
    expect(feed.querySelectorAll('.is-anchor-flash')).toHaveLength(1);
    expect(feed.querySelectorAll('.trow.open')).toHaveLength(1);
    const detail = row!.nextElementSibling;
    expect(detail).toHaveClass('trow-detail');
    expect(detail).toHaveTextContent('$ pnpm test');
    expect(detail).toHaveTextContent('ok');

    // A second click on the same transcript row is a fresh anchor request:
    // reopen it even when the user collapsed the first expansion in Panel 2.
    await user.click(row!);
    expect(feed.querySelectorAll('.trow.open')).toHaveLength(0);
    view.rerender(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1', anchorId: '1:command:cmd-1' }}
        items={[userMsg(), tool(), command()]}
        onClose={() => {}}
      />,
    );
    expect(feed.querySelectorAll('.trow.open')).toHaveLength(1);

    // Moving the anchor closes the prior auto-open row and opens the new one.
    view.rerender(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1', anchorId: '1:tool:tool-1' }}
        items={[userMsg(), tool(), command()]}
        onClose={() => {}}
      />,
    );
    expect(within(feed).getByText('Read').closest('.trow')).toHaveClass('open');
    expect(within(feed).getByText('pnpm test').closest('.trow')).not.toHaveClass('open');
    expect(feed.querySelectorAll('.trow.open')).toHaveLength(1);
  });

  it('flashes nothing without an anchor request', () => {
    render(
      <ChatContextPanel
        target={{ kind: 'event-feed', turn: 1, sessionId: 'session-1' }}
        items={[userMsg(), tool(), command()]}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId('chat-event-feed').querySelector('.is-anchor-flash')).toBeNull();
  });
});

// A conversation's title bar (0.7.0 IDE shell): the title with a caret that
// opens the conversation menu and the status pill; and in an assistant's chat
// the Worker request waiting on the owner.
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useRef } from 'react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { ChatChromeContext, ConversationMenuContext, type ChatChrome } from '../src/presentation/chat-chrome.js';
import { SessionDirectoryContext } from '../src/presentation/session-directory.js';
import { ChatHead } from '../src/components/ChatHead.js';
import { AssistantNeedsYou, decisionOption, interactionDetail } from '../src/assistants/AssistantNeedsYou.js';
import type { PaInteraction, PaJobDetail } from '../src/assistants/pa-client.js';
import { renderWithOperations } from './operation-test-utils.js';

const session = { id: 'chat-1', name: 'Fix login redirect loop', status: 'idle' } as Session;

function chrome(overrides: Partial<ChatChrome> = {}): ChatChrome {
  return {
    sessionId: 'chat-1',
    segments: [
      { kind: 'environment', label: 'This Mac' },
      { kind: 'workspace', label: 'gian-app' },
      { kind: 'session', label: 'Fix login redirect loop', menuAnchor: true },
      { kind: 'branch', label: 'fix/login' },
    ],
    sessionMenu: { onRename: vi.fn() },
    branchMenu: { items: [{ id: 'wt-1', label: 'fix/login', active: true }], onPick: vi.fn() },
    onRenameSubmit: vi.fn(),
    onRenameCancel: vi.fn(),
    ...overrides,
  };
}

describe('conversation title bar', () => {
  it('shows the title with a caret that opens the conversation menu, and the status on the right', async () => {
    const open = vi.fn();
    render(
      <LocaleProvider locale="en">
        <ConversationMenuContext.Provider value={{ open }}>
          <ChatChromeContext.Provider value={chrome()}>
            <ChatHead session={session} status={<span data-testid="pill">2 files</span>} />
          </ChatChromeContext.Provider>
        </ConversationMenuContext.Provider>
      </LocaleProvider>,
    );
    const head = screen.getByTestId('chat-head');
    const title = within(head).getByTestId('chat-head-title');
    expect(title).toHaveTextContent('Fix login redirect loop');
    expect(title).toHaveAttribute('aria-haspopup', 'menu');
    expect(head.lastElementChild).toBe(within(head).getByTestId('pill'));
    // Where it runs is in the top bar; no chip, translate switch or side
    // chat button in the title bar.
    expect(head).not.toHaveTextContent('This Mac');
    expect(head).not.toHaveTextContent('fix/login');
    for (const id of ['chat-head-chip', 'chat-head-sidechat', 'chat-head-translate']) {
      expect(within(head).queryByTestId(id)).toBeNull();
    }
    await userEvent.click(title);
    expect(open).toHaveBeenCalledWith('chat-1', title);
  });

  it('renames in place while the menu\'s Rename is active', async () => {
    const model = chrome({
      segments: [{ kind: 'session', label: 'Fix login redirect loop', menuAnchor: true, editing: true }],
    });
    render(
      <LocaleProvider locale="en">
        <ConversationMenuContext.Provider value={{ open: vi.fn() }}>
          <ChatChromeContext.Provider value={model}>
            <ChatHead session={session} />
          </ChatChromeContext.Provider>
        </ConversationMenuContext.Provider>
      </LocaleProvider>,
    );
    const input = screen.getByTestId('chat-head-rename');
    expect(input).toHaveValue('Fix login redirect loop');
    await userEvent.clear(input);
    await userEvent.type(input, 'Fix the loop{Enter}');
    expect(model.onRenameSubmit).toHaveBeenCalledWith('Fix the loop');
  });

  it('shows a plain title outside the app (no menu)', () => {
    render(
      <LocaleProvider locale="en">
        <ChatHead session={session} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('chat-head-title').tagName).toBe('H2');
  });

  it('separates the header from the transcript only once it is scrolled (owner 2026-12-03)', () => {
    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <>
          <ChatHead session={session} scrollRef={ref} />
          <div data-testid="scroller" ref={ref} />
        </>
      );
    }
    render(<LocaleProvider locale="en"><Harness /></LocaleProvider>);
    const head = screen.getByTestId('chat-head');
    const scroller = screen.getByTestId('scroller');
    expect(head).not.toHaveClass('scrolled');
    act(() => {
      scroller.scrollTop = 120;
      fireEvent.scroll(scroller);
    });
    expect(head).toHaveClass('scrolled');
    act(() => {
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
    });
    expect(head).not.toHaveClass('scrolled');
  });
});

const kimiAsk: PaInteraction = {
  id: 'apr:1',
  sessionId: 'worker-1',
  turnId: 't1',
  description: 'Kimi requests: Running: wc -l a.js && npm …',
  title: 'Bash',
  subject: 'Bash\n{"command":"wc -l a.js && npm test --silent","cwd":"/repo"}',
  category: 'other',
  nativeOptions: [
    { optionId: 'approved', label: 'Allow', kind: 'approved' },
    { optionId: 'rejected', label: 'Deny', kind: 'rejected' },
  ],
};

function job(interactions: PaInteraction[]): PaJobDetail {
  return {
    job: { id: 'job-1', botId: 'bot-1', title: 'Count lines', goal: '', sessionId: 'bot-chat', status: 'needs_user', createdAt: 1, updatedAt: 2 },
    assignments: [{ id: 'as-1', jobId: 'job-1', sessionId: 'worker-1', title: 'Count price file lines', status: 'active' } as PaJobDetail['assignments'][number]],
    timers: [],
    interactions,
  };
}

describe('Needs you, in an assistant\'s chat', () => {
  it('reads the exact command and the Agent\'s own Allow and Deny options', () => {
    expect(interactionDetail(kimiAsk)).toBe('wc -l a.js && npm test --silent');
    expect(interactionDetail({ ...kimiAsk, subject: undefined })).toBe(kimiAsk.description);
    expect(decisionOption(kimiAsk, 'allow')?.optionId).toBe('approved');
    expect(decisionOption(kimiAsk, 'deny')?.optionId).toBe('rejected');
    expect(decisionOption({ ...kimiAsk, nativeOptions: undefined }, 'allow')).toBeUndefined();
    expect(decisionOption({ ...kimiAsk, nativeOptions: [{ optionId: 'always', label: 'Always', kind: 'allow_always' }] }, 'allow')).toBeNull();
  });

  it('shows the Worker\'s request and resolves it with Allow once', async () => {
    const open = vi.fn();
    const { transport } = renderWithOperations(
      <LocaleProvider locale="en">
        <SessionDirectoryContext.Provider value={{
          find: id => (id === 'worker-1' ? { id, name: 'Count price file lines', agent_name: 'Kimi Code' } as Session : undefined),
          open,
        }}>
          <AssistantNeedsYou job={job([kimiAsk, { ...kimiAsk, id: 'apr:own', sessionId: 'bot-chat' }])} />
        </SessionDirectoryContext.Provider>
      </LocaleProvider>,
    );
    const card = screen.getByTestId('assistant-needs-you');
    expect(card).toHaveTextContent('Needs you · Worker “Count price file lines” · Kimi Code');
    expect(card).toHaveTextContent('wc -l a.js && npm test --silent');
    // The assistant's own request stays in its own transcript card.
    expect(card).not.toHaveTextContent('+1 more');

    await userEvent.click(within(card).getByTestId('needs-you-open'));
    expect(open).toHaveBeenCalledWith('worker-1');

    await userEvent.click(within(card).getByTestId('needs-you-allow'));
    expect(transport.sent).toContainEqual(expect.objectContaining({
      type: 'approval:resolve',
      session_id: 'worker-1',
      approval_id: 'apr:1',
      decision: 'allow_once',
      native_option_id: 'approved',
    }));
  });

  it('only opens the Worker for a question', () => {
    renderWithOperations(
      <LocaleProvider locale="en">
        <SessionDirectoryContext.Provider value={{ find: () => undefined, open: vi.fn() }}>
          <AssistantNeedsYou job={job([{ ...kimiAsk, question: true, nativeOptions: undefined }])} />
        </SessionDirectoryContext.Provider>
      </LocaleProvider>,
    );
    expect(screen.getByTestId('assistant-needs-you')).toHaveTextContent('asks you a question');
    expect(screen.queryByTestId('needs-you-allow')).toBeNull();
    expect(screen.getByTestId('needs-you-open')).toBeInTheDocument();
  });

  it('shows nothing while no Worker is waiting', () => {
    const { container } = renderWithOperations(
      <LocaleProvider locale="en">
        <AssistantNeedsYou job={job([])} />
      </LocaleProvider>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

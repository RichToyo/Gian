// The header of a session's page (v0.8.5): the sign of its agent and its name,
// which opens the conversation menu; and the name as a field while it changes.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { ChatChromeContext, ConversationMenuContext, type ChatChrome } from '../src/presentation/chat-chrome.js';
import { SessionHead, WorkerPaneActions } from '../src/components/SessionHead.js';
import { interactionDetail } from '../src/assistants/interaction-detail.js';
import type { PaInteraction } from '../src/assistants/pa-client.js';

const session = { id: 'chat-1', name: 'Fix login redirect loop', status: 'idle', executor: 'codex' } as Session;
const head = (menu: { open: ReturnType<typeof vi.fn> } | null, model: ChatChrome | null = chrome(), inert = false) => render(
  <LocaleProvider locale="en">
    <ConversationMenuContext.Provider value={menu}>
      <ChatChromeContext.Provider value={model}><SessionHead session={session} inert={inert} /></ChatChromeContext.Provider>
    </ConversationMenuContext.Provider>
  </LocaleProvider>,
);
const renaming = () => chrome({ segments: [{ kind: 'session', label: 'Fix login redirect loop', menuAnchor: true, editing: true }] });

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

describe('the header of a session', () => {
  it('has the sign of its agent and its name, which opens the conversation menu', async () => {
    const open = vi.fn();
    head({ open });
    const bar = screen.getByTestId('chat-head');
    const title = within(bar).getByTestId('chat-head-title');
    expect(title).toHaveTextContent('Fix login redirect loop');
    expect(title).toHaveAttribute('aria-haspopup', 'menu');
    expect(bar.querySelector('.content-head-mark')!.firstElementChild).not.toBeNull();
    // Where it runs is in the top bar.
    expect(bar).not.toHaveTextContent('This Mac');
    expect(bar).not.toHaveTextContent('fix/login');
    await userEvent.click(title);
    expect(open).toHaveBeenCalledWith('chat-1', title);
  });

  it('a session without a name says so, and outside the app the name is no button', () => {
    render(<LocaleProvider locale="en"><SessionHead session={{ ...session, name: '' } as Session} inert={false} /></LocaleProvider>);
    expect(screen.getByRole('heading', { name: 'Untitled' })).toBeInTheDocument();
    expect(screen.queryByTestId('chat-head-title')).toBeNull();
  });

  it('under a pane that covers the page it is out of reach', () => {
    head({ open: vi.fn() }, chrome(), true);
    expect(screen.getByTestId('chat-head')).toHaveAttribute('inert');
  });

  it('renames in place while the menu\'s Rename is active', async () => {
    const model = renaming();
    head({ open: vi.fn() }, model);
    const input = screen.getByTestId('chat-head-rename');
    expect(input).toHaveFocus();
    expect(input).toHaveValue('Fix login redirect loop');
    await userEvent.clear(input);
    await userEvent.type(input, 'Fix the loop{Enter}');
    expect(model.onRenameSubmit).toHaveBeenCalledTimes(1);
    expect(model.onRenameSubmit).toHaveBeenCalledWith('Fix the loop');
  });

  it('an empty field and the same name leave the name as it is', async () => {
    for (const typed of ['   {Enter}', 'Fix login redirect loop{Enter}']) {
      const model = renaming();
      const { unmount } = head({ open: vi.fn() }, model);
      await userEvent.clear(screen.getByTestId('chat-head-rename'));
      await userEvent.type(screen.getByTestId('chat-head-rename'), typed);
      expect(model.onRenameCancel).toHaveBeenCalledTimes(1);
      expect(model.onRenameSubmit).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('Escape keeps the old name, and closes nothing else', () => {
    const model = renaming();
    head({ open: vi.fn() }, model);
    fireEvent.change(screen.getByTestId('chat-head-rename'), { target: { value: 'Another name' } });
    // fireEvent says false when somebody took the key.
    expect(fireEvent.keyDown(screen.getByTestId('chat-head-rename'), { key: 'Escape' })).toBe(false);
    fireEvent.blur(screen.getByTestId('chat-head-rename'));
    expect(model.onRenameCancel).toHaveBeenCalledTimes(1);
    expect(model.onRenameSubmit).not.toHaveBeenCalled();
  });
});

describe('a Worker in a pane', () => {
  it('has the menu of its own page there, for the Worker beside, and the way to a tab', async () => {
    const open = vi.fn(), tab = vi.fn();
    render(
      <LocaleProvider locale="en">
        <ConversationMenuContext.Provider value={{ open }}><WorkerPaneActions sessionId="worker-1" onOpenTab={tab} /></ConversationMenuContext.Provider>
      </LocaleProvider>,
    );
    const menu = screen.getByTestId('worker-menu');
    await userEvent.click(menu);
    expect(open).toHaveBeenCalledWith('worker-1', menu, true);
    await userEvent.click(screen.getByRole('button', { name: 'Open in a tab' }));
    expect(tab).toHaveBeenCalledTimes(1);
  });
});

describe('what a request of a Worker asks for', () => {
  const ask = {
    id: 'apr:1', sessionId: 'worker-1', turnId: 't1', description: 'Kimi requests: Running: wc -l a.js && npm …', title: 'Bash',
    subject: 'Bash\n{"command":"wc -l a.js && npm test --silent","cwd":"/repo"}', category: 'other',
  } as PaInteraction;
  it('is its exact command, or its words without one', () => {
    expect(interactionDetail(ask)).toBe('wc -l a.js && npm test --silent');
    expect(interactionDetail({ ...ask, subject: undefined })).toBe(ask.description);
  });
});

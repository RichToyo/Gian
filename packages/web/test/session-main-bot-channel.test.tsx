import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Session } from '@gian/shared';
import { backgroundScene, channelScene, threadScenes } from '@gian/shared/bot-channel-fixtures';
import { useState, type ReactNode } from 'react';
import { ThreadPanelContext, ThreadPanelHost, useThreadPanelState } from '../src/workbench/thread-panel.js';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationTab } from '../src/views/ConversationTab.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';

// The Host's answers: one bot whose conversation is `session-bot`; its
// detail advertises the channel only when `channelVersion` is set.
const host = vi.hoisted(() => ({ channelVersion: undefined as number | undefined, reads: [] as string[] }));

const bot = vi.hoisted(() => ({
  id: 'release-captain', name: 'Release captain', instructions: '', agentId: 'agent-codex', modelId: null, effort: null,
  createdAt: 0, sessionId: 'session-bot', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
}));

function answer(path: string): unknown {
  if (path === '/api/pa/bots') return { bots: [bot], agents: [], enabled: true };
  if (path === '/api/pa/bots/release-captain/messages') return { event: { id: 'queued', state: 'queued' } };
  if (path === '/api/pa/jobs') return { jobs: [] };
  if (path === '/api/pa/bots/release-captain') {
    return { bot, ...(host.channelVersion ? { capabilities: { channelVersion: host.channelVersion } } : {}) };
  }
  if (path.startsWith('/api/pa/bots/release-captain/channel')) {
    const page = structuredClone(channelScene);
    const question = page.items.find(row => row.kind === 'question');
    if (question?.kind === 'question') {
      question.target = { type: 'approval', sessionId: 'session-bot', interactionId: 'native-approval' };
      question.options = ['Proceed for this request'];
      question.response = {
        choices: [{ kind: 'native', optionId: 'provider.once.72', decision: 'allow_once', label: question.options[0]! }],
        inputs: [],
      };
    }
    return page;
  }
  if (path.startsWith('/api/pa/bots/release-captain/background')) return structuredClone(backgroundScene);
  if (path.startsWith('/api/pa/bots/release-captain/activity')) return {};
  return null;
}

vi.mock('../src/api.js', async importOriginal => {
  const never = () => new Promise<never>(() => {});
  return {
    ...(await importOriginal<typeof import('../src/api.js')>()),
    loadChanged: never,
    loadProxyModels: never,
    loadProxyCapabilities: async () => ({ capabilities: {} }),
    loadSlashCommands: never,
    loadSessionSlashCommands: never,
    loadNativeConfig: never,
    loadAgents: async () => [],
  };
});

const items: TranscriptItem[] = [{ kind: 'assistant', id: 'flat-1', text: 'Flat transcript reply', ts: 1_000, turn: 1 } as TranscriptItem];

/** App's Panel 2, reduced: its view and the Thread host. */
function Panel2({ children }: { children: ReactNode }) {
  const [view, setView] = useState<string | null>(null);
  const { panel, setHost } = useThreadPanelState(view, next => setView(next));
  return (
    <ThreadPanelContext.Provider value={panel}>
      <output data-testid="panel2-view">{view ?? 'closed'}</output>
      {children}
      <aside data-testid="panel2"><ThreadPanelHost setHost={setHost} hidden={view !== 'thread'} /></aside>
    </ThreadPanelContext.Provider>
  );
}

function renderBotSession(session: Session, pending = false, transcript = items, onApprove = vi.fn(), withPanel2 = false) {
  const noop = vi.fn();
  const Wrap = withPanel2 ? Panel2 : ({ children }: { children: ReactNode }) => <>{children}</>;
  render(
    <LocaleProvider locale="en">
      <Wrap>
      <SessionMain
        session={session} workspace={null} items={transcript} hydrated pending={pending} queue={[]}
        onSend={noop} onSendSkill={noop} onStop={noop} onApprove={onApprove} onQueueAdd={noop} onQueueRemove={noop}
        onQueueUpdate={noop} onQueueClear={noop} onQueueSendNow={noop} onSteer={noop} onSetMode={noop}
        onSetModel={noop} onSetEffort={noop} onSetServiceTier={noop} onSetNativeConfig={noop} onShowLastTurnChanges={noop}
      />
      </Wrap>
    </LocaleProvider>,
  );
}

describe('bot channel capability', () => {
  beforeEach(() => {
    localStorage.clear();
    host.channelVersion = undefined;
    host.reads = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      host.reads.push(path);
      const body = answer(path);
      return body === null
        ? new Response('{}', { status: 404 })
        : new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
  });

  it('keeps today\'s flat conversation when the Host does not advertise channelVersion', async () => {
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    await screen.findByText('Flat transcript reply');
    // Give the bot detail time to arrive; the channel still never mounts.
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(screen.queryByTestId('bot-channel')).toBeNull();
    expect(screen.getByText('Flat transcript reply')).toBeInTheDocument();
    expect(host.reads).toContain('/api/pa/bots/release-captain');
    expect(host.reads.some(path => path.includes('/channel'))).toBe(false);
  });

  it('sends a busy flat bot an owner message through its bot queue', async () => {
    const user = userEvent.setup();
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'running' }), true);
    await waitFor(() => expect(host.reads).toContain('/api/pa/bots/release-captain'));
    // The IM composer (a plain box), not the Worker composer.
    await user.type(within(screen.getByTestId('bot-dm-composer')).getByRole('textbox'), 'Include the earlier result{Enter}');
    const route = '/api/pa/bots/release-captain/messages';
    await waitFor(() => expect(host.reads).toContain(route));
    const sends = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === route);
    expect(sends).toHaveLength(1);
    expect(sends[0]![1]?.method).toBe('POST');
    expect(JSON.parse(String(sends[0]![1]?.body))).toMatchObject({
      text: 'Include the earlier result', key: expect.any(String),
    });
    expect(host.reads.some(path => path.includes('/channel'))).toBe(false);
  });

  it.each([['flat', undefined], ['channel', 1]] as const)('posts the full message with the composer’s client key (%s bot, U1)', async (_kind, version) => {
    host.channelVersion = version;
    const user = userEvent.setup();
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    if (version) await screen.findByTestId('bot-channel');
    else await waitFor(() => expect(host.reads).toContain('/api/pa/bots/release-captain'));
    const box = within(screen.getByTestId('bot-dm-composer')).getByRole('textbox');
    const long = Array.from({ length: 10 }, (_, i) => `trace ${i}`).join('\n');
    fireEvent.paste(box, { clipboardData: { items: [], getData: () => long } });
    fireEvent.paste(box, { clipboardData: { items: [], getData: () => '/Users/me/acme/logs/' } });
    await user.type(box, 'Look at these{Enter}');
    const route = '/api/pa/bots/release-captain/messages';
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url) === route && init?.method === 'POST')).toBe(true));
    const [, init] = vi.mocked(fetch).mock.calls.find(([url, request]) => String(url) === route && request?.method === 'POST')!;
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ text: 'Look at these',
      context_items: [{ type: 'pastedText', text: long }, { type: 'folder', path: '/Users/me/acme/logs', name: 'logs' }],
      composer_document: { version: 1 } });
    // The composer's own client key (a retry is the same send), not a fresh one.
    expect(body.key).toMatch(/^web-/);
  });

  it('retries an interrupted channel send with its original owner message key', async () => {
    host.channelVersion = 1;
    const original = fetch;
    const sends: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input, init) => {
      if (String(input).endsWith('/messages') && init?.method === 'POST') {
        sends.push(JSON.parse(String(init.body)).key);
        if (sends.length === 1) throw new TypeError('Response lost');
      }
      return original(input, init);
    }));
    const user = userEvent.setup();
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    await screen.findByTestId('bot-channel');
    await user.type(within(screen.getByTestId('bot-dm-composer')).getByRole('textbox'), 'Check delivery{Enter}');
    await user.click(within(await screen.findByTestId('channel-pending')).getByRole('button', { name: 'Retry' }));
    expect(sends).toEqual([expect.any(String), sends[0]]);
  });

  it.each(['session-bot', 'session-plain'])('offers system-browser links in %s', async id => {
    const noop = vi.fn();
    const session = sessionContractFixture({ id, status: 'done' });
    const commands = {
      onSend: noop, onSendSkill: noop, onStop: noop, onApprove: noop, onQueueAdd: noop, onQueueRemove: noop,
      onQueueUpdate: noop, onQueueClear: noop, onQueueSendNow: noop, onSteer: noop, onSetMode: noop,
      onSetModel: noop, onSetEffort: noop, onSetServiceTier: noop, onSetNativeConfig: noop, onSetTurnConfig: noop,
      onArchive: noop, onPin: noop, onRecover: noop, onMerge: noop, onDrop: noop, onRename: noop,
    };
    render(<LocaleProvider locale="en"><ConversationTab
      session={session} workspace={null} items={[{ ...items[0]!, text: '[Release notes](https://example.test/notes) and http://example.test/log' } as TranscriptItem]}
      history={undefined} pending={false} queue={[]} plan={undefined} commands={commands}
      fileRehype={null} onOpenFile={noop} onOpenRelativeFile={noop}
      onOpenDiff={noop} onOpenPlan={noop} onOpenChat={noop} onShowLastTurnChanges={noop}
      onReopen={noop} onOpenAgents={noop} onLoadOlder={noop} onRetryHistory={noop}
      onLoadMessageContext={noop} onReturnToLatest={noop} scheduleFocus={null} onConsumeScheduleFocus={noop}
      messageFocus={null} onConsumeMessageFocus={noop} directory={{ find: noop, open: noop }}
    /></LocaleProvider>);
    for (const name of ['Release notes', 'http://example.test/log']) {
      expect(await screen.findByRole('link', { name })).toHaveAttribute('target', '_blank');
    }
  });

  it('sends the selected Host option ID when two PA ask labels match', async () => {
    host.channelVersion = 1;
    const page = structuredClone(channelScene);
    const question = page.items.find(row => row.kind === 'question');
    if (question?.kind !== 'question' || question.target.type !== 'ask') throw new Error('expected PA ask fixture');
    question.options = ['Ship', 'Ship'];
    question.response = { inputs: [], choices: [
      { kind: 'ask', label: 'Ship', optionId: 'provider-first' },
      { kind: 'ask', label: 'Ship', optionId: 'provider-second' },
    ] };
    const original = fetch;
    const replies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/channel')) return Response.json(page);
      if (path.endsWith('/answer')) {
        replies.push(JSON.parse(String(init?.body)));
        return Response.json({ ask: {} });
      }
      return original(input, init);
    }));
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    const card = await screen.findByTestId('question-' + question.id);
    await userEvent.click(within(card).getAllByRole('button', { name: 'Ship' })[1]!);
    expect(replies).toEqual([{ optionId: 'provider-second' }]);
  });

  it.each([
    [0, 'provider.Run', 'allow_once'],
    [1, 'provider.DoNotRun', 'decline'],
  ] as const)('sends the Host decision for duplicate Yes button %i', async (index, optionId, decision) => {
    host.channelVersion = 1;
    const page = structuredClone(channelScene);
    const question = page.items.find(row => row.kind === 'question');
    if (question?.kind !== 'question') throw new Error('expected question');
    question.target = { type: 'approval', sessionId: 'session-bot', interactionId: 'native-approval' };
    question.options = ['Yes', 'Yes'];
    question.response = { inputs: [], choices: [
      { kind: 'native', label: 'Yes', optionId: 'provider.DoNotRun', decision: 'decline' },
      { kind: 'native', label: 'Yes', optionId: 'provider.Run', decision: 'allow_once' },
    ] };
    const original = fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/channel') ? Promise.resolve(Response.json(page)) : original(input, init));
    const approve = vi.fn();
    const item: TranscriptItem = {
      kind: 'approval', id: 'native', approvalId: 'native-approval', status: 'pending',
      title: 'Check', reason: '', cmd: '', risk: 'low',
      actions: [
        { id: 'provider.DoNotRun', label: 'Yes', style: 'danger' },
        { id: 'provider.Run', label: 'Yes', style: 'primary' },
      ],
      nativeOptions: [
        { optionId: 'provider.DoNotRun', label: 'Yes', kind: 'reject_once' },
        { optionId: 'provider.Run', label: 'Yes', kind: 'allow_once' },
      ],
    };
    renderBotSession(sessionContractFixture({ id: 'session-bot' }), false, [item], approve);
    const card = await screen.findByTestId('question-' + question.id);
    await userEvent.click(within(card).getAllByRole('button', { name: 'Yes' })[index]!);
    expect(approve).toHaveBeenCalledWith('native-approval', decision, undefined,
      expect.objectContaining({ nativeOptionId: optionId }));
  });

  it('submits the native option ID from the pending interaction in a channel card', async () => {
    host.channelVersion = 1;
    const approve = vi.fn();
    const item: TranscriptItem = {
      kind: 'approval', id: 'native', approvalId: 'native-approval', status: 'pending',
      title: 'Check', reason: '', cmd: '', risk: 'low',
      nativeOptions: [{ optionId: 'provider.once.72', kind: 'allow_once', label: 'Proceed for this request' }],
    };
    renderBotSession(sessionContractFixture({ id: 'session-bot' }), false, [item], approve);
    const channel = await screen.findByTestId('bot-channel');
    await userEvent.click(await within(channel).findByRole('button', { name: 'Proceed for this request' }));
    expect(approve).toHaveBeenCalledWith('native-approval', 'allow_once', undefined,
      expect.objectContaining({ nativeOptionId: 'provider.once.72' }));
  });

  it('opens a channel bot’s thread in Panel 2 and leaves Status in its own slot at its own width', async () => {
    host.channelVersion = 1;
    const original = fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const root = /\/release-captain\/threads\/([^/?]+)/.exec(path)?.[1];
      return root && threadScenes[decodeURIComponent(root)] ? Response.json(threadScenes[decodeURIComponent(root)]) : original(input, init);
    }));
    // A wide window: Status sits beside the conversation (an overlay closes on any outside click).
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function measured(this: HTMLElement) {
      return this.classList.contains('main-row') ? 1800 : 0;
    });
    onTestFinished(() => width.mockRestore());
    const user = userEvent.setup();
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }), false, items, vi.fn(), true);
    const channel = await screen.findByTestId('bot-channel');
    await user.click(await screen.findByTestId('chat-status'));
    const status = await screen.findByTestId('status-panel');
    const row = status.closest('.main-row') as HTMLElement;
    expect(status).toHaveAttribute('data-mode', 'side');
    const before = row.style.getPropertyValue('--sp-width');
    expect(before).toBe('380px');
    await user.click(within(channel).getByTestId('thread-link-morning'));
    const pane = await within(screen.getByTestId('panel2')).findByTestId('thread-pane');
    expect(screen.getByTestId('panel2-view')).toHaveTextContent('thread');
    expect(within(row).queryByTestId('thread-pane')).toBeNull();
    expect(within(pane).getByTestId('thread-composer')).toBeInTheDocument();
    // Status is still open, in its own slot, at its own width.
    expect(screen.getByTestId('status-panel')).toBe(status);
    expect(row.style.getPropertyValue('--sp-width')).toBe(before);
    expect(screen.queryByTestId('pane-resize-bot-thread')).toBeNull();
    await user.click(within(pane).getByRole('button', { name: /Close/ }));
    await waitFor(() => expect(screen.queryByTestId('thread-pane')).toBeNull());
    expect(screen.getByTestId('panel2-view')).toHaveTextContent('closed');
    expect(screen.getByTestId('status-panel')).toBe(status);
    expect(row.style.getPropertyValue('--sp-width')).toBe(before);
  });

  it('ignores an unknown channel version', async () => {
    host.channelVersion = 2;
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    await screen.findByText('Flat transcript reply');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(screen.queryByTestId('bot-channel')).toBeNull();
  });

  it('renders the channel in place of the flat transcript with channelVersion 1', async () => {
    host.channelVersion = 1;
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    const channel = await screen.findByTestId('bot-channel');
    expect(within(channel).getByText('Checkout is green. Two items need a decision before 2.4.1.')).toBeInTheDocument();
    expect(screen.queryByText('Flat transcript reply')).toBeNull();
    // Reads only: opening the channel never posts anything but its read cursor.
    expect(host.reads.some(path => path === '/api/pa/bots/release-captain/channel')).toBe(true);
  });

  it('keeps job cards and finished-job excerpts out of the DM timeline (0.7.4: they live in Tasks)', async () => {
    host.channelVersion = 1;
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'done' }));
    const channel = await screen.findByTestId('bot-channel');
    await within(channel).findByText('Checkout is green. Two items need a decision before 2.4.1.');
    expect(within(channel).queryByTestId('job-card-checkout')).toBeNull();
    expect(within(channel).queryByTestId('job-card-packaging')).toBeNull();
    expect(channel.querySelector('[data-entry-id="excerpt-electron"]')).toBeNull();
  });

  it("opens a bot's Worker read-only: no composer, a note naming its bot (0.7.4)", async () => {
    renderBotSession(sessionContractFixture({ id: 'session-worker', status: 'done', created_by_session_id: 'session-bot' }));
    expect(await screen.findByTestId('worker-readonly')).toHaveTextContent('Release captain and this Worker talk here');
    expect(document.querySelector('.composer, [data-testid="composer-agent-icon"]')).toBeNull();
  });

  it('keeps the composer for a session the owner runs', async () => {
    renderBotSession(sessionContractFixture({ id: 'session-mine', status: 'done' }));
    await screen.findByText('Flat transcript reply');
    expect(screen.queryByTestId('worker-readonly')).toBeNull();
    expect(document.querySelector('.composer, [data-testid="composer-agent-icon"]')).not.toBeNull();
  });

  it('leaves ordinary sessions untouched', async () => {
    host.channelVersion = 1;
    renderBotSession(sessionContractFixture({ id: 'session-plain', status: 'done' }));
    await screen.findByText('Flat transcript reply');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(screen.queryByTestId('bot-channel')).toBeNull();
  });
});

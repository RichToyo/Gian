// A bot's own conversation in SessionMain: what the owner writes goes to the
// bot, whole, and once; and a Worker's, which is only read.
import userEvent from '@testing-library/user-event';
import { injectComposerAttachment, injectComposerContextItems, injectComposerDraft } from '../src/components/Composer.js';
import { render, screen, waitFor } from '@testing-library/react';
import type { Session } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationTab } from '../src/views/ConversationTab.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';

// The Host's answers: one bot whose conversation is `session-bot`.
const host = vi.hoisted(() => ({ reads: [] as string[] }));

const bot = vi.hoisted(() => ({
  id: 'release-captain', name: 'Release captain', instructions: '', agentId: 'agent-codex', modelId: null, effort: null,
  createdAt: 0, sessionId: 'session-bot', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
}));

function answer(path: string): unknown {
  if (path === '/api/pa/bots') return { bots: [bot], agents: [], enabled: true };
  if (path === '/api/pa/bots/release-captain/messages') return { event: { id: 'queued', state: 'queued' } };
  if (path === '/api/pa/jobs') return { jobs: [] };
  if (path === '/api/pa/bots/release-captain') return { bot };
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

const items: TranscriptItem[] = [{ kind: 'assistant', id: 'reply-1', text: 'The importer is tidy', ts: 1_000, turn: 1 } as TranscriptItem];

function renderBotSession(session: Session, pending = false, transcript = items, onApprove = vi.fn(), onStop = vi.fn()) {
  const noop = vi.fn();
  render(
    <LocaleProvider locale="en">
      <SessionMain
        session={session} workspace={null} items={transcript} hydrated pending={pending} queue={[]}
        onSend={noop} onSendSkill={noop} onStop={onStop} onApprove={onApprove} onQueueAdd={noop} onQueueRemove={noop}
        onQueueUpdate={noop} onQueueClear={noop} onQueueSendNow={noop} onSteer={noop} onSetMode={noop}
        onSetModel={noop} onSetEffort={noop} onSetServiceTier={noop} onSetNativeConfig={noop} onShowLastTurnChanges={noop}
      />
    </LocaleProvider>,
  );
}

describe('a bot’s conversation and its Worker’s', () => {
  beforeEach(() => {
    localStorage.clear();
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

  it('hands a working bot the owner’s message through its own queue, and stops it', async () => {
    const user = userEvent.setup();
    const stop = vi.fn();
    renderBotSession(sessionContractFixture({ id: 'session-bot', status: 'running' }), true, items, vi.fn(), stop);
    await waitFor(() => expect(host.reads).toContain('/api/pa/bots/release-captain'));
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(stop).toHaveBeenCalledOnce();
    await user.type(screen.getByRole('textbox'), 'Include the earlier result{Enter}');
    const route = '/api/pa/bots/release-captain/messages';
    await waitFor(() => expect(host.reads).toContain(route));
    const sends = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === route);
    expect(sends).toHaveLength(1);
    expect(sends[0]![1]?.method).toBe('POST');
    expect(JSON.parse(String(sends[0]![1]?.body))).toMatchObject({
      text: 'Include the earlier result', key: expect.any(String),
    });
  });

  it.each(['send', 'queue', 'steer'] as const)('posts the full message with the composer’s client key (%s)', async mode => {
    vi.stubGlobal('URL', class extends URL { static revokeObjectURL = vi.fn(); });
    const long = Array.from({ length: 10 }, (_, i) => `trace ${i}`).join('\n');
    injectComposerDraft('session-bot', 'Look at these');
    injectComposerAttachment('session-bot', { path: '/tmp/test.png', mime: 'image/png', size: 42, name: 'test.png' });
    injectComposerContextItems('session-bot', [
      { type: 'pastedText', id: 'paste', text: long, lineCount: 10, byteSize: long.length },
      { type: 'folder', id: 'folder', path: '/Users/me/acme/logs', name: 'logs' },
    ]);
    const user = userEvent.setup();
    const running = mode !== 'send';
    renderBotSession(sessionContractFixture({ id: 'session-bot', executor: 'codex', status: running ? 'running' : 'done' }), running);
    await waitFor(() => expect(host.reads).toContain('/api/pa/bots/release-captain'));
    if (running) {
      await user.click(screen.getByRole('textbox'));
      await user.keyboard(mode === 'queue' ? '{Enter}' : '{Control>}{Enter}{/Control}');
    } else {
      await user.click(screen.getByRole('button', { name: 'Send' }));
    }
    const route = '/api/pa/bots/release-captain/messages';
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url) === route && init?.method === 'POST')).toBe(true));
    const [, init] = vi.mocked(fetch).mock.calls.find(([url, request]) => String(url) === route && request?.method === 'POST')!;
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ text: 'Look at these',
      items: [{ type: 'localImage', path: '/tmp/test.png', mime: 'image/png', size: 42, name: 'test.png' }],
      context_items: [{ type: 'pastedText', text: long }, { type: 'folder', path: '/Users/me/acme/logs', name: 'logs' }],
      composer_document: { version: 1 } });
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    expect(body.key).toMatch(/^web-/);
  });

  it('tries an interrupted send again with its original key: the Host takes it once', async () => {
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
    await waitFor(() => expect(host.reads).toContain('/api/pa/bots/release-captain'));
    await user.type(screen.getByRole('textbox'), 'Check delivery{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(sends).toEqual([expect.any(String), sends[0]]));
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

  it("opens a bot's Worker with the normal session view and a read-only disabled composer naming its bot", async () => {
    renderBotSession(sessionContractFixture({ id: 'session-worker', status: 'done', created_by_session_id: 'session-bot' }));
    const readonlyComposer = await screen.findByTestId('worker-readonly');
    expect(readonlyComposer).toHaveAttribute('data-readonly', 'true');
    expect(readonlyComposer).toHaveClass('is-readonly');
    expect(readonlyComposer).toHaveTextContent('Read-only worker session — managed by Release captain');
    expect(document.querySelector('.composer')).not.toBeNull();
  });

  it('keeps the composer for a session the owner runs', async () => {
    renderBotSession(sessionContractFixture({ id: 'session-mine', status: 'done' }));
    await screen.findByText('The importer is tidy');
    expect(screen.queryByTestId('worker-readonly')).toBeNull();
    expect(document.querySelector('.composer, [data-testid="composer-agent-icon"]')).not.toBeNull();
  });
});

// Assistants outside their old page: the avatar, the Agents page section,
// a new bot from Chats, and stopping work from a pre-0.7 job chat's Summary.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, Workspace } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { AssistantAvatar } from '../src/components/AssistantAvatar.js';
import { BotLookDialog, NewAssistantDialog } from '../src/assistants/AssistantDialogs.js';
import { BOT_COLORS, BOT_ICONS, defaultBotColor } from '@gian/shared';
import { AssistantsSection } from '../src/assistants/AssistantsSection.js';
import { AssistantDetailPanel } from '../src/assistants/AssistantDetailPanel.js';
import { SessionsSidebar } from '../src/components/SessionsSidebar.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { ChatStatus } from '../src/components/ChatStatus.js';
import { __resetScheduleBadgeForTest } from '../src/controllers/use-schedules.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import { mockFetch } from './setup.js';
import { renderWithOperations } from './operation-test-utils.js';

const BOT = { id: 'bot-1', name: 'Release bot', agentId: 'agent-claude', instructions: 'Prefer Codex for code.' };
const workspace = { id: 'ws-1', name: 'Gian-Dev', hidden: 0, pinned_at: null, sort_order: null } as Workspace;

type Call = { url: string; method: string; body: unknown };

function installPa(calls: Call[], options: { bots?: typeof BOT[]; jobStatus?: string; off?: boolean } = {}) {
  const bots = options.bots ?? [BOT];
  const job = { id: 'job-1', botId: 'bot-1', title: 'Ship 0.7', goal: '', sessionId: 'bot-chat',
    status: options.jobStatus ?? 'working', createdAt: 1, updatedAt: 2 };
  mockFetch(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === '/api/pa/bots' && method === 'GET') {
      return new Response(JSON.stringify(options.off
        ? { bots: [], agents: [], enabled: false }
        : { bots, agents: [{ id: 'agent-claude', name: 'Claude Code' }] }));
    }
    if (url === '/api/pa/bots/bot-1' && method === 'PATCH') {
      const patch = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ bot: { ...BOT, ...patch } }));
    }
    if (url === '/api/pa/bots' && method === 'POST') {
      return new Response(JSON.stringify({ bot: { ...BOT, id: 'bot-2', name: 'Docs bot', sessionId: 'docs-chat' } }), { status: 201 });
    }
    if (url === '/api/pa/jobs') return new Response(JSON.stringify({ jobs: [job] }));
    if (url === '/api/pa/jobs/job-1/cancel') return new Response(JSON.stringify({ stopErrors: [] }));
    if (url === '/api/pa/jobs/job-1') return new Response(JSON.stringify({ job, assignments: [], timers: [] }));
    if (url.startsWith('/api/schedules')) return new Response(JSON.stringify({ schedules: [] }));
    return new Response('{}', { status: 404 });
  });
}

describe('AssistantAvatar', () => {
  it('shows the bot\'s icon on a tile in its colour, never initials', () => {
    render(<AssistantAvatar name="Release bot" seed="bot-1" icon="rocket" color="teal" agentProxy="claude" agentName="Claude Code" size={28} />);
    const avatar = screen.getByRole('img', { name: 'Release bot' });
    expect(avatar).toHaveTextContent('');
    expect(avatar).toHaveAttribute('data-icon', 'rocket');
    expect(avatar).toHaveAttribute('data-color', 'teal');
    expect(avatar.querySelector('.aa-tile svg')).not.toBeNull();
    expect(avatar.querySelector('.aa-badge')).not.toBeNull();
  });

  it('falls back to the bot icon and a colour kept per bot id, with no badge at list-row size', () => {
    render(<AssistantAvatar name="Release bot" seed="bot-1" icon="not-an-icon" agentProxy="claude" size={16} />);
    const avatar = screen.getByRole('img', { name: 'Release bot' });
    expect(avatar).toHaveAttribute('data-icon', 'bot');
    expect(avatar).toHaveAttribute('data-color', defaultBotColor('bot-1'));
    expect(avatar.querySelector('.aa-badge')).toBeNull();
  });
});

describe('Bot icon and colour', () => {
  it('picks an icon and a colour when creating a bot and sends them', async () => {
    const calls: Call[] = [];
    installPa(calls);
    const user = userEvent.setup();
    renderWithOperations(
      <LocaleProvider locale="en">
        <NewAssistantDialog onClose={vi.fn()} onCreated={vi.fn()} />
      </LocaleProvider>,
    );
    const form = await screen.findByTestId('new-assistant-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Inbox');
    expect(within(form).getAllByRole('radio').length).toBe(BOT_ICONS.length + BOT_COLORS.length);
    await user.click(screen.getByTestId('bot-icon-inbox'));
    await user.click(screen.getByTestId('bot-color-teal'));
    await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Create assistant' }));
    await waitFor(() => expect(calls.some(call => call.url === '/api/pa/bots' && call.method === 'POST')).toBe(true));
    expect(calls.find(call => call.url === '/api/pa/bots')!.body).toMatchObject({ name: 'Inbox', icon: 'inbox', color: 'teal' });
  });

  it('changes a bot\'s icon and colour from its menu (PATCH)', async () => {
    const calls: Call[] = [];
    installPa(calls);
    const onSaved = vi.fn();
    render(
      <LocaleProvider locale="en">
        <BotLookDialog bot={{ id: 'bot-1', name: 'Release bot', icon: 'bot', color: 'plum' }} onClose={vi.fn()} onSaved={onSaved} />
      </LocaleProvider>,
    );
    fireEvent.click(screen.getByTestId('bot-icon-rocket'));
    fireEvent.click(screen.getByTestId('bot-color-amber'));
    fireEvent.click(screen.getByTestId('bot-look-save'));
    await waitFor(() => expect(calls.some(call => call.url === '/api/pa/bots/bot-1' && call.method === 'PATCH')).toBe(true));
    expect(calls.find(call => call.method === 'PATCH')!.body).toEqual({ icon: 'rocket', color: 'amber' });
  });
});

describe('Agents page: Assistants section', () => {
  beforeEach(() => __resetFeedback());

  it('lists assistants with the Agent they run on and creates a new one', async () => {
    const calls: Call[] = [];
    installPa(calls);
    const user = userEvent.setup();
    const onSelect = vi.fn();
    renderWithOperations(
      <LocaleProvider locale="en">
        <AssistantsSection agentById={id => (id === 'agent-claude' ? { name: 'Claude Code', proxy: 'claude' } : undefined)}
                           onSelect={onSelect} />
      </LocaleProvider>,
    );
    const row = await screen.findByTestId('assistant-row-bot-1');
    expect(row).toHaveTextContent('Release bot');
    expect(row).toHaveTextContent('Runs on Claude Code');
    // A row selects the assistant (its page opens in Panel 2), no dialog.
    await user.click(row);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'bot-1' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('assistant-add'));
    const form = await screen.findByTestId('new-assistant-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Docs bot');
    await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Create assistant' }));
    await waitFor(() => expect(calls.some(call => call.url === '/api/pa/bots' && call.method === 'POST')).toBe(true));
    expect(calls.find(call => call.url === '/api/pa/bots')!.body)
      .toMatchObject({ name: 'Docs bot', agentId: 'agent-claude' });
  });
});

describe('Agents page: an assistant in Panel 2', () => {
  beforeEach(() => __resetFeedback());

  it('edits the standing instructions in place and lists its work', async () => {
    const calls: Call[] = [];
    installPa(calls);
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const onOpenConversation = vi.fn();
    render(
      <LocaleProvider locale="en">
        <AssistantDetailPanel bot={BOT} agent={{ name: 'Claude Code', proxy: 'claude' }}
                              onSaved={onSaved} onOpenConversation={onOpenConversation} onClose={vi.fn()} />
      </LocaleProvider>,
    );
    const detail = screen.getByTestId('assistant-detail');
    expect(detail).toHaveTextContent('Runs on Claude Code');
    const save = within(detail).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();

    const text = within(detail).getByRole('textbox', { name: 'Standing instructions' });
    await user.clear(text);
    await user.type(text, 'Prefer Kimi.');
    await user.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ instructions: 'Prefer Kimi.' })));
    expect(calls).toContainEqual({ url: '/api/pa/bots/bot-1', method: 'PATCH', body: { instructions: 'Prefer Kimi.' } });

    // Its work, with status; a row opens the work's chat.
    const work = await screen.findByTestId('assistant-work-job-1');
    expect(work).toHaveTextContent('Ship 0.7');
    expect(work).toHaveTextContent('Working');
    await user.click(work);
    expect(onOpenConversation).toHaveBeenCalledWith('bot-chat');
  });
});

describe('Agents page: the Assistants preview switch', () => {
  beforeEach(() => __resetFeedback());

  it('offers Turn on while Assistants are off and saves the setting', async () => {
    const calls: Call[] = [];
    installPa(calls, { off: true });
    const user = userEvent.setup();
    renderWithOperations(
      <LocaleProvider locale="en">
        <AssistantsSection agentById={() => undefined} onSelect={() => {}} />
      </LocaleProvider>,
    );
    expect(await screen.findByTestId('assistants-off')).toHaveTextContent('turned off');
    expect(screen.queryByTestId('assistant-add')).toBeNull();
    await user.click(screen.getByTestId('assistants-turn-on'));
    await waitFor(() => expect(calls.some(call => call.url.startsWith('/api/settings')
      && JSON.stringify(call.body).includes('"assistants_enabled":true'))).toBe(true));
  });
});

describe('Messages: a new bot from the header menu', () => {
  beforeEach(() => __resetScheduleBadgeForTest());

  it('creates the bot through the bots API and opens its one conversation', async () => {
    const calls: Call[] = [];
    installPa(calls, { bots: [{ ...BOT, sessionId: 'bot-chat' } as typeof BOT] });
    const user = userEvent.setup();
    const onSelect = vi.fn();
    renderWithOperations(
      <LocaleProvider locale="en">
        <ContextMenuProvider>
          <SessionsSidebar
            mode="sessions"
            workspaces={[workspace]}
            sessions={[{ id: 'bot-chat', name: 'Release bot', workspace_id: 'ws-1', task_id: null, type: 'session',
              executor: 'claude', status: 'done', unread: 0, archived: 0, pinned_at: null,
              updated_at: '2026-12-01T00:00:00.000Z' } as Session]}
            activeSessionId={null}
            onNewWorkspace={vi.fn()}
            onPinSession={vi.fn()} onArchiveSession={vi.fn()} onSelect={onSelect}
          />
        </ContextMenuProvider>
      </LocaleProvider>,
    );
    // The bot's conversation shows the bot, not the Agent logo.
    await waitFor(() => expect(within(screen.getByTestId('session-row-bot-chat'))
      .getByRole('img', { name: 'Release bot' })).toBeInTheDocument());

    await user.click(screen.getByTestId('messages-more'));
    await user.click(await screen.findByTestId('ctx-new-bot'));
    const form = await screen.findByTestId('new-assistant-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Docs bot');
    await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Create assistant' }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('docs-chat'));
    expect(calls.find(call => call.url === '/api/pa/bots' && call.method === 'POST')!.body)
      .toMatchObject({ name: 'Docs bot', agentId: 'agent-claude' });
    expect(calls.some(call => call.url === '/api/pa/jobs')).toBe(false);
  });
});

describe('Summary: stop an assistant\'s work', () => {
  beforeEach(() => __resetFeedback());

  it('asks first, then stops the job', async () => {
    const calls: Call[] = [];
    installPa(calls);
    const user = userEvent.setup();
    render(
      <LocaleProvider locale="en">
        <ChatStatus session={{ id: 'bot-chat' } as Session} items={[]} onShowLastTurn={vi.fn()} />
      </LocaleProvider>,
    );
    await user.click(await screen.findByTestId('chat-status'));
    await user.click(screen.getByTestId('cs-stop-job'));
    await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
    expect(calls).toHaveLength(0);
    resolveConfirm(getSnapshot().confirms[0]!.id, true);
    await waitFor(() => expect(calls.map(call => call.url)).toContain('/api/pa/jobs/job-1/cancel'));
  });
});

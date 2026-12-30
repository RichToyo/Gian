// Assistants outside their old page: the avatar, the Agents page section,
// a new bot from Chats, and stopping work from a pre-0.7 job chat's Summary.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, Workspace } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { AssistantAvatar } from '../src/components/AssistantAvatar.js';
import { BotLookDialog, NewAssistantDialog } from '../src/assistants/AssistantDialogs.js';
import { __resetBotLooksForTest, botLookOf, seedColor } from '../src/identity/looks.js';
import { configureIdentityApi } from '../src/identity/identity-api.js';
import { createMockIdentityApi } from '../harness/fixtures/identity-mock.js';
import { BotsSidebarHost } from '../src/botsv8/BotsSidebar.js';
import { MenuProvider } from '../src/ui/index.js';
import { SessionStatusBody } from '../src/components/SessionStatus.js';
import { __resetScheduleBadgeForTest } from '../src/controllers/use-schedules.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import { mockFetch } from './setup.js';
import { renderWithOperations } from './operation-test-utils.js';
import { choose } from './select.js';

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

describe('AssistantAvatar (PRD §8: Upload image or Letter)', () => {
  beforeEach(() => __resetBotLooksForTest());

  it("shows a bot's initial on a tile in the colour nearest its 0.7.6 colour, with the Agent badge", () => {
    render(<AssistantAvatar name="Release bot" seed="bot-1" icon="rocket" color="teal" agentProxy="claude" agentName="Claude Code" size={28} />);
    const avatar = screen.getByRole('img', { name: 'Release bot' });
    expect(avatar).toHaveAttribute('data-look', 'letter');
    expect(avatar).toHaveAttribute('data-color', 'teal');
    expect(within(avatar).getByTestId('identity-face')).toHaveTextContent('R');
    expect(avatar.querySelector('.aa-badge')).not.toBeNull();
  });

  it('falls back to a colour kept per bot id, with no badge at list-row size', () => {
    render(<AssistantAvatar name="Release bot" seed="bot-1" agentProxy="claude" size={16} />);
    const avatar = screen.getByRole('img', { name: 'Release bot' });
    expect(avatar).toHaveAttribute('data-color', seedColor('bot-1'));
    expect(avatar.querySelector('.aa-badge')).toBeNull();
  });
});

describe('Bot avatar: creation and the conversation menu (R5-D4)', () => {
  beforeEach(() => { __resetBotLooksForTest(); configureIdentityApi(null); });

  it('picks Letter + a colour when creating a bot; no 0.7.6 icon or colour goes to the Host', async () => {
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
    expect(within(form).getByTestId('avatar-mode-letter')).toHaveAttribute('aria-checked', 'true');
    expect(within(form).getByTestId('avatar-saved-note')).toHaveTextContent('Saved on this device');
    await user.click(within(form).getByTestId('avatar-color-azure'));
    await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Create bot' }));
    await waitFor(() => expect(calls.some(call => call.url === '/api/pa/bots' && call.method === 'POST')).toBe(true));
    const body = calls.find(call => call.url === '/api/pa/bots')!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'Inbox' });
    expect(body).not.toHaveProperty('icon');
    await waitFor(() => expect(botLookOf({ id: 'bot-2' })).toEqual({ kind: 'letter', color: 'azure' }));
  });

  it('sends an optional workspaceId when a user picks a project workspace in NewAssistantDialog', async () => {
    const calls: Call[] = [];
    installPa(calls);
    const user = userEvent.setup();
    renderWithOperations(
      <LocaleProvider locale="en">
        <NewAssistantDialog
          workspaces={[{ id: 'ws-alpha', name: 'Alpha Repo' }]}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </LocaleProvider>,
    );
    const form = await screen.findByTestId('new-assistant-form');
    await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeEnabled());
    // A Bot has a name: neither the button nor Enter sends one without.
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), '  {Enter}');
    expect(within(form).getByRole('button', { name: 'Create bot' })).toBeDisabled();
    expect(calls.some(call => call.url === '/api/pa/bots' && call.method === 'POST')).toBe(false);
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Alpha Bot');
    choose(within(form).getByTestId('new-assistant-workspace'), 'ws-alpha');
    await user.click(within(form).getByRole('button', { name: 'Create bot' }));
    await waitFor(() => expect(calls.some(call => call.url === '/api/pa/bots' && call.method === 'POST')).toBe(true));
    const body = calls.find(call => call.url === '/api/pa/bots')!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'Alpha Bot', workspaceId: 'ws-alpha' });
  });

  it("changes a bot's avatar from its menu through the identity adapter, never a 0.7.6 PATCH", async () => {
    const calls: Call[] = [];
    installPa(calls);
    const api = createMockIdentityApi();
    configureIdentityApi(api);
    const onClose = vi.fn();
    render(
      <LocaleProvider locale="en">
        <BotLookDialog bot={{ id: 'bot-1', name: 'Release bot', color: 'plum' }} onClose={onClose} />
      </LocaleProvider>,
    );
    expect(screen.queryByTestId('avatar-saved-note')).toBeNull();
    fireEvent.click(screen.getByTestId('avatar-color-citron'));
    fireEvent.click(screen.getByTestId('bot-look-save'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.saved).toEqual([{ kind: 'bot', botId: 'bot-1', look: { kind: 'letter', color: 'citron' } }]);
    expect(calls.some(call => call.method === 'PATCH')).toBe(false);
    configureIdentityApi(null);
  });
});

describe('Bots & Sessions: a new local bot from the Bots group (ported from Messages, 0.8 F2)', () => {
  beforeEach(() => __resetScheduleBadgeForTest());

  it('creates the bot through the bots API and opens its page', async () => {
    const calls: Call[] = [];
    installPa(calls, { bots: [{ ...BOT, sessionId: 'bot-chat' } as typeof BOT] });
    const user = userEvent.setup();
    const openBot = vi.fn();
    const bot = { ...BOT, sessionId: 'bot-chat', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
      pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
      modelId: null, effort: null, createdAt: 1 } as const;
    renderWithOperations(
      <LocaleProvider locale="en">
        <MenuProvider>
          <BotsSidebarHost runtime={null} bots={[bot]} sessions={[] as Session[]} workspaces={[workspace]} activeKey={null}
                           actions={{ openBot, openWorker: vi.fn(), openSession: vi.fn() }} />
        </MenuProvider>
      </LocaleProvider>,
    );
    // The bot's row shows the bot, not the Agent logo.
    expect(within(screen.getByTestId('bots8-bot:bot-1:open')).getByRole('img', { name: 'Release bot' })).toBeInTheDocument();

    await user.click(screen.getByTestId('bots8-add'));
    const form = await screen.findByTestId('new-assistant-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Docs bot');
    await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Create bot' }));
    await waitFor(() => expect(openBot).toHaveBeenCalledWith('bot-2'));
    expect(calls.find(call => call.url === '/api/pa/bots' && call.method === 'POST')!.body)
      .toMatchObject({ name: 'Docs bot', agentId: 'agent-claude' });
    expect(calls.some(call => call.url === '/api/pa/jobs')).toBe(false);
  });
});

describe('Status: stop an older assistant\'s work', () => {
  beforeEach(() => __resetFeedback());

  it('asks first, then stops the job', async () => {
    const calls: Call[] = [];
    installPa(calls);
    const user = userEvent.setup();
    render(
      <LocaleProvider locale="en">
        <SessionStatusBody session={{ id: 'bot-chat', executor: 'claude' } as Session} items={[]} onShowLastTurn={vi.fn()} />
      </LocaleProvider>,
    );
    await user.click(await screen.findByTestId('cs-stop-job'));
    await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
    expect(calls).toHaveLength(0);
    resolveConfirm(getSnapshot().confirms[0]!.id, true);
    await waitFor(() => expect(calls.map(call => call.url)).toContain('/api/pa/jobs/job-1/cancel'));
  });
});

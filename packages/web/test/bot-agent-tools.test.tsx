// Bots need the Gian tools, which an Agent has only when its Proxy provides
// them. The New bot flow keeps such Agents in the list, disabled with the
// reason; an existing bot on one says so plainly.
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, Workspace } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { NewAssistantDialog } from '../src/assistants/AssistantDialogs.js';
import { BotsNewButton, BotsSidebarHost } from '../src/botsv8/BotsSidebar.js';
import type { BotView } from '../src/bots/bots-client.js';
import { MenuProvider } from '../src/ui/index.js';
import { BotAgentNotice } from '../src/bots/BotConversation.js';
import { mockFetch } from './setup.js';
import { renderWithOperations } from './operation-test-utils.js';
import { optionsOf } from './select.js';

const CANT = "Can't run bots: this Agent doesn't provide Gian tools.";
const workspace = { id: 'ws-1', name: 'Gian-Dev', hidden: 0, pinned_at: null, sort_order: null } as Workspace;

type Agent = { id: string; name: string; pluginId?: string; proxy?: string; canRunBots?: 'yes' | 'no' | 'unknown' };

/** A bot from before, on an Agent that can't run bots: it has no conversation. */
const EXISTING = {
  id: 'bot-1', name: 'Release bot', instructions: '', agentId: 'zcode', modelId: null, effort: null, createdAt: 1,
  sessionId: null, workspaceId: null, taskId: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null,
  conversationError: 'Some earlier failure', agentCanRunBots: 'no' as const, activity: 'idle' as const, unseenMessages: 0,
  activeWorkers: 0, openAsks: 0, openWorkItems: 0,
};

function installPa(agents: Agent[], bots: Array<Record<string, unknown>> = []) {
  const posts: Array<Record<string, unknown>> = [];
  mockFetch(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/pa/bots' && method === 'GET') return new Response(JSON.stringify({ bots, agents }));
    if (url === '/api/pa/bots' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      posts.push(body);
      return new Response(JSON.stringify({ bot: { id: 'bot-new', name: body.name, agentId: body.agentId, sessionId: null } }), { status: 201 });
    }
    if (url === '/api/pa/jobs') return new Response(JSON.stringify({ jobs: [] }));
    if (url.startsWith('/api/schedules')) return new Response(JSON.stringify({ schedules: [] }));
    return new Response('{}', { status: 404 });
  });
  return posts;
}

function renderDialog() {
  return renderWithOperations(
    <LocaleProvider locale="en">
      <NewAssistantDialog onClose={vi.fn()} onCreated={vi.fn()} />
    </LocaleProvider>,
  );
}

describe('New bot: Agents that can\'t run bots', () => {
  it('knows it of Pi before Pi has ever run, unless the Host says that it can', async () => {
    installPa([
      { id: 'one', name: 'Pi', pluginId: 'works.earendil.pi', canRunBots: 'unknown' },
      { id: 'two', name: 'Pi with tools', pluginId: 'works.earendil.pi', canRunBots: 'yes' },
    ]);
    renderDialog();
    const select = within(await screen.findByTestId('new-assistant-form')).getByRole('combobox', { name: 'Runs on' });
    await waitFor(() => expect(select).toBeEnabled());
    expect(optionsOf(select).map(option => option.disabled)).toEqual([true, false]);
    expect(select).toHaveValue('two');
  });

  it('shows them disabled with the reason and creates the bot on an Agent that can', async () => {
    const posts = installPa([
      { id: 'zcode', name: 'ZCode', canRunBots: 'no' },
      { id: 'codex', name: 'Codex', canRunBots: 'yes' },
      { id: 'kimi', name: 'Kimi Code', canRunBots: 'unknown' },
    ]);
    const user = userEvent.setup();
    renderDialog();
    const form = await screen.findByTestId('new-assistant-form');
    const select = within(form).getByRole('combobox', { name: 'Runs on' });
    await waitFor(() => expect(select).toBeEnabled());
    expect(optionsOf(select)).toEqual([
      { value: 'zcode', label: "ZCode (can't run bots)", disabled: true },
      { value: 'codex', label: 'Codex', disabled: false },
      { value: 'kimi', label: 'Kimi Code', disabled: false },
    ]);
    expect(screen.getByTestId('new-assistant-agent-note'))
      .toHaveTextContent("Some Agents can't run bots: they don't provide Gian tools.");
    // The first Agent that can run bots is chosen, never the disabled one.
    expect(select).toHaveValue('codex');

    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Docs bot');
    await user.click(within(form).getByRole('button', { name: 'Create bot' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ name: 'Docs bot', agentId: 'codex' });
  });

  it('cannot create a bot when no Agent can run bots, and says why', async () => {
    installPa([
      { id: 'zcode', name: 'ZCode', canRunBots: 'no' },
      { id: 'grok', name: 'Grok', canRunBots: 'no' },
    ]);
    renderDialog();
    const note = await screen.findByTestId('new-assistant-agent-note');
    expect(note).toHaveTextContent("None of your Agents can run bots: they don't provide Gian tools.");
    const form = screen.getByTestId('new-assistant-form');
    expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeDisabled();
    expect(within(form).getByRole('button', { name: 'Create bot' })).toBeDisabled();
  });

  it('offers every Agent from a Host that does not say (no note, nothing disabled)', async () => {
    installPa([{ id: 'claude', name: 'Claude Code' }]);
    renderDialog();
    const form = await screen.findByTestId('new-assistant-form');
    await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Runs on' })).toBeEnabled());
    expect(optionsOf(within(form).getByRole('combobox', { name: 'Runs on' }))).toEqual([{ value: 'claude', label: 'Claude Code', disabled: false }]);
    expect(screen.queryByTestId('new-assistant-agent-note')).toBeNull();
  });

  it('never offers Pi, which the Host only finds out once it has run; MiniMax Code and ZCode it offers', async () => {
    installPa([
      { id: 'a-pi', name: 'Pi', pluginId: 'works.earendil.pi', proxy: 'pi' },
      { id: 'a-minimax', name: 'MiniMax Code', pluginId: 'io.minimax.code' },
      { id: 'a-zcode', name: 'ZCode', pluginId: 'com.zhipu.zcode', proxy: 'zcode' },
    ]);
    renderDialog();
    const select = within(await screen.findByTestId('new-assistant-form')).getByRole('combobox', { name: 'Runs on' });
    await waitFor(() => expect(select).toBeEnabled());
    expect(optionsOf(select)).toEqual([
      { value: 'a-pi', label: "Pi (can't run bots)", disabled: true },
      { value: 'a-minimax', label: 'MiniMax Code', disabled: false },
      { value: 'a-zcode', label: 'ZCode', disabled: false },
    ]);
    expect(select).toHaveValue('a-minimax');
  });

  it('Bots & Sessions: New local bot is disabled with the reason when no Agent can run bots (SquarePen and +)', async () => {
    installPa([{ id: 'zcode', name: 'ZCode', canRunBots: 'no' }], [{ ...EXISTING }]);
    const user = userEvent.setup();
    renderWithOperations(
      <LocaleProvider locale="en">
        <MenuProvider>
          <BotsNewButton onNewSession={vi.fn()} />
          <BotsSidebarHost runtime={null} bots={[EXISTING as BotView]} sessions={[] as Session[]} workspaces={[workspace]} activeKey={null}
                           actions={{ openBot: vi.fn(), openWorker: vi.fn(), openSession: vi.fn() }} />
        </MenuProvider>
      </LocaleProvider>,
    );
    // The Agents have been read.
    await waitFor(() => expect(screen.getByTestId('bots8-add')).toBeDisabled());
    expect(screen.getByTestId('bots8-add')).toHaveAttribute('data-tip', "None of your Agents can run bots: they don't provide Gian tools.");
    await user.click(screen.getByTestId('bots8-new'));
    const item = await screen.findByTestId('ctx-new-bot');
    expect(item).toBeDisabled();
    expect(item).toHaveAttribute('data-tip', "None of your Agents can run bots: they don't provide Gian tools.");
    expect(screen.getByTestId('ctx-new-session')).toBeEnabled();
  });
});

describe('An existing bot on an Agent that can\'t run bots', () => {
  const bot = EXISTING;

  it('its Bots row gives the reason instead of the last error', async () => {
    installPa([{ id: 'zcode', name: 'ZCode', canRunBots: 'no' }], [bot]);
    renderWithOperations(
      <LocaleProvider locale="en">
        <MenuProvider>
          <BotsSidebarHost runtime={null} bots={[bot as BotView]} sessions={[] as Session[]} workspaces={[workspace]} activeKey={null}
                           actions={{ openBot: vi.fn(), openWorker: vi.fn(), openSession: vi.fn() }} />
        </MenuProvider>
      </LocaleProvider>,
    );
    const row = await screen.findByTestId('bots8-bot:bot-1:open');
    expect(row).toHaveAttribute('aria-description', CANT);
    expect(row).toHaveAttribute('data-tip', `${bot.name}\n${CANT}`);
  });

  it('its conversation shows a short notice', () => {
    render(
      <LocaleProvider locale="en">
        <BotAgentNotice bot={{ agentCanRunBots: 'no' }} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('bot-agent-no-tools')).toHaveTextContent(CANT);
  });

  it('a bot whose Agent can, or is not known yet, shows no notice', () => {
    render(
      <LocaleProvider locale="en">
        <BotAgentNotice bot={{ agentCanRunBots: 'yes' }} />
        <BotAgentNotice bot={{ agentCanRunBots: 'unknown' }} />
        <BotAgentNotice bot={{}} />
      </LocaleProvider>,
    );
    expect(screen.queryByTestId('bot-agent-no-tools')).toBeNull();
  });
});

// Bot Settings: Model, Thinking and Approval for the bot (its own session),
// listed from the agent's option sources and applied through the registered
// session operations — the bot's conversation composer no longer has them.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ConfigOption, Session } from '@gian/shared';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BotRuntimeSettings } from '../src/botsv8/GearRuntime.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { OperationDispatcherProvider } from '../src/operations/use-operations.js';
import { SessionDirectoryContext } from '../src/presentation/session-directory.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { choose, optionsOf } from './select.js';

const sources = vi.hoisted(() => ({
  models: [] as unknown[],
  modes: [] as unknown[],
  catalog: { configOptions: [] as unknown[], input: [], slashCommands: [] },
}));

vi.mock('../src/components/composer/capabilities.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/components/composer/capabilities.js')>();
  return {
    ...real,
    getModelsCached: () => undefined,
    getModesCached: () => undefined,
    getCatalogCached: () => undefined,
    fetchModelsCached: async () => sources.models,
    fetchModesCached: async () => sources.modes,
    fetchCatalogCached: async () => sources.catalog,
  };
});

const codexModels = [
  { id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', description: '', hidden: false, isDefault: true,
    defaultThinking: 'medium', supportedThinking: ['low', 'medium', 'high'] },
  { id: 'gpt-5.5-mini', model: 'gpt-5.5-mini', displayName: 'GPT-5.5 mini', description: '', hidden: false, isDefault: false,
    defaultThinking: 'low', supportedThinking: ['low'] },
];

beforeEach(() => {
  sources.models = codexModels;
  sources.modes = [];
  sources.catalog = { configOptions: [], input: [], slashCommands: [] };
});

const botSession = (overrides: Partial<Session> = {}) => sessionContractFixture({
  id: 'bot-session', executor: 'codex', agent_id: 'agent-codex', model: 'gpt-5.5', thinking_effort: 'medium', approval_mode: 'ask',
  ...overrides,
});

function open(session: Session | null, sessionId: string | null = session?.id ?? null) {
  const dispatch = vi.fn();
  const dispatcher = { dispatch } as unknown as OperationDispatcher;
  const wrap = (children: ReactNode) => (
    <LocaleProvider>
      <SessionDirectoryContext.Provider value={{ find: id => (session && id === session.id ? session : undefined), open: () => {} }}>
        <OperationDispatcherProvider dispatcher={dispatcher}>{children}</OperationDispatcherProvider>
      </SessionDirectoryContext.Provider>
    </LocaleProvider>
  );
  render(wrap(
    <BotRuntimeSettings sessionId={sessionId} />,
  ));
  return { dispatch, user: userEvent.setup() };
}

const optionLabels = (select: HTMLElement) => ((select as HTMLButtonElement).disabled ? [] : optionsOf(select).map(option => option.label));

describe('Gear › How it runs › Model, Thinking, Approval (moved from Edit instructions, M5.8)', () => {
  it('lists the agent’s models, thinking levels and approval modes with the bot session’s values', async () => {
    open(botSession());
    expect(screen.getByTestId('bot-settings-runtime')).toBeInTheDocument();
    const model = screen.getByTestId('bot-settings-model');
    await waitFor(() => expect(optionLabels(model)).toEqual(['GPT-5.5', 'GPT-5.5 mini']));
    expect(model).toHaveValue('gpt-5.5');
    expect(model).toBeEnabled();
    const thinking = screen.getByTestId('bot-settings-thinking');
    expect(optionLabels(thinking)).toEqual(['Light', 'Medium', 'High']);
    expect(thinking).toHaveValue('medium');
    const approval = screen.getByTestId('bot-settings-approval');
    expect(optionsOf(approval).map(option => option.value)).toEqual(['ask', 'auto', 'full-access', 'custom']);
    expect(approval).toHaveValue('ask');
  });

  it('applies each change at once through the session operation for the bot’s session', async () => {
    const { dispatch, user } = open(botSession());
    await waitFor(() => expect(optionLabels(screen.getByTestId('bot-settings-model'))).toHaveLength(2));
    choose(screen.getByTestId('bot-settings-model'), 'gpt-5.5-mini');
    choose(screen.getByTestId('bot-settings-thinking'), 'high');
    choose(screen.getByTestId('bot-settings-approval'), 'full-access');
    expect(dispatch.mock.calls).toEqual([
      ['session.setModel', { sessionId: 'bot-session', model: 'gpt-5.5-mini' }],
      ['session.setEffort', { sessionId: 'bot-session', effort: 'high' }],
      ['session.setMode', { sessionId: 'bot-session', approvalMode: 'full-access' }],
    ]);
    expect(screen.getByTestId('bot-settings-model')).toHaveValue('gpt-5.5-mini');
    expect(screen.getByTestId('bot-settings-approval')).toHaveValue('full-access');
  });

  it('a catalog approval option that is not a Gian mode goes through the session’s turn config', async () => {
    sources.models = [];
    const sandbox: ConfigOption = {
      id: 'sandbox', displayName: 'Sandbox', binding: 'turn', role: 'approval_mode', control: 'select', required: false,
      defaultValue: 'read-only', choices: [{ value: 'read-only', displayName: 'Read only' }, { value: 'workspace-write', displayName: 'Workspace write' }],
    };
    const model: ConfigOption = {
      id: 'model', displayName: 'Model', binding: 'turn', role: 'model', control: 'select', required: false,
      defaultValue: 'kimi-k3', choices: [{ value: 'kimi-k3', displayName: 'Kimi K3' }],
    };
    sources.catalog = { configOptions: [model, sandbox], input: [], slashCommands: [] };
    const { dispatch, user } = open(botSession({ executor: 'kimi' as Session['executor'], model: null, thinking_effort: null, turn_config: { other: 1, sandbox: 'read-only' } }));
    const approval = screen.getByTestId('bot-settings-approval');
    await waitFor(() => expect(optionLabels(approval)).toEqual(['Read only', 'Workspace write']));
    expect(approval).toHaveValue('read-only');
    expect(optionLabels(screen.getByTestId('bot-settings-model'))).toEqual(['Kimi K3']);
    choose(approval, 'workspace-write');
    expect(dispatch).toHaveBeenCalledWith('session.setTurnConfig', {
      sessionId: 'bot-session', optionId: 'sandbox', value: 'workspace-write', turnConfig: { other: 1, sandbox: 'workspace-write' },
    });
  });

  it('is disabled, with a note, until the bot has a session', async () => {
    const { dispatch } = open(null, null);
    for (const id of ['bot-settings-model', 'bot-settings-thinking', 'bot-settings-approval']) expect(screen.getByTestId(id)).toBeDisabled();
    expect(screen.getByTestId('bot-settings-note')).toHaveTextContent('Available once the bot has started its conversation.');
    expect(dispatch).not.toHaveBeenCalled();
    // None is empty: what runs then is the agent's own.
    for (const id of ['bot-settings-model', 'bot-settings-thinking', 'bot-settings-approval']) expect(screen.getByTestId(id)).toHaveTextContent('The agent’s default');
  });

  it('says that the agent’s default runs where the agent names nothing to pick', async () => {
    sources.models = [];
    const sandbox: ConfigOption = { id: 'sandbox', displayName: 'Sandbox', binding: 'turn', role: 'approval_mode', control: 'select', required: false, defaultValue: null as never, choices: [] };
    sources.catalog = { configOptions: [sandbox], input: [], slashCommands: [] };
    open(botSession({ executor: 'kimi' as Session['executor'], model: null, thinking_effort: null, approval_mode: null as never }));
    await waitFor(() => expect(screen.getByTestId('bot-settings-approval')).toHaveTextContent('The agent’s default'));
    expect(screen.getByTestId('bot-settings-model')).toHaveTextContent('The agent’s default');
    expect(screen.getByTestId('bot-settings-thinking')).toHaveTextContent('The agent’s default');
  });

  it('before the first turn it says what the bot was made with', () => {
    render(<LocaleProvider locale="en"><BotRuntimeSettings sessionId={null} first={{ model: 'gpt-5.5', thinking: null }} /></LocaleProvider>);
    expect(screen.getByTestId('bot-settings-model')).toHaveTextContent('gpt-5.5');
    expect(screen.getByTestId('bot-settings-model')).toBeDisabled();
    expect(screen.getByTestId('bot-settings-thinking')).toHaveTextContent('The agent’s default');
  });
});

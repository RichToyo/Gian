import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { BotDetail, BotView } from '../src/bots/bots-client.js';

const updateBotMock = vi.fn();
const pauseBotMock = vi.fn();
const putBotMock = vi.fn();
const invalidateBotMock = vi.fn();
const toastMock = vi.fn();

vi.mock('../src/bots/bots-client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/bots/bots-client.js')>()),
  updateBot: (...args: unknown[]) => updateBotMock(...args),
  pauseBot: (...args: unknown[]) => pauseBotMock(...args),
}));

vi.mock('../src/bots/bots-store.js', () => ({
  useBotActivity: () => null,
  useBotDetail: () => null,
  useBotAgentName: () => 'Claude Code',
  useBotAgents: () => [],
  useBotHistory: () => [],
  putBot: (...args: unknown[]) => putBotMock(...args),
  invalidateBot: (...args: unknown[]) => invalidateBotMock(...args),
  refreshBot: vi.fn(async () => {}),
  refreshBots: vi.fn(async () => {}),
  refreshBotActivity: vi.fn(async () => {}),
}));

vi.mock('../src/feedback.js', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}));

vi.mock('../src/operations/use-operations.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/operations/use-operations.js')>()),
  useOperationDispatch: () => vi.fn(),
}));

const { ContextMenuProvider } = await import('../src/components/ContextMenu.js');
const { LocaleProvider } = await import('../src/i18n/index.js');
const { GearSheet } = await import('../src/botsv8/GearSheet.js');
const { BotPage } = await import('../src/botsv8/BotPage.js');
const { BotsSidebar } = await import('../src/botsv8/BotsSidebar.js');
const { buildSidebar } = await import('../src/conversations/sidebar-model.js');
const { RenameBotDialog } = await import('../src/assistants/AssistantDialogs.js');

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

const baseBot = {
  id: 'bot-1',
  name: 'Alpha Bot',
  instructions: 'Help with releases.',
  agentId: 'cc',
  modelId: null,
  effort: null,
  createdAt: 1,
  sessionId: 'sess-1',
  workspaceId: null,
  taskId: null,
  conversationError: null,
  homeWorkspaceId: null,
  pausedAt: null,
  deletedAt: null,
  activity: 'idle',
  unseenMessages: 0,
  activeWorkers: 0,
  openAsks: 0,
  openWorkItems: 0,
  allowExternalChannels: false,
} as unknown as BotView;

const baseDetail = {
  bot: baseBot,
  workItems: [],
  workers: [],
  followups: [],
  asks: [],
  interactions: [],
  events: [],
  automations: [],
  history: [],
} as unknown as BotDetail;

beforeEach(() => {
  updateBotMock.mockReset();
  pauseBotMock.mockReset();
  putBotMock.mockReset();
  invalidateBotMock.mockReset();
  toastMock.mockReset();
});

describe('Bot rename UI', () => {
  it('saves trimmed name inline in GearSheet on Enter, updates store, and invalidates bot', async () => {
    const user = userEvent.setup();
    const renamed = { ...baseBot, name: 'Release Pilot' };
    updateBotMock.mockResolvedValue(renamed);

    render(inApp(
      <GearSheet
        bot={baseBot}
        workspaceName={null}
        onEditInstructions={vi.fn()}
        onOpenConnectors={vi.fn()}
        onDelete={vi.fn()}
      />,
    ));

    const input = screen.getByTestId('gear-name-input') as HTMLInputElement;
    expect(input.value).toBe('Alpha Bot');

    await user.clear(input);
    await user.type(input, '  Release Pilot  {Enter}');

    await waitFor(() => expect(updateBotMock).toHaveBeenCalledTimes(1));
    expect(updateBotMock).toHaveBeenCalledWith('bot-1', { name: 'Release Pilot' });
    expect(putBotMock).toHaveBeenCalledWith(renamed);
    expect(invalidateBotMock).toHaveBeenCalledWith('bot-1');
    expect(input.value).toBe('Release Pilot');
  });

  it('reverts empty name on blur and cancels on Escape in GearSheet without calling updateBot', async () => {
    const user = userEvent.setup();
    render(inApp(
      <GearSheet
        bot={baseBot}
        workspaceName={null}
        onEditInstructions={vi.fn()}
        onOpenConnectors={vi.fn()}
        onDelete={vi.fn()}
      />,
    ));

    const input = screen.getByTestId('gear-name-input') as HTMLInputElement;
    await user.clear(input);
    await user.type(input, '   ');
    fireEvent.blur(input);
    expect(updateBotMock).not.toHaveBeenCalled();
    expect(input.value).toBe('Alpha Bot');

    await user.clear(input);
    await user.type(input, 'Temporary Name{Escape}');
    expect(updateBotMock).not.toHaveBeenCalled();
    expect(input.value).toBe('Alpha Bot');
  });

  it('restores name and shows error toast when GearSheet rename fails', async () => {
    const user = userEvent.setup();
    updateBotMock.mockRejectedValue(new Error('Name conflict'));

    render(inApp(
      <GearSheet
        bot={baseBot}
        workspaceName={null}
        onEditInstructions={vi.fn()}
        onOpenConnectors={vi.fn()}
        onDelete={vi.fn()}
      />,
    ));

    const input = screen.getByTestId('gear-name-input') as HTMLInputElement;
    await user.clear(input);
    await user.type(input, 'Broken Bot');
    fireEvent.blur(input);

    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ kind: 'error', message: 'Name conflict' }));
    expect(putBotMock).not.toHaveBeenCalled();
    expect(input.value).toBe('Alpha Bot');
  });

  it('wires Rename menu item in BotPage and context menu in BotsSidebar, and submits RenameBotDialog', async () => {
    const user = userEvent.setup();
    const onRenamePage = vi.fn();
    const onRenameSidebar = vi.fn();

    render(inApp(
      <>
        <BotPage
          bot={baseBot}
          detail={baseDetail}
          workspaceName={null}
          activity={<div />}
          renderSession={() => <div />}
          actions={{
            openDm: vi.fn(),
            openMemory: vi.fn(),
            openSession: vi.fn(),
            editInstructions: vi.fn(),
            rename: onRenamePage,
            pause: vi.fn(),
            delete: vi.fn(),
          }}
        />
        <BotsSidebar
          model={buildSidebar({ bots: [baseBot], sessions: [] })}
          filter="all"
          onFilter={vi.fn()}
          activeKey={null}
          history={[]}
          actions={{
            openBot: vi.fn(),
            openWorker: vi.fn(),
            openSession: vi.fn(),
            renameBot: onRenameSidebar,
          }}
        />
      </>,
    ));

    await user.click(screen.getByTestId('bot-title-menu'));
    await user.click(within(screen.getByTestId('context-menu')).getByText('Rename'));
    expect(onRenamePage).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(screen.getByTestId('bots8-bot:bot-1:open'));
    await user.click(within(screen.getByTestId('context-menu')).getByText('Rename'));
    expect(onRenameSidebar).toHaveBeenCalledWith(baseBot);

    const renamed = { ...baseBot, name: 'Ops Coordinator' };
    updateBotMock.mockResolvedValue(renamed);
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(inApp(<RenameBotDialog bot={baseBot} onClose={onClose} onSaved={onSaved} />));
    const dialogInput = screen.getByTestId('bot-rename-input') as HTMLInputElement;
    const saveButton = screen.getByTestId('bot-rename-save') as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);

    await user.clear(dialogInput);
    await user.type(dialogInput, '   ');
    expect(saveButton.disabled).toBe(true);

    await user.clear(dialogInput);
    await user.type(dialogInput, ' Ops Coordinator ');
    expect(saveButton.disabled).toBe(false);
    await user.click(saveButton);

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(renamed));
    expect(updateBotMock).toHaveBeenCalledWith('bot-1', { name: 'Ops Coordinator' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

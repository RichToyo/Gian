import type { Session } from '@gian/shared';
import type { BotDetail, BotView } from '../bots/bots-client.js';
import type { BotPageActions } from './BotPage.js';
import { BotPane } from './BotPane.js';
import type { BotSideTab } from './bot-side.js';
import { GearSheet } from './GearSheet.js';
import '../styles/bots-v08.css';

/** What a tab of a bot's page shows: Tasks, Sessions, Plugins, Memory, Settings. */
export function BotSideContent({ bot, detail, tab, workspaceName, workspaces, sessions, onOpenMessages, openWorkerId, onOpenWorker, onOpenConnectors, actions }: {
  bot: BotView;
  detail: BotDetail | null;
  tab: BotSideTab;
  workspaceName: string | null;
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
  sessions: readonly Session[];
  onOpenMessages: () => void;
  openWorkerId: string | null;
  onOpenWorker: (sessionId: string, title?: string) => void;
  onOpenConnectors: () => void;
  actions: BotPageActions;
}) {
  return tab === 'settings' ? (
    <GearSheet bot={bot} workspaceName={workspaceName} workspaces={workspaces} onEditInstructions={actions.editInstructions}
               onOpenConnectors={onOpenConnectors} onDelete={actions.delete} />
  ) : (
    <BotPane bot={bot} detail={detail} tab={tab} sessions={sessions} onOpenMessages={onOpenMessages} openWorkerId={openWorkerId} onOpenWorker={onOpenWorker}
             onOpenSession={actions.openSession} onOpenMemory={actions.openMemory} onOpenMessage={actions.openMessage}
             onOpenAutomationsSettings={actions.openAutomationsSettings} onOpenConnectorsSettings={actions.openConnectorsSettings} />
  );
}

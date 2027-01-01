import { useMemo, type MouseEvent, type ReactNode } from 'react';
import type { Session } from '@gian/shared';
import type { BotDetail, BotView } from '../bots/bots-client.js';
import { useActivityFocus } from '../bots/TaskCard.js';
import { useBotActivity, useBotDetail } from '../bots/bots-store.js';
import { useBotAgentNowName } from './agent-now.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { ConversationPage, type PagePane } from '../components/ConversationPage.js';
import { WorkerPaneActions } from '../components/SessionHead.js';
import { useT } from '../i18n/index.js';
import { workStatus } from '../presentation/work-status.js';
import { Chip, ContentHead, ContentTabs, Status, useMenuButton, type MenuEntry } from '../ui/index.js';
import { TurnOriginContext, turnOriginResolver } from './turn-origins.js';
import { BotSideContent } from './BotSideContent.js';
import { botReason } from './BotsSidebar.js';
import { BotActivitySkeleton } from './BotSkeleton.js';
import { sessionsWaiting, sessionWord, waitingWith } from './bot-sessions.js';
import { botTabs, messagesTab } from './bot-tabs.js';
import { botWorkerTitle, setBotWorker, useBotWorker } from './bot-worker.js';
import { botCardTaken, lastBotView, setBotSide, useBotCardAsked, useBotSide, type BotSideTab } from './bot-side.js';
import '../styles/bots-v08.css';

const NO_SESSIONS: readonly Session[] = [];

export interface BotPageActions {
  openDm(): void;
  openMemory(path: string, mode?: 'preview' | 'source'): void;
  openSession(sessionId: string): void;
  /** A message with this bot, wherever it is (a fact's source). */
  openMessage?(entryId: string): void;
  editInstructions(): void;
  rename?(): void;
  copyLink?(): void;
  forceRecover?(): void;
  pause(): void;
  delete(): void;
  /** Settings › Automations (from the Bot sidebar's compact Automations section). */
  openAutomationsSettings?(): void;
  /** Settings › Connectors & MCP (from the Bot sidebar's compact Connectors section or Gear sheet). */
  openConnectorsSettings?(): void;
}

/**
 * A local bot's page in Bots & Sessions (0.8), in the form of an IM
 * conversation (v0.8.5): its header with its menu, the tabs "Messages, Tasks,
 * Sessions, Plugins, Memory, Settings", its conversation, and beside it the open tab or
 * a Worker (question 73: with "Open in a tab" for the full width).
 */
export function BotPage({ bot, detail, workspaceName, workspaces, sessions = NO_SESSIONS, waiting, back, activity, renderWorker, actions }: {
  bot: BotView;
  detail: BotDetail | null;
  workspaceName: string | null;
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
  /** The app's sessions, for its Workers. */
  sessions?: readonly Session[];
  /** What waits for the owner with it (waiting.ts); without it, what its Activity says. */
  waiting?: number;
  /** To the conversation "Open in Bot" was in, when that led here. */
  back?: { label: string; onBack: (event: MouseEvent) => void } | null;
  /** The bot's conversation (the mixed stream). */
  activity: ReactNode;
  /** A Worker's conversation, for the right pane. */
  renderWorker: (sessionId: string) => ReactNode;
  actions: BotPageActions;
}) {
  const t = useT();
  const view = useBotActivity(bot.id);
  const agent = useBotAgentNowName(bot);
  const reason = botReason(bot, t);
  const side = useBotSide(bot.id);
  const setSide = (next: BotSideTab | null) => setBotSide(bot.id, next);
  // From the pane or a Worker row in the sidebar (M5.10).
  const worker = useBotWorker(bot.id);
  const setWorker = (sessionId: string | null, title?: string) => setBotWorker(bot.id, sessionId, title);
  const openWorker = detail?.workers.find(item => item.sessionId === worker) ?? null;
  const openSession = sessions.find(session => session.id === worker) ?? null;
  const needs = waiting ?? view?.needsYou.length ?? 0;
  const status = bot.pausedAt ? 'paused' : needs ? 'needs' : (!bot.activity || bot.activity === 'idle') && !(bot.activeWorkers ?? 0) ? null : 'running';
  const paneOpen = worker !== null || side !== null;
  const closePane = () => { setWorker(null); setSide(null); };
  const showTab = (tab: BotSideTab) => { setWorker(null); setSide(tab); };
  // "Timeline" on the card of a task that began: its tasks, beside it.
  useActivityFocus(bot.id, () => showTab('task'));

  const menu = useMenuButton((): MenuEntry[] => [
    ...(actions.rename ? [{ id: 'rename', label: t('bots8.menu.rename'), shortcut: 'session.rename' as const, onSelect: actions.rename }] : []),
    { id: 'settings', label: t('bots8.menu.settings'), onSelect: () => showTab('settings') },
    { id: 'memory', label: t('bots8.menu.memory'), onSelect: () => actions.openMemory('MEMORY.md') },
    { id: 'dm', label: t('bots8.menu.openDm'), onSelect: actions.openDm },
    { id: 'pane', label: t(paneOpen ? 'bots8.menu.hidePane' : 'bots8.menu.showPane'), onSelect: () => (paneOpen ? closePane() : setSide(lastBotView(bot.id))) },
    { kind: 'separator', id: 'sep1' },
    { id: 'copy-name', label: t('bots8.menu.copyName'), onSelect: () => { void navigator.clipboard?.writeText(bot.name); } },
    ...(actions.copyLink ? [{ id: 'copy-link', label: t('bots8.menu.copyLink'), onSelect: actions.copyLink }] : []),
    ...(actions.forceRecover ? [{ id: 'recover', label: t('bots8.menu.recover'), onSelect: actions.forceRecover }] : []),
    { id: 'pause', label: t(bot.pausedAt ? 'bots8.menu.resume' : 'bots8.menu.pause'), onSelect: actions.pause },
    { id: 'delete', label: t('bots8.menu.delete'), danger: true, onSelect: actions.delete },
  ], { label: t('im.head.menu').replace('{title}', bot.name) });

  const tabs = [messagesTab(t, 'bot-side-tab-messages'), ...botTabs(t, 'bot-side-tab-', needs)];
  const tabName = (tab: BotSideTab) => tabs.find(item => item.key === tab)!.label;
  const pane: PagePane | null = worker ? {
    widthId: 'panel-side-bot',
    title: openWorker?.title ?? botWorkerTitle(worker) ?? (openSession?.name || t('bots8.worker')),
    testId: 'bot-worker',
    sub: openWorker && (
      <Status state={workStatus(sessionWord(openWorker, openSession, sessionsWaiting(waitingWith(view, detail)).has(worker)))} className="bot8-state" data-testid="bot-worker-status" />
    ),
    actions: <WorkerPaneActions sessionId={worker} onOpenTab={() => actions.openSession(worker)} />,
    back: side && { label: t('rightPane.backTo').replace('{name}', tabName(side)), onBack: () => setWorker(null) },
    closeCommand: 'layer.close',
    onClose: closePane,
    children: renderWorker(worker),
  } : side ? {
    widthId: 'panel-side-bot',
    title: tabName(side),
    label: (side === 'settings' ? t('bots8.gear.title') : t('bots8.pane.label')).replace('{bot}', bot.name),
    testId: 'bot-side',
    closeCommand: 'layer.close',
    onClose: closePane,
    children: <BotSideContent bot={bot} detail={detail} tab={side} workspaceName={workspaceName} workspaces={workspaces} sessions={sessions}
                              onOpenMessages={closePane} openWorkerId={worker}
                              onOpenWorker={setWorker} onOpenConnectors={() => { setSide(lastBotView(bot.id)); actions.openConnectorsSettings?.(); }} actions={actions} />,
  } : null;

  const events = detail?.events;
  const originOf = useMemo(() => turnOriginResolver(events ?? []), [events]);
  return (
    <ConversationPage
      testId="bot-page"
      botId={bot.id}
      waiting={needs}
      onElsewhere={() => showTab('task')}
      cardAsked={useBotCardAsked(bot.id)}
      onCardAsked={() => botCardTaken(bot.id)}
      pane={pane && { ...pane, coverLabel: t('rightPane.backTo').replace('{name}', bot.name) }}
      head={inert => (
        <ContentHead back={back ? { ...back, words: true, testId: 'bot-back' } : undefined} title={bot.name} mark={<BotAvatar bot={bot} size={20} />} menu={menu} titleTestId="bot-title-menu" inert={inert} testId="bot-head">
          {status && <Status state={status} className="bot8-state" data-testid="bot-head-status" />}
          <Chip tone="neutral" className="bot8-kind" data-testid="bot-kind">{[t('bots8.localBot'), agent].filter(Boolean).join(' · ')}</Chip>
        </ContentHead>
      )}
      tabs={inert => (
        <ContentTabs<'messages' | BotSideTab> label={t('bots8.pane.label').replace('{bot}', bot.name)} items={tabs} active={side ?? 'messages'} inert={inert} testId="bot-side-tabs"
          // The open one again closes it; with a Worker over it, back to it.
          onSelect={key => { if (key === 'messages' || (key === side && !worker)) closePane(); else showTab(key); }} />
      )}
    >
      {/* One origin label per turn, in order (M5.5): joined on stable ids only. */}
      <TurnOriginContext.Provider value={originOf}>
        <div className="bot8-activity" data-testid="bot-activity">
          {/* No conversation yet: why, or it is still being set up (B-04:
              skeleton rows, not a bare "Loading…"). */}
          {bot.sessionId ? activity : reason ? (
            <div className="pane-note" data-testid="bot-reason"><p>{t('bots8.noConversation')}</p><p>{reason}</p></div>
          ) : <BotActivitySkeleton />}
        </div>
      </TurnOriginContext.Provider>
    </ConversationPage>
  );
}

/** BotPage with the bot's detail from the bots store (a component, so the
 *  workbench's renderTab stays hook-free). */
export function BotPageTab(props: Omit<Parameters<typeof BotPage>[0], 'detail'>) {
  const detail = useBotDetail(props.bot.id);
  return <BotPage {...props} detail={detail} />;
}

import { createContext, useContext, useMemo, useRef, type ReactNode } from 'react';
import { ArrowLeft, BookText, Blocks, ChevronDown, Settings2, Zap } from 'lucide-react';
import type { BotDetail, BotView } from '../bots/bots-client.js';
import { useBotActivity, useBotDetail } from '../bots/bots-store.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { PanelSideDrawer, PANEL_SIDE_DEFAULT_WIDTH, PANEL_SIDE_MAX_WIDTH, PANEL_SIDE_MIN_WIDTH } from '../components/PanelSideDrawer.js';
import { useT } from '../i18n/index.js';
import { Chip, StatusDot, type Tone } from '../ui/index.js';
import { TurnOriginContext, turnOriginResolver } from './turn-origins.js';
import { BotCompanyChip } from './BotCompanyIm.js';
import { BotHeadTabs, type BotHeadTabItem } from './BotHeadTabs.js';
import { BotPane } from './BotPane.js';
import { BotActivitySkeleton } from './BotSkeleton.js';
import { setBotWorker, useBotWorker } from './bot-worker.js';
import { lastBotView, setBotSide, useBotSide, type BotSideTab } from './bot-side.js';
import { GearSheet } from './GearSheet.js';
import '../styles/bots-v08.css';

/** Bounds for the unified 0.8 Bot right-hand inspector sidebar. */
export const BOT_PANE_MIN_WIDTH = PANEL_SIDE_MIN_WIDTH;
export const BOT_PANE_DEFAULT_WIDTH = PANEL_SIDE_DEFAULT_WIDTH;
export const BOT_PANE_MAX_WIDTH = PANEL_SIDE_MAX_WIDTH;

const HEAD_TONE: Record<'paused' | 'needs' | 'running', Tone> = { paused: 'neutral', needs: 'warning', running: 'success' };

/** True inside BotPage's main conversation slot: suppresses the legacy inner
 *  ChatHead and floating StatusPanel so only the unified 0.8 BotPane renders. */
const BotPageEmbeddedContext = createContext(false);

export function useBotPageEmbedded(): boolean {
  return useContext(BotPageEmbeddedContext);
}

export interface BotPageActions {
  openDm(): void;
  openMemory(path: string, mode?: 'preview' | 'source'): void;
  openSession(sessionId: string): void;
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
  /** Settings › Company IM (from the Gear sheet's Company IM section). */
  openCompanyIm?(): void;
}

/**
 * A local bot's page in Bots & Sessions (0.8): the header (**Name ▾** menu,
 * status, Local bot, and at its top right the unified sidebar tabs `Task |
 * Plugin | Memory | Settings`), the bot's conversation
 * directly in the main pane (or a Worker under a "← Bot / Worker" breadcrumb),
 * and ONE drag-resizable `PanelSideDrawer` showing the chosen tab: a bot view
 * (`.botpane`) or the bot's settings, in the same card.
 */
export function BotPage({ bot, detail, workspaceName, workspaces, activity, renderSession, actions }: {
  bot: BotView;
  detail: BotDetail | null;
  workspaceName: string | null;
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
  /** The bot's conversation (the mixed stream). */
  activity: ReactNode;
  /** A Worker's conversation, opened in the main pane. */
  renderSession: (sessionId: string) => ReactNode;
  actions: BotPageActions;
}) {
  const t = useT();
  const openMenu = useContextMenu();
  const view = useBotActivity(bot.id);
  // The unified sidebar's panel (a bot view or settings), null when closed.
  const side = useBotSide(bot.id);
  const setSide = (next: BotSideTab | null) => setBotSide(bot.id, next);
  const paneOpen = side !== null;
  const innerRef = useRef<HTMLDivElement>(null);
  // The Worker in the main pane: from the pane or a Worker row in the sidebar (M5.10).
  const worker = useBotWorker(bot.id);
  const setWorker = (sessionId: string | null) => setBotWorker(bot.id, sessionId);
  const openWorker = detail?.workers.find(item => item.sessionId === worker) ?? null;
  const needs = view?.needsYou.length ?? 0;
  const status = bot.pausedAt ? 'paused' : needs ? 'needs' : (!bot.activity || bot.activity === 'idle') && !(bot.activeWorkers ?? 0) ? null : 'running';

  const menu = (): ContextMenuEntry[] => [
    ...(actions.rename ? [{ id: 'rename', label: t('bots8.menu.rename'), shortcut: 'F2', onSelect: actions.rename }] : []),
    { id: 'settings', label: t('bots8.menu.settings'), onSelect: () => setSide('settings') },
    { id: 'memory', label: t('bots8.menu.memory'), onSelect: () => actions.openMemory('MEMORY.md') },
    { id: 'dm', label: t('bots8.menu.openDm'), onSelect: actions.openDm },
    { id: 'pane', label: t(paneOpen ? 'bots8.menu.hidePane' : 'bots8.menu.showPane'), onSelect: () => setSide(paneOpen ? null : lastBotView(bot.id)) },
    { kind: 'separator', id: 'sep1' },
    { id: 'copy-name', label: t('bots8.menu.copyName'), onSelect: () => { void navigator.clipboard?.writeText(bot.name); } },
    ...(actions.copyLink ? [{ id: 'copy-link', label: t('bots8.menu.copyLink'), onSelect: actions.copyLink }] : []),
    ...(actions.forceRecover ? [{ id: 'recover', label: t('bots8.menu.recover'), onSelect: actions.forceRecover }] : []),
    { id: 'pause', label: t(bot.pausedAt ? 'bots8.menu.resume' : 'bots8.menu.pause'), onSelect: actions.pause },
    { id: 'delete', label: t('bots8.menu.delete'), danger: true, onSelect: actions.delete },
  ];

  const sideTabs: BotHeadTabItem<BotSideTab>[] = [
    {
      key: 'task', label: t('bots8.pane.task'), icon: Zap, testId: 'bot-side-tab-task',
      ...(needs > 0 ? { badge: <span className="b8-htab-n" data-testid="bot-side-needs">{needs}</span> } : {}),
    },
    { key: 'plugin', label: t('bots8.pane.plugin'), icon: Blocks, testId: 'bot-side-tab-plugin' },
    { key: 'memory', label: t('bots8.pane.memory'), icon: BookText, testId: 'bot-side-tab-memory' },
    { key: 'settings', label: t('bots8.pane.settings'), icon: Settings2, testId: 'bot-side-tab-settings' },
  ];
  const sideTitle = side ? t(`bots8.pane.${side}`) : '';

  const events = detail?.events;
  const originOf = useMemo(() => turnOriginResolver(events ?? []), [events]);
  const body: ReactNode = worker ? (
    <div className="bot8-worker" data-testid="bot-worker">
      <div className="bot8-crumb">
        <button type="button" className="link8" data-testid="bot-worker-back" onClick={() => setWorker(null)}>
          <ArrowLeft aria-hidden />{bot.name}
        </button>
        <span className="bot8-crumb-sep">/</span>
        <strong>{openWorker?.title ?? t('bots8.worker')}</strong>
        {openWorker && (
          <span className="bot8-status" data-testid="bot-worker-status">
            <StatusDot tone={openWorker.status === 'active' ? 'success' : 'info'} />
            {t(openWorker.status === 'active' ? 'bots8.status.running' : 'bots8.status.done')}
          </span>
        )}
      </div>
      <div className="bot8-embed">{renderSession(worker)}</div>
    </div>
  ) : (
    <div className="bot8-activity" data-testid="bot-activity">
      {/* One origin label per turn, in order (M5.5): joined on stable ids only. */}
      <TurnOriginContext.Provider value={originOf}>
        <BotPageEmbeddedContext.Provider value={true}>
          {/* No conversation yet and no error: it is still being set up
              (B-04: skeleton rows, not a bare "Loading…"). */}
          <div className="bot8-embed">{!bot.sessionId && !bot.conversationError ? <BotActivitySkeleton /> : activity}</div>
        </BotPageEmbeddedContext.Provider>
      </TurnOriginContext.Provider>
    </div>
  );

  return (
    <div className={`bot8${paneOpen ? ' with-pane' : ''}`} data-testid="bot-page" data-bot-id={bot.id}>
      <div className="bot8-inner" ref={innerRef}>
        <div className="bot8-main">
          <header className="bot8-head">
            <BotAvatar bot={bot} size={20} />
            <button type="button" className="bot8-title" aria-haspopup="menu" data-testid="bot-title-menu"
                    onClick={event => openMenu(event, menu, event.currentTarget)}>
              <span>{bot.name}</span><ChevronDown aria-hidden />
            </button>
            {status && <span className="bot8-status" data-testid="bot-head-status"><StatusDot tone={HEAD_TONE[status]} />{t(`bots8.status.${status}`)}</span>}
            <Chip tone="neutral" className="bot8-kind">{t('bots8.localBot')}</Chip>
            <BotCompanyChip bot={bot} />
            <span className="bot8-head-fill" />
            <BotHeadTabs<BotSideTab>
              className="bot8-side-tabs"
              label={t('bots8.pane.label').replace('{bot}', bot.name)}
              testId="bot-side-tabs"
              active={side}
              onSelect={setSide}
              items={sideTabs}
            />
          </header>
          {body}
        </div>
        {side && (
          <PanelSideDrawer
            hostRef={innerRef}
            storageId="panel-side-bot"
            scope="bot-inspector"
            defaultWidth={BOT_PANE_DEFAULT_WIDTH}
            ariaLabel={side === 'settings' ? t('bots8.gear.title').replace('{bot}', bot.name) : t('bots8.pane.label').replace('{bot}', bot.name)}
            testId="bot-side"
            className={`bot8-drawer${side === 'settings' ? ' bot8-settings-drawer' : ''}`}
            title={sideTitle}
            closeLabel={t('bots8.pane.hide')}
            onClose={() => setSide(null)}
          >
            {side === 'settings' ? (
              <GearSheet
                bot={bot}
                workspaceName={workspaceName}
                workspaces={workspaces}
                onEditInstructions={actions.editInstructions}
                onOpenConnectors={() => { setSide(lastBotView(bot.id)); actions.openConnectorsSettings?.(); }}
                onDelete={actions.delete}
                onOpenCompanyIm={actions.openCompanyIm}
              />
            ) : (
              <BotPane
                bot={bot}
                detail={detail}
                tab={side}
                openWorkerId={worker}
                onOpenWorker={sessionId => setWorker(sessionId)}
                onOpenSession={actions.openSession}
                onOpenMemory={actions.openMemory}
                onOpenAutomationsSettings={actions.openAutomationsSettings}
                onOpenConnectorsSettings={actions.openConnectorsSettings}
              />
            )}
          </PanelSideDrawer>
        )}
      </div>
    </div>
  );
}

/** BotPage with the bot's detail from the bots store (a component, so the
 *  workbench's renderTab stays hook-free). */
export function BotPageTab(props: Omit<Parameters<typeof BotPage>[0], 'detail'>) {
  const detail = useBotDetail(props.bot.id);
  return <BotPage {...props} detail={detail} />;
}

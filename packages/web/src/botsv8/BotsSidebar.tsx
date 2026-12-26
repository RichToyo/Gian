import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { Bot as BotIcon, ChevronDown, ChevronRight, ChevronUp, Folder, FolderOpen, MoreHorizontal, Plus, SquarePen, SquareTerminal } from 'lucide-react';
import type { Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';
import { putBot, refreshBots, useBotAgentName, useBotAgents, useBotHistory } from '../bots/bots-store.js';
import { NewAssistantDialog } from '../assistants/AssistantDialogs.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { newTabEntry, useAnchoredMenu, useContextMenu } from '../components/ContextMenu.js';
import { OPENS } from '../workbench/open-gesture.js';
import type { HostConversationsRuntime } from '../conversations/HostConversations.js';
import { useCollapsedSections } from '../conversations/section-collapse.js';
import {
  applySidebarFilter,
  buildSidebar,
  loadSidebarFilter,
  saveSidebarFilter,
  SIDEBAR_FILTERS,
  type BotRow,
  type RepoGroup,
  type SidebarFilter,
  type SidebarModel,
} from '../conversations/sidebar-model.js';
import { useT } from '../i18n/index.js';
import { cx } from '../ui/index.js';
import {
  consumeSessionReveal,
  peekSessionReveal,
  scrollRowIntoContainerView,
  subscribeSessionReveal,
} from '../presentation/session-reveal.js';
import { SessionRow } from './SessionRow.js';
import { StatusPill, WorkerStatus } from './status.js';
import { delegatedCallerIds } from '../session-routing.js';
import '../styles/bots-v08.css';

/** Unfolded bots and repos (`bot:<id>`, `repo:<id>`); everything is folded by default (PRD §5.2). */
const OPEN_KEY = 'gian.v08.botsOpen';
/** A fold shows 5 rows, then Show more adds 10 (PRD §5.2). */
export const FOLD_PREVIEW = 5;
export const FOLD_STEP = 10;
/** The top level (repos, a flat filtered list) shows 50, then 50 more. */
export const TOP_BATCH = 50;
/** Bot row avatars (PRD §5.2: `BotAvatar(20px)`). */
export const BOT_AVATAR = 20;

function loadOpen(): Set<string> {
  try {
    const value = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  } catch { return new Set(); }
}

/** An agent logo for a session: the Proxy plugin, else the executor (the
 *  "?" fix: older sessions have no proxy_plugin_id). */
export function sessionLogo(session: Pick<Session, 'proxy_plugin_id' | 'executor'>): string | null {
  return session.proxy_plugin_id ?? session.executor ?? null;
}

/** "2m", "3h", "1d" since an ISO time. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return '';
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export type BotStatus = 'paused' | 'needs' | 'running' | 'failed' | 'done';

/** The bot's status label (PRD §5.2): Paused, Needs you, Running, Failed,
 *  Done (unread only); never Idle. */
export function botStatus(row: Pick<BotRow, 'paused' | 'needsYou' | 'busy'> & Partial<Pick<BotRow, 'chat' | 'unread'>>): BotStatus | null {
  if (row.paused) return 'paused';
  if (row.needsYou > 0) return 'needs';
  if (row.busy) return 'running';
  if (row.chat?.status === 'error') return 'failed';
  if ((row.unread ?? 0) > 0) return 'done';
  return null;
}

/** The Bots badge in the top bar: what needs you across bots and sessions. */
export function botsNeedsYouCount(bots: readonly BotView[], sessions: readonly Session[]): number {
  return buildSidebar({ bots, sessions }).counts.needs;
}

export interface BotsSidebarActions {
  openBot(botId: string): void;
  /** A Worker opens in its parent bot's page (M5.10). */
  openWorker(sessionId: string, botId: string): void;
  openSession(sessionId: string): void;
  addBot?(): void;
  /** The New Session page: the "+" at Sessions. */
  newSession?(): void;
  renameBot?(bot: BotView): void;
  pinSession?(sessionId: string, pinned: boolean): void;
  archiveSession?(sessionId: string): void;
}

/** Where a row is in All, so a reveal can unfold and page to it. */
type Place =
  | { kind: 'bot'; botId: string }
  | { kind: 'worker'; botId: string; index: number }
  | { kind: 'earlier'; botId: string }
  | { kind: 'session'; repoKey: string; repoIndex: number; index: number };

function locate(model: SidebarModel, key: string, history: ReadonlyArray<{ botId: string; sessionId: string }>): Place | null {
  const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
  if (kind === 'bot') return model.bots.some(row => row.bot.id === id) ? { kind: 'bot', botId: id } : null;
  if (kind === 'worker') {
    for (const row of model.bots) {
      const index = row.workers.findIndex(worker => worker.sessionId === id);
      if (index >= 0) return { kind: 'worker', botId: row.bot.id, index };
    }
    return null;
  }
  if (kind === 'earlier') {
    const entry = history.find(chat => chat.sessionId === id);
    return entry ? { kind: 'earlier', botId: entry.botId } : null;
  }
  if (kind === 'session') {
    for (const [repoIndex, group] of model.sessions.entries()) {
      const index = group.sessions.findIndex(row => row.session.id === id);
      if (index >= 0) return { kind: 'session', repoKey: group.key, repoIndex, index };
    }
  }
  return null;
}

/** A session id from a reveal request, as the key of the row that lists it. */
function keyForSession(model: SidebarModel, sessionId: string, history: ReadonlyArray<{ botId: string; sessionId: string }>): string | null {
  const own = model.bots.find(row => row.bot.sessionId === sessionId);
  if (own) return own.key;
  if (model.bots.some(row => row.workers.some(worker => worker.sessionId === sessionId))) return `worker:${sessionId}`;
  if (history.some(chat => chat.sessionId === sessionId)) return `earlier:${sessionId}`;
  if (model.sessions.some(group => group.sessions.some(row => row.session.id === sessionId))) return `session:${sessionId}`;
  return null;
}

const NO_CALLERS: ReadonlySet<string> = new Set();

function MoreButton({ n, onClick }: { n: number; onClick: () => void }) {
  const t = useT();
  return (
    <li>
      <button type="button" className="b8-row b8-child b8-more" onClick={onClick} data-testid="bots8-more">
        {t('bots8.repo.more').replace('{n}', String(n))}
      </button>
    </li>
  );
}

function BotEntry({ row, open, onFold, activeKey, history, workerCap, onMoreWorkers, earlierOpen, onEarlier, actions }: {
  row: BotRow;
  open: boolean;
  onFold: (open: boolean) => void;
  activeKey: string | null;
  history: Array<{ sessionId: string; title: string }>;
  workerCap: number;
  onMoreWorkers: () => void;
  earlierOpen: boolean;
  onEarlier: (open: boolean) => void;
  actions: BotsSidebarActions;
}) {
  const t = useT();
  const openMenu = useContextMenu();
  const agent = useBotAgentName(row.bot.agentId);
  const status = botStatus(row);
  const foldable = row.workers.length > 0 || history.length > 0;
  // A bot with no conversation yet says why (its Agent can't run bots, or the last error).
  const reason = row.bot.sessionId ? null : row.bot.agentCanRunBots === 'no'
    ? t('bot.agentNoTools') : row.bot.conversationError ?? t('bot.noConversation');
  const foldLabel = reason ? null : row.workers.length > 0
    ? t(row.workers.length === 1 ? 'bots8.workerOne' : 'bots8.workerMany').replace('{n}', String(row.workers.length))
    : history.length > 0 ? t('bots8.earlier') : null;
  const subText = reason ?? agent ?? '';
  const shownWorkers = row.workers.slice(0, workerCap);
  return (
    <div className="b8-bot" data-testid={`bots8-${row.key}`} data-b8-key={row.key} data-open={open ? 'true' : undefined}>
      <div
        role="button"
        tabIndex={0}
        className={`b8-row b8-bot-row${row.unread > 0 ? ' unread' : ''}`}
        aria-current={activeKey === row.key ? 'page' : undefined}
        data-testid={`bots8-${row.key}:open`}
        title={reason ?? undefined}
        onClick={() => actions.openBot(row.bot.id)}
        {...OPENS}
        onContextMenu={event => openMenu(event, [
          newTabEntry(t, () => actions.openBot(row.bot.id)),
          ...(actions.renameBot ? [{ id: 'rename', label: t('bots8.menu.rename'), onSelect: () => actions.renameBot?.(row.bot) }] : []),
        ])}
        onKeyDown={event => {
          if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            actions.openBot(row.bot.id);
          }
          if (event.key === 'ArrowRight' && !open && foldable) { event.preventDefault(); onFold(true); }
          if (event.key === 'ArrowLeft' && open && foldable) { event.preventDefault(); onFold(false); }
        }}
      >
        <span className="b8-av">
          <BotAvatar bot={row.bot} size={BOT_AVATAR} />
          <i className="b8-av-dot" data-tone={status ?? 'idle'} aria-hidden />
        </span>
        <span className="b8-main">
          <span className="b8-l1">
            <span className="b8-title">{row.bot.name}</span>
            {status && <StatusPill status={status} />}
          </span>
          <span className={`b8-sub${reason ? ' b8-reason' : ''}`}>
            {subText && <span className="b8-sub-t">{subText}</span>}
            {subText && foldLabel && <span className="b8-sub-sep" aria-hidden>{' · '}</span>}
            {foldable && (
              <button
                type="button"
                className="b8-fold"
                aria-expanded={open}
                aria-label={t(open ? 'bots8.fold.hide' : 'bots8.fold.show').replace('{bot}', row.bot.name)}
                data-testid={`bots8-${row.key}:fold`}
                onClick={event => { event.stopPropagation(); onFold(!open); }}
              >
                {foldLabel && <span className="b8-fold-label">{foldLabel}</span>}
                {open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
              </button>
            )}
          </span>
        </span>
      </div>
      {open && (
        <ul className="b8-children" aria-label={t('bots8.workersOf').replace('{bot}', row.bot.name)}>
          {shownWorkers.map(worker => (
            <li key={worker.key} data-b8-key={worker.key}>
              <button type="button" className="b8-row b8-child" aria-current={activeKey === worker.key ? 'page' : undefined}
                      {...OPENS} onContextMenu={event => openMenu(event, [newTabEntry(t, () => actions.openWorker(worker.sessionId, row.bot.id))])}
                      data-testid={`bots8-${worker.key}`} onClick={() => actions.openWorker(worker.sessionId, row.bot.id)}>
                <AgentLogo proxy={worker.agent} fallback={worker.title} size={16} />
                <span className="b8-title">{worker.title}</span>
                <WorkerStatus state={worker.state} />
              </button>
            </li>
          ))}
          {row.workers.length > workerCap && <MoreButton n={Math.min(FOLD_STEP, row.workers.length - workerCap)} onClick={onMoreWorkers} />}
          {history.length > 0 && (
            <li>
              <button type="button" className="b8-row b8-child b8-earlier" aria-expanded={earlierOpen} onClick={() => onEarlier(!earlierOpen)}>
                <span className="b8-title">{t('bots8.earlier')}</span>
              </button>
              {earlierOpen && (
                <ul className="b8-children">
                  {history.map(chat => (
                    <li key={chat.sessionId} data-b8-key={`earlier:${chat.sessionId}`}>
                      <button type="button" className="b8-row b8-child" aria-current={activeKey === `session:${chat.sessionId}` ? 'page' : undefined}
                              {...OPENS} onContextMenu={event => openMenu(event, [newTabEntry(t, () => actions.openSession(chat.sessionId))])}
                              data-testid={`bots8-earlier:${chat.sessionId}`} onClick={() => actions.openSession(chat.sessionId)}>
                        <span className="b8-title">{chat.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

function RepoEntry({ group, open, onFold, cap, onMore, activeKey, delegatedCallers, actions }: {
  group: RepoGroup;
  delegatedCallers: ReadonlySet<string>;
  open: boolean;
  onFold: (open: boolean) => void;
  cap: number;
  onMore: () => void;
  activeKey: string | null;
  actions: BotsSidebarActions;
}) {
  const t = useT();
  const latest = group.sessions[0]?.session.updated_at;
  const tone = group.sessions.some(row => row.needsYou) ? 'needs' : group.sessions.some(row => row.busy) ? 'running' : null;
  const unread = group.sessions.some(row => row.unread);
  const shown = group.sessions.slice(0, cap);
  const name = group.repo?.name ?? t('conversations.session.noRepo');
  return (
    <div className="b8-repo" data-testid={`bots8-${group.key}`} data-b8-key={group.key}>
      <button type="button" className="b8-row b8-repo-row" aria-expanded={open} title={name} onClick={() => onFold(!open)}>
        <span className="b8-folder">{open ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}</span>
        <span className="b8-main">
          <span className="b8-l1">
            <span className="b8-title">{name}</span>
            {tone && <StatusPill status={tone} />}
            <span className="b8-age">{ago(latest)}</span>
            {unread && <i className="b8-unread" role="img" aria-label={t('conversations.badge.unread')} />}
          </span>
          <span className="b8-sub">
            {t(group.sessions.length === 1 ? 'bots8.repo.chatOne' : 'bots8.repo.chatMany').replace('{n}', String(group.sessions.length))}
            {open ? <ChevronUp aria-hidden className="b8-chev" /> : <ChevronDown aria-hidden className="b8-chev" />}
          </span>
        </span>
      </button>
      {open && (
        <ul className="b8-children">
          {shown.map(row => (
            <li key={row.key} data-b8-key={row.key} data-testid={`bots8-${row.key}`}>
              <SessionRow
                session={row.session}
                active={activeKey === row.key}
                delegatedCaller={delegatedCallers.has(row.session.id)}
                child
                onSelect={() => actions.openSession(row.session.id)}
                onPin={pinned => actions.pinSession?.(row.session.id, pinned)}
                onArchive={() => actions.archiveSession?.(row.session.id)}
              />
            </li>
          ))}
          {group.sessions.length > cap && <MoreButton n={Math.min(FOLD_STEP, group.sessions.length - cap)} onClick={onMore} />}
        </ul>
      )}
    </div>
  );
}

/** A bot in a flat filtered list. In Running, its running Workers stay nested
 *  and visible beneath it (matching the 0.7.x Active filter). */
function FlatBot({ row, activeKey, showWorkers, open, onFold, actions }: {
  row: BotRow;
  activeKey: string | null;
  showWorkers?: boolean;
  open?: boolean;
  onFold?: (open: boolean) => void;
  actions: BotsSidebarActions;
}) {
  const t = useT();
  const openMenu = useContextMenu();
  const agent = useBotAgentName(row.bot.agentId);
  const status = botStatus(row);
  const hasWorkers = !!showWorkers && row.workers.length > 0;
  const expanded = hasWorkers && open !== false;
  const subText = [t('bots8.localBot'), agent].filter(Boolean).join(' · ');
  const foldLabel = hasWorkers
    ? t(row.workers.length === 1 ? 'bots8.workerOne' : 'bots8.workerMany').replace('{n}', String(row.workers.length))
    : null;
  return (
    <li data-b8-key={row.key} data-open={expanded ? 'true' : undefined}>
      <div
        role="button"
        tabIndex={0}
        className={`b8-row b8-bot-row${row.unread > 0 ? ' unread' : ''}`}
        aria-current={activeKey === row.key ? 'page' : undefined}
        data-testid={`bots8-flat-${row.key}`}
        onClick={() => actions.openBot(row.bot.id)}
        {...OPENS}
        onContextMenu={event => openMenu(event, [
          newTabEntry(t, () => actions.openBot(row.bot.id)),
          ...(actions.renameBot ? [{ id: 'rename', label: t('bots8.menu.rename'), onSelect: () => actions.renameBot?.(row.bot) }] : []),
        ])}
        onKeyDown={event => {
          if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            actions.openBot(row.bot.id);
          }
          if (hasWorkers && onFold && event.key === 'ArrowRight' && !expanded) { event.preventDefault(); onFold(true); }
          if (hasWorkers && onFold && event.key === 'ArrowLeft' && expanded) { event.preventDefault(); onFold(false); }
        }}
      >
        <span className="b8-av">
          <BotAvatar bot={row.bot} size={BOT_AVATAR} />
          <i className="b8-av-dot" data-tone={status ?? 'idle'} aria-hidden />
        </span>
        <span className="b8-main">
          <span className="b8-l1">
            <span className="b8-title">{row.bot.name}</span>
            {status && <StatusPill status={status} />}
          </span>
          <span className="b8-sub">
            {subText && <span className="b8-sub-t">{subText}</span>}
            {subText && hasWorkers && onFold && foldLabel && <span className="b8-sub-sep" aria-hidden>{' · '}</span>}
            {hasWorkers && onFold && (
              <button
                type="button"
                className="b8-fold"
                aria-expanded={expanded}
                aria-label={t(expanded ? 'bots8.fold.hide' : 'bots8.fold.show').replace('{bot}', row.bot.name)}
                data-testid={`bots8-flat-${row.key}:fold`}
                onClick={event => { event.stopPropagation(); onFold(!expanded); }}
              >
                {foldLabel && <span className="b8-fold-label">{foldLabel}</span>}
                {expanded ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
              </button>
            )}
          </span>
        </span>
      </div>
      {expanded && (
        <ul className="b8-children" aria-label={t('bots8.workersOf').replace('{bot}', row.bot.name)}>
          {row.workers.map(worker => (
            <li key={worker.key} data-b8-key={worker.key}>
              <button type="button" className="b8-row b8-child" aria-current={activeKey === worker.key ? 'page' : undefined}
                      {...OPENS} onContextMenu={event => openMenu(event, [newTabEntry(t, () => actions.openWorker(worker.sessionId, row.bot.id))])}
                      data-testid={`bots8-${worker.key}`} onClick={() => actions.openWorker(worker.sessionId, row.bot.id)}>
                <AgentLogo proxy={worker.agent} fallback={worker.title} size={16} />
                <span className="b8-title">{worker.title}</span>
                <WorkerStatus state={worker.state} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** Filters that fold into "More" in the narrowest sidebar: All and Needs you always stay. */
const OVERFLOW_FILTERS: readonly SidebarFilter[] = ['running', 'unread'];

/**
 * The sidebar filters (audit G-06): one segmented control on one row. At
 * the default sidebar width every filter shows with its count; narrower,
 * Running and Unread drop their counts (they stay in each tab's name); at
 * the narrowest, Unread folds into a "More" segment. "Needs you" and its
 * count never wrap or fold. The breakpoints are container queries on the
 * sidebar (bots-v08.css). One tab stop; arrows, Home and End move.
 */
export function BotsFilterBar({ filter, counts, onFilter }: {
  filter: SidebarFilter;
  counts: SidebarModel['counts'];
  onFilter: (filter: SidebarFilter) => void;
}) {
  const t = useT();
  const openMenu = useAnchoredMenu();
  const refs = useRef<Partial<Record<SidebarFilter, HTMLButtonElement | null>>>({});
  const countOf = (key: SidebarFilter) => (key === 'all' ? 0 : counts[key]);
  const name = (key: SidebarFilter) => {
    const count = countOf(key);
    return count > 0 ? `${t(`conversations.filter.${key}`)} (${count})` : t(`conversations.filter.${key}`);
  };
  const move = (event: KeyboardEvent<HTMLButtonElement>, from: SidebarFilter) => {
    // Only the segments on screen take part (a folded one is display: none).
    const shown = (element: HTMLButtonElement | null | undefined) => !!element && getComputedStyle(element).display !== 'none';
    const keys = SIDEBAR_FILTERS.filter(key => key === from || shown(refs.current[key]));
    const at = keys.indexOf(from);
    let next: SidebarFilter | undefined;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = keys[(at + 1) % keys.length];
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = keys[(at - 1 + keys.length) % keys.length];
    else if (event.key === 'Home') next = keys[0];
    else if (event.key === 'End') next = keys[keys.length - 1];
    if (!next) return;
    event.preventDefault();
    refs.current[next]?.focus();
    onFilter(next);
  };
  const folded = OVERFLOW_FILTERS.includes(filter) ? filter : null;
  return (
    <div className="b8-filters">
      <div className="ui-seg ui-seg-sm b8-seg" role="tablist" aria-label={t('bots8.filters')} data-testid="bots8-filters">
        {SIDEBAR_FILTERS.map(key => {
          const count = countOf(key);
          const selected = filter === key;
          return (
            <button
              key={key}
              ref={element => { refs.current[key] = element; }}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-label={name(key)}
              tabIndex={selected ? 0 : -1}
              className={cx('ui-seg-item b8-seg-item', selected && 'is-selected on', OVERFLOW_FILTERS.includes(key) && 'b8-seg-foldable')}
              data-filter={key}
              data-testid={`bots8-filter-${key}`}
              onClick={() => { if (!selected) onFilter(key); }}
              onKeyDown={event => move(event, key)}
            >
              <span className="b8-seg-label" aria-hidden>{t(`conversations.filter.${key}`)}</span>
              {count > 0 && <span className={cx('b8-seg-n', key === 'needs' && 'is-needs')} aria-hidden>{count}</span>}
            </button>
          );
        })}
        <button
          type="button"
          className={cx('ui-seg-item b8-seg-item b8-seg-more', folded && 'is-selected on')}
          aria-haspopup="menu"
          aria-label={folded ? `${t('bots8.filters.more')}: ${name(folded)}` : t('bots8.filters.more')}
          data-testid="bots8-filter-more"
          onClick={event => openMenu(event.currentTarget, OVERFLOW_FILTERS.map(key => ({
            id: key, label: t(`conversations.filter.${key}`), checked: filter === key,
            ...(countOf(key) > 0 ? { hint: String(countOf(key)) } : {}),
            onSelect: () => onFilter(key),
          })))}
        >
          {folded ? <span className="b8-seg-label" aria-hidden>{t(`conversations.filter.${folded}`)}</span> : <MoreHorizontal aria-hidden />}
          {folded && countOf(folded) > 0 && <span className="b8-seg-n" aria-hidden>{countOf(folded)}</span>}
        </button>
      </div>
    </div>
  );
}

/**
 * The Bots & Sessions sidebar (0.8 M5, PRD §5.2, mock 4). **All**: the
 * foldable **Bots** group (local bots only, 20 px avatars, Running, Needs
 * you, Paused, Failed or unread Done; each folded by default, unfolding to
 * its Workers and Earlier chats), then one folder per repo ("Repo · N
 * chats", folded by default, fold state kept on this device), 5 chats then
 * Show more (+10), and 50 top-level rows then 50 more. **Needs you · Unread ·
 * Running**: one flat list with the parent repo in each subtitle and
 * quick actions (Allow / Deny). An explicit navigation
 * or a change of the open row reveals it: its group opens, its fold unfolds,
 * the cap rises and the list scrolls to it. A refresh never does.
 */
export function BotsSidebar({ model, filter, onFilter, activeKey, history, actions, footer, delegatedCallers = NO_CALLERS }: {
  model: SidebarModel;
  filter: SidebarFilter;
  onFilter: (filter: SidebarFilter) => void;
  activeKey: string | null;
  history: ReadonlyArray<{ botId: string; sessionId: string; title: string }>;
  actions: BotsSidebarActions;
  /** Rows after the bots in All. */
  footer?: ReactNode;
  /** Chats that started another chat through Gian MCP (the compass badge). */
  delegatedCallers?: ReadonlySet<string>;
}) {
  const t = useT();
  const agents = useBotAgents();
  const noAgentRunsBots = agents.length > 0 && agents.every(agent => agent.canRunBots === 'no');
  const [collapsed, setCollapsed] = useCollapsedSections();
  const botsOpen = !collapsed.has('bots');
  const sessionsOpen = !collapsed.has('repos');
  const sessionsAttention = model.sessions.some(group => group.sessions.some(row => row.unread || row.needsYou));
  const [openKeys, setOpenKeys] = useState<Set<string>>(loadOpen);
  const [earlier, setEarlier] = useState<Set<string>>(new Set());
  const [runningClosed, setRunningClosed] = useState<Set<string>>(new Set());
  const [caps, setCaps] = useState<Record<string, number>>({});
  const [topCap, setTopCap] = useState(TOP_BATCH);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Unread keeps a row it showed after it was read (opening marks it read) until the filter changes.
  const keptUnread = useRef<Set<string>>(new Set());
  const lastFilter = useRef(filter);
  if (lastFilter.current !== filter) { lastFilter.current = filter; keptUnread.current = new Set(); setTopCap(TOP_BATCH); setRunningClosed(new Set()); }

  const setOpen = (key: string, open: boolean) => setOpenKeys(prev => {
    if (prev.has(key) === open) return prev;
    const next = new Set(prev);
    if (open) next.add(key); else next.delete(key);
    try { localStorage.setItem(OPEN_KEY, JSON.stringify([...next])); } catch { /* not essential */ }
    return next;
  });
  const capOf = (key: string) => caps[key] ?? FOLD_PREVIEW;
  const raiseCap = (key: string, atLeast: number) => setCaps(prev => (prev[key] ?? FOLD_PREVIEW) >= atLeast ? prev : { ...prev, [key]: atLeast });

  const shown = applySidebarFilter(model, filter, keptUnread.current);
  useEffect(() => {
    if (filter !== 'unread') return;
    for (const row of shown.bots) keptUnread.current.add(row.key);
    for (const group of shown.sessions) for (const row of group.sessions) keptUnread.current.add(row.key);
  });
  const flat = useMemo(() => {
    if (filter === 'all') return [];
    const sessions = shown.sessions.flatMap(group => group.sessions.map(row => ({ row, repo: group.repo })));
    sessions.sort((a, b) => b.row.session.updated_at.localeCompare(a.row.session.updated_at));
    return sessions;
  }, [filter, shown]);

  // ── Reveal (PRD §5.2 "Reveal / Locate") ──────────────────────────────
  const [revealTick, setRevealTick] = useState(0);
  useEffect(() => subscribeSessionReveal(() => setRevealTick(tick => tick + 1)), []);
  const reveal = useRef<{ key: string; nonce: number | null; applied: boolean } | null>(null);
  const lastActive = useRef<string | null>(null);
  const [, rerender] = useState(0);
  const flatKeys = useMemo(() => new Set([
    ...shown.bots.map(row => row.key),
    ...(filter === 'running' ? shown.bots.flatMap(row => row.workers.map(worker => worker.key)) : []),
    ...flat.map(item => item.row.key),
  ]), [filter, shown, flat]);

  // A new open row, or a new filter: reveal the open row once.
  useEffect(() => {
    const key = activeKey ? `${filter}|${activeKey}` : null;
    if (key === lastActive.current) return;
    lastActive.current = key;
    if (activeKey) reveal.current = { key: activeKey, nonce: null, applied: false };
  }, [activeKey, filter]);
  // An explicit navigation (search, notification, IM's Open in Bots).
  useEffect(() => {
    const request = peekSessionReveal();
    if (!request) return;
    const key = request.botId ? `bot:${request.botId}` : keyForSession(model, request.sessionId, history);
    if (!key) {
      // Not listed (yet). A list that has loaded and still lacks it drops the intent.
      if (model.bots.length || model.sessions.length) consumeSessionReveal(request.nonce);
      return;
    }
    reveal.current = { key, nonce: request.nonce, applied: false };
    rerender(n => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealTick, model]);
  // Unfold and page to the target; drop it when the list (filter) has no row for it.
  useEffect(() => {
    const target = reveal.current;
    if (!target || target.applied) return;
    if (target.nonce !== null && peekSessionReveal()?.nonce !== target.nonce) { reveal.current = null; return; }
    if (filter !== 'all') {
      const key = target.key.startsWith('earlier:') ? `session:${target.key.slice(8)}` : target.key;
      if (flatKeys.has(key)) { target.key = key; target.applied = true; rerender(n => n + 1); return; }
      if (model.bots.length || model.sessions.length) {
        if (target.nonce !== null) consumeSessionReveal(target.nonce);
        reveal.current = null;
      }
      return;
    }
    const place = locate(model, target.key, history);
    if (!place) {
      if (model.bots.length || model.sessions.length) {
        if (target.nonce !== null) consumeSessionReveal(target.nonce);
        reveal.current = null;
      }
      return;
    }
    if (place.kind !== 'session') setCollapsed('bots', false);
    if (place.kind === 'worker' || place.kind === 'earlier') setOpen(`bot:${place.botId}`, true);
    if (place.kind === 'worker') raiseCap(`bot:${place.botId}`, place.index + 1);
    if (place.kind === 'earlier') setEarlier(prev => new Set(prev).add(place.botId));
    if (place.kind === 'session') {
      setCollapsed('repos', false);
      setOpen(place.repoKey, true);
      raiseCap(place.repoKey, place.index + 1);
      setTopCap(prev => Math.max(prev, place.repoIndex + 1));
    }
    target.applied = true;
    rerender(n => n + 1);
  });
  // Scroll once the row is in the DOM.
  useLayoutEffect(() => {
    const target = reveal.current;
    if (!target?.applied) return;
    const container = scrollRef.current;
    const row = container?.querySelector(`[data-b8-key="${target.key.replace(/["\\]/g, '\\$&')}"]`);
    if (!container || !(row instanceof HTMLElement)) return;
    scrollRowIntoContainerView(container, row);
    if (target.nonce !== null) consumeSessionReveal(target.nonce);
    reveal.current = null;
  });

  const empty = filter !== 'all' && shown.bots.length === 0 && flat.length === 0;
  return (
    <nav className="b8-side" aria-label={t('shell.scope.botsTitle')} data-testid="bots8-sidebar" data-filter={filter}>
      <BotsFilterBar filter={filter} counts={model.counts} onFilter={onFilter} />
      <div className="b8-scroll" ref={scrollRef}>
        {filter === 'all' ? (
          <>
            <section className="b8-sec" aria-labelledby="b8-bots" data-collapsed={botsOpen ? undefined : 'true'}>
              <header className="b8-sec-hd">
                <h3 id="b8-bots">
                  <button type="button" aria-expanded={botsOpen} onClick={() => setCollapsed('bots', botsOpen)} data-testid="bots8-bots-toggle">
                    {botsOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}{t('bots8.bots')}
                  </button>
                </h3>
                {actions.addBot && (
                  <button type="button" className="b8-add" aria-label={t('bots8.addBot')} data-testid="bots8-add"
                          title={noAgentRunsBots ? t('assistants.agent.noneCanRunBots') : t('bots8.addBot')}
                          disabled={noAgentRunsBots} onClick={actions.addBot}><Plus aria-hidden /></button>
                )}
              </header>
              {botsOpen && model.bots.map(row => (
                <BotEntry
                  key={row.key}
                  row={row}
                  open={openKeys.has(row.key)}
                  onFold={open => setOpen(row.key, open)}
                  activeKey={activeKey}
                  history={history.filter(chat => chat.botId === row.bot.id)}
                  workerCap={capOf(row.key)}
                  onMoreWorkers={() => raiseCap(row.key, capOf(row.key) + FOLD_STEP)}
                  earlierOpen={earlier.has(row.bot.id)}
                  onEarlier={open => setEarlier(prev => { const next = new Set(prev); if (open) next.add(row.bot.id); else next.delete(row.bot.id); return next; })}
                  actions={actions}
                />
              ))}
              {botsOpen && footer}
            </section>
            <section className="b8-sec" aria-labelledby="b8-sessions" data-testid="bots8-sessions-section"
                     data-collapsed={sessionsOpen ? undefined : 'true'}>
              <header className="b8-sec-hd">
                <h3 id="b8-sessions">
                  <button type="button" aria-expanded={sessionsOpen} onClick={() => setCollapsed('repos', sessionsOpen)} data-testid="bots8-sessions-toggle">
                    {sessionsOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                    {t('conversations.section.sessions')}
                    {!sessionsOpen && sessionsAttention && <i className="b8-unread" role="img" aria-label={t('conversations.section.hasUnread')} />}
                  </button>
                </h3>
                {actions.newSession && (
                  <button type="button" className="b8-add" aria-label={t('bots8.new.session')} title={t('bots8.new.session')}
                          data-testid="bots8-add-session" onClick={actions.newSession}><Plus aria-hidden /></button>
                )}
              </header>
              {sessionsOpen && model.sessions.slice(0, topCap).map(group => (
                <RepoEntry key={group.key} group={group} open={openKeys.has(group.key)} onFold={open => setOpen(group.key, open)}
                           cap={capOf(group.key)} onMore={() => raiseCap(group.key, capOf(group.key) + FOLD_STEP)}
                           activeKey={activeKey} delegatedCallers={delegatedCallers} actions={actions} />
              ))}
              {sessionsOpen && model.sessions.length > topCap && (
                <ul className="b8-children b8-top-more">
                  <MoreButton n={Math.min(TOP_BATCH, model.sessions.length - topCap)} onClick={() => setTopCap(cap => cap + TOP_BATCH)} />
                </ul>
              )}
            </section>
          </>
        ) : (
          <ul className="b8-flat" data-testid="bots8-flat">
            {shown.bots.map(row => (
              <FlatBot
                key={row.key}
                row={row}
                activeKey={activeKey}
                showWorkers={filter === 'running'}
                open={!runningClosed.has(row.key)}
                onFold={open => setRunningClosed(prev => {
                  const next = new Set(prev);
                  if (open) next.delete(row.key); else next.add(row.key);
                  return next;
                })}
                actions={actions}
              />
            ))}
            {flat.slice(0, topCap).map(({ row, repo }) => (
              <li key={row.key} data-b8-key={row.key} data-testid={`bots8-${row.key}`}>
                <SessionRow
                  session={row.session}
                  active={activeKey === row.key}
                  delegatedCaller={delegatedCallers.has(row.session.id)}
                  place={repo?.name ?? t('conversations.session.noRepo')}
                  needsYou={filter === 'needs'}
                  onSelect={() => actions.openSession(row.session.id)}
                  onPin={pinned => actions.pinSession?.(row.session.id, pinned)}
                  onArchive={() => actions.archiveSession?.(row.session.id)}
                />
              </li>
            ))}
            {flat.length > topCap && <MoreButton n={Math.min(TOP_BATCH, flat.length - topCap)} onClick={() => setTopCap(cap => cap + TOP_BATCH)} />}
          </ul>
        )}
        {empty && <p className="b8-empty" data-testid="bots8-empty">{t(`conversations.filter.empty.${filter}`)}</p>}
      </div>
    </nav>
  );
}

/** The header's SquarePen (PRD §5.2 `SideHead`): New Session or New Local Bot. */
export function BotsNewButton({ onNewSession }: { onNewSession: () => void }) {
  const t = useT();
  const openMenu = useAnchoredMenu();
  const agents = useBotAgents();
  const noAgentRunsBots = agents.length > 0 && agents.every(agent => agent.canRunBots === 'no');
  return (
    <button type="button" className="tb-icon side-new" data-testid="bots8-new" aria-label={t('bots8.new')} title={t('bots8.new')}
            aria-haspopup="menu" onClick={event => openMenu(event.currentTarget, [
              { id: 'new-session', label: t('bots8.new.session'), icon: SquareTerminal, onSelect: onNewSession },
              { id: 'new-bot', label: t('bots8.addBot'), icon: BotIcon, onSelect: openNewBot,
                ...(noAgentRunsBots ? { disabled: true, title: t('assistants.agent.noneCanRunBots') } : {}) },
            ])}>
      <SquarePen aria-hidden />
    </button>
  );
}

// The New local bot dialog is owned by BotsSidebarHost; the header button asks for it.
const newBotListeners = new Set<() => void>();
function openNewBot() { for (const listener of newBotListeners) listener(); }

/** BotsSidebar fed from the Host's conversations (Workers from task
 *  projections) and the bots store. */
export function BotsSidebarHost({ runtime, bots, sessions, workspaces, activeKey, actions }: {
  runtime: HostConversationsRuntime | null;
  bots: readonly BotView[];
  sessions: readonly Session[];
  workspaces: ReadonlyArray<{ id: string; name: string }>;
  activeKey: string | null;
  actions: BotsSidebarActions;
}) {
  const store = runtime?.store ?? null;
  const snapshot = useSyncExternalStore(
    listener => store?.subscribe(listener) ?? (() => {}),
    () => store?.getSnapshot() ?? null,
  );
  const history = useBotHistory();
  const [filter, setFilter] = useState<SidebarFilter>(loadSidebarFilter);
  const [newBot, setNewBot] = useState(false);
  const openBot = actions.openBot;
  useEffect(() => { const open = () => setNewBot(true); newBotListeners.add(open); return () => { newBotListeners.delete(open); }; }, []);
  const workers = useMemo(() => snapshot
    ? [...snapshot.channels.values()].flatMap(state => state.tasks.flatMap(task => task.workers))
      .filter((worker, index, all) => all.findIndex(item => item.sessionId === worker.sessionId) === index)
    : [], [snapshot]);
  const model = useMemo(() => buildSidebar({
    bots,
    sessions,
    workspaces,
    workers,
    botHistory: history.map(chat => ({ botId: chat.botId, sessionId: chat.sessionId })),
    activeKey,
  }), [bots, sessions, workspaces, workers, history, activeKey]);
  const delegatedCallers = useMemo(() => delegatedCallerIds([...sessions]), [sessions]);
  const historyRows = useMemo(() => history.map(chat => ({ botId: chat.botId, sessionId: chat.sessionId, title: chat.title })), [history]);
  return (
    <>
    <BotsSidebar
      model={model}
      filter={filter}
      onFilter={next => { setFilter(next); saveSidebarFilter(next); }}
      activeKey={activeKey}
      history={historyRows}
      delegatedCallers={delegatedCallers}
      actions={{ ...actions, addBot: actions.addBot ?? (() => setNewBot(true)) }}
    />
    {newBot && (
      <NewAssistantDialog
        workspaces={workspaces}
        onClose={() => setNewBot(false)}
        onCreated={bot => { putBot(bot); void refreshBots(); openBot(bot.id); }}
      />
    )}
    </>
  );
}

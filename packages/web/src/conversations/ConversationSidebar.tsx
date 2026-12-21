/**
 * The local IM sidebar (0.8 PRD §4.2; v0.8.2 im.md §4): Threads, Later and
 * Drafts, then the collapsible Channels and Direct messages sections for
 * local and remote bots. No session filters, repositories or Worker trees
 * (those live in Bots & Sessions).
 *
 * v0.8.2 (WS-5a) makes it quiet (im.md changes #6, #9's Unreads view, #10):
 * - one trailing indicator per row, by priority: @mention (accent pill) >
 *   Needs you (warning dot) > unread count (neutral pill) > draft pencil;
 * - unread rows are semibold, read rows regular in `--text-2`;
 * - a collapsed section keeps its unread and open rows, counts its unread
 *   conversations in the header and ends with "N more";
 * - an Unreads view (⌘⇧A, stored, see section-collapse.ts) lists only the
 *   rows that want the owner; there is no toggle row on screen (owner
 *   decision 2026-12-21), and a new DM starts from the Direct messages "+";
 * - a remote bot's host is a muted "@ host" suffix; offline dims the row;
 * - no divider lines anywhere (styles/im-sidebar.css).
 */
import { type MouseEvent, type ReactNode } from 'react';
import { Bookmark, ChevronDown, ChevronRight, FilePenLine, Hash, MessagesSquare, Monitor, MoreHorizontal, Pencil, Plus, Shield, WifiOff } from 'lucide-react';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useAnchoredMenu, useContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { useT } from '../i18n/index.js';
import { StatusDot } from '../ui/index.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { useCollapsedSections, useImSidebarView, type SidebarSectionId } from './section-collapse.js';
import {
  isActiveRow, isUnreadRow, rowIndicator, sectionView,
  type ImChannelRow, type ImDmRow, type ImSidebarModel, type ImSidebarRow,
} from './im-sidebar-model.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);
/** A count string from a `<key>.one` / `<key>.many` pair (the en.ts pattern). */
const count = (t: (key: string) => string, key: string, n: number) => (n === 1 ? t(`${key}.one`) : fill(t(`${key}.many`), { n }));

export interface SidebarActions {
  openChannel(channelId: string): void;
  /** A local bot's DM (made first when it has none). */
  openBot(botId: string): void;
  startDm?(): void;
}

/**
 * The row ⋯ menu (im.md §4 "Hover"). Each item shows only when its action is
 * wired; with none wired the row has no ⋯ button. Mute and Move to section
 * wait for Host support (Mute has no directory field; user sections are
 * deferred, Q13).
 */
export interface SidebarRowActions {
  /** Mark the conversation read (shown on unread rows). */
  markRead?(row: ImSidebarRow): void;
  /** Leave a channel. */
  leave?(row: ImChannelRow): void;
}

/** A utility entry: whether it is open and its count. */
export interface UtilityEntry { count: number; active: boolean; onOpen: () => void }
/** The Threads entry: followed threads with unread replies (0 without a followed-threads source). */
export interface ThreadsEntry { unread: number; active: boolean; onOpen: () => void }

export function ConversationSidebar({ model, activeKey, actions, rowActions, threads, later, drafts }: {
  model: ImSidebarModel;
  activeKey: string | null;
  actions: SidebarActions;
  rowActions?: SidebarRowActions;
  threads?: ThreadsEntry;
  /** Saved messages (M4.2), when the Host serves them. */
  later?: UtilityEntry;
  /** Unsent drafts (M4.3). */
  drafts?: UtilityEntry;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const [collapsed, setCollapsed] = useCollapsedSections();
  // The Unreads view (⌘⇧A, see use-app-shortcuts.ts) has no toggle on screen.
  const [view] = useImSidebarView();
  const channels = sectionView(model.channels, { collapsed: collapsed.has('channels'), view, activeKey });
  const dms = sectionView(model.dms, { collapsed: collapsed.has('dms'), view, activeKey });
  const caughtUp = view === 'unreads' && channels.rows.length + dms.rows.length === 0;

  return (
    <nav className="ims" aria-label={t('conversations.sidebar.label')} data-testid="conversation-sidebar" data-view={view}>
      <div className="ims-utils" data-testid="im-utilities">
        {threads && (
          <button type="button" className="ims-row ims-util" aria-current={threads.active ? 'page' : undefined}
                  data-testid="threads-entry" data-unread={threads.unread > 0 ? 'true' : undefined} onClick={threads.onOpen}>
            <MessagesSquare className="ims-ic" aria-hidden />
            <span className="ims-name"><span className="ims-title">{t('conversations.threads.title')}</span></span>
            {threads.unread > 0 && (
              <span className="ims-count ims-trail" data-testid="threads-entry-count"
                    aria-label={fill(t('conversations.threads.unreadN'), { n: threads.unread })}>{threads.unread}</span>
            )}
          </button>
        )}
        {later && <Utility id="later" icon={<Bookmark className="ims-ic" aria-hidden />} label={t('im.saved.later')} entry={later} />}
        {drafts && <Utility id="drafts" icon={<FilePenLine className="ims-ic" aria-hidden />} label={t('im.drafts.title')} entry={drafts} />}
      </div>

      <Section id="channels" label={t('conversations.section.channels')} collapsed={collapsed.has('channels')}
               onCollapse={setCollapsed} section={channels}
               empty={view === 'all' && model.channels.length === 0 ? t('conversations.channels.none') : null}
               add={<Slot component={slots.channelCreate} />}>
        {channels.rows.map(row => (
          <SidebarItem key={row.key} row={row} active={isActiveRow(row, activeKey)} rowActions={rowActions}
                       onOpen={() => actions.openChannel(row.entry.channelId)} />
        ))}
      </Section>

      <Section id="dms" label={t('im.sidebar.section.dms')} collapsed={collapsed.has('dms')} onCollapse={setCollapsed} section={dms}
               empty={view === 'all' && model.dms.length === 0 ? t('im.dms.none') : null}
               add={actions.startDm && (
                 <button type="button" className="ims-add" aria-label={t('im.startDm.title')} title={t('im.startDm.title')}
                         data-testid="bot-add" onClick={actions.startDm}><Plus aria-hidden /></button>
               )}>
        {dms.rows.map(row => (
          <SidebarItem key={row.key} row={row} active={isActiveRow(row, activeKey)} rowActions={rowActions}
                       onOpen={() => (row.channelId ? actions.openChannel(row.channelId) : row.bot && actions.openBot(row.bot.id))} />
        ))}
      </Section>

      {caughtUp && <p className="ims-empty" data-testid="im-sidebar-caught-up">{t('im.sidebar.caughtUp')}</p>}
    </nav>
  );
}

function Utility({ id, icon, label, entry }: { id: string; icon: ReactNode; label: string; entry: UtilityEntry }) {
  return (
    <button type="button" className="ims-row ims-util" aria-current={entry.active ? 'page' : undefined} data-testid={`im-${id}-entry`} onClick={entry.onOpen}>
      {icon}
      <span className="ims-name"><span className="ims-title">{label}</span></span>
      {entry.count > 0 && <span className="ims-count ims-trail" data-tone="quiet" data-testid={`im-${id}-count`}>{entry.count}</span>}
    </button>
  );
}

/**
 * A section: a divider-free, sentence-case header that folds it (remembered),
 * with its "+" on hover; folded, it counts the conversations that want the
 * owner and ends with "N more" (which unfolds it).
 */
function Section({ id, label, collapsed, onCollapse, section, empty, add, children }: {
  id: SidebarSectionId;
  label: string;
  collapsed: boolean;
  onCollapse: (id: SidebarSectionId, collapsed: boolean) => void;
  section: { hidden: number; attention: number };
  empty: string | null;
  add?: ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <section className="ims-sec" aria-labelledby={`cv-sec-${id}`} data-testid={`section-${id}`} data-collapsed={collapsed ? 'true' : undefined}>
      <header className="ims-sec-hd">
        <h3 id={`cv-sec-${id}`}>
          <button type="button" className="ims-sec-toggle" aria-expanded={!collapsed} data-testid={`section-${id}-toggle`}
                  onClick={() => onCollapse(id, !collapsed)}>
            <span className="ims-sec-label">{label}</span>
            {collapsed ? <ChevronRight className="ims-chev" aria-hidden /> : <ChevronDown className="ims-chev" aria-hidden />}
            {collapsed && section.attention > 0 && (
              <span className="ims-count" data-tone="quiet" role="img" data-testid={`section-${id}-count`}
                    aria-label={count(t, 'im.sidebar.section.unread', section.attention)}>{section.attention}</span>
            )}
          </button>
        </h3>
        {add && <span className="ims-sec-add">{add}</span>}
      </header>
      {children}
      {collapsed && section.hidden > 0 && (
        <button type="button" className="ims-more-line" data-testid={`section-${id}-more`} onClick={() => onCollapse(id, false)}>
          {fill(t('im.sidebar.section.moreN'), { n: section.hidden })}
        </button>
      )}
      {!collapsed && empty && <p className="ims-empty">{empty}</p>}
    </section>
  );
}

/** One conversation row (and its ⋯ menu when row actions are wired). */
function SidebarItem({ row, active, rowActions, onOpen }: {
  row: ImSidebarRow;
  active: boolean;
  rowActions: SidebarRowActions | undefined;
  onOpen: () => void;
}) {
  const t = useT();
  const openAt = useContextMenu();
  const openUnder = useAnchoredMenu();
  const entries: ContextMenuEntry[] = [];
  if (rowActions?.markRead && isUnreadRow(row)) entries.push({ id: 'read', label: t('im.sidebar.row.markRead'), onSelect: () => rowActions.markRead!(row) });
  if (rowActions?.leave && row.kind === 'channel') entries.push({ id: 'leave', label: t('im.sidebar.row.leave'), danger: true, onSelect: () => rowActions.leave!(row) });
  const title = row.kind === 'channel' ? row.entry.title : row.title;
  const offline = row.kind === 'dm' && row.host !== null && !row.host.connected;
  return (
    <div className="ims-item" data-active={active ? 'true' : undefined}
         onContextMenu={entries.length ? (event: MouseEvent) => openAt(event, entries) : undefined}>
      <button type="button" className="ims-row" aria-current={active ? 'page' : undefined} data-testid={row.key}
              data-unread={isUnreadRow(row) ? 'true' : undefined} data-draft={row.draft ? 'true' : undefined}
              data-presence={row.kind === 'dm' ? row.presence : undefined} data-offline={offline ? 'true' : undefined}
              onClick={onOpen}>
        {row.kind === 'channel' ? <Hash className="ims-ic ims-hash" aria-hidden /> : <DmAvatar row={row} />}
        <span className="ims-name">
          <span className="ims-title">{title}</span>
          {row.kind === 'dm' && row.host && <HostSuffix host={row.host} />}
        </span>
        <Indicator row={row} />
      </button>
      {entries.length > 0 && (
        <button type="button" className="ims-more" aria-label={fill(t('im.sidebar.row.more'), { name: title })} aria-haspopup="menu"
                data-testid={`${row.key}:more`} onClick={event => openUnder(event.currentTarget, entries)}>
          <MoreHorizontal aria-hidden />
        </button>
      )}
    </div>
  );
}

/** The row's one trailing indicator (mention > Needs you > unread > draft). */
function Indicator({ row }: { row: ImSidebarRow }) {
  const t = useT();
  const indicator = rowIndicator(row);
  if (!indicator) return null;
  switch (indicator.kind) {
    case 'mention':
      return (
        <span className="ims-count ims-trail" data-tone="mention" role="img" data-testid={`${row.key}:mentions`}
              aria-label={count(t, 'im.sidebar.row.mentions', indicator.n)}>@{indicator.n}</span>
      );
    case 'needs':
      return <StatusDot tone="warning" className="ims-trail" data-testid={`${row.key}:needs`} label={t('conversations.badge.needs')} />;
    case 'unread':
      return (
        <span className="ims-count ims-trail" role="img" data-testid={`${row.key}:count`}
              aria-label={fill(t('conversations.badge.unreadN'), { n: indicator.n })}>{indicator.n}</span>
      );
    case 'draft':
      return <Pencil className="ims-draft ims-trail" role="img" aria-label={t('im.row.draft')} data-testid={`${row.key}:draft`} />;
  }
}

function DmAvatar({ row }: { row: ImDmRow }) {
  const t = useT();
  const look = row.bot ?? { id: row.member?.id ?? row.key, name: row.title };
  return (
    <span className="ims-av">
      {row.security ? <Shield size={16} aria-hidden /> : <BotAvatar bot={look} size={20} />}
      {!row.security && (
        <i className="ims-presence" data-presence={row.presence} role="img" aria-label={t(`im.presence.${row.presence}`)}
           data-testid={`${row.key}:presence`} />
      )}
    </span>
  );
}

/** A remote bot's host as a quiet "@ host" suffix (im.md change #10). */
function HostSuffix({ host }: { host: { name: string; connected: boolean } }) {
  const t = useT();
  const label = host.connected ? `@ ${host.name}` : fill(t('groups.host.offline'), { host: host.name });
  return (
    <span className="ims-host" data-off={host.connected ? undefined : 'true'} title={label} data-testid="host-badge">@ {host.name}</span>
  );
}

/** A remote bot's host badge (`@ Mac mini`; offline: the wifi-off badge,
 *  dimmed). The conversation head and the bot profile use it; the sidebar
 *  draws the quieter suffix above. */
export function HostBadge({ host }: { host: { name: string; connected: boolean } }) {
  const t = useT();
  const label = host.connected ? `@ ${host.name}` : fill(t('groups.host.offline'), { host: host.name });
  return (
    <span className="cv-host" data-off={host.connected ? undefined : 'true'} title={label} data-testid="host-badge">
      {host.connected ? <Monitor aria-hidden /> : <WifiOff aria-hidden />}
      <span>@ {host.name}</span>
    </span>
  );
}

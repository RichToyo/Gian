/**
 * The local IM sidebar (0.8 PRD §4.2; v0.8.2 im.md §4): Threads, Later and
 * Drafts, then the collapsible Channels and Direct messages sections for
 * local and remote bots. No session filters, repositories or Worker trees
 * (those live in Bots & Sessions). Its rows and sections are those of every
 * sidebar (v0.8.5, ui/SideList.tsx).
 *
 * v0.8.2 (WS-5a) makes it quiet (im.md changes #6, #9's Unreads view, #10):
 * - one sign at the end of a row, by priority: how much needs the owner
 *   (first since v0.8.5) > @mention > unread count > draft pencil;
 * - a collapsed section keeps its unread and open rows, counts its unread
 *   conversations in the header and ends with "N more";
 * - an Unreads view (⌘⇧A, stored, see section-collapse.ts) lists only the
 *   rows that want the owner; there is no toggle row on screen (owner
 *   decision 2026-12-21);
 * - a remote bot's host is a muted "@ host" suffix; offline dims the row.
 */
import { memo, useCallback, useRef, type ReactNode } from 'react';
import { ArrowUpRight, BellOff, Bookmark, FilePenLine, Hash, MessageCircle, MessagesSquare, Monitor, Pencil, Plus, Shield, WifiOff } from 'lucide-react';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OPENS } from '../workbench/open-gesture.js';
import { useT } from '../i18n/index.js';
import { Count, Presence, SideAdd, sideList, SideNeeds, SideRow, SideSection, tip, useRowMenu, type MenuEntry, IconButton } from '../ui/index.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { useCollapsedSections, useImSidebarView } from './section-collapse.js';
import {
  isActiveRow, isUnreadRow, rowIndicator, sectionView,
  type ImChannelRow, type ImDmRow, type ImSidebarModel, type ImSidebarRow,
  PRESENCE_STATUS,
} from './im-sidebar-model.js';
import { newTabEntry } from '../workbench/new-tab-entry.js';
import { notificationsItem, type NotificationLevel } from './notification-level.js';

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
 * The row's menu: right-click, or ⇧F10 on the row (v0.8.4: it had a ⋯ button
 * too). Each item shows only when its action is wired. The head of the
 * conversation has the same in its title's menu. Mute and Move to section wait
 * for Host support (Mute has no directory field; user sections are deferred,
 * Q13).
 */
export interface SidebarRowActions {
  /** Mark the conversation read (shown on unread rows). */
  markRead?(row: ImSidebarRow): void;
  /** Leave a channel. */
  leave?(row: ImChannelRow): void;
  /** A local bot's page (on its DM's row). */
  openInBot?(botId: string): void;
  /** Which of the conversation's messages notify (a Host since v0.8.7). */
  setLevel?(channelId: string, level: NotificationLevel | null): void;
}

/** A utility entry: whether it is open and its count. */
export interface UtilityEntry { count: number; active: boolean; onOpen: () => void }
/** The Threads entry: followed threads with unread replies (0 without a followed-threads source). */
export interface ThreadsEntry { unread: number; active: boolean; onOpen: () => void }

export function ConversationSidebar({ model, activeKey, actions, rowActions, needsYou, threads, later, drafts }: {
  model: ImSidebarModel;
  activeKey: string | null;
  actions: SidebarActions;
  rowActions?: SidebarRowActions;
  /** How much waits for the owner, and the way to the next of it. */
  needsYou?: { n: number; onGo: () => void };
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
  const section = (id: 'channels' | 'dms', { hidden, attention }: { hidden: number; attention: number }) => ({
    id: `cv-sec-${id}`, 'data-testid': `section-${id}`, toggleTestId: `section-${id}-toggle`,
    open: !collapsed.has(id), onToggle: (open: boolean) => setCollapsed(id, !open), left: hidden,
    count: collapsed.has(id) && attention > 0 && (
      <Count n={attention} kind="bare" data-testid={`section-${id}-count`} label={count(t, 'im.sidebar.section.unread', attention)} />
    ),
  });
  const latest = useRef(actions);
  latest.current = actions;
  const open = useCallback((row: ImSidebarRow) => {
    if (row.kind === 'channel') latest.current.openChannel(row.entry.channelId);
    else if (row.channelId) latest.current.openChannel(row.channelId);
    else if (row.bot) latest.current.openBot(row.bot.id);
  }, []);
  // All of it is there: the last row adds one more.
  const whole = (id: 'channels' | 'dms') => view === 'all' && !collapsed.has(id);

  return (
    <nav {...sideList('ims')} aria-label={t('conversations.sidebar.label')} data-testid="conversation-sidebar" data-view={view}>
      <div data-testid="im-utilities">
        {needsYou && <SideNeeds {...needsYou} />}
        {threads && (
          <Utility testId="threads-entry" icon={<MessagesSquare aria-hidden />} label={t('conversations.threads.title')} entry={threads} unread={threads.unread > 0}
                   end={threads.unread > 0 && <Count n={threads.unread} kind="plain" data-testid="threads-entry-count" label={fill(t('conversations.threads.unreadN'), { n: threads.unread })} />} />
        )}
        {later && <Utility testId="im-later-entry" icon={<Bookmark aria-hidden />} label={t('im.saved.later')} entry={later}
                           end={later.count > 0 && <Count n={later.count} kind="bare" data-testid="im-later-count" />} />}
        {drafts && <Utility testId="im-drafts-entry" icon={<FilePenLine aria-hidden />} label={t('im.drafts.title')} entry={drafts}
                            end={drafts.count > 0 && <Count n={drafts.count} kind="bare" data-testid="im-drafts-count" />} />}
      </div>

      <SideSection {...section('channels', channels)} label={t('conversations.section.channels')} icon={<Hash aria-hidden />}
                   actions={slots.channelCreate && <Slot component={slots.channelCreate} />}>
        {channels.rows.map(row => (
          <Conversation key={row.key} row={row} active={isActiveRow(row, activeKey)} rowActions={rowActions} onOpen={open} />
        ))}
        {whole('channels') && model.channels.length === 0 && <p className="side-note">{t('conversations.channels.none')}</p>}
        {whole('channels') && <Slot component={slots.channelCreate} asRow />}
      </SideSection>

      <SideSection {...section('dms', dms)} label={t('im.sidebar.section.dms')} icon={<MessageCircle aria-hidden />}
                   actions={actions.startDm && (
                     <IconButton size="row" icon={<Plus />} label={t('im.startDm.title')} data-testid="bot-add" onClick={actions.startDm} />
                   )}>
        {dms.rows.map(row => (
          <Conversation key={row.key} row={row} active={isActiveRow(row, activeKey)} rowActions={rowActions} onOpen={open} />
        ))}
        {whole('dms') && model.dms.length === 0 && <p className="side-note">{t('im.dms.none')}</p>}
        {whole('dms') && actions.startDm && <SideAdd name={t('side.add.dm')} data-testid="bot-add-row" onClick={actions.startDm} />}
      </SideSection>

      {caughtUp && <p className="side-note" data-testid="im-sidebar-caught-up">{t('im.sidebar.caughtUp')}</p>}
    </nav>
  );
}

function Utility({ testId, icon, label, entry, unread, end }: {
  testId: string; icon: ReactNode; label: string; entry: Pick<UtilityEntry, 'active' | 'onOpen'>; unread?: boolean; end: ReactNode;
}) {
  const t = useT();
  const menu = useRowMenu();
  return (
    <SideRow icon={icon} name={label} current={entry.active} unread={unread} end={end} data-testid={testId}
             {...OPENS} {...menu(label, [newTabEntry(t, entry.onOpen)])} onClick={entry.onOpen} />
  );
}

/** Every open conversation makes the model anew; a row that says the same as before is the same row. */
const sameRow = (a: ImSidebarRow, b: ImSidebarRow) => {
  const [was, is] = [a, b] as unknown as [Record<string, unknown>, Record<string, unknown>];
  return a === b || (Object.keys(was).length === Object.keys(is).length && Object.keys(is).every(key => was[key] === is[key]));
};

/** One conversation. When another one opens only the two are drawn again,
 *  however long the list is. */
const Conversation = memo(function Conversation({ row, active, rowActions, onOpen }: {
  row: ImSidebarRow;
  active: boolean;
  rowActions: SidebarRowActions | undefined;
  onOpen: (row: ImSidebarRow) => void;
}) {
  const t = useT();
  const menu = useRowMenu();
  const go = () => onOpen(row);
  const entries = () => {
    const list: MenuEntry[] = [newTabEntry(t, go)];
    if (rowActions?.openInBot && row.kind === 'dm' && row.bot) list.push({ id: 'bot', label: t('im.openInBot'), icon: ArrowUpRight, onSelect: () => rowActions.openInBot!(row.bot!.id) });
    if (rowActions?.setLevel) list.push(...notificationsItem(t, row.entry, rowActions.setLevel));
    if (rowActions?.markRead && isUnreadRow(row)) list.push({ id: 'read', label: t('im.sidebar.row.markRead'), onSelect: () => rowActions.markRead!(row) });
    if (rowActions?.leave && row.kind === 'channel') list.push({ id: 'leave', label: t('im.sidebar.row.leave'), danger: true, onSelect: () => rowActions.leave!(row) });
    return list;
  };
  const title = row.kind === 'channel' ? row.entry.title : row.title;
  const host = row.kind === 'dm' ? row.host : null;
  return (
    <SideRow icon={row.kind === 'channel' ? <Hash aria-hidden /> : <DmAvatar row={row} />} name={title}
             after={host && <HostSuffix host={host} />} full={host ? `${title} @ ${host.name}` : undefined}
             more={row.needsYou > 0 && row.mentions > 0 ? count(t, 'im.sidebar.row.mentions', row.mentions) : null}
             end={rowIndicator(row) ? <Sign row={row} /> : row.muted && <span className="side-mark"><BellOff role="img" aria-label={t('im.sidebar.row.muted')} data-testid={`${row.key}:muted`} /></span>}
             data-muted={row.muted ? 'true' : undefined} current={active} unread={isUnreadRow(row)} data-testid={row.key} data-draft={row.draft ? 'true' : undefined}
             data-presence={row.kind === 'dm' ? row.presence : undefined} data-offline={host && !host.connected ? 'true' : undefined}
             {...OPENS} {...menu(fill(t('im.sidebar.row.more'), { name: title }), entries)} onClick={go} />
  );
}, (a, b) => a.active === b.active && a.rowActions === b.rowActions && a.onOpen === b.onOpen && sameRow(a.row, b.row));

/** The row's one sign (Needs you > mention > unread > draft). */
function Sign({ row }: { row: ImSidebarRow }) {
  const t = useT();
  const sign = rowIndicator(row);
  switch (sign?.kind) {
    case 'mention':
      return <Count n={sign.n} sign="@" data-testid={`${row.key}:mentions`} label={count(t, 'im.sidebar.row.mentions', sign.n)} />;
    case 'badge':
      return <Count n={sign.n} data-testid={`${row.key}:badge`} label={fill(t('conversations.badge.unreadN'), { n: sign.n })} />;
    case 'needs':
      return <Count n={sign.n} kind="needs" data-testid={`${row.key}:needs`} label={fill(t('side.needs.n'), { n: sign.n })} />;
    case 'unread':
      return <Count n={sign.n} kind="plain" data-testid={`${row.key}:count`} label={fill(t('conversations.badge.unreadN'), { n: sign.n })} />;
    case 'draft':
      return <span className="side-mark"><Pencil role="img" aria-label={t('im.row.draft')} data-testid={`${row.key}:draft`} /></span>;
    default:
      return null;
  }
}

function DmAvatar({ row }: { row: ImDmRow }) {
  if (row.security) return <Shield aria-hidden />;
  const look = row.bot ?? { id: row.member?.id ?? row.key, name: row.title };
  // What waits for the owner is said at the end of the row.
  const state = row.presence === 'waiting' && rowIndicator(row)?.kind === 'needs' ? 'idle' : PRESENCE_STATUS[row.presence];
  return <Presence state={state} says data-testid={`${row.key}:presence`}><BotAvatar bot={look} size={16} /></Presence>;
}

/** A remote bot's host as a quiet "@ host" suffix (im.md change #10). */
function HostSuffix({ host }: { host: { name: string; connected: boolean } }) {
  const t = useT();
  const label = host.connected ? `@ ${host.name}` : fill(t('groups.host.offline'), { host: host.name });
  return <span className="side-after" data-off={host.connected ? undefined : 'true'} {...tip(label)} data-testid="host-badge">@ {host.name}</span>;
}

/** A remote bot's host badge (`@ Mac mini`; offline: the wifi-off badge,
 *  dimmed). The conversation head and the bot profile use it; the sidebar
 *  draws the quieter suffix above. */
export function HostBadge({ host }: { host: { name: string; connected: boolean } }) {
  const t = useT();
  const label = host.connected ? `@ ${host.name}` : fill(t('groups.host.offline'), { host: host.name });
  return (
    <span className="cv-host" data-off={host.connected ? undefined : 'true'} {...tip(label)} data-testid="host-badge">
      {host.connected ? <Monitor aria-hidden /> : <WifiOff aria-hidden />}
      <span>@ {host.name}</span>
    </span>
  );
}

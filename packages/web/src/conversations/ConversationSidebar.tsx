/**
 * The 0.8 local IM sidebar (PRD §4.2; im-sidebar-model.ts): Home first, then
 * Threads, then the collapsible Channels and one DMs section for local and
 * remote bots. No session filters, repositories or Worker trees (those live
 * in Bots & Sessions). Rows carry unread counts, a Needs-you dot, owner
 * @mention pills and a pencil for an unsent draft; a DM row has its bot's
 * presence dot, and a remote bot's row its host badge (offline: dimmed with
 * the host's wifi-off badge). Sections fold and stay folded
 * (section-collapse.ts).
 */
import type { ReactNode } from 'react';
import { AtSign, Bookmark, ChevronDown, ChevronRight, FilePenLine, Hash, House, MessagesSquare, Monitor, Pencil, Plus, WifiOff } from 'lucide-react';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { useCollapsedSections, type SidebarSectionId } from './section-collapse.js';
import type { ImChannelRow, ImDmRow, ImSidebarModel } from './im-sidebar-model.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export interface SidebarActions {
  openChannel(channelId: string): void;
  /** A local bot's DM (made first when it has none). */
  openBot(botId: string): void;
  openHome?(): void;
  addBot?(): void;
}

/** A utility entry: whether it is open and its count. */
export interface UtilityEntry { count: number; active: boolean; onOpen: () => void }
/** The Threads entry: followed threads with unread replies. Absent until a followed-threads source exists. */
export interface ThreadsEntry { unread: number; active: boolean; onOpen: () => void }

export function ConversationSidebar({ model, activeKey, actions, threads, home, later, drafts }: {
  model: ImSidebarModel;
  activeKey: string | null;
  actions: SidebarActions;
  threads?: ThreadsEntry;
  home?: UtilityEntry;
  /** Saved messages (M4.2), when the Host serves them. */
  later?: UtilityEntry;
  /** Unsent drafts (M4.3). */
  drafts?: UtilityEntry;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const [collapsed, setCollapsed] = useCollapsedSections();
  const attention = (rows: ReadonlyArray<ImChannelRow | ImDmRow>) => rows.some(row => row.unread > 0 || row.needsYou > 0 || row.mentions > 0);

  return (
    <nav className="cv-side" aria-label={t('conversations.sidebar.label')} data-testid="conversation-sidebar">
      <div className="cv-utils" data-testid="im-utilities">
        {home && (
          <button type="button" className="cv-row cv-util" aria-current={home.active ? 'page' : undefined}
                  data-testid="im-home-entry" data-hot={home.count > 0 ? 'true' : undefined} onClick={home.onOpen}>
            <House className="cv-ch-hash" aria-hidden />
            <span className="cv-row-main"><span className="cv-row-title">{t('im.home.title')}</span></span>
            {home.count > 0 && (
              <span className="cv-badges">
                <span className="cv-count" data-tone="home" data-testid="im-home-count"
                      aria-label={fill(t('im.home.countN'), { n: home.count })}>{home.count}</span>
              </span>
            )}
          </button>
        )}
        {threads && (
          <button type="button" className="cv-row cv-util cv-threads-entry" aria-current={threads.active ? 'page' : undefined}
                  data-testid="threads-entry" data-unread={threads.unread > 0 ? 'true' : undefined} onClick={threads.onOpen}>
            <MessagesSquare className="cv-ch-hash" aria-hidden />
            <span className="cv-row-main"><span className="cv-row-title">{t('conversations.threads.title')}</span></span>
            {threads.unread > 0 && (
              <span className="cv-badges">
                <span className="cv-count" data-testid="threads-entry-count"
                      aria-label={fill(t('conversations.threads.unreadN'), { n: threads.unread })}>{threads.unread}</span>
              </span>
            )}
          </button>
        )}
        {later && <Utility id="later" icon={<Bookmark className="cv-ch-hash" aria-hidden />} label={t('im.saved.later')} entry={later} />}
        {drafts && <Utility id="drafts" icon={<FilePenLine className="cv-ch-hash" aria-hidden />} label={t('im.drafts.title')} entry={drafts} />}
      </div>

      <section className="cv-sec" aria-labelledby="cv-sec-channels" data-testid="section-channels"
               data-collapsed={collapsed.has('channels') ? 'true' : undefined}>
        <SectionHeader id="channels" label={t('conversations.section.channels')} collapsed={collapsed.has('channels')}
                       onCollapse={setCollapsed} attention={attention(model.channels)}>
          {/* Group track: channel creation. Inert until groups are negotiated. */}
          <Slot component={slots.channelCreate} />
        </SectionHeader>
        {!collapsed.has('channels') && model.channels.map(row => (
          <button key={row.key} type="button" className="cv-row cv-ch" aria-current={activeKey === row.key ? 'page' : undefined}
                  data-testid={row.key} data-unread={row.unread > 0 ? 'true' : undefined} onClick={() => actions.openChannel(row.entry.channelId)}>
            <Hash className="cv-ch-hash" aria-hidden />
            <span className="cv-row-main"><span className="cv-row-title">{row.entry.title}</span></span>
            <Markers row={row} />
          </button>
        ))}
        {!collapsed.has('channels') && model.channels.length === 0 && <p className="cv-empty-line">{t('conversations.channels.none')}</p>}
      </section>

      <section className="cv-sec" aria-labelledby="cv-sec-dms" data-testid="section-dms"
               data-collapsed={collapsed.has('dms') ? 'true' : undefined}>
        <SectionHeader id="dms" label={t('im.section.dms')} collapsed={collapsed.has('dms')} onCollapse={setCollapsed} attention={attention(model.dms)}>
          {actions.addBot && (
            <button type="button" className="cv-add" aria-label={t('conversations.bot.add')} title={t('conversations.bot.add')}
                    data-testid="bot-add" onClick={actions.addBot}><Plus aria-hidden /></button>
          )}
        </SectionHeader>
        {!collapsed.has('dms') && model.dms.map(row => (
          <DmEntry key={row.key} row={row} active={activeKey === row.key || (row.bot !== null && activeKey === `bot:${row.bot.id}`)}
                   onOpen={() => (row.channelId ? actions.openChannel(row.channelId) : row.bot && actions.openBot(row.bot.id))} />
        ))}
        {!collapsed.has('dms') && model.dms.length === 0 && <p className="cv-empty-line">{t('im.dms.none')}</p>}
      </section>
    </nav>
  );
}

function Utility({ id, icon, label, entry }: { id: string; icon: ReactNode; label: string; entry: UtilityEntry }) {
  return (
    <button type="button" className="cv-row cv-util" aria-current={entry.active ? 'page' : undefined} data-testid={`im-${id}-entry`} onClick={entry.onOpen}>
      {icon}
      <span className="cv-row-main"><span className="cv-row-title">{label}</span></span>
      {entry.count > 0 && <span className="cv-badges"><span className="cv-util-n" data-testid={`im-${id}-count`}>{entry.count}</span></span>}
    </button>
  );
}

/** A section header that folds its section. The fold is remembered; a
 *  folded section with unread, Needs-you or mentioned rows keeps a dot on its header. */
function SectionHeader({ id, label, collapsed, onCollapse, attention, children }: {
  id: SidebarSectionId;
  label: string;
  collapsed: boolean;
  onCollapse: (id: SidebarSectionId, collapsed: boolean) => void;
  attention: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  return (
    <header className="cv-sec-hd">
      <h3 id={`cv-sec-${id}`}>
        <button type="button" className="cv-sec-toggle" aria-expanded={!collapsed} data-testid={`section-${id}-toggle`}
                onClick={() => onCollapse(id, !collapsed)}>
          {collapsed ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}
          {label}
          {collapsed && attention && <i className="cv-dot" data-tone="unread" role="img" aria-label={t('conversations.section.hasUnread')} />}
        </button>
      </h3>
      {children}
    </header>
  );
}

/** Draft pencil, Needs-you dot, @mention pill, unread count (in that order, as drawn). */
function Markers({ row }: { row: ImChannelRow | ImDmRow }) {
  const t = useT();
  if (!row.draft && !row.needsYou && !row.mentions && !row.unread) return null;
  return (
    <span className="cv-badges">
      {row.draft && <Pencil className="cv-draft" role="img" aria-label={t('im.row.draft')} data-testid={`${row.key}:draft`} />}
      {row.needsYou > 0 && <i className="cv-dot" data-tone="need" role="img" aria-label={t('conversations.badge.needs')} />}
      {row.mentions > 0 && (
        <span className="cv-mention" aria-label={fill(t('im.row.mentionsN'), { n: row.mentions })} data-testid={`${row.key}:mentions`}>
          <AtSign aria-hidden />{row.mentions}
        </span>
      )}
      {row.unread > 0 && <span className="cv-count" aria-label={fill(t('conversations.badge.unreadN'), { n: row.unread })}>{row.unread}</span>}
    </span>
  );
}

function DmEntry({ row, active, onOpen }: { row: ImDmRow; active: boolean; onOpen: () => void }) {
  const t = useT();
  const look = row.bot ?? { id: row.member?.id ?? row.key, name: row.title };
  return (
    <button type="button" className="cv-row cv-dm" aria-current={active ? 'page' : undefined} data-testid={row.key}
            data-presence={row.presence} data-unread={row.unread > 0 ? 'true' : undefined} onClick={onOpen}>
      <span className="cv-dm-av">
        <BotAvatar bot={look} size={20} />
        <i className="cv-presence" data-presence={row.presence} role="img" aria-label={t(`im.presence.${row.presence}`)}
           data-testid={`${row.key}:presence`} />
      </span>
      <span className="cv-row-main">
        <span className="cv-row-title">{row.title}</span>
      </span>
      {row.host && <HostBadge host={row.host} />}
      <Markers row={row} />
    </button>
  );
}

/** A remote bot's host (`@ Mac mini`); offline: the wifi-off badge, dimmed. */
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

/**
 * The 0.7.4 sidebar: Channels / Bots / Sessions with All, Unread, Needs you,
 * Active and Later (sidebar-model.ts). A channel row opens the channel; a
 * bot row opens its DM and unfolds into its Workers; a Worker row opens the
 * Worker's read-only conversation; a session row opens the session. Bot
 * avatars use the existing BotAvatar unchanged.
 *
 * Owner feedback 2026-12-08: a "Threads" entry heads the sidebar (followed
 * threads, with their unread count); Later is always offered, as in 0.7.3;
 * Channels, Bots and Sessions each collapse and stay collapsed
 * (section-collapse.ts).
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Ellipsis, FolderGit2, Hash, MessagesSquare, Plus } from 'lucide-react';
import { AgentLogo } from '../components/AgentLogo.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { useCollapsedSections, type SidebarSectionId } from './section-collapse.js';
import {
  SIDEBAR_FILTERS,
  applySidebarFilter,
  botSubtitle,
  type BotRow,
  type SidebarFilter,
  type SidebarModel,
  type WorkerRow,
} from './sidebar-model.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export interface SidebarActions {
  openChannel(channelId: string): void;
  openBot(botId: string): void;
  openWorker(sessionId: string, botId: string): void;
  openSession(sessionId: string): void;
  addBot?(): void;
  removeBot?(botId: string): void;
  openBotSettings?(botId: string): void;
  newSession?(): void;
}

/** The Threads entry: followed threads with unread replies, and whether
 *  the Threads view is open. Absent until a followed-threads source exists. */
export interface ThreadsEntry { unread: number; active: boolean; onOpen: () => void }

export function ConversationSidebar({ model, filter, onFilter, activeKey, actions, initiallyOpen = [], keep, threads }: {
  model: SidebarModel;
  filter: SidebarFilter;
  onFilter: (filter: SidebarFilter) => void;
  activeKey: string | null;
  actions: SidebarActions;
  /** Bots unfolded at first (`bot:<id>`). */
  initiallyOpen?: readonly string[];
  keep?: ReadonlySet<string>;
  threads?: ThreadsEntry;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const [collapsed, setCollapsed] = useCollapsedSections();
  const filtersRef = useRef<HTMLDivElement>(null);
  // The filter row scrolls sideways when it cannot fit: keep the chosen one in view.
  useEffect(() => {
    const chosen = filtersRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    chosen?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [filter]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(initiallyOpen));
  const [menu, setMenu] = useState<string | null>(null);
  const shown = applySidebarFilter(model, filter, keep);
  const toggle = (key: string) => setOpen(current => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const showChannels = filter !== 'active' && filter !== 'later';
  const showBots = filter !== 'later';
  const empty = shown.channels.length === 0 && shown.bots.length === 0 && shown.sessions.length === 0;

  return (
    <nav className="cv-side" aria-label={t('conversations.sidebar.label')} data-testid="conversation-sidebar">
      {threads && (
        <button type="button" className="cv-row cv-threads-entry" aria-current={threads.active ? 'page' : undefined}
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
      <div className="cv-filters" role="tablist" aria-label={t('conversations.filter.label')} ref={filtersRef} data-testid="sidebar-filters">
        {SIDEBAR_FILTERS.map(id => {
          // Every filter, Later included, is always offered (as in 0.7.3).
          const count = id === 'all' ? 0 : model.counts[id];
          return (
            <button key={id} type="button" role="tab" aria-selected={filter === id} className="cv-filter"
                    data-testid={`filter-${id}`} onClick={() => onFilter(id)}>
              {t(`conversations.filter.${id}`)}
              {count > 0 && <span className="cv-filter-n" data-tone={id === 'needs' ? 'need' : undefined}>{count}</span>}
            </button>
          );
        })}
      </div>

      {showChannels && (
        <section className="cv-sec" aria-labelledby="cv-sec-channels" data-testid="section-channels"
                 data-collapsed={collapsed.has('channels') ? 'true' : undefined}>
          <SectionHeader id="channels" label={t('conversations.section.channels')} collapsed={collapsed.has('channels')}
                         onCollapse={setCollapsed} attention={shown.channels.some(row => row.unread > 0 || row.needsYou > 0)}>
            {/* Group track: channel creation. Inert until groups are negotiated. */}
            <Slot component={slots.channelCreate} />
          </SectionHeader>
          {!collapsed.has('channels') && shown.channels.map(row => (
            <button key={row.key} type="button" className="cv-row cv-ch" aria-current={activeKey === row.key ? 'page' : undefined}
                    data-testid={row.key} onClick={() => actions.openChannel(row.entry.channelId)}>
              <Hash className="cv-ch-hash" aria-hidden />
              <span className="cv-row-main"><span className="cv-row-title">{row.entry.title}</span></span>
              <Badges unread={row.unread} needs={row.needsYou} t={t} />
            </button>
          ))}
          {!collapsed.has('channels') && model.channels.length === 0 && filter === 'all' && <p className="cv-empty-line">{t('conversations.channels.none')}</p>}
        </section>
      )}

      {showBots && (
        <section className="cv-sec" aria-labelledby="cv-sec-bots" data-testid="section-bots"
                 data-collapsed={collapsed.has('bots') ? 'true' : undefined}>
          <SectionHeader id="bots" label={t('conversations.section.bots')} collapsed={collapsed.has('bots')}
                         onCollapse={setCollapsed} attention={shown.bots.some(row => row.unread > 0 || row.needsYou > 0)}>
            {actions.addBot && (
              <button type="button" className="cv-add" aria-label={t('conversations.bot.add')} title={t('conversations.bot.add')}
                      data-testid="bot-add" onClick={actions.addBot}><Plus aria-hidden /></button>
            )}
          </SectionHeader>
          {!collapsed.has('bots') && shown.bots.map(row => (
            <BotEntry key={row.key} row={row} open={open.has(row.key) || filter === 'active'} activeKey={activeKey}
                      onToggle={() => toggle(row.key)} actions={actions} menuOpen={menu === row.key}
                      onMenu={next => setMenu(next ? row.key : null)} />
          ))}
        </section>
      )}

      <section className="cv-sec" aria-labelledby="cv-sec-repos" data-testid="section-sessions"
               data-collapsed={collapsed.has('repos') ? 'true' : undefined}>
        <SectionHeader id="repos" label={t('conversations.section.sessions')} collapsed={collapsed.has('repos')} onCollapse={setCollapsed}
                       attention={shown.sessions.some(group => group.sessions.some(row => row.unread || row.needsYou))}>
          {actions.newSession && (
            <button type="button" className="cv-add" aria-label={t('conversations.session.new')} title={t('conversations.session.new')}
                    onClick={actions.newSession}><Plus aria-hidden /></button>
          )}
        </SectionHeader>
        {!collapsed.has('repos') && shown.sessions.map(group => (
          <div key={group.key} className="cv-repo" data-testid={group.key}>
            <div className="cv-repo-hd"><FolderGit2 aria-hidden />{group.repo?.name ?? t('conversations.session.noRepo')}</div>
            {group.sessions.map(row => (
              <button key={row.key} type="button" className="cv-row cv-sess" aria-current={activeKey === row.key ? 'page' : undefined}
                      data-testid={row.key} onClick={() => actions.openSession(row.session.id)}>
                <AgentLogo proxy={row.session.proxy_plugin_id ?? null} fallback={row.session.agent_name ?? ''} size={18} />
                <span className="cv-row-main">
                  <span className="cv-row-title">{row.session.name || t('conversations.session.untitled')}</span>
                  <span className="cv-row-sub" data-tone={row.busy ? 'busy' : undefined}>
                    {row.busy && <i className="cv-dot" data-tone="busy" aria-hidden />}
                    {[row.session.agent_name, t(`conversations.session.status.${row.session.status}`)].filter(Boolean).join(' · ')}
                  </span>
                </span>
                <Badges unread={row.unread ? 1 : 0} needs={row.needsYou ? 1 : 0} t={t} dotOnly />
              </button>
            ))}
          </div>
        ))}
      </section>
      {empty && filter !== 'all' && <p className="cv-empty" data-testid="filter-empty">{t(`conversations.filter.empty.${filter}`)}</p>}
    </nav>
  );
}

/** A section header that folds its section. The fold is remembered; a
 *  folded section with unread or Needs-you rows keeps a dot on its header. */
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
        <button type="button" className="cv-sec-toggle" aria-expanded={!collapsed} data-testid={`section-${id === 'repos' ? 'sessions' : id}-toggle`}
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

function Badges({ unread, needs, t, dotOnly }: { unread: number; needs: number; t: (key: string) => string; dotOnly?: boolean }) {
  if (!unread && !needs) return null;
  return (
    <span className="cv-badges">
      {needs > 0 && <i className="cv-dot" data-tone="need" role="img" aria-label={t('conversations.badge.needs')} />}
      {unread > 0 && (dotOnly
        ? <i className="cv-dot" data-tone="unread" role="img" aria-label={t('conversations.badge.unread')} />
        : <span className="cv-count" aria-label={fill(t('conversations.badge.unreadN'), { n: unread })}>{unread}</span>)}
    </span>
  );
}

function BotEntry({ row, open, activeKey, onToggle, actions, menuOpen, onMenu }: {
  row: BotRow;
  open: boolean;
  activeKey: string | null;
  onToggle: () => void;
  actions: SidebarActions;
  menuOpen: boolean;
  onMenu: (open: boolean) => void;
}) {
  const t = useT();
  const sub = botSubtitle(row);
  const active = activeKey === row.key || (row.dm !== null && activeKey === `channel:${row.dm.channelId}`);
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'ArrowRight' && !open && row.workers.length) { event.preventDefault(); onToggle(); }
    if (event.key === 'ArrowLeft' && open) { event.preventDefault(); onToggle(); }
  };
  return (
    <div className="cv-bot" data-testid={row.key} data-open={open ? 'true' : undefined}>
      <div className="cv-row cv-bot-row" aria-current={active ? 'page' : undefined}>
        {row.workers.length > 0 ? (
          <button type="button" className="cv-fold" aria-expanded={open} data-testid={`${row.key}:fold`}
                  aria-label={fill(t(open ? 'conversations.bot.hideWorkers' : 'conversations.bot.showWorkers'), { bot: row.bot.name })}
                  onClick={onToggle}>
            {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          </button>
        ) : <span className="cv-fold" aria-hidden />}
        <button type="button" className="cv-bot-open" onClick={() => actions.openBot(row.bot.id)} onKeyDown={onKey}
                data-testid={`${row.key}:open`}>
          <BotAvatar bot={row.bot} size={20} />
          <span className="cv-row-main">
            <span className="cv-row-title">{row.bot.name}</span>
            <span className="cv-row-sub" data-tone={sub.tone}>
              {sub.tone === 'busy' && <i className="cv-dot" data-tone="busy" aria-hidden />}
              {fill(t(sub.key), { n: sub.n ?? 0 })}
            </span>
          </span>
          <Badges unread={row.unread} needs={row.needsYou} t={t} />
        </button>
        {(actions.removeBot || actions.openBotSettings) && (
          <span className="cv-menu-wrap">
            <button type="button" className="cv-more" aria-haspopup="menu" aria-expanded={menuOpen}
                    aria-label={fill(t('conversations.bot.menu'), { bot: row.bot.name })} data-testid={`${row.key}:menu`}
                    onClick={() => onMenu(!menuOpen)}><Ellipsis aria-hidden /></button>
            {menuOpen && (
              <span className="cv-menu" role="menu" onKeyDown={event => { if (event.key === 'Escape') onMenu(false); }}>
                <button type="button" role="menuitem" onClick={() => { onMenu(false); actions.openBot(row.bot.id); }}>{t('conversations.bot.openDm')}</button>
                {actions.openBotSettings && (
                  <button type="button" role="menuitem" onClick={() => { onMenu(false); actions.openBotSettings!(row.bot.id); }}>{t('conversations.bot.settings')}</button>
                )}
                {actions.removeBot && (
                  <button type="button" role="menuitem" className="danger" data-testid={`${row.key}:remove`}
                          onClick={() => { onMenu(false); actions.removeBot!(row.bot.id); }}>{t('conversations.bot.remove')}</button>
                )}
              </span>
            )}
          </span>
        )}
      </div>
      {open && row.workers.length > 0 && (
        <ul className="cv-workers" aria-label={fill(t('conversations.bot.workers'), { bot: row.bot.name })}>
          {row.workers.map(worker => (
            <li key={worker.key}>
              <WorkerEntry worker={worker} active={activeKey === worker.key} onOpen={() => actions.openWorker(worker.sessionId, row.bot.id)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function WorkerEntry({ worker, active, onOpen }: { worker: WorkerRow; active: boolean; onOpen: () => void }) {
  const t = useT();
  return (
    <button type="button" className="cv-row cv-worker" aria-current={active ? 'page' : undefined} data-testid={worker.key} onClick={onOpen}
            title={t('conversations.worker.readOnly')}>
      <AgentLogo proxy={worker.agent} fallback={worker.title} size={14} />
      <span className="cv-row-title">{worker.title}</span>
      <i className="cv-dot" data-tone={worker.state} role="img" aria-label={t(`conversations.worker.state.${worker.state}`)} />
    </button>
  );
}

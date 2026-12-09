/**
 * Conversation rail. The computer switcher sits on top, then New chat,
 * search, the bots and the Host's conversation directory: conversations with
 * activity in the last 7 days (or still running / waiting), grouped by
 * repository. The Tasks view is gone (owner 2026-12-07): a Task's chats are
 * under their repositories.
 *
 * Hosts that predate the directory (wire.session_directory_v1) list the
 * conversations of their snapshot by repository, without search.
 * Narrow layouts show the same body as a full page, not a drawer.
 */

import { useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { RemoteDirectoryEntry, RemoteSession } from '@gian/remote-protocol';
import type { DirectoryListState, RemoteUiState } from '../controller/types.js';
import { useT } from '../i18n/index.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';
import { formatRelativeTime, workspaceLabel } from './format.js';
import { HostSelector } from './host-selector.js';
import { Icon } from './icons.js';
import { HeaderButton, PageHeader } from './page.js';
import { ProxyLogo } from './proxy-logo.js';
import { RemoteStatusIcon, remoteStatusGlyphShown } from './session-status.js';
import { BotsSection } from './bots.js';
import { ChannelsSection } from './channels.js';
import { ThreadsEntry } from './threads.js';
import { botSessionIds } from '../controller/bots.js';
import { useViewportMode } from './viewport.js';

interface RowModel {
  id: string;
  name: string;
  status: RemoteSession['status'];
  unread: boolean;
  waiting: boolean;
  proxy: string;
  agentName: string;
  activity: number | null;
  workspaceId: string;
  workspaceName: string;
}

function pendingInteraction(state: RemoteUiState, sessionId: string): boolean {
  return state.interactions.some(interaction => interaction.session_id === sessionId
    && (state.interactionPhases[interaction.id] ?? 'pending') === 'pending');
}

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Directory rows are a read at one moment; the live snapshot wins for the
 *  sessions it carries (status, unread, name, waiting). */
function rowFromEntry(state: RemoteUiState, entry: RemoteDirectoryEntry): RowModel {
  const live = state.sessions.find(session => session.id === entry.id);
  return {
    id: entry.id,
    name: live?.name ?? entry.name ?? 'Untitled chat',
    status: live?.status ?? entry.status,
    unread: live?.unread ?? entry.unread,
    waiting: pendingInteraction(state, entry.id) || (!live && entry.waiting_for_user),
    proxy: entry.agent.proxy,
    agentName: entry.agent.name,
    activity: entry.last_activity_at,
    workspaceId: entry.workspace.id,
    workspaceName: entry.workspace.name,
  };
}

function rowFromSession(state: RemoteUiState, session: RemoteSession): RowModel {
  const workspace = state.workspaces.find(item => item.id === session.workspace_id);
  return {
    id: session.id,
    name: session.name ?? 'Untitled chat',
    status: session.status,
    unread: session.unread === true,
    waiting: pendingInteraction(state, session.id),
    proxy: session.agent.proxy,
    agentName: session.agent.name,
    activity: parseTime(session.updated_at),
    workspaceId: session.workspace_id,
    workspaceName: workspace?.name ?? '',
  };
}

const byActivity = (left: RowModel, right: RowModel) => (right.activity ?? 0) - (left.activity ?? 0);

function statusLabelKey(row: RowModel, stale: boolean): string {
  if (stale) return 'session.status.stale';
  if (row.status === 'running') return 'session.status.running';
  if (row.status === 'pending') return 'session.status.pending';
  if (row.waiting) return 'session.status.waiting';
  if (row.status === 'error') return 'session.status.error';
  return 'session.status.done';
}

function SessionRow({ row, stale, subtitle }: { row: RowModel; stale: boolean; subtitle?: string }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const active = state.view.kind === 'chat' && state.view.sessionId === row.id;
  const glyphStatus: RemoteSession['status'] = row.waiting && row.status !== 'running' ? 'pending' : row.status;
  const showStatus = remoteStatusGlyphShown(glyphStatus, row.unread, stale);
  const open = () => {
    actions.selectSession(row.id);
    if (mode === 'narrow') actions.openMobilePage('chat');
  };
  return (
    <div
      className={`rw-row${active ? ' active' : ''}${row.status === 'running' && !stale ? ' is-running' : ''}`}
      role="button"
      tabIndex={0}
      aria-current={active ? 'page' : undefined}
      aria-label={`${row.name} — ${t(statusLabelKey(row, stale))}`}
      data-session-id={row.id}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      }}
    >
      <ProxyLogo proxy={row.proxy} name={row.agentName} size={14} />
      <span className="rw-row-main">
        <span className="rw-row-title">{row.name}</span>
        {subtitle && <span className="rw-row-sub">{subtitle}</span>}
      </span>
      <span className="rw-row-side">
        {showStatus
          ? <RemoteStatusIcon status={glyphStatus} unread={row.unread || row.waiting} />
          : <span className="rw-row-time">{formatRelativeTime(row.activity)}</span>}
      </span>
    </div>
  );
}

const REPOS_COLLAPSED_KEY = 'gian.remote.rail.repos.collapsed';

function storedSet(key: string): Set<string> {
  try {
    const value = localStorage.getItem(key);
    return new Set<string>(value ? JSON.parse(value) as string[] : []);
  } catch {
    return new Set();
  }
}

function toggleStored(id: string, key: string, setter: Dispatch<SetStateAction<Set<string>>>): void {
  setter((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    try { localStorage.setItem(key, JSON.stringify([...next])); } catch { /* ignore */ }
    return next;
  });
}

function useStoredSet(key: string): [Set<string>, (id: string) => void] {
  const [value, setValue] = useState<Set<string>>(() => storedSet(key));
  return [value, (id: string) => toggleStored(id, key, setValue)];
}

function Group({
  label,
  title,
  rows,
  collapsed,
  onToggle,
  stale,
}: {
  label: string;
  title?: string;
  rows: RowModel[];
  collapsed: boolean;
  onToggle: () => void;
  stale: boolean;
}) {
  return (
    <div className="rw-group">
      <div
        className={`rw-group-head${collapsed ? '' : ' open'}`}
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        title={title}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle();
          }
        }}
      >
        <span className="rw-group-caret" aria-hidden="true">
          <Icon name={collapsed ? 'caret-right' : 'caret-down'} size={11} />
        </span>
        <span className="rw-group-name">{label}</span>
        {collapsed && rows.length > 0 && <span className="rw-group-count">{rows.length}</span>}
      </div>
      {!collapsed && rows.map(row => <SessionRow key={row.id} row={row} stale={stale} />)}
    </div>
  );
}

function ListStatus({ list, onRetry, onMore }: { list: DirectoryListState; onRetry: () => void; onMore: () => void }) {
  const t = useT();
  if (list.status === 'loading') {
    return (
      <div className="rw-list-status" role="status">
        <span className="spinner" aria-hidden="true" />
        {t('rail.loading')}
      </div>
    );
  }
  if (list.status === 'error') {
    return (
      <div className="rw-list-status error" role="alert">
        <span>{t('rail.loadFailed')}</span>
        <button type="button" className="btn xs secondary" onClick={onRetry}>{t('common.retry')}</button>
      </div>
    );
  }
  if (list.status === 'incomplete') {
    return (
      <div className="rw-list-status">
        <button type="button" className="btn xs ghost" onClick={onMore}>{t('rail.loadMore')}</button>
      </div>
    );
  }
  return null;
}

/** Repository groups, the most recently active first. */
function byRepository(rows: RowModel[]): Array<{ id: string; name: string; rows: RowModel[] }> {
  const byWorkspace = new Map<string, { id: string; name: string; rows: RowModel[] }>();
  for (const row of rows) {
    const group = byWorkspace.get(row.workspaceId)
      ?? { id: row.workspaceId, name: row.workspaceName, rows: [] };
    group.rows.push(row);
    byWorkspace.set(row.workspaceId, group);
  }
  const result = [...byWorkspace.values()];
  for (const group of result) group.rows.sort(byActivity);
  return result.sort((left, right) => (right.rows[0]?.activity ?? 0) - (left.rows[0]?.activity ?? 0));
}

function RepositoryGroups({ groups, stale }: {
  groups: Array<{ id: string; name: string; rows: RowModel[] }>;
  stale: boolean;
}) {
  const [collapsed, toggle] = useStoredSet(REPOS_COLLAPSED_KEY);
  return (
    <>
      {groups.map(group => (
        <Group
          key={group.id}
          label={workspaceLabel(group.name)}
          title={group.name}
          rows={group.rows}
          collapsed={collapsed.has(group.id)}
          onToggle={() => toggle(group.id)}
          stale={stale}
        />
      ))}
    </>
  );
}

/** A Host without the directory: the conversations its snapshot carries. */
function SnapshotView({ stale }: { stale: boolean }) {
  const t = useT();
  const state = useRemoteState();
  const groups = useMemo(() => {
    // A bot's conversation is listed in Bots above.
    const bots = botSessionIds(state);
    return byRepository(state.sessions
      .filter(session => !bots.has(session.id))
      .map(session => rowFromSession(state, session)));
  }, [state]);
  if (groups.length === 0) return <div className="rw-rail-empty">{t('rail.snapshot.empty')}</div>;
  return <RepositoryGroups groups={groups} stale={stale} />;
}

function RecentView({ stale }: { stale: boolean }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const list = state.directory?.lists.repos;
  const groups = useMemo(() => {
    // A bot's conversation is listed in Bots above; its Workers stay here.
    const bots = botSessionIds(state);
    return byRepository((list?.entries ?? [])
      .filter(entry => !bots.has(entry.id))
      .map(entry => rowFromEntry(state, entry)));
  }, [state, list?.entries]);
  return (
    <>
      <RepositoryGroups groups={groups} stale={stale} />
      {groups.length === 0 && list?.status === 'complete' && <div className="rw-rail-empty">{t('rail.recent.empty')}</div>}
      {list && <ListStatus list={list} onRetry={() => actions.refreshDirectory()} onMore={() => actions.loadMoreDirectory('repos')} />}
    </>
  );
}

function SearchView({ stale }: { stale: boolean }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const directory = state.directory!;
  const list = directory.lists.search;
  const rows = useMemo(() => list.entries.map(entry => rowFromEntry(state, entry)).sort(byActivity),
    [state, list.entries]);
  const current = list.query === directory.query.trim();
  return (
    <div className="rw-search-results" aria-live="polite">
      {rows.map(row => {
        return <SessionRow key={row.id} row={row} stale={stale} subtitle={workspaceLabel(row.workspaceName)} />;
      })}
      {rows.length === 0 && list.status === 'complete' && current && (
        <div className="rw-rail-empty">{t('rail.search.empty', { query: directory.query.trim() })}</div>
      )}
      <ListStatus list={list} onRetry={() => actions.setDirectoryQuery(directory.query)} onMore={() => actions.loadMoreDirectory('search')} />
    </div>
  );
}

function SearchField() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const query = state.directory?.query ?? '';
  return (
    <label className="rw-search">
      <Icon name="search" size={13} />
      <input
        type="search"
        value={query}
        placeholder={t('rail.search.placeholder')}
        aria-label={t('rail.search.placeholder')}
        maxLength={256}
        onChange={(event) => actions.setDirectoryQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && query) {
            event.preventDefault();
            actions.setDirectoryQuery('');
          }
        }}
      />
      {query && (
        <button type="button" className="rw-search-clear" aria-label={t('rail.search.clear')}
          onClick={() => actions.setDirectoryQuery('')}>
          <Icon name="close" size={11} />
        </button>
      )}
    </label>
  );
}

export function RailBody() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const stale = state.connection.kind !== 'online';
  const directory = state.directory;
  const supported = directory?.supported === true;
  const searching = supported && Boolean(directory?.query.trim());
  const canCreate = state.capabilities['session.create']?.state === 'supported';

  return (
    <>
      <div className="rw-rail-top">
        <HostSelector variant="rail" />
        {canCreate && (
          <button
            type="button"
            className="rw-newchat"
            onClick={() => {
              actions.openNewChat('');
              if (mode === 'narrow') actions.openMobilePage('new-chat');
            }}
          >
            <Icon name="compose" size={14} />
            <span>{t('rail.newChat.title')}</span>
          </button>
        )}
        {supported && <SearchField />}
      </div>
      <div className="rw-rail-scroll">
        {!searching && <ThreadsEntry />}
        {!searching && <ChannelsSection />}
        {!searching && <BotsSection />}
        {searching ? <SearchView stale={stale} />
          : supported ? <RecentView stale={stale} />
            : <SnapshotView stale={stale} />}
      </div>
      <div className="rw-rail-foot">
        <button
          type="button"
          className={`rw-foot-btn${state.view.kind === 'settings' ? ' active' : ''}`}
          onClick={() => {
            actions.openSettings();
            if (mode === 'narrow') actions.openMobilePage('settings');
          }}
        >
          <Icon name="settings" size={15} />
          <span>{t('rail.settings')}</span>
        </button>
      </div>
    </>
  );
}

/** Desktop sidebar wrapper. */
export function Rail() {
  const t = useT();
  return (
    <aside className="sidebar rw-rail" aria-label={t('rail.title')}>
      <RailBody />
    </aside>
  );
}

/** Narrow full-screen rail page — a real page, not a drawer. */
export function RailPage() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const hasChat = state.view.kind === 'chat';
  return (
    <div className="rw-page rw-rail" data-page="rail" aria-label={t('rail.title')}>
      {hasChat && (
        <PageHeader
          title={t('rail.title')}
          leading={<HeaderButton icon="back" label={t('shell.back')} onClick={() => actions.openMobilePage('chat')} />}
        />
      )}
      <RailBody />
    </div>
  );
}

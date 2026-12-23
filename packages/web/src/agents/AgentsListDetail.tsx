import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { AlertTriangle, Bot, Package, Plus, RefreshCw, WifiOff, Wrench } from 'lucide-react';
import type { UserAgentStatus } from '@gian/shared';
import type { ProxyCatalogSource, ProxyItem } from '../api.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { Button, Chip, EmptyState, cx } from '../ui/index.js';
import { ProxyBar, Spinner, StatusWord, fill, stageLabel } from './ProxyProgress.js';
import {
  catalogDate,
  localProxiesReady,
  catalogNote,
  catalogWantsGitHub,
  formatSize,
  proxyErrorSlug,
  shortDate,
  type AgentStatus,
  type ProxyView,
} from './proxy-model.js';
import '../styles/agents-settings.css';

export type AgentsSelection = { kind: 'agent'; id: string } | { kind: 'proxy'; pluginId: string } | null;

export interface AgentRowModel {
  agent: UserAgentStatus;
  /** Provider display name and logo. */
  providerName: string;
  logo: { light: string; dark: string } | null;
  status: AgentStatus;
  statusText: string;
}

export interface ProxyRowModel {
  item: ProxyItem;
  view: ProxyView;
  usedBy: number;
}

/** Below this width of the page the list and the detail stack (§3). */
const NARROW_PX = 900;

function useNarrow(ref: React.RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? element.clientWidth;
      if (width > 0) setNarrow(width < NARROW_PX);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return narrow;
}

/** "Managed · 2.1.40", "Codex · custom runtime", "Your own CLI login". */
function agentSubtitle(t: (key: string) => string, row: AgentRowModel): string {
  const { agent, providerName } = row;
  if (agent.home === null) return t('agents.list.ownLogin');
  const provider = providerName && providerName !== agent.name ? providerName : null;
  if (agent.runtime?.kind === 'custom') {
    return provider ? fill(t('agents.list.customWith'), { provider }) : t('agents.list.custom');
  }
  const version = agent.cli.version;
  if (provider) return fill(t(version ? 'agents.list.managedWithVersion' : 'agents.list.managedWith'), { provider, version: version ?? '' });
  return version ? fill(t('agents.list.managedVersion'), { version }) : t('agents.list.managed');
}

function proxyRowState(t: (key: string) => string, row: ProxyRowModel): { node: ReactNode; words: string; bar: ReactNode } {
  const { view } = row;
  switch (view.state) {
    case 'not-installed': {
      const size = formatSize(view.downloadSize);
      return {
        words: `${t('agents.proxy.row.notInstalled')}${size ? `, ${size}` : ''}`,
        bar: null,
        node: (
          <>
            {size && <span className="agp-muted agp-small">{size}</span>}
            <Chip tone="neutral" className="agp-chip-out">{t('agents.proxy.row.notInstalled')}</Chip>
          </>
        ),
      };
    }
    case 'installing':
    case 'updating': {
      const label = view.state === 'updating' && view.stage !== 'downloading' && view.stage
        ? `${stageLabel(t, view).replace(/…$/, '')} ${view.targetVersion ?? ''}…`.replace(' …', '…')
        : stageLabel(t, view);
      const determinate = view.stage === 'downloading' && view.percent != null;
      return {
        words: determinate ? fill(t('agents.proxy.row.a11yPercent'), { p: view.percent ?? 0 }) : label,
        bar: <span className="agp-rowbar"><ProxyBar percent={determinate ? view.percent : null} label={label} /></span>,
        node: <span className="agp-pv">{!determinate && <Spinner />}{label}</span>,
      };
    }
    case 'failed':
    case 'update-failed': {
      const word = t(`agents.proxy.error.${proxyErrorSlug(view.errorCode)}.word`);
      return { words: word, bar: null, node: <StatusWord tone="danger">{word}</StatusWord> };
    }
    case 'incompatible':
      return { words: t('agents.proxy.row.incompatible'), bar: null, node: <StatusWord tone="danger">{t('agents.proxy.row.incompatible')}</StatusWord> };
    case 'removing':
      return { words: t('agents.proxy.row.removing'), bar: null, node: <span className="agp-pv"><Spinner />{t('agents.proxy.row.removing')}</span> };
    case 'update':
      return {
        words: `${view.installedVersion ?? ''}, ${t('agents.proxy.row.update')}`,
        bar: null,
        node: (
          <>
            <span className="agp-pv">{view.installedVersion}</span>
            {view.localBuild
              ? <Chip tone="neutral" icon={<Wrench />}>{t('agents.proxy.row.localBuild')}</Chip>
              : <Chip tone="accent">{t('agents.proxy.row.update')}</Chip>}
          </>
        ),
      };
    default:
      return {
        words: view.localBuild ? `${view.installedVersion ?? ''}, ${t('agents.proxy.row.localBuild')}` : view.installedVersion ?? '',
        bar: null,
        node: (
          <>
            <span className="agp-pv">{view.installedVersion}</span>
            {view.localBuild && <Chip tone="neutral" icon={<Wrench />}>{t('agents.proxy.row.localBuild')}</Chip>}
          </>
        ),
      };
  }
}

function CatalogNoteView({ ready, source, syncing, onSync, onGitHubSignIn }: {
  ready: boolean;
  source: ProxyCatalogSource | null;
  syncing: boolean;
  onSync: () => void;
  /** Opens Profile & Account; null when the owner is signed in to GitHub. */
  onGitHubSignIn: (() => void) | null;
}) {
  const t = useT();
  const note = catalogNote(source);
  if (note === null) return null;
  if (note === 'empty') {
    return (
      <div className="agp-catn" role="status" data-testid="catalog-source-state" data-state="empty">
        <Spinner /><div><span>{t('agents.proxy.catalog.empty')}</span></div>
      </div>
    );
  }
  const quiet = ready && note === 'error';
  const stale = note === 'stale';
  const date = shortDate(catalogDate(source));
  return (
    <div className={cx('agp-catn', !quiet && (stale ? 'tone-warning' : 'tone-danger'))} role={quiet || stale ? 'status' : 'alert'}
         data-testid="catalog-source-state" data-state={note} title={source?.error?.message ?? undefined}>
      {quiet || stale ? <WifiOff aria-hidden className="agp-catn-ic" /> : <AlertTriangle aria-hidden className="agp-catn-ic" />}
      {quiet ? <div><span>{t('agents.proxy.catalog.localReady')}</span></div> : <div>
        <strong>{stale
          ? (date ? fill(t('agents.proxy.catalog.stale.title'), { date }) : t('agents.proxy.catalog.stale.titleNoDate'))
          : t('agents.proxy.catalog.error.title')}</strong>
        <span>
          {t(stale ? 'agents.proxy.catalog.stale.body' : 'agents.proxy.catalog.error.body')}
          {!stale && source?.error?.code && <> <span className="agp-mono">{source.error.code}</span></>}
        </span>
        {onGitHubSignIn && catalogWantsGitHub(source) && (
          <span className="agp-catn-github" data-testid="catalog-github-hint">
            {t('agents.proxy.catalog.github.body')}{' '}
            <button type="button" className="agp-link" data-testid="catalog-github-signin" onClick={onGitHubSignIn}>
              {t('agents.proxy.catalog.github.link')}
            </button>
          </span>
        )}
      </div>}
      <Button variant="ghost" size="sm" icon={syncing ? <Spinner /> : <RefreshCw />} disabled={syncing}
              data-testid="catalog-sync" onClick={onSync}>
        {t(stale ? 'agents.proxy.catalog.refresh' : 'agents.proxy.catalog.retry')}
      </Button>
    </div>
  );
}

/**
 * Settings › Agents as a list-detail page (agents-page.md §3, §11.3): "Your
 * agents" and "Integrations" on the left, the selected Agent or Proxy on the
 * right; arrow keys move the selection; under 900 px the two stack and the
 * detail gets a back chevron. No full-row dividers.
 */
export function AgentsListDetail({
  loaded, agents, proxies, source, catalogLoadError, syncing, selection, effectiveSelection, onSelect,
  detail, onAddAgent, onGettingStarted, onSync, onGitHubSignIn = null, headerActions,
}: {
  loaded: boolean;
  agents: AgentRowModel[];
  proxies: ProxyRowModel[];
  source: ProxyCatalogSource | null;
  catalogLoadError: string | null;
  syncing: boolean;
  /** What the user picked (null: nothing yet). */
  selection: AgentsSelection;
  /** What the detail shows (the first Agent when nothing is picked and the page is wide). */
  effectiveSelection: (narrow: boolean) => AgentsSelection;
  onSelect: (selection: AgentsSelection) => void;
  detail: (selection: AgentsSelection, narrow: boolean) => ReactNode;
  onAddAgent: () => void;
  onGettingStarted: () => void;
  onSync: () => void;
  /** Opens Profile & Account from the catalog note's GitHub hint (null: no hint). */
  onGitHubSignIn?: (() => void) | null;
  /** Title-row actions when the page is rendered outside the Settings shell. */
  headerActions: ReactNode;
}) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(rootRef);
  const shown = effectiveSelection(narrow);
  const showDetail = !narrow || selection !== null;
  const showList = !narrow || selection === null;

  function moveSelection(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-agp-row]') ?? [])];
    if (rows.length === 0) return;
    event.preventDefault();
    const at = rows.findIndex(row => row === document.activeElement);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? rows.length - 1
        : event.key === 'ArrowDown' ? Math.min(rows.length - 1, at + 1)
          : Math.max(0, at - 1);
    rows[next]?.focus();
    rows[next]?.click();
  }

  if (loaded && agents.length === 0) {
    return (
      <div className="agp" ref={rootRef} data-testid="agents-view" data-loading="false">
        {headerActions}
        <div className="agp-empty" data-testid="agents-empty">
          <EmptyState
            kind="empty"
            icon={<Bot />}
            title={t('agents.empty.title')}
            description={t('agents.empty.body')}
            action={(
              <span className="agp-empty-acts">
                <Button variant="primary" icon={<Plus />} data-testid="agents-empty-add" onClick={onAddAgent}>{t('settings.agents.add')}</Button>
                <Button variant="secondary" data-testid="agents-empty-guide" onClick={onGettingStarted}>{t('agents.empty.guide')}</Button>
              </span>
            )}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={cx('agp', narrow && 'is-narrow')} ref={rootRef} data-testid="agents-view" data-loading={loaded ? 'false' : 'true'}>
      {headerActions}
      <div className="agp-ld">
        {showList && (
          <nav className="agp-list" aria-label={t('agents.page.listLabel')} ref={listRef} onKeyDown={moveSelection}>
            <div className="agp-group-label" id="agp-group-agents">{t('agents.group.mine')}</div>
            <div className="agp-rows" role="list" aria-labelledby="agp-group-agents" data-testid="agent-list">
              {!loaded && <p className="agp-muted agp-small agp-loading">{t('settings.agents.loading')}</p>}
              {agents.map(row => {
                const selected = shown?.kind === 'agent' && shown.id === row.agent.id;
                return (
                  <div role="listitem" key={row.agent.id}>
                    <button
                      type="button"
                      data-agp-row
                      className={cx('agp-row', selected && 'is-selected', row.agent.enabled === false && 'is-off')}
                      aria-current={selected ? 'true' : undefined}
                      data-testid={`agent-row-${row.agent.id}`}
                      onClick={() => onSelect({ kind: 'agent', id: row.agent.id })}
                    >
                      <span className="agp-tile">
                        <AgentLogo proxy={row.agent.proxy ?? row.agent.pluginId} logo={row.logo ?? undefined} fallback={row.providerName} size={20} />
                      </span>
                      <span className="agp-row-text">
                        <span className="agp-row-title">{row.agent.name}</span>
                        <span className="agp-row-sub">{agentSubtitle(t, row)}</span>
                      </span>
                      <StatusWord tone={row.status.tone} busy={row.status.busy} data-testid={`agent-status-${row.agent.id}`}>
                        {row.statusText}
                      </StatusWord>
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="agp-group-label" id="agp-group-proxies">{t('agents.group.integrations')}</div>
            <CatalogNoteView ready={localProxiesReady(agents.map(row => row.agent), proxies.map(row => row.item))}
                             source={source} syncing={syncing} onSync={onSync} onGitHubSignIn={onGitHubSignIn} />
            {catalogLoadError && (
              <div className="agp-catn tone-danger" role="alert" data-testid="catalog-load-error">
                <AlertTriangle aria-hidden className="agp-catn-ic" />
                <div><strong>{t('agents.proxy.catalog.error.title')}</strong><span>{catalogLoadError}</span></div>
              </div>
            )}
            <div className="agp-rows" role="list" aria-labelledby="agp-group-proxies" data-testid="agent-integrations-list">
              {proxies.map(row => {
                const selected = shown?.kind === 'proxy' && shown.pluginId === row.item.pluginId;
                const used = row.usedBy === 0
                  ? t('agents.proxy.row.unused')
                  : fill(t(row.usedBy === 1 ? 'agents.proxy.row.usedBy.one' : 'agents.proxy.row.usedBy.many'), { n: row.usedBy });
                const state = proxyRowState(t, row);
                return (
                  <div role="listitem" key={row.item.pluginId} data-testid={`catalog-item-${row.item.pluginId}`}>
                    <button
                      type="button"
                      data-agp-row
                      className={cx('agp-row is-sub', selected && 'is-selected', state.bar ? 'has-bar' : null)}
                      aria-current={selected ? 'true' : undefined}
                      aria-label={`${row.item.displayName}, ${used}, ${state.words}`}
                      data-testid={`catalog-open-${row.item.pluginId}`}
                      data-state={row.view.state}
                      onClick={() => onSelect({ kind: 'proxy', pluginId: row.item.pluginId })}
                    >
                      <span className="agp-row-text">
                        <span className="agp-row-title">{row.item.displayName}</span>
                        <span className="agp-row-sub">{used}</span>
                      </span>
                      <span className="agp-row-trail">{state.node}</span>
                      {state.bar}
                    </button>
                  </div>
                );
              })}
            </div>
            {proxies.length === 0 && loaded && catalogNote(source) !== 'empty' && (
              <p className="agp-muted agp-small agp-none"><Package aria-hidden className="agp-inline-ic" />{t('agents.proxy.row.none')}</p>
            )}
            <p className="agp-foot agp-muted">{t('agents.proxy.group.footnote')}</p>
          </nav>
        )}
        {showDetail && (
          <div className="agp-well" data-testid={shown ? undefined : 'agents-detail-empty'}>
            {detail(shown, narrow)}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Custom — read-only Customization Inventory page (Issue #50).
 *
 * One top-level page listing the selected Agent's Skills / MCP servers /
 * Hooks / Rules for a chosen scope (Global only, or Global + one registered
 * Workspace), backed by the Host's read-only inventory API
 * (`packages/host/src/web/routes/customizations.ts`). The page is read-only
 * by contract: Refresh is the only data operation; item details open in a
 * real second track of the content column (design "panel 2",
 * `presentation/custom-layout.ts`) as read-only text — Skills/Rules show the
 * entry file, MCP/Hooks show the sanitized configuration view. The only edit
 * hand-off is the product-wide "Open in VS Code" (`vscode://file/…`), and
 * only for Workspace-scope Skill/Rule entries; MCP/Hook details are always
 * Copy-only. There is no in-app editor and no override/fallback/layering UI.
 *
 * Behavior contract (design r6+): search / tab / filter are local-only and
 * never re-probe; Refresh bypasses the Host's 30s result cache; switching
 * Agent, Scope, or Tab closes the detail at the event boundary; after a
 * Refresh the detail survives only while its stable ID is still listed; a
 * failing kind never hides the other three. Rules display vocabulary is
 * frozen to Active / Imported / Applies under … / Not active over scopes
 * Global / Project / Subdirectory — internal wire facts (unreadable /
 * configured / unknown) fold into Not active and are explained through
 * item warnings and result diagnostics, never through new status labels.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Bot,
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Filter,
  Folder,
  Globe,
  Info,
  Package,
  RefreshCw,
  Search,
  TriangleAlert,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import {
  loadAgents,
  loadCustomizationDetail,
  loadCustomizationInventory,
  type CustomizationDetailResult,
  type CustomizationInventoryResult,
  type CustomizationItem,
  type CustomizationKind,
  type CustomizationListResult,
  type RuleCustomizationItem,
} from '../api.js';
import { useT } from '../i18n/index.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useResizableWidth, type RailLayoutController } from '../components/RailLayout.js';
import { SectionListHead, SectionPage } from './SectionPage.js';

const KINDS: readonly CustomizationKind[] = ['skill', 'mcp', 'hook', 'rule'];

type StatusTone = 'ok' | 'warn' | 'err' | 'muted';
interface RowStatus { tone: StatusTone; label: string }

function isWorkspaceScope(item: CustomizationItem): boolean {
  return item.scope.level === 'workspace' || item.scope.level === 'directory';
}

function isAbsPath(path: string | undefined): path is string {
  return !!path && (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path));
}

/** Short mono origin tag shown on list rows (design: `.codex/skills`,
 *  `plugin · gian-tools`, `builtin · codex`). */
function originLabel(item: CustomizationItem): string {
  const { origin } = item;
  if (origin.kind === 'builtin') return origin.label ? `builtin · ${origin.label}` : 'builtin';
  if (origin.kind === 'plugin') return origin.label ? `plugin · ${origin.label}` : 'plugin';
  return origin.path ?? origin.label ?? origin.kind;
}

/** Rules-chain membership (design 10D): effective/imported/subtree form the
 *  Effective chain group; everything else is "Other discovered rules". */
function isChainRule(item: RuleCustomizationItem): boolean {
  return item.rule.status === 'effective' || item.rule.status === 'imported' || item.rule.status === 'subtree';
}

/** Effective-chain display order (design r7): Global → Project →
 *  Subdirectory. The protocol's generic (scope,name,id) sort would place
 *  directory rules first, so the Web layer owns this ordering. */
function ruleScopeRank(item: RuleCustomizationItem): number {
  if (item.scope.level === 'workspace') return 1;
  if (item.scope.level === 'directory') return 2;
  return 0; // user / system / unknown all display as Global
}

function compareChainRules(a: RuleCustomizationItem, b: RuleCustomizationItem): number {
  return ruleScopeRank(a) - ruleScopeRank(b)
    || (a.rule.appliesTo ?? a.origin.path ?? '').localeCompare(b.rule.appliesTo ?? b.origin.path ?? '')
    || a.name.localeCompare(b.name)
    || a.id.localeCompare(b.id);
}

/** Displayed rule scope — vocabulary frozen to Global / Project /
 *  Subdirectory; user/system/unknown all read as Global. */
function ruleScopeLabelKey(item: RuleCustomizationItem): string {
  if (item.scope.level === 'workspace') return 'custom.scopeLabel.workspace';
  if (item.scope.level === 'directory') return 'custom.scopeLabel.directory';
  return 'custom.scopeLabel.user';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One status filter chip: the id stored in the filter set, the label, and
 *  the underlying wire statuses it matches (what you see is what you filter). */
type StatusChip = readonly [id: string, label: string, matches: readonly string[]];

export function CustomView({
  workspaces,
  onOpenAgents,
  kinds = KINDS,
  title,
  overview,
  listHeading,
  headAction,
  railLayout,
}: {
  workspaces: Workspace[];
  /** Opens the Agents management surface (Settings → AI executors). */
  onOpenAgents: () => void;
  /** Which customizations the page lists (the Connectors page: MCP only). */
  kinds?: readonly CustomizationKind[];
  /** Page title; defaults to Custom. */
  title?: string;
  /** A first Panel 1 row whose page fills Panel 2 while no item is
   *  selected (the Connectors page's assistant connectors). */
  overview?: { label: string; content: ReactNode };
  /** Subheading above the inventory in Panel 1. */
  listHeading?: string;
  /** An extra control in the Panel 1 title row. */
  headAction?: ReactNode;
  /** Panel 1 geometry shared with the conversation list. */
  railLayout?: RailLayoutController;
}) {
  const t = useT();
  const fallbackRail = useResizableWidth('rail.w', 272, 200, 480, 'left');
  const rail = railLayout ?? fallbackRail;

  const visibleWorkspaces = useMemo(() => workspaces, [workspaces]);

  // --- Agents + scope context -------------------------------------------
  const [agents, setAgents] = useState<UserAgentStatus[] | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  /** null = Global only; otherwise Global + this registered Workspace. */
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadAgents()
      .then(list => {
        if (cancelled) return;
        setAgents(list);
        setAgentsError(null);
      })
      .catch(error => {
        if (cancelled) return;
        setAgents([]);
        setAgentsError(errorMessage(error));
      });
    return () => { cancelled = true; };
  }, []);

  // Default/repair the selection: first ready enabled Agent, else the first
  // enabled Agent; a disabled Agent is never offered or auto-selected.
  useEffect(() => {
    if (!agents || agents.length === 0) return;
    const selectable = agents.filter(a => a.enabled !== false);
    if (agentId && selectable.some(a => a.id === agentId)) return;
    setAgentId((selectable.find(a => a.ready) ?? selectable[0] ?? agents[0]!).id);
  }, [agents, agentId]);

  // Default scope: Global + first visible Workspace (design default).
  useEffect(() => {
    if (workspaceId && visibleWorkspaces.some(w => w.id === workspaceId)) return;
    setWorkspaceId(visibleWorkspaces[0]?.id ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleWorkspaces]);

  const agent = agents?.find(a => a.id === agentId) ?? null;
  const scopeWorkspace = visibleWorkspaces.find(w => w.id === workspaceId) ?? null;
  const scopeLabel = scopeWorkspace
    ? t('custom.scope.globalPlus').replace('{name}', scopeWorkspace.name)
    : t('custom.scope.globalOnly');

  // --- Inventory ----------------------------------------------------------
  const [inventory, setInventory] = useState<CustomizationInventoryResult | null>(null);
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  /** Non-blocking failure of a manual Refresh while previous results stay
   *  visible. Kept separate from `inventoryError` (which means "no usable
   *  results at all") so the copy never claims cached results are hidden. */
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    // Every Agent/Scope/readiness change invalidates the previous in-flight
    // request at the effect boundary — a late response from the old context
    // must never write into the new one, and loading must always settle.
    const seq = ++requestSeq.current;
    setInventory(null);
    setInventoryError(null);
    setRefreshError(null);
    if (!agentId || !agent || !agent.ready) {
      setInventoryLoading(false);
      return;
    }
    setInventoryLoading(true);
    void loadCustomizationInventory(agentId, workspaceId)
      .then(result => {
        if (requestSeq.current !== seq) return;
        setInventory(result);
        setInventoryLoading(false);
      })
      .catch(error => {
        if (requestSeq.current !== seq) return;
        setInventoryError(errorMessage(error));
        setInventoryLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, workspaceId, agent?.ready]);

  function refresh() {
    if (!agentId || !agent?.ready || inventoryLoading) return;
    const seq = ++requestSeq.current;
    setInventoryLoading(true);
    setInventoryError(null);
    setRefreshError(null);
    void loadCustomizationInventory(agentId, workspaceId, { refresh: true })
      .then(result => {
        if (requestSeq.current !== seq) return;
        setInventory(result);
        setInventoryLoading(false);
      })
      .catch(error => {
        if (requestSeq.current !== seq) return;
        const message = errorMessage(error);
        if (inventory === null) {
          // A Retry after the initial HTTP failure still has no usable data;
          // keep it in the blocking error state rather than showing an error
          // beside a loading skeleton.
          setInventoryError(message);
        } else {
          // Previous results stay visible, so surface a non-blocking notice.
          setRefreshError(message);
        }
        setInventoryLoading(false);
      });
  }

  // --- Tab / search / filter (all local — never re-probe) -----------------
  const [tab, setTab] = useState<CustomizationKind>(kinds[0] ?? 'skill');
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<ReadonlySet<'workspace' | 'global'>>(new Set());
  const [originFilter, setOriginFilter] = useState<ReadonlySet<string>>(new Set());
  const [statusFilter, setStatusFilter] = useState<ReadonlySet<string>>(new Set());

  // --- Detail (second content track) ---------------------------------------
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CustomizationDetailResult | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailNonce, setDetailNonce] = useState(0);

  function closeDetail() {
    setSelectedId(null);
    setDetail(null);
    setDetailError(null);
  }

  // Agent / Scope / Tab switches close the detail at the EVENT boundary, so
  // no frame ever pairs a stale detail with the new context. (The effect
  // below remains as a backstop for context changes without an event, e.g.
  // the workspace list repairing the default scope.)
  function selectAgent(next: string) {
    if (next === agentId) return;
    closeDetail();
    setAgentId(next);
  }
  function selectScope(next: string | null) {
    if (next === workspaceId) return;
    closeDetail();
    setWorkspaceId(next);
  }
  function selectTab(next: CustomizationKind) {
    if (next === tab) return;
    closeDetail();
    // The status filter vocabulary differs per tab — reset it on switch.
    setStatusFilter(new Set());
    setTab(next);
  }
  useEffect(() => { closeDetail(); }, [agentId, workspaceId, tab]);

  // After any inventory reload the detail survives only while its stable ID
  // is still listed; if it survives, re-fetch the content (it may changed).
  useEffect(() => {
    if (!inventory || !selectedId) return;
    const result = inventory.kinds[tab];
    const survives = result?.status === 'ok' && result.items.some(item => item.id === selectedId);
    if (!survives) {
      closeDetail();
    } else {
      setDetailNonce(n => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inventory]);

  useEffect(() => {
    if (!selectedId || !agentId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    void loadCustomizationDetail(agentId, workspaceId, tab, selectedId)
      .then(result => {
        if (cancelled) return;
        setDetail(result);
        setDetailLoading(false);
      })
      .catch(error => {
        if (cancelled) return;
        setDetail(null);
        setDetailError(errorMessage(error));
        setDetailLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, agentId, workspaceId, tab, detailNonce]);

  const selectedItem = useMemo(() => {
    if (!selectedId || !inventory) return null;
    const result = inventory.kinds[tab];
    if (result?.status !== 'ok') return null;
    return result.items.find(item => item.id === selectedId) ?? null;
  }, [inventory, selectedId, tab]);

  // --- Derived list data ----------------------------------------------------
  const result = inventory?.kinds[tab];
  const filtersActive = scopeFilter.size + originFilter.size + statusFilter.size > 0;

  const statusChips: readonly StatusChip[] = tab === 'rule'
    ? [
      ['effective', t('custom.status.active'), ['effective']],
      ['imported', t('custom.status.imported'), ['imported']],
      ['subtree', t('custom.status.appliesUnder').replace('{path}', '…'), ['subtree']],
      // Every status displayed as "Not active" filters as "Not active".
      ['not-active', t('custom.status.notActive'), ['inactive', 'unreadable', 'configured', 'unknown']],
    ]
    : [
      ['enabled', t('custom.status.enabled'), ['enabled']],
      ['disabled', t('custom.status.disabled'), ['disabled']],
      ['shadowed', t('custom.status.shadowed'), ['shadowed']],
    ];

  const visibleItems = useMemo(() => {
    if (result?.status !== 'ok') return [];
    const query = search.trim().toLowerCase();
    return result.items.filter(item => {
      if (query
        && !item.name.toLowerCase().includes(query)
        && !(item.description ?? '').toLowerCase().includes(query)) return false;
      if (scopeFilter.size > 0) {
        const group = isWorkspaceScope(item) ? 'workspace' : 'global';
        if (!scopeFilter.has(group)) return false;
      }
      if (originFilter.size > 0 && !originFilter.has(item.origin.kind)) return false;
      if (statusFilter.size > 0) {
        const wireStatus = item.kind === 'rule' ? item.rule.status : item.activation;
        const matched = statusChips.some(([id, , matches]) => statusFilter.has(id) && matches.includes(wireStatus));
        if (!matched) return false;
      }
      return true;
    });
  }, [result, search, scopeFilter, originFilter, statusFilter, statusChips]);

  function rowStatus(listResult: CustomizationListResult, item: CustomizationItem): RowStatus {
    if (item.kind === 'rule') {
      // Frozen Rules vocabulary (design r7): Active / Imported / Applies
      // under … / Not active. unreadable/configured/unknown are internal
      // facts — they display as Not active and are explained through item
      // warnings and result diagnostics, never new labels.
      switch (item.rule.status) {
        case 'effective': return { tone: 'ok', label: t('custom.status.active') };
        case 'imported': return { tone: 'ok', label: t('custom.status.imported') };
        case 'subtree': return { tone: 'ok', label: t('custom.status.appliesUnder').replace('{path}', item.rule.appliesTo ?? '') };
        default: return { tone: 'muted', label: t('custom.status.notActive') };
      }
    }
    // Configured-only inventories must not pretend items are active (design 11-3).
    if (listResult.completeness === 'configured') {
      return { tone: 'muted', label: t('custom.status.configured') };
    }
    switch (item.activation) {
      case 'enabled': return { tone: 'ok', label: t('custom.status.enabled') };
      case 'disabled': return { tone: 'muted', label: t('custom.status.disabled') };
      case 'shadowed': return { tone: 'warn', label: t('custom.status.shadowed') };
      case 'pending_trust': return { tone: 'warn', label: t('custom.status.pendingTrust') };
      case 'invalid': return { tone: 'err', label: t('custom.status.invalid') };
      default: return { tone: 'muted', label: t('custom.status.unknown') };
    }
  }

  function relTime(iso: string): string {
    const elapsedMs = Date.now() - Date.parse(iso);
    const minutes = Math.floor(elapsedMs / 60_000);
    if (minutes < 1) return t('custom.time.now');
    if (minutes < 60) return t('custom.time.minutes').replace('{n}', String(minutes));
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t('custom.time.hours').replace('{n}', String(hours));
    return t('custom.time.days').replace('{n}', String(Math.floor(hours / 24)));
  }

  function kindCount(kind: CustomizationKind): string {
    const kindResult = inventory?.kinds[kind];
    if (!kindResult || kindResult.status !== 'ok') return '—';
    return String(kindResult.items.length);
  }

  // --- Render ---------------------------------------------------------------
  const detailOpen = selectedId !== null;
  const showSkeleton = !agentsError && (agents === null
    || (agents.length > 0 && agent?.ready === true && inventory === null && !inventoryError && !refreshError));
  const pageError = inventoryError;

  const head = (
    <SectionListHead
      title={title ?? t('custom.title')}
      actions={(
        <>
          {headAction}
          {agent?.ready && (
            <button
              type="button"
              className="btn icon ghost xs"
              data-testid="custom-refresh"
              title={inventory
                ? `${t('custom.refresh.title')} · ${t('custom.sub.refreshed').replace('{time}', relTime(inventory.fetchedAt))}`
                : t('custom.refresh.title')}
              aria-label={t('custom.refresh.title')}
              disabled={inventoryLoading}
              onClick={refresh}
            >
              <RefreshCw aria-hidden />
            </button>
          )}
        </>
      )}
    />
  );

  const selectors = (
    <div className="custom-selectors">
      <CustomSelect
        label={t('custom.selector.agent')}
        buttonContent={agent ? (
          <>
            <AgentLogo proxy={agent.pluginId} size={16} />
            <span className="custom-select-name" title={agent.name}>{agent.name}</span>
            <span className={`custom-dot ${agent.ready ? 'ok' : 'warn'}`} title={agent.ready ? 'ready' : t('custom.agent.setupRequired')} />
          </>
        ) : <span className="custom-select-name">…</span>}
      >
        <div className="custom-pop-label">{t('custom.agents')}</div>
        {(agents ?? []).filter(candidate => candidate.enabled !== false).map(candidate => (
          <button
            key={candidate.id}
            type="button"
            className={`mode-pop-item ${candidate.id === agentId ? 'active' : ''}`}
            role="menuitemradio"
            aria-checked={candidate.id === agentId}
            onClick={() => selectAgent(candidate.id)}
          >
            <AgentLogo proxy={candidate.pluginId} size={16} />
            {candidate.name}
            <span className={`custom-dot ${candidate.ready ? 'ok' : 'warn'}`} />
            {!candidate.ready && <span className="sub">{t('custom.agent.setupRequired')}</span>}
            {candidate.id === agentId && <span className="check"><Check size={ICON_SIZE_SMALL} aria-hidden /></span>}
          </button>
        ))}
      </CustomSelect>
      <CustomSelect
        label={t('custom.selector.scope')}
        buttonContent={
          <>
            <span className="custom-lead">{scopeWorkspace ? <Folder size={ICON_SIZE_SMALL} aria-hidden /> : <Globe size={ICON_SIZE_SMALL} aria-hidden />}</span>
            <span className="custom-select-name" title={scopeLabel}>{scopeLabel}</span>
          </>
        }
      >
        <div className="custom-pop-label">{t('custom.selector.scope')}</div>
        <button
          type="button"
          className={`mode-pop-item ${workspaceId === null ? 'active' : ''}`}
          role="menuitemradio"
          aria-checked={workspaceId === null}
          onClick={() => selectScope(null)}
        >
          <span className="custom-pop-ic"><Globe size={ICON_SIZE_SMALL} aria-hidden /></span>
          {t('custom.scope.globalOnly')}
          {workspaceId === null && <span className="check"><Check size={ICON_SIZE_SMALL} aria-hidden /></span>}
        </button>
        {visibleWorkspaces.length > 0 && <div className="custom-pop-rule" />}
        {visibleWorkspaces.length > 0 && <div className="custom-pop-label">{t('custom.scope.workspaces')}</div>}
        {visibleWorkspaces.map(ws => (
          <button
            key={ws.id}
            type="button"
            className={`mode-pop-item ${workspaceId === ws.id ? 'active' : ''}`}
            role="menuitemradio"
            aria-checked={workspaceId === ws.id}
            onClick={() => selectScope(ws.id)}
          >
            <span className="custom-pop-ic"><Folder size={ICON_SIZE_SMALL} aria-hidden /></span>
            {t('custom.scope.globalPlus').replace('{name}', ws.name)}
            {workspaceId === ws.id && <span className="check"><Check size={ICON_SIZE_SMALL} aria-hidden /></span>}
          </button>
        ))}
      </CustomSelect>
    </div>
  );

  const filterButton = (
    <FilterPopover
      t={t}
      active={filtersActive}
      statusChips={statusChips}
      scopeFilter={scopeFilter}
      originFilter={originFilter}
      statusFilter={statusFilter}
      onScopeFilter={setScopeFilter}
      onOriginFilter={setOriginFilter}
      onStatusFilter={setStatusFilter}
    />
  );

  // One kind needs no tab strip; its filter sits beside the search field.
  const tabs = kinds.length > 1 && (
    <div className="custom-tabs-row">
      <div className="segm custom-tabs" role="tablist" aria-label={title ?? t('custom.title')}>
        {kinds.map(kind => (
          <button
            key={kind}
            type="button"
            role="tab"
            aria-selected={tab === kind}
            className={`segm-item ${tab === kind ? 'active' : ''}`}
            data-testid={`custom-tab-${kind}`}
            onClick={() => selectTab(kind)}
          >
            {t(`custom.tab.${kind}`)}
            <span className="n">{kindCount(kind)}</span>
          </button>
        ))}
      </div>
      {filterButton}
    </div>
  );

  function renderNotices(listResult: CustomizationListResult) {
    return (
      <>
        {listResult.completeness === 'configured' && listResult.items.length > 0 && (
          <div className="custom-notice info" role="status">
            <span className="n-ico"><Info aria-hidden /></span>
            <span className="grow">{t('custom.notice.configured')}</span>
          </div>
        )}
        {(listResult.completeness === 'partial' || listResult.truncated) && (
          <PartialNotice result={listResult} t={t} />
        )}
      </>
    );
  }

  function renderList() {
    if (!result) return null;
    if (result.status !== 'ok') return <KindUnavailable result={result} />;
    if (result.items.length === 0) {
      // Notices (partial/diagnostics) stay visible even over an empty list.
      return (
        <>
          {renderNotices(result)}
          <EmptyState
            icon={Package}
            title={t('custom.empty.none.title').replace('{kind}', t(`custom.kind.${tab}`))}
            desc={t('custom.empty.none.desc')
              .replace('{kind}', t(`custom.kind.${tab}`))
              .replace('{scope}', scopeLabel)}
          />
        </>
      );
    }
    if (visibleItems.length === 0) {
      return (
        <>
          {renderNotices(result)}
          <EmptyState
            icon={Search}
            title={t('custom.empty.noMatch').replace('{query}', search.trim())}
            desc={null}
          />
        </>
      );
    }
    return (
      <>
        {renderNotices(result)}
        {tab === 'rule' ? renderRuleGroups(result) : renderScopeGroups(result)}
      </>
    );
  }

  function renderRow(listResult: CustomizationListResult, item: CustomizationItem, ordinal: string | null) {
    const status = rowStatus(listResult, item);
    const warnings = (item.warnings ?? []).map(w => `${w.code}: ${w.message}`).join('\n');
    // Second line: the description, else where the item comes from (unless
    // the provider could not say).
    const knownOrigin = item.origin.kind !== 'unknown' || !!item.origin.path || !!item.origin.label;
    const sub = item.kind === 'rule'
      ? `${t(ruleScopeLabelKey(item))}${item.description ? ` · ${item.description}` : ''}`
      : (item.description || (knownOrigin ? originLabel(item) : ''));
    return (
      <div
        key={item.id}
        className={`management-row ${selectedId === item.id ? 'sel' : ''}`}
        role="button"
        tabIndex={0}
        title={item.kind === 'rule' || !knownOrigin ? undefined : originLabel(item)}
        data-testid={`custom-row-${item.id}`}
        aria-current={selectedId === item.id ? 'true' : undefined}
        onClick={() => setSelectedId(item.id)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setSelectedId(item.id);
          }
        }}
      >
        <div className="management-row-copy">
          <strong>
            {ordinal !== null && <span className="custom-ord">{ordinal}</span>}
            {item.name}
          </strong>
          {sub && <span title={item.description ?? undefined}>{sub}</span>}
        </div>
        <div className="management-row-actions">
          <span className={`st ${status.tone}`} title={warnings || undefined}>
            <span className="st-dot" />
            {status.label}
          </span>
        </div>
      </div>
    );
  }

  function renderScopeGroups(listResult: CustomizationListResult) {
    const workspaceItems = visibleItems.filter(isWorkspaceScope);
    const globalItems = visibleItems.filter(item => !isWorkspaceScope(item));
    return (
      <>
        {scopeWorkspace && workspaceItems.length > 0 && (
          <div className="management-group">
            <div className="management-group-heading">
              <strong>{t('custom.group.workspace').replace('{name}', scopeWorkspace.name)}</strong>
              <span>{workspaceItems.length}</span>
            </div>
            <div className="management-list custom-inv">
              {workspaceItems.map(item => renderRow(listResult, item, null))}
            </div>
          </div>
        )}
        {globalItems.length > 0 && (
          <div className="management-group">
            <div className="management-group-heading">
              <strong>{t('custom.group.global')}</strong>
              <span>{globalItems.length}</span>
            </div>
            <div className="management-list custom-inv">
              {globalItems.map(item => renderRow(listResult, item, null))}
            </div>
          </div>
        )}
      </>
    );
  }

  /** Full effective chain in display order (Global → Project → Subdirectory).
   *  Ordinals come from this list so filtering never renumbers the chain. */
  function effectiveChain(listResult: CustomizationListResult): RuleCustomizationItem[] {
    return listResult.items
      .filter((item): item is RuleCustomizationItem => item.kind === 'rule' && isChainRule(item))
      .sort(compareChainRules);
  }

  function renderRuleGroups(listResult: CustomizationListResult) {
    // The chain renders in display order (Global → Project → Subdirectory);
    // ordinals follow the full chain so filtering never renumbers it.
    const chainSorted = effectiveChain(listResult);
    const visibleIds = new Set(visibleItems.map(item => item.id));
    const chain = chainSorted.filter(item => visibleIds.has(item.id));
    const other = visibleItems.filter(item => item.kind === 'rule' && !isChainRule(item));
    return (
      <>
        {chain.length > 0 && (
          <div className="management-group">
            <div className="management-group-heading">
              <strong>{t('custom.group.chain')}</strong>
              <span>{chain.length}</span>
            </div>
            <div className="management-list custom-inv">
              {chain.map(item => renderRow(listResult, item, `#${chainSorted.indexOf(item) + 1}`))}
            </div>
          </div>
        )}
        {other.length > 0 && (
          <div className="management-group">
            <div className="management-group-heading">
              <strong>{t('custom.group.otherRules')}</strong>
              <span>{other.length}</span>
            </div>
            <div className="management-list custom-inv">
              {other.map(item => renderRow(listResult, item, '–'))}
            </div>
          </div>
        )}
      </>
    );
  }

  function KindUnavailable({ result: kindResult }: { result: CustomizationListResult }) {
    const firstDiagnostic = kindResult.diagnostics[0];
    if (kindResult.status === 'provider_unsupported') {
      return (
        <EmptyState
          icon={Zap}
          title={t('custom.empty.unsupported.title')
            .replace('{agent}', agent?.name ?? '')
            .replace('{kind}', t(`custom.kind.${tab}`))}
          desc={t('custom.empty.unsupported.desc')}
        />
      );
    }
    if (kindResult.status === 'proxy_unsupported') {
      return (
        <EmptyState
          icon={Download}
          title={t('custom.empty.proxyUpgrade.title')}
          desc={firstDiagnostic?.message ?? t('custom.empty.unsupported.desc')}
          action={(
            <button type="button" className="btn sm secondary" onClick={onOpenAgents}>
              {t('custom.empty.openAgents')}
            </button>
          )}
        />
      );
    }
    return (
      <EmptyState
        icon={TriangleAlert}
        title={t('custom.empty.unavailable.title')}
        desc={firstDiagnostic?.message ?? t('custom.empty.unavailable.desc')}
        action={(
          <button type="button" className="btn sm secondary" onClick={refresh}>
            <RefreshCw size={ICON_SIZE_SMALL} aria-hidden />
            {t('common.retry')}
          </button>
        )}
      />
    );
  }

  const listBody = (
    <>
      {agentsError && (
        <div className="custom-notice warn" role="alert">
          <span className="n-ico"><TriangleAlert aria-hidden /></span>
          <span className="grow">{agentsError}</span>
        </div>
      )}
      {agent && !agent.ready && (
        <>
          <div className="custom-notice warn" role="status">
            <span className="n-ico"><TriangleAlert aria-hidden /></span>
            <span className="grow">{t('custom.notice.agentNotReady').replace('{name}', agent.name)}</span>
          </div>
          <EmptyState
            icon={Bot}
            title={t('custom.empty.notReady.title')}
            desc={t('custom.empty.notReady.desc').replace('{name}', agent.name)}
            action={(
              <button type="button" className="btn sm secondary" onClick={onOpenAgents}>
                {t('custom.empty.openAgents')}
              </button>
            )}
          />
        </>
      )}
      {agent?.ready && pageError && (
        <EmptyState
          icon={TriangleAlert}
          title={t('custom.empty.unavailable.title')}
          desc={pageError}
          action={(
            <button type="button" className="btn sm secondary" onClick={refresh}>
              <RefreshCw size={ICON_SIZE_SMALL} aria-hidden />
              {t('common.retry')}
            </button>
          )}
        />
      )}
      {agent?.ready && refreshError && inventory && (
        <div className="custom-notice warn" role="alert" data-testid="custom-refresh-failed">
          <span className="n-ico"><TriangleAlert aria-hidden /></span>
          <span className="grow">{t('custom.notice.refreshFailed')}</span>
          <button type="button" className="btn ghost sm" onClick={refresh}>
            <RefreshCw size={ICON_SIZE_SMALL} aria-hidden />
            {t('common.retry')}
          </button>
        </div>
      )}
      {showSkeleton && <LoadingSkeleton />}
      {agent?.ready && inventory && renderList()}
    </>
  );

  const listPanel = (
    <div className="custom-list-panel" data-testid="custom-view">
      {head}
      {overview && (
        <button
          type="button"
          className={`rail-item custom-overview-row${detailOpen ? '' : ' active'}`}
          data-testid="custom-overview-row"
          aria-current={detailOpen ? undefined : 'true'}
          onClick={closeDetail}
        >
          <span className="ri-body"><span className="ri-title">{overview.label}</span></span>
        </button>
      )}
      {listHeading && <div className="custom-list-heading">{listHeading}</div>}
      {agents !== null && agents.length === 0 && !agentsError ? null : (
        <>
          <div className="custom-list-controls">
            {selectors}
            <div className="custom-search-row">
              <div className="settings-search">
                <Search aria-hidden />
                <input
                  value={search}
                  placeholder={t('custom.search.placeholder')}
                  aria-label={t('custom.search.placeholder')}
                  onChange={event => setSearch(event.target.value)}
                />
              </div>
              {agent?.ready && kinds.length <= 1 && filterButton}
            </div>
            {agent?.ready && tabs}
          </div>
          <div className="section-list-scroll custom-list-scroll">{listBody}</div>
        </>
      )}
    </div>
  );

  const noAgents = agents !== null && agents.length === 0 && !agentsError;
  let panel2: ReactNode;
  if (detailOpen) {
    panel2 = (
      <CustomDetail
        t={t}
        item={selectedItem}
        status={selectedItem && result ? rowStatus(result, selectedItem) : null}
        detail={detail}
        loading={detailLoading}
        error={detailError}
        observedRelTime={detail ? relTime(detail.observedAt) : null}
        chainPosition={
          selectedItem?.kind === 'rule' && result?.status === 'ok' && isChainRule(selectedItem)
            ? effectiveChain(result).findIndex(item => item.id === selectedItem.id) + 1
            : null
        }
        onClose={closeDetail}
        onRetry={() => setDetailNonce(n => n + 1)}
      />
    );
  } else if (noAgents) {
    panel2 = (
      <EmptyState
        icon={Bot}
        title={t('custom.empty.noAgents.title')}
        desc={t('custom.empty.noAgents.desc')}
        action={(
          <button type="button" className="btn sm primary" onClick={onOpenAgents}>
            {t('custom.empty.noAgents.cta')}
          </button>
        )}
      />
    );
  } else if (overview) {
    panel2 = <div className="custom-overview">{overview.content}</div>;
  } else {
    panel2 = <div className="section-empty"><p>{t('custom.pickOne')}</p></div>;
  }

  return (
    <SectionPage railLayout={rail} list={listPanel} listLabel={title ?? t('custom.title')} className="custom-view">
      <main className={`main custom-detail-main${detailOpen ? '' : ' is-empty'}`}
            data-testid={detailOpen ? 'custom-detail-panel' : 'custom-detail-empty'}>
        {panel2}
      </main>
    </SectionPage>
  );
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

function CustomSelect({
  label,
  buttonContent,
  children,
}: {
  label: string;
  buttonContent: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    function onDown(event: PointerEvent) {
      if (ref.current?.contains(event.target as Node)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <span className="mode-anchor custom-select" ref={ref}>
      <button
        type="button"
        className="btn secondary custom-select-btn"
        title={label}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
      >
        {buttonContent}
        <span className="custom-caret"><ChevronDown size={ICON_SIZE_SMALL} aria-hidden /></span>
      </button>
      {open && (
        <div className="mode-pop" role="menu" aria-label={label} onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </span>
  );
}

const ORIGIN_CHIPS: ReadonlyArray<readonly [string, string]> = [
  ['builtin', 'builtin'],
  ['user_file', 'user file'],
  ['project_file', 'project file'],
  ['plugin', 'plugin'],
  ['managed', 'managed'],
];

function FilterPopover({
  t,
  active,
  statusChips,
  scopeFilter,
  originFilter,
  statusFilter,
  onScopeFilter,
  onOriginFilter,
  onStatusFilter,
}: {
  t: ReturnType<typeof useT>;
  active: boolean;
  statusChips: readonly StatusChip[];
  scopeFilter: ReadonlySet<'workspace' | 'global'>;
  originFilter: ReadonlySet<string>;
  statusFilter: ReadonlySet<string>;
  onScopeFilter: (next: ReadonlySet<'workspace' | 'global'>) => void;
  onOriginFilter: (next: ReadonlySet<string>) => void;
  onStatusFilter: (next: ReadonlySet<string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    function onDown(event: PointerEvent) {
      if (ref.current?.contains(event.target as Node)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function toggle<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  }

  return (
    <span className="mode-anchor custom-filter-anchor" ref={ref}>
      <button
        type="button"
        className={`btn icon ghost ${active ? 'custom-badged' : ''}`}
        data-testid="custom-filter"
        title={active ? t('custom.filter.activeTitle') : t('custom.filter.title')}
        aria-label={t('custom.filter.title')}
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
      >
        <Filter aria-hidden />
      </button>
      {open && (
        <div className="mode-pop custom-filter-pop" role="menu" aria-label={t('custom.filter.title')}>
          <div className="custom-pop-label">{t('custom.filter.scope')}</div>
          <div className="chips">
            {(['workspace', 'global'] as const).map(value => (
              <button
                key={value}
                type="button"
                className={`custom-chip ${scopeFilter.has(value) ? 'on' : ''}`}
                aria-pressed={scopeFilter.has(value)}
                onClick={() => onScopeFilter(toggle(scopeFilter, value))}
              >
                {t(value === 'workspace' ? 'custom.filter.workspace' : 'custom.filter.global')}
              </button>
            ))}
          </div>
          <div className="custom-pop-label">{t('custom.filter.origin')}</div>
          <div className="chips">
            {ORIGIN_CHIPS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`custom-chip ${originFilter.has(value) ? 'on' : ''}`}
                aria-pressed={originFilter.has(value)}
                onClick={() => onOriginFilter(toggle(originFilter, value))}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="custom-pop-label">{t('custom.filter.status')}</div>
          <div className="chips">
            {statusChips.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`custom-chip ${statusFilter.has(id) ? 'on' : ''}`}
                aria-pressed={statusFilter.has(id)}
                onClick={() => onStatusFilter(toggle(statusFilter, id))}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="custom-pop-rule" />
          <div className="custom-pop-foot">
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => {
                onScopeFilter(new Set());
                onOriginFilter(new Set());
                onStatusFilter(new Set());
              }}
            >
              {t('custom.filter.clearAll')}
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

function PartialNotice({
  result,
  t,
}: {
  result: CustomizationListResult;
  t: ReturnType<typeof useT>;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="custom-notice warn" role="status" data-testid="custom-partial-notice">
      <span className="n-ico"><TriangleAlert aria-hidden /></span>
      <span className="grow">
        {t('custom.notice.partial')}
        {expanded && result.diagnostics.length > 0 && (
          <ul className="custom-diagnostics">
            {result.diagnostics.map((diagnostic, idx) => (
              <li key={idx}><code>{diagnostic.code}</code> {diagnostic.message}</li>
            ))}
          </ul>
        )}
      </span>
      {result.diagnostics.length > 0 && (
        <button type="button" className="btn ghost sm" onClick={() => setExpanded(e => !e)}>
          {t(expanded ? 'custom.notice.hideDiagnostics' : 'custom.notice.viewDiagnostics')}
        </button>
      )}
    </div>
  );
}

function EmptyState({
  icon: EmptyIcon,
  title,
  desc,
  action,
}: {
  icon: LucideIcon;
  title: string;
  desc: string | null;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty custom-empty">
      <span className="e-ico"><EmptyIcon size={24} aria-hidden /></span>
      <div className="e-t">{title}</div>
      {desc && <div className="e-d">{desc}</div>}
      {action}
    </div>
  );
}

function LoadingSkeleton() {
  return (
    <div className="custom-skeleton" data-testid="custom-skeleton" aria-hidden="true">
      <div className="custom-sk" style={{ height: 30, width: 260 }} />
      {[26, 20, 30, 22, 27].map((width, idx) => (
        <div className="custom-sk-row" key={idx}>
          <span className="custom-sk" style={{ width: 12, height: 12, borderRadius: '50%' }} />
          <span className="custom-sk" style={{ height: 11, width: `${width}%` }} />
          <span className="custom-sk" style={{ height: 11, flex: 1 }} />
          <span className="custom-sk" style={{ height: 18, width: 62, borderRadius: 99 }} />
        </div>
      ))}
    </div>
  );
}

function CustomDetail({
  t,
  item,
  status,
  detail,
  loading,
  error,
  observedRelTime,
  chainPosition,
  onClose,
  onRetry,
}: {
  t: ReturnType<typeof useT>;
  item: CustomizationItem | null;
  status: RowStatus | null;
  detail: CustomizationDetailResult | null;
  loading: boolean;
  error: string | null;
  observedRelTime: string | null;
  chainPosition: number | null;
  onClose: () => void;
  onRetry: () => void;
}) {
  const [copied, setCopied] = useState(false);

  // MCP / Hook details are sanitized configuration views and are ALWAYS
  // Copy-only. The VS Code hand-off exists solely for Workspace-scope
  // Skill/Rule entries with an absolute file path (design + issue contract:
  // no in-app editor, no edit affordance for global/user files).
  const vscodePath = item && isWorkspaceScope(item)
    ? item.kind === 'skill'
      ? (isAbsPath(item.skill.entryPath) ? item.skill.entryPath : isAbsPath(item.origin.path) ? item.origin.path : null)
      : item.kind === 'rule'
        ? (isAbsPath(item.origin.path) ? item.origin.path : null)
        : null
    : null;

  function copyText() {
    if (!detail?.text) return;
    try {
      void navigator.clipboard?.writeText(detail.text).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    } catch { /* clipboard blocked */ }
  }

  function openInVsCode() {
    if (!vscodePath) return;
    window.open(`vscode://file/${encodeURI(vscodePath)}`, '_blank', 'noopener');
  }

  const sanitized = item?.kind === 'mcp' || item?.kind === 'hook';
  const metaLine = item ? detailMetaLine(item, chainPosition) : null;

  return (
    <section className="p2 custom-detail" data-testid="custom-detail">
      <div className="p2-head custom-detail-head">
        <h2>{item?.name ?? '…'}</h2>
        {status && <span className={`st ${status.tone}`}><span className="st-dot" />{status.label}</span>}
        <span className="custom-spacer" />
        <button type="button" className="btn icon ghost" title={t('custom.detail.close')} aria-label={t('custom.detail.close')} onClick={onClose}>
          <X aria-hidden />
        </button>
      </div>
      <div className="p2-body custom-detail-body">
        {item && (
          <div className="custom-meta">
            <div>{metaLine}</div>
            <div className="obs">
              {t('custom.detail.observed')
                .replace('{method}', item.discovery.method)
                .replace('{time}', observedRelTime ?? '…')}
            </div>
          </div>
        )}
        {sanitized && <div className="custom-viewlabel">{t('custom.detail.sanitized')}</div>}
        {loading && <div className="custom-sk" style={{ flex: 1, minHeight: 120 }} />}
        {!loading && error && (
          <div className="custom-detail-error" role="alert">
            <span>{t('custom.detail.loadFailed')}</span>
            <span className="custom-error-text">{error}</span>
            <button type="button" className="btn sm" onClick={onRetry}>{t('common.retry')}</button>
          </div>
        )}
        {!loading && !error && detail && (
          <>
            {detail.status === 'unavailable' ? (
              <div className="custom-detail-error" role="alert">
                <span>{t('custom.detail.loadFailed')}</span>
                <span className="custom-error-text">{detail.diagnostics?.[0]?.message ?? ''}</span>
                <button type="button" className="btn sm" onClick={onRetry}>{t('common.retry')}</button>
              </div>
            ) : (
              <pre className={`custom-code ${sanitized ? '' : 'wrap'}`} data-testid="custom-detail-text">{detail.text}</pre>
            )}
            {detail.truncated && <div className="custom-note">{t('custom.detail.truncated')}</div>}
          </>
        )}
      </div>
      <div className="p2-foot custom-detail-foot">
        <button type="button" className="btn xs ghost" disabled={!detail?.text} onClick={copyText}>
          {copied ? <Check size={ICON_SIZE_SMALL} aria-hidden /> : <Copy size={ICON_SIZE_SMALL} aria-hidden />}
          {copied ? t('common.copied') : t('common.copy')}
        </button>
        {vscodePath && (
          <button type="button" className="btn xs ghost" onClick={openInVsCode}>
            <ExternalLink size={ICON_SIZE_SMALL} aria-hidden />
            {t('custom.detail.openVSCode')}
          </button>
        )}
        {sanitized && <span className="custom-note">{t('custom.detail.note.sanitized')}</span>}
      </div>
    </section>
  );
}

/** First meta line of the detail sheet, per kind (design 08/09B/10C/10D). */
function detailMetaLine(item: CustomizationItem, chainPosition: number | null): React.ReactNode {
  const path = item.kind === 'skill'
    ? (item.skill.entryPath ?? item.origin.path)
    : item.origin.path;
  // Facts the provider could not supply are left out, never shown as
  // "unknown" or an empty slot between separators.
  const parts: React.ReactNode[] = [];
  if (item.kind !== 'hook') {
    if (item.origin.kind !== 'unknown') parts.push(item.origin.kind);
    if (path) parts.push(<span className="mono">{path}</span>);
  }
  switch (item.kind) {
    case 'mcp':
      parts.push(`Transport ${item.mcp.transport}`);
      if (item.mcp.toolCount !== undefined) parts.push(`Tools ${item.mcp.toolCount}`);
      break;
    case 'hook':
      parts.push(item.hook.nativeEvent);
      if (item.hook.matcher) parts.push(<>matcher <span className="mono">{item.hook.matcher}</span></>);
      if (item.hook.timeoutMs) parts.push(`${item.hook.timeoutMs} ms`);
      break;
    case 'rule':
      if (item.rule.lineCount !== undefined) parts.push(`${item.rule.lineCount} lines`);
      if (chainPosition !== null) parts.push(`chain position #${chainPosition}`);
      break;
    default:
      break;
  }
  return (
    <>
      <strong>{item.name}</strong>
      {parts.map((part, index) => <span key={index}>{' · '}{part}</span>)}
    </>
  );
}

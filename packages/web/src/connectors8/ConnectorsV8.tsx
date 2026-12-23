import { useEffect, useState, type ReactNode } from 'react';
import {
  Activity, ArrowUpRight, Database, Info, ListChecks, LoaderCircle, MessagesSquare, Monitor,
  MoreHorizontal, MousePointer2, Play, Plug, Plus, RefreshCw, Sparkles, Webhook, X,
} from 'lucide-react';
import type { Session } from '@gian/shared';
import { revokeBotConnector, type BotView } from '../bots/bots-client.js';
import { notifyConnectorsChanged } from '../bots/connector-tokens.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { ago, sessionLogo } from '../botsv8/BotsSidebar.js';
import {
  BUILTIN_ID,
  BROWSER_USE_ID,
  addMcpEntry,
  buildRegistry,
  checkConnectorHealth,
  connectorsApi,
  coverage,
  isMcpOn,
  lastEventAt,
  removeMcpEntry,
  setBrowserUseEnabled,
  setMcpEnabled,
  testConnector,
  updateMcpEntry,
  useInboundBindings,
  useMcpOptOutRevision,
  useBotMcpOptOuts,
  useBrowserUseStatus,
  useMcpRegistry,
  type ConnectorEntry,
  type ConnectorHealth,
  type ConnectorIcon,
  type RegistryRecord,
  type ToolPermissionRow,
} from './connectors-adapter.js';
import { ComputerUsePanel, useComputerUse } from './computer-use-card.js';
import { ListDetailHeaderActions } from '../automations8/settings-frame.js';
import {
  Button, Card, Chip, IconButton, ListDetail, ListRow, Row, Section, Segmented, StatusDot, Switch, cx, type Tone,
} from '../ui/index.js';
import '../styles/connectors-v08.css';

/** Where the connector pages send the owner (wired by the App). */
export interface ConnectorLinks {
  /** An inbound binding's 0.7.7 page (token, rotate, revoke, test event). */
  openBinding: (botId: string, bindingId: string, name: string) => void;
  /** The 0.7.7 issue flow for a new inbound binding on this bot. With a
   *  connector name, the binding joins that connector (C7: bindings group by
   *  name until the Host keeps stable connector IDs, M7.H1). */
  newInbound: (botId: string, connectorName?: string) => void;
}

const ICONS: Record<ConnectorIcon, typeof Plug> = {
  builtin: Sparkles, browser: MousePointer2, computer: Monitor, chat: MessagesSquare, list: ListChecks,
  pulse: Activity, db: Database, webhook: Webhook, plug: Plug,
};

function EntryIcon({ entry, size = 'md' }: { entry: ConnectorEntry; size?: 'md' | 'lg' }) {
  const Icon = ICONS[entry.icon];
  return <span className={`c8-icon ${size}`} aria-hidden><Icon /></span>;
}

const HEALTH_KEY: Record<ConnectorHealth['state'], string> = {
  alive: 'conn8.health.alive', unreachable: 'conn8.health.unreachable', checking: 'conn8.health.checking',
  disabled: 'conn8.health.disabled', unchecked: 'conn8.health.unchecked', reserved: 'conn8.health.reserved',
};

export function HealthPill({ health }: { health: ConnectorHealth }) {
  const t = useT();
  return (
    <span className="pill8 c8-health" data-health={health.state} data-testid="health-pill">
      {health.state === 'checking' && <LoaderCircle aria-hidden className="c8-spin" />}
      {t(HEALTH_KEY[health.state])}
    </span>
  );
}

export function Toggle8({ on, onChange, label, disabled, testId }: {
  on: boolean;
  onChange: (on: boolean) => void;
  label: string;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
            className={`tg8${on ? ' on' : ''}`} data-testid={testId} onClick={() => onChange(!on)}>
      <span />
    </button>
  );
}

/** I3: a registered MCP the adapter can't mount yet is only configured here. */
function isConfiguredOnly(entry: ConnectorEntry): boolean {
  return entry.caps.mcp && !entry.reserved && entry.enabled && !entry.mounted;
}

/** Stands in for the health pill where health can't be probed and nothing is mounted. */
function ConfiguredPill() {
  const t = useT();
  return <span className="pill8 c8-health" data-health="configured" data-testid="configured-pill">{t('conn8.configured')}</span>;
}

function checkedWords(health: ConnectorHealth, t: ReturnType<typeof useT>): string {
  return health.checkedAt ? t('conn8.checked').replace('{ago}', ago(new Date(health.checkedAt).toISOString())) : '';
}

/** P2: store a per-bot opt-out through the adapter; refuse loudly where it can't. */
function useSetOptOut() {
  const t = useT();
  return (entryId: string, botId: string, on: boolean) => {
    void connectorsApi().setOptOut(entryId, botId, on).catch(failure => {
      toast({ kind: 'error', title: t('conn8.optOut.failed'), message: failure instanceof Error ? failure.message : String(failure) });
    });
  };
}

function useRegistry(bots: readonly BotView[] | null, computer?: ReturnType<typeof useComputerUse>['state']) {
  useBotMcpOptOuts(bots ?? []);
  useBrowserUseStatus();
  const records = useMcpRegistry();
  const bindings = useInboundBindings(bots);
  useMcpOptOutRevision();
  return { entries: buildRegistry(records, bots ?? [], bindings, computer), loading: bindings === null };
}

type CatalogFilter = 'all' | 'inbound' | 'mcp' | 'builtin';

const HEALTH_TONE: Record<ConnectorHealth['state'], Tone> = {
  alive: 'success', unreachable: 'danger', checking: 'accent', disabled: 'neutral', unchecked: 'neutral', reserved: 'neutral',
};

/** The health chip on the Settings page (the bot tabs keep `HealthPill`). */
function HealthChip({ health }: { health: ConnectorHealth }) {
  const t = useT();
  return (
    <Chip tone={HEALTH_TONE[health.state]} dot={health.state !== 'checking'} className="c8-health" data-health={health.state} data-testid="health-pill"
          icon={health.state === 'checking' ? <LoaderCircle className="c8-spin" /> : undefined}>
      {t(HEALTH_KEY[health.state])}
    </Chip>
  );
}

function ConfiguredChip() {
  const t = useT();
  return <Chip tone="neutral" className="c8-health" data-health="configured" data-testid="configured-pill">{t('conn8.configured')}</Chip>;
}

/** Capability chips (sentence case, no middots): Built-in, Inbound, MCP. */
function CapChips({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  return (
    <span className="c8-chips">
      {entry.group === 'builtin' && <Chip tone="neutral" data-cap="builtin">{t('conn8.cap.builtin')}</Chip>}
      {entry.caps.inbound && <Chip tone="info" data-cap="inbound">{t('conn8.cap.inbound')}</Chip>}
      {entry.caps.mcp && <Chip tone="accent" data-cap="mcp">{t('conn8.cap.mcp')}</Chip>}
    </span>
  );
}

function computerLabel(entry: ConnectorEntry, t: ReturnType<typeof useT>) {
  if (entry.emergencyStopped) return t('conn8.emergencyStop');
  if (entry.notInstalled) return t('conn8.notInstalled');
  return entry.health.state === 'unchecked' ? 'Unknown' : t(entry.enabled ? 'conn8.enabled' : 'conn8.disabled');
}

function EntryRow({ entry, selected, onSelect }: { entry: ConnectorEntry; selected: boolean; onSelect: () => void }) {
  const t = useT();
  const last = lastEventAt(entry);
  const meta = [
    entry.inbound.length > 0 ? t(entry.inbound.length === 1 ? 'conn8.oneBot' : 'conn8.nBots').replace('{n}', String(entry.inbound.length)) : null,
    entry.caps.mcp ? (entry.health.checkedAt ? ago(new Date(entry.health.checkedAt).toISOString()) : null)
      : last ? t('conn8.lastEvent').replace('{ago}', ago(new Date(last).toISOString())) : null,
  ].filter(Boolean).join(' · ');
  return (
    <ListRow
      className="c8-row"
      selected={selected}
      data-testid={`conn8-row-${entry.id}`}
      leading={<EntryIcon entry={entry} />}
      title={entry.name}
      subtitle={<span className="c8-row-sub"><CapChips entry={entry} />{meta && <span className="c8-meta">· {meta}</span>}</span>}
      trailing={entry.id === 'computer-use'
        ? <Chip dot tone={entry.emergencyStopped ? 'danger' : entry.enabled ? 'success' : 'neutral'}>{computerLabel(entry, t)}</Chip>
        : (entry.caps.mcp || entry.reserved) ? (isConfiguredOnly(entry) ? <ConfiguredChip /> : <HealthChip health={entry.health} />) : undefined}
      onClick={onSelect}
    />
  );
}

function Coverage({ entries, bots, sessions }: { entries: ConnectorEntry[]; bots: readonly BotView[]; sessions: readonly Session[] }) {
  const t = useT();
  const counts = coverage(entries, bots, sessions);
  if (!connectorsApi().capabilities.mount) {
    // I3: say what is true today. Built-in is mounted; registered MCPs are kept here only.
    return (
      <div className="c8-coverage" data-testid="conn8-coverage" data-mounts="none">
        <Plug aria-hidden />
        <span>
          <strong>{t('conn8.coverage.configured.title')}</strong>
          <span>
            {t(counts.configured === 1 ? 'conn8.coverage.configured.one' : 'conn8.coverage.configured.counts')
              .replace('{n}', String(counts.configured))}
          </span>
        </span>
      </div>
    );
  }
  return (
    <div className="c8-coverage" data-testid="conn8-coverage" data-mounts="all">
      <Plug aria-hidden />
      <span>
        <strong>{t('conn8.coverage.title')}</strong>
        <span>
          {t('conn8.coverage.counts')
            .replace('{bots}', String(counts.bots))
            .replace('{sessions}', String(counts.sessions))
            .replace('{mcps}', String(counts.mcps))}
          {counts.optedOut > 0 && <> · <strong>{t('conn8.coverage.optedOut').replace('{n}', String(counts.optedOut))}</strong></>}
        </span>
      </span>
    </div>
  );
}

function HealthSection({ entry, onChanged }: { entry: ConnectorEntry; onChanged: () => void }) {
  const t = useT();
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const caps = connectorsApi().capabilities;
  // Gian Built-in MCP answers locally; registered MCPs need the adapter's probe and test.
  const canCheck = entry.id === BUILTIN_ID || caps.health;
  const canTest = caps.test;
  const health = entry.health;
  const fail = (failure: unknown) => setNote({ ok: false, text: failure instanceof Error ? failure.message : String(failure) });
  const checked = [checkedWords(health, t), health.latencyMs != null ? `${health.latencyMs} ms` : null].filter(Boolean).join(' · ');
  return (
    <Section title={t('conn8.health')} className="c8-section" data-testid="conn8-health" data-health={health.state}>
      <Card>
        <Row
          className="c8-health-row"
          label={<HealthChip health={health} />}
          help={checked || undefined}
          control={(
            <>
              <Button size="sm" icon={<RefreshCw />} data-testid="conn8-check" disabled={busy || !entry.enabled || !canCheck}
                      title={canCheck ? undefined : t('conn8.gate.health')}
                      onClick={() => {
                        setBusy(true);
                        void checkConnectorHealth(entry.id)
                          .then(() => setNote(null), fail)
                          .finally(() => { setBusy(false); onChanged(); });
                      }}>
                {t('conn8.checkHealth')}
              </Button>
              <Button size="sm" icon={<Play />} data-testid="conn8-test" disabled={busy || !entry.enabled || !canTest}
                      title={canTest ? undefined : t('conn8.gate.test')}
                      onClick={() => {
                        setBusy(true);
                        void testConnector(entry.id)
                          .then(result => setNote({ ok: result.ok, text: result.message }), fail)
                          .finally(() => setBusy(false));
                      }}>
                {t('conn8.test')}
              </Button>
            </>
          )}
        />
        {health.state === 'unreachable' && (
          <Row className="c8-diag-row" label={t('conn8.diag.error')}>
            <dl className="c8-diag" data-testid="conn8-diagnostics">
              {health.error && <><dt>{t('conn8.diag.error')}</dt><dd><code>{health.error}</code></dd></>}
              {health.lastAliveAt && <><dt>{t('conn8.diag.lastAlive')}</dt><dd>{ago(new Date(health.lastAliveAt).toISOString())}</dd></>}
              {health.failedChecks != null && <><dt>{t('conn8.diag.failed')}</dt><dd>{health.failedChecks}</dd></>}
              {entry.mcp && <><dt>{t('conn8.diag.transport')}</dt><dd>{entry.mcp.transport}{entry.mcp.url ? ` · ${entry.mcp.url}` : ''}</dd></>}
              <dt>{t('conn8.diag.next')}</dt><dd>{t('conn8.diag.nextSteps')}</dd>
            </dl>
          </Row>
        )}
      </Card>
      {(!canCheck || !canTest) && (
        <p className="a8-gate c8-gate" data-testid="conn8-health-gated">
          <Info aria-hidden />{t(!canCheck ? 'conn8.gate.healthLine' : 'conn8.gate.testLine')}
        </p>
      )}
      {note && <p className={note.ok ? 'c8-ok' : 'a8-error'} role="status" data-testid="conn8-note">{note.text}</p>}
    </Section>
  );
}

function McpCoverageSection({ entry, bots, sessions }: { entry: ConnectorEntry; bots: readonly BotView[]; sessions: readonly Session[] }) {
  const t = useT();
  useMcpOptOutRevision();
  const counts = coverage([entry], bots, sessions);
  const optedOut = counts.activeBots.filter(bot => !isMcpOn(entry.id, bot.id));
  const configuredOnly = !entry.alwaysOn && !entry.mounted;
  const canOptOut = connectorsApi().capabilities.optOuts;
  const setOptOut = useSetOptOut();
  const sessionsShown = counts.coding.slice(0, 6);
  return (
    <Section title={t(configuredOnly ? 'conn8.mcpCoverage.configured' : 'conn8.mcpCoverage')} className="c8-section"
             data-testid="conn8-mcp-coverage" data-mounted={entry.mounted ? 'yes' : 'no'}>
      <p className="c8-lead">{t(entry.alwaysOn ? 'conn8.mcpCoverage.builtin' : configuredOnly
        ? (entry.enabled ? 'conn8.mcpCoverage.configuredLine' : 'conn8.mcpCoverage.disabledLine') : 'conn8.mcpCoverage.line')}</p>
      {(counts.activeBots.length > 0 || sessionsShown.length > 0) && (
        <Card className="c8-agents">
          {counts.activeBots.map(bot => (
            <Row
              key={bot.id}
              className={cx('c8-agent', !isMcpOn(entry.id, bot.id) && 'c8-off')}
              leading={<BotAvatar bot={bot} size={22} />}
              label={bot.name}
              help={t('conn8.localBot')}
              control={entry.alwaysOn
                ? <span className="c8-kind">{t('conn8.alwaysOn')}</span>
                : <Switch checked={isMcpOn(entry.id, bot.id)} disabled={!entry.enabled || !canOptOut} label={`${entry.name} · ${bot.name}`}
                          data-testid={`conn8-optout-${bot.id}`} onCheckedChange={on => setOptOut(entry.id, bot.id, on)} />}
            />
          ))}
          {sessionsShown.map(session => (
            <Row
              key={session.id}
              className="c8-agent"
              leading={<AgentLogo proxy={sessionLogo(session)} size={22} />}
              label={session.name}
              control={<span className="c8-kind">{t('conn8.codingSession')}</span>}
            />
          ))}
        </Card>
      )}
      {!entry.alwaysOn && (
        <p className="a8-note" data-testid="conn8-p2-note"><Info aria-hidden />
          {optedOut.length > 0
            ? t('conn8.p2.some').replace('{bots}', optedOut.map(bot => bot.name).join(', ')).replace('{name}', entry.name)
            : t('conn8.p2.none')}
        </p>
      )}
      {!entry.alwaysOn && !canOptOut && (
        <p className="a8-gate c8-gate" data-testid="conn8-optout-gated"><Info aria-hidden />{t('conn8.gate.optOuts')}</p>
      )}
    </Section>
  );
}

function InboundSection({ entry, bots, links }: { entry: ConnectorEntry; bots: readonly BotView[]; links: ConnectorLinks }) {
  const t = useT();
  const openMenu = useContextMenu();
  const unbound = bots.filter(bot => !entry.inbound.some(link => link.botId === bot.id));
  // Unbind is the real revoke of that bot's binding; the other bots keep theirs.
  const unbind = (link: ConnectorEntry['inbound'][number]) => {
    void confirm({
      title: t('conn8.unbind.title').replace('{bot}', link.botName).replace('{name}', entry.name),
      message: t('conn8.unbind.message'),
      confirmLabel: t('conn8.unbind'),
      danger: true,
    }).then(async accepted => {
      if (!accepted) return;
      try {
        await revokeBotConnector(link.botId, link.bindingId);
        notifyConnectorsChanged();
        toast({ kind: 'success', message: t('conn8.unbind.done').replace('{bot}', link.botName).replace('{name}', entry.name) });
      } catch (failure) {
        toast({ kind: 'error', title: t('conn8.unbind.failed'), message: failure instanceof Error ? failure.message : String(failure) });
      }
    });
  };
  return (
    <Section
      title={t('conn8.v082.inbound.connected')}
      className="c8-section"
      data-testid="conn8-inbound"
      aside={unbound.length > 0 ? (
        <button type="button" className="a8-link" data-testid="conn8-add-bot"
                onClick={event => openMenu(event, () => unbound.map(bot => ({ id: bot.id, label: bot.name, onSelect: () => links.newInbound(bot.id, entry.name) })), event.currentTarget)}>
          <Plus aria-hidden />{t('conn8.inbound.addBot')}
        </button>
      ) : undefined}
    >
      <Card>
        {entry.inbound.length === 0 && <Row className="c8-none" label={t('conn8.inbound.none')} />}
        {entry.inbound.map(link => {
          const bot = bots.find(candidate => candidate.id === link.botId);
          return (
            <div key={link.bindingId} className="ui-row c8-binding" data-testid={`conn8-binding-${link.bindingId}`}>
              <button type="button" className="c8-bound" data-testid={`conn8-bound-${link.bindingId}`}
                      onClick={() => links.openBinding(link.botId, link.bindingId, entry.name)}>
                {bot && <BotAvatar bot={bot} size={22} />}
                <strong>{link.botName}</strong>
                <span className="c8-meta">{link.description ?? ''}</span>
                <Chip tone={link.wake ? 'accent' : 'neutral'} className="c8-wake">{t(link.wake ? 'conn8.wake' : 'conn8.recordOnly')}</Chip>
              </button>
              <IconButton size="sm" className="c8-unbind" data-testid={`conn8-unbind-${link.bindingId}`}
                          label={t('conn8.unbind.label').replace('{bot}', link.botName)} title={t('conn8.unbind')} icon={<X />}
                          onClick={() => unbind(link)} />
            </div>
          );
        })}
      </Card>
    </Section>
  );
}

/** Tools and permissions (PRD §7.4, M7.8): what agents may call. The tool
 *  list comes from the configuration; per-tool permissions need the adapter. */
function PermissionsSection({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  const canRead = connectorsApi().capabilities.permissions;
  const tools = entry.mcp?.tools ?? [];
  const [rows, setRows] = useState<ToolPermissionRow[] | null>(null);
  const toolsKey = tools.join(',');
  useEffect(() => {
    setRows(null);
    if (!canRead) return;
    let live = true;
    void connectorsApi().permissions(entry.id).then(next => { if (live) setRows(next); }, () => { if (live) setRows([]); });
    return () => { live = false; };
  }, [entry.id, toolsKey, canRead]);
  const count = (permission: ToolPermissionRow['permission']) => rows?.filter(row => row.permission === permission).length ?? 0;
  const summary = rows
    ? [
        t(rows.length === 1 ? 'conn8.perm.oneTool' : 'conn8.perm.nTools').replace('{n}', String(rows.length)),
        count('allowed') ? t('conn8.perm.allowedN').replace('{n}', String(count('allowed'))) : null,
        count('asks') ? t('conn8.perm.asksN').replace('{n}', String(count('asks'))) : null,
        count('blocked') ? t('conn8.perm.blockedN').replace('{n}', String(count('blocked'))) : null,
      ].filter(Boolean).join(' · ')
    : tools.length
      ? t(tools.length === 1 ? 'conn8.perm.oneListed' : 'conn8.perm.nListed').replace('{n}', String(tools.length))
      : t('conn8.perm.noneListed');
  return (
    <Section title={t('conn8.perm.title')} className="c8-section" data-testid="conn8-permissions">
      <Card>
        <Row className="c8-perm-summary" label={<span data-testid="conn8-perm-summary">{summary}</span>} />
        {rows?.map(row => (
          <Row key={row.tool} className="c8-perm-row" label={<code>{row.tool}</code>}
               control={<Chip tone={row.permission === 'allowed' ? 'success' : row.permission === 'asks' ? 'warning' : 'danger'} className="c8-perm" data-perm={row.permission}>
                 {t(`conn8.perm.${row.permission}`)}</Chip>} />
        ))}
      </Card>
      {!canRead && <p className="a8-gate c8-gate" data-testid="conn8-perm-gated"><Info aria-hidden />{t('conn8.gate.permissions')}</p>}
    </Section>
  );
}

/** MCP and Inbound configuration: one card of rows (S-17 flattens the old tab card). */
function ConfigSection({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  const [tab, setTab] = useState<'mcp' | 'inbound'>(entry.caps.mcp ? 'mcp' : 'inbound');
  useEffect(() => { setTab(entry.caps.mcp ? 'mcp' : 'inbound'); }, [entry.id, entry.caps.mcp]);
  const both = entry.caps.mcp && entry.caps.inbound;
  const kv = (label: string, value: ReactNode) => <Row key={label} className="c8-kv-row" label={label} control={<span className="c8-kv-value">{value}</span>} />;
  return (
    <Section
      title={t('conn8.v082.config')}
      className="c8-section"
      data-testid="conn8-config"
      aside={both ? (
        <Segmented<'mcp' | 'inbound'> size="sm" role="tablist" label={t('conn8.v082.config')} value={tab} onValueChange={setTab}
                                      options={[{ value: 'mcp', label: t('conn8.config.mcp') }, { value: 'inbound', label: t('conn8.config.inbound') }]} />
      ) : undefined}
    >
      <Card>
        {tab === 'mcp' && entry.mcp && [
          kv(t('conn8.config.transport'), <code>{entry.mcp.transport}</code>),
          entry.mcp.command ? kv(t('conn8.config.command'), <code>{entry.mcp.command}</code>) : null,
          entry.mcp.url ? kv(t('conn8.config.url'), <code>{entry.mcp.url}</code>) : null,
          entry.mcp.envKeys.length > 0 ? kv(t('conn8.config.env'), entry.mcp.envKeys.map(key => <code key={key}>{key}=••••••••</code>)) : null,
          entry.mcp.tools.length > 0 ? kv(t('conn8.config.tools'), entry.mcp.tools.map(tool => <code key={tool}>{tool}</code>)) : null,
        ]}
        {tab === 'inbound' && [
          kv(t('conn8.config.endpoint'), <code>POST /integrations/pa/events</code>),
          kv(t('conn8.config.bindings'), entry.inbound.map(link => <code key={link.bindingId}>{link.botName} · {link.bindingId}</code>)),
          kv(t('conn8.config.token'), t('conn8.config.tokenLine')),
        ]}
      </Card>
    </Section>
  );
}

function EntryDetail({ entry, bots, sessions, links, onChanged, onEdit, computer }: {
  computer: ReturnType<typeof useComputerUse>;
  entry: ConnectorEntry;
  bots: readonly BotView[];
  sessions: readonly Session[];
  links: ConnectorLinks;
  onChanged: () => void;
  /** Edit… (C10) for a registered MCP's configuration. */
  onEdit?: (entryId: string) => void;
}) {
  const t = useT();
  const openMenu = useContextMenu();
  const browserStatus = useBrowserUseStatus();
  const registered = entry.group === 'registered' && entry.caps.mcp;
  const caps = connectorsApi().capabilities;
  const menu = (): ContextMenuEntry[] => [
    ...(entry.caps.mcp && !entry.reserved ? [
      entry.id === BUILTIN_ID || caps.health
        ? { id: 'check', label: t('conn8.checkHealth'), disabled: !entry.enabled, onSelect: () => { void checkConnectorHealth(entry.id).catch(() => undefined).finally(onChanged); } }
        : { id: 'check', label: t('conn8.checkHealth'), disabled: true, hint: t('auto8.unavailable.short'), title: t('conn8.gate.health'), onSelect: () => undefined },
      caps.test
        ? { id: 'test', label: t('conn8.test'), disabled: !entry.enabled, onSelect: () => { void testConnector(entry.id).catch(() => undefined); } }
        : { id: 'test', label: t('conn8.test'), disabled: true, hint: t('auto8.unavailable.short'), title: t('conn8.gate.test'), onSelect: () => undefined },
    ] : []),
    ...(registered ? [
      ...(onEdit ? [{ id: 'edit', label: t('conn8.edit'), onSelect: () => onEdit(entry.id) }] : []),
      { id: 'toggle', label: t(entry.enabled ? 'conn8.disable' : 'conn8.enable'), onSelect: () => setMcpEnabled(entry.id, !entry.enabled) },
    ] : []),
    ...(entry.id === BROWSER_USE_ID ? [{
      id: 'toggle-browser-use',
      label: t(entry.enabled ? 'conn8.disable' : 'conn8.enable'),
      onSelect: () => { void setBrowserUseEnabled(!entry.enabled).catch(() => undefined); },
    }] : []),
    { id: 'copy', label: t('bots8.menu.copyName'), onSelect: () => { void navigator.clipboard?.writeText(entry.name); } },
    ...(registered ? [
      { kind: 'separator' as const, id: 'sep' },
      {
        id: 'delete', label: t('conn8.delete'), danger: true, onSelect: () => {
          void confirm({
            title: t('conn8.delete.title').replace('{name}', entry.name),
            message: t('conn8.delete.message'),
            confirmLabel: t('conn8.delete'),
            danger: true,
          }).then(accepted => { if (accepted) removeMcpEntry(entry.id); });
        },
      },
    ] : []),
  ];
  const status = entry.id === 'computer-use' ? computerLabel(entry, t) : entry.alwaysOn ? t('conn8.alwaysOn') : entry.reserved ? t('conn8.comingSoon')
    : entry.id === BROWSER_USE_ID && browserStatus
      ? `${browserStatus.driver} · ${t(entry.enabled ? 'conn8.enabled' : 'conn8.disabled')}`
      : isConfiguredOnly(entry) ? t('conn8.configuredNotMounted') : t(entry.enabled ? 'conn8.enabled' : 'conn8.disabled');
  const live = !entry.emergencyStopped && entry.enabled && !isConfiguredOnly(entry);
  return (
    <div className="a8-detail c8-detail" data-testid="conn8-detail" data-entry={entry.id}>
      <header className="a8-dh">
        <EntryIcon entry={entry} size="lg" />
        <h2 className="a8-dh-title">{entry.name}</h2>
        <CapChips entry={entry} />
        <span className="c8-status"><StatusDot tone={live ? 'success' : 'neutral'} size="sm" />{status}</span>
        <span className="a8-dh-actions">
          {/* The actions menu: Check health, Test, Edit…, Enable/Disable, Copy name, Delete…. */}
          <IconButton size="sm" label={t('auto8.more')} icon={<MoreHorizontal />} aria-haspopup="menu" data-testid="conn8-title-menu"
                      onClick={event => openMenu(event, menu, event.currentTarget)} />
        </span>
      </header>
      <p className="c8-desc">{entry.description || t(entry.id === BUILTIN_ID ? 'conn8.builtin.desc' : entry.reserved ? 'conn8.reserved.desc' : 'conn8.desc.default')}</p>
      {entry.id === 'computer-use' ? <ComputerUsePanel model={computer} /> : entry.reserved ? null : (
        <>
          {entry.caps.mcp && <HealthSection entry={entry} onChanged={onChanged} />}
          {entry.caps.mcp && <McpCoverageSection entry={entry} bots={bots} sessions={sessions} />}
        </>
      )}
      {entry.id !== 'computer-use' && entry.caps.inbound && <InboundSection entry={entry} bots={bots} links={links} />}
      {entry.id !== 'computer-use' && entry.caps.mcp && !entry.reserved && <PermissionsSection entry={entry} />}
      {entry.id !== 'computer-use' && !entry.reserved && <ConfigSection entry={entry} />}
    </div>
  );
}

/**
 * + Add (mock 6 `--add`, Q10): an MCP server, an Inbound webhook, or both,
 * then a health check right away. No import from other CLIs' configs.
 */
export function AddConnectorDialog({ bots, fixedBot, links, onClose, onAdded, editing, nameLocked }: {
  bots: readonly BotView[];
  fixedBot?: BotView | null;
  links: ConnectorLinks;
  onClose: () => void;
  onAdded?: (id: string) => void;
  /** Edit… (C10, M7.8): the same form over an existing registry record. */
  editing?: RegistryRecord | null;
  /** Inbound bindings match by name (M7.H1): keep the name while any exist. */
  nameLocked?: boolean;
}) {
  const t = useT();
  const [kind, setKind] = useState<'mcp' | 'inbound' | 'both'>('mcp');
  const [name, setName] = useState(editing?.name ?? '');
  const [description, setDescription] = useState(editing?.description ?? '');
  const [transport, setTransport] = useState<'stdio' | 'http'>(editing?.mcp.transport ?? 'stdio');
  const [target, setTarget] = useState(editing ? (editing.mcp.transport === 'stdio' ? editing.mcp.command ?? '' : editing.mcp.url ?? '') : '');
  const [env, setEnv] = useState(editing?.mcp.envKeys.join('\n') ?? '');
  const [botId, setBotId] = useState(fixedBot?.id ?? bots[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const wantsMcp = kind !== 'inbound';
  const wantsInbound = kind !== 'mcp';
  const save = () => {
    if (!name.trim()) { setError(t('conn8.add.nameRequired')); return; }
    if (wantsMcp && !target.trim()) { setError(t(transport === 'stdio' ? 'conn8.add.commandRequired' : 'conn8.add.urlRequired')); return; }
    if (wantsInbound && !botId) { setError(t('conn8.add.botRequired')); return; }
    const envKeys = env.split(/\n|,/).map(line => line.split('=')[0]!.trim()).filter(Boolean);
    if (editing) {
      updateMcpEntry(editing.id, {
        name: nameLocked ? editing.name : name.trim(),
        description: description.trim(),
        mcp: { ...editing.mcp, transport, command: transport === 'stdio' ? target.trim() : undefined, url: transport === 'http' ? target.trim() : undefined, envKeys },
      });
      onClose();
      return;
    }
    if (wantsMcp) {
      const record = addMcpEntry({
        name: name.trim(),
        mcp: {
          transport,
          ...(transport === 'stdio' ? { command: target.trim() } : { url: target.trim() }),
          // Only the names: values stay out of the UI's storage.
          envKeys: env.split(/\n|,/).map(line => line.split('=')[0]!.trim()).filter(Boolean),
          tools: [],
        },
      });
      if (connectorsApi().capabilities.health) void checkConnectorHealth(record.id).catch(() => undefined);
      onAdded?.(record.id);
    }
    if (wantsInbound) links.newInbound(botId, name.trim());
    onClose();
  };
  return (
    <div className="c8-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="c8-dialog" role="dialog" aria-label={editing ? t('conn8.edit.title').replace('{name}', editing.name) : t('conn8.add.title')}
           data-testid={editing ? 'conn8-edit' : 'conn8-add'}>
        <header className="a8-sheet-head">
          <h2>{editing ? t('conn8.edit.title').replace('{name}', editing.name) : t('conn8.add.title')}</h2>
          <button type="button" className="tb-icon" aria-label={t('common.close')} onClick={onClose}><X aria-hidden /></button>
        </header>
        <div className="a8-sheet-body">
          {!editing && <div className="field8">
            <span className="cap8">{t('conn8.add.kind')}</span>
            <div className="seg8" role="radiogroup">
              {(['mcp', 'inbound', 'both'] as const).map(key => (
                <button key={key} type="button" role="radio" aria-checked={kind === key} className={kind === key ? 'on' : ''}
                        data-testid={`conn8-add-kind-${key}`} onClick={() => setKind(key)}>{t(`conn8.add.kind.${key}`)}</button>
              ))}
            </div>
          </div>}
          <label className="field8">
            <span className="cap8">{t('conn8.add.name')}</span>
            <input className="input8" data-testid="conn8-add-name" value={name} placeholder={t('conn8.add.namePlaceholder')}
                   readOnly={!!editing && nameLocked} aria-describedby={editing && nameLocked ? 'conn8-name-locked' : undefined}
                   onChange={event => { setName(event.target.value); setError(null); }} />
            {editing && nameLocked && <span className="hint8" id="conn8-name-locked">{t('conn8.edit.nameLocked')}</span>}
          </label>
          {editing && (
            <label className="field8">
              <span className="cap8">{t('conn8.edit.description')}</span>
              <textarea className="input8" rows={2} data-testid="conn8-edit-description" value={description}
                        onChange={event => setDescription(event.target.value)} />
            </label>
          )}
          {wantsMcp && (
            <>
              <div className="field8">
                <span className="cap8">{t('conn8.config.transport')}</span>
                <div className="seg8 sm" role="radiogroup">
                  {(['stdio', 'http'] as const).map(key => (
                    <button key={key} type="button" role="radio" aria-checked={transport === key} className={transport === key ? 'on' : ''}
                            onClick={() => setTransport(key)}>{key}</button>
                  ))}
                </div>
              </div>
              <label className="field8">
                <span className="cap8">{t(transport === 'stdio' ? 'conn8.config.command' : 'conn8.config.url')}</span>
                <input className="input8 c8-mono" data-testid="conn8-add-target" value={target}
                       placeholder={transport === 'stdio' ? 'linear-mcp --stdio' : 'http://127.0.0.1:7801/mcp'}
                       onChange={event => { setTarget(event.target.value); setError(null); }} />
              </label>
              <label className="field8">
                <span className="cap8">{t('conn8.config.env')}</span>
                <textarea className="input8 c8-mono" rows={2} value={env} placeholder="LINEAR_API_KEY" onChange={event => setEnv(event.target.value)} />
                <span className="hint8">{t('conn8.add.envHint')}</span>
              </label>
            </>
          )}
          {wantsInbound && (
            <label className="field8">
              <span className="cap8">{t('conn8.add.bot')}</span>
              {fixedBot
                ? <span className="a8-fixed"><BotAvatar bot={fixedBot} size={18} />{fixedBot.name}</span>
                : (
                  <select className="input8" data-testid="conn8-add-bot-select" value={botId} onChange={event => setBotId(event.target.value)}>
                    {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                  </select>
                )}
              <span className="hint8">{t('conn8.add.inboundHint')}</span>
            </label>
          )}
          {!editing && <p className="a8-note"><Info aria-hidden />{t(connectorsApi().capabilities.mount ? 'conn8.add.note' : 'conn8.add.noteConfigured')}</p>}
          {error && <p className="a8-error" role="alert" data-testid="conn8-add-error">{error}</p>}
        </div>
        <footer className="a8-sheet-foot">
          <button type="button" className="btn8" onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" className="btn8 primary8" data-testid="conn8-add-save" onClick={save}>{t(editing ? 'conn8.edit.save' : 'conn8.add.save')}</button>
        </footer>
      </div>
    </div>
  );
}

/**
 * Settings › Connectors (v0.8.2 WS-3c; settings-shell.html List-detail
 * variant, mock 6): the shell's title row carries the catalog filter and
 * **Add** (Q10); below it the coverage summary, Built-in and Registered to
 * Gian on the left, the selected connector's sections on the right. No
 * section for agent-discovered MCPs (I3: the registry is the only MCP home).
 */
export function ConnectorsSettingsPage({ bots, sessions, links }: {
  bots: readonly BotView[] | null;
  sessions: readonly Session[];
  links: ConnectorLinks;
}) {
  const t = useT();
  const computer = useComputerUse();
  const { entries, loading } = useRegistry(bots, computer.state);
  const records = useMcpRegistry();
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingRecord = editingId ? records.find(record => record.id === editingId) ?? null : null;
  const [filter, setFilter] = useState<CatalogFilter>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [, setTick] = useState(0);
  const shown = entries.filter(entry => filter === 'all'
    || (filter === 'builtin' ? entry.group === 'builtin' : filter === 'mcp' ? entry.caps.mcp : entry.caps.inbound));
  const firstRegistered = entries.find(entry => entry.group === 'registered');
  const current = entries.find(entry => entry.id === selected) ?? firstRegistered ?? entries[0]!;
  const groups: Array<['builtin' | 'registered', string]> = [['builtin', 'conn8.v082.group.builtin'], ['registered', 'conn8.group.registered']];
  return (
    <div className="a8-page" data-testid="conn8-settings">
      <ListDetailHeaderActions testId="conn8-head">
        <Segmented<CatalogFilter>
          size="sm"
          label={t('conn8.v082.filterLabel')}
          value={filter}
          onValueChange={setFilter}
          testIdPrefix="conn8-filter"
          options={(['all', 'inbound', 'mcp', 'builtin'] as CatalogFilter[]).map(key => ({ value: key, label: t(`conn8.filter.${key}`) }))}
        />
        <Button variant="primary" size="sm" icon={<Plus />} data-testid="conn8-add-button" onClick={() => setAdding(true)}>{t('conn8.add')}</Button>
      </ListDetailHeaderActions>
      <ListDetail
        className="a8-ld"
        listWidth={352}
        listLabel={t('settings8.nav.connectors')}
        list={(
          <>
            <Coverage entries={entries} bots={bots ?? []} sessions={sessions} />
            {groups.map(([group, label]) => {
              const rows = shown.filter(entry => entry.group === group);
              if (rows.length === 0) return null;
              return (
                <section key={group} className="c8-group" data-testid={`conn8-group-${group}`}>
                  <p className="c8-group-hd">{t(label)}</p>
                  {rows.map(entry => <EntryRow key={entry.id} entry={entry} selected={entry.id === current.id} onSelect={() => setSelected(entry.id)} />)}
                </section>
              );
            })}
            {loading && <p className="a8-empty">{t('timer.loading')}</p>}
            {!loading && !entries.some(entry => entry.group === 'registered') && (filter === 'all' || filter === 'mcp' || filter === 'inbound') && (
              <p className="a8-empty" data-testid="conn8-empty">{t('conn8.empty')}</p>
            )}
          </>
        )}
        detail={<EntryDetail computer={computer} entry={current} bots={bots ?? []} sessions={sessions} links={links} onChanged={() => setTick(n => n + 1)} onEdit={setEditingId} />}
      />
      {adding && <AddConnectorDialog bots={bots ?? []} links={links} onClose={() => setAdding(false)} onAdded={setSelected} />}
      {editingRecord && (
        <AddConnectorDialog bots={bots ?? []} links={links} editing={editingRecord} onClose={() => setEditingId(null)}
                            nameLocked={entries.find(entry => entry.id === editingRecord.id)?.caps.inbound ?? false} />
      )}
    </div>
  );
}

/**
 * A bot's Connectors tab (mock 4 `--connectors`): the MCPs mounted on this
 * bot with health and the per-bot opt-out (P2, on by default), the inbound
 * sources that wake it, **Connect…** and a link to Settings.
 */
export function BotConnectorsTab({ bot, bots, links, onOpenSettings }: {
  bot: BotView;
  bots: readonly BotView[];
  links: ConnectorLinks;
  onOpenSettings: () => void;
}) {
  const t = useT();
  const { entries, loading } = useRegistry(bots);
  const openMenu = useContextMenu();
  const [adding, setAdding] = useState(false);
  const canOptOut = connectorsApi().capabilities.optOuts;
  const setOptOut = useSetOptOut();
  const mcps = entries.filter(entry => entry.caps.mcp && !entry.reserved);
  const inbound = entries.flatMap(entry => entry.inbound.filter(link => link.botId === bot.id).map(link => ({ entry, link })));
  const attachable = entries.filter(entry => entry.caps.inbound && !entry.inbound.some(link => link.botId === bot.id));
  const connectMenu = (): ContextMenuEntry[] => [
    { id: 'add', label: t('conn8.bot.connectNew'), onSelect: () => setAdding(true) },
    ...(attachable.length > 0 ? [{ kind: 'separator' as const, id: 'sep' }] : []),
    ...attachable.map(entry => ({ id: entry.id, label: t('conn8.bot.attach').replace('{name}', entry.name), onSelect: () => links.newInbound(bot.id, entry.name) })),
  ];
  return (
    <div className="a8-bot" data-testid="bot-connectors">
      <header className="a8-bot-head">
        <div>
          <h2>{t('conn8.bot.title').replace('{bot}', bot.name)}</h2>
          <p>{t('conn8.bot.line').replace('{bot}', bot.name)}</p>
        </div>
        <button type="button" className="btn8 primary8" data-testid="conn8-connect"
                onClick={event => openMenu(event, connectMenu, event.currentTarget)}>
          <Plus aria-hidden />{t('conn8.bot.connect')}
        </button>
      </header>
      <section className="card8 a8-bot-card" data-testid="conn8-bot-mcp">
        <p className="cap8"><Plug aria-hidden />{t(connectorsApi().capabilities.mount ? 'conn8.bot.mounted' : 'conn8.bot.mcp').replace('{bot}', bot.name)}</p>
        {mcps.map((entry, index) => (
          <div key={entry.id} className={`row8 c8-mount${index > 0 ? ' inset8' : ''}${entry.enabled ? '' : ' c8-off'}`} data-testid={`conn8-mount-${entry.id}`}>
            <EntryIcon entry={entry} />
            <strong>{entry.name}</strong>
            {isConfiguredOnly(entry) ? <ConfiguredPill /> : <HealthPill health={entry.health} />}
            <span className="c8-right">
              {entry.alwaysOn
                ? <span className="c8-kind">{t('conn8.alwaysOn')}</span>
                : entry.enabled
                  ? <Toggle8 on={isMcpOn(entry.id, bot.id)} disabled={!canOptOut} label={`${entry.name} · ${bot.name}`} testId={`conn8-bot-optout-${entry.id}`}
                             onChange={on => setOptOut(entry.id, bot.id, on)} />
                  : <><span className="c8-kind">{t('conn8.disabledForAll')}</span><Toggle8 on={false} disabled label={entry.name} onChange={() => undefined} /></>}
            </span>
          </div>
        ))}
        <p className="a8-note" data-testid="conn8-bot-p2"><Info aria-hidden />
          {t(connectorsApi().capabilities.mount ? 'conn8.bot.p2' : 'conn8.bot.p2Configured').replace(/\{bot\}/g, bot.name)}
        </p>
        {!canOptOut && <p className="a8-gate c8-gate" data-testid="conn8-bot-optout-gated"><Info aria-hidden />{t('conn8.gate.optOuts')}</p>}
      </section>
      <section className="card8 a8-bot-card" data-testid="conn8-bot-inbound">
        <p className="cap8"><Webhook aria-hidden />{t('conn8.bot.wakes').replace('{bot}', bot.name)}</p>
        {loading && <p className="c8-line">{t('timer.loading')}</p>}
        {!loading && inbound.length === 0 && <p className="c8-line" data-testid="conn8-bot-inbound-none">{t('conn8.bot.noInbound').replace('{bot}', bot.name)}</p>}
        {inbound.map(({ entry, link }, index) => (
          <button key={link.bindingId} type="button" className={`row8 c8-bound${index > 0 ? ' inset8' : ''}`} data-testid={`conn8-bot-inbound-${link.bindingId}`}
                  onClick={() => links.openBinding(bot.id, link.bindingId, entry.name)}>
            <Webhook aria-hidden className="c8-row-icon" />
            <strong>{entry.name}</strong>
            <span className="c8-meta">{link.description ?? ''}</span>
            <span className="chip8 c8-wake">{t(link.wake ? 'conn8.wake' : 'conn8.recordOnly')}</span>
          </button>
        ))}
      </section>
      <button type="button" className="link8 a8-settings-link" data-testid="conn8-open-settings" onClick={onOpenSettings}>
        {t('conn8.bot.all')}<ArrowUpRight aria-hidden />
      </button>
      {adding && <AddConnectorDialog bots={bots} fixedBot={bot} links={links} onClose={() => setAdding(false)} />}
    </div>
  );
}

/** The Gear's read-only Connectors & MCP summary (mock 4 `--gear`): every
 *  MCP mounted on the bot with its health and the per-bot opt-out state.
 *  Reads the registry only, no inbound fetches. */
export function BotMcpSummary({ bot }: { bot: BotView }) {
  const t = useT();
  useBotMcpOptOuts([bot]);
  const records = useMcpRegistry();
  useMcpOptOutRevision();
  const mcps = buildRegistry(records, [], null).filter(entry => entry.caps.mcp && !entry.reserved);
  return (
    <ul className="c8-summary" data-testid="gear-mcp-summary">
      {mcps.map(entry => {
        const configuredOnly = isConfiguredOnly(entry);
        const on = !!entry.alwaysOn || (entry.enabled && entry.mounted && isMcpOn(entry.id, bot.id));
        return (
          <li key={entry.id} className={on ? '' : 'c8-off'}>
            <span>{entry.name}</span>
            {configuredOnly ? <ConfiguredPill /> : <HealthPill health={entry.health} />}
            <span className="c8-kind">{t(entry.alwaysOn ? 'conn8.alwaysOn' : !entry.enabled ? 'conn8.disabledForAll' : configuredOnly ? 'conn8.notMounted'
              : on ? 'bots8.gear.on' : 'bots8.gear.off')}</span>
          </li>
        );
      })}
    </ul>
  );
}

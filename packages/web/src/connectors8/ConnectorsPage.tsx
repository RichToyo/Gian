import { useMemo, useState } from 'react';
import { MoreHorizontal, Plug, RotateCcw } from 'lucide-react';
import type { Session } from '@gian/shared';
import { revokeBotConnector, type BotView } from '../bots/bots-client.js';
import { useContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { ListDetailHeaderActions } from '../automations8/settings-frame.js';
import { Button, Chip, IconButton, ListDetail, ListRow, Segmented, StatusDot } from '../ui/index.js';
import { useKeptState } from '../workbench/kept-state.js';
import type { PagePlace } from '../workbench/page-slots.js';
import '../styles/connectors-v08.css';
import { AddConnector } from './AddConnector.js';
import { ComputerUsePanel, useComputerUse } from './computer-use-card.js';
import { CapChips, EntryIcon, HealthChip, agoWords, errorWords, say } from './connector-parts.js';
import {
  BROWSER_USE_ID, COMPUTER_USE_ID, checkConnector, coverage, isMcpOn, refreshRegistry, removeMcpServer, setBrowserUseEnabled,
  setMcpEnabled, testConnector, useBotMcpOptOuts, useBrowserUseStatus, useConnectors, useMcpOptOuts, useMcpRegistry, type ConnectorEntry,
} from './connectors-adapter.js';
import { EditConnector } from './EditConnector.js';
import { InboundSections, lifeWords } from './InboundSections.js';
import { lastEvent, refreshInbound, useInbound, useNow, type Inbound } from './inbound.js';
import { McpSections } from './McpSections.js';

type T = ReturnType<typeof useT>;
type Filter = 'all' | 'inbound' | 'mcp' | 'builtin';
const FILTERS: Filter[] = ['all', 'inbound', 'mcp', 'builtin'];

/** A registered server that no agent can take (connectors-adapter `mounted`). */
const notTaken = (entry: ConnectorEntry) => entry.caps.mcp && entry.enabled && !entry.mounted;
/** Nothing is wrong with it, which would read as if agents had it. */
const idle = ({ health }: ConnectorEntry) => health.state === 'alive' || health.state === 'found' || health.state === 'unchecked';

function computerLabel(entry: ConnectorEntry, t: T) {
  if (entry.emergencyStopped) return t('conn8.emergencyStop');
  if (entry.notInstalled) return t('conn8.notInstalled');
  return t(entry.health.state === 'unchecked' ? 'conn8.health.unchecked' : entry.enabled ? 'conn8.enabled' : 'conn8.disabled');
}

function EntryRow({ entry, now, selected, onSelect }: { entry: ConnectorEntry; now: number; selected: boolean; onSelect: () => void }) {
  const t = useT();
  const event = lastEvent(entry.inbound);
  const meta = [
    entry.inbound.length > 0 ? say(t, entry.inbound.length === 1 ? 'conn8.oneBot' : 'conn8.nBots', { n: entry.inbound.length }) : null,
    entry.caps.inbound ? (event === null ? t('conn8.noEvent') : agoWords(event, now, t)) : null,
  ].filter(Boolean).join(' · ');
  return (
    <ListRow
      className="c8-row" selected={selected} data-testid={`conn8-row-${entry.id}`} leading={<EntryIcon entry={entry} />} title={entry.name}
      subtitle={<span className="c8-row-sub"><CapChips entry={entry} />{meta && <span className="c8-meta">· {meta}</span>}</span>}
      trailing={entry.id === COMPUTER_USE_ID
        ? <Chip dot tone={entry.emergencyStopped ? 'danger' : entry.enabled ? 'success' : 'neutral'}>{computerLabel(entry, t)}</Chip>
        : notTaken(entry) && idle(entry) ? <Chip dot tone="neutral">{t('conn8.notTaken')}</Chip>
          : entry.caps.mcp ? <HealthChip health={entry.health} /> : undefined}
      onClick={onSelect}
    />
  );
}

function Coverage({ entries, bots, sessions }: { entries: ConnectorEntry[]; bots: readonly BotView[]; sessions: readonly Session[] }) {
  const t = useT();
  const counts = coverage(entries, bots, sessions);
  const left = entries.filter(notTaken).length;
  const count = (n: number, one: string, many: string) => say(t, n === 1 ? one : many, { n });
  return (
    <div className="c8-coverage" data-testid="conn8-coverage">
      <Plug aria-hidden />
      <span>
        <strong>{t('conn8.coverage.title')}</strong>
        <span>
          {[count(counts.bots, 'conn8.oneBot', 'conn8.nBots'), count(counts.sessions, 'conn8.oneSession', 'conn8.nSessions'), count(counts.mcps, 'conn8.oneServer', 'conn8.nServers')].join(' · ')}
          {counts.optedOut > 0 && <> · <strong>{say(t, counts.optedOut === 1 ? 'conn8.coverage.optedOut' : 'conn8.coverage.optedOutMany', { n: counts.optedOut })}</strong></>}
        </span>
        {left > 0 && <span data-testid="conn8-coverage-left">{say(t, left === 1 ? 'conn8.coverage.left' : 'conn8.coverage.leftMany', { n: left })}</span>}
      </span>
    </div>
  );
}

type Opened = { what: 'add'; to?: { entry: ConnectorEntry; kind: 'bots' | 'server' } } | { what: 'edit'; entry: ConnectorEntry };

function EntryDetail({ entry, bots, sessions, inbound, marked, computer, onOpen, onOpenBot }: {
  entry: ConnectorEntry; bots: readonly BotView[]; sessions: readonly Session[]; inbound: Inbound; marked: string | null;
  computer: ReturnType<typeof useComputerUse>; onOpen: (dialog: Opened) => void; onOpenBot?: (botId: string) => void;
}) {
  const t = useT();
  const now = useNow();
  const openMenu = useContextMenu();
  const browser = useBrowserUseStatus();
  const { caps, enabled } = entry;
  const registered = entry.group === 'registered';
  const failed = (failure: unknown) => toast({ kind: 'error', title: t('conn8.change.failed'), message: errorWords(failure) });

  const remove = async () => {
    const many = entry.inbound.length;
    if (!await confirm({
      title: say(t, caps.mcp && caps.inbound ? 'conn8.delete.server' : 'conn8.delete.title', { name: entry.name }),
      message: caps.mcp ? t(caps.inbound ? 'conn8.delete.both' : 'conn8.delete.message') : say(t, many === 1 ? 'conn8.delete.events' : 'conn8.delete.eventsMany', { n: many }),
      confirmLabel: t('conn8.delete.do'), danger: true,
    })) return;
    try {
      if (caps.mcp) await removeMcpServer(entry.id);
      else for (const { bot, binding } of entry.inbound) await revokeBotConnector(bot.id, binding.id);
    } catch (failure) { failed(failure); }
    await Promise.all(entry.inbound.map(({ bot }) => refreshInbound(bot.id)));
  };
  const menu = (): ContextMenuEntry[] => [
    ...(caps.mcp ? [{ id: 'check', label: t('conn8.checkHealth'), disabled: registered && !enabled, onSelect: () => void checkConnector(entry.id) }] : []),
    ...(registered ? [
      ...(caps.mcp ? [{ id: 'test', label: t('conn8.test'), disabled: !enabled, onSelect: () => void testConnector(entry.id) }] : []),
      { id: 'edit', label: t('conn8.edit'), onSelect: () => onOpen({ what: 'edit', entry }) },
      ...(caps.mcp ? [{ id: 'toggle', label: t(enabled ? 'conn8.disable' : 'conn8.enable'), onSelect: () => { void setMcpEnabled(entry.id, !enabled).catch(failed); } }]
        : [{ id: 'server', label: t('conn8.addServer'), onSelect: () => onOpen({ what: 'add', to: { entry, kind: 'server' } }) }]),
      ...(caps.inbound ? [] : [{ id: 'bots', label: t('conn8.addEvents'), onSelect: () => onOpen({ what: 'add', to: { entry, kind: 'bots' } }) }]),
    ] : []),
    ...(entry.id === BROWSER_USE_ID ? [{ id: 'toggle-browser-use', label: t(enabled ? 'conn8.disable' : 'conn8.enable'), onSelect: () => { void setBrowserUseEnabled(!enabled).catch(failed); } }] : []),
    { id: 'copy', label: t('bots8.menu.copyName'), onSelect: () => { void navigator.clipboard?.writeText(entry.name).catch(() => undefined); } },
    ...(registered ? [{ kind: 'separator' as const, id: 'sep' }, { id: 'delete', label: t(caps.mcp && caps.inbound ? 'conn8.deleteServer' : 'conn8.delete'), danger: true, onSelect: () => void remove() }] : []),
  ];
  const state = entry.id === COMPUTER_USE_ID ? computerLabel(entry, t) : entry.alwaysOn ? t('conn8.alwaysOn')
    : entry.id === BROWSER_USE_ID && browser ? `${browser.driver} · ${t(enabled ? 'conn8.enabled' : 'conn8.disabled')}`
      : !caps.mcp ? lifeWords(entry.inbound, now, t) : t(notTaken(entry) ? 'conn8.notTaken' : enabled ? 'conn8.enabled' : 'conn8.disabled');
  const on = caps.mcp && enabled && entry.mounted && !entry.emergencyStopped;
  return (
    <div className="a8-detail c8-detail" data-testid="conn8-detail" data-entry={entry.id}>
      <header className="a8-dh c8-dh">
        <EntryIcon entry={entry} size="lg" />
        <h2 className="a8-dh-title">{entry.name}</h2>
        <CapChips entry={entry} />
        <span className="c8-status" data-testid="conn8-status"><StatusDot tone={on ? 'success' : 'neutral'} size="sm" />{state}</span>
        <span className="a8-dh-actions">
          <IconButton size="sm" label={t('auto8.more')} icon={<MoreHorizontal />} aria-haspopup="menu" data-testid="conn8-title-menu"
                      onClick={event => openMenu(event, menu, event.currentTarget)} />
        </span>
      </header>
      {(entry.description || !registered) && <p className="c8-desc">{entry.description || t(`conn8.desc.${entry.id}`)}</p>}
      {entry.id === COMPUTER_USE_ID && <ComputerUsePanel model={computer} />}
      {caps.inbound && (
        <InboundSections entry={entry} bots={bots} inbound={inbound} marked={marked} onOpenBot={onOpenBot}
                         onAddBot={() => onOpen({ what: 'add', to: { entry, kind: 'bots' } })} />
      )}
      {caps.mcp && entry.id !== COMPUTER_USE_ID && <McpSections entry={entry} bots={bots} sessions={sessions} />}
    </div>
  );
}

/**
 * Connectors, in Settings and as the rail's page: Gian's own, and the owner's:
 * what pushes events to bots, and MCP servers. The filter and "+ Add" are on the
 * title row; the list, and beside it the connector that is picked. On the rail's
 * page the list is in the sidebar and what is picked is the page's place. A place
 * can also be one bot's binding (`binding`, `<bot>:<binding>`): that connector
 * opens, with the bot marked.
 */
export function ConnectorsPage({ bots, sessions, place, binding = null, onOpenBot }: {
  bots: readonly BotView[] | null;
  sessions: readonly Session[];
  place?: PagePlace;
  binding?: string | null;
  onOpenBot?: (botId: string) => void;
}) {
  const t = useT();
  const now = useNow();
  const computer = useComputerUse();
  const inbound = useInbound(bots);
  useBotMcpOptOuts(bots ?? []);
  useMcpOptOuts();
  const { at: read, failed } = useMcpRegistry();
  const entries = useConnectors(inbound.links, computer.state);
  const [filter, setFilter] = useState<Filter>('all');
  const [kept, setKept] = useKeptState<string | null>('connectors', null);
  const [dialog, setDialog] = useState<Opened | null>(null);
  const select = (id: string | null, name?: string) => { if (place) place.show(id, name); else setKept(id); };

  const loading = inbound.loading || (read === null && !failed);
  const [boundBot, boundId] = binding ? [binding.split(':')[0]!, binding.split(':').slice(1).join(':')] : [null, null];
  const bound = boundId ? entries.find(entry => entry.inbound.some(link => link.bot.id === boundBot && link.binding.id === boundId)) : undefined;
  const picked = place ? place.id : kept;
  const wanted = bound ?? (boundId ? undefined : entries.find(entry => entry.id === picked));
  // What was asked for may be in the part that is not read yet.
  const waits = loading && !wanted && (!!boundId || !!picked);
  const gone = !!boundId && !bound && !loading;
  const current = wanted ?? (gone || waits ? null : entries.find(entry => entry.group === 'registered') ?? entries[0]!);
  const shown = entries.filter(entry => filter === 'all' || (filter === 'builtin' ? entry.group === 'builtin' : filter === 'mcp' ? entry.caps.mcp : entry.caps.inbound));
  const problems = [
    ...(failed ? [{ key: 'registry', text: say(t, 'conn8.read.servers', { why: failed }), again: () => void refreshRegistry().catch(() => undefined) }] : []),
    ...(inbound.failed.length > 0 ? [{
      key: 'bots', text: say(t, 'conn8.read.bots', { bots: inbound.failed.map(bot => bot.name).join(', ') }),
      again: () => { for (const bot of inbound.failed) void refreshInbound(bot.id); },
    }] : []),
  ];
  return (
    <div className="a8-page" data-testid="conn8-settings">
      <ListDetailHeaderActions testId="conn8-head" add={{ label: t('conn8.add'), name: t('conn8.add.title'), testId: 'conn8-add-button', onClick: () => setDialog({ what: 'add' }) }}>
        <Segmented<Filter> size="sm" label={t('conn8.v082.filterLabel')} value={filter} onValueChange={setFilter} testIdPrefix="conn8-filter"
                           options={FILTERS.map(key => ({ value: key, label: t(`conn8.filter.${key}`) }))} />
      </ListDetailHeaderActions>
      <ListDetail
        className="a8-ld" listWidth={352} listLabel={t('settings8.nav.connectors')}
        list={(
          <>
            <Coverage entries={entries} bots={bots ?? []} sessions={sessions} />
            {problems.map(({ key, text, again }) => (
              <div key={key} className="a8-error c8-failed" role="alert" data-testid={`conn8-read-${key}`}>
                <p>{text}</p><Button size="sm" icon={<RotateCcw />} onClick={again}>{t('conn8.retry')}</Button>
              </div>
            ))}
            {(['builtin', 'registered'] as const).map(group => {
              const rows = shown.filter(entry => entry.group === group);
              return rows.length > 0 && (
                <section key={group} className="c8-group" data-testid={`conn8-group-${group}`}>
                  <p className="c8-group-hd">{t(group === 'builtin' ? 'conn8.v082.group.builtin' : 'conn8.group.registered')}</p>
                  {rows.map(entry => <EntryRow key={entry.id} entry={entry} now={now} selected={entry.id === current?.id} onSelect={() => select(entry.id, entry.name)} />)}
                </section>
              );
            })}
            {loading && <p className="a8-empty">{t('timer.loading')}</p>}
            {!loading && problems.length === 0 && filter !== 'builtin' && !entries.some(entry => entry.group === 'registered') && (
              <p className="a8-empty" data-testid="conn8-empty">{t('conn8.empty')}</p>
            )}
          </>
        )}
        detail={current ? (
          <EntryDetail key={current.id} computer={computer} entry={current} bots={bots ?? []} sessions={sessions} inbound={inbound} marked={bound ? boundId : null}
                       onOpen={setDialog} onOpenBot={onOpenBot} />
        ) : (
          <p className="a8-empty" data-testid={gone ? 'connector-gone' : undefined}>{t(gone ? 'conn8.gone' : 'timer.loading')}</p>
        )}
      />
      {dialog?.what === 'add' && (
        <AddConnector bots={bots ?? []} entries={entries} inbound={inbound} to={dialog.to} onAdded={select} onClose={() => setDialog(null)} />
      )}
      {dialog?.what === 'edit' && <EditConnector entry={dialog.entry} entries={entries} onSaved={select} onClose={() => setDialog(null)} />}
    </div>
  );
}

/** A bot's MCP servers in its settings, to read: how each is and whether the bot
 *  has it. They are switched on the Connectors page. */
export function BotMcpSummary({ bot }: { bot: BotView }) {
  const t = useT();
  const mine = useMemo(() => [bot], [bot]);
  useBotMcpOptOuts(mine);
  useMcpOptOuts();
  const entries = useConnectors(NO_LINKS, useComputerUse().state);
  return (
    <ul className="c8-summary" data-testid="gear-mcp-summary">
      {entries.filter(entry => entry.caps.mcp).map(entry => {
        const on = !!entry.alwaysOn || (entry.enabled && entry.mounted && isMcpOn(entry.id, bot.id));
        return (
          <li key={entry.id} className={on ? '' : 'c8-off'}>
            <span>{entry.name}</span>
            <HealthChip health={entry.health} />
            {/* Whether Gian's own are switched on is known once the Host said so. */}
            {(entry.alwaysOn || entry.health.state !== 'unchecked' || entry.group === 'registered') && (
              <span className="c8-kind">{t(entry.alwaysOn ? 'conn8.alwaysOn' : !entry.enabled ? 'conn8.disabledForAll' : notTaken(entry) ? 'conn8.notTaken'
                : on ? 'bots8.gear.on' : 'bots8.gear.off')}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
const NO_LINKS: never[] = [];

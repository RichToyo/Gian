import { useMemo, useState } from 'react';
import { Bell, Blocks, Bot, Cpu, Plug, RotateCcw, Send, Server, Wrench } from 'lucide-react';
import type { Session } from '@gian/shared';
import { revokeBotConnector, type BotView } from '../bots/bots-client.js';
import { confirm, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, ContentHead, ContentTabs, EmptyLine, ListPage, PageBody, Row, Segmented, SideRow, SideSection, Status, useListPage, useMenuButton, type ContentTab, type ListPageFrame, type MenuEntry } from '../ui/index.js';
import { useKeptState } from '../workbench/kept-state.js';
import type { PagePlace } from '../workbench/page-slots.js';
import { useBotAgentNow, useBotAgentNowName } from '../botsv8/agent-now.js';
import { AddConnector } from './AddConnector.js';
import { useAgentPermissions, useOldSwitches, type AgentPermissions, type OldSwitch } from './agent-permissions.js';
import { AgentOverview, ServerAgents } from './AgentSwitches.js';
import { ComputerUsePanel, useComputerUse } from './computer-use-card.js';
import { EntryIcon, HealthStatus, agoWords, changeWords, say } from './connector-parts.js';
import {
  BROWSER_USE_ID, COMPUTER_USE_ID, checkConnector, coverage, isMcpOn, refreshRegistry, removeMcpServer, setBrowserUseEnabled,
  setMcpEnabled, testConnector, useBotMcpOptOuts, useBrowserUseStatus, useConnectors, useMcpOptOuts, useMcpRegistry, type ConnectorEntry,
} from './connectors-adapter.js';
import { EditConnector } from './EditConnector.js';
import { InboundPart, lifeWords, useNewToken, type InboundTab } from './InboundSections.js';
import { lastEvent, refreshInbound, useInbound, useNow, type Inbound } from './inbound.js';
import { McpPart, useFirstLook, type McpTab } from './McpSections.js';
import { liveLinks } from './connector-ends.js';

type T = ReturnType<typeof useT>;
type Filter = 'all' | 'inbound' | 'mcp' | 'builtin';
const FILTERS: Filter[] = ['all', 'inbound', 'mcp', 'builtin'];

/** The place of the list of agents; no connector has it. */
export const AGENTS_PLACE = ':agents';

/** A registered server that no agent can take (connectors-adapter `mounted`). */
const notTaken = (entry: ConnectorEntry) => entry.caps.mcp && entry.enabled && !entry.mounted;
/** Nothing is wrong with it, which would read as if agents had it. */
const idle = ({ health }: ConnectorEntry) => health.state === 'alive' || health.state === 'found' || health.state === 'unchecked';

function computerLabel(entry: ConnectorEntry, t: T) {
  if (entry.emergencyStopped) return t('conn8.emergencyStop');
  if (entry.installing) return t('conn8.installing');
  if (entry.notInstalled) return t('conn8.notInstalled');
  return t(entry.health.state === 'unchecked' ? 'conn8.health.unchecked' : entry.enabled ? 'conn8.enabled' : 'conn8.disabled');
}

/** What it does, in words. */
const kindWords = ({ group, caps }: ConnectorEntry, t: T): string[] => [
  ...(group === 'builtin' ? [t('conn8.cap.builtin')] : []), ...(caps.inbound ? [t('conn8.cap.inbound')] : []), ...(caps.mcp ? [t('conn8.cap.mcp')] : []),
];

function EntryRow({ entry, now, selected, onSelect }: { entry: ConnectorEntry; now: number; selected: boolean; onSelect: () => void }) {
  const t = useT();
  const event = lastEvent(entry.inbound);
  const live = liveLinks(entry.inbound).length;
  const unused = notTaken(entry) && idle(entry);
  const health = entry.id === COMPUTER_USE_ID ? computerLabel(entry, t) : unused ? t('conn8.notTaken') : entry.caps.mcp ? t(`conn8.health.${entry.health.state}`) : null;
  const more = [
    health, ...kindWords(entry, t),
    entry.inbound.length === 0 ? null : live === 0 ? t('conn8.over') : say(t, live === 1 ? 'conn8.oneBot' : 'conn8.nBots', { n: live }),
    entry.caps.inbound ? (event === null ? t('conn8.noEvent') : agoWords(event, now, t)) : null,
  ].filter(Boolean).join(' · ');
  return (
    <SideRow
      icon={<EntryIcon entry={entry} />} name={entry.name} more={more} current={selected} data-testid={`conn8-row-${entry.id}`} onClick={onSelect}
      end={entry.id === COMPUTER_USE_ID
        ? <Status as="dot" state={entry.emergencyStopped ? 'failed' : entry.enabled ? 'ready' : 'off'}>{health}</Status>
        : unused ? <Status as="dot" state="off">{health}</Status>
          : entry.caps.mcp ? <HealthStatus health={entry.health} as="dot" />
            : live === 0 ? <Status as="dot" state="off">{t('conn8.over')}</Status> : undefined}
    />
  );
}

/** The last words of the list: who gets the servers. */
function Coverage({ entries, bots, sessions, older }: { entries: ConnectorEntry[]; bots: readonly BotView[]; sessions: readonly Session[]; /** The Host has a switch for each bot, not for each agent. */ older: boolean }) {
  const t = useT();
  const counts = coverage(entries, bots, sessions);
  const left = entries.filter(notTaken).length;
  const count = (n: number, one: string, many: string) => say(t, n === 1 ? one : many, { n });
  return (
    <>
      {older && <p className="side-note" data-testid="conn8-coverage">
        {t('conn8.coverage.title')}: {[count(counts.bots, 'conn8.oneBot', 'conn8.nBots'), count(counts.sessions, 'conn8.oneSession', 'conn8.nSessions'), count(counts.mcps, 'conn8.oneServer', 'conn8.nServers')].join(' · ')}
        {counts.optedOut > 0 && <> · {say(t, counts.optedOut === 1 ? 'conn8.coverage.optedOut' : 'conn8.coverage.optedOutMany', { n: counts.optedOut })}</>}
      </p>}
      {left > 0 && <p className="side-note" data-testid="conn8-coverage-left">{say(t, left === 1 ? 'conn8.coverage.left' : 'conn8.coverage.leftMany', { n: left })}</p>}
    </>
  );
}

/** How many agents, and how many switches are off. */
function agentsWords({ agents, servers, isOn }: AgentPermissions, t: T): string {
  const off = agents.reduce((sum, agent) => sum + servers.filter(server => isOn(server.id, agent.id) === false).length, 0);
  return [say(t, agents.length === 1 ? 'conn8.oneAgent' : 'conn8.nAgents', { n: agents.length }), off > 0 ? say(t, 'conn8.nOff', { n: off }) : null].filter(Boolean).join(' · ');
}

type Opened = { what: 'add'; to?: { entry: ConnectorEntry; kind: 'bots' | 'server'; again?: ConnectorEntry['inbound'][number] } } | { what: 'edit'; entry: ConnectorEntry };

export type ConnectorTab = InboundTab | McpTab;

/** The parts of a connector's page: for what sends events, and for an MCP server. */
function partsOf({ id, caps }: ConnectorEntry, t: T): ContentTab<ConnectorTab>[] {
  if (id === COMPUTER_USE_ID) return [];
  const part = (key: ConnectorTab, icon: typeof Bot): ContentTab<ConnectorTab> => ({ key, icon, label: t(`conn8.tab.${key}`), testId: `conn8-tab-${key}` });
  return [
    ...(caps.inbound ? [part('bots', Bot), part('events', Bell), part('send', Send)] : []),
    ...(caps.mcp ? [part('server', Server), part('agents', Blocks), part('tools', Wrench)] : []),
  ];
}

/** One connector, under the same header as a conversation, its parts in the row under it. */
function EntryDetail({ entry, tab, onTab, back, bots, sessions, inbound, marked, computer, permissions, old, onOpen, onOpenBot }: {
  entry: ConnectorEntry; tab: ConnectorTab | null; onTab: (tab: ConnectorTab) => void; back: ListPageFrame['back'];
  bots: readonly BotView[]; sessions: readonly Session[]; inbound: Inbound; marked: string | null;
  computer: ReturnType<typeof useComputerUse>; permissions: AgentPermissions; old: readonly OldSwitch[]; onOpen: (dialog: Opened) => void; onOpenBot?: (botId: string) => void;
}) {
  const t = useT();
  const now = useNow();
  const browser = useBrowserUseStatus();
  const token = useNewToken();
  useFirstLook(entry);
  const { caps, enabled } = entry;
  const live = liveLinks(entry.inbound);
  const registered = entry.group === 'registered';
  const failed = (failure: unknown) => toast({ kind: 'error', title: t('conn8.change.failed'), message: changeWords(failure, t) });

  const remove = async () => {
    const many = live.length;
    if (!await confirm({
      title: say(t, caps.mcp && caps.inbound ? 'conn8.delete.server' : 'conn8.delete.title', { name: entry.name }),
      message: caps.mcp ? t(many > 0 ? 'conn8.delete.both' : 'conn8.delete.message') : many === 0 ? t('conn8.takeOff.message') : say(t, many === 1 ? 'conn8.delete.events' : 'conn8.delete.eventsMany', { n: many }),
      confirmLabel: t('conn8.delete.do'), danger: true,
    })) return;
    try {
      if (caps.mcp) await removeMcpServer(entry.id);
      else for (const { bot, binding } of entry.inbound) await revokeBotConnector(bot.id, binding.id);
    } catch (failure) { failed(failure); }
    await Promise.all(entry.inbound.map(({ bot }) => refreshInbound(bot.id)));
  };
  const menu = useMenuButton((): MenuEntry[] => [
    ...(caps.mcp ? [{ id: 'check', label: t('conn8.checkHealth'), disabled: registered && !enabled, onSelect: () => void checkConnector(entry.id) }] : []),
    ...(registered ? [
      ...(caps.mcp ? [{ id: 'test', label: t('conn8.test'), disabled: !enabled, onSelect: () => void testConnector(entry.id) }] : []),
      ...(caps.mcp || live.length > 0 ? [{ id: 'edit', label: t('conn8.edit'), onSelect: () => onOpen({ what: 'edit', entry }) }] : []),
      ...(caps.mcp ? [{ id: 'toggle', label: t(enabled ? 'conn8.disable' : 'conn8.enable'), onSelect: () => { void setMcpEnabled(entry.id, !enabled).catch(failed); } }]
        : [{ id: 'server', label: t('conn8.addServer'), onSelect: () => onOpen({ what: 'add', to: { entry, kind: 'server' } }) }]),
      ...(caps.inbound ? [] : [{ id: 'bots', label: t('conn8.addEvents'), onSelect: () => onOpen({ what: 'add', to: { entry, kind: 'bots' } }) }]),
    ] : []),
    ...(entry.id === BROWSER_USE_ID ? [{ id: 'toggle-browser-use', label: t(enabled ? 'conn8.disable' : 'conn8.enable'), onSelect: () => { void setBrowserUseEnabled(!enabled).catch(failed); } }] : []),
    { id: 'copy', label: t('bots8.menu.copyName'), onSelect: () => { void navigator.clipboard?.writeText(entry.name).catch(() => undefined); } },
    ...(registered ? [{ kind: 'separator' as const, id: 'sep' }, { id: 'delete', label: t(caps.mcp && caps.inbound ? 'conn8.deleteServer' : 'conn8.delete'), danger: true, onSelect: () => void remove() }] : []),
  ], { label: say(t, 'conn8.menu.label', { name: entry.name }) });
  const state = entry.id === COMPUTER_USE_ID ? computerLabel(entry, t) : entry.alwaysOn ? t('conn8.alwaysOn')
    : entry.id === BROWSER_USE_ID && browser ? `${browser.driver} · ${t(enabled ? 'conn8.enabled' : 'conn8.disabled')}`
      : t(notTaken(entry) ? 'conn8.notTaken' : enabled ? 'conn8.enabled' : 'conn8.disabled');
  const on = caps.mcp && enabled && entry.mounted && !entry.emergencyStopped;
  const parts = partsOf(entry, t);
  const part = parts.find(({ key }) => key === tab)?.key ?? parts[0]?.key;
  const about = entry.description || (registered ? '' : t(`conn8.desc.${entry.id}`));
  return (
    <div className="page-entry" data-testid="conn8-detail" data-entry={entry.id}>
      <ContentHead back={back} mark={<EntryIcon entry={entry} />} title={entry.name} menu={menu} titleTestId="conn8-title-menu">
        {caps.mcp && <Status state={on ? 'ready' : 'off'} as="chip" data-testid="conn8-status">{state}</Status>}
        <span className="content-head-about" data-testid="conn8-about">{[...kindWords(entry, t), ...(caps.inbound ? [...(live.length === 0 ? [t('conn8.over')] : []), lifeWords(entry.inbound, now, t)] : [])].join(' · ')}</span>
      </ContentHead>
      {parts.length > 0 && <ContentTabs label={say(t, 'conn8.tabs.label', { name: entry.name })} active={part!} onSelect={onTab} items={parts} />}
      <PageBody key={part} label={entry.name}>
        {about && part === parts[0]?.key && <p className="ui-page-description conn-about">{about}</p>}
        {entry.id === COMPUTER_USE_ID && <ComputerUsePanel model={computer} agents={permissions.host === 'has-it' && <ServerAgents entry={entry} permissions={permissions} computer={computer.state} old={old} />} />}
        {(part === 'bots' || part === 'events' || part === 'send') && (
          <InboundPart part={part} entry={entry} bots={bots} inbound={inbound} marked={marked} onOpenBot={onOpenBot} onNewToken={link => void token.ask(link)}
                       onAddBot={() => onOpen({ what: 'add', to: { entry, kind: 'bots' } })}
                       onAgain={again => onOpen({ what: 'add', to: { entry, kind: 'bots', again } })} />
        )}
        {(part === 'server' || part === 'agents' || part === 'tools') && <McpPart part={part} entry={entry} bots={bots} sessions={sessions} permissions={permissions} old={old} />}
      </PageBody>
      {token.dialog}
    </div>
  );
}

/**
 * Connectors, in Settings and as the rail's page: Gian's own, and the owner's:
 * what pushes events to bots, and MCP servers. On the rail's page what is picked
 * is the page's place. A place can also be one bot's binding (`binding`,
 * `<bot>:<binding>`): that connector opens at its bots, with the bot marked.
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
  const permissions = useAgentPermissions();
  const old = useOldSwitches(bots ?? [], entries, permissions);
  const hasAgents = permissions.host === 'has-it';
  const [filter, setFilter] = useState<Filter>('all');
  const [kept, setKept] = useKeptState<string | null>('connectors', null);
  const [part, setPart] = useKeptState<{ of: string | null; marked: string | null; tab: ConnectorTab | null }>('connectors:tab', { of: null, marked: null, tab: null });
  const [dialog, setDialog] = useState<Opened | null>(null);
  const select = (id: string | null, name?: string) => { if (place) place.show(id, name); else setKept(id); };

  const loading = inbound.loading || (read === null && !failed);
  const [boundBot, boundId] = binding ? [binding.split(':')[0]!, binding.split(':').slice(1).join(':')] : [null, null];
  const bound = boundId ? entries.find(entry => entry.inbound.some(link => link.bot.id === boundBot && link.binding.id === boundId)) : undefined;
  const picked = place ? place.id : kept;
  const wanted = bound ?? (boundId ? undefined : entries.find(entry => entry.id === picked));
  const onAgents = hasAgents && !boundId && picked === AGENTS_PLACE;
  // What was asked for may be in the part that is not read yet.
  const waits = !wanted && !onAgents && (loading ? !!boundId || !!picked : picked === AGENTS_PLACE && permissions.host === null && !permissions.failed);
  const gone = !!boundId && !bound && !loading;
  const frame = useListPage(!!wanted || waits || gone || onAgents, () => select(null));
  const current = wanted ?? (gone || waits || onAgents || frame.narrow ? null : entries.find(entry => entry.group === 'registered') ?? entries[0]!);
  const marked = bound ? boundId : null;
  const shown = entries.filter(entry => filter === 'all' || (filter === 'builtin' ? entry.group === 'builtin' : filter === 'mcp' ? entry.caps.mcp : entry.caps.inbound));
  const problems = [
    ...(failed ? [{ key: 'registry', text: say(t, 'conn8.read.servers', { why: failed }), again: () => void refreshRegistry().catch(() => undefined) }] : []),
    ...(inbound.failed.length > 0 ? [{
      key: 'bots', text: say(t, 'conn8.read.bots', { bots: inbound.failed.map(bot => bot.name).join(', ') }),
      again: () => { for (const bot of inbound.failed) void refreshInbound(bot.id); },
    }] : []),
  ];
  const list = (
    <>
      {problems.map(({ key, text, again }) => (
        <Alert key={key} small tone="danger" data-testid={`conn8-read-${key}`} action={<Button size="sm" icon={<RotateCcw />} onClick={again}>{t('conn8.retry')}</Button>}>
          {text}
        </Alert>
      ))}
      {hasAgents && filter !== 'inbound' && (
        <SideRow icon={<Cpu aria-hidden />} name={t('conn8.agents')} more={agentsWords(permissions, t)} current={onAgents} data-testid="conn8-row-agents"
                 onClick={() => select(AGENTS_PLACE, t('conn8.agents'))} />
      )}
      {(['builtin', 'registered'] as const).map(group => {
        const rows = shown.filter(entry => entry.group === group);
        return rows.length > 0 && (
          <SideSection key={group} id={`conn8-${group}`} label={t(group === 'builtin' ? 'conn8.v082.group.builtin' : 'conn8.group.registered')} icon={group === 'builtin' ? <Blocks aria-hidden /> : <Plug aria-hidden />} data-testid={`conn8-group-${group}`}>
            {rows.map(entry => <EntryRow key={entry.id} entry={entry} now={now} selected={entry.id === current?.id} onSelect={() => select(entry.id, entry.name)} />)}
          </SideSection>
        );
      })}
      {loading && <p className="side-note">{t('timer.loading')}</p>}
      {!loading && problems.length === 0 && filter !== 'builtin' && !entries.some(entry => entry.group === 'registered') && (
        <p className="side-note" data-testid="conn8-empty">{t('conn8.empty')}</p>
      )}
      <Coverage entries={entries} bots={bots ?? []} sessions={sessions} older={permissions.host === 'older'} />
    </>
  );
  return (
    <>
      <ListPage
        frame={frame}
        testId="conn8-settings"
        title={t('settings8.nav.connectors')}
        add={{ name: t('conn8.add.title'), testId: 'conn8-add-button', onClick: () => setDialog({ what: 'add' }) }}
        head={(
          <Segmented<Filter> size="sm" label={t('conn8.v082.filterLabel')} value={filter} onValueChange={setFilter} testIdPrefix="conn8-filter"
                             options={FILTERS.map(key => ({ value: key, label: t(`conn8.filter.${key}`) }))} />
        )}
        listLabel={t('settings8.nav.connectors')}
        list={list}
      >
        {onAgents ? (
          <div className="page-entry" data-testid="conn8-agents">
            <ContentHead back={frame.back} mark={<Cpu />} title={t('conn8.agents')} />
            <PageBody label={t('conn8.agents')} wide>
              <p className="ui-page-description conn-about">{t('conn8.perm.about')}</p>
              <AgentOverview entries={entries} permissions={permissions} computer={computer.state} old={old} onOpen={entry => select(entry.id, entry.name)} />
            </PageBody>
          </div>
        ) : current ? (
          <EntryDetail key={current.id} computer={computer} permissions={permissions} old={old} entry={current} back={frame.back} marked={marked}
                       tab={part.of === current.id && part.marked === marked ? part.tab : null} onTab={tab => setPart({ of: current.id, marked, tab })}
                       bots={bots ?? []} sessions={sessions} inbound={inbound} onOpen={setDialog} onOpenBot={onOpenBot} />
        ) : (
          <div className="page-entry">
            {frame.back && <ContentHead back={frame.back} title={t('settings8.nav.connectors')} />}
            <PageBody><EmptyLine data-testid={gone ? 'connector-gone' : undefined}>{t(gone ? 'conn8.gone' : 'timer.loading')}</EmptyLine></PageBody>
          </div>
        )}
      </ListPage>
      {dialog?.what === 'add' && (
        <AddConnector bots={bots ?? []} entries={entries} inbound={inbound} to={dialog.to} onAdded={select} onClose={() => setDialog(null)} />
      )}
      {dialog?.what === 'edit' && <EditConnector entry={dialog.entry} entries={entries} onSaved={select} onClose={() => setDialog(null)} />}
    </>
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
  const permissions = useAgentPermissions();
  const old = useOldSwitches(mine, entries, permissions);
  // The Host goes by the agent of the bot's conversation, not by the next one.
  const agent = useBotAgentNow(bot);
  const agentName = useBotAgentNowName(bot) ?? permissions.agents.find(({ id }) => id === agent)?.name;
  const older = permissions.host === 'older';
  return (
    <div role="list" data-testid="gear-mcp-summary">
      {entries.filter(entry => entry.caps.mcp).map(entry => {
        const mayUse = older ? isMcpOn(entry.id, bot.id) : !agent || permissions.isOn(entry.id, agent) !== false;
        const on = !!entry.alwaysOn || (entry.enabled && entry.mounted && mayUse);
        // Whether Gian's own are switched on is known once the Host said so, and whose switches count.
        const known = entry.alwaysOn || ((entry.health.state !== 'unchecked' || entry.group === 'registered') && (!entry.enabled || older || !!permissions.matrix));
        const was = old.some(({ server }) => server === entry.id);
        const offWord = older || !agentName ? t('bots8.gear.off') : say(t, 'conn8.perm.offFor', { agent: agentName });
        return (
          <Row key={entry.id} role="listitem" off={!on} label={entry.name}
               help={was && <span data-testid={`gear-old-switch-${entry.id}`}>{t(agent && permissions.isOn(entry.id, agent) === null ? 'conn8.old.botAddress' : 'conn8.old.bot')}</span>} control={(
            <>
              <HealthStatus health={entry.health} as="word" />
              {known && <span className="ui-row-value">{entry.alwaysOn ? t('conn8.alwaysOn') : !entry.enabled ? t('conn8.disabledForAll') : notTaken(entry) ? t('conn8.notTaken') : on ? t('bots8.gear.on') : offWord}</span>}
            </>
          )} />
        );
      })}
    </div>
  );
}
const NO_LINKS: never[] = [];

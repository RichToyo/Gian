import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { RotateCcw } from 'lucide-react';
import type { UserAgentStatus } from '@gian/shared';
import { loadAgents, peekAgents } from '../api.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, EmptyLine, Row, Section, Switch, tipIfCut } from '../ui/index.js';
import { takesSse, useHostFeatures } from '../utils/host-features.js';
import { oldKey, refreshAgentPermissions, setAgentPermission, tell, toldOf, type AgentPermissions, type OldSwitch } from './agent-permissions.js';
import type { ComputerUseConnector } from './computer-use-api.js';
import { EntryIcon, errorWords, say } from './connector-parts.js';
import { COMPUTER_USE_ID, checkConnector, type ConnectorEntry } from './connectors-adapter.js';

type T = ReturnType<typeof useT>;

/** "A", "A and B", "A, B and C". */
export const listWords = (names: readonly string[], t: T): string => (names.length < 2 ? names[0] ?? ''
  : `${names.slice(0, -1).join(', ')} ${t('conn8.and')} ${names.at(-1)}`);

/** Why nobody has it now, whatever the switches say; null when nothing is known to be wrong. */
export function troubleOf(entry: ConnectorEntry, computer: ComputerUseConnector | null, t: T): string | null {
  if (entry.id === COMPUTER_USE_ID) {
    if (!computer) return null;
    if (entry.emergencyStopped) return t('conn8.emergencyStop');
    if (entry.installing) return t('conn8.installing');
    if (entry.notInstalled) return t('conn8.notInstalled');
    if (!entry.enabled) return t('conn8.perm.off');
    if (!computer.broker_available) return t('conn8.health.unreachable');
    const rights = computer.status?.platform === 'darwin' ? computer.status.permissions : null;
    return rights && (rights.screen_recording !== 'granted' || !rights.accessibility) ? t('conn8.perm.rights') : null;
  }
  if (!entry.enabled) return t('conn8.perm.off');
  if (!entry.mounted) return t('conn8.notTaken');
  return entry.health.state === 'unreachable' || entry.health.state === 'misconfigured' ? t(`conn8.health.${entry.health.state}`) : null;
}

/** The logos, and which agents are off. */
function useAgentFaces(): (id: string) => UserAgentStatus | undefined {
  const [agents, setAgents] = useState<UserAgentStatus[]>(() => peekAgents() ?? []);
  useEffect(() => {
    let here = true;
    void loadAgents().then(found => { if (here) setAgents(found); }, () => undefined);
    return () => { here = false; };
  }, []);
  return id => agents.find(agent => agent.id === id);
}

function Face({ agent, name }: { agent: UserAgentStatus | undefined; name: string }) {
  return <AgentLogo proxy={agent ? agent.proxy ?? agent.pluginId : null} fallback={name} size={20} />;
}

function PermissionSwitch({ server, agent, permissions, idle, describedBy }: {
  server: { id: string; name: string }; agent: { id: string; name: string }; permissions: AgentPermissions;
  /** Nobody has the server now, or the agent is off. */
  idle: boolean;
  describedBy?: string | undefined;
}) {
  const t = useT();
  const on = permissions.isOn(server.id, agent.id) ?? true;
  const flip = (next: boolean) => {
    void setAgentPermission(server.id, agent.id, next).catch(failure => toast({
      kind: 'error', title: say(t, next ? 'conn8.perm.notOn' : 'conn8.perm.notOff', { name: server.name, agent: agent.name }),
      message: errorWords(failure) === 'unknown source_id or agent_id' ? t('conn8.perm.gone') : errorWords(failure),
    }));
  };
  return <Switch checked={on} idle={idle} label={`${server.name} · ${agent.name}`} aria-describedby={describedBy} data-testid={`conn8-perm-${server.id}-${agent.id}`} onCheckedChange={flip} />;
}

/** The list could not be read; what was read before stays under it. */
function ReadFailed({ permissions }: { permissions: AgentPermissions }) {
  const t = useT();
  return permissions.failed && (
    <Alert small tone="danger" data-testid="conn8-perm-failed" action={<Button size="sm" icon={<RotateCcw />} onClick={() => void refreshAgentPermissions()}>{t('conn8.retry')}</Button>}>
      {say(t, 'conn8.perm.unread', { why: permissions.failed })}
    </Alert>
  );
}

/** What was off for a single bot, by server. */
const oldWords = (old: readonly OldSwitch[], t: T): string => [...new Set(old.map(({ server }) => server))].map(server => {
  const mine = old.filter(entry => entry.server === server);
  return say(t, 'conn8.old.line', { name: mine[0]!.name, bots: listWords(mine.map(({ bot }) => bot.name), t) });
}).join(' ');

function OldNote({ old }: { old: readonly OldSwitch[] }) {
  const t = useT();
  // Read here, it needs no note over the app.
  useEffect(() => { if (old.some(entry => !toldOf(entry))) tell(old, 'told'); }, [old]);
  return old.length > 0 && (
    <Alert small tone="warning" data-testid="conn8-old-switches" data-old={old.map(oldKey).join(' ')} title={t('conn8.old.title')}
           action={<Button size="sm" data-testid="conn8-old-done" onClick={() => tell(old, 'done')}>{t('conn8.old.done')}</Button>}>
      {oldWords(old, t)} {t('conn8.old.now')}
    </Alert>
  );
}

const NAME_W = 176;
const SERVER_W = 96;

/** Whether the servers have room beside each other. */
function useRoom(columns: number): [RefObject<HTMLDivElement | null>, boolean] {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Infinity);
  useEffect(() => {
    if (!box.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => { if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width); });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  return [box, width >= NAME_W + columns * SERVER_W];
}

/** A session gets these when it starts, and keeps them (session/external_mcp.go).
 *  A command and Gian's own are asked for each time a tool is used. */
const atAddress = ({ mcp }: ConnectorEntry): boolean => !!mcp && mcp.transport !== 'stdio';

interface Column { id: string; name: string; entry: ConnectorEntry | undefined; trouble: string | null }

/** Every agent with every server. Where there is no room for a table, one agent
 *  under the other. */
export function AgentOverview({ entries, permissions, computer, old, onOpen }: {
  entries: readonly ConnectorEntry[]; permissions: AgentPermissions; computer: ComputerUseConnector | null; old: readonly OldSwitch[];
  onOpen: (entry: ConnectorEntry) => void;
}) {
  const t = useT();
  const id = useId();
  const face = useAgentFaces();
  const { agents, servers, matrix } = permissions;
  const place = (server: string) => { const at = entries.findIndex(entry => entry.id === server); return at < 0 ? entries.length : at; };
  const columns: Column[] = [...servers].sort((a, b) => place(a.id) - place(b.id)).map(server => {
    const entry = entries.find(found => found.id === server.id);
    return { id: server.id, name: entry?.name ?? server.name, entry, trouble: entry ? troubleOf(entry, computer, t) : null };
  });
  useLooks(columns);
  const [box, room] = useRoom(columns.length);
  // What agents have without a switch: Gian’s own tools, and servers at an address.
  const always = entries.filter(entry => entry.caps.mcp && entry.mounted && !servers.some(server => server.id === entry.id));
  const troubleId = (server: string) => `${id}-${server}`;
  const off = (agent: string) => face(agent)?.enabled === false;
  const cellOf = (column: Column, agent: { id: string; name: string }) => (
    <PermissionSwitch server={column} agent={agent} permissions={permissions} idle={column.trouble !== null || off(agent.id)} describedBy={column.trouble ? troubleId(column.id) : undefined} />
  );
  const opener = (column: Column, icon: ReactNode) => (column.entry
    ? <button type="button" className="conn-perm-server" data-testid={`conn8-perm-open-${column.id}`} {...tipIfCut(column.name)} onClick={() => onOpen(column.entry!)}>{icon}<span>{column.name}</span></button>
    : <span className="conn-perm-server">{icon}<span>{column.name}</span></span>);
  return (
    <div ref={box} className="conn-perm-list" data-testid="conn8-agents-overview" data-room={room}>
      <OldNote old={old} />
      <ReadFailed permissions={permissions} />
      {matrix && agents.length === 0 && <EmptyLine data-testid="conn8-perm-none">{t('conn8.perm.noAgents')}</EmptyLine>}
      {!matrix && !permissions.failed && <EmptyLine>{t('timer.loading')}</EmptyLine>}
      {agents.length > 0 && room && (
        <table className="conn-perms" aria-label={t('conn8.agents')}>
          <thead><tr>
            <td />
            {columns.map(column => (
              <th key={column.id} scope="col">
                {opener(column, column.entry && <EntryIcon entry={column.entry} />)}
                {column.trouble && <span id={troubleId(column.id)} className="conn-perm-trouble" data-testid={`conn8-perm-trouble-${column.id}`}>{column.trouble}</span>}
              </th>
            ))}
          </tr></thead>
          <tbody>{agents.map(agent => (
            <tr key={agent.id} data-testid={`conn8-perm-agent-${agent.id}`}>
              <th scope="row"><span className="conn-perm-agent"><Face agent={face(agent.id)} name={agent.name} /><span className="conn-perm-name" {...tipIfCut(agent.name)}>{agent.name}</span>{off(agent.id) && <span className="conn-perm-trouble">{t('conn8.disabled')}</span>}</span></th>
              {columns.map(column => <td key={column.id}>{cellOf(column, agent)}</td>)}
            </tr>
          ))}</tbody>
        </table>
      )}
      {!room && agents.map(agent => (
        <Section key={agent.id} data-testid={`conn8-perm-agent-${agent.id}`} title={<span className="conn-perm-agent"><Face agent={face(agent.id)} name={agent.name} />{agent.name}</span>} aside={off(agent.id) && t('conn8.disabled')}>
          {columns.map(column => (
            <Row key={column.id} inline leading={column.entry && <EntryIcon entry={column.entry} />} label={column.name}
                 help={column.trouble && <span id={`${troubleId(column.id)}-${agent.id}`}>{column.trouble}</span>}
                 control={<PermissionSwitch server={column} agent={agent} permissions={permissions} idle={column.trouble !== null || off(agent.id)} describedBy={column.trouble ? `${troubleId(column.id)}-${agent.id}` : undefined} />} />
          ))}
        </Section>
      ))}
      {agents.length > 0 && columns.some(({ entry }) => entry && atAddress(entry)) && <p className="ui-section-foot" data-testid="conn8-perm-next">{t('conn8.perm.nextAll')}</p>}
      {agents.length > 0 && always.length > 0 && <p className="ui-section-foot" data-testid="conn8-perm-always">{say(t, 'conn8.perm.always', { names: listWords(always.map(entry => entry.name), t) })}</p>}
    </div>
  );
}

/** A command that nobody looked at yet: looking starts nothing. Once each time
 *  the page opens. */
function useLooks(columns: readonly Column[]): void {
  const looked = useRef(new Set<string>());
  const wanted = columns.filter(({ entry }) => entry?.group === 'registered' && entry.enabled && entry.health.state === 'unchecked').map(({ id }) => id).join('\n');
  useEffect(() => {
    for (const server of wanted.split('\n')) {
      if (!server || looked.current.has(server)) continue;
      looked.current.add(server);
      void checkConnector(server);
    }
  }, [wanted]);
}

/** One server's agents, on its own page. */
export function ServerAgents({ entry, permissions, computer, old }: { entry: ConnectorEntry; permissions: AgentPermissions; computer: ComputerUseConnector | null; old: readonly OldSwitch[] }) {
  const t = useT();
  const id = useId();
  const face = useAgentFaces();
  const { agents, servers, matrix } = permissions;
  const sse = takesSse(useHostFeatures());
  const listed = servers.some(server => server.id === entry.id);
  const trouble = troubleOf(entry, computer, t);
  const line = entry.alwaysOn ? t('conn8.agents.always')
    : entry.mcp?.transport === 'sse' && !sse ? t('conn8.agents.noneSse')
      : trouble ? say(t, listed ? 'conn8.perm.idle' : 'conn8.perm.nobody', { why: trouble })
        : !listed ? t('conn8.perm.address') : atAddress(entry) ? `${t('conn8.perm.one')} ${t('conn8.perm.next')}` : t('conn8.perm.one');
  return (
    <Section title={t('conn8.agents')} data-testid="conn8-mcp-coverage" data-mounted={entry.mounted ? 'yes' : 'no'}
             about={(matrix || entry.alwaysOn) && <span id={id} data-testid="conn8-agents-line">{line}</span>}>
      <OldNote old={old.filter(({ server }) => server === entry.id)} />
      {!entry.alwaysOn && <ReadFailed permissions={permissions} />}
      {!matrix && !permissions.failed && !entry.alwaysOn && <EmptyLine>{t('timer.loading')}</EmptyLine>}
      {listed && agents.length === 0 && <EmptyLine data-testid="conn8-perm-none">{t('conn8.perm.noAgents')}</EmptyLine>}
      {listed && agents.map(agent => (
        <Row key={agent.id} inline data-testid={`conn8-perm-agent-${agent.id}`} leading={<Face agent={face(agent.id)} name={agent.name} />} label={agent.name}
             help={face(agent.id)?.enabled === false && t('conn8.disabled')}
             control={<PermissionSwitch server={entry} agent={agent} permissions={permissions} idle={trouble !== null || face(agent.id)?.enabled === false} describedBy={trouble ? id : undefined} />} />
      ))}
    </Section>
  );
}

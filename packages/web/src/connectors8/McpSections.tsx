import { useEffect } from 'react';
import { Play, RefreshCw } from 'lucide-react';
import type { Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';
import { sessionLogo } from '../botsv8/BotsSidebar.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, EmptyLine, Row, Section, Spinner, Status, Switch } from '../ui/index.js';
import type { AgentPermissions, OldSwitch } from './agent-permissions.js';
import { ServerAgents } from './AgentSwitches.js';
import { useTakes } from './AddConnector.js';
import { HealthStatus, ToolNames, agoWords, errorWords, healthReason, say, signIn } from './connector-parts.js';
import {
  checkConnector, coverage, isMcpOn, joinCommand, setMcpOn, testConnector, useMcpOptOuts, useProbe, type ConnectorEntry, type McpConfig,
} from './connectors-adapter.js';
import { headerWords } from './headers.js';
import { useNow } from './inbound.js';

const SESSIONS_SHOWN = 6;

export type McpTab = 'server' | 'agents' | 'tools';

/** A connector as an MCP server: whether it works and how it is set up, who gets
 *  its tools, and what they are. */
export function McpPart({ part, entry, bots, sessions, permissions, old }: {
  part: McpTab; entry: ConnectorEntry; bots: readonly BotView[]; sessions: readonly Session[]; permissions: AgentPermissions; old: readonly OldSwitch[];
}) {
  if (part === 'agents') return permissions.host === 'older' ? <Agents entry={entry} bots={bots} sessions={sessions} /> : <ServerAgents entry={entry} permissions={permissions} computer={null} old={old} />;
  if (part === 'tools') return <Tools entry={entry} />;
  return (
    <>
      <Health entry={entry} />
      {entry.group === 'registered' && entry.mcp && <Configuration entry={entry} mcp={entry.mcp} />}
    </>
  );
}

/** Looking starts nothing, so nobody has to ask for the first look: it comes with
 *  the connector's page, whichever part of it is open. */
export function useFirstLook({ id, group, caps, health, enabled }: ConnectorEntry): void {
  const { failed } = useProbe(id);
  const look = caps.mcp && group === 'registered' && health.state === 'unchecked' && enabled && !failed;
  useEffect(() => { if (look) void checkConnector(id); }, [id, look]);
}

function Health({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  const now = useNow();
  const { running, tested, failed } = useProbe(entry.id);
  const { health, launch, group } = entry;
  const own = group === 'builtin';
  const command = entry.mcp?.transport === 'stdio';
  // That it works doesn't mean agents get it.
  const notYet = entry.mounted ? null : command ? 'conn8.agents.notCommand' : entry.mcp?.transport === 'sse' ? 'conn8.agents.notSse' : null;
  const why = healthReason(health, t, signIn(entry, useTakes().headers));
  const checked = [
    health.checkedAt !== null ? say(t, 'conn8.checked', { ago: agoWords(health.checkedAt, now, t) }) : null,
    health.durationMs !== undefined ? say(t, 'conn8.took', { n: health.durationMs }) : null,
    why && health.lastAliveAt ? say(t, 'conn8.lastAlive', { ago: agoWords(health.lastAliveAt, now, t) }) : null,
  ].filter(Boolean).join(' · ');
  const missing = launch?.missing ?? [];
  return (
    <Section title={t('conn8.health')} data-testid="conn8-health" data-health={health.state}>
      <Row
        label={<HealthStatus health={health} as="word" />} help={checked || undefined}
        control={(
          <>
            <Button size="sm" icon={running === 'check' ? <Spinner inButton /> : <RefreshCw />} data-testid="conn8-check"
                    aria-disabled={!!running || undefined} disabled={!own && !entry.enabled} onClick={() => void checkConnector(entry.id)}>{t(running === 'check' ? 'conn8.checking' : 'conn8.checkHealth')}</Button>
            {!own && (
              <Button size="sm" icon={running === 'test' ? <Spinner inButton /> : <Play />} data-testid="conn8-test"
                      aria-disabled={!!running || undefined} disabled={!entry.enabled} onClick={() => void testConnector(entry.id)}>{t(running === 'test' ? 'conn8.testing' : 'conn8.test')}</Button>
            )}
          </>
        )}
      />
      {(why || failed || tested?.ok || (!running && health.state === 'found')) && (
        <Alert small tone={why || failed ? 'danger' : 'neutral'} role="status" data-testid="conn8-note" data-ok={!why && !failed}>
          {failed ? say(t, 'conn8.askFailed', { why: failed }) : why ?? (tested?.ok ? say(t, tested.tools === 1 ? 'conn8.test.one' : 'conn8.test.many', { n: tested.tools }) : t('conn8.health.foundLine'))}
          {tested?.ok && !why && !failed && notYet && ` ${t(notYet)}`}
        </Alert>
      )}
      {command && (
        <Row label={t('conn8.test.what')} help={t('conn8.test.line')} data-testid="conn8-launch">
          <pre className="ui-code">{launch?.command ? joinCommand(launch.command, entry.mcp?.args) : joinCommand(entry.mcp?.command, entry.mcp?.args)}</pre>
          {missing.length > 0 && <Status state="setup" data-testid="conn8-env-missing">{say(t, missing.length === 1 ? 'conn8.env.missing' : 'conn8.env.missingMany', { names: missing.join(', ') })}</Status>}
        </Row>
      )}
    </Section>
  );
}

/** On a Host without a switch for each agent: one for each bot. */
function Agents({ entry, bots, sessions }: { entry: ConnectorEntry; bots: readonly BotView[]; sessions: readonly Session[] }) {
  const t = useT();
  useMcpOptOuts();
  // The Host runs a command for a bot and a coding session, not for a bot's Workers.
  const command = entry.mcp?.transport === 'stdio';
  const { activeBots, coding, without } = coverage([entry], bots, command ? sessions.filter(session => session.type !== 'subtask') : sessions);
  const optedOut = activeBots.filter(bot => !isMcpOn(entry.id, bot.id));
  const line = entry.alwaysOn ? 'conn8.agents.always' : !entry.enabled ? 'conn8.agents.off' : entry.mounted ? (command ? 'conn8.agents.lineCommand' : 'conn8.agents.line')
    : entry.mcp?.transport === 'sse' ? 'conn8.agents.noneSse' : 'conn8.agents.none';
  const flip = (botId: string, on: boolean) => {
    void setMcpOn(entry.id, botId, on).catch(failure => toast({ kind: 'error', title: t('conn8.optOut.failed'), message: errorWords(failure) }));
  };
  const shown = entry.enabled && entry.mounted;
  return (
    <Section title={t('conn8.agents')} data-testid="conn8-mcp-coverage" data-mounted={entry.mounted ? 'yes' : 'no'} about={<span data-testid="conn8-agents-line">{t(line)}{shown && without.length > 0 && ` ${say(t, 'conn8.agents.without', { agents: without.join(', ') })}`}</span>}
             foot={shown && !entry.alwaysOn && (
               <span data-testid="conn8-p2-note">{optedOut.length > 0 ? say(t, 'conn8.p2.some', { bots: optedOut.map(bot => bot.name).join(', '), name: entry.name }) : t('conn8.p2.none')}</span>
             )}>
      {shown && activeBots.map(bot => {
        const on = isMcpOn(entry.id, bot.id);
        return (
          <Row
            key={bot.id} off={!on} inline leading={<span aria-hidden><BotAvatar bot={bot} size={20} /></span>} label={bot.name}
            control={entry.alwaysOn ? <span className="ui-row-value">{t('conn8.alwaysOn')}</span>
              : <Switch checked={on} label={`${entry.name} · ${bot.name}`} data-testid={`conn8-optout-${bot.id}`} onCheckedChange={next => flip(bot.id, next)} />}
          />
        );
      })}
      {shown && coding.slice(0, SESSIONS_SHOWN).map(session => (
        <Row key={session.id} inline leading={<AgentLogo proxy={sessionLogo(session)} size={20} />} label={session.name}
             control={<span className="ui-row-value">{t('conn8.codingSession')}</span>} />
      ))}
      {shown && coding.length > SESSIONS_SHOWN && <Row off label={say(t, 'conn8.agents.more', { n: coding.length - SESSIONS_SHOWN })} />}
    </Section>
  );
}

/** What agents may call: only what the server itself listed. */
function Tools({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  const { tools } = entry;
  return (
    <Section title={tools ? say(t, 'conn8.tools.n', { n: tools.length }) : t('conn8.tools')} data-testid="conn8-tools">
      {!tools || tools.length === 0 ? <EmptyLine>{t(!tools ? (entry.group === 'builtin' ? 'conn8.tools.unknownOwn' : 'conn8.tools.unknown') : 'conn8.tools.none')}</EmptyLine>
        : tools.some(tool => tool.description) ? tools.map(tool => <Row key={tool.name} label={<code className="mono">{tool.name}</code>} help={tool.description} />)
          : <ToolNames names={tools.map(tool => tool.name)} />}
    </Section>
  );
}

function Configuration({ entry, mcp }: { entry: ConnectorEntry; mcp: McpConfig }) {
  const t = useT();
  const command = mcp.transport === 'stdio';
  const said = (key: string) => (entry.launch ? ` (${t(entry.launch.missing.includes(key) ? 'conn8.env.notSet' : 'conn8.env.set')})` : '');
  const vars = [
    ...Object.entries(mcp.env ?? {}).map(([key, value]) => [`${key}=${value}`, '']),
    ...(mcp.secretKeys ?? []).map(key => [key, ` (${t('conn8.env.secret')})`]),
    ...mcp.envKeys.map(key => [key, said(key)]),
  ];
  const headers = [...headerWords(mcp.headers).map(line => [line, '']), ...(mcp.secretHeaders ?? []).map(name => [name, ` (${t('conn8.env.secret')})`])];
  const list = (words: string[][]) => words.map(([name, state], index) => <span key={name}>{index > 0 && ' · '}<code className="mono">{name}</code>{state}</span>);
  return (
    <Section title={t('conn8.config')} data-testid="conn8-config">
      <Row inline label={t('conn8.config.transport')} control={<span className="ui-row-value">{t(`conn8.transport.${mcp.transport}`)}</span>} />
      <Row label={t(command ? 'conn8.config.command' : 'conn8.config.url')} help={<code className="mono">{command ? joinCommand(mcp.command, mcp.args) : mcp.url}</code>} />
      {mcp.cwd && <Row label={t('conn8.config.cwd')} help={<code className="mono">{mcp.cwd}</code>} />}
      {vars.length > 0 && <Row label={t('conn8.config.env')} help={list(vars)} />}
      {headers.length > 0 && <Row label={t('conn8.config.headers')} help={list(headers)} data-testid="conn8-config-headers" />}
    </Section>
  );
}

import { useEffect } from 'react';
import { LoaderCircle, Play, RefreshCw } from 'lucide-react';
import type { Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';
import { sessionLogo } from '../botsv8/BotsSidebar.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, Card, Row, Section, Switch, cx } from '../ui/index.js';
import { HealthChip, agoWords, errorWords, healthReason, say } from './connector-parts.js';
import {
  checkConnector, coverage, isMcpOn, joinCommand, setMcpOn, testConnector, useMcpOptOuts, useProbe, type ConnectorEntry, type McpConfig,
} from './connectors-adapter.js';
import { useNow } from './inbound.js';

const SESSIONS_SHOWN = 6;

/** Everything about a connector as an MCP server: whether it works, who gets
 *  its tools, what they are, and how it is set up. */
export function McpSections({ entry, bots, sessions }: { entry: ConnectorEntry; bots: readonly BotView[]; sessions: readonly Session[] }) {
  return (
    <>
      <Health entry={entry} />
      <Agents entry={entry} bots={bots} sessions={sessions} />
      <Tools entry={entry} />
      {entry.group === 'registered' && entry.mcp && <Configuration entry={entry} mcp={entry.mcp} />}
    </>
  );
}

function Health({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  const now = useNow();
  const { running, tested, failed } = useProbe(entry.id);
  const { health, launch, group } = entry;
  const own = group === 'builtin';
  const command = entry.mcp?.transport === 'stdio';
  // That it works doesn't mean agents get it.
  const notYet = command ? 'conn8.agents.notCommand' : entry.mcp?.transport === 'sse' ? 'conn8.agents.notSse' : null;
  // Looking starts nothing, so nobody has to ask for the first look.
  const look = !own && health.state === 'unchecked' && entry.enabled && !failed;
  useEffect(() => { if (look) void checkConnector(entry.id); }, [entry.id, look]);
  const why = healthReason(health, t);
  const checked = [
    health.checkedAt !== null ? say(t, 'conn8.checked', { ago: agoWords(health.checkedAt, now, t) }) : null,
    health.durationMs !== undefined ? say(t, 'conn8.took', { n: health.durationMs }) : null,
    why && health.lastAliveAt ? say(t, 'conn8.lastAlive', { ago: agoWords(health.lastAliveAt, now, t) }) : null,
  ].filter(Boolean).join(' · ');
  const missing = launch?.missing ?? [];
  return (
    <Section title={t('conn8.health')} className="c8-section" data-testid="conn8-health" data-health={health.state}>
      <Card>
        <Row
          className="c8-health-row" label={<HealthChip health={health} />} help={checked || undefined}
          control={(
            <>
              <Button size="sm" icon={running === 'check' ? <LoaderCircle className="c8-spin" /> : <RefreshCw />} data-testid="conn8-check"
                      aria-disabled={!!running || undefined} disabled={!own && !entry.enabled} onClick={() => void checkConnector(entry.id)}>{t(running === 'check' ? 'conn8.checking' : 'conn8.checkHealth')}</Button>
              {!own && (
                <Button size="sm" icon={running === 'test' ? <LoaderCircle className="c8-spin" /> : <Play />} data-testid="conn8-test"
                        aria-disabled={!!running || undefined} disabled={!entry.enabled} onClick={() => void testConnector(entry.id)}>{t(running === 'test' ? 'conn8.testing' : 'conn8.test')}</Button>
              )}
            </>
          )}
        />
        {(why || failed || tested?.ok || (!running && health.state === 'found')) && (
          <div className="c8-verdict" role="status" data-testid="conn8-note" data-ok={!why && !failed}>
            {failed ? say(t, 'conn8.askFailed', { why: failed }) : why ?? (tested?.ok ? say(t, tested.tools === 1 ? 'conn8.test.one' : 'conn8.test.many', { n: tested.tools }) : t('conn8.health.foundLine'))}
            {tested?.ok && !why && !failed && notYet && ` ${t(notYet)}`}
          </div>
        )}
        {command && (
          <div className="c8-launch" data-testid="conn8-launch">
            <p>{t('conn8.test.line')}</p>
            <code>{launch?.command ? joinCommand(launch.command, entry.mcp?.args) : joinCommand(entry.mcp?.command, entry.mcp?.args)}</code>
            {missing.length > 0 && <p className="c8-near" data-testid="conn8-env-missing">{say(t, missing.length === 1 ? 'conn8.env.missing' : 'conn8.env.missingMany', { names: missing.join(', ') })}</p>}
          </div>
        )}
      </Card>
    </Section>
  );
}

function Agents({ entry, bots, sessions }: { entry: ConnectorEntry; bots: readonly BotView[]; sessions: readonly Session[] }) {
  const t = useT();
  useMcpOptOuts();
  const { activeBots, coding } = coverage([entry], bots, sessions);
  const optedOut = activeBots.filter(bot => !isMcpOn(entry.id, bot.id));
  const line = entry.alwaysOn ? 'conn8.agents.always' : !entry.enabled ? 'conn8.agents.off' : entry.mounted ? 'conn8.agents.line'
    : entry.mcp?.transport === 'sse' ? 'conn8.agents.noneSse' : 'conn8.agents.none';
  const flip = (botId: string, on: boolean) => {
    void setMcpOn(entry.id, botId, on).catch(failure => toast({ kind: 'error', title: t('conn8.optOut.failed'), message: errorWords(failure) }));
  };
  const shown = entry.enabled && entry.mounted;
  return (
    <Section title={t('conn8.agents')} className="c8-section" data-testid="conn8-mcp-coverage" data-mounted={entry.mounted ? 'yes' : 'no'}>
      <p className="c8-lead" data-testid="conn8-agents-line">{t(line)}</p>
      {shown && activeBots.length + coding.length > 0 && (
        <Card>
          {activeBots.map(bot => {
            const on = isMcpOn(entry.id, bot.id);
            return (
              <Row
                key={bot.id} className={cx('c8-agent', !on && 'c8-off')} leading={<span className="c8-face" aria-hidden><BotAvatar bot={bot} size={22} /></span>} label={bot.name}
                control={entry.alwaysOn ? <span className="c8-kind">{t('conn8.alwaysOn')}</span>
                  : <Switch checked={on} label={`${entry.name} · ${bot.name}`} data-testid={`conn8-optout-${bot.id}`} onCheckedChange={next => flip(bot.id, next)} />}
              />
            );
          })}
          {coding.slice(0, SESSIONS_SHOWN).map(session => (
            <Row key={session.id} className="c8-agent" leading={<AgentLogo proxy={sessionLogo(session)} size={22} />} label={session.name}
                 control={<span className="c8-kind">{t('conn8.codingSession')}</span>} />
          ))}
          {coding.length > SESSIONS_SHOWN && <Row className="c8-agent c8-more" label={say(t, 'conn8.agents.more', { n: coding.length - SESSIONS_SHOWN })} />}
        </Card>
      )}
      {shown && !entry.alwaysOn && (
        <p className="c8-lead c8-foot" data-testid="conn8-p2-note">
          {optedOut.length > 0 ? say(t, 'conn8.p2.some', { bots: optedOut.map(bot => bot.name).join(', '), name: entry.name }) : t('conn8.p2.none')}
        </p>
      )}
    </Section>
  );
}

/** What agents may call: only what the server itself listed. */
function Tools({ entry }: { entry: ConnectorEntry }) {
  const t = useT();
  const { tools } = entry;
  const described = tools?.some(tool => tool.description);
  return (
    <Section title={tools ? say(t, 'conn8.tools.n', { n: tools.length }) : t('conn8.tools')} className="c8-section" data-testid="conn8-tools">
      <Card variant={described ? 'rows' : 'padded'}>
        {!tools || tools.length === 0 ? <p className="c8-quiet">{t(!tools ? (entry.group === 'builtin' ? 'conn8.tools.unknownOwn' : 'conn8.tools.unknown') : 'conn8.tools.none')}</p>
          : described ? tools.map(tool => <Row key={tool.name} className="c8-tool" label={<code>{tool.name}</code>} help={tool.description} />)
            : <div className="c8-tools">{tools.map(tool => <code key={tool.name}>{tool.name}</code>)}</div>}
      </Card>
    </Section>
  );
}

function Configuration({ entry, mcp }: { entry: ConnectorEntry; mcp: McpConfig }) {
  const t = useT();
  const command = mcp.transport === 'stdio';
  const line = (label: string, value: React.ReactNode) => <Row className="c8-kv-row" label={t(label)} control={<span className="c8-kv-value">{value}</span>} />;
  return (
    <Section title={t('conn8.config')} className="c8-section" data-testid="conn8-config">
      <Card>
        {line('conn8.config.transport', t(`conn8.transport.${mcp.transport}`))}
        {command ? line('conn8.config.command', <code>{joinCommand(mcp.command, mcp.args)}</code>) : line('conn8.config.url', <code>{mcp.url}</code>)}
        {mcp.envKeys.length > 0 && line('conn8.config.env', mcp.envKeys.map(key => (
          <span key={key} className="c8-env"><code>{key}</code>{entry.launch && t(entry.launch.missing.includes(key) ? 'conn8.env.notSet' : 'conn8.env.set')}</span>
        )))}
      </Card>
    </Section>
  );
}

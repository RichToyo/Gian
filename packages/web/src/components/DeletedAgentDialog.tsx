import { useMemo } from 'react';
import { resolvePluginIdInput, type Session, type UserAgentStatus } from '@gian/shared';
import { AgentLogo } from './AgentLogo.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, Dialog, EmptyLine, PickList, PickRow } from '../ui/index.js';

export function sameProxyAgents(
  session: Pick<Session, 'executor' | 'proxy_plugin_id'>,
  agents: UserAgentStatus[],
): UserAgentStatus[] {
  const pluginId = resolvePluginIdInput(session.proxy_plugin_id ?? session.executor)
    ?? session.proxy_plugin_id
    ?? session.executor;
  return agents.filter(agent => agent.pluginId === pluginId);
}

export function DeletedAgentDialog({
  session,
  agents,
  busy,
  sessionBusy,
  error,
  onSelect,
  onOpenAgents,
  onLater,
}: {
  session: Session;
  agents: UserAgentStatus[];
  busy: boolean;
  sessionBusy: boolean;
  error: string;
  onSelect: (agentId: string) => void;
  onOpenAgents?: () => void;
  onLater: () => void;
}) {
  const t = useT();
  const candidates = useMemo(() => sameProxyAgents(session, agents), [agents, session]);
  const proxyName = resolvePluginIdInput(session.proxy_plugin_id ?? session.executor)
    ?? session.proxy_plugin_id
    ?? session.executor;

  return (
    <Dialog
      role="alertdialog"
      title={t('session.agentDeleted.title')}
      description={t('session.agentDeleted.description')
        .replace('{name}', session.agent_name ?? session.agent_id ?? '')
        .replace('{proxy}', proxyName)}
      busy={busy}
      error={error}
      onClose={onLater}
      data-testid="deleted-agent-overlay"
      footer={(
        <>
          <Button onClick={onLater}>{t('session.agentDeleted.later')}</Button>
          {candidates.length === 0 && onOpenAgents && (
            <Button variant="primary" onClick={onOpenAgents}>{t('session.agentDeleted.openAgents')}</Button>
          )}
        </>
      )}
    >
      {candidates.length > 0 ? (
        <PickList data-testid="deleted-agent-list">
          {candidates.map((agent, index) => (
            <PickRow
              key={agent.id}
              icon={<AgentLogo proxy={agent.proxy} fallback={agent.name} size={28} />}
              name={agent.name}
              sub={<span className="mono">{agent.home?.path ?? proxyName}</span>}
              disabled={sessionBusy}
              {...(index === 0 && { 'data-autofocus': true })}
              data-testid={`deleted-agent-option-${agent.id}`}
              onClick={() => onSelect(agent.id)}
            />
          ))}
        </PickList>
      ) : (
        <EmptyLine data-testid="deleted-agent-empty">
          {t('session.agentDeleted.empty').replace('{proxy}', proxyName)}
        </EmptyLine>
      )}
      {sessionBusy && <Alert tone="warning" small>{t('session.agentDeleted.busy')}</Alert>}
    </Dialog>
  );
}

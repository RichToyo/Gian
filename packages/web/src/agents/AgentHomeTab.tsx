import { useState } from 'react';
import { FolderOpen, LogIn } from 'lucide-react';
import { CopyButton } from '@gian/chat-ui';
import type { UserAgentStatus } from '@gian/shared';
import { executorIdForPluginId } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { usePendingOperations } from '../operations/use-operations.js';
import { Button, Row, Section } from '../ui/index.js';

function dshOfficialWebCommand(agent: UserAgentStatus): string | null {
  const path = agent.cli.path;
  const home = agent.home?.path;
  if (!path || !home) return null;
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = /\.[cm]?js$/i.test(path) ? `node ${quote(path)}` : quote(path);
  return `DSH_HOME=${quote(home)} ${command} --profile web`;
}

/**
 * The Home & login tab (agents-page.md §3): the HOME this Agent signs in
 * with, Change…, Log in, and the provider's notes. Moved here from
 * AgentDetailPanel; test ids kept.
 */
export function AgentHomeTab({ agent, onChangeHome, onLogin }: {
  agent: UserAgentStatus;
  /** Native HOME picker + patch, wired by the view. */
  onChangeHome?: () => Promise<void>;
  onLogin?: () => void;
}) {
  const t = useT();
  const busy = usePendingOperations(agentIdEntityKey(agent.id)).length > 0;
  const [changing, setChanging] = useState(false);
  const executorId = executorIdForPluginId(agent.pluginId);
  const external = agent.home === null;
  const webCommand = executorId === 'dsh' ? dshOfficialWebCommand(agent) : null;

  async function change(): Promise<void> {
    setChanging(true);
    try {
      await onChangeHome?.();
    } finally {
      setChanging(false);
    }
  }

  return (
    <Section title={t('agents.tab.home')}>
      {external ? (
        <Row label={t('agents.home.state')} help={t('agents.home.externalHelp')} />
      ) : (
        <Row
          label="HOME"
          help={t('agents.home.help')}
          control={onChangeHome && (
            <Button size="sm" icon={<FolderOpen />} data-testid="agent-home-change" disabled={busy || changing} onClick={() => { void change(); }}>
              {t('agents.detail.changeHome')}
            </Button>
          )}
        >
          <span className="mono agent-path-text" data-testid="agent-home-path">{agent.home?.path ?? '—'}</span>
        </Row>
      )}
      {onLogin && (
        <Row
          label={t('agents.home.login')}
          help={t('agents.home.loginHelp')}
          control={(
            <Button size="sm" icon={<LogIn />} data-testid="agent-login" disabled={busy || !agent.home?.path || !agent.cli.path} onClick={onLogin}>
              {t('agents.detail.login')}
            </Button>
          )}
        />
      )}
      {executorId === 'dsh' && (
        <Row label={t('agents.detail.dshLoginHelp')} data-testid={webCommand ? 'dsh-official-web-command' : undefined}
             control={webCommand && <CopyButton text={webCommand} title={t('common.copy')} className="ui-ibtn" />}>
          {webCommand && <code className="mono agent-path-text">{webCommand}</code>}
        </Row>
      )}
      {executorId === 'zcode' && <p className="ui-section-foot">{t('agents.detail.zcodeHomeHelp')}</p>}
    </Section>
  );
}

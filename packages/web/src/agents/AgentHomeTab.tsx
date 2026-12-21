import { useState } from 'react';
import { FolderOpen, LogIn } from 'lucide-react';
import { CopyButton } from '@gian/chat-ui';
import type { UserAgentStatus } from '@gian/shared';
import { executorIdForPluginId } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { usePendingOperations } from '../operations/use-operations.js';
import { Button, Card, Row } from '../ui/index.js';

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
    <div className="agp-tabbody" data-testid="agent-home-tab">
      <Card>
        {external ? (
          <Row label={t('agents.home.state')} help={t('agents.home.externalHelp')} />
        ) : (
          <Row
            label="HOME"
            help={t('agents.home.help')}
            control={onChangeHome && (
              <Button size="sm" variant="secondary" icon={<FolderOpen />} data-testid="agent-home-change"
                      disabled={busy || changing} onClick={() => { void change(); }}>
                {t('agents.detail.changeHome')}
              </Button>
            )}
          >
            <span className="agp-mono agp-path" data-testid="agent-home-path">{agent.home?.path ?? '—'}</span>
          </Row>
        )}
        {onLogin && (
          <Row
            label={t('agents.home.login')}
            help={t('agents.home.loginHelp')}
            control={(
              <Button size="sm" variant="secondary" icon={<LogIn />} data-testid="agent-login"
                      disabled={busy || !agent.home?.path || !agent.cli.path} onClick={onLogin}>
                {t('agents.detail.login')}
              </Button>
            )}
          />
        )}
      </Card>
      {(executorId === 'dsh' || executorId === 'zcode' || webCommand) && (
        <Card variant="padded" className="agp-card">
          {executorId === 'dsh' && <p className="agp-muted agp-small">{t('agents.detail.dshLoginHelp')}</p>}
          {webCommand && (
            <div className="agp-rt agp-copyline" data-testid="dsh-official-web-command">
              <code className="agp-mono">{webCommand}</code>
              <CopyButton text={webCommand} title={t('common.copy')} className="btn icon compact" />
            </div>
          )}
          {executorId === 'zcode' && <p className="agp-muted agp-small">{t('agents.detail.zcodeHomeHelp')}</p>}
        </Card>
      )}
    </div>
  );
}

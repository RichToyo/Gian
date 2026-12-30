import { useState } from 'react';
import { FolderOpen, LogIn } from 'lucide-react';
import { CopyButton } from '@gian/chat-ui';
import type { UserAgentStatus } from '@gian/shared';
import { executorIdForPluginId } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { usePendingOperations } from '../operations/use-operations.js';
import { Button, Row, Section } from '../ui/index.js';
import { terminalCommand } from './login-support.js';
import { officialAgent } from './official-agents.js';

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
  const webCommand = executorId === 'dsh' ? terminalCommand(agent, '--profile web') : null;
  const official = officialAgent(agent.pluginId);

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
          help={t(official?.loginChoices ? 'agents.home.loginAsks' : 'agents.home.loginHelp')}
          control={(
            <Button size="sm" icon={<LogIn />} data-testid="agent-login" disabled={busy || !agent.home?.path || !agent.cli.path} onClick={onLogin}>
              {t('agents.detail.login')}
            </Button>
          )}
        />
      )}
      {official?.pluginId === 'io.minimax.code' && <p className="ui-section-foot">{t('agents.home.minimaxKey')}</p>}
      {official?.signIn === 'agent' && (
        <CommandRow label={t('agents.home.login')} help={t('agents.home.loginItself').replaceAll('{name}', official.name)} command={terminalCommand(agent, '')} testId="agent-login-itself" />
      )}
      {executorId === 'dsh' && (
        <CommandRow label={t('agents.detail.dshLoginHelp')} command={webCommand} testId="dsh-official-web-command" />
      )}
      {executorId === 'zcode' && <p className="ui-section-foot">{t('agents.detail.zcodeHomeHelp')}</p>}
    </Section>
  );
}

function CommandRow({ label, help, command, testId }: { label: string; help?: string; command: string | null; testId: string }) {
  const t = useT();
  return (
    <Row label={label} help={help} data-testid={command ? testId : undefined}
         control={command && <CopyButton text={command} title={t('common.copy')} className="ui-ibtn" />}>
      {command && <code className="mono agent-path-text">{command}</code>}
    </Row>
  );
}

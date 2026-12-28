import { useEffect } from 'react';
import { DEFAULT_TERMINAL_PREFERENCES, type TerminalPreferences } from '@gian/shared';
import { Terminal } from '../components/Terminal.js';
import { makeWorkbenchWire } from '../components/terminal-wire.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch } from '../operations/use-operations.js';
import type { GianWs } from '../ws.js';
import { Button, Dialog } from '../ui/index.js';

export function AgentLoginTerminal({
  ws,
  agentId,
  agentName,
  homePath,
  termId,
  preferences = DEFAULT_TERMINAL_PREFERENCES,
  onClose,
}: {
  ws: GianWs;
  agentId: string;
  agentName: string;
  homePath: string;
  termId: string;
  preferences?: TerminalPreferences;
  onClose: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  useEffect(() => () => {
    dispatch('term.close', { termId });
  }, [dispatch, termId]);

  // Escape and a click beside it are the terminal's and nobody's: only its own
  // button closes it, and with it the sign-in.
  return (
    <Dialog
      stays
      title={t('agents.detail.loginTerminal').replace('{name}', agentName)}
      description={t('agents.detail.loginHelp').replace('{path}', homePath)}
      className="agent-login-dialog"
      onClose={onClose}
      footer={<Button onClick={onClose}>{t('agents.detail.loginClose')}</Button>}
    >
      <div className="agent-login-tty" data-testid="agent-login-terminal">
        <Terminal
          instanceKey={termId}
          preferences={preferences}
          wire={makeWorkbenchWire(ws, termId, {
            target: { kind: 'agent_cli', agent_id: agentId, action: 'login' },
          }, dispatch)}
        />
      </div>
    </Dialog>
  );
}

import { useEffect, useId, useRef, useState } from 'react';
import { CopyButton } from '@gian/chat-ui';
import { DEFAULT_TERMINAL_PREFERENCES, type TerminalPreferences } from '@gian/shared';
import { Terminal } from '../components/Terminal.js';
import { makeWorkbenchWire } from '../components/terminal-wire.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationStore, waitForRunSettle } from '../operations/use-operations.js';
import type { OperationRun } from '../operations/types.js';
import type { GianWs } from '../ws.js';
import { Button, Dialog, Radio } from '../ui/index.js';
import { LOGIN_CHOICE_UNKNOWN } from './login-choice.js';
import { loginCommand } from './login-support.js';
import { officialAgent, type LoginChoice, type OfficialAgent } from './official-agents.js';

/** What somebody said: one of the accounts, or that the CLI decides. */
type Answer = LoginChoice | 'none';

/** A start that failed without a word from the Host (the connection broke). */
const NO_WORD = 'EXECUTE_FAILED';

/**
 * An Agent's own login in a terminal. One with more than one kind of account
 * asks first which one it is; a wrong one costs a sign-in, so none of them is
 * chosen beforehand.
 */
export function AgentLoginTerminal({
  ws,
  agentId,
  agentName,
  homePath,
  pluginId,
  cliPath,
  termId,
  preferences = DEFAULT_TERMINAL_PREFERENCES,
  onClose,
}: {
  ws: GianWs;
  agentId: string;
  agentName: string;
  homePath: string;
  pluginId: string;
  cliPath: string | null;
  termId: string;
  preferences?: TerminalPreferences;
  onClose: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const official = officialAgent(pluginId);
  const asks = official?.loginChoices !== undefined;
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<OperationRun | null>(null);
  const [open, setOpen] = useState(!asks);
  // Whether a login may run in the terminal. It ends with this dialog; one
  // that is just starting, as soon as it has.
  const login = useRef<'none' | 'starting' | 'may-run'>(asks ? 'none' : 'may-run');
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (login.current === 'may-run') dispatch('term.close', { termId });
    };
  }, [dispatch, termId]);

  const start = async (): Promise<void> => {
    if (!answer) return;
    setProblem(null);
    if (answer === 'none') {
      login.current = 'may-run';
      setOpen(true);
      return;
    }
    login.current = 'starting';
    setStarting(true);
    const run = await waitForRunSettle(store, dispatch('agent.startLogin', { agentId, termId, choice: answer }).id);
    const refused = run.phase === 'failed' && run.errorCode !== NO_WORD;
    login.current = refused ? 'none' : 'may-run';
    if (gone.current) {
      if (!refused) dispatch('term.close', { termId });
      return;
    }
    setStarting(false);
    if (run.phase === 'confirmed') setOpen(true);
    else setProblem(run);
  };

  const title = t('agents.detail.loginTerminal').replace('{name}', agentName);
  if (official && !open) {
    return (
      <LoginQuestion
        title={title}
        official={official}
        answer={answer}
        busy={starting}
        problem={problem}
        byHand={answer && answer !== 'none' ? loginCommand({ pluginId, home: { path: homePath }, cli: { path: cliPath } }, answer) : null}
        onAnswer={next => { setAnswer(next); setProblem(null); }}
        onStart={() => { void start(); }}
        onClose={onClose}
      />
    );
  }

  const help = t('agents.detail.loginHelp').replace('{path}', homePath);
  const chosen = answer && answer !== 'none' ? answer : null;
  // Escape and a click beside it are the terminal's and nobody's: only its own
  // button closes it, and with it the sign-in.
  return (
    <Dialog
      key="terminal"
      stays
      title={title}
      description={chosen ? `${t('agents.loginChoice.chosen').replace('{choice}', t(`agents.loginChoice.${chosen}`))} ${help}` : help}
      className="agent-login-dialog"
      onClose={onClose}
      footer={<Button onClick={onClose}>{t('agents.detail.loginClose')}</Button>}
    >
      <div className="agent-login-tty" data-testid="agent-login-terminal">
        <Terminal
          instanceKey={termId}
          preferences={preferences}
          // The login for a chosen account runs by now: it only shows it.
          wire={chosen ? makeWorkbenchWire(ws, termId) : makeWorkbenchWire(ws, termId, {
            target: { kind: 'agent_cli', agent_id: agentId, action: 'login' },
          }, dispatch)}
        />
      </div>
    </Dialog>
  );
}

function LoginQuestion({ title, official, answer, busy, problem, byHand, onAnswer, onStart, onClose }: {
  title: string;
  official: OfficialAgent;
  answer: Answer | null;
  busy: boolean;
  problem: OperationRun | null;
  /** The command for the same login in Terminal. */
  byHand: string | null;
  onAnswer: (answer: Answer) => void;
  onStart: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const group = useId();
  const words = (key: string) => t(`agents.loginChoice.${key}`).replaceAll('{name}', official.name);
  const older = problem?.errorCode === LOGIN_CHOICE_UNKNOWN;
  return (
    <Dialog
      key="question"
      title={title}
      description={words(`about.${official.pluginId}`)}
      data-testid="agent-login-question"
      busy={busy}
      // Nothing is lost with it.
      unsaved={false}
      error={problem && (
        older ? (
          <>
            {words('older')}{byHand && ` ${words('byHand')}`}
            {byHand && (
              <span className="agent-login-by-hand">
                <code className="mono agent-path-text">{byHand}</code>
                <CopyButton text={byHand} title={t('common.copy')} className="ui-ibtn" />
              </span>
            )}
          </>
        ) : problem.phase === 'timed-out' || problem.errorCode === NO_WORD ? words('unsure')
          : problem.errorCode === 'AGENT_LOGIN_VARIANT_INVALID' ? words('refused')
            : words('failed').replace('{why}', problem.error ?? '')
      )}
      errorTestId="agent-login-problem"
      onSubmit={() => { if (answer) onStart(); }}
      onClose={onClose}
      footer={(
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" data-testid="agent-login-start" busy={busy} disabled={!answer}>{t('agents.detail.login')}</Button>
        </>
      )}
    >
      <div role="radiogroup" aria-label={words(`about.${official.pluginId}`)} className="agent-login-choices">
        {[...official.loginChoices ?? [], 'none' as const].map(one => (
          <Radio
            key={one}
            name={group}
            value={one}
            checked={answer === one}
            onCheckedChange={() => onAnswer(one)}
            help={words(one === 'none' ? `none.help.${official.pluginId}` : `${one}.help`)}
          >
            {words(one)}
          </Radio>
        ))}
      </div>
    </Dialog>
  );
}

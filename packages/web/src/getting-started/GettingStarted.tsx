import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  OfficialQuotaSnapshot,
  ProxyCatalogItem,
  ProxyCatalogList,
  Session,
  TerminalPreferences,
  UserAgentStatus,
  Workspace,
} from '@gian/shared';
import {
  loadAgentDraftDefaults,
  loadAgents,
  loadOfficialQuota,
  loadProxyCatalog,
} from '../api.js';
import { AgentLoginTerminal } from '../agents/AgentLoginTerminal.js';
import { sortCatalogItems } from '../agents/catalog-model.js';
import { CLI_LOGIN_PLUGIN_IDS } from '../agents/login-support.js';
import { AgentLogo, NO_AGENT_LOGO, builtInAgentLogo } from '../components/AgentLogo.js';
import { GitHubConnect } from '../components/GitHubConnect.js';
import { desktopBridge } from '../desktop-bridge.js';
import { useT } from '../i18n/index.js';
import { Button, Card, PageHeader, StatusDot, cx, type Tone } from '../ui/index.js';
import { useOperationDispatch, useOperationStore, waitForRunSettle } from '../operations/use-operations.js';
import type { GianWs } from '../ws.js';
// The guide dispatches agent.create and catalog.installRuntime itself.
import '../operations/agents.js';
import '../operations/catalog.js';
import { isGitHubStepSkipped, setGettingStartedHidden, skipGitHubStep } from './state.js';

type AgentRowState = 'ready' | 'checking' | 'signin' | 'setup';
type ChoiceState = AgentRowState | 'add';

/** v0.8.2 WS-6b (G-14): each Agent row's status word tone, as on the Agents page. */
const STATE_TONE: Record<ChoiceState, Tone> = { ready: 'success', checking: 'neutral', signin: 'warning', setup: 'neutral', add: 'neutral' };

const QUOTA_POLL_MS = 20_000;
/** While the Host has not checked an account yet, ask again soon. */
const QUOTA_FIRST_CHECK_POLL_MS = 3_000;
/** Accounts the Host never checks (no quota support) stop blocking here. */
const QUOTA_CHECK_GRACE_MS = 30_000;
/** A new install downloads the Catalog right after launch; look again soon. */
const CATALOG_FIRST_SYNC_POLL_MS = 3_000;

function unchecked(status: string | undefined): boolean {
  return status === 'unverified' || status === 'loading';
}

/** Ready unless the Host reports its official account signed out; while the
 *  Host is still checking the account, say so instead of claiming Ready. */
export function agentRowState(
  agent: UserAgentStatus,
  quota: OfficialQuotaSnapshot | null,
  checkGraceOver = false,
): AgentRowState {
  if (!agent.ready) return 'setup';
  const account = quota?.accounts.find(item => item.agentIds.includes(agent.id));
  if (account?.status === 'auth_required') return 'signin';
  if (!checkGraceOver && (quota === null || unchecked(account?.status))) return 'checking';
  return 'ready';
}

/** One Agent the user can pick: an official Integration (with or without a
 *  saved Agent yet) or a saved Agent of another kind. */
interface AgentChoice {
  pluginId: string;
  name: string;
  tagline: string;
  logo?: { light: string; dark: string };
  agent: UserAgentStatus | null;
}

/** Who makes each official Agent, for a Catalog without a tagline. */
const AGENT_VENDORS: Readonly<Record<string, string>> = {
  'io.gian.antigravity': 'Google',
  claude: 'Anthropic',
  codex: 'OpenAI',
  'ai.deepseek.harness': 'DeepSeek',
  grok: 'xAI',
  kimi: 'Moonshot AI',
};

/** The saved Agent that speaks for an Integration: an enabled, ready one
 *  first ("Claude Code (my login)" over a disabled pre-created "Claude
 *  Code"), then any enabled one, then whichever exists. */
function representativeAgent(agents: UserAgentStatus[], pluginId: string): UserAgentStatus | null {
  const own = agents.filter(agent => agent.pluginId === pluginId);
  return own.find(agent => agent.enabled !== false && agent.ready)
    ?? own.find(agent => agent.enabled !== false)
    ?? own[0]
    ?? null;
}

/** Every official Integration once, in Catalog order, then saved Agents of
 *  other kinds. A new profile's pre-created Agents get no special place. */
export function agentChoices(items: ProxyCatalogItem[], agents: UserAgentStatus[]): AgentChoice[] {
  const official = sortCatalogItems(items.filter(item => item.installation.latestVersion !== null
    || item.installation.state === 'installed'));
  const choices: AgentChoice[] = official.map(item => ({
    pluginId: item.pluginId,
    name: item.displayName,
    tagline: item.tagline,
    logo: builtInAgentLogo(item.pluginId) ?? NO_AGENT_LOGO,
    agent: representativeAgent(agents, item.pluginId),
  }));
  for (const agent of agents) {
    if (choices.some(choice => choice.agent?.id === agent.id)) continue;
    if (choices.some(choice => choice.pluginId === agent.pluginId)) continue;
    choices.push({ pluginId: agent.pluginId, name: agent.name, tagline: agent.proxyName, logo: builtInAgentLogo(agent.pluginId) ?? NO_AGENT_LOGO, agent });
  }
  return choices;
}

type StepId = 'github' | 'agent' | 'project' | 'chat';

/**
 * The beginner guide on the main page (it replaces the old first-run
 * wizard). Live steps, each checked against real state and finished in
 * place: on production builds, an optional but recommended GitHub sign-in
 * (Gian downloads Agents and updates from GitHub); choosing one Agent and
 * getting it ready (any of the Catalog's Agents, on equal footing); a
 * project; a first chat. Then a few short tips. Hiding it is remembered per
 * Mac; Settings › Account shows it again.
 */
export function GettingStarted({
  ws,
  workspaces,
  sessions,
  githubConnected,
  terminalPreferences,
  onAddProject,
  onNewChat,
  onOpenAgents,
}: {
  ws: GianWs | null;
  workspaces: Workspace[];
  sessions: Session[];
  githubConnected: boolean;
  terminalPreferences?: TerminalPreferences;
  onAddProject: () => void;
  onNewChat: () => void;
  onOpenAgents: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const [agents, setAgents] = useState<UserAgentStatus[] | null>(null);
  const [catalog, setCatalog] = useState<ProxyCatalogList | null>(null);
  const [catalogRetrying, setCatalogRetrying] = useState(false);
  const [quota, setQuota] = useState<OfficialQuotaSnapshot | null>(null);
  const [busy, setBusy] = useState<Record<string, true>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [login, setLogin] = useState<{ agent: UserAgentStatus; termId: string } | null>(null);
  const [checkGraceOver, setCheckGraceOver] = useState(false);
  const [githubSkipped, setGithubSkipped] = useState(isGitHubStepSkipped);

  const refreshAgents = useCallback(async (refresh = false) => {
    const next = await loadAgents({ refresh }).catch(() => null);
    if (next) setAgents(next);
    return next;
  }, []);
  const refreshQuota = useCallback(async () => {
    const next = await loadOfficialQuota().catch(() => null);
    if (next) setQuota(next);
  }, []);
  const refreshCatalog = useCallback(async () => {
    const next = await loadProxyCatalog().then(body => body.catalog).catch((error: unknown): ProxyCatalogList => ({
      source: { id: null, sequence: null, state: 'error',
        error: { code: 'load_failed', message: error instanceof Error ? error.message : String(error) } },
      items: [],
    }));
    setCatalog(next);
  }, []);

  useEffect(() => {
    void refreshAgents();
    void refreshQuota();
    void refreshCatalog();
    const grace = setTimeout(() => setCheckGraceOver(true), QUOTA_CHECK_GRACE_MS);
    return () => clearTimeout(grace);
  }, [refreshAgents, refreshCatalog, refreshQuota]);

  // A new install has no Catalog until its first download finishes.
  const catalogPending = catalog === null || (catalog.items.length === 0 && catalog.source.state === 'empty');
  useEffect(() => {
    if (!catalogPending) return;
    const timer = setInterval(() => { void refreshCatalog(); }, CATALOG_FIRST_SYNC_POLL_MS);
    return () => clearInterval(timer);
  }, [catalogPending, refreshCatalog]);

  // Poll quickly until the Host has checked every account, then slowly.
  const accountsUnchecked = quota === null || quota.accounts.some(account => unchecked(account.status));
  useEffect(() => {
    const timer = setInterval(() => { void refreshQuota(); },
      accountsUnchecked && !checkGraceOver ? QUOTA_FIRST_CHECK_POLL_MS : QUOTA_POLL_MS);
    return () => clearInterval(timer);
  }, [accountsUnchecked, checkGraceOver, refreshQuota]);

  const choices = useMemo(() => agentChoices(catalog?.items ?? [], agents ?? []), [catalog, agents]);
  const stateOf = useCallback((choice: AgentChoice): ChoiceState => (
    choice.agent ? agentRowState(choice.agent, quota, checkGraceOver) : 'add'
  ), [quota, checkGraceOver]);

  // Production builds download Agents from GitHub: offer sign-in first.
  const githubStep = Boolean(desktopBridge()?.githubAuth);
  const done: Record<StepId, boolean> = {
    github: githubConnected || githubSkipped,
    agent: choices.some(choice => stateOf(choice) === 'ready'),
    project: workspaces.length > 0,
    chat: sessions.length > 0,
  };
  const steps: StepId[] = githubStep ? ['github', 'agent', 'project', 'chat'] : ['agent', 'project', 'chat'];
  const doneCount = steps.filter(step => done[step]).length;
  const allDone = doneCount === steps.length;

  function fail(key: string, message: string | undefined) {
    setErrors(previous => ({ ...previous, [key]: message || t('gettingStarted.agents.failed') }));
  }
  function clear(key: string) {
    setErrors(previous => { const next = { ...previous }; delete next[key]; return next; });
  }

  async function installRuntime(agent: UserAgentStatus, key: string) {
    const settled = await waitForRunSettle(store,
      dispatch('catalog.installRuntime', { pluginId: agent.pluginId, agentId: agent.id }).id);
    if (settled.phase !== 'confirmed') fail(key, settled.error);
  }

  /** One action per Agent: add it if needed, then install its CLI. */
  async function setUp(choice: AgentChoice) {
    const key = choice.pluginId;
    clear(key);
    setBusy(previous => ({ ...previous, [key]: true }));
    try {
      let agent = choice.agent;
      if (!agent) {
        let name = choice.name;
        let cliPath: string | null = null;
        try {
          const defaults = await loadAgentDraftDefaults(choice.pluginId);
          name = defaults.name;
          cliPath = defaults.cliPath;
        } catch {
          // The Host still validates the Catalog display name.
        }
        const created = await waitForRunSettle(store, dispatch('agent.create', {
          name,
          pluginId: choice.pluginId,
          ...(cliPath ? { cliPath } : {}),
        }).id);
        if (created.phase !== 'confirmed') {
          fail(key, created.error);
          return;
        }
        const next = await refreshAgents(true);
        agent = next ? representativeAgent(next, choice.pluginId) : null;
      }
      if (agent && !agent.ready) {
        await installRuntime(agent, key);
        await refreshAgents(true);
      }
      await refreshQuota();
    } catch (error) {
      fail(key, error instanceof Error ? error.message : undefined);
    } finally {
      setBusy(previous => { const next = { ...previous }; delete next[key]; return next; });
    }
  }

  /** The Host retries a failed Catalog download only every few hours. */
  async function retryCatalog() {
    setCatalogRetrying(true);
    try {
      await waitForRunSettle(store, dispatch('catalog.sync', {}).id);
      await refreshCatalog();
    } finally {
      setCatalogRetrying(false);
    }
  }

  function signIn(agent: UserAgentStatus) {
    setLogin({ agent, termId: `getting-started-login-${Date.now()}-${Math.random().toString(36).slice(2)}` });
  }

  function closeLogin() {
    const agent = login?.agent;
    setLogin(null);
    if (!agent) return;
    void waitForRunSettle(store, dispatch('agent.refreshQuota', { agentId: agent.id }).id).then(settled => {
      if (settled.phase === 'confirmed') setQuota(settled.result as OfficialQuotaSnapshot);
      else void refreshQuota();
    });
  }

  function skipGitHub() {
    skipGitHubStep();
    setGithubSkipped(true);
  }

  const stepNumber = (step: StepId) => steps.indexOf(step) + 1;

  return (
    <section className="getting-started" data-testid="getting-started" aria-labelledby="getting-started-title">
      <PageHeader
        className="gs-head"
        title={<span id="getting-started-title">{t(allDone ? 'gettingStarted.doneTitle' : 'gettingStarted.title')}</span>}
        description={t(allDone ? 'gettingStarted.doneIntro' : 'gettingStarted.intro')}
        actions={(
          <Button variant="ghost" size="sm" onClick={() => setGettingStartedHidden(true)}>
            {t('gettingStarted.hide')}
          </Button>
        )}
      />
      <div className="gs-progress" role="progressbar" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={doneCount}
           aria-label={t('gettingStarted.progress').replace('{done}', String(doneCount)).replace('{total}', String(steps.length))}>
        <span style={{ width: `${(doneCount / steps.length) * 100}%` }} />
      </div>

      <Card className="gs-steps">
      <ol className="gs-step-list">
        {githubStep && (
          <Step index={stepNumber('github')} done={done.github} testId="getting-started-step-github"
                title={t('gettingStarted.github.title')}
                help={githubConnected
                  ? t('gettingStarted.github.connected')
                  : githubSkipped ? t('gettingStarted.github.skipped') : t('gettingStarted.github.help')}
                action={githubConnected ? undefined : (
                  <div className="gs-github-actions">
                    <GitHubConnect compact />
                    {!githubSkipped && (
                      <button className="gs-link" type="button" onClick={skipGitHub}>{t('gettingStarted.github.skip')}</button>
                    )}
                  </div>
                )} />
        )}

        <Step index={stepNumber('agent')} done={done.agent} testId="getting-started-step-agent"
              title={t('gettingStarted.agents.title')} help={t('gettingStarted.agents.help')}>
          {agents === null ? <p className="gs-muted">{t('gettingStarted.loading')}</p>
            : choices.length === 0 ? (
              catalogPending || catalogRetrying ? <p className="gs-muted">{t('gettingStarted.agents.catalogLoading')}</p> : (
                <div className="gs-catalog-failed" role="alert">
                  <p className="gs-muted">{t('gettingStarted.agents.catalogFailed')}</p>
                  <Button size="sm" variant="secondary" onClick={() => void retryCatalog()}>
                    {t('gettingStarted.agents.retry')}
                  </Button>
                </div>
              )
            ) : (
            <ul className="gs-agent-list">
              {choices.map(choice => {
                const state = stateOf(choice);
                const working = Boolean(busy[choice.pluginId]);
                const agent = choice.agent;
                const error = errors[choice.pluginId];
                const canLogin = Boolean(ws && agent?.home?.path
                  && CLI_LOGIN_PLUGIN_IDS.includes(agent.proxy ?? agent.pluginId));
                const tagline = choice.tagline || (AGENT_VENDORS[choice.pluginId]
                  ? t('gettingStarted.agents.by').replace('{vendor}', AGENT_VENDORS[choice.pluginId]!)
                  : '');
                return (
                  <li key={choice.pluginId} className={`gs-agent-row ${state}`} data-state={state}
                      data-testid={`getting-started-agent-${choice.pluginId}`}>
                    <span className="gs-agent-tile">
                      <AgentLogo proxy={choice.pluginId} {...(choice.logo ? { logo: choice.logo } : {})}
                                 fallback={choice.name} size={20} />
                    </span>
                    <span className="gs-agent-text">
                      <strong className="gs-agent-title">{choice.name}</strong>
                      {tagline && <span className="gs-agent-tagline">{tagline}</span>}
                    </span>
                    <span className={cx('gs-agent-status', `ui-tone-${error ? 'danger' : STATE_TONE[state]}`, error && 'error')}>
                      {state === 'checking' && !error ? <span className="gs-spinner" aria-hidden />
                        : <StatusDot tone={error ? 'danger' : STATE_TONE[state]} size="sm" />}
                      <span className="gs-agent-status-text">{error ?? t(`gettingStarted.agents.state.${state}`)}</span>
                    </span>
                    {(state === 'add' || state === 'setup') && (
                      <Button size="sm" variant="secondary" disabled={working} onClick={() => void setUp(choice)}>
                        {working ? t('gettingStarted.agents.settingUp') : t('gettingStarted.agents.setUp')}
                      </Button>
                    )}
                    {state === 'signin' && agent && (canLogin ? (
                      <Button size="sm" variant="secondary" onClick={() => signIn(agent)}>
                        {t('gettingStarted.agents.signIn')}
                      </Button>
                    ) : (
                      <Button size="sm" variant="secondary" onClick={onOpenAgents}>
                        {t('gettingStarted.agents.openAgents')}
                      </Button>
                    ))}
                  </li>
                );
              })}
            </ul>
          )}
          <div className="gs-links">
            <button className="gs-link" type="button" onClick={onOpenAgents}>{t('gettingStarted.agents.manage')}</button>
          </div>
        </Step>

        <Step index={stepNumber('project')} done={done.project} testId="getting-started-step-project"
              title={t('gettingStarted.projects.title')}
              help={done.project
                ? t('gettingStarted.projects.done').replace('{count}', String(workspaces.length))
                : t('gettingStarted.projects.help')}
              action={(
                <Button size="sm" variant={done.project ? 'secondary' : 'primary'} onClick={onAddProject}>
                  {t(done.project ? 'gettingStarted.projects.another' : 'gettingStarted.projects.add')}
                </Button>
              )} />

        <Step index={stepNumber('chat')} done={done.chat} testId="getting-started-step-chat"
              title={t('gettingStarted.chat.title')}
              help={t(done.chat ? 'gettingStarted.chat.done' : 'gettingStarted.chat.help')}
              action={(
                <Button size="sm" variant={done.chat ? 'secondary' : 'primary'} onClick={onNewChat}>
                  {t('gettingStarted.chat.new')}
                </Button>
              )} />
      </ol>
      </Card>

      <section className="gs-tips" aria-labelledby="getting-started-tips">
        <h2 id="getting-started-tips">{t('gettingStarted.tips.title')}</h2>
        <div className="gs-tip-grid">
          {(['approvals', 'workbench'] as const).map(tip => (
            <article key={tip} className="ui-card ui-card-padded gs-tip">
              <strong>{t(`gettingStarted.tips.${tip}.title`)}</strong>
              <p>{t(`gettingStarted.tips.${tip}.body`)}</p>
            </article>
          ))}
        </div>
      </section>

      {ws && login?.agent.home?.path && (
        <AgentLoginTerminal
          ws={ws}
          agentId={login.agent.id}
          agentName={login.agent.name}
          homePath={login.agent.home.path}
          termId={login.termId}
          {...(terminalPreferences ? { preferences: terminalPreferences } : {})}
          onClose={closeLogin}
        />
      )}
    </section>
  );
}

function Step({
  index,
  done,
  title,
  help,
  action,
  testId,
  children,
}: {
  index: number;
  done: boolean;
  title: string;
  help: string;
  action?: React.ReactNode;
  testId?: string;
  children?: React.ReactNode;
}) {
  const t = useT();
  return (
    <li className={`gs-step${done ? ' done' : ''}`} data-done={done ? 'true' : 'false'} data-testid={testId}>
      <span className="gs-step-mark" aria-hidden>{done ? '✓' : index}</span>
      <div className="gs-step-body">
        <div className="gs-step-head">
          <div>
            <h3>
              {title}
              {done && <span className="visually-hidden"> — {t('gettingStarted.stepDone')}</span>}
            </h3>
            <p>{help}</p>
          </div>
          {action}
        </div>
        {children}
      </div>
    </li>
  );
}

import { usesNativeExecutorConfig, type OfficialQuotaAccount } from '@gian/shared';

/** An account to sign in to: a region of MiniMax Code, a provider of ZCode. */
export type LoginChoice = 'global' | 'cn' | 'zai' | 'bigmodel';

/**
 * What the web knows by itself about each official Agent: one list, no React
 * and no I/O. Whatever the Host says wins over it. A new Agent gets its row
 * here, and its two logo files in the Host.
 */
export interface OfficialAgent {
  pluginId: string;
  /** Older ids the Host and saved data still use for it. */
  aliases?: readonly string[];
  /** Where a session or a line of work says who does it. */
  name: string;
  /** Who makes it, for a Catalog without a tagline. */
  vendor: string;
  /** `gian`: Gian opens its CLI's own login. `agent`: only in the Agent itself. */
  signIn?: 'gian' | 'agent';
  /** Its HOME, for a command a person runs in Terminal. */
  homeVariable?: string;
  /** Its HOME is a folder in the one the variable names. */
  homeInside?: true;
  /** It has more than one kind of account: the login's own words for them. The
   *  Host has the same list and refuses anything else. */
  loginChoices?: readonly LoginChoice[];
  /** Reports no usage, so the Host can neither check nor refresh it. */
  noQuota?: true;
  /** How it says that nobody is signed in: with this answer to a check of its
   *  CLI, with a list of options that has no model, or only with both. */
  signedOut?: { check?: string; noModel?: true };
  /** Takes arguments and variables. Only for a Host that says nothing about it. */
  launch?: true;
  /** Has its own options, so Gian's ask, plan and auto mean nothing to it.
   *  The older ones of this kind are in `@gian/shared`. */
  ownOptions?: true;
  /** Has no modes, and a model and thinking levels only once it lists them. */
  noModes?: true;
  /** Takes no tools from the Host: no assistant can run on it, and no connector reaches it. */
  noHostTools?: true;
  /** Models it takes by these names even when it doesn't list them, and what to call them. */
  alsoTakes?: Readonly<Record<string, string>>;
  /** Its CLI lists a model once for each level (`…-high`), and takes no other level beside such a name. */
  thinkingInModel?: true;
  /** Arguments that name a program of the owner's own choice, which it then runs. */
  programArgs?: readonly string[];
}

const OFFICIAL_AGENTS: readonly OfficialAgent[] = [
  { pluginId: 'claude', aliases: ['cc', 'cc-proxy'], name: 'Claude', vendor: 'Anthropic', signIn: 'gian', launch: true, alsoTakes: { haiku: 'Haiku' } },
  { pluginId: 'codex', aliases: ['codex-proxy'], name: 'Codex', vendor: 'OpenAI', signIn: 'gian', launch: true },
  { pluginId: 'kimi', aliases: ['kimi-proxy'], name: 'Kimi', vendor: 'Moonshot AI', signIn: 'gian' },
  { pluginId: 'grok', name: 'Grok', vendor: 'xAI', signIn: 'gian' },
  { pluginId: 'ai.deepseek.harness', aliases: ['dsh', 'dsh-proxy', 'deepseek-harness'], name: 'DeepSeek', vendor: 'DeepSeek', homeVariable: 'DSH_HOME', noQuota: true },
  { pluginId: 'com.zhipu.zcode', aliases: ['zcode'], name: 'ZCode', vendor: 'Z.ai', signIn: 'gian', homeVariable: 'HOME', homeInside: true, loginChoices: ['zai', 'bigmodel'], noQuota: true, signedOut: { check: 'zcode_cli_config_missing', noModel: true } },
  { pluginId: 'io.gian.antigravity', aliases: ['antigravity', 'agy'], name: 'Antigravity', vendor: 'Google', launch: true, thinkingInModel: true },
  { pluginId: 'io.minimax.code', name: 'MiniMax Code', vendor: 'MiniMax', signIn: 'gian', homeVariable: 'MINIMAX_DATA_DIR', loginChoices: ['global', 'cn'], noQuota: true, signedOut: { check: 'RUNTIME_AUTH_REQUIRED' }, launch: true, ownOptions: true },
  { pluginId: 'works.earendil.pi', aliases: ['pi'], name: 'Pi', vendor: 'Earendil Works', signIn: 'agent', homeVariable: 'PI_CODING_AGENT_DIR', noQuota: true, signedOut: { noModel: true }, ownOptions: true, noModes: true, noHostTools: true, programArgs: ['--extension', '-e', '--skill'] },
];

const BY_ID: ReadonlyMap<string, OfficialAgent> = new Map(OFFICIAL_AGENTS.flatMap(agent => (
  [agent.pluginId, ...agent.aliases ?? []].map(id => [id, agent] as const)
)));

/** The official Agent behind any id the Host sends for it, or null. */
export function officialAgent(id: string | null | undefined): OfficialAgent | null {
  return BY_ID.get(id?.trim() ?? '') ?? null;
}

/** Whether an Agent goes by its own options instead of Gian's ask, plan and auto. */
export function hasOwnOptions(executor: string): boolean {
  return usesNativeExecutorConfig(executor) || officialAgent(executor)?.ownOptions === true;
}

/** An Agent's name from its id alone; one nobody knows goes by the id. */
export function agentName(id: string): string {
  return officialAgent(id)?.name ?? id;
}

/** An account as it is: the Host lists an Agent that reports no usage as one
 *  it hasn't checked yet, and answers every refresh of it with an error. */
export function knownAccount<T extends OfficialQuotaAccount>(account: T): T {
  return account.status === 'unverified' && officialAgent(account.pluginId)?.noQuota
    ? { ...account, eligibility: 'unsupported', status: 'unsupported' }
    : account;
}

/** What MiniMax Code, Pi and ZCode answered on a real Host with their real CLIs
 *  (v0.8.6): the check of the CLI, and the Agent's own list of options. */
import type { ProxyCatalog, RuntimeProbeResponse, UserAgentStatus } from '@gian/shared';

export type AgentName = 'minimax' | 'pi' | 'zcode';
/** A list that could not be read comes without a revision. */
export type RecordedList = Pick<ProxyCatalog, 'configOptions'> & Partial<Pick<ProxyCatalog, 'catalogRevision'>>;
export interface Recorded { check: Partial<RuntimeProbeResponse>; list: RecordedList }

const select = (id: string, defaultValue: string, values: string[], role?: string) => ({
  id, displayName: id, binding: 'turn', control: 'select', required: false, defaultValue,
  choices: values.map(value => ({ value, displayName: value })), ...(role ? { role } : {}),
}) as unknown as ProxyCatalog['configOptions'][number];
const list = (catalogRevision: string, ...configOptions: ProxyCatalog['configOptions']): RecordedList => ({ catalogRevision, configOptions });

const MINIMAX_OUT = {
  code: 'RUNTIME_AUTH_REQUIRED', repairable: true,
  message: 'MiniMax Code authentication required. Run mcode login --region cn or mcode login --region global (optionally --no-browser), use mcode acp login, or configure MCODE_PROVIDER_API_KEY.',
};
const ZCODE_OUT = {
  code: 'zcode_cli_config_missing', repairable: true,
  message: 'ZCode model configuration is missing. Configure a provider via v2/provider_config.json, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, OPENAI_API_KEY, or the ZCode CLI, then retry. Gian does not create or modify provider credentials.',
};
const approval = select('approval_mode', 'build', ['plan', 'build', 'edit', 'yolo']);

export const SIGNED_OUT: Record<AgentName, Recorded> = {
  minimax: { check: { readinessIssue: MINIMAX_OUT }, list: { configOptions: [] } },
  pi: { check: {}, list: list('c7da67ab', select('thinking', 'off', ['off'])) },
  zcode: { check: { readinessIssue: ZCODE_OUT }, list: list('5f21c0de', approval) },
};
export const SIGNED_IN: Record<AgentName, Recorded> = {
  minimax: { check: {}, list: list('minimax-ddc74cb9', select('model', 'minimax/MiniMax-M4', ['minimax/MiniMax-M4', 'minimax/MiniMax-M3#thinking'], 'model')) },
  // Neither names the option's role.
  pi: { check: {}, list: list('0b61e4aa', select('model', 'sample/large', ['sample/large']), select('thinking', 'medium', ['off', 'minimal', 'low', 'medium'])) },
  zcode: { check: {}, list: list('91ac3d02', select('provider', 'sample', ['sample']), select('model', 'zmodel:v1:sample', ['zmodel:v1:sample']), approval) },
};
/** The check only looks for a file that a login may not have written yet. */
export const ZCODE_SIGNED_IN_WITHOUT_ITS_FILE: Recorded = { check: SIGNED_OUT.zcode.check, list: SIGNED_IN.zcode.list };
/** Neither the check nor the list says that nobody is signed in. */
export const ZCODE_WITH_ITS_FILE_ONLY: Recorded = { check: {}, list: SIGNED_OUT.zcode.list };

/** What a first message came back with, signed out. */
export const REFUSED = {
  /** The session was not made. */
  minimax: { code: 'INTERNAL_ERROR', message: `proxy rpc error -32000 (RUNTIME_AUTH_REQUIRED): ${MINIMAX_OUT.message}` },
  /** The turn failed. */
  pi: 'Pi rejected the prompt or did not respond.',
  /** The message was not taken. */
  zcode: { code: 'INTERNAL_ERROR', message: 'proxy rpc error -32000 (RUNTIME_ERROR): ZCode rejected the sendText command (failed: fault.command.executionFailed).' },
};

const PLUGIN: Record<AgentName, [pluginId: string, name: string, home: string]> = {
  minimax: ['io.minimax.code', 'MiniMax Code', '/home/sample/.minimax'],
  pi: ['works.earendil.pi', 'Pi', '/home/sample/.pi/agent'],
  zcode: ['com.zhipu.zcode', 'ZCode', '/home/sample/.zcode'],
};
export const usualHome = (pluginId: string) => Object.values(PLUGIN).find(([id]) => id === pluginId)?.[2] ?? '/home/sample/.other';
export const defaultsOf = (pluginId: string) => ({ name: '', cliPath: null, home: { kind: 'default' as const, path: usualHome(pluginId) } });

export function theAgent(name: AgentName, overrides: Partial<UserAgentStatus> = {}): UserAgentStatus {
  const [pluginId, displayName, home] = PLUGIN[name];
  return {
    id: `agent-${name}`, name: displayName, pluginId, proxy: null, proxyName: displayName, enabled: true, ready: true, cliPath: null,
    home: { kind: 'managed', path: home },
    cli: { state: 'ready', path: `/bin/${name}`, version: null, source: 'path' },
    plugin: { state: 'ready', path: null, version: '1.0.0', source: 'github-release', defaults: { model: '', thinking: '', mode: '' } },
    defaults: { model: '', thinking: '', mode: '', options: {} },
    launch: { supported: name === 'minimax', customArgs: [], env: [], customEnv: {}, secretEnvKeys: [], secretBackend: 'encrypted-file' },
    runtimeProfile: null, officialInstallUrl: '', ...overrides,
  } as unknown as UserAgentStatus;
}

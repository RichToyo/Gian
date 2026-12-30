/** The agents of `&connectors=agents` (connectors-seed.ts), as the app's own list has them. */
import type { UserAgentStatus } from '@gian/shared';
import type { ConnectorsHost } from '../../test/fixtures/connectors-host.js';
import { seededAgents } from './agents-seed.js';

const KINDS: Record<string, string> = { 'ag-kimi': 'kimi', 'ag-grok': 'grok', 'ag-research': 'claude' };
/** For their logos, and which are off. */
export function agentsOf(host: ConnectorsHost): UserAgentStatus[] {
  const known = seededAgents();
  return host.agents!.map(({ id, name }) => known.find(agent => agent.id === id) ?? { ...known[0]!, id, name, pluginId: KINDS[id]!, proxy: KINDS[id]! as UserAgentStatus['proxy'] });
}

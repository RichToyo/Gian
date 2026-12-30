/**
 * UI Operation Layer: 0.8 Connectors, the switch of a server for an agent, and
 * the older ones for a bot.
 * Each write is a registered `pending` operation on the app's dispatcher
 * (`operations/bots.ts` `define`); `connectors8/connectors-adapter.ts` awaits
 * their plain results instead of calling `fetch` directly.
 */
import {
  type ConnectorHealthApiResponse,
  type ConnectorTestApiResponse,
  type McpAgentPermission,
  checkConnectorHealth,
  saveMcpAgentPermission,
  savePaBotMcpOptOuts,
  testConnector,
} from '../api.js';
import { define } from './bots.js';

export const runCheckConnectorHealth = define<{ connectorId: string }, ConnectorHealthApiResponse>(
  'connector.checkHealth',
  input => `connector-health:${input.connectorId}`,
  input => checkConnectorHealth(input.connectorId),
);

export const runTestConnector = define<{ connectorId: string }, ConnectorTestApiResponse>(
  'connector.test',
  input => `connector-test:${input.connectorId}`,
  input => testConnector(input.connectorId),
);

export const runSetConnectorOptOut = define<{ botId: string; optOuts: string[] }, void>(
  'connector.setOptOut',
  input => `connector-opt-out:${input.botId}:${input.optOuts.join(',')}`,
  input => savePaBotMcpOptOuts(input.botId, input.optOuts),
);

export const runSetAgentPermission = define<McpAgentPermission, McpAgentPermission>(
  'connector.setAgentPermission',
  input => `connector-agent:${input.sourceId}:${input.agentId}:${input.enabled}`,
  input => saveMcpAgentPermission(input),
);

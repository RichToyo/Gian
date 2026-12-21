/**
 * UI Operation Layer definitions for the Agent launch command editor
 * (v0.8.2 WS-4c, BE-1). Registered when the Launch tab loads; all PENDING
 * REST operations, like the rest of the Agent domain.
 *
 * `agent.saveLaunch` takes its body through a closure (`read`), so a typed
 * secret value is never a plain field of an operation input; the store
 * records only the run's phase, error text and the Host's redacted result.
 * Preview and probe runs use their own entity keys so they never mark the
 * Agent busy (the Enabled switch and the ⋯ menu stay usable while typing).
 */
import type { AgentLaunchPreview, AgentProbeResult } from '@gian/shared';
import {
  previewAgentLaunch,
  probeAgentLaunch,
  saveAgentLaunch,
  type AgentLaunchDraftRequest,
  type AgentLaunchSaveResult,
  type AgentLaunchWrite,
} from '../api.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { registry } from '../operations/registry.js';
import type { OperationDefinition } from '../operations/types.js';

const REST_TIMEOUT_MS = 30_000;
/** `--version` of a slow wrapper script: the Host gives up after 10 s (V7). */
const PROBE_TIMEOUT_MS = 20_000;

export interface SaveLaunchInput {
  agentId: string;
  /** Builds the PUT body at execution time (keeps secrets out of the input). */
  read: () => AgentLaunchWrite & { restartSessions?: boolean };
}

export interface DraftLaunchInput {
  agentId: string;
  draft: AgentLaunchDraftRequest;
}

export const launchPreviewEntityKey = (agentId: string) => `${agentIdEntityKey(agentId)}:launch-preview`;
export const launchProbeEntityKey = (agentId: string) => `${agentIdEntityKey(agentId)}:launch-probe`;

const agentSaveLaunch: OperationDefinition<SaveLaunchInput, AgentLaunchSaveResult> = {
  policy: 'pending',
  entityKey: input => agentIdEntityKey(input.agentId),
  execute: input => saveAgentLaunch(input.agentId, input.read()),
  timeoutMs: REST_TIMEOUT_MS,
};

const agentPreviewLaunch: OperationDefinition<DraftLaunchInput, AgentLaunchPreview> = {
  policy: 'pending',
  entityKey: input => launchPreviewEntityKey(input.agentId),
  execute: input => previewAgentLaunch(input.agentId, input.draft),
  timeoutMs: REST_TIMEOUT_MS,
};

const agentProbeLaunch: OperationDefinition<DraftLaunchInput, AgentProbeResult> = {
  policy: 'pending',
  entityKey: input => launchProbeEntityKey(input.agentId),
  execute: input => probeAgentLaunch(input.agentId, input.draft),
  timeoutMs: PROBE_TIMEOUT_MS,
};

let registered = false;
/** Idempotent: the registry refuses a second definition for a name. */
export function registerLaunchOperations(): void {
  if (registered || registry.has('agent.saveLaunch')) {
    registered = true;
    return;
  }
  registry.register('agent.saveLaunch', agentSaveLaunch);
  registry.register('agent.previewLaunch', agentPreviewLaunch);
  registry.register('agent.probeLaunch', agentProbeLaunch);
  registered = true;
}

registerLaunchOperations();

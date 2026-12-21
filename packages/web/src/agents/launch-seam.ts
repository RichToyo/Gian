import type { ComponentType } from 'react';
import type { UserAgentStatus } from '@gian/shared';
import type { ProxyItem } from '../api.js';
import type { LaunchGate, ProxyView } from './proxy-model.js';

/**
 * The WS-4c seam (agents-page.md §10): what the Agent detail hands its
 * Launch tab. Step 4a renders `AgentLaunchSummary` (Runtime card, read-only
 * arguments, the V16–V19 gates); WS-4c replaces it with `AgentLaunchTab`
 * (RuntimeCard, ArgsEditor, EnvEditor, CommandPreview) by changing the one
 * assignment in `AgentDetail.tsx`. The props stay the same.
 */
export interface AgentLaunchTabProps {
  agent: UserAgentStatus;
  /** The Agent's Proxy, or null when the catalog lists none. */
  proxy: ProxyView | null;
  /** The catalog item behind `proxy` (actions such as `install_runtime`). */
  item: ProxyItem | null;
  /** V16–V19 (§11.2): while V16–V18 hold, V1–V7 are not evaluated. */
  gate: LaunchGate;
  /** V15: the Host reports `features.agentLaunch`. With `gate === 'v19'`
   *  it decides whether the arguments and environment cards are editable. */
  hostLaunch: boolean;
  /** Whether this window is probing the saved runtime (V6). */
  checking: boolean;
  /** Saves a runtime change after the restart warning (B6). */
  onSaveRuntime: (runtime: { kind: 'managed' } | { kind: 'custom'; path: string }) => Promise<boolean>;
  /** Re-checks the saved custom runtime. */
  onRecheckRuntime: () => Promise<boolean>;
  /** Native file picker for a custom runtime. */
  onPickRuntime: () => Promise<string | null>;
  /** P4 "Proxy x is available · Update" and the managed "Check for update". */
  onUpdateProxy: () => void;
  onCheckForUpdate: () => void;
  /** Managed runtime install (catalog `install_runtime`). */
  onInstallRuntime?: () => void;
  /** WS-4c follow-up: reload the Agents list (after Duplicate) and select `selectAgentId` on its Launch tab. */
  onAgentsChanged?: (selectAgentId?: string) => Promise<void>;
  /** WS-4c follow-up: the launch editor has unsaved changes; the page guards Agent and tab switches (§4.5). */
  onDirtyChange?: (dirty: boolean) => void;
}

export type AgentLaunchTabComponent = ComponentType<AgentLaunchTabProps>;

/** Whether the arguments and environment editors may be edited (V15 × V19). */
export function launchEditable(gate: LaunchGate, hostLaunch: boolean): boolean {
  return hostLaunch && gate !== 'v19';
}

import { hostFetch } from '../api.js';

export interface ComputerUseStatus {
  enabled: boolean;
  emergency_stopped: boolean;
  platform: string;
  permission_bundle?: string | null;
  permissions: {
    screen_recording: string;
    accessibility: boolean;
  };
  installed: boolean;
  binary_path: string | null;
  version: string | null;
  daemon_running: boolean | null;
  tools?: string[] | null;
  install_url: string;
}

/** Gian's own installation of the driver (v0.8.5): how far it is, or what went wrong. */
export interface ComputerUseInstall {
  state: 'idle' | 'downloading' | 'verifying' | 'installing' | 'installed' | 'error';
  target_version: string | null;
  bytes_downloaded: number;
  total_bytes: number;
  progress_percent: number;
  error: string | null;
}

export interface ComputerUseConnector {
  enabled: boolean;
  broker_available: boolean;
  status: ComputerUseStatus | null;
  status_error?: string;
  /** Gian can install the driver on this computer; an older Host says nothing. */
  install_supported?: boolean;
  /** The driver there is one that Gian installed: Gian can remove it. */
  managed_install?: boolean;
  install?: ComputerUseInstall;
}

/** An installation that is running: ask again soon. */
export const installRuns = (connector: ComputerUseConnector | null | undefined): boolean =>
  ['downloading', 'verifying', 'installing'].includes(connector?.install?.state ?? '');

export async function loadComputerUse(signal?: AbortSignal): Promise<ComputerUseConnector> {
  const response = await hostFetch('/api/connectors/computer-use', { signal });
  if (!response.ok) throw new Error(`Computer Use status failed (HTTP ${response.status})`);
  return await response.json() as ComputerUseConnector;
}

export async function setComputerUseEnabled(enabled: boolean): Promise<ComputerUseConnector> {
  const response = await hostFetch('/api/connectors/computer-use', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  if (!response.ok) throw new Error(await response.text() || `Computer Use update failed (HTTP ${response.status})`);
  return await response.json() as ComputerUseConnector;
}

/** Starts the installation, or removes what Gian installed (that also turns Computer Use off). */
export async function changeComputerUseInstall(what: 'install' | 'remove'): Promise<ComputerUseConnector> {
  const response = await hostFetch('/api/computer-use/install', { method: what === 'install' ? 'POST' : 'DELETE' });
  if (!response.ok) throw new Error((await response.text()).trim() || `Computer Use ${what} failed (HTTP ${response.status})`);
  return await response.json() as ComputerUseConnector;
}

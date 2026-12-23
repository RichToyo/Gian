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

export interface ComputerUseConnector {
  enabled: boolean;
  broker_available: boolean;
  status: ComputerUseStatus | null;
  status_error?: string;
}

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

import { createContext, useContext, type ReactNode } from 'react';
import type { TerminalOptions, Workspace } from '@gian/shared';
import type { AppIdentity } from '../controllers/use-app-auth.js';

/** App state some Settings pages show (v0.8.2 WS-3b): the installed apps
 *  for Open With, the shells for Terminal, the workspaces for Archive. */
export interface SettingsAppData {
  apps: string[];
  terminalOptions: TerminalOptions | null;
  workspaces: Workspace[];
  /** The App's New Repo and Edit dialogs, for Files & Git. */
  onNewWorkspace?: () => void;
  onEditWorkspace?: (workspace: Workspace) => void;
}

/**
 * What the App lends Settings pages beyond `SettingsPageProps` (v0.8.2
 * WS-3a): the signed-in identity, sign-out, the App state some pages
 * show, and today's views that pages not yet ported still render. A page
 * reads it with `useSettingsHost()`. (The 0.7.7 SettingsBody renderer,
 * `renderLegacy`, went with its last page, Appearance, in WS-6a.)
 */
export interface SettingsHost {
  /** The Agents page (AgentsView, settings layout) until WS-4a. */
  renderAgents: () => ReactNode;
  /** The Automations and Connectors pages until WS-3c. */
  renderAutomations?: () => ReactNode;
  renderConnectors?: () => ReactNode;
  identity?: AppIdentity | null;
  onSignOut?: () => void;
  /** App state for Open With, Terminal and Archive (`useSettingsAppData`). */
  appData?: SettingsAppData;
}

const EMPTY_HOST: SettingsHost = {
  renderAgents: () => null,
};

const EMPTY_APP_DATA: SettingsAppData = { apps: [], terminalOptions: null, workspaces: [] };

const HostContext = createContext<SettingsHost>(EMPTY_HOST);

export function SettingsHostProvider({ host, children }: { host: SettingsHost; children: ReactNode }) {
  return <HostContext.Provider value={host}>{children}</HostContext.Provider>;
}

export function useSettingsHost(): SettingsHost {
  return useContext(HostContext);
}

/** The App state that Open With, Terminal and Archive show (`host.appData`;
 *  empty until the App passes it). */
export function useSettingsAppData(): SettingsAppData {
  return useSettingsHost().appData ?? EMPTY_APP_DATA;
}

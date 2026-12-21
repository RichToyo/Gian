/**
 * v0.8.2 WS-3c: how Automations and Connectors sit on the Settings shell's
 * List-detail page variant (settings/registry.ts page contract). The shell
 * draws the shared title row; these pages render only their list and detail
 * columns and put their header buttons on that row.
 *
 * The App renders both pages through `useSettingsHost()` (renderAutomations
 * and renderConnectors), so the registry items below mark the subtree as
 * "inside the shell". Rendered on their own (tests), the pages keep their
 * header buttons inline above the columns.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { SettingsHeaderActions } from '../settings/SettingsView.js';

const InSettingsShell = createContext(false);

/** Marks its children as rendered by the Settings shell (List-detail frame). */
export function ListDetailShell({ children }: { children: ReactNode }) {
  return <InSettingsShell.Provider value>{children}</InSettingsShell.Provider>;
}

/**
 * Header buttons of a List-detail page: on the shell's title row
 * (secondary first, primary last), or inline when rendered on its own.
 */
export function ListDetailHeaderActions({ children, testId }: { children: ReactNode; testId?: string }) {
  const inShell = useContext(InSettingsShell);
  if (inShell) return <SettingsHeaderActions>{children}</SettingsHeaderActions>;
  return <div className="a8-inline-head" data-testid={testId}>{children}</div>;
}

/**
 * How Agents, Automations and Connectors sit where they are shown. In Settings
 * it is the shell's List-detail page variant (settings/registry.ts page
 * contract): the shell draws the shared title row, and these pages render only
 * their list and detail columns and put their header buttons on that row.
 * Opened from the rail (v0.8.4), the list and the buttons are in the sidebar.
 *
 * The App renders both pages through `useSettingsHost()` (renderAutomations
 * and renderConnectors), so the registry items below mark the subtree as
 * "inside the shell". Rendered on their own (tests), the pages keep their
 * header buttons inline above the columns.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { SettingsHeaderActions } from '../settings/SettingsView.js';
import { Button } from '../ui/index.js';
import { InSlot, usePageSlots } from '../workbench/page-slots.js';

const InSettingsShell = createContext(false);

/** Marks its children as rendered by the Settings shell (List-detail frame). */
export function ListDetailShell({ children }: { children: ReactNode }) {
  return <InSettingsShell.Provider value>{children}</InSettingsShell.Provider>;
}

/** The button that adds one to the list. */
export interface AddAction {
  /** On the title row of Settings. */
  label: string;
  /** Its name and tooltip where it is only a "+", in the sidebar. */
  name: string;
  testId: string;
  onClick: () => void;
  /** Why it is off. */
  off?: { reason: string; describedBy: string } | null;
}

/**
 * Header buttons of a List-detail page, `add` last: on the shell's title row,
 * in the sidebar (`add` beside the title, the rest above the list), or inline
 * when rendered on its own.
 */
export function ListDetailHeaderActions({ children, add, testId }: { children?: ReactNode; add: AddAction; testId?: string }) {
  const inShell = useContext(InSettingsShell);
  const slots = usePageSlots();
  const state = { 'data-testid': add.testId, disabled: !!add.off, 'aria-describedby': add.off?.describedBy, onClick: add.onClick };
  if (slots) {
    return (
      <>
        <InSlot to={slots.actions}>
          <button type="button" className="tb-icon side-new" aria-label={add.name} title={add.off?.reason ?? add.name} {...state}><Plus aria-hidden /></button>
        </InSlot>
        {children && <InSlot to={slots.head}><div className="page-list-head">{children}</div></InSlot>}
      </>
    );
  }
  const content = <>{children}<Button variant="primary" size="sm" icon={<Plus />} title={add.off?.reason} {...state}>{add.label}</Button></>;
  if (inShell) return <SettingsHeaderActions>{content}</SettingsHeaderActions>;
  return <div className="a8-inline-head" data-testid={testId}>{content}</div>;
}

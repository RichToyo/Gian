import type { ReactNode } from 'react';
import { useT } from '../i18n/index.js';
import { SettingsNavList, type NavKey } from '../components/SettingsBody.js';

/**
 * Settings as a workbench tab (0.7.0 IDE shell): its own section list on
 * the left (Agents and MCP servers first) and the selected page beside it. The page adapts
 * to the pane it is in.
 */
export function SettingsTab({
  section,
  agentsActive,
  mcpActive = false,
  onSelect,
  onOpenAgents,
  onOpenMcp,
  children,
}: {
  section: NavKey;
  agentsActive: boolean;
  /** Settings › MCP servers is on screen. */
  mcpActive?: boolean;
  onSelect: (key: NavKey) => void;
  onOpenAgents: () => void;
  onOpenMcp?: () => void;
  /** The selected page. */
  children: ReactNode;
}) {
  const t = useT();
  return (
    <div className="settings-tab" data-testid="settings-tab">
      <nav className="set-nav section-list" aria-label={t('dock.settings')}>
        <SettingsNavList
          active={section}
          agentsActive={agentsActive}
          mcpActive={mcpActive}
          onSelect={onSelect}
          onOpenAgents={onOpenAgents}
          onOpenMcp={onOpenMcp}
        />
      </nav>
      {children}
    </div>
  );
}

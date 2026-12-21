import { createContext, useContext, useState, type ReactNode } from 'react';
import type { SystemConfig } from '@gian/shared';
import { refreshBots } from '../bots/bots-store.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationStoreOptional, waitForRunSettle } from '../operations/use-operations.js';
import { Switch } from '../ui/index.js';

/**
 * What the Settings shell lends the Agents page (v0.8.2 WS-4a): the rendered
 * config for the "Run bots" switch, which moved here from Settings › Chat
 * (owner decision Q6). App.tsx still renders AgentsView through
 * `useSettingsHost().renderAgents()`, so the registry page passes this down
 * by context. Outside the shell (tests, a standalone render) it is null and
 * the page draws its own title-row actions.
 */
export interface AgentsPageChrome {
  config: SystemConfig | null;
  /** Opens Settings › Updates ("Check for Gian updates", P7). */
  openUpdates?: () => void;
  /** Whether the owner is signed in to GitHub (the identity Profile & Account shows). */
  githubSignedIn?: boolean;
  /** Opens Settings › Profile & Account, where GitHub sign-in lives (WS-7). */
  openAccount?: () => void;
}

const ChromeContext = createContext<AgentsPageChrome | null>(null);

export function AgentsPageChromeProvider({ value, children }: { value: AgentsPageChrome; children: ReactNode }) {
  return <ChromeContext.Provider value={value}>{children}</ChromeContext.Provider>;
}

export function useAgentsPageChrome(): AgentsPageChrome | null {
  return useContext(ChromeContext);
}

/**
 * "Run bots" (moved from Settings › Chat): the same `settings.save` of
 * `assistants_enabled`, then the bot list is read again once the Host saved
 * it (a failed save reads back the unchanged state). Bots are on unless
 * turned off.
 */
export function RunBotsSwitch({ config }: { config: SystemConfig | null }) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const operations = useOperationStoreOptional();
  const saved = config?.assistants_enabled !== false;
  const [pending, setPending] = useState<boolean | null>(null);
  const checked = pending ?? saved;

  function setBotsEnabled(next: boolean) {
    setPending(next);
    const run = dispatch('settings.save', { patch: { assistants_enabled: next } });
    const settled = operations ? waitForRunSettle(operations, run.id) : Promise.resolve();
    void settled.then(() => refreshBots()).finally(() => setPending(null));
  }

  return (
    <span className="agp-runbots" id="settings-control-agents.bots">
      <span className="agp-runbots-label" id="agp-runbots-label">{t('agents.page.runBots')}</span>
      <Switch
        checked={checked}
        aria-labelledby="agp-runbots-label"
        aria-describedby="agp-runbots-hint"
        data-testid="settings-bots-enabled"
        disabled={!config}
        onCheckedChange={setBotsEnabled}
      />
      <span id="agp-runbots-hint" hidden>{t('settings.chat.bots.hint')}</span>
    </span>
  );
}

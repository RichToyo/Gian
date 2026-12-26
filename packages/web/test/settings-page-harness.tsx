import type { SystemConfig } from '@gian/shared';
import type { SettingsAppData, SettingsHost } from '../src/settings/host.js';
import type { SettingsItemKey } from '../src/settings/registry.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import { useOperationDispatch } from '../src/operations/use-operations.js';
import { renderWithOperations } from './operation-test-utils.js';

/**
 * Renders one Settings item the way the App does (v0.8.2 WS-3b): the real
 * SettingsView shell around the registry's page, with `patch` dispatching
 * `settings.save` like App's `patchSettings`. The tests that used to
 * render the 0.7.7 SettingsBody at a section render the page that holds
 * it now.
 */
export function renderSettingsPage(
  section: SettingsItemKey,
  config: SystemConfig | null,
  appData: Partial<SettingsAppData> = {},
  host: Partial<SettingsHost> = {},
) {
  function Harness({ config: current }: { config: SystemConfig | null }) {
    const dispatch = useOperationDispatch();
    return (
      <ContextMenuProvider><SettingsView
        location={{ section }}
        config={current}
        patch={partial => { dispatch('settings.save', { patch: partial }); }}
        onNavigate={() => {}}
        host={{
          renderAgents: () => null,
          appData: { apps: [], terminalOptions: null, workspaces: [], ...appData },
          ...host,
        }}
      /></ContextMenuProvider>
    );
  }
  const view = renderWithOperations(<Harness config={config} />);
  return { ...view, rerenderConfig: (next: SystemConfig | null) => view.rerender(<Harness config={next} />) };
}

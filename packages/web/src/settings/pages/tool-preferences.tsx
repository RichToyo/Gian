import type { SystemConfig, ToolPreferences } from '@gian/shared';
import { DEFAULT_TOOL_PREFERENCES } from '@gian/shared';

export type ToolKey = keyof ToolPreferences;

/**
 * The panels' tool preferences (`config.tools`, saved with `settings.save`
 * as one object). Ported from the 0.7.7 ToolSettingsPage: a change to one
 * tool sends the whole `tools` object with that tool's fields replaced.
 */
export function toolPreferences(config: SystemConfig, patch: (partial: Partial<SystemConfig>) => void) {
  const tools = config.tools ?? DEFAULT_TOOL_PREFERENCES;
  const update = <K extends ToolKey>(key: K, change: Partial<ToolPreferences[K]>) => {
    patch({ tools: { ...tools, [key]: { ...tools[key], ...change } } });
  };
  return { tools, update };
}

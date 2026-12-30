import { describe, expect, it } from 'vitest';
import { sortCatalogItems } from '../src/agents/catalog-model.js';

describe('sortCatalogItems', () => {
  it('sorts alphabetically by trimmed lowercase displayName with lowercase pluginId as tie-breaker without mutating input', () => {
    const input = [
      ({ pluginId: 'kimi', displayName: 'Kimi Code' }),
      ({ pluginId: 'io.acme.zeta', displayName: 'Acme' }),
      ({ pluginId: 'claude', displayName: 'Claude Code' }),
      ({ pluginId: 'io.acme.Alpha', displayName: ' acme ' }),
      ({ pluginId: 'grok', displayName: 'Grok Build' }),
      ({ pluginId: 'ai.deepseek.harness', displayName: 'DeepSeek Harness' }),
      ({ pluginId: 'codex', displayName: 'Codex' }),
      ({ pluginId: 'io.gian.antigravity', displayName: 'Antigravity' }),
    ];
    const snapshot = input.map(entry => entry.pluginId);
    const sorted = sortCatalogItems(input);
    expect(sorted.map(entry => entry.pluginId)).toEqual([
      'io.acme.Alpha',
      'io.acme.zeta',
      'io.gian.antigravity',
      'claude',
      'codex',
      'ai.deepseek.harness',
      'grok',
      'kimi',
    ]);
    expect(input.map(entry => entry.pluginId)).toEqual(snapshot);
  });
});

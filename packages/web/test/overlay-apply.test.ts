import { describe, expect, it } from 'vitest';
import type { SystemConfig, Workspace } from '@gian/shared';
import { applySettingsOverlays } from '../src/operations/settings.js';
import { applyWorkspaceOrderOverlay, applyWorkspaceOverlays } from '../src/operations/workspace.js';
import type { OptimisticOverlay } from '../src/operations/types.js';

function overlay(entityFieldKey: string, value: unknown): OptimisticOverlay {
  return { entityFieldKey, operationId: 'op-1', value, previous: null };
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'ws-1',
    name: 'Repo',
    path: '/tmp/repo',
    sort_order: 0,
    hidden: 0,
    pinned: 0,
    created_at: '2026-08-20T00:00:00.000Z',
    updated_at: '2026-08-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('applyWorkspaceOverlays / applyWorkspaceOrderOverlay', () => {
  it('overlays workspace fields', () => {
    const canonical = workspace();
    const merged = applyWorkspaceOverlays(canonical, [
      overlay('workspace:ws-1:pinned', 1),
    ]);
    expect(merged.pinned).toBe(1);
    expect(canonical.pinned).toBe(0);
  });

  it('reorders by overlay ids and keeps leftovers at the end', () => {
    const a = workspace({ id: 'a' });
    const b = workspace({ id: 'b' });
    const c = workspace({ id: 'c' });
    const list = [a, b, c];
    const reordered = applyWorkspaceOrderOverlay(list, ['c', 'a']);
    expect(reordered.map(row => row.id)).toEqual(['c', 'a', 'b']);
    expect(applyWorkspaceOrderOverlay(list, ['a', 'b', 'c'])).toBe(list);
  });
});

describe('applySettingsOverlays', () => {
  it('returns null unchanged and overlays matching settings fields', () => {
    expect(applySettingsOverlays(null, [overlay('settings:system:theme', 'dark')])).toBeNull();
    const config = { theme: 'light', locale: 'en' } as SystemConfig;
    const merged = applySettingsOverlays(config, [
      overlay('settings:system:theme', 'dark'),
    ]);
    expect(merged).not.toBe(config);
    expect(merged?.theme).toBe('dark');
  });

  it('lays each saved theme over the list by itself, so two saves in a row lose nothing', () => {
    const entry = (id: string, created_at: number) => ({ id, name: id.toUpperCase(), kind: 'slack', value: 'slack-surprise-rose-10-jade-lagoon-tomato', created_at });
    const { id: _id, ...added } = entry('c', 3);
    const config = { app_theme: 'saved-a', saved_themes: [entry('b', 2), entry('a', 1)] } as unknown as SystemConfig;
    const merged = applySettingsOverlays(config, [
      overlay('settings:system:saved_themes.c', added),
      overlay('settings:system:saved_themes.a', { name: 'Renamed' }),
      overlay('settings:system:saved_themes.b', null),
    ]) as unknown as { saved_themes: { id: string; name: string }[] };
    expect(merged.saved_themes.map(({ id, name }) => `${id} ${name}`)).toEqual(['c C', 'a Renamed']);
    expect((config as unknown as { saved_themes: unknown[] }).saved_themes).toHaveLength(2);
  });
});

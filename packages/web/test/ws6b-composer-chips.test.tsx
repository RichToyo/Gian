/**
 * v0.8.2 WS-6b, audit B-03: the session Composer's option controls are
 * bordered chips with a caret, and a read-only Composer (a Bot Worker's
 * transcript) shows them inert, without carets.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Session } from '@gian/shared';

import { Composer } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';

const loadProxyCapabilitiesMock = vi.fn();

vi.mock('../src/api.js', () => ({
  loadProxyModels: vi.fn(async () => [{
    id: 'gpt', model: 'gpt', displayName: 'GPT', description: '', hidden: false, isDefault: true,
    defaultThinking: 'high', supportedThinking: ['low', 'high'],
  }]),
  loadProxyCapabilities: (...args: unknown[]) => loadProxyCapabilitiesMock(...args),
  loadSlashCommands: vi.fn().mockResolvedValue([]),
  loadSessionSlashCommands: vi.fn().mockResolvedValue([]),
  loadNativeConfig: vi.fn().mockResolvedValue(null),
}));

const CAPABILITIES = {
  catalogRevision: 'rev-ws6b',
  input: [{ type: 'text' }],
  slashCommands: [],
  specialCatalogs: { model: 'model', thinking: 'thinking', approvalMode: 'approval' },
  configOptions: [
    { id: 'model', displayName: 'Model', binding: 'turn', control: 'select', required: false, defaultValue: 'gpt', choices: [{ value: 'gpt', displayName: 'GPT' }] },
    { id: 'thinking', displayName: 'Thinking', binding: 'turn', control: 'select', required: false, defaultValue: 'high', choices: [{ value: 'high', displayName: 'High' }] },
    { id: 'approval', displayName: 'Approval', binding: 'turn', control: 'select', required: false, defaultValue: 'ask', choices: [{ value: 'ask', displayName: 'Ask' }] },
  ],
};

const session = {
  id: 'session-codex', name: 'codex', type: 'coding', workspace_id: 'workspace-1', executor: 'codex', model: 'gpt',
  approval_mode: 'ask', thinking_effort: 'high', active_channel: 'web', status: 'idle', archived: 0,
  worktree_path: null, branch: null, base_branch: null, worktree_outcome: null, native_session_id: 'native-codex',
  service_tier: null, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [],
  created_at: '2026-07-29T00:00:00.000Z', updated_at: '2026-07-29T00:00:00.000Z',
} as unknown as Session;

function renderComposer(readOnly: boolean) {
  const onSetModel = vi.fn();
  render(
    <LocaleProvider locale="en">
      <Composer session={session} executor="codex" workspaceId="workspace-1" disabled={false} running={false}
                readOnly={readOnly} onSend={vi.fn()} onSendSkill={vi.fn()} onStop={vi.fn()} onQueueAdd={vi.fn()}
                onSetMode={vi.fn()} onSetModel={onSetModel} onSetEffort={vi.fn()} onSetNativeConfig={vi.fn()}
                onSetTurnConfig={vi.fn()} onSetServiceTier={vi.fn()} />
    </LocaleProvider>,
  );
  return { onSetModel };
}

describe('Composer option chips (WS-6b, B-03)', () => {
  beforeEach(() => {
    localStorage.clear();
    clearComposerCapabilityCaches();
    loadProxyCapabilitiesMock.mockReset();
    loadProxyCapabilitiesMock.mockResolvedValue(CAPABILITIES);
  });

  it('draws model and thinking as bordered chips with an icon and a caret that open a menu', async () => {
    renderComposer(false);
    const model = await screen.findByTestId('composer-model-chip');
    const thinking = screen.getByTestId('composer-thinking-chip');
    for (const chip of [model, thinking]) {
      expect(chip).toHaveClass('cmp-chip');
      expect(chip).toBeEnabled();
      expect(chip).toHaveAttribute('aria-haspopup');
      expect(chip).toHaveAttribute('aria-expanded', 'false');
      expect(chip.querySelector('.cmp-chip-caret')).not.toBeNull();
    }
  });

  it('keeps a read-only Composer read-only: the chips are disabled and lose their carets', async () => {
    renderComposer(true);
    const model = await screen.findByTestId('composer-model-chip');
    expect(model.closest('.composer-wrap')).toHaveClass('is-readonly');
    for (const chip of document.querySelectorAll<HTMLButtonElement>('.composer-bar .cmp-chip')) {
      expect(chip).toBeDisabled();
    }
    const css = readFileSync('src/components/composer/option-chips.css', 'utf8');
    expect(css).toMatch(/\.composer-wrap\.is-readonly[^{]*\.cmp-chip-caret[^{]*\{[^}]*display:\s*none/);
  });

  it('styles the chips with tokens only: a rounded inset ring, no ad-hoc colors', () => {
    const css = readFileSync('src/components/composer/option-chips.css', 'utf8');
    expect(css).toMatch(/border-radius:\s*var\(--r-md\)/);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|oklch\(/i);
  });
});

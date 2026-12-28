import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { renderSettingsPage } from './settings-page-harness.js';
import * as api from '../src/api.js';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { choose, optionsOf } from './select.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn().mockImplementation(async partial => ({ ...baseConfig(), ...partial })),
    loadProxyModels: vi.fn().mockResolvedValue([]),
  };
});

function baseConfig(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    host: '127.0.0.1', port: 8990, workspace_root: '~/Coding',
    theme: 'warm', accent: 'plum', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model: '', default_codex_effort: '',
    auth_username: '',
    external_editors: [],
    ...overrides,
  };
}

const vscodeOpener = { id: 'e1', name: 'VS Code', command: 'open', args: ['-a', 'VS Code', '{path}'] };

describe('Settings › Open With: apps', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('renders the empty-state hint when no apps are configured', () => {
    renderSettingsPage('openwith', baseConfig());
    expect(screen.getByText(/no apps configured/i)).toBeTruthy();
  });

  it('picking an installed app appends an `open -a` opener, at once: a person may leave the page right after', () => {
    renderSettingsPage('openwith', baseConfig(), { apps: ['VS Code', 'Sublime Text'] });
    const picker = screen.getByLabelText('Add application') as HTMLButtonElement;
    choose(picker, 'VS Code');
    expect(api.saveSettings).toHaveBeenCalled();
    const arg = (api.saveSettings as any).mock.calls.at(-1)[0] as Partial<SystemConfig>;
    expect(arg.external_editors!.length).toBe(1);
    expect(arg.external_editors![0]!.name).toBe('VS Code');
    expect(arg.external_editors![0]!.command).toBe('open');
    expect(arg.external_editors![0]!.args).toEqual(['-a', 'VS Code', '{path}']);
  });

  it('a configured app shows as a row and is filtered out of the picker', () => {
    renderSettingsPage('openwith', baseConfig({ external_editors: [vscodeOpener] }), { apps: ['VS Code', 'Sublime Text'] });
    // Configured app appears as a row (name only — no manual command/args fields).
    expect(within(screen.getByRole('region', { name: 'Applications' })).getByText('VS Code')).toBeVisible();
    expect(screen.queryByLabelText('Args')).toBeNull();
    // …and isn't offered again in the "Add application" picker.
    const picker = screen.getByLabelText('Add application') as HTMLButtonElement;
    const opts = optionsOf(picker).map(o => o.label);
    expect(opts).not.toContain('VS Code');
    expect(opts).toContain('Sublime Text');
  });

  it('without a list of installed apps it says so, instead of "Add one below" over nothing', () => {
    const { unmount } = renderSettingsPage('openwith', baseConfig(), { apps: [] });
    expect(screen.getByText(/none to pick from: the list of installed apps is empty/)).toBeInTheDocument();
    expect(screen.queryByText(/Add one below/)).toBeNull();
    expect(screen.queryByLabelText('Add application')).toBeNull();
    unmount();
    renderSettingsPage('openwith', baseConfig({ external_editors: [vscodeOpener] }), { apps: [] });
    expect(screen.getByText(/No other app to pick from/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /remove editor/i })).toBeEnabled();
  });

  it('Remove (✕) drops the app', () => {
    renderSettingsPage('openwith', baseConfig({ external_editors: [vscodeOpener] }), { apps: ['VS Code'] });
    fireEvent.click(screen.getByRole('button', { name: /remove editor/i }));
    const last = (api.saveSettings as any).mock.calls.at(-1)[0] as Partial<SystemConfig>;
    expect(last.external_editors).toEqual([]);
  });
});

describe('Settings › Open With: default apps', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function openAppOptionValues(): string[] {
    const selects = within(screen.getByRole('region', { name: 'Default app by file type' })).getAllByRole('combobox') as HTMLButtonElement[];
    return selects.flatMap(s => optionsOf(s).map(o => o.value));
  }

  it('offers only the system targets + the curated "Open with" apps — never the full scanned catalog', () => {
    renderSettingsPage('openwith', baseConfig({ external_editors: [vscodeOpener] }), { apps: ['VS Code', 'Photoshop', 'Xcode', 'Sublime Text'] });
    const values = openAppOptionValues();
    // Built-in system targets are always available.
    expect(values).toContain('@browser');
    expect(values).toContain('@newtab');
    expect(values).toContain('@finder');
    // The one app added to "Open with" is offered.
    expect(values).toContain('VS Code');
    // Scanned-but-not-curated apps must NOT leak in.
    expect(values).not.toContain('Photoshop');
    expect(values).not.toContain('Xcode');
    expect(values).not.toContain('Sublime Text');
  });

  it('keeps the current value selectable even when it is not in the "Open with" list', () => {
    // `code` defaults to the built-in TextEdit target; it must stay selectable
    // so the select has a matching option (not a blank value).
    renderSettingsPage('openwith', baseConfig({ external_editors: [], open_apps: { code: 'TextEdit' } }), { apps: ['Photoshop'] });
    expect(openAppOptionValues()).toContain('TextEdit');
    expect(openAppOptionValues()).not.toContain('Photoshop');
  });

  it('changing a category default saves the picked app', async () => {
    renderSettingsPage('openwith', baseConfig({ external_editors: [vscodeOpener] }), { apps: ['VS Code'] });
    const selects = within(screen.getByRole('region', { name: 'Default app by file type' })).getAllByRole('combobox') as HTMLButtonElement[];
    // First row is the `code` category.
    choose(selects[0]!, 'VS Code');
    expect(api.saveSettings).toHaveBeenCalled();
    const arg = (api.saveSettings as any).mock.calls.at(-1)[0] as Partial<SystemConfig>;
    expect(arg.open_apps!.code).toBe('VS Code');
  });
});

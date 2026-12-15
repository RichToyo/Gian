import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { SettingsBody, type NavKey } from '../src/components/SettingsBody.js';
import { renderWithOperations } from './operation-test-utils.js';

// 0.8 M8 cleanup: the M10 Settings view prints the page title itself, so a
// carried-over 0.7.7 page drops the heading of its first section (one title,
// not "Company IM / Company IM"). Later sections keep theirs.

function config(): SystemConfig {
  return {
    host: '127.0.0.1',
    port: 8991,
    workspace_root: '~/Coding',
    theme: 'warm',
    accent: 'ember',
    density: 'cozy',
    locale: 'en',
    font_scale_chrome: 'md',
    font_scale_chat: 'md', chat_font_size: 14, chat_font_family: 'system',
    font_scale_code: 'md',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '',
    default_claude_effort: '',
    default_codex_model: '',
    default_codex_effort: '',
    auth_username: '',
    external_editors: [],
  };
}

const visibleTitles = (section: string) => {
  const node = document.getElementById(`settings-section-${section}`);
  return node ? [...node.querySelectorAll('h3.s2-sectiontitle')].map(heading => heading.textContent) : [];
};

describe('Settings page title shows once (M8)', () => {
  it.each<[NavKey, string]>([
    ['remote', 'remote'],
    ['companyIm', 'companyIm'],
    ['appearance', 'appearance'],
    ['chat', 'chat'],
    ['notifications', 'notifications'],
  ])('drops the first section heading of %s inside the 0.8 view', (active, section) => {
    renderWithOperations(<SettingsBody config={config()} activeSection={active} listInPanel1 pageTitleShown />);
    expect(screen.getByTestId('settings-body')).toBeInTheDocument();
    expect(visibleTitles(section)).toEqual([]);
  });

  it('keeps later sections as sub-headings', () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="notifications" listInPanel1 pageTitleShown />);
    expect(visibleTitles('notifications')).toEqual([]);
    expect(visibleTitles('updates')).toEqual(['Updates']);
  });

  it('keeps every heading in the 0.7.7 Settings (no page title above)', () => {
    renderWithOperations(<SettingsBody config={config()} activeSection="remote" listInPanel1 />);
    expect(visibleTitles('remote')).toHaveLength(1);
  });
});

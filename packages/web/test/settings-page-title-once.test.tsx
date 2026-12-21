import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { renderSettingsPage } from './settings-page-harness.js';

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
  // v0.8.2 WS-3b: SettingsBody hosted Appearance only, so the other cases
  // left with their sections: Account moved to Profile & Account, Company IM
  // is the registry's own Company IM page, and Chat, Notifications and
  // Updates are registry pages whose first section has no heading of its
  // own (SettingsView prints the title once). "Keeps later sections as
  // sub-headings" checked Updates under Notifications; they are two pages
  // now (Notifications in App, Updates & About in Data).
  // v0.8.2 WS-6a: Appearance is a registry page too, so the last two cases
  // ("drops the first section heading of appearance inside the 0.8 view",
  // "keeps every heading in the 0.7.7 Settings") went with SettingsBody.
  // The page prints its title once and no 0.7.7 section heading.
  it('prints the Appearance title once, with no 0.7.7 section heading', () => {
    renderSettingsPage('appearance', config());
    expect(screen.getAllByRole('heading', { name: 'Appearance' })).toHaveLength(1);
    expect(visibleTitles('appearance')).toEqual([]);
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const cases = [
  ['src/styles/ide-shell.css', ['.cmdc span', '.side-head-title', '.files-pick-select', '.tab .tt, .tab-ghost .tt', '.ctx-menu']],
  ['src/styles/panels-v08.css', ['.p8-tab-main', '.s8-crumb', '.s8-crumbs']],
  ['src/styles/chat-head.css', ['.chat-head-title', '.ctitle b']],
  ['src/styles/panel-side-drawer.css', ['.psd-title']],
  ['src/styles/section-page.css', ['.section-switcher-title,\n.section-switcher-title.static']],
  ['src/styles/shell-v2.css', ['.runner-pop-name']],
  ['src/styles/gian-v2.css', ['.changes-base-row', '.changes-base-btn', '.changes-scope-menu button']],
  ['src/styles/settings-pages.css', ['.management-row .ui-row-label', '.management-row .ui-row-help']],
  ['src/styles/agents-settings.css', ['.as-q-win-lbl']],
  ['src/menubar/menubar.css', ['.mb-q-win-lbl']],
] as const;

function rule(css: string, selector: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^{}]+)\\}`));
  expect(match, selector).not.toBeNull();
  return match![1]!;
}

describe('single-line text descender clearance', () => {
  it.each(cases)('%s keeps clipped labels at a 1.3 line height', (file, selectors) => {
    const css = readFileSync(file, 'utf8');
    for (const selector of selectors) {
      expect(rule(css, selector), selector).toMatch(/(?:font\s*:[^;]*\/1\.3\s|line-height\s*:\s*1\.3\s*;)/);
    }
  });

  it('keeps context-menu ellipsis without shrinking its text line box', () => {
    const css = readFileSync('src/styles/ide-shell.css', 'utf8');
    expect(rule(css, '.ctx-label')).toContain('overflow: hidden');
    expect(rule(css, '.ctx-label')).toContain('text-overflow: ellipsis');
    expect(rule(css, '.ctx-menu')).toContain('font: 12.5px/1.3 var(--font-sans)');
    expect(rule(css, '.ctx-item')).toContain('height: 26px');
  });
});

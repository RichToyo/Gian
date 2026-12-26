// ONE EDGE BETWEEN THE PANES (v0.8.4). The sidebar and the panes touch in one
// box, parted by one line of 1px; Panel 2 is a box of its own beside it. A box
// has the only corners and the soft shadow over the window. No skin adds a
// ring, a shadow or a hairline of its own to any of them, which would draw a
// second line beside the first.
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';

const FILES = ['ide-shell.css', 'settings.css', 'skins/frame.css', 'skins/backdrop.css', 'skins/slack.css', 'skins/rail-scrim.css', 'skins/skins.css', 'skins/backdrop-skins.css', 'panels-v08.css', 'settings-v08.css'];
/** The selectors of a list; a comma inside :is() or :not() does not split. */
function split(list: string): string[] {
  let depth = 0;
  return [...list].reduce((parts, char) => {
    depth += Number(char === '(') - Number(char === ')');
    return char === ',' && depth === 0 ? [...parts, ''] : [...parts.slice(0, -1), parts.at(-1)! + char];
  }, ['']).map(part => part.trim());
}
const rules = FILES.flatMap(file => [...readFileSync(`src/styles/${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(match => ({ file, body: match[2]!, selectors: split(match[1]!).filter(selector => /\.(ide-sidebar|win|win-panes|win-main|pane-card|set-main|rpanel|pane|sash)(?![\w-])/.test(selector)) })));
const OUTLINE = /(?:^|[;\s])(box-shadow|border(?:-(?:top|right|bottom|left|color|width|style))?|outline|filter|backdrop-filter)\s*:\s*([^;]+)/g;

/** The outlines (shadow, border, outline, filter) that the rules matching
 *  `element` or its pseudo-element declare. */
function outlines(element: Element, pseudo = ''): string[] {
  return rules.flatMap(({ file, selectors, body }) => selectors
    .filter(selector => (/::[\w-]+$/.exec(selector)?.[0] ?? '') === pseudo && element.matches(selector.replace(/::[\w-]+$/, '')))
    .flatMap(() => [...body.matchAll(OUTLINE)].filter(([, , value]) => value!.trim() !== 'none').map(([, name, value]) => `${file} ${name}: ${value!.replace(/\s+/g, ' ').trim()}`)));
}
const at = (selector: string) => document.querySelector(selector)!;
/** What theme.ts sets on body. */
function show(skin: string, mode: 'light' | 'dark', gradient: 'on' | 'off', scrim: string | null) {
  for (const { name } of [...document.body.attributes]) document.body.removeAttribute(name);
  Object.entries({ 'data-skin': skin, 'data-theme': mode, 'data-window-gradient': gradient, ...(scrim && { 'data-rail-scrim': scrim }) }).forEach(([name, value]) => document.body.setAttribute(name, value));
}
const MODES = ['light', 'dark'] as const;

beforeEach(() => {
  document.body.innerHTML = `<div class="ide-app"><div class="win"><div class="win-panes"><div class="win-main"><aside class="ide-sidebar"></aside>
    <div class="wb-host"><div class="wb-main"><section class="pane" id="first"><div class="pane-card"></div></section><div class="sash"></div><section class="pane" id="second"><div class="pane-card"></div></section></div></div>
    <div class="set8-host"><div class="set-main"></div></div></div><aside class="rpanel"><div class="pane-card"></div></aside></div></div></div>`;
});

const skins = ['default-light', 'harbor', 'mulberry', 'slack-slackr', 'slack-surprise-rose-10-jade-lagoon-tomato', 'custom'];
const states = skins.flatMap(skin => MODES.flatMap(mode => (['on', 'off'] as const).flatMap(gradient =>
  (skin.startsWith('slack-') || skin === 'custom' ? [null, 'none', 'light', 'dark'] : [null]).map(scrim => [skin, mode, gradient, scrim] as const))));

describe('the edges of the panes', () => {
  it.each(states)('%s, %s mode, gradient %s, scrim %s: one, and it is the frame\'s', (skin, mode, gradient, scrim) => {
    show(skin, mode, gradient, scrim);
    // Panel 2's lies behind both boxes, so on the window alone.
    expect(outlines(at('.win-main'))).toEqual(['ide-shell.css box-shadow: var(--frame-shadow)']);
    expect(outlines(at('.rpanel'), '::before')).toEqual(['ide-shell.css box-shadow: var(--frame-shadow)']);
    // Between two panes of a box: a line, beside the sidebar and in a split.
    const line = ({ body }: { body: string }) => /width: var\(--frame-line\);\s*background: var\(--content-hairline, var\(--hairline\)\);/.test(body);
    expect(rules.filter(line).flatMap(({ selectors }) => selectors)).toEqual(['.ide-sidebar::after', '.sash::before']);
    for (const pane of ['.win', '.win-panes', '.ide-sidebar', '#first', '#second', '.pane-card', '.rpanel', '.rpanel > .pane-card', '.set8-host', '.set-main']) {
      expect(outlines(at(pane)), pane).toEqual([]);
      expect(outlines(at(pane), '::after'), pane).toEqual([]);
      if (pane !== '.rpanel') expect(outlines(at(pane), '::before'), pane).toEqual([]);
    }
  });

  it('only the two boxes have corners', () => {
    const rounded = rules.flatMap(({ selectors, body }) => /border(?:-\w+)*-radius\s*:\s*(?!0)/.test(body) ? selectors : [])
      .filter(selector => /\.(ide-sidebar|win|win-panes|win-main|pane-card|set-main|rpanel|pane)$/.test(selector));
    expect(rounded).toEqual(['.win-main', '.rpanel > .pane-card']);
  });
});

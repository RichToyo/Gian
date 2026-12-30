/**
 * Pointer, press, keyboard, choice and "not now" look the same in every list,
 * bar, menu and field (v0.8.5). The parts of src/ui have them once; this keeps
 * what a page paints itself in line.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const sheets = [...readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => /\.css$/.test(file) && !file.includes('skins/')).map(file => join('src', file)), '../chat-ui/styles/chat-ui.css'];
const rules = sheets.flatMap(file => [...readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ file: file.split('/').at(-1)!, selector: selector!.trim().replace(/\s+/g, ' '), body: body!.trim().replace(/\s+/g, ' ') })));
const on = (state: RegExp) => rules.filter(({ selector }) => state.test(selector));
const say = ({ file, selector }: { file: string; selector: string }) => `${file} ${selector}`;

describe('where the keyboard is', () => {
  it('has a ring by default, so that nothing is without one', () => {
    expect(rules.filter(({ selector }) => selector === ':where(:focus-visible)').map(({ file, body }) => [file, body]))
      .toEqual([['controls.css', 'outline: 2px solid var(--focus-ring); outline-offset: 2px;']]);
    // The menu bar panel loads the sheet too.
    expect(readFileSync('src/menubar/main.tsx', 'utf8')).toContain("import '../styles/controls.css';");
  });

  it('is shown in one color: the ring of the skin, on the sidebar its own, on dark pictures white', () => {
    const rings = on(/:focus/).flatMap(rule => [...rule.body.matchAll(/outline(?:-color)?: (?:2px solid )?([^;]+)/g)].map(([, value]) => ({ rule: say(rule), value: value! }))).filter(({ value }) => !/^(?:none|0)$/.test(value));
    expect(rings.length).toBeGreaterThan(40);
    expect(rings.filter(({ value }) => !['var(--focus-ring)', 'var(--sb-focus)'].includes(value))).toEqual([
      { rule: 'gian-v2.css .img-lightbox :is(button, a):focus-visible', value: 'var(--pic-ink)' },
      { rule: 'overlays.css .ui-toast :focus-visible', value: 'var(--text-inv)' },
      // The open row can have the ring's own color; its text can always be read on it.
      { rule: 'side-list.css .side-row:is([aria-current], [aria-selected="true"]):focus-visible', value: 'var(--sb-active-fg)' },
    ]);
  });

  it('is never hidden without another sign of it', () => {
    // What takes the ring away, and what shows the place instead.
    const instead: Record<string, RegExp> = {
      '.composer-rich-editor': /\.composer:focus-within/, '.composer-bar .context-usage-anchor': /context-usage-anchor:focus-visible/,
      '.emoji-search input': /\.emoji-search:focus-within/, '.cv-mp-row': /\.cv-mp-row:focus-visible/, '.cv-mp-pick .ui-check': /\.cv-mp-pick:has\(:focus-visible\)/,
      '.cv-sp-result': /\.cv-sp-result:focus-visible/, '.cv-sh-open': /\.cv-sh-open:focus-visible/, '.mb-spark rect': /\.mb-spark rect:focus-visible/,
      '.agent-arg-field': /\.agent-arg:focus-within|\.agent-arg-field/, '.browser-address input': /\.browser-address input:focus/,
      '.composer-native-select select, .composer-native-input input': /composer-native-/, '.ui-menu-field input:not([type="range"])': /\.ui-menu-field input:not\(\[type="range"\]\):focus/,
      '.ui-menu-filter input': /\.ui-menu-filter:focus-within/, '.ui-input, .ui-select': /\.ui-input:is\(:focus/, '.ui-input-box > input': /\.ui-input:is\(:focus, :focus-within\)/,
      '.tm-item:focus-visible': /\.tm-item:focus-visible \.tm-tick/, '.side-sash, .rp-sash, .sash': /\.side-sash:focus-visible::after/, '.sash': /\.sash:focus-visible::after/, '.pane-resize': /\.pane-resize:focus-visible \+ \.right-pane::after/,
      '.crop8-stage': /\.crop8-stage:focus-visible/, '.ui-pick-row': /\.ui-pick-row:focus-visible/, '.rail-go:focus-visible': /\.rail-go:focus-visible \.rail-ic/,
      '.chat-column [data-author="user"]:focus-visible': /\[data-author="user"\]:focus-visible \.user-text/, '.bot-memory .bot-memory-source': /bot-memory-source/, '.s8-goto-field input': /\.s8-goto-field/, '.ui-name-field:focus': /\.ui-name-field:focus/,
    };
    // The caret alone says it: one line to write in that has the whole head, and the search over the app.
    const caret = ['.pal-input', '.ns-title-input'];
    // Never a stop of the Tab key: a frame, a list or a heading gets the focus by code, so that the next Tab starts there.
    const byCode = ['.cv-sp-results', '.mb-panel:focus', '.conn-form h3', '.ui-menu', '.cv-profile', '.img-lightbox:focus', '.ui-dialog-frame', '.right-pane-title'];
    const hidden = rules.filter(({ body }) => /outline(?:-width)?: (?:none|0)(?:;|$| )/.test(body)).map(({ selector }) => selector);
    expect([...new Set(hidden)].filter(selector => !instead[selector] && !caret.includes(selector) && !byCode.includes(selector))).toEqual([]);
    for (const [selector, sign] of Object.entries(instead)) expect(rules.some(rule => sign.test(rule.selector)), `${selector}: ${sign}`).toBe(true);
  });
});

describe('under the pointer, chosen, and not now', () => {
  it('a row or a sign without a ground of its own gets the one hover of the skin', () => {
    // These have a ground at rest and get a step darker, or lie on something else than the page.
    const own = ['.ui-filter-chip', '.imc-card-main', '.cs-sha-btn', '.message-inline-reference', '.composer-inline-reference', '.cv-rx-add', '.msg-file-att', '.cmdc', '.browser-address input', 'button.file-head'];
    expect(on(/:hover(?!\))/).filter(({ body }) => /background: (?:var\(--surface(?:-2|-3)?\)|oklch\(from var\(--text\))/.test(body))
      .filter(({ selector }) => !own.some(name => selector.includes(name)) && !/\.tm-/.test(selector)).map(say)).toEqual([]);
  });

  it('what cannot be used now is grey and has the usual pointer, not half gone', () => {
    expect(rules.filter(({ body }) => /cursor: not-allowed/.test(body)).map(say)).toEqual([]);
    // Send is measured so (S4); the picture view lies on black.
    expect(on(/:disabled/).filter(({ body }) => /opacity: ?0?\.\d/.test(body)).map(say)).toEqual([
      'gian-v2.css .img-lightbox-step:disabled', 'composer.css .composer-bar .composer-send:disabled:not([aria-busy="true"])',
    ]);
  });
});

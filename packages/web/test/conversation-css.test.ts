// 0.7.3 regressions guarded for the 0.7.4 conversation views (fix on
// codex/fix-073-font-hover): the .cv-* chat containers follow the chat font
// size setting (--chat-zone-scale) through the type tokens, and hovering
// never changes layout (a hover only toggles visibility/opacity/colors).
// The rendered check (computed sizes at two settings, 0px hover delta) is
// harness/check-conversation-layout.mjs.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Tests run from packages/web (as the other stylesheet tests).
const read = (name: string) => readFileSync(`src/styles/${name}`, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));
// Every container that holds text people wrote. The thread drawers (thread
// and thread list, PanelSideDrawer) dropped .cv-pane in 0.8 and fell back to
// the UI size; Later, Drafts and Home (.cv-list-view) never followed it.
const CONTAINERS = ['.cv-col', '.cv-pane', '.cv-threads', '.cv-thread-drawer', '.cv-list-view', '.cv-forward-note'];

describe('conversation typography follows the chat font size', () => {
  const tokens = rules(read('tokens.css'));

  it('declares the type tokens on the .cv-* chat containers', () => {
    const typeScale = tokens.find(rule => rule.body.includes('--fz-13: calc(14px * var(--zone-scale, 1))'))!;
    for (const container of CONTAINERS) expect(typeScale.selector.split(',').map(part => part.trim())).toContain(container);
  });

  it('drives their --zone-scale from --chat-zone-scale', () => {
    const chat = tokens.filter(rule => /--zone-scale:\s*var\(--chat-zone-scale/.test(rule.body))
      .flatMap(rule => rule.selector.split(',').map(part => part.trim()));
    for (const container of CONTAINERS) expect(chat).toContain(container);
  });

  it('gives the containers a chat-scaled base size for text without its own token', () => {
    const base = rules(read('conversations.css')).find(rule => rule.selector === CONTAINERS.join(', '))!;
    expect(base.body).toMatch(/font-size:\s*var\(--fz-13\)/);
  });

  // The rendered check measures it; this one names the rule when it breaks.
  it('sets message words and every composer in the Chat font family', () => {
    const chatFont = 'var(--chat-font-family, var(--font-sans))';
    const sheets = [...rules(read('conversations.css')), ...rules(readFileSync('src/im-composer/im-composer.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''))];
    const written = ['.cv-composer textarea', '.cv-composer .cv-rich-editor .imc-input', '.cv-composer.imc-v2 .cv-rich-editor .imc-input',
      '.cv-composer.imc-v2 .cv-rich-editor .imc-placeholder', '.cv-followed-reply-stub', '.cv-followed-latest',
      '.cv-li-txt', '.cv-forward-note textarea'];
    for (const selector of written) {
      const fonts = sheets.filter(rule => rule.selector.split(',').map(part => part.trim()).includes(selector))
        .flatMap(rule => [...rule.body.matchAll(/(?:^|[;\s])font(?:-family)?:\s*([^;]+)/g)].map(match => match[1]!));
      // The last one wins: these selectors are written the same way each time.
      expect(fonts.at(-1), selector).toContain(chatFont);
    }
  });

  it('uses type tokens, never fixed px, for every font size in conversations.css', () => {
    const fixed = rules(read('conversations.css'))
      .filter(rule => /font(-size)?\s*:[^;]*\d(\.\d+)?px/.test(rule.body))
      .map(rule => rule.selector);
    expect(fixed).toEqual([]);
  });
});

describe('DM presence dots', () => {
  const css = rules(read('conversations.css'));
  const rule = (selector: string) => css.find(item => item.selector.split(',').map(part => part.trim()).includes(selector))!.body;

  it('shows active idle and working bots as solid green', () => {
    for (const state of ['idle', 'working']) {
      const body = rule(`.cv-presence[data-presence="${state}"]`);
      expect(body).toMatch(/background:\s*var\(--ok\)/);
      expect(body).not.toMatch(/inset/);
    }
  });

  it('shows paused and offline bots as hollow grey', () => {
    for (const state of ['paused', 'offline']) {
      const body = rule(`.cv-presence[data-presence="${state}"]`);
      expect(body).toMatch(/background:\s*var\(--surface-3\)/);
      expect(body).toMatch(/inset 0 0 0 1\.6px var\(--hairline-2\)/);
    }
  });
});

describe('hovering a conversation row never moves the layout', () => {
  it('changes no display, size, spacing or position on :hover / :focus-within', () => {
    const layout = /(^|;|\s)(display|width|height|min-width|min-height|max-width|margin[\w-]*|padding[\w-]*|position|font-size|font-weight|gap|border(-width)?|flex[\w-]*)\s*:/;
    const moving = rules(read('conversations.css'))
      .filter(rule => /:hover|:focus-within/.test(rule.selector) && layout.test(rule.body))
      .map(rule => rule.selector);
    expect(moving).toEqual([]);
  });

  // v0.8.2 WS-5b: "View thread ›" shows at rest, as in the mockup (im.md §6);
  // it is never hidden or removed, so hovering cannot move the line.
  it('shows the thread hint at rest (never hidden or removed)', () => {
    const css = rules(read('conversations.css'));
    const hint = css.find(rule => rule.selector === '.cv-tl-go')!;
    expect(hint.body).not.toMatch(/visibility:\s*hidden/);
    expect(hint.body).not.toMatch(/display:\s*none/);
    expect(hint.body).not.toMatch(/opacity:\s*0/);
  });
});

// v0.8.4 removed Company IM; its last rules (.ima-*, .imb-*) went after it.
describe('company-im-view.css holds only what the local IM uses', () => {
  const sheet = readFileSync('src/conversations/company-im-view.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const code = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file))
    .map(file => readFileSync(`src/${file}`, 'utf8')).join('\n');

  it('has a caller for every class', () => {
    const classes = new Set([...sheet.matchAll(/\.(im[abc][\w-]*)/g)].map(match => match[1]!));
    expect(classes.size).toBeGreaterThan(0);
    expect([...classes].filter(name => !new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(code))).toEqual([]);
  });

  it('keeps every animation it and the typing dots name', () => {
    const named = [...`${sheet}\n${read('conversations.css')}`.matchAll(/animation:[^;}]*?\b(ima-[a-z]+)/g)].map(match => match[1]!);
    expect(named).toContain('ima-dot');
    for (const name of named) expect(sheet).toContain(`@keyframes ${name} `);
  });
});

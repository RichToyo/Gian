// 0.7.3 regressions guarded for the 0.7.4 conversation views (fix on
// codex/fix-073-font-hover): the .cv-* chat containers follow the chat font
// size setting (--chat-zone-scale) through the type tokens, and hovering
// never changes layout (a hover only toggles visibility/opacity/colors).
// The rendered check (computed sizes at two settings, 0px hover delta) is
// harness/check-conversation-layout.mjs.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PRESENCE } from '../src/ui/states.js';

// Tests run from packages/web (as the other stylesheet tests).
const read = (name: string) => readFileSync(`src/styles/${name}`, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');
// A message's row: one sheet for IM and the transcript.
const ROW = '../../../chat-ui/styles/message-row.css';
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));
// Every container that holds text people wrote. The thread drawers (thread
// and thread list, PanelSideDrawer) dropped .cv-pane in 0.8 and fell back to
// the UI size; Later, Drafts and Home (.cv-list-view) never followed it.
// v0.8.5: what opens on the right is one pane (.right-pane) and no .cv-pane.
const CONTAINERS = ['.cv-col', '.cv-threads', '.cv-thread-drawer', '.cv-list-view', '.cv-forward-note'];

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
    const sheets = [...rules(read('conversations.css')), ...rules(readFileSync('src/components/composer/composer.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''))];
    const written = ['.composer', '.cv-followed-reply-stub', '.cv-followed-latest',
      '.cv-li-txt', '.cv-forward-note textarea'];
    for (const selector of written) {
      const fonts = sheets.filter(rule => rule.selector.split(',').map(part => part.trim()).includes(selector))
        .flatMap(rule => [...rule.body.matchAll(/(?:^|[;\s])font(?:-family)?:\s*([^;]+)/g)].map(match => match[1]!));
      // The last one wins: these selectors are written the same way each time.
      expect(fonts.at(-1), selector).toContain(chatFont);
    }
    // What is typed takes the box's own font.
    expect(sheets.filter(rule => /\.composer-rich-(?:editor|placeholder|paragraph)/.test(rule.selector) && /(?:^|[;\s])font(?:-family)?:/.test(rule.body))).toEqual([]);
  });

  it.each([
    ['conversations.css', []],
    // Emoji to click on: buttons, and no words.
    ['message-row.css', ['.cv-rc .e']],
    [ROW, []],
  ])('uses type tokens, never fixed px, for every font size in %s', (name, buttons) => {
    const fixed = rules(read(name))
      .filter(rule => /font(-size)?\s*:[^;]*\d(\.\d+)?px/.test(rule.body))
      .map(rule => rule.selector);
    expect(fixed).toEqual(buttons);
  });

  // v0.8.5: a row's words go along with the setting through one name.
  it('a message row takes its text size, and each size beside it, from the setting', () => {
    const css = rules(read(ROW));
    const names = css.find(rule => rule.selector === '.cv-view, .cv-threads, .cv-list-view, .transcript')!.body;
    expect(names).toMatch(/--msg:\s*calc\(14px \* var\(--chat-zone-scale, 1\)\)/);
    for (const name of ['--msg-small', '--msg-meta', '--msg-row-line']) expect(names, name).toMatch(new RegExp(`${name}:\\s*calc\\(var\\(--msg\\)`));
    expect(css.find(rule => rule.selector === '.cv-main')!.body).toMatch(/font-size:\s*var\(--msg\)/);
  });
});

describe('DM presence dots', () => {
  const css = rules(read('status.css'));
  const rule = (selector: string) => css.find(item => item.selector.split(',').map(part => part.trim()).includes(selector))!.body;

  it('shows active idle and working bots as solid green', () => {
    expect([PRESENCE.idle, PRESENCE.running]).toEqual(['here', 'here']);
    expect(rule('.ui-presence')).toMatch(/background:\s*var\(--st-here\)/);
    expect(rule('.ui-presence')).not.toMatch(/inset/);
  });

  it('shows paused and offline bots as hollow grey', () => {
    expect([PRESENCE.paused, PRESENCE.offline]).toEqual(['away', 'away']);
    const body = rule('.ui-presence[data-presence="away"]');
    expect(body).toMatch(/background:\s*none/);
    expect(body).toMatch(/inset 0 0 0 1\.5px var\(--st-neutral\)/);
  });
});

describe('hovering a conversation row never moves the layout', () => {
  it('changes no display, size, spacing or position on :hover / :focus-within', () => {
    const layout = /(^|;|\s)(display|width|height|min-width|min-height|max-width|margin[\w-]*|padding[\w-]*|position|font-size|font-weight|gap|border(-width)?|flex[\w-]*)\s*:/;
    const moving = ['conversations.css', 'message-row.css', ROW, 'content-head.css', 'right-pane.css'].flatMap(name => rules(read(name)))
      .filter(rule => /:hover|:focus-within/.test(rule.selector) && layout.test(rule.body))
      .map(rule => rule.selector);
    expect(moving).toEqual([]);
  });

  // v0.8.5: "View thread" takes the place of the last reply's time under the
  // pointer. Both lie in one cell of a grid and only fade, so nothing moves.
  it('puts the thread hint in the place of the time, and only fades them', () => {
    const css = rules(read(ROW));
    expect(css.find(rule => rule.selector === '.cv-tl-say')!.body).toMatch(/display:\s*grid/);
    expect(css.find(rule => rule.selector === '.cv-tl-say > *')!.body).toMatch(/grid-area:\s*1 \/ 1/);
    // (The line of a turn's steps is the same bar, with words of its own.)
    const said = css.filter(rule => /\.cv-tl-(go|sub)/.test(rule.selector) && !/data-state/.test(rule.selector) && !/tabular-nums/.test(rule.body));
    expect(said.length).toBeGreaterThan(1);
    for (const rule of said) expect(rule.body.trim()).toMatch(/^opacity:\s*[01];$/);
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
    const named = [...`${sheet}\n${read('message-row.css')}\n${read(ROW)}`.matchAll(/animation:[^;}]*?\b(ima-[a-z]+)/g)].map(match => match[1]!);
    expect(named).toContain('ima-dot');
    for (const name of named) expect(sheet).toContain(`@keyframes ${name} `);
  });
});

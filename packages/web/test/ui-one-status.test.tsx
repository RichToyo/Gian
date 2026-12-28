// One way to show a status (v0.8.5): ui/states.ts says how a state looks,
// ui/Status.tsx draws it, styles/status.css paints it wherever it stands. These
// checks keep a page from drawing a dot, a chip or a count of its own again.
// The colours on every theme: status-ink.test.ts.
import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { WORK_STATUS, workStatus, type WorkWord } from '../src/presentation/work-status.js';
import { Chip, Count, Presence, Spinner, Status } from '../src/ui/index.js';
import { PRESENCE, STATUS, type PresenceState, type StatusState } from '../src/ui/states.js';
import { keepStillInTheBack } from '../src/ui/still.js';

const files = (end: RegExp) => readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => end.test(file)).map(file => file.replaceAll('\\', '/')).sort();
const read = (file: string) => readFileSync(`src/${file}`, 'utf8');
const plain = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const rulesOf = (css: string) => [...plain(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body!.trim().replace(/\s+/g, ' ') }));
const status = read('styles/status.css');
const STATES = Object.keys(STATUS) as StatusState[];
const inApp = (node: React.ReactNode) => render(<LocaleProvider locale="en">{node}</LocaleProvider>);

/** What the pages' stylesheets have, without status.css and the generated colours. */
const pages = files(/\.css$/).filter(file => !/styles\/status\.css$|skins\/(skins|backdrop-skins)\.css$/.test(file)).flatMap(file => rulesOf(read(file)).map(rule => ({ ...rule, file: file.split('/').at(-1)! })));

describe('the table of states', () => {
  it.each(STATES)('%s has a word, a colour that is painted, and all three forms', state => {
    const word = EN[`status.${state}`];
    expect(word, `status.${state}`).toBeTruthy();
    const { tone } = STATUS[state];
    for (const [selector, part] of [[`.ui-tone-${tone}`, 'color:'], [`.ui-dot.ui-tone-${tone}, .ui-spin.ui-tone-${tone}, .ui-tone-${tone}::before`, 'color:'], [`.ui-tone-${tone}:not(.ui-word)`, '--tone-fill:']]) expect(rulesOf(status).find(rule => rule.selector === selector)?.body, selector).toContain(part);
    const { container } = inApp(<><Status state={state} as="dot" /><Status state={state} /><Status state={state} as="chip" /></>);
    expect(container.querySelectorAll(`[data-state="${state}"].ui-tone-${tone}`)).toHaveLength(3);
    // A chip and a word say the state; a dot has it for a screen reader and in its tooltip.
    expect(screen.getAllByText(word!)).toHaveLength(2);
    expect(screen.getByRole('img', { name: word! })).toHaveAttribute('data-tip', word!);
  });

  it('amber is for what somebody has to do, and nothing else', () => {
    expect(STATES.filter(state => STATUS[state].tone === 'warning')).toEqual(['needs', 'decide', 'setup']);
    expect(STATES.filter(state => STATUS[state].tone === 'danger')).toEqual(['failed']);
  });

  it('no two states look alike as a dot with the same word, and each has its own word', () => {
    const words = STATES.map(state => EN[`status.${state}`]);
    expect(new Set(words).size).toBe(words.length);
  });

  it('every word work has for its state leads to a state of the table, and so does every corner', () => {
    for (const [word, state] of Object.entries(WORK_STATUS)) expect(STATES, word).toContain(state);
    for (const state of Object.keys(PRESENCE)) expect(STATES).toContain(state);
  });

  it('a word from another version of the Host claims nothing, and neither does work that is over without a result', () => {
    expect(workStatus('reviewing' as WorkWord)).toBe('unknown');
    expect(workStatus('ended')).toBe('ended');
    for (const state of ['unknown', 'ended'] as const) expect(STATUS[state], state).toEqual({ tone: 'neutral', ring: true });
    inApp(<Status state={workStatus('reviewing' as WorkWord)} />);
    expect(screen.getByText('Unknown')).toBeInTheDocument();
  });

  it('nothing but the table says how a state looks', () => {
    const own = files(/\.tsx?$/).filter(file => !file.startsWith('ui/')).flatMap(file => [...read(file).matchAll(/['"`\s](ui-(?:dot|word|chip|spin|presence|count|av|tone-\w+)(?:-sm)?)(?=['"`\s])/g)].map(match => `${file} ${match[1]}`));
    expect(own).toEqual([]);
  });
});

describe('the parts', () => {
  it('a dot is only silent where its word stands beside it', () => {
    inApp(<><Status state="failed" as="dot" beside /><Status state="done" as="dot">3 results</Status></>);
    expect(screen.queryByRole('img', { name: 'Failed' })).toBeNull();
    expect(screen.getByRole('img', { name: '3 results' })).toBeInTheDocument();
  });

  it.each(Object.keys(PRESENCE) as PresenceState[])('the corner of an avatar says %s for a screen reader, or leaves it to its row', state => {
    inApp(<><Presence state={state} says><img alt="" /></Presence><Presence state={state}><img alt="" /></Presence></>);
    expect(screen.getAllByRole('img', { name: EN[`status.${state}`] })).toHaveLength(1);
  });

  it('a count is capped, can say itself in words, and an amber one has the amber of "Needs you"', () => {
    const { container } = inApp(<><Count n={128} label="128 unread" /><Count n={2} kind="needs" /><Count n={0} /></>);
    expect(screen.getByLabelText('128 unread')).toHaveTextContent('99+');
    expect(container.querySelector('[data-kind="needs"]')).toHaveClass('ui-tone-warning');
  });

  it('only a state has a mark: a label with the same shape has none', () => {
    const { container } = inApp(<><Status state="ready" as="chip" /><Chip>Built-in</Chip></>);
    expect([...container.querySelectorAll('.ui-chip')].map(chip => chip.hasAttribute('data-state'))).toEqual([true, false]);
    expect(rulesOf(status).filter(({ selector, body }) => /::before/.test(selector) && /content:/.test(body)).map(({ selector }) => selector)).toEqual(['.ui-dot, .ui-word::before, .ui-chip[data-state]::before']);
  });

  it('the sign of work alone is no news for a screen reader', () => {
    const { container } = inApp(<Spinner />);
    expect(container.querySelector('.ui-spin')).toHaveAttribute('aria-hidden', 'true');
  });

  it('a dot that leaves its word to the page has text beside it', () => {
    const lone: string[] = [];
    for (const file of files(/\.tsx$/).filter(name => !name.startsWith('ui/'))) {
      const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const walk = (node: ts.Node) => {
        ts.forEachChild(node, walk);
        if (!ts.isJsxSelfClosingElement(node) || node.tagName.getText() !== 'Status' || !node.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'beside')) return;
        let around: ts.Node = node.parent;
        while (!ts.isJsxElement(around) && !ts.isJsxFragment(around) && around.parent) around = around.parent;
        const beside = ts.isJsxElement(around) || ts.isJsxFragment(around)
          ? around.children.filter(child => !(child.pos <= node.pos && child.end >= node.end) && (ts.isJsxText(child) ? child.text.trim() : !ts.isJsxExpression(child) || child.expression)) : [];
        if (beside.length === 0) lone.push(file);
      };
      walk(source);
    }
    expect(lone).toEqual([]);
  });
});

describe('a page paints no sign of its own', () => {
  const TONE = /var\(--(?:ok|warn|warn-text|danger|info|accent|accent-text|badge-bg|st-[\w-]+)[,)]/;
  const SOFT = /background(?:-color)?:[^;]*var\(--(?:ok|warn|danger|info|accent)-soft\)/;
  const ROUND = /border-radius: (?:50%|var\(--r-pill\)|999px)/;
  const found = (test: (rule: (typeof pages)[number]) => boolean) => [...new Set(pages.filter(test).map(({ file, selector }) => `${file} ${selector}`))].sort();

  it('no dot: nothing small and round in a colour', () => {
    expect(found(({ body }) => {
      const width = Number(/(?:^|[ ;])width: ([\d.]+)px/.exec(body)?.[1] ?? 99);
      return width <= 14 && ROUND.test(body) && /background/.test(body);
    })).toEqual([
      // Parts of a control, a ring that shows an amount, dots that type, and a drawing of a theme.
      'appearance.css .apr-ct-pv-dot',
      'composer.css .context-usage-ring',
      'gian-v2.css .tm-tick',
      'message-row.css .cv-typing i',
    ]);
  });

  it('no chip: nothing round on a status tint', () => {
    expect(found(({ body }) => ROUND.test(body) && SOFT.test(body))).toEqual([]);
  });

  it('nothing named after a status has a status colour', () => {
    const NAME = /(?:^|[-.])(?:dot|pill|badge|chip|status|state|presence|unread|count|spin|spinner)(?![\w-])/;
    /** What a control has while it is pressed, open, chosen or under the pointer. */
    const CONTROL = /aria-(?:pressed|expanded)|:hover|\.(?:on|active)(?![\w-])/;
    expect(found(({ selector, body }) => !CONTROL.test(selector) && NAME.test(selector.replace(/\[[^\]]*\]/g, '')) && new RegExp(`(?:^|[; ])(?:color|background(?:-color)?):[^;]*(?:${TONE.source}|var\\(--(?:ok|warn|danger|info|accent)-soft\\))`).test(body))).toEqual([
      // A drawing of a theme.
      'appearance.css .apr-ct-pv-dot',
      // Lines that say what went wrong or what is awaited, and a button to it.
      'conversations.css .cv-followed-status[data-tone="failed"]',
      'message-row.css .cv-live-status[data-state="waiting"]',
      // A button over the messages: "New messages".
      'message-row.css .cv-pill',
      'im-composer.css .imc-tile-state[data-tone="fail"]',
      // Git's letters: added, modified, deleted, renamed. And a role.
      'im-panels.css .cv-mp-badge[data-role="owner"]',
    ].sort());
  });

  it('nothing turns or breathes but the shared marks and what stands for content', () => {
    expect(found(({ body }) => /animation:[^;]*\b[\w-]*(?:spin|rot|breathe?|pulse)\b/.test(body.replace(/var\([^()]*\)/g, '')))).toEqual([
      // A list that is not there yet.
      'bots-v08.css .b8-skel-bubble, .b8-skel-bar, .b8-skel-composer',
    ]);
  });

  it('a page says where a sign stands, not how it looks', () => {
    const PART = /\.ui-(?:dot|word|spin|presence|count|chip)(?![\w-])/;
    const LOOK = /(?:^|[; ])(?:color|background|border|box-shadow|width|animation|font-weight|opacity)[\w-]*:/;
    expect(found(({ selector, body }) => selector.split(/,(?![^(]*\))/).some(part => PART.test(part.trim().split(/[\s>+~]+(?![^(]*\))/).at(-1)!)) && LOOK.test(body))).toEqual([]);
  });
});

describe('what moves', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a dot stands still with Reduce Motion and in a window without the keyboard; a ring never does', () => {
    const on = (part: string) => rulesOf(status).filter(({ selector, body }) => selector.includes(part) && !selector.includes('data-still') && /animation:/.test(body)).map(({ body }) => /animation: ([^;]+)/.exec(body)![1]);
    // With Reduce Motion --time-work is 0 and --time-spin 2.4 s (one-set-of-times.test.ts).
    expect(on('.ui-dot.is-moving')).toEqual(['ui-breathe var(--time-work) ease-in-out infinite']);
    expect(on('.ui-word.is-turning')).toEqual(['ui-spin var(--time-spin) linear infinite']);
    expect(rulesOf(status).filter(({ selector }) => /data-still/.test(selector))).toEqual([{ selector: ':root[data-still] .ui-dot.is-moving, :root[data-still] .ui-word.is-moving::before, :root[data-still] .ui-chip.is-moving::before', body: 'animation: none;' }]);
    // The window can be in sight without the keyboard: a ring at rest would look as if Gian hangs.
    expect(rulesOf(status).filter(({ selector, body }) => /ui-spin|is-turning/.test(selector) && /animation(?:-play-state)?:[^;]*(?:none|paused)/.test(body))).toEqual([]);
    let front = true;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => front);
    const root = document.documentElement;
    const stop = keepStillInTheBack();
    expect(root).not.toHaveAttribute('data-still');
    front = false; act(() => { window.dispatchEvent(new Event('blur')); });
    expect(root).toHaveAttribute('data-still');
    front = true; act(() => { window.dispatchEvent(new Event('focus')); });
    expect(root).not.toHaveAttribute('data-still');
    front = false; window.dispatchEvent(new Event('blur')); stop();
    expect(root).not.toHaveAttribute('data-still');
  });

  it('is asked for in both windows', () => {
    for (const file of ['App.tsx', 'menubar/MenubarRoot.tsx']) expect(read(file)).toContain('useEffect(keepStillInTheBack, []);');
  });
});

describe('the sizes, as measured', () => {
  it('a count is 18 high, 12 bold, with 9 to each side; a dot 8 or 6; a corner 12', () => {
    const sizes = read('styles/sizes.css');
    for (const [name, value] of [['--count-h', '18px'], ['--count-pad', '9px'], ['--dot', '8px'], ['--dot-sm', '6px'], ['--presence', '12px'], ['--presence-dot', '8px'], ['--presence-in', '2px']]) expect(sizes).toMatch(new RegExp(`${name}: ${value};`));
    expect(rulesOf(status).find(({ selector }) => selector === '.ui-count')!.body).toContain('font: 700 var(--fs-meta)/1');
  });

  it('your own corner on the rail is 9, with its centre 4 in from the avatar\'s corner', () => {
    const { body } = rulesOf(read('styles/side-rail.css')).find(({ selector }) => selector === '.rail-avatar')!;
    expect(body).toContain('--presence: 13.5px; --presence-dot: 9px; --presence-in: 4px;');
    // and both the dot and the hole around it take their place from there
    expect(rulesOf(status).find(({ selector }) => selector === '.ui-presence')!.body).toMatch(/right: calc\(var\(--presence-x, var\(--presence-in\)\) - var\(--presence-dot\) \/ 2\); bottom: calc\(var\(--presence-y, var\(--presence-in\)\) - var\(--presence-dot\) \/ 2\);/);
    expect(rulesOf(status).find(({ selector }) => selector === '.ui-av > :first-child')!.body.match(/calc\(100% - var\(--presence-[xy], var\(--presence-in\)\)\)/g)).toHaveLength(4); // both ways to write the mask
  });
});

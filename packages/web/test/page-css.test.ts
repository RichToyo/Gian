/**
 * One page, section and row (v0.8.5): ui/Page.tsx draws them, styles/page.css
 * has their looks and sizes.css their sizes. jsdom has no layout, so this
 * reads the stylesheets; the browser comparison measures the same on the page.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const files = (end: RegExp) => readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => end.test(file)).sort();
const read = (file: string) => readFileSync(`src/${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const sizes = Object.fromEntries([...read('styles/sizes.css').matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!]));
const page = read('styles/page.css');
const [wide, narrow = '', ...rest] = page.split(/@container ui-page/);
const rulesOf = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body!.trim() }));
const says = (selector: string) => rulesOf(wide!).filter(rule => rule.selector === selector).map(rule => rule.body).join(' ');

describe('the page', () => {
  it('starts at the pane’s left edge and is as wide as a line stays easy to read', () => {
    expect([sizes['--page-w'], sizes['--page-side'], sizes['--page-side-near']]).toEqual(['640px', '28px', '16px']);
    expect(says('.ui-page')).toContain('max-width: calc(var(--page-w) + 2 * var(--page-side));');
    expect(says('.ui-page')).not.toMatch(/margin/);
    expect(says('.ui-page-title')).toContain('font: var(--fw-black) var(--fs-dialog)/var(--lh-dialog)');
  });

  it('has one line between two sections, and none anywhere else', () => {
    expect(says('.ui-section ~ .ui-section')).toBe('margin-top: var(--section-below); padding-top: var(--section-above); border-top: 1px solid var(--hairline);');
    expect([sizes['--section-below'], sizes['--section-above'], sizes['--row-gap']]).toEqual(['16px', '20px', '8px']);
    expect(rulesOf(page).filter(({ body }) => /(?:^|[;\s])(?:border(?:-\w+)?|box-shadow|background)\s*:/.test(body)).map(({ selector }) => selector)).toEqual([
      '.ui-section ~ .ui-section',
      // A row that opens is a button: nothing at rest, and a ground under the pointer or while it is the one that is open.
      '.ui-open', 'button.ui-open:hover', '.is-current > .ui-open, .is-current > button.ui-open:hover',
      // What is no row: the one somebody came for, a step's number, a command to read, and what isn't saved, over the page.
      '.ui-row.is-marked', '.ui-step', '.ui-step.is-on', '.ui-code', '.ui-savebar',
    ]);
  });

  it('a word at the end of a row gets shorter before it leaves the page', () => {
    const word = rulesOf(read('styles/status.css')).filter(({ selector }) => selector === '.ui-word').map(({ body }) => body).join(' ');
    for (const part of ['min-width: 0;', 'max-width: 100%;', 'text-overflow: ellipsis;']) expect(word).toContain(part);
    expect(says('.ui-row-control')).toContain('max-width: 70%;');
    expect(says('.ui-row-value')).toContain('text-overflow: ellipsis;');
  });

  it('puts a control under its words in a narrow page, by the page’s own width', () => {
    expect(says('.ui-page')).toContain('container: ui-page / inline-size;');
    expect(narrow).toContain('(max-width: 480px)');
    expect(rest.map(part => /\([^)]*\)/.exec(part)![0])).toEqual(['(max-width: 240px)']);
    const under = rulesOf(narrow.slice(narrow.indexOf('{') + 1)).find(({ selector }) => selector.endsWith('> .ui-row-control') && !selector.includes('leading'))!;
    expect(under.selector).toBe('.ui-row:not(.is-inline, :has(> .ui-row-control > :is(.ui-switch, .ui-ibtn):only-child)) > .ui-row-control');
    expect(under.body).toContain('flex: 1 1 100%;');
    expect(under.body).toContain('justify-content: flex-start;');
  });
});

describe('one file for them', () => {
  it('no other sheet draws a page, a section or a row', () => {
    const found = files(/\.css$/).filter(file => file !== 'styles/page.css').flatMap(file => rulesOf(read(file))
      .filter(({ selector }) => /\.ui-(?:page|section|row)(?![\w])/.test(selector)).map(({ selector }) => `${file.replace('styles/', '')} ${selector}`));
    // The guide on the empty main page hides its sections in a sliver of a column;
    // index.css says when the scrollbar of a page and of every other pane shows.
    expect([...new Set(found.map(line => line.split(' ')[0]))].sort()).toEqual(['getting-started.css', 'index.css']);
  });

  it('the older rows, cards and switches are gone', () => {
    const old = /(?<![\w-])(?:card8|cap8|row8(?:-text|-ctl)?|foot8|chip8|seg8|sw8|hint8|inset8|s2-help|s2-subhead|catalog-item|set-nav-(?:item|profile|label)|set-chip|management-row)(?![\w-])/;
    expect(files(/\.(?:css|tsx?)$/).filter(file => old.test(read(file)))).toEqual([]);
    expect(files(/\.css$/).filter(file => /settings-/.test(file))).toEqual([]);
  });

  it('no page has a card', () => {
    expect(files(/\.(?:css|tsx)$/).filter(file => /<Card\b|ui-card|(?<![\w-])(?:bp8|agp|agl|c8|a8)-/.test(read(file)))).toEqual([]);
  });
});

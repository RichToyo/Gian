import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const css = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, '');
const rules = (source: string) => [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));
const rule = (source: string, selector: string) => rules(source)
  .find(item => item.selector.split(',').map(part => part.trim()).includes(selector))?.body ?? '';

// v0.8.5: what IM shows is as wide as its pane, on every page: a conversation,
// Threads, Later and Drafts
// (the owner wants the whole width, and a table or a line of code has the room
// it needs). Until 0.8.4 every page had a column of 760 in the middle.
describe('the pages of IM are as wide as their pane', () => {
  const conversations = css('src/styles/conversations.css');
  const rows = css('../chat-ui/styles/message-row.css') + css('src/styles/message-row.css');

  it.each([
    ['Threads', 'src/conversations/FollowedThreadsView.tsx', 1],
    ['Later', 'src/conversations/SavedViews.tsx', 2],
    ['Drafts', 'src/conversations/SavedViews.tsx', 2],
  ])('%s has the head of every page and the shared content geometry', (_name, path, count) => {
    const source = read(path);
    expect(source.match(/<ContentHead/g)).toHaveLength(count);
    expect(source.match(/cv-list-content/g)).toHaveLength(count);
  });

  it('a conversation has no column: neither its rows nor what is around them is capped', () => {
    for (const selector of ['.cv-scroll', '.cv-rows', '.cv-daybox', '.cv-msg', '.cv-main']) {
      expect(rule(rows, selector), selector).not.toBe('');
      expect(rule(rows, selector), selector).not.toMatch(/max-width/);
    }
    expect(rule(conversations, '.cv-col')).not.toMatch(/max-width/);
    // Nor by a rule for them anywhere else.
    const capped = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.css')).flatMap(name => rules(css(`src/${name}`)))
      .filter(item => /(^|[;\s])max-width:(?!\s*(none|100%))/.test(item.body)).flatMap(item => item.selector.split(',').map(part => part.trim()))
      .filter(selector => /\.(cv-scroll|cv-rows|cv-daybox|cv-msg|cv-main)$/.test(selector));
    expect(capped).toEqual([]);
  });

  it('nor has a list page: its content starts at 16, under the title', () => {
    const body = rule(conversations, '.cv-list-content');
    expect(body).toMatch(/padding-inline:\s*16px/);
    expect(body).not.toMatch(/max-width/);
    expect(rule(conversations, '.cv-list-view')).not.toMatch(/max-width/);
    expect(rule(conversations, '.cv-list-scroll')).toMatch(/overflow-y:\s*auto/);
    expect(rule(conversations, '.cv-list-scroll')).not.toMatch(/max-width/);
    expect(rule(conversations, '.cv-threads-list')).toMatch(/overflow-y:\s*auto/);
    expect(rule(conversations, '.cv-threads-list')).not.toMatch(/max-width/);
  });
});

describe('a wide table', () => {
  const chat = css('../chat-ui/styles/chat-ui.css');

  it('the two scrollers are what the rows measure their pane by', () => {
    expect(rule(css('src/styles/message-row.css'), '.cv-scroll')).toMatch(/container:\s*chat-pane \/ inline-size/);
    const session = rule(css('src/styles/gian-v2.css'), '.main-scroll');
    expect(session).toMatch(/container:\s*chat-pane \/ inline-size/);
    expect(session).toMatch(/position:\s*relative/);
    expect(rule(css('src/styles/right-pane.css'), '.right-pane-body')).not.toMatch(/container:/);
  });

  it('scrolls inside its message, on touch too', () => {
    const base = rule(chat, '.md-table-scroll');
    expect(base).toMatch(/width:\s*100%/);
    expect(base).toMatch(/max-width:\s*100%/);
    expect(base).toMatch(/overflow-x:\s*auto/);
    expect(base).toMatch(/-webkit-overflow-scrolling:\s*touch/);
    // v0.8.5: a row of IM is as wide as its pane, so there is nothing to break
    // out into. In the column of Bots and Sessions there is: chat-column.css.
    expect(chat).not.toMatch(/data-wide|100cqi/);
  });

  it('preserves readable cell wrapping instead of compressing columns', () => {
    const cells = rule(chat, '.msg-text.md td');
    expect(cells).toMatch(/min-width:\s*8ch/);
    expect(cells).toMatch(/max-width:\s*40ch/);
    expect(cells).toMatch(/white-space:\s*normal/);
    expect(cells).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

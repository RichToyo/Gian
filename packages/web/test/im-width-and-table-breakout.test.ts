import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const css = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, '');
const rules = (source: string) => [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));
const rule = (source: string, selector: string) => rules(source)
  .find(item => item.selector.split(',').map(part => part.trim()).includes(selector))?.body ?? '';

describe('IM utility reading columns', () => {
  const conversations = css('src/styles/conversations.css');

  it.each([
    ['Home', 'src/conversations/HomeView.tsx', 1],
    ['Threads', 'src/conversations/FollowedThreadsView.tsx', 1],
    ['Later', 'src/conversations/SavedViews.tsx', 2],
    ['Drafts', 'src/conversations/SavedViews.tsx', 2],
  ])('%s uses the shared centered content geometry', (_name, path, count) => {
    const source = read(path);
    expect(source.match(/cv-list-head/g)).toHaveLength(count);
    expect(source.match(/cv-list-content/g)).toHaveLength(count);
  });

  it('caps headers and content at the existing chat column without capping the page or scrollers', () => {
    for (const selector of ['.cv-list-head', '.cv-list-content']) {
      const body = rule(conversations, selector);
      expect(body).toMatch(/width:\s*100%/);
      expect(body).toMatch(/max-width:\s*var\(--chat-col\)/);
      expect(body).toMatch(/margin-inline:\s*auto/);
      expect(body).toMatch(/padding-inline:\s*20px/);
    }
    expect(rule(conversations, '.cv-list-view')).not.toMatch(/max-width/);
    expect(rule(conversations, '.cv-list-scroll')).toMatch(/overflow-y:\s*auto/);
    expect(rule(conversations, '.cv-list-scroll')).not.toMatch(/max-width/);
    expect(rule(conversations, '.cv-threads-list')).toMatch(/overflow-y:\s*auto/);
    expect(rule(conversations, '.cv-threads-list')).not.toMatch(/max-width/);
  });

  it('gives company-IM Later and Drafts the same treatment', () => {
    const source = read('src/company-im/view/Later.tsx');
    expect(source.match(/ima-pane ima-utility-pane/g)).toHaveLength(2);
    const company = css('src/company-im/view/company-im-view.css');
    for (const selector of ['.ima-utility-pane > .ima-head', '.ima-home']) {
      const body = rule(company, selector);
      expect(body).toMatch(/width:\s*100%/);
      expect(body).toMatch(/max-width:\s*var\(--chat-col, 760px\)/);
      expect(body).toMatch(/margin-inline:\s*auto/);
    }
  });
});

describe('Markdown table breakout geometry', () => {
  const chat = css('../chat-ui/styles/chat-ui.css');

  it('establishes inline containment only on the two main chat scroll viewports', () => {
    expect(rule(css('src/styles/conversations.css'), '.cv-scroll')).toMatch(/container:\s*chat-pane \/ inline-size/);
    const session = rule(css('src/styles/gian-v2.css'), '.main-scroll');
    expect(session).toMatch(/container:\s*chat-pane \/ inline-size/);
    expect(session).toMatch(/position:\s*relative/);
    expect(rule(css('src/styles/conversations.css'), '.cv-pane-body')).not.toMatch(/container:/);
  });

  it('keeps the default wrapper clamped and touch-scrollable in threads and other narrow contexts', () => {
    const base = rule(chat, '.md-table-scroll');
    expect(base).toMatch(/width:\s*100%/);
    expect(base).toMatch(/max-width:\s*100%/);
    expect(base).toMatch(/overflow-x:\s*auto/);
    expect(base).toMatch(/-webkit-overflow-scrolling:\s*touch/);
    expect(chat).toContain('@container chat-pane (min-width: 840px)');
    expect(chat).not.toMatch(/\.cv-pane-body[^{]*\.md-table-scroll/);
  });

  it('breaks measured wide tables out symmetrically with bounded pane-relative width', () => {
    const breakout = rules(chat).find(item => item.selector.includes('.md-table-scroll[data-wide="true"]'));
    expect(breakout?.selector).toContain('.main-scroll .transcript');
    expect(breakout?.selector).toContain('.cv-scroll .cv-rows');
    expect(breakout?.body).toMatch(/width:\s*min\(calc\(100cqi - 48px\), 1120px\)/);
    expect(breakout?.body).toMatch(/max-width:\s*min\(calc\(100cqi - 48px\), 1120px\)/);
    expect(breakout?.body).toMatch(/margin-inline:\s*calc\(\(100% - min\(calc\(100cqi - 48px\), 1120px\)\) \/ 2\)/);
  });

  it.each([
    ['Session', 20, 0],
    ['IM with avatar gutter', 24, 48],
  ])('%s breakout stays inside the pane padding', (_name, padding, gutter) => {
    for (const paneWidth of [888, 1000, 1200, 1400, 1920]) {
      const containerWidth = paneWidth - padding * 2;
      const rowsWidth = Math.min(760, containerWidth);
      const proseWidth = rowsWidth - gutter - (gutter ? 6 : 0);
      const rowsLeft = padding + (containerWidth - rowsWidth) / 2;
      const tableWidth = Math.min(containerWidth - 48, 1120);
      const tableLeft = rowsLeft + gutter + (proseWidth - tableWidth) / 2;
      const tableRight = tableLeft + tableWidth;
      expect(tableLeft).toBeGreaterThanOrEqual(padding);
      expect(tableRight).toBeLessThanOrEqual(paneWidth - padding);
    }
  });

  it('preserves readable cell wrapping instead of compressing columns', () => {
    const cells = rule(chat, '.msg-text.md td');
    expect(cells).toMatch(/min-width:\s*8ch/);
    expect(cells).toMatch(/max-width:\s*40ch/);
    expect(cells).toMatch(/white-space:\s*normal/);
    expect(cells).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

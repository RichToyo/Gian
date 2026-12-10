// t076-md (remote-web counterpart of packages/web/test/conversation-markdown.test.tsx):
// a bot conversation's message body was a bare `.rw-ch-bd` (fixed
// `font: 400 14px/1.55`) under the global `* { margin: 0; padding: 0 }`
// reset, so its Markdown had browser-default headings (2em bold), no list
// indent or bullets, no block gaps, UA `monospace` (Courier) code at body
// size and unstyled quotes/tables/links. The body now carries the session
// transcript's classes (`msg-text md`) and @gian/chat-ui styles it, in the
// channel and in its thread, as in the Remote session view.
import { readFileSync } from 'node:fs';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from './render-app.js';
import { FIXTURE_SCENARIOS } from '../src/scenarios.js';
import { fixtureUuid } from '../src/controller/channel-fixture.js';

const isSessionMarkdown = (body: Element) => body.classList.contains('msg-text') && body.classList.contains('md');

describe('bot conversation Markdown uses the session transcript classes', () => {
  it('every message body in the channel and in an open thread is .msg-text.md', async () => {
    const user = userEvent.setup();
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    const log = await screen.findByTestId('bot-channel');
    const inChannel = [...log.querySelectorAll('.rw-ch-bd')];
    expect(inChannel.length).toBeGreaterThan(0);
    expect(inChannel.filter(body => !isSessionMarkdown(body))).toEqual([]);
    await user.click(screen.getByTestId(`thread-link-${fixtureUuid('morning')}`));
    const thread = await screen.findByTestId('channel-thread');
    await within(thread).findByText('Safari on macOS.');
    const inThread = [...thread.querySelectorAll('.rw-ch-bd')];
    expect(inThread.length).toBeGreaterThan(0);
    expect(inThread.filter(body => !isSessionMarkdown(body))).toEqual([]);
  });
});

// Comments stripped; selector/body pairs of the flat rules.
const read = (path: string) => readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body! }));
const parts = (selector: string) => selector.split(',').map(part => part.trim());

describe('bot conversation Markdown CSS guard', () => {
  it('remote-web.css sets no type on .rw-ch-bd and styles no Markdown elements under it', () => {
    const own = rules(read('src/styles/remote-web.css')).filter(rule => parts(rule.selector).some(part => /\.rw-ch-bd\b/.test(part)));
    const body = own.filter(rule => parts(rule.selector).includes('.rw-ch-bd'));
    expect(body).toHaveLength(1);
    expect(body[0]!.body).not.toMatch(/(^|;|\s)(font[\w-]*|line-height|letter-spacing|word-spacing)\s*:/);
    // Under the body only the first/last-child margin resets it shares with
    // the question card, and state colours on the row — never element styles.
    for (const part of own.flatMap(rule => parts(rule.selector)).filter(part => /\.rw-ch-bd\s+\S|\.rw-ch-bd\s*>/.test(part))) {
      expect(part).toMatch(/^\.rw-ch-bd > :(first|last)-child$/);
    }
  });

  it('loads @gian/chat-ui styles (the .msg-text.md rules) before remote-web.css', () => {
    const main = readFileSync('src/main.tsx', 'utf8');
    const chat = main.indexOf("import '@gian/chat-ui/styles.css';");
    expect(chat).toBeGreaterThan(-1);
    expect(chat).toBeLessThan(main.indexOf("import './styles/remote-web.css';"));
    const chatUi = rules(read('../chat-ui/styles/chat-ui.css'));
    const styled = (selector: string) => chatUi.some(rule => parts(rule.selector).includes(selector));
    for (const element of ['h1', 'h2', 'h3', 'ul', 'pre', 'blockquote', 'table', 'th', 'a']) expect(styled(`.msg-text.md ${element}`), element).toBe(true);
    expect(styled('.msg-text.md > * + *')).toBe(true);
    expect(chatUi.find(rule => parts(rule.selector).includes('.msg-text code'))!.body).toMatch(/font-family:\s*var\(--font-mono\)/);
  });
});

// t077-md: the body reads at the Remote session's chat scale (17.5px), not
// the page's 14px — it is a chat zone like `.rw-app .transcript`.
describe('bot conversation Markdown at the session scale', () => {
  it('.rw-ch-bd redeclares the --fz-* tokens and is a 1.25 zone in .rw-app, as the transcript', () => {
    const tokens = rules(read('src/styles/tokens.css'));
    const typeScale = tokens.find(rule => rule.body.includes('--fz-13: calc(14px * var(--zone-scale, 1))'))!;
    expect(parts(typeScale.selector)).toEqual(expect.arrayContaining(['.transcript', '.rw-ch-bd']));
    const zone = rules(read('src/styles/remote-web.css')).find(rule => /--zone-scale:\s*1\.25/.test(rule.body) && parts(rule.selector).includes('.rw-app .transcript'))!;
    expect(parts(zone.selector)).toContain('.rw-app .rw-ch-bd');
  });
});

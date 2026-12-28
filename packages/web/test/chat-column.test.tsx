// The column of Bots and Sessions (v0.8.5, owner: "a workbench, not a chat room"). One name on the
// page decides whether a conversation is a column in the middle of its pane; the sheet of that name
// touches nothing else, so IM and the page of another computer keep their whole width, their faces
// and their names. What it looks like is measured in a real browser: harness/check-chat-column.mjs.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const SHEET = 'src/styles/chat-column.css';
const bare = (css: string) => css.replace(/\/\*[\s\S]*?\*\/|@import [^;]+;/g, '');
const rules = [...bare(read(SHEET)).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim(), body: body!.trim() }));
const rule = (selector: string) => rules.find(one => one.selector === selector)?.body ?? '';
const files = (dir: string, end: RegExp) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(name => end.test(name)).map(name => `${dir}/${name}`);

describe('the column of a conversation in Bots and Sessions', () => {
  it('is a name on the page of a session, a bot, a Worker, a side chat and a run of an automation, and of nothing in IM', () => {
    expect(files('src', /\.tsx$/).filter(path => /className=(?:"|\{`)[^"`]*\bchat-column\b/.test(read(path))).sort()).toEqual([
      'src/botsv8/BotSkeleton.tsx',         // … while a bot's conversation loads
      'src/components/SideChatDock.tsx',
      'src/views/ScheduleForkTranscript.tsx',
      'src/views/SessionMain.tsx',          // a session, a bot and a Worker, wherever they are open
    ]);
  });

  it('is told in one sheet, and every rule there begins with that name', () => {
    expect(rules.map(one => one.selector).filter(selector => !/^(\.chat-column\b|@property --col-free$|from$)/.test(selector))).toEqual([]);
    for (const path of [...files('src', /\.css$/), ...files('../chat-ui/styles', /\.css$/), ...files('../remote-web/src', /\.css$/)]) {
      if (path !== SHEET) expect(bare(read(path)), path).not.toMatch(/chat-column|--col-free|--row-free|--bubble/);
    }
  });

  it('is --chat-col wide, for the words and for the box, and gives way in a narrow pane', () => {
    expect(rule('.chat-column')).toMatch(/--composer-max-width:\s*var\(--chat-col\)/);
    expect(rule('.chat-column > *')).toBe('--col-free: max(0px, (100cqi - var(--chat-col)) / 2);');
    expect(rule('.chat-column .transcript')).toMatch(/max-width:\s*calc\(var\(--chat-col\) \+ 2 \* var\(--msg-edge\)\)/);
  });

  it('lets a wide table of an answer out of it, and nothing else: code, pictures and differences scroll in the column', () => {
    const out = rules.filter(one => /100cqi/.test(one.body) && !/--col-free/.test(one.body));
    expect(out.map(one => one.selector)).toEqual(['.chat-column [data-author="agent"] > .cv-main > .msg-text > .md-table-scroll']);
    // As wide as its cells ask for, not as the words, and never wider than the pane.
    expect(out[0]!.body).toMatch(/width: max-content; min-width: 100%; max-width: max\(100%, min\(100cqi - 48px, 1120px\)\)/);
    expect(rules.filter(one => /code|img|diff|pre\b/.test(one.selector))).toEqual([]);
  });

  it('has the words of the owner in a bubble of at most 88 % of it, with a table of all of it', () => {
    expect(rules.filter(one => /--bubble-most:/.test(one.body)).map(one => [one.selector, /--bubble-most: ([^;]+)/.exec(one.body)![1]])).toEqual([
      ['.chat-column', '88%'], ['.chat-column [data-author="user"]:has(.md-table-scroll)', '100%']]);
  });

  it('has them at the right end, their time under them, and a jump lights the bubble, not the row', () => {
    expect(rule('.chat-column [data-author="user"] > .cv-main')).toMatch(/justify-items: end;/);
    expect(rule('.chat-column [data-author="user"].find-target-flash:has(.user-text)')).toMatch(/animation: none; box-shadow: none; background: none;/);
    expect(rule('.chat-column [data-author="user"].find-target-flash .user-text')).toMatch(/animation: bubble-flash/);
  });

  it('copies what was said, without the names and times around it', () => {
    const none = rules.filter(one => /user-select: none/.test(one.body));
    expect(none.map(one => one.selector)).toEqual(['.chat-column :is(.visually-hidden, .cv-when, .cv-from, .cv-foot, .cv-acts)']);
  });

  it('gives what stands over the box the edges of the box', () => {
    const over = rules.find(one => one.selector.includes('.queue-drawer'))!;
    expect(over.body).toMatch(/margin-inline:\s*max\(var\(--comp-side\), var\(--col-free\)\)/);
    for (const name of ['.queue-drawer', '.translation-error', '.bot-agent-notice', '.session-banner', '.sidechat-banner', '.ui-alert']) expect(over.selector).toContain(name);
  });

  it('a line such as "This Worker is archived." keeps away from the tabs over it', () => {
    const banner = /\.session-banner \{([^}]*)\}/.exec(bare(read('src/styles/coding.css')))![1]!;
    expect(/margin-block:\s*(\d+)px/.exec(banner)?.[1]).toBe('12');
  });
});

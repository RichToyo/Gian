// The two sides of a conversation in Bots and Sessions (v0.8.5): what the agent was told is a bubble
// at the right, its answers stand at the left, and nobody's face or name is drawn. A screen reader
// still hears who speaks, and words that a bot gave its Worker say so to everybody.
// How it is laid out: chat-column.test.tsx and harness/check-chat-column.mjs.
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { Transcript } from '../src/transcript/Transcript.js';
import { agentLook, useAuthors } from '../src/transcript/authors.js';
import type { TranscriptItem } from '../src/types.js';

const NOON = new Date(2026, 11, 14, 12, 0).getTime(), HOUR = 3_600_000;
const say = (id: string, kind: 'user' | 'assistant', turn: number, at: number): TranscriptItem => ({ kind, id, text: `words ${id}`, exec: 'codex', ts: at, turn });
const items = [say('a', 'user', 1, NOON), say('b', 'user', 1, NOON + 1000), say('c', 'assistant', 1, NOON + 2000), say('d', 'user', 2, NOON + HOUR), say('e', 'assistant', 2, NOON + HOUR + 1000)];
const session = { agent_name: 'Codex Work', executor: 'codex' };
type Bot = NonNullable<Parameters<typeof useAuthors>[1]>;
const inbox: Bot = { id: 'b1', name: 'Inbox' };

const seen: unknown[] = [];
function Page({ bot = null, boss = null }: { bot?: Bot | null; boss?: Bot | null }) {
  const authors = useAuthors(agentLook(session), bot, boss);
  seen.push(authors);
  return <Transcript items={items} pending={false} onApprove={vi.fn()} authors={authors} />;
}
const rows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.cv-msg[data-author]')];
const heard = (container: HTMLElement) => rows(container).map(row => row.querySelector('.cv-main > .visually-hidden')!.textContent);
afterEach(() => { seen.length = 0; });

describe('the two sides of a conversation', () => {
  it('a session has no face and no name on it, and a screen reader hears one at every message', () => {
    const { container } = render(<Page />);
    expect(heard(container)).toEqual(['You', 'You', 'Codex Work', 'You', 'Codex Work']);
    expect(container.querySelectorAll('.cv-gut, .cv-hd, .cv-from, img, svg[class*="avatar"]')).toHaveLength(0);
    expect(container.textContent).not.toContain('BOT');
  });

  it('without a message the page says plainly what starts the work', () => {
    const { container } = render(<LocaleProvider locale="en"><Transcript items={[]} pending={false} onApprove={vi.fn()} authors={null} /></LocaleProvider>);
    expect(container.querySelector('.transcript-empty')).toHaveTextContent(/^The work starts with your first message\.$/);
  });

  it('a bot answers under its own name', () => {
    expect(heard(render(<Page bot={inbox} />).container)).toEqual(['You', 'You', 'Inbox', 'You', 'Inbox']);
  });

  it('what a bot told its Worker has the bot over it at every group, also far down the page, and is never the owner’s bubble', () => {
    const { container } = render(<Page boss={inbox} />);
    expect(heard(container)).toEqual(['Inbox', 'Inbox', 'Codex Work', 'Inbox', 'Codex Work']);
    expect(rows(container).map(row => row.querySelector('.cv-from-bot b')?.textContent ?? null)).toEqual(['Inbox', null, null, 'Inbox', null]);
    expect(rows(container).map(row => row.dataset.shown === 'true')).toEqual([true, true, false, true, false]);
    expect(container.textContent).not.toContain('You');
  });

  it('a page that is drawn again for something else draws no row again: its sides are the same object', () => {
    const { rerender } = render(<Page boss={inbox} />);
    rerender(<Page boss={{ ...inbox }} />);
    expect(new Set(seen).size).toBe(1);
    rerender(<Page boss={{ ...inbox, name: 'Mail' }} />);
    expect(new Set(seen).size).toBe(2);
  });
});

// A transcript as rows (v0.8.5): who wrote each, which goes on from the one
// above, where a day begins, where the steps stand, and the one bar over them.

import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { groupIntoBlocks, Transcript } from '../src/transcript.js';
import { transcriptRows } from '../src/transcript-rows.js';
import type { RowTarget } from '../src/row-acts.js';
import { formatTime } from '../src/utils.js';
import type { ApprovalItem, CommandItem, MsgItem, StatusItem, TranscriptItem } from '../src/types.js';

const NOON = new Date(2026, 4, 4, 12, 0).getTime();
const MIN = 60_000;
const say = (id: string, kind: 'user' | 'assistant', turn: number, at: number, extra: Partial<MsgItem> = {}): MsgItem =>
  ({ kind, id, text: id, exec: 'claude', ts: at, turn, ...extra });
const run = (id: string, turn: number, at: number, extra: Partial<CommandItem> = {}): CommandItem =>
  ({ kind: 'command', id, command: id, status: 'success', stdout: '', ts: at, turn, ...extra });
const end = (turn: number, at: number, extra: Partial<StatusItem> = {}): StatusItem =>
  ({ kind: 'turn-end', id: `end-${turn}`, text: '', ts: at, turn, outcome: 'worked', ...extra });
const ask = (id: string, turn: number, at: number): ApprovalItem =>
  ({ kind: 'approval', id, approvalId: id, title: 'Bash', reason: '', cmd: 'ls', risk: 'low', status: 'pending', category: 'command', ts: at, turn });

const rowsOf = (items: TranscriptItem[], pending = false) => transcriptRows(groupIntoBlocks(items, pending));
const told = (items: TranscriptItem[], pending = false) => rowsOf(items, pending).map(row => `${row.author ?? '-'}:${row.block?.kind}${row.continued ? '+' : ''}`);

describe('which row goes on from the one above', () => {
  it('messages of one side within five minutes, and never across the other side', () => {
    expect(told([
      say('a', 'user', 1, NOON), say('b', 'user', 1, NOON + 2 * MIN), say('c', 'user', 1, NOON + 8 * MIN),
      say('d', 'assistant', 1, NOON + 9 * MIN), say('e', 'user', 2, NOON + 10 * MIN),
    ])).toEqual(['user:user', 'user:user+', 'user:user', 'agent:assistant', 'user:user']);
  });

  it('the steps and requests of a turn, however long they took', () => {
    expect(told([say('a', 'user', 1, NOON), run('ls', 1, NOON + MIN), say('b', 'assistant', 1, NOON + 60 * MIN), end(1, NOON + 60 * MIN)]))
      .toEqual(['user:user', 'agent:assistant', 'agent:turn-work+']);
  });

  it('nothing goes on over midnight', () => {
    const late = new Date(2026, 4, 4, 23, 59).getTime();
    const rows = rowsOf([say('a', 'user', 1, late), say('b', 'user', 1, late + 2 * MIN)]);
    expect(rows.map(row => row.continued)).toEqual([false, false]);
    expect(rows.map(row => row.day)).toEqual([late, late + 2 * MIN]);
  });
});

describe('where "New" stands', () => {
  const newOver = (items: TranscriptItem[], turn: number | null, pending = false) =>
    transcriptRows(groupIntoBlocks(items, pending), [], undefined, turn).map(row => `${row.isNew ? 'NEW ' : ''}${row.block?.kind}${row.continued ? '+' : ''}`);
  const two = [
    say('q1', 'user', 1, NOON), say('a1', 'assistant', 1, NOON + MIN), end(1, NOON + MIN),
    say('q2', 'user', 2, NOON + 2 * MIN), run('ls', 2, NOON + 2 * MIN), say('a2', 'assistant', 2, NOON + 3 * MIN), end(2, NOON + 3 * MIN),
  ];

  it('over the answer of that turn, not over the question, and only once', () => {
    expect(newOver(two, 2)).toEqual(['user', 'assistant', 'user', 'NEW assistant', 'turn-work+']);
    expect(newOver(two, 1)).toEqual(['user', 'NEW assistant', 'user', 'assistant', 'turn-work+']);
  });

  it('nowhere without one, or while that turn is not loaded', () => {
    expect(newOver(two, null).join()).not.toContain('NEW');
    expect(newOver(two, 7).join()).not.toContain('NEW');
  });

  it('and what stands under it has its name again', () => {
    // A turn nobody asked for goes on from the answer above, but for the line.
    const auto = [say('a1', 'assistant', 1, NOON), end(1, NOON), say('a2', 'assistant', 2, NOON + MIN), end(2, NOON + MIN)];
    expect(newOver(auto, null)).toEqual(['assistant', 'assistant+']);
    expect(newOver(auto, 2)).toEqual(['assistant', 'NEW assistant']);
  });

  it('is a line with its word, under the date when the day starts there', () => {
    const next = new Date(2026, 4, 5, 9, 0).getTime();
    const items = [say('q1', 'user', 1, NOON), say('a1', 'assistant', 1, next), end(1, next)];
    const { container, rerender } = render(<Transcript items={items} pending={false} onApprove={vi.fn()} newFrom={{ turn: 1, label: 'New' }} />);
    const line = screen.getByRole('separator', { name: 'New' });
    expect(line).toHaveClass('cv-new');
    expect(line.previousElementSibling).toHaveClass('cv-day');
    expect(line.nextElementSibling).toHaveTextContent('a1');
    rerender(<Transcript items={items} pending={false} onApprove={vi.fn()} />);
    expect(container.querySelector('.cv-new')).toBeNull();
  });
});

describe('where the steps stand', () => {
  const turn = [say('q', 'user', 1, NOON), run('ls', 1, NOON + MIN), say('a', 'assistant', 1, NOON + 2 * MIN)];

  it('last while the turn runs, and still last when it ends: nothing moves', () => {
    expect(told(turn, true)).toEqual(['user:user', 'agent:assistant', 'agent:turn-work+']);
    expect(told([...turn, end(1, NOON + 3 * MIN)])).toEqual(['user:user', 'agent:assistant', 'agent:turn-work+']);
  });

  it('keeps their row, and what somebody opened in it, to the end of the turn', () => {
    const { container, rerender } = render(<Transcript items={turn} pending onApprove={vi.fn()} />);
    const row = container.querySelector('.cv-work')!;
    fireEvent.click(screen.getByTestId('turn-work-bar'));
    expect(screen.getByTestId('turn-work-preview')).toBeInTheDocument();
    rerender(<Transcript items={[...turn, end(1, NOON + 3 * MIN)]} pending={false} onApprove={vi.fn()} />);
    expect(container.querySelector('.cv-work')).toBe(row);
    expect(screen.getByTestId('turn-work-bar')).toHaveAttribute('aria-expanded', 'true');
  });

  it('what waits for an answer comes after them', () => {
    expect(told([say('q', 'user', 1, NOON), run('ls', 1, NOON + MIN), ask('ap', 1, NOON + MIN), say('a', 'assistant', 1, NOON + 2 * MIN), end(1, NOON + 3 * MIN)]))
      .toEqual(['user:user', 'agent:assistant', 'agent:turn-work+', 'agent:approval+']);
  });

  it('says what happens now, and what it came to', () => {
    const { rerender } = render(<Transcript items={[say('q', 'user', 1, NOON), run('npm test', 1, NOON + MIN, { status: 'running' })]} pending onApprove={vi.fn()} />);
    const bar = screen.getByTestId('turn-work-bar');
    expect(bar).toHaveTextContent('1 step');
    expect(bar).toHaveTextContent(/Working for/);
    expect(bar).toHaveTextContent(/npm test/);
    rerender(<Transcript items={[say('q', 'user', 1, NOON), run('npm test', 1, NOON + MIN), end(1, NOON + 3 * MIN, { outcome: 'stopped' })]} pending={false} onApprove={vi.fn()} />);
    expect(screen.getByTestId('turn-work-bar')).toHaveTextContent(/Stopped after 2m/);
    expect(screen.getByTestId('turn-work-bar').parentElement).toHaveAttribute('data-state', 'stopped');
  });

  it('stopped before it did anything, it says so, with nothing to open', () => {
    const words = [say('q', 'user', 1, NOON), say('a', 'assistant', 1, NOON + MIN)];
    const { rerender } = render(<Transcript items={[...words, end(1, NOON + 2 * MIN, { outcome: 'stopped' })]} pending={false} onApprove={vi.fn()} />);
    expect(screen.getByTestId('turn-work')).toHaveTextContent('Stopped after 2m');
    expect(screen.queryByTestId('turn-work-bar')).toBeNull();
    rerender(<Transcript items={[...words, end(1, NOON + 2 * MIN)]} pending={false} onApprove={vi.fn()} />);
    expect(screen.queryByTestId('turn-work')).toBeNull();
  });
});

describe('who writes', () => {
  const words = [say('q', 'user', 1, NOON), say('q2', 'user', 1, NOON + 1000), say('a', 'assistant', 1, NOON + MIN)];
  const messages = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.cv-msg[data-author]')];

  it('in a dialogue nobody’s face or name is shown, and a screen reader hears who speaks at every message', () => {
    const { container } = render(<Transcript items={words} pending={false} onApprove={vi.fn()} authors={{ dialogue: true, user: { name: 'You' }, agent: { name: 'Codex' } }} />);
    expect(container.querySelector('.transcript')).not.toHaveAttribute('data-faces');
    expect(container.querySelectorAll('.cv-gut, .cv-hd, .cv-from')).toHaveLength(0);
    expect(messages(container).map(row => row.querySelector('.cv-main > .visually-hidden')!.textContent)).toEqual(['You', 'You', 'Codex']);
    // Its time is in every row, whole, also where it goes on.
    expect(messages(container).map(row => row.querySelector('.cv-when > time')!.textContent)).toEqual([NOON, NOON + 1000, NOON + MIN].map(at => formatTime(at)));
  });

  it('words that are not whose one would think have their author over them, once for those that go together', () => {
    const { container } = render(<Transcript items={words} pending={false} onApprove={vi.fn()} authors={{ dialogue: true, user: { name: 'Mara', shown: <b>Mara</b> }, agent: { name: 'Codex' } }} />);
    expect(messages(container).map(row => row.querySelector('.cv-from')?.textContent ?? null)).toEqual(['Mara', null, null]);
    expect(messages(container).map(row => row.dataset.shown)).toEqual(['true', 'true', undefined]);
  });

  it('an app that only says the names has rows with them, as before, and one that names nobody too', () => {
    const acts = (target: RowTarget) => <button type="button">{`copy ${target.item!.text}`}</button>;
    for (const [authors, names] of [[{ user: { name: 'You' }, agent: { name: 'Codex' } }, ['You', 'Codex']], [undefined, ['You', 'Agent']]] as const) {
      const { container, unmount } = render(<Transcript items={words} pending={false} onApprove={vi.fn()} authors={authors} renderActs={acts} />);
      expect(container.querySelector('.transcript')).toHaveAttribute('data-faces', 'none');
      expect([...container.querySelectorAll('.cv-hd b')].map(name => name.textContent)).toEqual(names);
      expect([...container.querySelectorAll('.cv-hd time')].map(time => time.textContent)).toEqual([NOON, NOON + MIN].map(at => formatTime(at)));
      expect(container.querySelectorAll('.cv-gut')).toHaveLength(3);
      // The bar is over the row, and neither it nor the last answer's actions say the time again.
      fireEvent.pointerOver(screen.getByText('q'));
      expect(container.querySelector('[data-author="user"] > .cv-acts')).toHaveTextContent(/^copy q$/);
      expect(screen.getByTestId('answer-acts')).toHaveTextContent(/^copy a$/);
      expect(container.querySelector('.cv-when, .cv-from, .cv-acts-time')).toBeNull();
      unmount();
    }
  });

  it('a message the app adds goes on like any other', () => {
    render(<Transcript items={[say('q', 'user', 1, NOON)]} pending={false} onApprove={vi.fn()}
      extras={[{ id: 'x', afterTs: NOON + MIN, author: 'user', node: ({ continued }) => <p>{continued ? 'goes on' : 'begins'}</p> }]} />);
    expect(screen.getByText('goes on')).toBeInTheDocument();
  });
});

describe('the bar over a row', () => {
  const items = [say('q', 'user', 1, NOON), run('ls', 1, NOON + MIN), say('a', 'assistant', 1, NOON + 2 * MIN), end(1, NOON + 3 * MIN)];
  const more = [...items, say('q2', 'user', 2, NOON + 4 * MIN), say('a2', 'assistant', 2, NOON + 5 * MIN), end(2, NOON + 6 * MIN)];
  const show = () => render(<Transcript items={more} pending={false} onApprove={vi.fn()}
    renderActs={(target: RowTarget, place) => (place === 'bar' ? <><button type="button">{`copy ${target.item!.text}`}</button><button type="button">fork</button></> : null)} />);

  it('is one for the whole list, and goes to the row under the pointer', () => {
    const { container } = show();
    expect(container.querySelector('.cv-acts')).toBeNull();
    fireEvent.pointerOver(screen.getByText('q'));
    expect(container.querySelectorAll('.cv-acts')).toHaveLength(1);
    expect(container.querySelector('[data-author="user"] > .cv-acts')).toHaveTextContent('copy q');
    fireEvent.pointerOver(screen.getByText('a'));
    expect(container.querySelectorAll('.cv-acts')).toHaveLength(1);
    expect(container.querySelector('[data-author="agent"] > .cv-acts')).toHaveTextContent('copy a');
  });

  it('stays with the answer while the pointer is on its steps', () => {
    const { container } = show();
    fireEvent.pointerOver(screen.getByTestId('turn-work-bar'));
    expect(container.querySelector('.cv-work .cv-acts')).toBeNull();
    expect(screen.getByRole('toolbar')).toHaveTextContent('copy a');
  });

  it('stays away from the last answer while the line with the same actions is on the screen', () => {
    let scroll: (ratio: number) => void = () => {};
    vi.stubGlobal('IntersectionObserver', class {
      constructor(tell: (entries: { intersectionRatio: number }[]) => void) { scroll = ratio => act(() => tell([{ intersectionRatio: ratio }])); }
      observe() {}
      disconnect() {}
    });
    try {
      const { container } = show();
      fireEvent.pointerOver(screen.getByText('a2'));
      expect(container.querySelector('.cv-acts')).toBeNull();
      scroll(0); // a long answer: its end is further down
      expect(container.querySelector('.cv-acts')).toHaveTextContent('copy a2');
      scroll(1);
      expect(container.querySelector('.cv-acts')).toBeNull();
      fireEvent.pointerOver(screen.getByText('a'));
      expect(container.querySelector('.cv-acts')).toHaveTextContent('copy a');
    } finally { vi.unstubAllGlobals(); }
  });

  it('comes with the keyboard too, and the arrow keys go along it', () => {
    const { container } = show();
    act(() => container.querySelector<HTMLElement>('[data-author="user"]')!.focus());
    const [copy, fork] = within(screen.getByRole('toolbar')).getAllByRole('button');
    act(() => copy!.focus());
    fireEvent.keyDown(copy!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(fork);
    fireEvent.keyDown(fork!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(copy);
  });

  it('in a dialogue it stands beside the bubble, where its time is, and over an answer it says when that came', () => {
    const { container } = render(<Transcript items={more} pending={false} onApprove={vi.fn()} authors={{ dialogue: true, user: { name: 'You' }, agent: { name: 'Codex' } }}
      renderActs={(target: RowTarget) => <button type="button">{`copy ${target.item!.text}`}</button>} />);
    const at = (text: string) => formatTime(more.find(item => item.kind !== 'turn-end' && item.kind !== 'command' && 'text' in item && item.text === text)!.ts);
    fireEvent.pointerOver(screen.getByText('q'));
    expect(container.querySelector('[data-author="user"] .cv-when > .cv-acts')).toHaveTextContent(/^copy q$/);
    fireEvent.pointerOver(screen.getByText('a'));
    expect(container.querySelector('[data-author="agent"] > .cv-acts')).toHaveTextContent(`${at('a')}copy a`);
    // Its row says the time to a screen reader already.
    expect(container.querySelector('.cv-acts time')).toHaveAttribute('aria-hidden', 'true');
    // Under the last answer it is there without the pointer.
    expect(screen.getByTestId('answer-acts')).toHaveTextContent(`copy a2${at('a2')}`);
  });

  it('a right-click says which message it is about, on its steps too', () => {
    const onRowMenu = vi.fn();
    render(<Transcript items={items} pending={false} onApprove={vi.fn()} onRowMenu={onRowMenu} />);
    fireEvent.contextMenu(screen.getByTestId('turn-work-bar'));
    expect(onRowMenu.mock.calls[0]![1]).toMatchObject({ item: { text: 'a' }, answer: true, turnEnd: { id: 'end-1' } });
  });
});

/**
 * A row that opens (v0.8.5, ui/Page.tsx): one button with a job's, a Worker's
 * or a file's words, in every list of a page. And the one frame of a question,
 * wherever it stands: a bot's conversation, its Tasks.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetActivityUiForTests, isTaskOpen, showTask, toggleTask, useActivityUi, useFirstOpen } from '../src/bots/activity-ui.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { Button, OpenRow } from '../src/ui/index.js';

describe('a row that opens', () => {
  it('in its place: its words are the button, and what it holds shows under it only while it is open', async () => {
    const onOpen = vi.fn(), stop = vi.fn();
    const row = (open: boolean) => <OpenRow data-testid="row" label="Move the lock file" help="1 of 3 Workers" end="4m" open={open} onOpen={onOpen} control={<Button size="sm" onClick={stop}>Cancel</Button>}><p>What it holds</p></OpenRow>;
    const { rerender } = render(row(false));
    const words = screen.getByRole('button', { name: 'Move the lock file 1 of 3 Workers 4m' });
    expect(words).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('What it holds')).toBeNull();
    words.focus();
    await userEvent.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledTimes(1);
    // The small button beside them is one of its own.
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect([onOpen.mock.calls.length, stop.mock.calls.length]).toEqual([1, 1]);
    rerender(row(true));
    expect(words).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByTestId('row')).getByText('What it holds')).toBeInTheDocument();
  });

  it('somewhere else: no caret, it says which one is open there, and without a way there it is no button', () => {
    const { container, rerender } = render(<OpenRow label="Fix the test" onOpen={() => undefined} current />);
    expect(screen.getByRole('button')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button')).not.toHaveAttribute('aria-expanded');
    expect(container.querySelector('.ui-open-caret')).toBeNull();
    rerender(<OpenRow label="Fix the test" />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Fix the test')).toBeInTheDocument();
  });
});

describe('which job of a bot is open', () => {
  beforeEach(() => { __resetActivityUiForTests(); });
  const list = (jobs: string[], bot = 'lead') => renderHook(({ jobs: now, bot: whose }) => {
    const first = useFirstOpen(whose, now[0] ?? null), ui = useActivityUi();
    return { first, open: now.filter(id => isTaskOpen(ui, whose, id, first)) };
  }, { initialProps: { jobs, bot } });

  it('the first one, and it stays that one when another gets news and stands before it', () => {
    const { result, rerender } = list(['lock', 'docs']);
    expect(result.current.open).toEqual(['lock']);
    rerender({ jobs: ['docs', 'lock'], bot: 'lead' });
    expect(result.current.open).toEqual(['lock']);
    rerender({ jobs: ['paint', 'walls'], bot: 'ada' });
    expect(result.current.open).toEqual(['paint']);
  });

  it('opening another leaves it open, and closing it closes only that one', () => {
    const { result } = list(['lock', 'docs']);
    act(() => toggleTask('lead', 'docs', result.current.first));
    expect(result.current.open).toEqual(['lock', 'docs']);
    act(() => toggleTask('lead', 'lock', result.current.first));
    expect(result.current.open).toEqual(['docs']);
    act(() => showTask('lead', 'lock'));
    expect(result.current.open).toEqual(['lock', 'docs']);
  });
});

describe('one of each', () => {
  const code = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.tsx')).sort().map(file => ({ file: file.replaceAll('\\', '/'), text: readFileSync(`src/${file}`, 'utf8') }));

  it('a question to the owner has its field and its buttons in one file', () => {
    expect(code.filter(({ text }) => /answerBotAsk\(/.test(text)).map(({ file }) => file)).toEqual(['bots/OwnerQuestion.tsx']);
  });

  it('a caret before a row of a page is drawn once', () => {
    expect(code.filter(({ text }) => text.includes('ui-open-caret')).map(({ file }) => file)).toEqual(['ui/Page.tsx']);
  });
});

it('is quiet about what it does not have', () => {
  render(<LocaleProvider locale="en"><OpenRow label="MEMORY.md" data-testid="row" onOpen={() => undefined} /></LocaleProvider>);
  expect(screen.getByTestId('row').querySelectorAll('.ui-row-help, .ui-open-end, .ui-open-control, .ui-row-under, .ui-row-leading')).toHaveLength(0);
});

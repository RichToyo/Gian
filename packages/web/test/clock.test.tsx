/** Times as the Mac is set (v0.8.5, question 89): 12 and 24 hours, in every
 *  place that writes or takes a time, and when the setting changes. The page of
 *  every place with both is `harness/check-clock.mjs`. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { setClockHours, type GianClockBridge, type UsageBucket } from '@gian/shared';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { memo, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotMessageStatus } from '../src/bots/BotConversation.js';
import { followMacClock } from '../src/clock.js';
import { answeredHere } from '../src/conversations/answered-text.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { searchTime } from '../src/conversations/HistoryRows.js';
import type { ConversationHistory } from '../src/conversations/shared-types.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { screenshotName } from '../src/im-composer/model.js';
import { bucketRangeLabel, sparkAxisLabels } from '../src/menubar/format.js';
import { MenubarRoot } from '../src/menubar/MenubarRoot.js';
import { formatExactLocalTime, formatResetCountdown } from '../src/menubar/quota-row.js';
import { formatNextRun, formatScheduleDateTime, frequencySummary, nextRunLong, nextRunWords, runTimeWords, watchWords } from '../src/presentation/schedule.js';
import { pairLine } from '../src/settings/slack-bridge/onboarding.js';
import { formatSince } from '../src/settings/slack-bridge/status-model.js';
import { TimeInput } from '../src/ui/index.js';
import { DEMO_NOW, makeBridgeV2, makeQuotaAccount, makeSnapshotV2 } from './menubar-fixtures.js';

const t = (key: string) => (EN as Record<string, string>)[key] ?? key;
const now = new Date(2026, 11, 27, 9, 30);
const at = new Date(2026, 11, 27, 16, 5, 9);
const early = new Date(2026, 11, 28, 0, 5);
const plain = (text: string | null | undefined) => text?.replaceAll('\u00a0', ' ');
const bucket = { from: at.getTime(), to: at.getTime() + 3_600_000 } as UsageBucket;

/** What each place says, in 24 hours and in 12. */
const PLACES: Array<[string, () => string | null | undefined, string, string]> = [
  ['a repeat every day', () => frequencySummary({ kind: 'cron', expression: '5 16 * * *' }, t), 'Daily at 16:05', 'Daily at 4:05 PM'],
  ['a repeat in a list', () => frequencySummary({ kind: 'cron', expression: '0 9 * * 1-5' }, t, { compact: true }), 'Weekdays 09:00', 'Weekdays 9:00 AM'],
  ['once', () => frequencySummary({ kind: 'once', at: at.toISOString() }, t, { now: now.getTime() }), 'Once, today at 16:05', 'Once, today at 4:05 PM'],
  ['the next run in a list', () => nextRunWords(at.toISOString(), t, now.getTime()), 'today 16:05', 'today 4:05 PM'],
  ['the next run', () => nextRunLong(early.toISOString(), t, now.getTime()), 'Tomorrow at 00:05', 'Tomorrow at 12:05 AM'],
  ['a run', () => runTimeWords(at.toISOString(), t, now.getTime()), 'Today 16:05', 'Today 4:05 PM'],
  ['a run that is due', () => formatNextRun(new Date(2020, 0, 2, 16, 5).toISOString(), t), 'Jan 2, 2020, 16:05', 'Jan 2, 2020, 4:05 PM'],
  ['the moment of a run', () => formatScheduleDateTime(new Date(2020, 0, 2, 16, 5).toISOString()), 'Jan 2, 2020, 16:05', 'Jan 2, 2020, 4:05 PM'],
  ['what a bot watches', () => watchWords('5 16 * * *', t), 'Daily at 16:05', 'Daily at 4:05 PM'],
  ['a hit of today', () => searchTime(at.toISOString(), now), '16:05', '4:05 PM'],
  ['Slack, connected since', () => formatSince(at.toISOString(), now), '16:05', '4:05 PM'],
  ['a Slack token', () => pairLine(t, { expires_at: at.getTime() / 1000, last_rotated_at: 0 } as never, now).match(/\d.*[^.]/)?.[0], '16:05', '4:05 PM'],
  ['a quota in the menu bar', () => formatResetCountdown(at.getTime(), at.getTime() - 3 * 86_400_000)?.short, 'Sun 16:05', 'Sun 4:05 PM'],
  ['its tooltip', () => formatExactLocalTime(at.getTime()), 'Sun, Dec 27, 16:05', 'Sun, Dec 27, 4:05 PM'],
  ['an hour of the day in the menu bar', () => bucketRangeLabel(bucket, false, { mode: 'calendar', period: 'day' }), '16:05 – 17:05', '4:05 PM – 5:05 PM'],
  ['a rolling day', () => bucketRangeLabel(bucket, false, { mode: 'rolling', period: 'day' }), 'Dec 27, 16:05 – 17:05', 'Dec 27, 4:05 PM – 5:05 PM'],
  ['the ends of the chart', () => sparkAxisLabels({ mode: 'calendar', period: 'day' }, [bucket, { ...bucket, from: bucket.from + 7_200_000 }]).join(' '), '16:05 18:05', '4:05 PM 6:05 PM'],
  ['a screenshot', () => screenshotName(at, new Set()), 'Screenshot 2026-12-27 at 16.05.09.png', 'Screenshot 2026-12-27 at 4.05.09 PM.png'],
];

describe.each([[24, 2], [12, 3]] as const)('with a clock of %i hours', (hours, column) => {
  it.each(PLACES)('%s', (...place) => {
    setClockHours(hours);
    expect(plain(place[1]())).toBe(place[column]);
  });

  it('a screenshot has only plain characters in its name', () => {
    setClockHours(hours);
    expect(screenshotName(at, new Set())).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe('when the setting changes', () => {
  const seen = at.getTime();
  const Still = memo(function Still() { return <BotMessageStatus working={false} seenAt={seen} />; });

  it('what shows a time says it again, also where nothing else is drawn', () => {
    render(<LocaleProvider><Still /></LocaleProvider>);
    expect(plain(screen.getByTestId('bot-message-status').textContent)).toMatch(/16:05$/);
    act(() => setClockHours(12));
    expect(plain(screen.getByTestId('bot-message-status').textContent)).toMatch(/4:05 PM$/);
    act(() => setClockHours(24));
    expect(plain(screen.getByTestId('bot-message-status').textContent)).toMatch(/16:05$/);
  });

  it('the menu bar panel says it again, too', async () => {
    const quota = { asOf: DEMO_NOW, accounts: [makeQuotaAccount({ windows: [{ ...makeQuotaAccount().windows[0]!, resetAt: DEMO_NOW + 3 * 86_400_000 }] })] };
    const { bridge } = makeBridgeV2({ getQuota: vi.fn(async () => quota), getSnapshotV2: vi.fn(async selection => makeSnapshotV2(selection, { officialQuota: quota })) });
    const { container } = render(<MenubarRoot bridge={bridge} />);
    await act(async () => {});
    expect(plain(container.textContent)).not.toMatch(/ [AP]M/);
    act(() => setClockHours(12));
    expect(plain(container.textContent)).toMatch(/\d:\d\d [AP]M/);
  });

  it('the time in the words of an answered question follows, and stays that of the Host', async () => {
    const adapter = fixtureConversations();
    const history = adapter.scenes[0]!.history as unknown as { items: Array<{ text: string; author: { kind: string } }> };
    const post = history.items.find(item => item.author.kind === 'bot') ?? history.items[0]!;
    post.author = { ...post.author, kind: 'bot' };
    post.text = `Which dock?\n\nAnswered at ${new Date(2020, 0, 2, 16, 5).toISOString().slice(0, 19).replace('T', ' ')}: Berth 4`;
    const read = adapter.history.bind(adapter);
    adapter.history = async (...args) => answeredHere(await read(...args) as ConversationHistory);
    const store = new ConversationStore(adapter);
    store.start();
    await store.loadHistory('build');
    const words = () => plain(store.channel('build').history!.items.find(item => item.text.startsWith('Which dock?'))!.text);
    expect(words()).toBe('Which dock?\n\nAnswered at Jan 2, 2020, 16:05: Berth 4');
    for (const [hours, time] of [[12, '4:05 PM'], [24, '16:05'], [12, '4:05 PM']] as const) {
      setClockHours(hours);
      expect(words()).toBe(`Which dock?\n\nAnswered at Jan 2, 2020, ${time}: Berth 4`);
    }
    store.stop();
    setClockHours(24);
    expect(words()).toContain('4:05 PM');
  });
});

describe('where the clock comes from', () => {
  afterEach(() => { delete window.gianClock; });

  it('is the desktop app, at the start and when it says something new', () => {
    let tell: (hours: 12 | 24) => void = () => {};
    window.gianClock = { hours: () => 12, onChanged: listener => { tell = listener; return () => {}; } } satisfies GianClockBridge;
    followMacClock();
    expect(plain(searchTime(at.toISOString(), now))).toBe('4:05 PM');
    tell(24);
    expect(searchTime(at.toISOString(), now)).toBe('16:05');
  });

  it('is the language of the browser without it, also after a change', () => {
    const real = Intl.DateTimeFormat;
    const speak = (locale: string) => vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(((given?: string, options?: Intl.DateTimeFormatOptions) => new real(given ?? locale, options)) as never);
    followMacClock();
    speak('en-US');
    window.dispatchEvent(new Event('languagechange'));
    expect(plain(searchTime(at.toISOString(), now))).toBe('4:05 PM');
    speak('de-DE');
    window.dispatchEvent(new Event('languagechange'));
    expect(searchTime(at.toISOString(), now)).toBe('16:05');
    vi.restoreAllMocks();
  });
});

describe('the field for a time', () => {
  function Form({ start, onTime = () => {} }: { start: string; onTime?: (time: string) => void }) {
    const [time, setTime] = useState(start);
    return <LocaleProvider><TimeInput aria-label="At" value={time} onValueChange={next => { onTime(next); setTime(next); }} /><output>{time}</output></LocaleProvider>;
  }
  const field = () => screen.getByLabelText<HTMLInputElement>('At');
  const stored = () => document.querySelector('output')!.textContent;

  it.each([[24, '16:05'], [12, '4:05 PM']] as const)('shows the time in %i hours and follows a change', (hours, shown) => {
    setClockHours(hours);
    render(<Form start="16:05" />);
    expect(field()).toHaveValue(shown);
    act(() => setClockHours(hours === 12 ? 24 : 12));
    expect(field()).toHaveValue(hours === 12 ? '16:05' : '4:05 PM');
    expect(stored()).toBe('16:05');
  });

  it.each([[24, '7:30 pm', '19:30', '19:30'], [24, '0730', '07:30', '07:30'], [12, '7:30 pm', '19:30', '7:30 PM'], [12, '19:30', '19:30', '7:30 PM'], [12, '9', '21:00', '9:00 PM'], [12, '9 am', '09:00', '9:00 AM']] as const)(
    'in %i hours takes "%s"', async (hours, typed, time, shown) => {
      setClockHours(hours);
      render(<Form start="16:05" />);
      await userEvent.clear(field());
      await userEvent.type(field(), typed);
      expect(field()).toHaveValue(typed);
      expect(stored()).toBe(time);
      act(() => field().blur());
      expect(field()).toHaveValue(shown);
    });

  it('goes back to the last time when it can\'t read the words', async () => {
    const onTime = vi.fn();
    render(<Form start="16:05" onTime={onTime} />);
    await userEvent.clear(field());
    await userEvent.type(field(), 'soon');
    act(() => field().blur());
    expect(onTime).not.toHaveBeenCalled();
    expect(field()).toHaveValue('16:05');
  });

  it('steps the part the caret is in, and keeps it picked', () => {
    setClockHours(12);
    render(<Form start="11:59" />);
    const step = (caret: number, key: string) => { field().setSelectionRange(caret, caret); fireEvent.keyDown(field(), { key }); return [stored(), field().value.slice(field().selectionStart!, field().selectionEnd!)]; };
    expect(field()).toHaveValue('11:59 AM');
    expect(step(1, 'ArrowUp')).toEqual(['12:59', '12']);
    expect(step(4, 'ArrowUp')).toEqual(['12:00', '00']);
    expect(step(4, 'ArrowDown')).toEqual(['12:59', '59']);
    expect(step(7, 'ArrowUp')).toEqual(['00:59', 'AM']);
    expect(step(7, 'ArrowDown')).toEqual(['12:59', 'PM']);
    act(() => setClockHours(24));
    expect(step(1, 'ArrowDown')).toEqual(['11:59', '11']);
  });

  it('can\'t be changed when it is off', () => {
    const onTime = vi.fn();
    render(<LocaleProvider><TimeInput aria-label="At" value="16:05" disabled onValueChange={onTime} /></LocaleProvider>);
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(onTime).not.toHaveBeenCalled();
  });
});

describe('one way to write a time', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(tsx?|cts)$/.test(name) ? [path] : [];
  });
  it('nobody else writes the hours, and no field of the browser takes them', async () => {
    await waitFor(() => expect(files('src').length).toBeGreaterThan(300));
    const own = /toLocaleTimeString|toTimeString|hour12|hourCycle|timeStyle|hour: '|getHours\(\)|type="(?:time|datetime-local)"/;
    const found = [...files('src'), ...files('../chat-ui/src'), ...files('../remote-web/src')].flatMap(path => readFileSync(path, 'utf8').split('\n')
      .filter(line => own.test(line)).map(line => `${path}: ${line.trim()}`));
    // The value of a moment as the form of an automation keeps it, not shown.
    expect(found).toEqual([expect.stringContaining('src/presentation/schedule.ts: return `${date.getFullYear()}-')]);
  });
});

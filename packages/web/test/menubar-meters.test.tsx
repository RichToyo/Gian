/**
 * The bars of one list can be compared (v0.8.5): beside each stands the same
 * room, whatever is written there and also when nothing is. jsdom has no
 * layout, so this reads what gives the room; harness/check-meters.mjs measures
 * the tracks themselves in a browser.
 */
import { readFileSync } from 'node:fs';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DetailView } from '../src/menubar/DetailView.js';
import { formatResetCountdown } from '../src/menubar/quota-row.js';
import { QuotaSection } from '../src/menubar/QuotaSection.js';
import { DEMO_NOW, makeGroupV2, makeQuotaAccount, makeSummaryV2 } from './menubar-fixtures.js';

const css = readFileSync('src/menubar/menubar.css', 'utf8');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** What stands beside the bar of each row, and the longest text its room is for. */
function beside(container: HTMLElement) {
  const lines = [...container.querySelectorAll('.mb-meter-line')];
  expect(lines.length).toBeGreaterThan(2);
  return lines.map(line => {
    const room = line.querySelector('.mb-beside');
    expect(room, line.parentElement!.textContent!).not.toBeNull();
    expect(line.lastElementChild).toBe(room);
    return { says: room!.textContent, longest: room!.getAttribute('data-longest')! };
  });
}

function quotaRows() {
  const limit = (id: string, usedRatio: number | null, resetAt: number | null) => ({ id, label: id, usedRatio, resetAt, windowDurationMinutes: 300 });
  const accounts = [
    makeQuotaAccount({ windows: [limit('a', 0.96, DEMO_NOW + 38 * 60_000), limit('b', 1, DEMO_NOW + 2 * DAY + 6 * HOUR), limit('c', 0.4, null), limit('d', null, DEMO_NOW + 9 * DAY)] }),
    makeQuotaAccount({ accountKey: 'acct-other', windows: [limit('e', 0.5, null)] }),
  ];
  return render(<QuotaSection quota={{ asOf: DEMO_NOW, accounts }} expanded refreshing={new Set()} loadState="ready" refreshFailed={false} canRefresh agentLabels={new Map()} now={DEMO_NOW} onExpandedChange={() => {}} onRefresh={() => {}} onRetry={() => {}} />).container;
}

describe('the bars of one list in the menu bar panel', () => {
  it('have the same room beside them for every reset, for none, and in every account', () => {
    const rows = beside(quotaRows());
    expect(rows.map(row => row.says).sort()).toEqual(['', '', 'Resets Fri 23:37', 'Resets Oct 30, 17:37', 'Resets in 38m']);
    expect(new Set(rows.map(row => row.longest)).size).toBe(1);
  });

  it('a room for the longest text there is', () => {
    const [{ longest }] = beside(quotaRows()) as [{ longest: string }];
    for (let ahead = -HOUR; ahead < 400 * DAY; ahead += 7 * HOUR + 11 * 60_000) {
      const { short } = formatResetCountdown(DEMO_NOW + ahead, DEMO_NOW)!;
      expect(`Resets ${/^(<|\d+[hm]\b)/.test(short) ? 'in ' : ''}${short}`.length, short).toBeLessThanOrEqual(longest.length);
    }
  });

  it('in the token details too, from 0% to 100%', () => {
    const groups = (...tokens: number[]) => tokens.map(activeTokens => makeGroupV2({ label: `Used ${activeTokens}`, totalTokens: activeTokens, activeTokens }));
    const summary = makeSummaryV2({ mode: 'calendar', period: 'day' }, { activeTokens: 1000, byAgent: groups(930, 69, 1), byModel: groups(1000) });
    const rows = beside(render(<DetailView summary={summary} periodLabel="Today" source="v2" onBack={() => {}} />).container);
    expect(rows).toEqual(['93%', '7%', '0%', '100%'].map(says => ({ says, longest: '100%' })));
  });

  it('which the sheet gives them: the track takes the rest of the row', () => {
    expect(css).toMatch(/\.mb-meter-line \{[^}]*display: grid;[^}]*grid-template-columns: minmax\(0, 1fr\) auto;/);
    // A limit without a number has no bar: its text stays in its column.
    expect(css).toMatch(/\.mb-beside \{ grid-column: 2;[^}]*font-variant-numeric: tabular-nums;[^}]*white-space: nowrap; \}/);
    expect(css).toMatch(/\.mb-beside::after \{ content: attr\(data-longest\); display: block; height: 0; visibility: hidden; \}/);
  });
});

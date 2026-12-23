import { useState } from 'react';
import type { UsageSelection } from '@gian/shared';
import { formatExact, formatTokens, PERIOD_LABELS, RANGE_SUBTITLES, sparkAxisLabels } from './format.js';
import { AgentMark } from './identity.js';
import { ICON, SvgIcon } from './icons.js';
import { Sparkline } from './Sparkline.js';
import { cacheReadPartial, groupKey, type ActiveGroup, type MenubarBridgeVersion, type UsageSummaryV2 } from './v2-types.js';

const MODES: readonly UsageSelection['mode'][] = ['calendar', 'rolling'];
const PERIODS: readonly UsageSelection['period'][] = ['day', 'week', 'month'];
/** Agent rows shown before "Show all". */
export const AGENT_ROWS_COLLAPSED = 5;

const PARTIAL_TITLE = 'Some agents did not report cache reads; this sum includes only the reported parts.';

function isToday(selection: UsageSelection): boolean {
  return selection.mode === 'calendar' && selection.period === 'day';
}

/** "31.2M cache reads" / "Cache reads not reported". A v1 bridge reports no
 * cache detail on most sources, so a null there hides the line instead. */
function cacheReadText(value: number | null, source: MenubarBridgeVersion): string | null {
  if (value === null) return source === 'v2' ? 'Cache reads not reported' : null;
  return `${formatTokens(value)} cache reads`;
}

/** "today", "this week", "in the last 7 days" for the empty line. */
const EMPTY_RANGE: Record<UsageSelection['mode'], Record<UsageSelection['period'], string>> = {
  calendar: { day: 'today', week: 'this week', month: 'this month' },
  rolling: { day: 'in the last 24 hours', week: 'in the last 7 days', month: 'in the last 30 days' },
};

function BigNumber({ value }: { value: number }) {
  const text = formatTokens(value);
  const match = text.match(/^([\d.]+)([KMB]?)$/);
  return (
    <span className="mb-tnum" title={`${formatExact(value)} active tokens`}>
      {match ? match[1] : text}
      {match?.[2] && <span className="mb-tnum-unit">{match[2]}</span>}
    </span>
  );
}

/** Tokens: a section title on the frame (mode toggle, details) and one card
 * holding the period control, the Active tokens / Cache reads summary row
 * (active first, cache reads secondary), today's total when another range is
 * selected, and the per-agent list. An empty range is one compact line in
 * the same card. A summary whose selection no longer matches is stale, so
 * the card shows its loading skeleton until the matching one arrives. */
export function TokensSection({
  summary,
  today,
  selection,
  source,
  onSelectSelection,
  onOpenDetail,
}: {
  summary: UsageSummaryV2 | null;
  today: UsageSummaryV2 | null;
  selection: UsageSelection;
  source: MenubarBridgeVersion;
  onSelectSelection: (selection: UsageSelection) => void;
  onOpenDetail: () => void;
}) {
  const current = summary
    && summary.selection.mode === selection.mode
    && summary.selection.period === selection.period
    ? summary
    : null;
  const justStarted = current != null && current.trackingStartedAt > current.from;
  const partial = current != null && current.coverage === 'partial';
  const empty = current != null && current.totalTokens === 0 && current.activeTokens === 0 && current.byAgent.length === 0;
  const axis = current ? sparkAxisLabels(selection, current.buckets) : null;
  // Cache reads column: hidden on a v1 bridge without the detail.
  const showCache = current != null && (current.cacheReadTokens !== null || source === 'v2');
  const showToday = !isToday(selection) && today != null;
  const todayCache = today ? cacheReadText(today.cacheReadTokens, source) : null;
  // The selected period is on the control; the caption only adds what it
  // does not say (a rolling range's span). "Just started" is its own note.
  const caption = selection.mode === 'rolling' ? RANGE_SUBTITLES.rolling[selection.period] : null;

  return (
    <section className="mb-sec" aria-label="Tokens">
      <div className="mb-sec-head">
        <span className="mb-sec-label">Tokens</span>
        <span className="mb-spacer" />
        <div className="mb-segm mini" role="group" aria-label="Range mode">
          {MODES.map(mode => (
            <button
              key={mode}
              type="button"
              className={`mb-segm-item${selection.mode === mode ? ' active' : ''}`}
              aria-pressed={selection.mode === mode}
              onClick={() => onSelectSelection({ mode, period: selection.period })}
            >
              {mode === 'calendar' ? 'Calendar' : 'Rolling'}
            </button>
          ))}
        </div>
        <button type="button" className="mb-iconbtn sm" title="Token details" aria-label="Token details" onClick={onOpenDetail}>
          <SvgIcon d={ICON.caretRight} size={13} />
        </button>
      </div>

      <div className="mb-card mb-tok-card">
        <div className="mb-tok-top">
          <div className="mb-segm period" role="group" aria-label="Range period">
            {PERIODS.map(period => (
              <button
                key={period}
                type="button"
                className={`mb-segm-item${selection.period === period ? ' active' : ''}`}
                aria-pressed={selection.period === period}
                title={RANGE_SUBTITLES[selection.mode][period]}
                onClick={() => onSelectSelection({ mode: selection.mode, period })}
              >
                {PERIOD_LABELS[selection.mode][period]}
              </button>
            ))}
          </div>
          {caption && <span className="mb-tnum-sub" title={caption}>{caption}</span>}
        </div>

        {empty ? (
          <div className="mb-tok-empty" data-testid="mb-tokens-empty">
            <span className="mb-tok-empty-text">No token usage {EMPTY_RANGE[selection.mode][selection.period]}</span>
            <span className="mb-tok-empty-sub">Active tokens appear here as your agents work.</span>
          </div>
        ) : (
          <button type="button" className="mb-hero" title="Token details" onClick={onOpenDetail} data-testid="mb-range-total">
            <span className="mb-stat">
              <span className="mb-stat-lbl">Active tokens</span>
              {current ? <BigNumber value={current.activeTokens} /> : <span className="mb-tnum-skel" aria-label="Loading token total" />}
            </span>
            {showCache && current && (
              <span className="mb-stat sec" data-testid="mb-range-cache">
                <span className="mb-stat-lbl">Cache reads</span>
                <span className={`mb-stat-val${current.cacheReadTokens === null ? ' dim' : ''}`}>
                  {current.cacheReadTokens === null ? 'Not reported' : formatTokens(current.cacheReadTokens)}
                  {cacheReadPartial(current) && <span className="mb-partial" title={PARTIAL_TITLE}> · partial</span>}
                </span>
              </span>
            )}
            <span className="mb-spark-wrap">
              {current
                ? <Sparkline buckets={current.buckets} asOf={current.asOf} selection={current.selection} width={116} height={28} />
                : <span className="mb-spark-skel" aria-hidden="true" />}
              <span className="mb-spark-axis">
                {axis?.[0] !== axis?.[1] && <span>{axis?.[0] ?? ''}</span>}
                <span>{axis?.[1] ?? ''}</span>
              </span>
            </span>
          </button>
        )}

        {showToday && today && (
          <div className="mb-today" data-testid="mb-today-total">
            <span className="mb-today-lbl">Today</span>
            <span className="mb-today-val" title={`${formatExact(today.activeTokens)} active tokens`}>
              {formatTokens(today.activeTokens)} active
            </span>
            {todayCache && <span className="mb-today-sec">{todayCache}</span>}
          </div>
        )}

        {partial && (
          <div className="mb-state-note">
            <SvgIcon d={ICON.info} size={13} />
            <span>Some sources aren’t reporting; actual usage may be higher</span>
          </div>
        )}
        {!partial && justStarted && !empty && (
          <div className="mb-state-note calm">
            <SvgIcon d={ICON.info} size={13} />
            <span>Just started — data still incomplete</span>
          </div>
        )}

        {current && !empty && <AgentTokensList groups={current.byAgent} source={source} />}
      </div>
    </section>
  );
}

/** Per-agent active tokens, largest first, with cache reads as the secondary
 * line. Rows group by pluginId as well as id; a null id is an unknown or
 * removed Agent, never the selected one. */
export function AgentTokensList({
  groups,
  source,
}: {
  groups: readonly ActiveGroup[];
  source: MenubarBridgeVersion;
}) {
  const [expanded, setExpanded] = useState(false);
  const sorted = [...groups].sort((a, b) => b.activeTokens - a.activeTokens);
  const visible = expanded ? sorted : sorted.slice(0, AGENT_ROWS_COLLAPSED);
  return (
    <div className="mb-agents" data-testid="mb-agent-tokens">
      <div className="mb-sub-head">
        <span className="mb-sub-label">By agent</span>
        {sorted.length > AGENT_ROWS_COLLAPSED && (
          <button type="button" className="mb-ghost-link" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
            {expanded ? 'Show less' : `Show all ${sorted.length}`}
          </button>
        )}
      </div>
      {sorted.length === 0 ? (
        <div className="mb-agents-empty">No usage in this range</div>
      ) : (
        visible.map(group => {
          const cache = cacheReadText(group.cacheReadTokens, source);
          return (
            <div className="mb-agent-row" key={groupKey(group)} data-agent-row={group.id ?? ''}>
              <AgentMark pluginId={group.pluginId} label={group.label} size={18} className="mb-agent-ico" />
              <span className="mb-agent-text">
                <span className="mb-agent-name" title={group.label}>{group.label}</span>
                {cache && (
                  <span className={`mb-agent-cache${group.cacheReadTokens === null ? ' is-unreported' : ''}`}>{cache}</span>
                )}
              </span>
              <span className="mb-agent-val" title={`${formatExact(group.activeTokens)} active tokens`}>
                {formatTokens(group.activeTokens)}
              </span>
            </div>
          );
        })
      )}
    </div>
  );
}

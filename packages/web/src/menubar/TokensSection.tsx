import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { UsageSelection } from '@gian/shared';
import { formatExact, formatTokens, PERIOD_LABELS, RANGE_SUBTITLES, sparkAxisLabels } from './format.js';
import { AgentMark } from './identity.js';
import { CoverageNote, Figure } from './parts.js';
import { Sparkline } from './Sparkline.js';
import { cacheReadPartial, groupKey, type ActiveGroup, type MenubarBridgeVersion, type UsageSummaryV2 } from './v2-types.js';
import { Button, EmptyLine, IconButton, Row, Section, Segmented, tip, tipIfCut } from '../ui/index.js';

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

const activeTip = (tokens: number) => tip(`${formatExact(tokens)} active tokens`);

/** Tokens, the first part of the list: the range, the active tokens with the
 * cache reads beside them, today's when another range is chosen, and each
 * agent's. A summary whose selection no longer matches is another range's, so
 * a placeholder stands there until the matching one arrives. */
export function TokensSection({
  summary,
  today,
  selection,
  source,
  unreachable = false,
  onSelectSelection,
  onOpenDetail,
}: {
  summary: UsageSummaryV2 | null;
  today: UsageSummaryV2 | null;
  selection: UsageSelection;
  source: MenubarBridgeVersion;
  /** The Host doesn't answer: nothing is on its way. */
  unreachable?: boolean;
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
  // Cache reads: hidden on a v1 bridge without the detail.
  const showCache = current != null && (current.cacheReadTokens !== null || source === 'v2');
  const showToday = !isToday(selection) && today != null;
  const todayCache = today ? cacheReadText(today.cacheReadTokens, source) : null;
  const titles = RANGE_SUBTITLES[selection.mode];

  return (
    <Section
      title="Tokens"
      data-testid="mb-tokens"
      aside={(
        <>
          <Segmented size="sm" label="Range mode" value={selection.mode}
                     options={MODES.map(mode => ({ value: mode, label: mode === 'calendar' ? 'Calendar' : 'Rolling' }))}
                     onValueChange={mode => onSelectSelection({ mode, period: selection.period })} />
          <IconButton size="sm" icon={<ChevronRight />} label="Token details" onClick={onOpenDetail} />
        </>
      )}
    >
      <div className="mb-range">
        <Segmented size="sm" label="Range period" value={selection.period}
                   options={PERIODS.map(period => {
                     const label = PERIOD_LABELS[selection.mode][period];
                     return { value: period, label, ...(titles[period] !== label && { hint: titles[period] }) };
                   })}
                   onValueChange={period => onSelectSelection({ mode: selection.mode, period })} />
        {/* A rolling range says how long it is; "This Week" says it itself. */}
        {selection.mode === 'rolling' && <span className="mb-quiet" {...tipIfCut()}>{titles[selection.period]}</span>}
      </div>

      {empty ? (
        <div className="mb-empty" data-testid="mb-tokens-empty">
          <span>No token usage {EMPTY_RANGE[selection.mode][selection.period]}</span>
          <span className="mb-quiet">Active tokens appear here as your agents work.</span>
        </div>
      ) : !current && unreachable ? (
        <EmptyLine data-testid="mb-tokens-unknown">No numbers for this range yet</EmptyLine>
      ) : (
        <button type="button" className="mb-numbers" {...tip('Token details')} onClick={onOpenDetail} data-testid="mb-range-total">
          <Figure first label="Active tokens">
            {current ? <span {...activeTip(current.activeTokens)}>{formatTokens(current.activeTokens)}</span> : <span className="mb-wait" aria-label="Loading token total" />}
          </Figure>
          {showCache && current && (
            <Figure label="Cache reads" data-testid="mb-range-cache">
              {current.cacheReadTokens === null ? <span className="mb-quiet">Not reported</span> : formatTokens(current.cacheReadTokens)}
              {cacheReadPartial(current) && <span className="mb-quiet" {...tip(PARTIAL_TITLE)}> · partial</span>}
            </Figure>
          )}
          <span className="mb-trend">
            {current && <Sparkline buckets={current.buckets} asOf={current.asOf} selection={current.selection} width={120} height={22} />}
            <span className="mb-trend-ends">
              {axis?.[0] !== axis?.[1] && <span>{axis?.[0] ?? ''}</span>}
              <span>{axis?.[1] ?? ''}</span>
            </span>
          </span>
        </button>
      )}

      {showToday && today && (
        <Row inline label="Today" data-testid="mb-today-total" control={(
          <>
            {todayCache && <span className="mb-quiet">{todayCache}</span>}
            <span className="mb-value" {...activeTip(today.activeTokens)}>{formatTokens(today.activeTokens)} active</span>
          </>
        )} />
      )}

      <CoverageNote partial={partial} justStarted={justStarted && !empty} />

      {current && !empty && <AgentTokensList groups={current.byAgent} source={source} />}
    </Section>
  );
}

/** Per-agent active tokens, largest first, with the cache reads in a column
 * before them. Rows group by pluginId as well as id; a null id is an unknown
 * or removed Agent, never the selected one. */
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
  // An older Host reports them for few agents or none: no column of nothing.
  const showCache = source === 'v2' || groups.some(group => group.cacheReadTokens !== null);
  if (sorted.length === 0) return <EmptyLine>No usage in this range</EmptyLine>;
  return (
    <div data-testid="mb-agent-tokens">
      <div className="mb-subhead">
        <h4>By agent</h4>
        {showCache && <span className="mb-col">Cache reads</span>}
        <span className="mb-col is-last">Active</span>
      </div>
      {visible.map(group => (
        <Row
          key={groupKey(group)}
          className="is-line"
          inline
          data-agent-row={group.id ?? ''}
          leading={<AgentMark pluginId={group.pluginId} label={group.label} size={20} />}
          label={<span {...tipIfCut()}>{group.label}</span>}
          control={(
            <>
              {showCache && <CacheCell value={group.cacheReadTokens} source={source} />}
              <span className="mb-col is-last mb-value" {...activeTip(group.activeTokens)}>{formatTokens(group.activeTokens)}</span>
            </>
          )}
        />
      ))}
      {sorted.length > AGENT_ROWS_COLLAPSED && (
        <Button className="mb-more" variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? 'Show less' : `Show all ${sorted.length}`}
        </Button>
      )}
    </div>
  );
}

function CacheCell({ value, source }: { value: number | null; source: MenubarBridgeVersion }) {
  if (value !== null) return <span className="mb-col mb-quiet" {...tip(`${formatExact(value)} cache reads`)}>{formatTokens(value)}</span>;
  return <span className="mb-col mb-quiet" {...(source === 'v2' && tip('Cache reads not reported'))}>{source === 'v2' ? 'Not reported' : ''}</span>;
}

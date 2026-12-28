import { ChevronLeft } from 'lucide-react';
import { formatExact, formatTokens } from './format.js';
import { AgentMark } from './identity.js';
import { CoverageNote, Figure, MeterRow } from './parts.js';
import { groupKey, type ActiveGroup, type MenubarBridgeVersion, type UsageSummaryV2 } from './v2-types.js';
import { EmptyLine, IconButton, Section, tip, tipIfCut } from '../ui/index.js';

/** Secondary view: active-token breakdown by Agent and by model for the
 * selected range, plus the reported counters. Rows render largest first;
 * icons are the built-in logos, with the generic bot for unknown identity. */
export function DetailView({
  summary,
  periodLabel,
  source,
  onBack,
}: {
  summary: UsageSummaryV2 | null;
  periodLabel: string;
  source: MenubarBridgeVersion;
  onBack: () => void;
}) {
  return (
    <>
      <div className="mb-head">
        <IconButton icon={<ChevronLeft />} label="Back" onClick={onBack} />
        <span className="mb-title">Token details</span>
        <span className="mb-head-end">{periodLabel}</span>
      </div>
      <div className="mb-sheet ui-compact" data-testid="mb-details">
        {summary && (
          <div className="mb-numbers">
            <Counter label="Active" value={summary.activeTokens} source={source} first />
            <Counter label="Cache reads" value={summary.cacheReadTokens} source={source} />
            <Counter label="Total" value={summary.totalTokens} source={source} />
          </div>
        )}
        <CoverageNote partial={summary?.coverage === 'partial'} justStarted={summary != null && summary.trackingStartedAt > summary.from} />
        <Section title="By agent">{summary && <BreakdownRows groups={summary.byAgent} total={summary.activeTokens} />}</Section>
        <Section title="By model">{summary && <BreakdownRows groups={summary.byModel} total={summary.activeTokens} />}</Section>
      </div>
    </>
  );
}

function Counter({ label, value, source, first }: { label: string; value: number | null; source: MenubarBridgeVersion; first?: boolean }) {
  if (value === null && source === 'v1') return null;
  return (
    <Figure first={first} label={label}>
      {value === null ? <span className="mb-quiet">Not reported</span> : <span {...tip(formatExact(value))}>{formatTokens(value)}</span>}
    </Figure>
  );
}

/** Share bars use the panel's one neutral fill (no per-provider colors). */
function BreakdownRows({ groups, total }: { groups: readonly ActiveGroup[]; total: number }) {
  if (groups.length === 0) return <EmptyLine>No usage in this range</EmptyLine>;
  return (
    <>
      {[...groups].sort((a, b) => b.activeTokens - a.activeTokens).map(group => {
        const share = total > 0 ? Math.min(1, group.activeTokens / total) : 0;
        return (
          <MeterRow
            key={groupKey(group)}
            leading={<AgentMark pluginId={group.pluginId} label={group.label} size={20} />}
            label={<span className="mb-cut" {...tipIfCut()}>{group.label}</span>}
            value={<span {...tip(`${formatExact(group.activeTokens)} active tokens`)}>{formatTokens(group.activeTokens)}</span>}
            share={share}
            longest="100%"
            note={<span className="mb-quiet">{Math.round(share * 100)}%</span>}
          />
        );
      })}
    </>
  );
}

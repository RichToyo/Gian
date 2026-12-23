import { formatExact, formatTokens } from './format.js';
import { AgentMark } from './identity.js';
import { ICON, SvgIcon } from './icons.js';
import { groupKey, type ActiveGroup, type MenubarBridgeVersion, type UsageSummaryV2 } from './v2-types.js';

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
  const justStarted = summary != null && summary.trackingStartedAt > summary.from;
  const partial = summary != null && summary.coverage === 'partial';
  return (
    <div className="mb-view">
      <div className="mb-d-head">
        <button type="button" className="mb-iconbtn" title="Back" aria-label="Back" onClick={onBack}>
          <SvgIcon d={ICON.chevronLeft} size={15} />
        </button>
        <span className="mb-d-title">Token details</span>
        <span className="mb-d-period">{periodLabel}</span>
      </div>
      <div className="mb-d-body">
        {summary && (
          <div className="mb-d-counters">
            <Counter label="Active" value={summary.activeTokens} source={source} />
            <Counter label="Cache reads" value={summary.cacheReadTokens} source={source} />
            <Counter label="Total" value={summary.totalTokens} source={source} />
          </div>
        )}
        <div className="mb-card mb-d-sec">
          <div className="mb-sub-head"><span className="mb-sub-label">By agent</span></div>
          {summary ? <BreakdownRows groups={summary.byAgent} total={summary.activeTokens} /> : null}
        </div>
        <div className="mb-card mb-d-sec">
          <div className="mb-sub-head"><span className="mb-sub-label">By model</span></div>
          {summary ? <BreakdownRows groups={summary.byModel} total={summary.activeTokens} /> : null}
        </div>
        {partial && (
          <div className="mb-state-note">
            <SvgIcon d={ICON.info} size={13} />
            <span>Some sources aren’t reporting; actual usage may be higher</span>
          </div>
        )}
        {!partial && justStarted && (
          <div className="mb-state-note calm">
            <SvgIcon d={ICON.info} size={13} />
            <span>Just started — data still incomplete</span>
          </div>
        )}
      </div>
    </div>
  );
}

function Counter({ label, value, source }: { label: string; value: number | null; source: MenubarBridgeVersion }) {
  if (value === null && source === 'v1') return null;
  return (
    <div className="mb-card mb-d-counter">
      <span className="mb-d-counter-lbl">{label}</span>
      <span className={`mb-d-counter-val${value === null ? ' dim' : ''}`} title={value === null ? undefined : formatExact(value)}>
        {value === null ? 'Not reported' : formatTokens(value)}
      </span>
    </div>
  );
}

/** Share bars use the panel's one neutral fill (no per-provider colors). */
function BreakdownRows({
  groups,
  total,
}: {
  groups: readonly ActiveGroup[];
  total: number;
}) {
  if (groups.length === 0) {
    return <div className="mb-d-empty">No usage in this range</div>;
  }
  const sorted = [...groups].sort((a, b) => b.activeTokens - a.activeTokens);
  return (
    <>
      {sorted.map(group => {
        const pct = total > 0 ? Math.min(100, Math.round((group.activeTokens / total) * 100)) : 0;
        return (
          <div className="mb-d-row" key={groupKey(group)}>
            <span className="mb-d-line">
              <AgentMark pluginId={group.pluginId} label={group.label} size={16} className="mb-d-ico" />
              <span className="mb-d-name" title={group.label}>{group.label}</span>
              <span className="mb-d-pct">{pct}%</span>
              <span className="mb-d-val" title={`${formatExact(group.activeTokens)} active tokens`}>{formatTokens(group.activeTokens)}</span>
            </span>
            <span className="mb-d-track">
              <i style={{ width: `${pct}%` }} />
            </span>
          </div>
        );
      })}
    </>
  );
}

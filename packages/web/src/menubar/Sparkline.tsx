import type { UsageBucket, UsageSelection } from '@gian/shared';
import { bucketRangeLabel, formatExact, formatTokens, ongoingBucketIndex } from './format.js';

/* Compact trend: each bar is the total tokens newly consumed inside its time
 * bucket (not cumulative, never quota; bucket tokens are total, not active). Buckets with null tokens are not painted —
 * no-data is a gap, not a fake zero. Bar tooltips give the exact range and
 * thousands-separated value. */
const MAX_BAR = 14;

export function Sparkline({
  buckets,
  asOf,
  selection,
  width = 132,
  height = 30,
}: {
  buckets: readonly UsageBucket[];
  asOf: number;
  selection: UsageSelection;
  width?: number;
  height?: number;
}) {
  const gap = 1.5;
  const n = buckets.length;
  // Bars never grow past MAX_BAR, so a range with one or two buckets so far
  // (a Monday in "This Week") is a slim bar, not a solid block; the chart
  // is then only as wide as its bars, so the axis labels stay under them.
  const barWidth = n > 0 ? Math.min(MAX_BAR, (width - (n - 1) * gap) / n) : 0;
  const drawnWidth = n > 0 ? Math.round((n * barWidth + (n - 1) * gap) * 100) / 100 : width;
  const max = Math.max(1, ...buckets.map(b => b.tokens ?? 0));
  const current = ongoingBucketIndex(buckets, asOf);
  return (
    <svg className="mb-spark" width={drawnWidth} height={height} role="img" aria-label="Total tokens added per time bucket">
      {buckets.map((bucket, i) => {
        if (bucket.tokens == null) return null;
        const h = bucket.tokens <= 0 ? 1.5 : Math.max(1.5, (bucket.tokens / max) * (height - 3));
        const label = `${bucketRangeLabel(bucket, i === current, selection)} · ${formatExact(bucket.tokens)} total tokens (${formatTokens(bucket.tokens)})`;
        return (
          <rect
            key={bucket.from}
            x={i * (barWidth + gap)}
            y={height - h}
            width={barWidth}
            height={h}
            rx={1}
            tabIndex={0}
            className={i === current ? 'cur' : undefined}
            aria-label={label}
          >
            <title>{label}</title>
          </rect>
        );
      })}
    </svg>
  );
}

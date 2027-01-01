/**
 * How Gian's own tools work for the bots (v0.8.8, `GET /api/pa/telemetry`): how
 * often they are used, what works at the first try, what is refused and how
 * long it takes. The Host keeps no bot with a call, so these are all of them
 * together. It knows nothing of the page it is on.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { formatDayTime } from '@gian/shared';
import { loadPaResource } from '../api.js';
import { say } from '../connectors8/connector-parts.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, EmptyLine, EmptyState, IconButton, Row, Section, Segmented } from '../ui/index.js';

type T = ReturnType<typeof useT>;

/** As `PAToolStats` in the Host (storage/sqlite/pa_telemetry.go), as far as the page says it. */
export interface ToolStats {
  total_calls: number;
  success_count: number;
  /** The first call of a tool in an answer. */
  first_call_count: number;
  first_call_success_count: number;
  schema_failure_count: number;
  permission_denied_count: number;
  execution_error_count: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
}
export interface ToolTelemetry extends ToolStats { days: number; from: string; to: string; per_tool: Record<string, ToolStats> | null }

const RANGES = ['1', '7', '30', '90'] as const;
type Range = typeof RANGES[number];

/** The tools that have words of their own; any other has the name the agents know. */
const NAMED = new Set([
  'im_send', 'im_read', 'im_find', 'worker_routes', 'worker_delegate', 'worker_status', 'worker_control', 'work_manage', 'owner_ask', 'timer_set',
  'schedule_manage', 'memory_list', 'memory_read', 'memory_write', 'cua', 'stdio', 'gian_call', 'gian_pa_call', 'unknown',
]);

const number = (n: number) => n.toLocaleString('en-US');
/** Never "100%" while one failed, and never "0%" while one worked. */
export function share(part: number, of: number): string {
  const percent = part >= of ? 100 : part <= 0 ? 0 : Math.min(99, Math.max(1, Math.round((part / of) * 100)));
  return `${percent}%`;
}
export const timeWords = (ms: number, t: T): string => (ms < 1 ? t('toolActivity.ms.under') : ms < 1000 ? say(t, 'toolActivity.ms', { n: Math.round(ms) })
  : say(t, 'toolActivity.s', { n: ms < 10_000 ? (ms / 1000).toFixed(1) : number(Math.round(ms / 1000)) }));

function toolLine(stats: ToolStats, t: T): string {
  return [
    stats.first_call_count > 0 && say(t, 'toolActivity.row.first', { n: share(stats.first_call_success_count, stats.first_call_count) }),
    say(t, 'toolActivity.row.usual', { time: timeWords(stats.p50_latency_ms, t) }),
    ...([['wrong', stats.schema_failure_count], ['denied', stats.permission_denied_count], ['failed', stats.execution_error_count]] as const)
      .map(([kind, n]) => n > 0 && say(t, `toolActivity.row.${kind}`, { n: number(n) })),
  ].filter(Boolean).join(' · ');
}

export function ToolActivity({ onMissing }: { /** The Host has no such numbers. It stays the same function. */ onMissing?: () => void } = {}) {
  const t = useT();
  const [range, setRange] = useState<Range>('7');
  // What was read, with the range it is for: the numbers of one never stand under another.
  const [read, setRead] = useState<{ range: Range; stats: ToolTelemetry | null; failed: boolean } | null>(null);
  const [busy, setBusy] = useState(true);
  const asked = useRef(0);
  const load = useCallback(async (of: Range) => {
    const mine = asked.current += 1;
    setBusy(true);
    const stats = await loadPaResource<ToolTelemetry>(`/api/pa/telemetry?days=${of}`).catch((failure: { status?: number }) => {
      if (failure.status === 404) onMissing?.();
      return null;
    });
    if (mine !== asked.current) return;
    // Read again in vain, the numbers that are there stay, and it says so.
    setRead(before => ({ range: of, stats: stats ?? (before?.range === of ? before.stats : null), failed: !stats }));
    setBusy(false);
  }, [onMissing]);
  useEffect(() => { void load(range); return () => { asked.current += 1; }; }, [load, range]);
  const now = read?.range === range ? read : null;
  const stats = now?.stats;
  const tools = Object.entries(stats?.per_tool ?? {}).sort(([a, x], [b, y]) => y.total_calls - x.total_calls || (a < b ? -1 : 1));
  const value = (words: string) => <span className="ui-row-value">{words}</span>;
  return (
    <div data-testid="tool-activity" aria-busy={busy}>
      <Section>
        <Row label={t('toolActivity.range')} control={(
          <Segmented<Range> label={t('toolActivity.range')} value={range} onValueChange={setRange} size="sm" testIdPrefix="tool-activity-range"
                            options={RANGES.map(days => ({ value: days, label: days === '1' ? t('toolActivity.range.1') : say(t, 'toolActivity.range.n', { n: days }) }))} />
        )} />
      </Section>
      {!now && <EmptyLine busy role="status">{t('common.loading')}</EmptyLine>}
      {now?.failed && (
        <Alert tone="warning" data-testid="tool-activity-unread" action={<Button size="sm" busy={busy} onClick={() => void load(range)}>{t('common.retry')}</Button>}>{t('toolActivity.unread')}</Alert>
      )}
      {stats && stats.total_calls === 0 && (
        <EmptyState icon={<Activity />} title={t('toolActivity.none')} description={t('toolActivity.none.line')} data-testid="tool-activity-none"
                    action={<Button busy={busy} onClick={() => void load(range)}>{t('toolActivity.refresh')}</Button>} />
      )}
      {stats && stats.total_calls > 0 && (
        <>
          <Section title={t('toolActivity.all')} about={say(t, 'toolActivity.since', { from: formatDayTime(new Date(stats.from)), to: formatDayTime(new Date(stats.to)) })} data-testid="tool-activity-all"
                   aside={<IconButton size="sm" label={t('toolActivity.refresh')} icon={<RefreshCw />} aria-disabled={busy || undefined} data-testid="tool-activity-refresh" onClick={() => { if (!busy) void load(range); }} />}>
            <Row inline label={t('toolActivity.calls')} help={say(t, 'toolActivity.calls.help', { n: number(stats.success_count) })} control={value(number(stats.total_calls))} />
            {stats.first_call_count > 0 && (
              <Row inline label={t('toolActivity.first')} help={say(t, 'toolActivity.first.help', { n: number(stats.first_call_success_count), total: number(stats.first_call_count) })}
                   control={value(share(stats.first_call_success_count, stats.first_call_count))} />
            )}
            {([['wrong', stats.schema_failure_count], ['denied', stats.permission_denied_count], ['failed', stats.execution_error_count]] as const).map(([kind, n]) => (
              <Row key={kind} inline label={t(`toolActivity.${kind}`)} help={t(`toolActivity.${kind}.help`)} control={value(number(n))} />
            ))}
            <Row inline label={t('toolActivity.time')} help={say(t, 'toolActivity.time.help', { time: timeWords(stats.p95_latency_ms, t) })} control={value(timeWords(stats.p50_latency_ms, t))} />
          </Section>
          <Section title={t('toolActivity.byTool')} data-testid="tool-activity-tools">
            <div role="list">{tools.map(([name, one]) => (
              <Row key={name} role="listitem" inline data-tool={name} label={NAMED.has(name) ? t(`toolActivity.tool.${name}`) : <code className="mono">{name}</code>} help={toolLine(one, t)}
                   control={value(one.total_calls === 1 ? t('toolActivity.row.call') : say(t, 'toolActivity.row.calls', { n: number(one.total_calls) }))} />
            ))}</div>
          </Section>
        </>
      )}
    </div>
  );
}

import { useState } from 'react';
import { agentBarColor } from '../menubar/identity.js';
import type { QuotaRowModel } from '../menubar/quota-row.js';

const DEFAULT_VISIBLE_WINDOWS = 2;

/** Reusable multi-window + balance display shared between Menubar QuotaSection
 *  and Settings → Agents (0.7.7 card style). Renders up to 2 tightest/primary
 *  windows by default with an inline "+N more" expansion toggle, and keeps
 *  prepaid balances on an independent row so windows never swallow them. */
export function QuotaWindowsList({
  row,
  classPrefix = 'mb-q',
}: {
  row: QuotaRowModel;
  classPrefix?: 'mb-q' | 'as-q';
}) {
  const [expanded, setExpanded] = useState(false);
  const totalWindows = row.windows.length;
  const hiddenCount = Math.max(0, totalWindows - DEFAULT_VISIBLE_WINDOWS);
  const visibleWindows = expanded || hiddenCount === 0
    ? row.windows
    : row.windows.slice(0, DEFAULT_VISIBLE_WINDOWS);
  const barColor = agentBarColor(row.pluginId);

  return (
    <div className={`${classPrefix}-details`}>
      {visibleWindows.map(win => (
        <div
          key={win.id}
          className={`${classPrefix}-win`}
          data-quota-window={win.id}
        >
          <span className={`${classPrefix}-win-lbl`} title={win.label}>
            {win.label}
          </span>
          <span className={`${classPrefix}-win-bar`} aria-hidden="true">
            {win.barRatio !== null && (
              <i
                className={win.tone !== 'normal' ? `tone-${win.tone}` : undefined}
                style={{
                  width: `${Math.round(win.barRatio * 100)}%`,
                  background: win.tone === 'danger'
                    ? 'var(--danger)'
                    : win.tone === 'warn'
                      ? 'var(--warn)'
                      : barColor,
                }}
              />
            )}
          </span>
          <span className={`${classPrefix}-win-pct${win.remainingPercent === null ? ' dim' : ''}`}>
            {win.remainingPercent === null ? '—' : `${win.remainingPercent}%`}
          </span>
          {win.resetText && (
            <span
              className={`${classPrefix}-win-reset`}
              title={win.resetTitle ?? undefined}
            >
              {win.resetText}
            </span>
          )}
        </div>
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          className={`${classPrefix}-more`}
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          {expanded ? 'Show less' : `+${hiddenCount} more`}
        </button>
      )}
      {row.balances.length > 0 && (
        <div className={`${classPrefix}-bal`} data-quota-balance="true">
          <span className={`${classPrefix}-bal-lbl`}>Balance</span>
          <span className={`${classPrefix}-bal-val`}>{row.balances.join(' · ')}</span>
        </div>
      )}
    </div>
  );
}

import { useState } from 'react';
import { agentBarColor } from '../menubar/identity.js';
import type { QuotaRowModel } from '../menubar/quota-row.js';

const DEFAULT_VISIBLE_WINDOWS = 2;

/** Reusable multi-window + balance display shared between Menubar QuotaSection
 *  and Settings → Agents & Usage. The menubar renders up to 2 tightest/primary
 *  windows with an inline "+N more" toggle and a short countdown (exact time
 *  on hover). `complete` (Settings, M10.4) matches the avatar popover (PRD
 *  §§3.4–3.5): every simultaneous window, "% left" and the exact reset
 *  inline. Prepaid balances keep their own row so windows never swallow them. */
export function QuotaWindowsList({
  row,
  classPrefix = 'mb-q',
  complete = false,
}: {
  row: QuotaRowModel;
  classPrefix?: 'mb-q' | 'as-q';
  complete?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const totalWindows = row.windows.length;
  const hiddenCount = complete ? 0 : Math.max(0, totalWindows - DEFAULT_VISIBLE_WINDOWS);
  const visibleWindows = expanded || hiddenCount === 0
    ? row.windows
    : row.windows.slice(0, DEFAULT_VISIBLE_WINDOWS);
  const barColor = agentBarColor(row.pluginId);

  return (
    <div className={`${classPrefix}-details${complete ? ` ${classPrefix}-complete` : ''}`}>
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
            {win.remainingPercent === null ? '—' : complete ? `${win.remainingPercent}% left` : `${win.remainingPercent}%`}
          </span>
          {complete ? (
            (win.resetTitle ?? win.resetText) && (
              <span className={`${classPrefix}-win-reset`} data-testid="quota-reset-exact" title={win.resetText ?? undefined}>
                {win.resetTitle ?? win.resetText}
              </span>
            )
          ) : win.resetText && (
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

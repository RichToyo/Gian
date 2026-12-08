import { useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { Session } from '@gian/shared';
import { useT } from '../../i18n/index.js';

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    const scaled = value / 1_000_000;
    return `${scaled >= 10 ? scaled.toFixed(0) : scaled.toFixed(1).replace(/\.0$/, '')}m`;
  }
  if (value >= 1_000) {
    const scaled = value / 1_000;
    return `${scaled >= 10 ? scaled.toFixed(0) : scaled.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(value);
}

export function ContextUsageIndicator({ session, withLabel = false, withPercent = false }: {
  session: Session;
  /** The ring followed by "Context window 38% · used / capacity · left". */
  withLabel?: boolean;
  /** In the composer's control row (0.7.0 IDE shell): the ring and "38%";
   *  the tooltip carries the rest. */
  withPercent?: boolean;
}) {
  const t = useT();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [tooltipPosition, setTooltipPosition] = useState<{ left: number; top: number } | null>(null);
  const used = typeof session.context_tokens_used === 'number'
    ? session.context_tokens_used
    : null;
  const capacity = typeof session.context_window_tokens === 'number'
    && session.context_window_tokens > 0
    ? session.context_window_tokens
    : null;
  const hasRatio = used !== null && capacity !== null;
  const percent = hasRatio
    ? Math.round(Math.min(1, Math.max(0, used / capacity)) * 100)
    : null;
  const recalculating = used === null && Boolean(session.context_usage_updated_at);
  const conversationVisible = session.conversation_usage_complete === 1
    && typeof session.conversation_total_tokens === 'number';

  const showTooltip = () => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) return;
    // Left-align the tooltip's left edge with the ring (width 244 + 8px
    // gutter clamp); centering used to push it past the composer's left edge.
    setTooltipPosition({
      left: withLabel || withPercent
        ? Math.min(Math.max(rect.right - 244, 8), window.innerWidth - 244 - 8)
        : Math.min(Math.max(rect.left, 8), window.innerWidth - 244 - 8),
      top: rect.top - 8,
    });
  };

  const ringStyle = {
    '--context-progress': `${(percent ?? 0) * 3.6}deg`,
  } as CSSProperties;
  // The ring is accent-colored in every state (2026-09-15 owner): usage
  // levels live in the tooltip, not in shifting ring colors.
  const ariaLabel = percent === null
    ? t(recalculating ? 'composer.context.recalculating' : 'composer.context.afterResponse')
    : `${t('composer.context.title')}: ${percent}% ${t('composer.context.used')}`;

  return (
    <>
      <span
        ref={anchorRef}
        className="context-usage-anchor"
        role="img"
        tabIndex={0}
        aria-label={ariaLabel}
        onMouseEnter={showTooltip}
        onMouseLeave={() => setTooltipPosition(null)}
        onFocus={showTooltip}
        onBlur={() => setTooltipPosition(null)}
      >
        <span className="context-usage-ring" style={ringStyle} aria-hidden="true" />
        {withPercent && percent !== null && (
          <span className="context-usage-percent" aria-hidden="true" data-testid="context-usage-percent">{percent}%</span>
        )}
        {withLabel && (
          // Under the composer (owner 2026-12-03): the share, the tokens and
          // what is left, all within the composer's column.
          <span className="context-usage-label" aria-hidden="true" data-testid="context-usage-label">
            {hasRatio && percent !== null ? (
              <>
                {t('composer.context.title')} <b>{percent}%</b>
                {' · '}{formatTokenCount(used)} / {formatTokenCount(capacity)}
                {' · '}{t('composer.context.leftShort').replace('{n}', formatTokenCount(Math.max(0, capacity - used)))}
              </>
            ) : used !== null ? (
              <>{t('composer.context.title')} · {formatTokenCount(used)} {t('composer.context.tokensUsed')}</>
            ) : (
              <>{t('composer.context.title')} · {t(recalculating ? 'composer.context.recalculating' : 'composer.context.afterResponse')}</>
            )}
          </span>
        )}
      </span>
      {tooltipPosition && createPortal(
        <div
          className="context-usage-tooltip"
          role="tooltip"
          style={{ left: tooltipPosition.left, top: tooltipPosition.top }}
        >
          <div className="context-usage-tooltip-title">{t('composer.context.title')}</div>
          {hasRatio && percent !== null && (
            <>
              <div className="context-usage-tooltip-primary">
                {percent}% {t('composer.context.used')} ({100 - percent}% {t('composer.context.left')})
              </div>
              <div className="context-usage-tooltip-detail">
                {formatTokenCount(used)} / {formatTokenCount(capacity)} {t('composer.context.tokensUsed')}
              </div>
            </>
          )}
          {!hasRatio && used !== null && (
            <div className="context-usage-tooltip-detail">
              {formatTokenCount(used)} {t('composer.context.tokensUsed')}
            </div>
          )}
          {used === null && (
            <div className="context-usage-tooltip-state">
              {t(recalculating ? 'composer.context.recalculating' : 'composer.context.afterResponse')}
            </div>
          )}
          {conversationVisible && (
            <div className="context-usage-conversation">
              <div className="context-usage-tooltip-title">{t('composer.context.conversationTotal')}</div>
              <div className="context-usage-tooltip-primary">
                {session.conversation_total_tokens!.toLocaleString('en')} {t('composer.context.tokens')}
              </div>
              <div className="context-usage-breakdown">
                <span>{t('composer.context.input')} {(session.conversation_input_tokens ?? 0).toLocaleString('en')}</span>
                <span>{t('composer.context.output')} {(session.conversation_output_tokens ?? 0).toLocaleString('en')}</span>
                {(session.conversation_cached_input_tokens ?? 0) > 0 && (
                  <span>{t('composer.context.cached')} {(session.conversation_cached_input_tokens ?? 0).toLocaleString('en')}</span>
                )}
              </div>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

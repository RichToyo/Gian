/**
 * The loading skeleton of a bot's conversation (v0.8.2 WS-6b, audit B-04): skeleton
 * rows in the shape of what is loading, instead of a bare "Loading…".
 * Bars use `--surface-2` with a 900 ms pulse (none under reduced motion;
 * visual-language.md §10). Screen readers hear one "Loading…" status.
 */
import { useT } from '../i18n/index.js';

/** Two turns: how wide the bubble is, and the lines of the answer. */
const TURNS = [
  { asked: 38, lines: [72, 86, 54] },
  { asked: 52, lines: [80, 64] },
] as const;
const bar = (width: number) => <span key={width} className="b8-skel-bar" style={{ width: `${width}%` }} />;

/** The bot's conversation while it loads: what it was told at the right, what
 *  it answered at the left. */
export function BotActivitySkeleton() {
  const t = useT();
  return (
    <div className="b8-skel chat-column" role="status" aria-busy="true" aria-label={t('common.loading')} data-testid="bot-activity-skeleton">
      {TURNS.map(({ asked, lines }) => (
        <div className="b8-skel-turn" key={asked} aria-hidden>
          <span className="b8-skel-bubble" style={{ width: `${asked}%` }} />
          {lines.map(bar)}
        </div>
      ))}
      <div className="b8-skel-composer" aria-hidden />
    </div>
  );
}

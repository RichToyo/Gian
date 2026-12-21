/**
 * Loading skeletons for the Bots page (v0.8.2 WS-6b, audit B-04): skeleton
 * rows in the shape of what is loading, instead of a bare "Loading…".
 * Bars use `--surface-2` with a 900 ms pulse (none under reduced motion;
 * visual-language.md §10). Screen readers hear one "Loading…" status.
 */
import { useT } from '../i18n/index.js';

const STREAM_ROWS = [
  { lines: [38, 72] },
  { lines: [30, 86, 54] },
  { lines: [34, 64] },
] as const;

/** The bot's conversation while it loads: avatar + two or three lines per turn. */
export function BotActivitySkeleton() {
  const t = useT();
  return (
    <div className="b8-skel b8-skel-stream" role="status" aria-busy="true" aria-label={t('common.loading')} data-testid="bot-activity-skeleton">
      {STREAM_ROWS.map((row, index) => (
        <div className="b8-skel-turn" key={index} aria-hidden>
          <span className="b8-skel-av" />
          <span className="b8-skel-lines">
            {row.lines.map((width, line) => <span key={line} className="b8-skel-bar" style={{ width: `${width}%` }} />)}
          </span>
        </div>
      ))}
      <div className="b8-skel-composer" aria-hidden />
    </div>
  );
}

/** The Task drawer while the bot's detail and activity load: two card rows. */
export function BotDrawerSkeleton() {
  const t = useT();
  return (
    <div className="b8-skel b8-skel-drawer" role="status" aria-busy="true" aria-label={t('common.loading')} data-testid="botpane-skeleton">
      {[64, 48].map((width, index) => (
        <div className="b8-skel-card" key={index} aria-hidden>
          <span className="b8-skel-bar" style={{ width: `${width}%` }} />
          <span className="b8-skel-bar b8-skel-bar-sm" style={{ width: `${width + 20}%` }} />
        </div>
      ))}
    </div>
  );
}

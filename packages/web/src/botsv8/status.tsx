/**
 * Status words for Bots & Sessions rows (v0.8.2 WS-6b) on the shared
 * primitives: a status chip for bots and repos, and for Worker rows a dot
 * with a tooltip, with a chip only when the Worker needs the owner or
 * failed (audit B-02), so titles keep the row.
 */
import type { WorkerRow } from '../conversations/sidebar-model.js';
import { useT } from '../i18n/index.js';
import { Chip, StatusDot, type Tone } from '../ui/index.js';

/** Bot and repo statuses (BotsSidebar's `botStatus`) plus the Worker words. */
export type PillStatus = 'paused' | 'needs' | 'running' | 'failed' | 'done' | 'waiting' | 'stopped';

export const PILL_TONE: Record<PillStatus, Tone> = {
  running: 'success', needs: 'warning', waiting: 'warning', paused: 'neutral', stopped: 'neutral', failed: 'danger', done: 'info',
};

/** A bot's or repo's status: the shared status chip (WS-2), dot first. */
export function StatusPill({ status }: { status: PillStatus }) {
  const t = useT();
  return (
    <Chip tone={PILL_TONE[status]} dot={status !== 'paused' && status !== 'stopped'} className="b8-pill" data-tone={status} data-testid="status-pill">
      {t(`bots8.status.${status}`)}
    </Chip>
  );
}

/**
 * A Worker row's status (audit B-02): a dot with a tooltip; a chip only
 * when it waits on the owner (Needs you) or failed. Used by the sidebar's
 * Worker rows and the Task drawer's.
 */
export function WorkerStatus({ state }: { state: WorkerRow['state'] }) {
  const t = useT();
  if (state === 'waiting') return <StatusPill status="needs" />;
  if (state === 'failed') return <StatusPill status="failed" />;
  const word = state === 'working' ? 'running' : state;
  return (
    <StatusDot tone={PILL_TONE[word]} pulse={state === 'working'} label={t(`bots8.status.${word}`)}
               className="b8-wdot" data-testid="status-dot" data-tone={word} />
  );
}

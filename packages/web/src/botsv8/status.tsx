/**
 * The state of a Worker, a session or a bot at the end of its row (v0.8.5). In
 * a bot's Tasks a dot with its word in the tooltip, and the word itself only
 * where the Worker needs somebody, failed or was stopped, so that names keep
 * the row. In the sidebar always one sign: a number where something waits for the owner, a dot
 * for every other state.
 */
import { useT } from '../i18n/index.js';
import { workStatus, type WorkWord } from '../presentation/work-status.js';
import { Count, Status, tip, type StatusState } from '../ui/index.js';
import { relTime } from '../views/session-list-status.js';

const SAYS_ITS_WORD: ReadonlySet<StatusState> = new Set(['needs', 'decide', 'failed', 'stopped']);

/** What needs somebody, or ended otherwise than done, says its word; everything else is a dot. */
export function WorkerStatus({ state }: { state: WorkWord }) {
  const status = workStatus(state);
  return <Status state={status} as={SAYS_ITS_WORD.has(status) ? 'word' : 'dot'} />;
}

/** `why`: in other words than the state's own. */
export function RowSign({ state, n = 1, why, testId = 'row-sign' }: { state: StatusState; n?: number; why?: string; testId?: string }) {
  const t = useT();
  return state === 'needs' ? <Count n={n} kind="needs" label={t('side.needs.n').replace('{n}', String(n))} data-testid={testId} data-state="needs" />
    : <Status state={state} as="dot" data-testid={testId}>{why}</Status>;
}

export function RowTime({ at }: { at: string | null | undefined }) {
  const t = useT();
  return at ? <span {...tip(t('coding.session.lastActivity'))}>{relTime(at)}</span> : null;
}

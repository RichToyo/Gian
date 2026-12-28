import { useEffect, useRef, useState } from 'react';
import { formatDayTime, ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { PaTaskSummary } from '@gian/shared';
import { ChevronRight, ListChecks } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { workStatus } from '../presentation/work-status.js';
import { Status } from '../ui/index.js';
import { showTask, useActivityUi } from './activity-ui.js';
import { useBotActivity } from './bots-store.js';
import '../styles/task-card.css';

/** The clock for running times; ticks only while something runs. */
function useNow(active: boolean, every = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(timer);
  }, [active, every]);
  return now;
}

/** "45s", "13m", "1h 5m", "2d". */
function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** The steps before the current one are done. */
function stepBar(task: PaTaskSummary): Array<'done' | 'current' | 'todo'> {
  const step = task.currentStep;
  if (!step || step.total <= 0) return [];
  return Array.from({ length: step.total }, (_, index) => (index + 1 < step.index ? 'done' : index + 1 === step.index ? 'current' : 'todo'));
}

/** A task card asked to show its task (`showTask`): the bot's page opens Tasks
 *  at it (`onShow`). Requests made before the caller mounted are old. */
export function useActivityFocus(botId: string | null, onShow: () => void): void {
  const { focus } = useActivityUi();
  const seen = useRef(focus?.nonce ?? 0);
  const show = useRef(onShow);
  show.current = onShow;
  useEffect(() => {
    if (!focus || focus.nonce === seen.current) return;
    seen.current = focus.nonce;
    if (botId && focus.botId === botId) show.current();
  }, [focus, botId]);
}

/**
 * "Task started" in the bot's conversation: its title, step progress and state,
 * and Timeline › to show it in Tasks. A task the Host does not list (or before
 * it is read) shows its title only.
 */
export function TaskCard({ botId, taskId, title, at }: {
  botId: string;
  taskId: string | null;
  title: string;
  at: number;
}) {
  const t = useT();
  const view = useBotActivity(botId);
  const task = taskId ? [...(view?.working ?? []), ...(view?.done ?? [])].find(entry => entry.id === taskId) ?? null : null;
  const finished = task ? task.state === 'done' || task.state === 'failed' || task.state === 'cancelled' : false;
  const now = useNow(!!task && !finished);
  const bar = task ? stepBar(task) : [];
  const step = task?.currentStep ? task.currentStep : null;
  const state = task ? t(`status.${workStatus(task.state)}`) : null;
  const time = task
    ? finished
      ? task.finishedAt !== null ? t('activity.took').replace('{time}', elapsed(task.finishedAt - task.startedAt)) : null
      : elapsed(now - task.startedAt)
    : null;
  const body = (
    <>
      <span className="tk-ic" aria-hidden><ListChecks /></span>
      <span className="tk-b">
        <span className="tk-l">{t('activity.card.started').replace('{time}', formatDayTime(at))}</span>
        <b>{task?.title || title}</b>
        {step && (
          <span className="tk-p">
            {bar.length > 0 && (
              <span className="tk-bar" aria-hidden>{bar.map((part, index) => <i key={index} className={part} />)}</span>
            )}
            <span className="tk-step">{t('activity.step')
              .replace('{n}', String(step.index)).replace('{total}', String(step.total)).replace('{title}', step.title)}</span>
          </span>
        )}
      </span>
      {task && (
        <span className="tk-r">
          <Status state={workStatus(task.state)}>{[state, time].filter(Boolean).join(' · ')}</Status>
          <span className="tk-open">{t('activity.card.timeline')}<ChevronRight size={ICON_SIZE_SMALL} aria-hidden /></span>
        </span>
      )}
    </>
  );
  return (
    <div className="taskc" data-testid="bot-task-card" data-task={taskId ?? undefined}>
      {task ? (
        <button type="button" className="taskc-in" onClick={() => showTask(botId, task.id)}>{body}</button>
      ) : (
        <div className="taskc-in">{body}</div>
      )}
    </div>
  );
}

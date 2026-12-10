/**
 * Status › Tasks: one row per task (state, step, Workers), expandable to
 * where it started, what waits on the owner, its Workers (Open → the
 * read-only Worker conversation) and the bot ↔ Worker activity. This is the
 * only place job cards and Worker traffic show (amendment 4).
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, CircleCheck, CircleHelp, CircleX, CornerDownRight, ListTodo, LoaderCircle } from 'lucide-react';
import { formatTime } from '@gian/chat-ui';
import { AgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { isOpenTask, orderTasks, type TaskView } from './tasks-model.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

function StateIcon({ state }: { state: TaskView['state'] }) {
  if (state === 'needs_you') return <CircleHelp className="cv-task-ic" data-tone="need" aria-hidden />;
  if (state === 'done') return <CircleCheck className="cv-task-ic" data-tone="ok" aria-hidden />;
  if (state === 'failed' || state === 'cancelled') return <CircleX className="cv-task-ic" data-tone="fail" aria-hidden />;
  return <LoaderCircle className="cv-task-ic" data-tone="work" aria-hidden />;
}

export interface TaskActions {
  /** Opens the thread the task started in (its card or summary). */
  openOrigin(task: TaskView): void;
  /** Opens the task's waiting decision card where it lives. */
  openDecision?(task: TaskView): void;
  /** Shows the next page of the task's activity; rejects when the read failed. */
  loadMoreActivity?(task: TaskView): Promise<boolean>;
  /** Opens a Worker's read-only conversation. */
  openWorker(sessionId: string): void;
  /** A channel task whose origin is gone (0.7.7): cancel it, or reassign it
   *  to one of `reassignTo`. Absent: the note alone. */
  resolve?(task: TaskView, action: { kind: 'cancel' } | { kind: 'reassign'; botId: string }): Promise<unknown>;
  reassignTo?: readonly { id: string; name: string }[];
}

export function TasksSection({ tasks, actions, originLabel, initiallyOpen = [] }: {
  tasks: readonly TaskView[];
  actions: TaskActions;
  /** "#build · your message" style words for a task's origin. */
  originLabel: (task: TaskView) => string | null;
  initiallyOpen?: readonly string[];
}) {
  const t = useT();
  // Expanded = listed in `initiallyOpen` XOR toggled by the owner, so a task
  // that arrives after the first render still opens as asked.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const ordered = orderTasks(tasks);
  return (
    <section className="cv-tasks" aria-labelledby="cv-tasks-hd" data-testid="status-tasks">
      <header className="cv-tasks-hd">
        <ListTodo aria-hidden />
        <h4 id="cv-tasks-hd">{t('conversations.tasks.title')}</h4>
        <span className="cv-tasks-n">{tasks.length}</span>
      </header>
      <p className="cv-tasks-note">{t('conversations.tasks.note')}</p>
      {ordered.length === 0 && <p className="cv-empty-line">{t('conversations.tasks.none')}</p>}
      {ordered.map(task => {
        const expanded = initiallyOpen.includes(task.id) !== toggled.has(task.id);
        const toggle = () => setToggled(current => {
          const next = new Set(current);
          if (next.has(task.id)) next.delete(task.id); else next.add(task.id);
          return next;
        });
        const origin = originLabel(task);
        return (
          <article key={task.id} className="cv-task" data-state={task.state} data-open={expanded ? 'true' : undefined} data-testid={`task-${task.id}`}>
            <button type="button" className="cv-task-hd" aria-expanded={expanded} onClick={toggle}>
              <StateIcon state={task.state} />
              <span className="cv-task-main">
                <b>{task.title}</b>
                <span className="cv-task-sub" data-tone={task.state === 'needs_you' ? 'need' : undefined}>
                  {[t(`channel.job.state.${task.state}`),
                    task.step ? fill(t('channel.job.step'), task.step) : null].filter(Boolean).join(' · ')}
                </span>
                {task.step && (
                  <span className="cv-steps" aria-hidden>
                    {Array.from({ length: task.step.total }, (_, i) => (
                      <i key={i} data-done={i + 1 < task.step!.index ? 'true' : undefined} data-now={i + 1 === task.step!.index ? 'true' : undefined} />
                    ))}
                  </span>
                )}
              </span>
              <span className="cv-task-logos" aria-hidden>
                {task.workers.slice(0, 3).map(worker => <AgentLogo key={worker.sessionId} proxy={worker.agent} fallback={worker.agentName ?? worker.title} size={16} />)}
              </span>
              {expanded ? <ChevronDown className="cv-task-chev" aria-hidden /> : <ChevronRight className="cv-task-chev" aria-hidden />}
            </button>
            {expanded && (
              <div className="cv-task-body">
                {task.origin && (
                  <button type="button" className="cv-task-origin" onClick={() => actions.openOrigin(task)} data-testid={`task-origin-${task.id}`}>
                    <CornerDownRight aria-hidden />{fill(t('conversations.tasks.startedFrom'), { where: origin ?? t('channel.thread.title') })}
                  </button>
                )}
                {task.ownerResolution && (
                  <p className="cv-task-resolve" role="status">{t('conversations.tasks.resolve')}</p>
                )}
                {task.ownerResolution && actions.resolve && (
                  <ResolveTask task={task} resolve={actions.resolve} bots={actions.reassignTo ?? []} />
                )}
                {task.decision && (
                  <div className="cv-task-wait" data-testid={`task-decision-${task.id}`}>
                    <h5>{t('conversations.tasks.waiting')}</h5>
                    <p>{task.decision.labels.join(' · ')}</p>
                    {(task.origin || task.decision.target) && (
                      <button type="button" className="cv-go" data-testid={`task-go-card-${task.id}`}
                              onClick={() => (actions.openDecision ?? actions.openOrigin)(task)}>{t('conversations.tasks.goToCard')}<ChevronRight aria-hidden /></button>
                    )}
                  </div>
                )}
                {task.workers.length > 0 && (
                  <>
                    <h5>{t('conversations.tasks.workers')}</h5>
                    <ul className="cv-task-workers">
                      {task.workers.map(worker => (
                        <li key={worker.sessionId}>
                          <AgentLogo proxy={worker.agent} fallback={worker.agentName ?? worker.title} size={16} />
                          <span className="cv-tw-name">{worker.agentName ? <><b>{worker.agentName}</b> · {worker.title}</> : <b>{worker.title}</b>}</span>
                          <span className="cv-tw-state" data-tone={worker.state}><i className="cv-dot" data-tone={worker.state} aria-hidden />{t(`channel.worker.${worker.state}`)}</span>
                          <button type="button" className="cv-open" data-testid={`task-worker-open-${worker.sessionId}`}
                                  onClick={() => actions.openWorker(worker.sessionId)}>{t('conversations.tasks.open')}<ChevronRight aria-hidden /></button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {task.activity.length > 0 && (
                  <>
                    <h5>{t('conversations.tasks.activity')} <span className="cv-h5-sub">· {t('conversations.tasks.activityNote')}</span></h5>
                    <ol className="cv-activity" data-testid={`task-activity-${task.id}`}>
                      {task.activity.map(line => (
                        <li key={line.id} data-tone={line.tone} data-from={line.from.kind} data-entry-id={line.id}>
                          <time dateTime={new Date(line.at).toISOString()}>{formatTime(line.at)}</time>
                          <span><b>{line.from.name}:</b> {line.text}</span>
                        </li>
                      ))}
                    </ol>
                    {task.activityMore && actions.loadMoreActivity && (
                      <MoreActivity task={task} load={actions.loadMoreActivity} />
                    )}
                  </>
                )}
                {!isOpenTask(task) && task.latestUpdate && <p className="cv-task-final">{task.latestUpdate}</p>}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}

/** "Show more activity": the next page of the exchange, with Retry on failure. */
function MoreActivity({ task, load }: { task: TaskView; load: (task: TaskView) => Promise<boolean> }) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const more = () => {
    setState('loading');
    void load(task).then(() => setState('idle'), () => setState('failed'));
  };
  return (
    <p className="cv-activity-more" data-state={state}>
      {state === 'failed' && <span role="alert">{t('conversations.tasks.activityFailed')} </span>}
      <button type="button" className="cv-retry" disabled={state === 'loading'} data-testid={`task-activity-more-${task.id}`} onClick={more}>
        {state === 'loading' ? t('conversations.tasks.activityLoading') : state === 'failed' ? t('conversations.composer.retry') : t('conversations.tasks.activityMore')}
      </button>
    </p>
  );
}

/** Cancel / Reassign for a task whose origin is gone (channels, 0.7.7). */
function ResolveTask({ task, resolve, bots }: {
  task: TaskView;
  resolve: NonNullable<TaskActions['resolve']>;
  bots: readonly { id: string; name: string }[];
}) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  const [to, setTo] = useState('');
  const run = (action: Parameters<typeof resolve>[1]) => {
    setState('busy');
    void resolve(task, action).then(() => setState('idle'), () => setState('failed'));
  };
  return (
    <div className="cv-task-actions" data-testid={`task-resolve-${task.id}`}>
      <button type="button" className="cv-retry" disabled={state === 'busy'} data-testid={`task-cancel-${task.id}`}
              onClick={() => run({ kind: 'cancel' })}>{t('groups.tasks.cancel')}</button>
      {bots.length > 0 && (
        <select className="select cv-task-to" value={to} disabled={state === 'busy'} aria-label={t('groups.tasks.reassign')}
                data-testid={`task-reassign-${task.id}`}
                onChange={event => { const botId = event.target.value; setTo(''); if (botId) run({ kind: 'reassign', botId }); }}>
          <option value="">{t('groups.tasks.reassign')}</option>
          {bots.map(bot => <option key={bot.id} value={bot.id}>{fill(t('groups.tasks.reassignTo'), { name: bot.name })}</option>)}
        </select>
      )}
      {state === 'failed' && <span className="cv-fail" role="alert">{t('groups.tasks.failed')}</span>}
    </div>
  );
}

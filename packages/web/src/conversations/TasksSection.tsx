/**
 * The Tasks pane: one row per task (state, step, Workers), expandable to
 * where it started, what waits on the owner, its Workers (Open → the
 * read-only Worker conversation) and the bot ↔ Worker activity. This is the
 * only place job cards and Worker traffic show (amendment 4).
 */
import { useState } from 'react';
import { CornerDownRight } from 'lucide-react';
import { formatDayTime } from '@gian/chat-ui';
import { AgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { workStatus } from '../presentation/work-status.js';
import { Alert, Button, EmptyLine, FieldError, OpenRow, Page, Select, Status } from '../ui/index.js';
import { isOpenTask, orderTasks, type TaskView } from './tasks-model.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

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
    <Page side role="region" aria-label={t('conversations.tasks.title')} data-testid="status-tasks">
      <p className="ui-section-about">{t('conversations.tasks.note')}</p>
      {ordered.length === 0 && <EmptyLine>{t('conversations.tasks.none')}</EmptyLine>}
      {ordered.map(task => {
        const expanded = initiallyOpen.includes(task.id) !== toggled.has(task.id);
        const toggle = () => setToggled(current => {
          const next = new Set(current);
          if (next.has(task.id)) next.delete(task.id); else next.add(task.id);
          return next;
        });
        const origin = originLabel(task);
        return (
          <OpenRow
            key={task.id} data-testid={`task-${task.id}`} data-state={task.state} label={task.title} open={expanded} onOpen={toggle}
            help={task.step ? fill(t('channel.job.step'), task.step) : undefined}
            end={<>
              {task.workers.slice(0, 3).map(worker => <AgentLogo key={worker.sessionId} proxy={worker.agent} fallback={worker.agentName ?? worker.title} size={16} />)}
              <Status state={workStatus(task.state)} />
            </>}
          >
            {task.origin && (
              <OpenRow leading={<CornerDownRight aria-hidden />} label={fill(t('conversations.tasks.startedFrom'), { where: origin ?? t('channel.thread.title') })}
                       openTestId={`task-origin-${task.id}`} onOpen={() => actions.openOrigin(task)} />
            )}
            {task.ownerResolution && (
              <Alert small tone="warning" role="status">{t('conversations.tasks.resolve')}</Alert>
            )}
            {task.ownerResolution && actions.resolve && (
              <ResolveTask task={task} resolve={actions.resolve} bots={actions.reassignTo ?? []} />
            )}
            {task.decision && (
              <div className="cv-decision" data-testid={`task-decision-${task.id}`}>
                <p className="cv-decision-k">{t('conversations.tasks.waiting')}</p>
                <p className="cv-decision-note">{task.decision.labels.join(' · ')}</p>
                {(task.origin || task.decision.target) && (
                  <div className="cv-decision-opts">
                    <Button size="sm" data-testid={`task-go-card-${task.id}`} onClick={() => (actions.openDecision ?? actions.openOrigin)(task)}>{t('conversations.tasks.goToCard')}</Button>
                  </div>
                )}
              </div>
            )}
            {task.workers.length > 0 && (
              <>
                <h4 className="cv-task-part">{t('conversations.tasks.workers')}</h4>
                {task.workers.map(worker => (
                  <OpenRow
                    key={worker.sessionId} openTestId={`task-worker-open-${worker.sessionId}`}
                    leading={<AgentLogo proxy={worker.agent} fallback={worker.agentName ?? worker.title} size={16} />}
                    label={worker.title} help={worker.agentName}
                    end={<Status state={workStatus(worker.state)}>{worker.state === 'denied' ? t('channel.worker.denied') : undefined}</Status>}
                    onOpen={() => actions.openWorker(worker.sessionId)}
                  />
                ))}
              </>
            )}
            {task.activity.length > 0 && (
              <>
                <h4 className="cv-task-part">{t('conversations.tasks.activity')} <span>· {t('conversations.tasks.activityNote')}</span></h4>
                <ol className="cv-activity" data-testid={`task-activity-${task.id}`}>
                  {task.activity.map(line => (
                    <li key={line.id} data-tone={line.tone} data-from={line.from.kind} data-entry-id={line.id}>
                      <time dateTime={new Date(line.at).toISOString()}>{formatDayTime(line.at)}</time>
                      <span><b>{line.from.name}:</b> {line.text}</span>
                    </li>
                  ))}
                </ol>
                {task.activityMore && actions.loadMoreActivity && (
                  <MoreActivity task={task} load={actions.loadMoreActivity} />
                )}
              </>
            )}
            {!isOpenTask(task) && task.latestUpdate && <p className="ui-section-about">{task.latestUpdate}</p>}
          </OpenRow>
        );
      })}
    </Page>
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
  const run = (action: Parameters<typeof resolve>[1]) => {
    setState('busy');
    void resolve(task, action).then(() => setState('idle'), () => setState('failed'));
  };
  return (
    <div className="ui-section-acts" data-testid={`task-resolve-${task.id}`}>
      <Button size="sm" disabled={state === 'busy'} data-testid={`task-cancel-${task.id}`} onClick={() => run({ kind: 'cancel' })}>{t('groups.tasks.cancel')}</Button>
      {bots.length > 0 && (
        <Select size="sm" value="" placeholder={t('groups.tasks.reassign')} disabled={state === 'busy'} aria-label={t('groups.tasks.reassign')}
                data-testid={`task-reassign-${task.id}`}
                options={bots.map(bot => ({ value: bot.id, label: fill(t('groups.tasks.reassignTo'), { name: bot.name }) }))}
                onValueChange={botId => run({ kind: 'reassign', botId })} />
      )}
      {state === 'failed' && <FieldError>{t('groups.tasks.failed')}</FieldError>}
    </div>
  );
}

/**
 * The Workers that messages started, in what one sees of a conversation
 * (v0.8.6). The timeline only says how many there are: in the bar of the
 * message's thread, which opens the thread and nothing else, or beside the
 * name over a message without replies. The way to them is one button, in the
 * head of the conversation and in the head of the thread, where nothing comes
 * or goes under the hand.
 */
import { createContext } from 'react';
import { Hammer } from 'lucide-react';
import { formatDayTime } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { Button, named, Status } from '../ui/index.js';
import type { TaskView } from './tasks-model.js';

const fill = (template: string, n: number) => template.split('{n}').join(String(n));
type T = (key: string) => string;

/** How many there are, how many work now, and how many of their tasks wait for the owner. */
export interface WorkerCount { total: number; running: number; needs: number; lastAt: number | null }

/** By the message that started them, for the rows of the timeline. */
export const MessageWorkersContext = createContext<ReadonlyMap<string, WorkerCount>>(new Map());

/** All Workers of these tasks, and those of each message of this conversation. */
export function countWorkers(tasks: readonly TaskView[], channelId: string, waits: (task: TaskView) => boolean): { all: WorkerCount; of: ReadonlyMap<string, WorkerCount> } {
  const none: WorkerCount = { total: 0, running: 0, needs: 0, lastAt: null };
  const add = (now: WorkerCount, task: TaskView): WorkerCount => ({
    total: now.total + task.workers.length,
    running: now.running + task.workers.filter(worker => worker.state === 'working').length,
    needs: now.needs + (waits(task) ? 1 : 0),
    lastAt: Math.max(now.lastAt ?? 0, ...task.activity.map(row => row.at)) || null,
  });
  let all = none;
  const of = new Map<string, WorkerCount>();
  for (const task of tasks) {
    if (task.workers.length === 0) continue;
    all = add(all, task);
    if (task.origin?.channelId === channelId) of.set(task.origin.rootId, add(of.get(task.origin.rootId) ?? none, task));
  }
  return { all, of };
}

const needWords = (t: T, n: number) => fill(t(n === 1 ? 'conversations.needs.one' : 'conversations.needs.many'), n);
/** "2 Workers running", or "3 Workers" when none does. */
const runWords = (t: T, { total, running }: WorkerCount) => (running > 0
  ? fill(t(running === 1 ? 'im.workers.runningOne' : 'im.workers.runningMany'), running)
  : fill(t(total === 1 ? 'im.workers.one' : 'im.workers.many'), total));
/** All there is to say, in one line. */
const allWords = (t: T, of: WorkerCount) => [
  fill(t(of.total === 1 ? 'im.workers.one' : 'im.workers.many'), of.total),
  of.running > 0 && fill(t('im.workers.running'), of.running),
  of.needs > 0 && needWords(t, of.needs),
  of.running === 0 && of.needs === 0 && of.lastAt !== null && t('im.workers.last').replace('{time}', formatDayTime(of.lastAt)),
].filter(Boolean).join(' · ');

/** In the timeline: words, never a button. */
export function WorkersWords({ of }: { of: WorkerCount }) {
  const t = useT();
  return (
    <>
      <span className="cv-workers-run">{runWords(t, of)}</span>
      {of.needs > 0 && <Status state="needs">{needWords(t, of.needs)}</Status>}
    </>
  );
}

/** The same in the margin of a message that has no head of its own: a sign,
 *  with the words where the pointer rests on it. */
export function WorkersSign({ of }: { of: WorkerCount }) {
  const t = useT();
  return <span className="cv-workers-sign" data-needs={of.needs > 0 ? 'true' : undefined} data-tip={allWords(t, of)} aria-hidden><Hammer /></span>;
}

/** To the list of them: how many work now, and an amber dot while one of them
 *  waits for the owner. */
export function WorkersButton({ of, pressed, onClick, testId }: { of: WorkerCount; pressed?: boolean; onClick: () => void; testId: string }) {
  const t = useT();
  return (
    <Button size="head" variant="ghost" className="cv-workers-go" icon={<Hammer />} aria-pressed={pressed} {...named(allWords(t, of))} data-testid={testId} onClick={onClick}>
      {of.running > 0 && <span>{of.running}</span>}
      {of.needs > 0 && <Status state="needs" as="dot" beside />}
    </Button>
  );
}

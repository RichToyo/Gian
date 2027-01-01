/**
 * What a bot's Tasks say with a Host that counts its work (v0.8.8,
 * bots/bot-lifecycle.ts): the Workers of a task in words, a Worker that waits
 * and one that is silent, and cancelling what nobody has worked on for a while.
 * An old task is a hint and never "done": only the owner closes it here.
 */
import { useState } from 'react';
import { cancelOldPaJob } from '../assistants/pa-client.js';
import type { BotWorker } from '../bots/bots-client.js';
import { peekBotLifecycle, refreshBotLifecycle, type BotLifecycle, type WorkCount, type WorkerSign } from '../bots/bot-lifecycle.js';
import { agoWords, errorWords, say } from '../connectors8/connector-parts.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, Dialog, Row } from '../ui/index.js';
import { activeWorker } from './bot-sessions.js';

type T = ReturnType<typeof useT>;

/** "3 days": how long something has been so, in its largest whole unit. */
export function spanWords(ms: number, t: T): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  return n === 1 ? t(`bots8.work.${unit}`) : say(t, `bots8.work.${unit}s`, { n });
}

/** The page's clock goes in half minutes, so seconds are not in it. */
const ago = (at: number, now: number, t: T) => (now - at < 60_000 ? t('conn8.ago.now') : agoWords(at, now, t));

/** Every Worker of a task once, as the Host counts it: what it does now, else the newest work it was given. */
export function onePerWorker(workers: readonly BotWorker[]): BotWorker[] {
  const newest = new Map<string, BotWorker>();
  for (const worker of workers) {
    const key = `${worker.jobId} ${worker.sessionId}`;
    const other = newest.get(key);
    if (!other || Number(activeWorker(worker)) - Number(activeWorker(other)) > 0
      || (activeWorker(worker) === activeWorker(other) && worker.createdAt > other.createdAt)) newest.set(key, worker);
  }
  return workers.filter(worker => newest.get(`${worker.jobId} ${worker.sessionId}`) === worker);
}

/** "1 Worker running · 2 done · last active 3 min ago". Only the first number says what is counted. */
export function workWords(item: WorkCount, signs: Iterable<WorkerSign>, now: number, t: T): string[] {
  const words: string[] = item.old ? [say(t, 'bots8.work.old', { time: spanWords(now - item.lastAt, t) })] : [];
  let named = false;
  for (const kind of ['running', 'done', 'failed'] as const) {
    const n = item[kind];
    if (n === 0) continue;
    words.push(named ? say(t, `bots8.work.${kind}.more`, { n }) : n === 1 ? t(`bots8.work.${kind}.one`) : say(t, `bots8.work.${kind}.n`, { n }));
    named = true;
  }
  if (!named) words.push(t(item.lastWorkerAt === null ? 'bots8.work.none' : 'bots8.work.noneRunning'));
  let last = item.lastWorkerAt ?? 0;
  for (const sign of signs) if (sign.workId === item.id) last = Math.max(last, sign.lastAt ?? 0);
  if (last > 0 && !item.old) words.push(say(t, 'bots8.work.last', { ago: ago(last, now, t) }));
  return words;
}

/** What is known of a running Worker, besides that it runs. */
export function workerSign(worker: BotWorker, lifecycle: BotLifecycle | null, now: number, t: T): { state: 'waits' | 'silent' | 'active'; words: string } | null {
  const sign = activeWorker(worker) ? lifecycle?.workers?.get(worker.id) : undefined;
  if (!sign) return null;
  if (sign.waits) return { state: 'waits', words: t('bots8.work.waits') };
  if (sign.lastAt === null) return null;
  const silent = lifecycle?.silentAfter ? now - sign.lastAt >= lifecycle.silentAfter : false;
  return silent ? { state: 'silent', words: say(t, 'bots8.work.silentFor', { time: spanWords(now - sign.lastAt, t) }) }
    : { state: 'active', words: say(t, 'bots8.work.lastSign', { ago: ago(sign.lastAt, now, t) }) };
}

/** Why the Host left a task as it is, from what it says of it now. */
function whyItStays(botId: string, id: string, t: T): string {
  const item = peekBotLifecycle(botId)?.work?.get(id);
  return t(`bots8.tidy.why.${item && !item.open ? 'over' : item && item.running > 0 ? 'worker' : 'changed'}`);
}

/** Cancels a task nobody works on. It stops no Worker; one that has begun meanwhile keeps the task open, and the page says so. */
export async function cancelOldTask(botId: string, item: Pick<WorkCount, 'id' | 'title'>, t: T): Promise<void> {
  if (await cancelOldPaJob(item.id)) return;
  await refreshBotLifecycle(botId);
  toast({ kind: 'info', message: say(t, 'bots8.work.stays', { title: item.title, why: whyItStays(botId, item.id, t) }) });
}

/** The line over the tasks while several are old, and what it opens. */
export function TidyUp({ botId, lifecycle, now }: { botId: string; lifecycle: BotLifecycle; now: number }) {
  const t = useT();
  const old = [...lifecycle.work?.values() ?? []].filter(item => item.old);
  // What the question lists is what it does, whatever changes meanwhile.
  const [asked, setAsked] = useState<WorkCount[] | null>(null);
  return (
    <>
      {old.length > 1 && (
        <Row inline data-testid="botpane-tidy" label={say(t, 'bots8.tidy.line', { n: old.length, time: spanWords(lifecycle.oldAfter, t) })}
             control={<Button size="sm" data-testid="botpane-tidy-open" onClick={() => setAsked(old)}>{t('bots8.tidy.open')}</Button>} />
      )}
      {asked && <TidyDialog botId={botId} items={asked} after={lifecycle.oldAfter} now={now} onClose={() => setAsked(null)} />}
    </>
  );
}

function TidyDialog({ botId, items, after, now, onClose }: { botId: string; items: WorkCount[]; after: number; now: number; onClose: () => void }) {
  const t = useT();
  const [done, setDone] = useState<number | null>(null);
  const [left, setLeft] = useState<Array<{ item: WorkCount; why: string }> | null>(null);
  const total = items.length;
  const run = async () => {
    const stays: WorkCount[] = [];
    const failed = new Map<string, string>();
    // One after the other: each is its own answer, and the Host writes them one by one anyway.
    for (const [index, item] of items.entries()) {
      setDone(index + 1);
      try {
        if (!await cancelOldPaJob(item.id)) stays.push(item);
      } catch (failure) {
        failed.set(item.id, errorWords(failure));
      }
    }
    if (stays.length > 0) await refreshBotLifecycle(botId);
    const rest = items.filter(item => failed.has(item.id) || stays.includes(item)).map(item => ({
      item, why: failed.has(item.id) ? say(t, 'bots8.tidy.why.failed', { error: failed.get(item.id)! }) : whyItStays(botId, item.id, t),
    }));
    if (rest.length > 0) { setLeft(rest); return; }
    toast({ kind: 'success', message: say(t, 'bots8.tidy.done', { n: total }) });
    onClose();
  };
  if (left) {
    return (
      <Dialog onClose={onClose} data-testid="botpane-tidy-left"
              title={left.length === 1 ? t('bots8.tidy.left.one') : say(t, 'bots8.tidy.left.n', { n: left.length })}
              description={say(t, 'bots8.tidy.left.about', { n: total - left.length, total })}
              footer={<Button variant="primary" onClick={onClose}>{t('common.close')}</Button>}>
        <div role="list">{left.map(({ item, why }) => <Row key={item.id} role="listitem" label={item.title} help={why} />)}</div>
      </Dialog>
    );
  }
  const doing = done === null ? '' : say(t, 'bots8.tidy.doing', { n: done, total });
  return (
    <Dialog onClose={onClose} busy={done !== null} data-testid="botpane-tidy-dialog"
            title={say(t, 'bots8.tidy.title', { n: total })} description={say(t, 'bots8.tidy.about', { time: spanWords(after, t) })}
            footer={<>
              <Button data-autofocus onClick={onClose}>{t('bots8.tidy.keep')}</Button>
              <Button variant="danger" busy={done !== null} data-testid="botpane-tidy-do" onClick={() => void run()}>
                {done === null ? say(t, 'bots8.tidy.do', { n: total }) : doing}
              </Button>
            </>}>
      {/* Said as it goes on: a button is read once, by its name. */}
      <span className="visually-hidden" role="status">{doing}</span>
      <div role="list">{items.map(item => (
        <Row key={item.id} role="listitem" inline className="is-line" label={item.title} control={<span className="ui-row-help">{spanWords(now - item.lastAt, t)}</span>} />
      ))}</div>
    </Dialog>
  );
}

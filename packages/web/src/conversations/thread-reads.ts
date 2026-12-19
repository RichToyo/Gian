import type { ConversationStore } from './conversation-store.js';
import type { FollowedThread } from './followed-threads.js';
import { visibleReadAck } from './thread-model.js';

// Resorting or filtering after an ack can bring another card under a stationary
// viewport. Let existing timers finish, but require a scroll for the next batch.
const lastBatch = new WeakMap<Element, number>();

// Prefetch uses a generous margin. Reading requires actual, uninterrupted visibility.
export function observeRead(target: Element, read: () => void) {
  if (typeof IntersectionObserver === 'undefined') return;
  const list = target.closest('.cv-threads-list');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let visible = false;
  const update = () => {
    clearTimeout(timer);
    timer = undefined;
    if (list && lastBatch.get(list) === list.scrollTop) return;
    if (visible && document.visibilityState === 'visible') {
      timer = setTimeout(() => {
        timer = undefined;
        if (!target.isConnected || document.visibilityState !== 'visible') return;
        if (list) lastBatch.set(list, list.scrollTop);
        read();
      }, 700);
    }
  };
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) visible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
    update();
  }, { threshold: 0.5 });
  observer.observe(target);
  const scroll = () => { if (visible && timer === undefined) update(); };
  list?.addEventListener('scroll', scroll);
  document.addEventListener('visibilitychange', update);
  return () => {
    clearTimeout(timer);
    observer.disconnect();
    list?.removeEventListener('scroll', scroll);
    document.removeEventListener('visibilitychange', update);
  };
}

// Share the concurrency limit across Mark all, cards and channel mirrors.
const queues = new WeakMap<ConversationStore, { active: number; waiting: Array<() => void> }>();

export async function readFollowed(store: ConversationStore, row: FollowedThread, mirror?: { id: string; createdAt: number }) {
  const signal = store.readSignal;
  const queue = queues.get(store) ?? { active: 0, waiting: [] };
  queues.set(store, queue);
  if (queue.active >= 3) await new Promise<void>(resolve => queue.waiting.push(resolve));
  else queue.active++;
  try {
    const { channelId, epoch, root } = row;
    if (signal.aborted || store.channel(channelId).revoked) return;
    const latest = root.summary.latestReply;
    let page = store.channel(channelId).threads.get(root.id) ?? null;
    if (!page || (latest && !page.items.some(item => item.id === latest.id))) {
      page = await store.threadReadPage(channelId, root.id, {}, signal);
    }
    const seen = new Set<string>();
    while (page && page.epoch === epoch) {
      if (signal.aborted || store.channel(channelId).revoked) return;
      // The projected alsoSend row has its own ID and timeline seq. Only
      // acknowledge thread positions, never a newer arrival or a timeline seq.
      const replies = page.items.filter(item => item.rootId === root.id);
      const target = replies.find(item => item.id === (mirror?.id ?? latest?.id))
        ?? (mirror ? replies.filter(item => item.createdAt <= mirror.createdAt).sort((a, b) => b.seq - a.seq)[0] : undefined);
      if (target) {
        await store.ack(visibleReadAck(page, { rootId: root.id, epoch }, [target.seq]));
        return;
      }
      if (!page.nextCursor || seen.has(page.nextCursor)) break;
      seen.add(page.nextCursor);
      page = await store.threadReadPage(channelId, root.id, { cursor: page.nextCursor }, signal);
    }
    if (!mirror) throw new Error('Thread changed before its read position could be resolved');
  } finally {
    const next = queue.waiting.shift();
    if (next) next();
    else queue.active--;
  }
}

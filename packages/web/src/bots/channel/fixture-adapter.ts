/**
 * The bot channel adapter over `@gian/shared/bot-channel-fixtures`: the
 * screenshot harness and the tests run the real channel views against the
 * contract's Release captain scenes. Writes change an in-memory copy the
 * way the Host would (a reply counts once, a mirror never notifies, a
 * reaction only toggles), so interactions can be exercised end to end.
 * Never imported by the app itself.
 */
import {
  backgroundScene,
  channelScene,
  completedChannelScene,
  completedThreadScene,
  advancedChannelScene,
  memoryDetailScene,
  threadScenes,
} from '@gian/shared/bot-channel-fixtures';
import type { ChannelPage, ThreadPage, ThreadReply } from '@gian/shared/bot-channel';
import type { BackgroundDetail, BotChannelAdapter, ReactionResult } from './channel-adapter.js';
import { toggleReaction, type ChannelRow, type ThreadRow } from './channel-model.js';
import { FIXTURE_SOURCES, FIXTURE_TURNS } from './fixture-transcript.js';

export type FixtureScene = 'channel' | 'advanced' | 'completed';

const clone = <T>(value: T): T => structuredClone(value);

export interface FixtureAdapter extends BotChannelAdapter {
  /** Swap to another scene (as if the Host advanced the job). */
  setScene(scene: FixtureScene): void;
  /** Every write made, for tests. */
  readonly writes: Array<{ op: string; args: unknown[] }>;
}

export function fixtureChannelAdapter(options: {
  scene?: FixtureScene;
  /** Attachment ref → displayable URL. */
  images?: Record<string, string>;
  /** Resolve writes after this many ms (0: next microtask). */
  latency?: number;
  /** Link rows to the fixture conversation's transcript messages (Find,
   *  tool and reasoning history). */
  linked?: boolean;
} = {}): FixtureAdapter {
  const botId = channelScene.items[0]!.destination.botId;
  const listeners = new Set<() => void>();
  const writes: FixtureAdapter['writes'] = [];
  let channel: ChannelPage;
  let threads: Record<string, ThreadPage>;
  const load = (scene: FixtureScene) => {
    channel = clone(scene === 'completed' ? completedChannelScene : scene === 'advanced' ? advancedChannelScene : channelScene);
    threads = clone(threadScenes);
    if (scene === 'completed') threads.checkout = clone(completedThreadScene);
    if (!options.linked) return;
    const rows = [...channel.items, ...Object.values(threads).flatMap(page => [page.root, ...page.items])];
    for (const row of rows) {
      const source = FIXTURE_SOURCES[row.id];
      if (source && (row.kind === 'message' || row.kind === 'reply')) row.source = clone(source);
    }
  };
  load(options.scene ?? 'channel');
  let seq = 100;
  const later = <T>(value: () => T): Promise<T> => new Promise(resolve => {
    setTimeout(() => resolve(value()), options.latency ?? 0);
  });
  const notify = () => { for (const listener of listeners) listener(); };
  const findRow = (id: string): ChannelRow | ThreadRow | undefined => channel.items.find(row => row.id === id)
    ?? Object.values(threads).flatMap(page => page.items).find(row => row.id === id);
  const rootOf = (rootId: string) => channel.items.find(row => row.id === rootId);
  const threadOf = (rootId: string): ThreadPage => {
    const known = threads[rootId];
    if (known) return known;
    const root = rootOf(rootId);
    if (!root || (root.kind !== 'message' && root.kind !== 'job' && root.kind !== 'question')) throw new Error('404 root');
    threads[rootId] = { ...channel, root, items: [], readThrough: 0, deliveredThrough: root.seq };
    return threads[rootId]!;
  };
  const bumpSummary = (rootId: string, change: (summary: { replyCount: number; lastReplyAt: number | null; questionCount: number; questionEntryId: string | null }) => void) => {
    for (const row of [rootOf(rootId), threads[rootId]?.root]) {
      if (row && 'summary' in row) change(row.summary);
    }
  };
  return {
    botId,
    writes,
    setScene(scene) { load(scene); notify(); },
    channel: async query => {
      const page = clone(channel);
      if (query?.around && !page.items.some(row => row.id === query.around)) throw new Error('404 entry');
      return page;
    },
    thread: async rootId => clone(threadOf(rootId)),
    background: async () => clone(backgroundScene),
    backgroundDetail: async entryId => {
      if (entryId === memoryDetailScene.entry.id) return clone(memoryDetailScene) as BackgroundDetail;
      const entry = backgroundScene.items.find(item => item.id === entryId);
      if (!entry) throw new Error('404 background');
      return { version: 1, entry: clone(entry), safeDetail: `${entry.title}\n${entry.subtitle}` };
    },
    send: (text, clientKey, fields) => {
      writes.push({ op: 'send', args: [text, clientKey, ...(fields ? [fields] : [])] });
      return later(() => {
        seq += 1;
        channel.items.push({
          id: `sent-${clientKey}`, seq, revision: 1, createdAt: Date.now(), kind: 'message',
          destination: { scope: 'channel', botId }, author: 'owner', text, attachments: [], reactions: [],
          receiptDetail: null, receipt: 'pending', attention: 'none',
          summary: { replyCount: 0, newCount: 0, questionCount: 0, participants: [], lastReplyAt: null, questionEntryId: null },
        });
        channel.deliveredThrough = seq;
        notify();
      });
    },
    reply: (rootId, body) => {
      writes.push({ op: 'reply', args: [rootId, body] });
      return later(() => {
        const page = threadOf(rootId);
        seq += 1;
        const attachments = (body.items ?? []).flatMap(item => item.type === 'localImage' || item.type === 'localFile'
          ? [{ ref: item.path, name: item.name ?? item.path, kind: item.type === 'localImage' ? 'image' as const : 'file' as const }] : []);
        const entry: ThreadReply = {
          id: `reply-${body.clientKey}`, seq, revision: 1, createdAt: Date.now(), kind: 'reply',
          destination: { scope: 'thread', botId, rootId }, author: 'owner', text: body.text, attachments, reactions: [],
          receiptDetail: null, receipt: 'pending', attention: 'none',
        };
        page.items.push(entry);
        page.deliveredThrough = seq;
        page.readThrough = seq;
        bumpSummary(rootId, summary => { summary.replyCount += 1; summary.lastReplyAt = entry.createdAt; });
        let mirror = null;
        if (body.alsoSendToChannel) {
          seq += 1;
          const root = page.root;
          mirror = { ...entry, id: `mirror-${body.clientKey}`, seq, kind: 'mirror' as const, destination: { scope: 'channel' as const, botId },
            attention: 'none' as const, countsAsUnread: false as const, originEntryId: entry.id, originRootId: rootId,
            originTitle: root.kind === 'job' ? root.title : root.text.slice(0, 60) || 'Thread' };
          channel.items.push(mirror);
          channel.deliveredThrough = seq;
        }
        notify();
        return { version: 1 as const, entry: clone(entry), deliveryId: `delivery-${seq}`, mirror: mirror ? clone(mirror) : null };
      });
    },
    react: (entryId, emoji, on) => {
      writes.push({ op: 'react', args: [entryId, emoji, on] });
      return later((): ReactionResult => {
        const row = findRow(entryId);
        if (!row || !('reactions' in row)) throw new Error('404 entry');
        const mine = row.reactions.some(reaction => reaction.actorId === channel.viewerActorId && reaction.emoji === emoji);
        if (mine !== on) row.reactions = toggleReaction(row.reactions, channel.viewerActorId, emoji as ThreadReply['reactions'][number]['emoji']);
        row.revision += 1;
        // A mirror shows its origin's reactions.
        for (const mirror of channel.items) if (mirror.kind === 'mirror' && mirror.originEntryId === entryId) mirror.reactions = clone(row.reactions);
        notify();
        return { version: 1, entryId, revision: row.revision, reactions: clone(row.reactions) };
      });
    },
    read: (scopeKey, body) => {
      writes.push({ op: 'read', args: [scopeKey, body] });
      return later(() => {
        const page = scopeKey === 'channel' ? channel : threads[scopeKey];
        if (page) page.readThrough = Math.max(page.readThrough, body.throughSeq);
        if (page && scopeKey !== 'channel') bumpSummary(scopeKey, () => undefined);
        if (scopeKey !== 'channel') {
          const root = rootOf(scopeKey);
          if (root && 'summary' in root) root.summary.newCount = 0;
        }
        return { version: 1 as const, epoch: body.epoch, readThrough: page?.readThrough ?? body.throughSeq };
      });
    },
    retry: (entryId, body) => {
      writes.push({ op: 'retry', args: [entryId, body] });
      return later(() => {
        const row = findRow(entryId);
        if (!row || (row.kind !== 'message' && row.kind !== 'reply')) throw new Error('404 entry');
        row.receipt = 'pending';
        row.receiptDetail = null;
        row.revision += 1;
        notify();
        return { version: 1 as const, entry: clone(row), deliveryId: `retry-${body.clientKey}` };
      });
    },
    answerAsk: (askId, answer) => {
      writes.push({ op: 'answer', args: [askId, answer] });
      return later(() => {
        for (const row of [...channel.items, ...Object.values(threads).flatMap(page => page.items)]) {
          if (row.kind !== 'question' || row.target.type !== 'ask' || row.target.askId !== askId) continue;
          if (typeof answer === 'string') {
            row.resolution = answer;
          } else {
            const choice = row.response?.choices.find(option => option.kind === 'ask' && option.optionId === answer.optionId);
            if (!choice) throw new Error('Unknown ask option');
            row.resolution = choice.label;
          }
          row.resolvedAt = Date.now();
          row.attention = 'none';
          row.revision += 1;
          if (row.destination.scope === 'thread') {
            bumpSummary(row.destination.rootId, summary => {
              summary.questionCount = Math.max(0, summary.questionCount - 1);
              summary.questionEntryId = null;
            });
          }
        }
        notify();
      });
    },
    locate: async (_turnId, messageId) => {
      if (!options.linked) return null;
      const id = Object.entries(FIXTURE_SOURCES).find(([, source]) => source.messageId === messageId)?.[0];
      const row = id ? findRow(id) : undefined;
      if (!row) return null;
      return { entryId: row.id, rootId: row.destination.scope === 'thread' ? row.destination.rootId : null };
    },
    turnActivity: async turnId => {
      const turn = Object.values(FIXTURE_SOURCES).find(source => source.turnId === turnId)?.turn;
      return turn === undefined ? [] : clone(FIXTURE_TURNS[turn] ?? []);
    },
    attachmentUrl: ref => options.images?.[ref] ?? null,
    upload: async file => ({ path: `upload-${file.name}`, name: file.name, mime: file.type || 'application/octet-stream', size: file.size,
      previewUrl: file.type.startsWith('image/') && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : undefined }),
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

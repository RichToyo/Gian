/**
 * Fixture channel adapter: the shared Release captain scenes
 * (@gian/shared/bot-channel-fixtures) mapped into the Remote DTOs a Host
 * returns for `bots.channel` / `bots.thread` — canonical UUIDs, snake_case,
 * sanitized display text, no reactions, receipts, attachments, read fences or
 * background rows. Tests check the output against the protocol schemas, so
 * the screens are built against the same shapes the live adapter returns.
 */

import {
  channelScene,
  completedChannelScene,
  completedThreadScene,
  longHistoryScene,
  threadScenes,
} from '@gian/shared/bot-channel-fixtures';
import type { ChannelPage, ThreadPage } from '@gian/shared/bot-channel';
import { RemoteProtocolError } from '@gian/remote-protocol';
import type { ChannelQuery, RemoteChannelAdapter, RemoteChannelPage, RemoteChannelRow, RemoteThreadPage, RemoteThreadRow } from './channel.js';

/** A stable canonical UUID for a fixture id (FNV-1a over the name). */
export function fixtureUuid(name: string): string {
  let hex = '';
  for (let round = 0; hex.length < 32; round += 1) {
    let hash = 0x811c9dc5 ^ round;
    for (let i = 0; i < name.length; i += 1) {
      hash ^= name.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hex += hash.toString(16).padStart(8, '0');
  }
  const h = hex.slice(0, 32).split('');
  h[12] = '4';
  h[16] = '8';
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

const TEXT_MAX = 4096;
const clip = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text);

type LocalChannelRow = ChannelPage['items'][number];
type LocalThreadRow = ThreadPage['items'][number];
type LocalRoot = ThreadPage['root'];
type LocalSummary = Extract<LocalChannelRow, { kind: 'message' }>['summary'];

function summary(value: LocalSummary) {
  return {
    reply_count: value.replyCount, new_count: value.newCount, question_count: value.questionCount,
    ...(value.questionEntryId ? { question_entry_id: fixtureUuid(value.questionEntryId) } : {}),
  };
}

const base = (row: { id: string; seq: number; createdAt: number }, text: string) =>
  ({ id: fixtureUuid(row.id), seq: row.seq, created_at: row.createdAt, text: clip(text) });

function root(row: LocalRoot): RemoteThreadPage['root'] {
  switch (row.kind) {
    case 'message':
      return { ...base(row, row.text), ...summary(row.summary), kind: 'message', author: row.author };
    case 'job':
      return {
        ...base(row, row.latestUpdate), ...summary(row.summary), kind: 'job', job_id: fixtureUuid(row.jobId), title: row.title,
        state: row.state, step: row.step,
        // Workers by display name only: no session ids or hidden identities.
        workers: row.workers.map(worker => ({ name: `${worker.agent} · ${worker.title}`, state: worker.state })),
      };
    default:
      return {
        ...base(row, row.text), ...summary(row.summary), kind: 'question', options: row.options,
        resolution: row.resolution, ...(row.target.type === 'ask' ? { ask_id: fixtureUuid(row.target.askId) } : {}),
      };
  }
}

function channelRow(row: LocalChannelRow): RemoteChannelRow {
  switch (row.kind) {
    case 'excerpt':
      return { ...base(row, row.text), kind: 'excerpt', outcome: row.outcome, counts_as_unread: false,
        origin: { root_id: fixtureUuid(row.originRootId), entry_id: fixtureUuid(row.originEntryId) } };
    case 'mirror':
      return { ...base(row, row.text), kind: 'mirror',
        origin: { root_id: fixtureUuid(row.originRootId), entry_id: fixtureUuid(row.originEntryId) } };
    default:
      return root(row);
  }
}

function threadRow(row: LocalThreadRow): RemoteThreadRow {
  switch (row.kind) {
    case 'reply':
      return { ...base(row, row.text), kind: 'reply', author: row.author };
    case 'timeline':
      // The Remote timeline row is one display line: who, then what.
      return { ...base(row, `${row.actor.name} · ${row.text}`), kind: 'timeline' };
    case 'result':
      return { ...base(row, row.text), kind: 'result', outcome: row.outcome, counts_as_unread: false };
    default:
      return { ...base(row, row.text), kind: 'question', options: row.options, resolution: row.resolution,
        ...(row.target.type === 'ask' ? { ask_id: fixtureUuid(row.target.askId) } : {}) };
  }
}

const page = (botId: string, source: ChannelPage | ThreadPage) => ({
  version: 1 as const, bot_id: botId, epoch: fixtureUuid(source.epoch), revision: source.revision,
  next_cursor: source.nextCursor, newer_cursor: source.newerCursor,
});

export function remoteChannelPage(botId: string, source: ChannelPage): RemoteChannelPage {
  return { ...page(botId, source), items: source.items.map(channelRow) };
}

export function remoteThreadPage(botId: string, source: ThreadPage): RemoteThreadPage {
  return { ...page(botId, source), root: root(source.root), items: source.items.map(threadRow) };
}

export type FixtureChannelScene = 'release' | 'completed' | 'long' | 'empty';

/**
 * An adapter over one scene. `botIdFor` maps the Remote Web bot id to the
 * page's canonical bot id. Thread roots resolve through their fixture UUIDs.
 */
export function createFixtureChannelAdapter(scene: FixtureChannelScene = 'release', options: { delayMs?: number } = {}): RemoteChannelAdapter {
  const threads = new Map<string, ThreadPage>();
  const scenes = scene === 'completed' ? { ...threadScenes, checkout: completedThreadScene } : threadScenes;
  for (const thread of Object.values(scenes)) threads.set(fixtureUuid(thread.root.id), thread);
  const wait = () => new Promise<void>(resolve => (options.delayMs ? setTimeout(resolve, options.delayMs) : resolve()));
  return {
    async channel(botId, query: ChannelQuery = {}) {
      await wait();
      const canonical = fixtureUuid(botId);
      if (scene === 'empty') {
        return { version: 1, bot_id: canonical, epoch: fixtureUuid('empty'), revision: 0, next_cursor: null, newer_cursor: null, items: [] };
      }
      if (scene === 'long') {
        const pages = longHistoryScene();
        const index = query.cursor ? pages.findIndex(entry => entry.nextCursor === query.cursor) + 1 : 0;
        const source = pages[index];
        if (!source) throw new RemoteProtocolError('PRECONDITION_FAILED', 'cursor expired');
        return remoteChannelPage(canonical, source);
      }
      return remoteChannelPage(canonical, scene === 'completed' ? completedChannelScene : channelScene);
    },
    async thread(botId, rootId) {
      await wait();
      const source = threads.get(rootId);
      if (source) return remoteThreadPage(fixtureUuid(botId), source);
      // Opening an empty thread is a read: any channel root has one.
      const channelPage = scene === 'completed' ? completedChannelScene : channelScene;
      const rootRow = channelPage.items.find(item => fixtureUuid(item.id) === rootId
        && (item.kind === 'message' || item.kind === 'job' || item.kind === 'question'));
      if (!rootRow || rootRow.kind === 'excerpt' || rootRow.kind === 'mirror') {
        throw new RemoteProtocolError('RESOURCE_NOT_FOUND', 'thread not found');
      }
      return remoteThreadPage(fixtureUuid(botId), { ...channelPage, root: rootRow, items: [] });
    },
  };
}

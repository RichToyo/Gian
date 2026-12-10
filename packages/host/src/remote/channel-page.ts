import { remoteStableUuid } from './projection.js';
import { channelReadMethods, botChannelResultSchema, botThreadResultSchema, redactRemoteText } from '@gian/remote-protocol';
import type { ChannelPage, ThreadPage } from '@gian/shared/bot-channel';

export function displayChannelText(text: string, limit = 4096) {
  return redactRemoteText(text)
    .replace(/(?:file:\/\/|(?:^|[\s("'=])(?:~?\/|[a-z]:[\\/]))[^\s\n<>"')]+/gi, ' [path]')
    .slice(0, limit);
}
type LocalEntry = ChannelPage['items'][number] | ThreadPage['items'][number];
function row(r: LocalEntry, visibleWorker: (id: string) => boolean) {
  const base = {
    id: r.id,
    seq: r.seq,
    created_at: r.createdAt,
    text: displayChannelText(r.kind === 'job' ? r.latestUpdate : r.text),
  };
  const summary =
    'summary' in r
      ? {
          reply_count: r.summary.replyCount,
          new_count: r.summary.newCount,
          question_count: r.summary.questionCount,
          ...(r.summary.questionEntryId ? { question_entry_id: r.summary.questionEntryId } : {}),
        }
      : {};
  switch (r.kind) {
    case 'job': {
      const workers = r.workers.filter((w) => visibleWorker(w.sessionId));
      return {
        ...base,
        ...summary,
        kind: r.kind,
        ...(r.closedAt === null && workers.length < r.workers.length ? { text: 'Worker activity' } : {}),
        job_id: r.jobId,
        title: displayChannelText(r.title, 256),
        state: r.state,
        step: r.step ? { ...r.step, title: displayChannelText(r.step.title, 256) } : null,
        workers: workers.slice(0, 32).map((w) => ({ name: displayChannelText(w.agent, 256), state: w.state })),
      };
    }
    case 'message':
      return { ...base, ...summary, kind: r.kind, author: r.author };
    case 'reply':
      return { ...base, kind: r.kind, author: r.author };
    case 'question':
      return {
        ...base,
        ...summary,
        kind: r.kind,
        ...(r.target.type === 'ask' ? { ask_id: r.target.askId } : {}),
        options: r.options.slice(0, 16).map((s) => displayChannelText(s, 256)),
        resolution: r.resolution ? displayChannelText(r.resolution, 256) : null,
      };
    case 'timeline':
      return {
        ...base,
        kind: r.kind,
        ...(r.workerSessionId && !visibleWorker(r.workerSessionId) ? { text: 'Worker activity' } : {}),
      };
    case 'result':
      return { ...base, kind: r.kind, outcome: r.outcome, counts_as_unread: false };
    case 'mirror':
      return { ...base, kind: r.kind, origin: { root_id: r.originRootId, entry_id: r.originEntryId } };
    case 'excerpt':
      return {
        ...base,
        kind: r.kind,
        outcome: r.outcome,
        counts_as_unread: false,
        origin: { root_id: r.originRootId, entry_id: r.originEntryId },
      };
  }
}

export function remoteChannelPage(
  botId: string,
  page: ChannelPage | ThreadPage,
  visibleWorker: (id: string) => boolean,
) {
  const visibility = new Map<string, boolean>();
  function allowed(id: string) {
    if (!visibility.has(id)) visibility.set(id, visibleWorker(id));
    return visibility.get(id)!;
  }
  const wire = {
    version: 1,
    bot_id: botId,
    epoch: page.epoch,
    revision: page.revision,
    next_cursor: page.nextCursor,
    newer_cursor: page.newerCursor,
    items: page.items.map((r) => row(r, allowed)),
  };
  return 'root' in page
    ? botThreadResultSchema.parse({ ...wire, root: row(page.root, allowed) })
    : botChannelResultSchema.parse(wire);
}

export function remoteConversationPage(page: import('@gian/shared').ConversationThread | import('@gian/shared').ConversationHistory) {
  const actor = (a: typeof page.items[number]['author']) => ({
    kind: a.kind,
    id: remoteStableUuid('actor', a.id),
    name: displayChannelText(a.name, 256) || 'Bot',
  });
  const row = (m: import('@gian/shared').ConversationThread['root'] | typeof page.items[number]) => {
    const base = { id: m.id, seq: m.seq, created_at: m.createdAt, text: displayChannelText(m.text), author: actor(m.author) };
    if (m.kind === 'reply') return { ...base, kind: m.kind, root_id: m.rootId, also_send: m.alsoSend };
    const last = m.summary.latestReply;
    return { ...base, kind: m.kind, reply_count: m.summary.replyCount, has_unread_replies: m.summary.hasUnreadReplies,
      latest_reply: last && { ...last, author: actor(last.author) } };
  };
  const wire = { version: 1, channel_id: page.channelId, epoch: page.epoch, revision: page.revision,
    next_cursor: page.nextCursor, newer_cursor: page.newerCursor, items: page.items.map(row) };
  return 'root' in page ? channelReadMethods['channels.thread'].result.parse({ ...wire, root: row(page.root) })
    : channelReadMethods['channels.history'].result.parse(wire);
}

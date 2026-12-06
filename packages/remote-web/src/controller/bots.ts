/**
 * Bots (wire.bots_v1, docs/remote-bots.md): pure helpers shared by the
 * production and fixture controllers and the UI. A bot's conversation is an
 * ordinary session; these turn the Host's bot rows, its per-bot state and
 * the `bot` field of transcript items into what Remote Web shows.
 */

import type { MsgItem, StatusItem, TranscriptItem } from '@gian/chat-ui';
import type { BotsReadResult, RemoteBot, RemoteBotPart, RemoteBotTag, RemoteTranscriptItem } from '@gian/remote-protocol';
import { emptyBotsState, type BotsUiState, type RemoteUiState } from './types.js';

/** A user transcript item Remote Web drew from a bot delivery or a bot's
 *  task: chat-ui ignores the extra fields, the bot chat reads them. */
export type BotMsgItem = MsgItem & {
  /** The bot event id of an owner message (matches bots.read pending ids). */
  botMessageId?: string;
  /** A Worker conversation's first message came from this bot. */
  botOrigin?: string;
};

/** A tagged line drawn from a bot event (its id for de-duplication). */
export type BotStatusItem = StatusItem & { botEventId?: string };

/** Desktop's tag words (assistantEventTag). */
const TAG_LABELS: Record<RemoteBotTag, string> = {
  you: 'You',
  worker: 'Worker',
  approval: 'Approval',
  needs_you: 'Needs you',
  work: 'Work',
  follow_up: 'Follow-up',
  memory: 'Memory',
  connector: 'Connector',
  bot: 'Bot',
  gian: 'Gian',
};

export function botTagLabel(tag: RemoteBotTag): string {
  return TAG_LABELS[tag] ?? 'Gian';
}

/** One bot part as a transcript row: the owner's words as a bubble, a note
 *  as a tagged line, a task start as a Work line. */
export function botPartItem(part: RemoteBotPart, at: { id: string; ts: number; turn: number }, exec: MsgItem['exec']): TranscriptItem {
  if (part.type === 'owner') {
    const message: BotMsgItem = { kind: 'user', id: at.id, text: part.text, exec, ts: at.ts, turn: at.turn, botMessageId: part.id };
    return message;
  }
  const line: BotStatusItem = part.type === 'task'
    ? { kind: 'status', id: at.id, text: `Started work: ${part.title}`, ts: at.ts, turn: at.turn, tag: botTagLabel('work'), botEventId: part.id }
    : {
      kind: 'status', id: at.id, text: part.text, ts: at.ts, turn: at.turn, tag: botTagLabel(part.tag), botEventId: part.id,
      ...(part.session_id ? { targetSessionId: part.session_id } : {}),
    };
  return line;
}

/**
 * A user item that carries `bot.parts` becomes one row per part, ids
 * `<item id>` for the first and `<item id>#<n>` after it; the item's
 * attachments stay on the first owner message. A Worker's task keeps one
 * bubble and remembers its bot. Null when the item has no `bot` field.
 */
export function expandBotTranscriptItem(
  item: Extract<RemoteTranscriptItem, { kind: 'user' }>,
  exec: MsgItem['exec'],
  attachments: MsgItem['attachments'] | undefined,
): TranscriptItem[] | null {
  if (!item.bot) return null;
  if (!item.bot.parts) {
    const task: BotMsgItem = {
      kind: 'user', id: item.id, text: item.text, exec, ts: item.ts, turn: item.turn, botOrigin: item.bot.bot_id,
      ...(attachments?.length ? { attachments } : {}),
    };
    return [task];
  }
  let attached = false;
  return item.bot.parts.map((part, index) => {
    const row = botPartItem(part, { id: index === 0 ? item.id : `${item.id}#${index}`, ts: item.ts, turn: item.turn }, exec);
    if (row.kind === 'user' && !attached && attachments?.length) {
      attached = true;
      return { ...row, attachments };
    }
    return row;
  });
}

export function botsState(state: Pick<RemoteUiState, 'bots'>): BotsUiState {
  return state.bots ?? emptyBotsState();
}

/** Bots this device shows: the Host speaks bots v1 and its switch is on. */
export function visibleBots(state: Pick<RemoteUiState, 'bots'>): RemoteBot[] {
  const bots = botsState(state);
  return bots.supported && bots.enabled ? bots.bots : [];
}

export function botForSession(state: Pick<RemoteUiState, 'bots'>, sessionId: string): RemoteBot | null {
  return visibleBots(state).find(bot => bot.session_id === sessionId) ?? null;
}

/** Conversations listed as bots (hidden from the directory lists below). */
export function botSessionIds(state: Pick<RemoteUiState, 'bots'>): Set<string> {
  return new Set(visibleBots(state).flatMap(bot => (bot.session_id ? [bot.session_id] : [])));
}

/** Conversations the bots know about: their own, and their Workers. */
export function botKnowsSession(state: Pick<RemoteUiState, 'bots'>, sessionId: string): boolean {
  if (botSessionIds(state).has(sessionId)) return true;
  return Object.values(botsState(state).details).some(detail => detail.workers.some(worker => worker.session_id === sessionId)
    || detail.asks.some(ask => ask.session_id === sessionId)
    || detail.notes.some(note => note.part.type === 'note' && note.part.session_id === sessionId));
}

/** The bot whose task opens this Worker conversation, if known. */
export function botByIdIn(state: Pick<RemoteUiState, 'bots'>, botId: string): RemoteBot | null {
  return botsState(state).bots.find(bot => bot.id === botId) ?? null;
}

/** The status word under a bot row (desktop Messages); null shows none. */
export function botStateLabelKey(bot: RemoteBot): string | null {
  switch (bot.state) {
    case 'paused': return 'bots.state.paused';
    case 'not_ready': return 'bots.state.notReady';
    case 'needs_you': return 'bots.state.needsYou';
    case 'working': return 'bots.state.working';
    case 'failed': return 'bots.state.failed';
    case 'done': return 'bots.state.done';
    default: return null;
  }
}

/** The Activity pill: "2 running · 1 needs you · watching 3"; with nothing
 *  running "Watching 3"; never "Idle". */
export function botPillParts(bot: RemoteBot): Array<{ key: string; vars: { n: number }; tone?: 'busy' | 'attention' }> {
  const parts: Array<{ key: string; vars: { n: number }; tone?: 'busy' | 'attention' }> = [];
  if (bot.counts.working > 0) parts.push({ key: 'bots.pill.running', vars: { n: bot.counts.working }, tone: 'busy' });
  if (bot.counts.needs_you > 0) parts.push({ key: 'bots.pill.needsYou', vars: { n: bot.counts.needs_you }, tone: 'attention' });
  if (parts.length === 0 && bot.state === 'paused') parts.push({ key: 'bots.pill.paused', vars: { n: 0 } });
  if (bot.counts.watching > 0) {
    parts.push({ key: parts.length === 0 ? 'bots.pill.watchingAlone' : 'bots.pill.watching', vars: { n: bot.counts.watching } });
  }
  return parts;
}

/** After session.send: the Host has the message; list it as pending until
 *  bots.read says otherwise. */
export function withPendingMessage(detail: BotsReadResult | undefined, message: { id: string; text: string; at: number }): BotsReadResult | undefined {
  if (!detail || detail.pending.some(entry => entry.id === message.id)) return detail;
  return {
    ...detail,
    pending: [...detail.pending, { id: message.id, text: message.text || ' ', created_at: message.at, state: 'sent' }],
  };
}

/** Bot event ids (owner messages and notes) the loaded transcript shows. */
export function transcriptBotIds(items: readonly TranscriptItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    const id = (item as BotMsgItem).botMessageId ?? (item as BotStatusItem).botEventId;
    if (id) ids.add(id);
  }
  return ids;
}

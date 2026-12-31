/**
 * Where a system notification about a bot lands. The Host notifies a bot's DM
 * reply (a reply in its thread included) as a turn of the bot's own session
 * (host/src/session/attention.ts `publishConversationMessages`). On a Host
 * that serves the conversations the owner talks to the bot in its DM
 * conversation — where the sidebar's bot row goes — so a click on such a
 * notification opens that DM, not the bot's own session (the 0.7.3 bot view).
 * A bot without a DM conversation, or a Host without the conversations,
 * keeps opening the session.
 */
import { isAttentionNavigationTarget, type AttentionChannelEntryTarget } from '@gian/shared';
import type { ConversationStore } from './conversation-store.js';
import { decisionPane } from './decision-actions.js';
import type { ConversationHistory } from './shared-types.js';
import type { HostConversationsRuntime } from './HostConversations.js';

interface BotRef { id: string; sessionId: string | null }

type DirectoryLike = readonly { channelId: string; kind: 'dm' | 'group'; members: readonly { kind: string; id: string }[] }[];

/** The DM conversation of bot `botId`, if the directory has one. */
export function dmChannelForBot(botId: string, directory: DirectoryLike): string | null {
  return directory.find(entry => entry.kind === 'dm'
    && entry.members.some(member => member.kind === 'bot' && member.id === botId))?.channelId ?? null;
}

/** The DM conversation of the bot whose own session is `sessionId`, if any. */
export function dmChannelForBotSession(sessionId: string, bots: readonly BotRef[], directory: DirectoryLike): string | null {
  const bot = bots.find(candidate => candidate.sessionId === sessionId);
  return bot ? dmChannelForBot(bot.id, directory) : null;
}

/**
 * 0.7.6 (owner): nothing opens a bot's own session (the 0.7.3 bot view) any
 * more; a way in goes to the bot's DM instead. A bot without a DM yet gets
 * its conversation made (`POST /api/pa/bots/:id/conversation`): the Host's
 * reconcile loop then lists the DM, read here until it shows (or `timeoutMs`).
 * Null: no DM came (the caller says so).
 */
export async function resolveBotDm(
  botId: string,
  store: Pick<ConversationStore, 'subscribe' | 'getSnapshot' | 'loadDirectory'>,
  ensure: (botId: string) => Promise<unknown>,
  { timeoutMs = 10_000, everyMs = 500 }: { timeoutMs?: number; everyMs?: number } = {},
): Promise<string | null> {
  await directoryLoaded(store);
  const known = dmChannelForBot(botId, store.getSnapshot().directory);
  if (known) return known;
  await ensure(botId);
  const until = Date.now() + timeoutMs;
  for (;;) {
    await store.loadDirectory().catch(() => null);
    const made = dmChannelForBot(botId, store.getSnapshot().directory);
    if (made || Date.now() >= until) return made;
    await new Promise(resolve => setTimeout(resolve, everyMs));
  }
}

/** Resolves once the store has read its directory (or after `timeoutMs`). */
export function directoryLoaded(store: Pick<ConversationStore, 'subscribe' | 'getSnapshot'>, timeoutMs = 5_000): Promise<void> {
  if (store.getSnapshot().directoryLoaded) return Promise.resolve();
  return new Promise(resolve => {
    let off = () => {};
    const timer = setTimeout(() => { off(); resolve(); }, timeoutMs);
    off = store.subscribe(() => {
      if (!store.getSnapshot().directoryLoaded) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

/** Whether the conversation is there: asked again when the list, which may be
 *  older than the message, doesn't have it. */
export async function conversationListed(store: Pick<ConversationStore, 'subscribe' | 'getSnapshot' | 'loadDirectory' | 'entry'>, channelId: string): Promise<boolean> {
  await directoryLoaded(store);
  if (!store.entry(channelId)) await store.loadDirectory().catch(() => null);
  return store.entry(channelId) !== null;
}

/** Waits for this Host's conversations; null when it has none. */
export interface ImReady { tell(runtime: HostConversationsRuntime | null): void; wait(): Promise<HostConversationsRuntime | null> }
export function createImReady(): ImReady {
  let known: HostConversationsRuntime | null | undefined;
  let waiting: Array<(runtime: HostConversationsRuntime | null) => void> = [];
  return {
    tell(runtime) {
      known = runtime;
      for (const answer of waiting) answer(runtime);
      waiting = [];
    },
    wait: () => (known !== undefined ? Promise.resolve(known) : new Promise(resolve => { waiting.push(resolve); })),
  };
}

/**
 * The DM a bot-session notification should open: now (directory loaded), a
 * promise (a cold start still reading the directory), or null (not a bot
 * with a DM, or no conversations on this Host).
 */
export function notificationDmChannel(
  sessionId: string,
  bots: readonly BotRef[] | null,
  store: Pick<ConversationStore, 'subscribe' | 'getSnapshot'> | null,
): string | null | Promise<string | null> {
  if (!store || !bots?.some(bot => bot.sessionId === sessionId)) return null;
  const find = () => dmChannelForBotSession(sessionId, bots, store.getSnapshot().directory);
  if (store.getSnapshot().directoryLoaded) return find();
  return directoryLoaded(store).then(find);
}

/**
 * R-UI4: the exact entry a notification is about, when the Host says so
 * (`target: { type: 'channel_entry', … }` on a conversation or thread-reply
 * notification). Read off the navigation target the desktop bridge (or the
 * renderer fallback) hands over; anything else — a Worker approval's
 * `session` target, an older Host's bare session turn — is null and keeps
 * its own path.
 */
export function channelEntryOf(navigation: unknown): AttentionChannelEntryTarget | null {
  if (!navigation || typeof navigation !== 'object') return null;
  const target = (navigation as { target?: unknown }).target;
  return isAttentionNavigationTarget(target) && target.type === 'channel_entry' ? target : null;
}

/**
 * Asks the conversation tab for the entry: a thread reply opens its thread in
 * the right sidebar at that reply (R-UI1); a top-level post is shown in the
 * timeline. A channel since reset (another epoch) opens as it is now. The
 * caller then opens (or brings forward) the conversation tab.
 */
export function requestChannelEntry(
  runtime: Pick<HostConversationsRuntime, 'store' | 'requestPane' | 'requestEntry'>,
  target: AttentionChannelEntryTarget,
): void {
  const entry = runtime.store.entry(target.channel_id);
  if (entry && entry.epoch !== target.epoch) return;
  if (target.root_id !== null) {
    runtime.requestPane(target.channel_id, {
      kind: 'thread',
      rootId: target.root_id,
      ...(target.entry_id !== target.root_id ? { focusEntryId: target.entry_id } : {}),
    });
    return;
  }
  runtime.requestEntry(target.channel_id, target.entry_id);
}

/**
 * Until the Host names the entry (`channel_entry`, Core's part of R-UI4), a
 * bot's DM notification carries only the bot's session and turn. Its subject
 * is the DM's newest unread bot message: a reply in a thread (a bot's answer
 * to the owner's post is a reply in that post's thread) or a top-level post.
 * Read off the DM's latest page: the newest unread one, else the newest one.
 */
export function latestBotEntry(history: Pick<ConversationHistory, 'channelId' | 'epoch' | 'readThrough' | 'items'>): AttentionChannelEntryTarget | null {
  type Candidate = { at: number; unread: boolean; root: string | null; entry: string };
  const candidates: Candidate[] = [];
  for (const item of history.items) {
    if (item.kind !== 'post') continue;
    if (item.author.kind === 'bot') candidates.push({ at: item.createdAt, unread: item.seq > history.readThrough, root: null, entry: item.id });
    const reply = item.summary?.latestReply;
    if (reply && reply.author.kind === 'bot') candidates.push({ at: reply.at, unread: item.summary!.hasUnreadReplies, root: item.id, entry: reply.id });
  }
  const pool = candidates.some(item => item.unread) ? candidates.filter(item => item.unread) : candidates;
  const best = pool.reduce<Candidate | null>((top, item) => (!top || item.at > top.at ? item : top), null);
  return best ? { type: 'channel_entry', channel_id: history.channelId, epoch: history.epoch, root_id: best.root, entry_id: best.entry } : null;
}

/**
 * The DM's latest page. The conversation tab opening at the same time reads
 * it too, and the store keeps only the newest read of a channel: a read
 * superseded that way answers null, so wait for the page to arrive (or
 * `timeoutMs`).
 */
async function latestHistory(store: Pick<ConversationStore, 'loadHistory' | 'channel' | 'subscribe'>, channelId: string, timeoutMs = 5_000) {
  const page = await store.loadHistory(channelId).catch(() => null);
  if (page) return page;
  const shown = () => store.channel(channelId).history;
  if (shown()) return shown();
  return new Promise<ConversationHistory | null>(resolve => {
    let off = () => {};
    const timer = setTimeout(() => { off(); resolve(shown()); }, timeoutMs);
    off = store.subscribe(() => {
      if (!shown()) return;
      clearTimeout(timer);
      off();
      resolve(shown());
    });
  });
}

/**
 * Where a notification about a bot's own session lands inside its DM (the
 * conversation tab is opened by the caller): an approval or question at the
 * DM's waiting decision (its thread, at the card, or Tasks when it belongs to
 * no message), and when no message holds it at its card on the bot's page
 * (`toCard`), as the DM's own "Needs you" does (v0.8.5); anything else (a message, a finished or failed
 * turn) at the newest bot message (`latestBotEntry`).
 */
export async function landBotNotification(
  runtime: Pick<HostConversationsRuntime, 'store' | 'requestPane' | 'requestEntry'>,
  channelId: string,
  kind: 'turn-completed' | 'approval' | 'question' | 'error',
  toCard: (botId: string) => void,
): Promise<void> {
  if (kind === 'approval' || kind === 'question') {
    await runtime.store.loadTasks(channelId).catch(() => null);
    const pane = decisionPane(runtime.store.channel(channelId).tasks);
    if (pane?.kind === 'thread') {
      const { channelId: at = channelId, ...thread } = pane;
      if (at === channelId) { runtime.requestPane(channelId, thread); return; }
    }
    if (pane?.kind === 'tasks') { runtime.requestPane(channelId, pane); return; }
    const bot = runtime.store.entry(channelId)?.members.find(member => member.kind === 'bot');
    if (bot) toCard(bot.id);
    return;
  }
  const history = await latestHistory(runtime.store, channelId);
  const target = history ? latestBotEntry(history) : null;
  if (target) requestChannelEntry(runtime, target);
}

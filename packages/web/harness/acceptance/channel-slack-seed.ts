/**
 * `&slackchannel=<what Slack refuses>` (v0.8.6), with `&slack=` and
 * `&slackmanage=`: #Build is in Slack, too, and Inbox has an app of its own
 * there. `1` refuses nothing; `rename`, `topic`, `archive`, `invite`, `remove`,
 * `delete`, `profile`, `app`, `join` and `leave` (several with a comma) are
 * changes that Gian makes and Slack doesn't. `forbidden`: the Host refuses to
 * change the channel. `noarchive`: it can't list the archived ones. The answers
 * are those of a real Host (test/fixtures/slack-manage-host.json), and so is what
 * stands behind them: a channel that is gone takes its threads along, one that
 * somebody joins has its messages and members, and a deleted bot is out of the
 * list of bots while its conversation stays as "Inbox (deleted)".
 */
import type { SlackFakeHost } from './slack-bridge-seed.js';

type Row = { id: string; name: string; topic: string | null; archived_at: string | null };
type Entry = { channelId: string; title: string; unread: number; busy: boolean; members: Array<{ kind: string; id: string; name: string }> };
interface Page { bots: Array<{ id: string }>; tell: (frame: unknown) => void }

/** Slack's reason, as the Host words it, where it isn't a missing permission. */
const REASON: Record<string, string> = { join: 'slack_error', app: 'rate_limited' };
/** What was said in #release before somebody joins it. */
const RELEASE = [
  ['review', 'Review', 11, 20, 'The release notes are ready to read. Two of them still need a picture.'],
  ['inbox', 'Inbox', 11, 24, 'The build passed on all three runners.'],
  ['review', 'Review', 14, 5, 'Both pictures are in. Nothing is left on the list.'],
] as const;

export function setUpChannelSlackSeed(scenario: string | null, slack: SlackFakeHost | null, { bots, tell }: Page) {
  if (!scenario) return null;
  const refuses = new Set(scenario.split(','));
  const at = (day: number) => new Date(2026, 10, day, 16, 20).toISOString();
  const row = (id: string, name: string, topic: string | null, archived: string | null = null): Row => ({ id, name, topic, archived_at: archived });
  const rows = new Map([
    row('build', 'Build', 'Windows runner, releases and what broke'), row('release', 'release', 'What ships, and when'),
    row('ch-spring', 'spring-offsite', null, at(12)), row('ch-launch-2', 'launch-0-7', 'Closed after the launch', at(3)),
  ].map(one => [one.id, one]));
  // Somebody can join #release: it isn't in the sidebar before.
  const gone = new Set<string>(['release']);
  const members = new Map<string, number>();
  let inboxDeleted = false;
  // The threads of a channel come and go with it; the Host says so by itself.
  let changes = 0;
  const threadsChanged = () => { changes += 1; tell({ type: 'threads.followed.changed', version: 1, revision: 4 + changes }); };
  if (slack) {
    slack.status = {
      ...slack.status,
      localChannelMappings: [{ gianConvId: 'build', slackChannelId: 'C0EXAMPLE07', name: 'Build', kind: 'channel' }, { gianConvId: 'release', slackChannelId: 'C0EXAMPLE08', name: 'release', kind: 'channel' }, ...slack.status.localChannelMappings],
      bots: [{
        botId: 'inbox', memberId: 'bot_inbox', displayName: 'Inbox', handle: 'inbox', configured: true, slackAppId: 'A0EXAMPLE31', slackBotUserId: 'U0EXAMPLE31', slackBotId: 'B0EXAMPLE31',
        botTokenSet: true, botTokenMasked: 'xoxb-...', appTokenSet: true, appTokenMasked: 'xapp-...', connectionState: 'connected', connectedAt: at(20), dmChannelId: 'D0EXAMPLE31',
      }, ...slack.status.bots],
    };
  }
  /** What Slack makes of it: the Host's word for a refusal, or nothing. */
  const sent = (key: string, operation: string, target: string): string | undefined => {
    if (!slack) return undefined;
    const manages = 'primaryManifestAudit' in slack.told();
    if (!manages) return undefined;
    const code = REASON[key] ?? 'missing_scope';
    slack.warn(refuses.has(key) ? { operation, target, code } : null);
    return refuses.has(key) ? code : undefined;
  };
  const ok = (body: unknown) => ({ body, status: 200 });
  const answer = (one: Row) => ok({ conversation: { ...one, kind: 'channel', member_ids: ['mem_local_owner'], last_message_at: null } });
  return {
    directory(body: unknown) {
      const page = body as { items: Entry[] };
      for (const entry of page.items) members.set(entry.channelId, entry.members.length);
      const named = (who: Entry['members'][number]) => (inboxDeleted && who.id === 'inbox' ? { ...who, name: 'Inbox (deleted)' } : who);
      return { ...page, items: page.items.filter(entry => !gone.has(entry.channelId)).map(entry => ({
        ...entry, title: rows.get(entry.channelId)?.name ?? (inboxDeleted && entry.channelId === 'inbox-dm' ? 'Inbox (deleted)' : entry.title), members: entry.members.map(named),
        // Whoever joins a channel has nothing unread in it.
        ...(entry.channelId === 'release' ? { unread: 0, busy: false } : {}),
      })) };
    },
    threads(body: unknown) {
      const page = body as { revision: number; items: Array<{ channelId: string; root: { summary: { hasUnreadReplies: boolean } } }> };
      const items = page.items.filter(item => !gone.has(item.channelId));
      return { ...page, revision: page.revision + changes, items, unreadThreadCount: items.filter(item => item.root.summary.hasUnreadReplies).length };
    },
    respond(url: string, init?: RequestInit): { body: unknown; status: number } | null {
      const method = init?.method ?? 'GET';
      const { pathname, searchParams } = new URL(url, 'http://harness.invalid');
      const input = typeof init?.body === 'string' ? JSON.parse(init.body) as { name?: string; topic?: string; archived?: boolean; description?: string } : {};
      if (pathname === '/api/im/conversations' && searchParams.get('kind') === 'channel') {
        if (refuses.has('noarchive')) return { body: { error: 'internal' }, status: 500 };
        return ok({ conversations: [...rows.values()].map(one => ({ conversation: { ...one, kind: 'channel' }, last_message: null, read_cursor: null })), total: rows.size, has_more: refuses.has('many') });
      }
      if (pathname === '/api/im/channels/search') {
        const words = (searchParams.get('q') ?? '').toLowerCase();
        const all = [...rows.values()].filter(one => !one.archived_at && one.name.toLowerCase().includes(words));
        return ok({ channels: all.map(one => ({ conversation: one, joined: !gone.has(one.id), member_count: members.get(one.id) ?? 1 })) });
      }
      if (pathname === '/api/pa/channels/release/history') {
        const day = (hour: number, minute: number) => new Date().setHours(hour, minute, 0, 0);
        return ok({ channelId: 'release', epoch: 'release-epoch', revision: RELEASE.length, nextCursor: null, newerCursor: null, visibleFence: 'issued', readThrough: RELEASE.length, deliveredThrough: RELEASE.length,
          items: RELEASE.map(([id, name, hour, minute, text], index) => ({ id: `release-${index + 1}`, kind: 'post', seq: index + 1, createdAt: day(hour, minute), author: { id, kind: 'bot', name }, text, attachments: [], mentionedBotIds: [],
            summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false } })) });
      }
      if (pathname === '/api/pa/bots/inbox' && method === 'PATCH' && typeof input.description === 'string') {
        sent('profile', 'apps.manifest.update', 'inbox');
        return ok({ bot: { id: 'inbox', name: 'Inbox' } });
      }
      if (pathname === '/api/pa/bots/inbox' && method === 'DELETE') {
        const withApp = searchParams.get('delete_slack_app') === 'true';
        const refused = withApp ? sent('app', 'bot.delete', 'inbox') : undefined;
        inboxDeleted = true;
        bots.splice(bots.findIndex(bot => bot.id === 'inbox'), 1);
        if (slack) slack.status = { ...slack.status, bots: refused ? slack.status.bots.map(bot => (bot.botId === 'inbox' ? { ...bot, handle: undefined } : bot)) : slack.status.bots.filter(bot => bot.botId !== 'inbox') };
        return ok({ ok: true, deleted: true, ...(withApp ? { slackAppDeleted: !refused } : {}), ...(refused ? { slackWarning: refused } : {}) });
      }
      const [, id, rest = ''] = /^\/api\/im\/conversations\/([^/]+)(?:\/(.*))?$/.exec(pathname) ?? [];
      if (!id) return null;
      if (id === 'release' && rest === 'join') { gone.delete(id); threadsChanged(); const refused = sent('join', 'conversations.join', id); return ok({ conversation: { id, name: 'release' }, ...(refused ? { slackWarning: refused } : {}) }); }
      const one = rows.get(id);
      if (!one) return null;
      if (method !== 'GET' && refuses.has('forbidden')) return { body: { code: 'IM_FORBIDDEN' }, status: 403 };
      if (method === 'GET' && !rest) return ok({ conversation: one, members: [{ id: 'mem_local_owner', kind: 'human' }, { id: 'bot_inbox', kind: 'bot' }], read_cursors: [] });
      if (method === 'PATCH' && !rest) {
        const archived = input.archived ?? !!one.archived_at;
        const operation = archived !== !!one.archived_at ? ['archive', archived ? 'conversations.archive' : 'conversations.unarchive'] : input.name !== undefined && (input.name !== one.name || refuses.has('rename')) ? ['rename', 'conversations.rename'] : ['topic', 'conversations.setTopic'];
        Object.assign(one, { name: input.name ?? one.name, topic: input.topic ?? one.topic, archived_at: archived ? one.archived_at ?? at(20) : null });
        gone.delete(archived ? '' : id);
        threadsChanged();
        sent(operation[0]!, operation[1]!, id);
        return answer(one);
      }
      if (method === 'POST' && rest === 'archive') { one.archived_at = at(20); gone.add(id); threadsChanged(); sent('archive', 'conversations.archive', id); return ok({ ok: true }); }
      if (method === 'DELETE' && !rest) {
        const archive = searchParams.get('archive_slack') === 'true';
        const refused = archive ? sent('delete', 'channel.delete', id) : undefined;
        rows.delete(id); gone.add(id); threadsChanged();
        return ok({ ok: true, ...(archive ? { slackArchived: !refused } : {}), ...(refused ? { slackWarning: refused } : {}) });
      }
      if (method === 'DELETE' && rest === 'members/owner') { gone.add(id); threadsChanged(); const refused = sent('leave', 'conversations.leave', id); return ok({ members: [], ...(refused ? { slackWarning: refused } : {}) }); }
      // The members themselves are members-seed's.
      if (rest.startsWith('members') && method !== 'GET') sent(method === 'POST' ? 'invite' : 'remove', method === 'POST' ? 'conversations.invite' : 'conversations.kick', id);
      return null;
    },
  };
}

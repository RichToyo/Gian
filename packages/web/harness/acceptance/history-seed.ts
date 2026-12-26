/**
 * A small Host for the search of one conversation and for Cmd+K's messages:
 * the answers of docs/im-conversation-search.md over a list of messages.
 * Used by the harness (`&history=…`) and by the tests.
 */
export interface SeedFile { id: string; name: string; type: string; size: number; image?: true }
export interface SeedMessage {
  id: string;
  conv: string;
  from: string;
  /** Milliseconds; the newest comes first. */
  at: number;
  text: string;
  root?: string;
  files?: readonly SeedFile[];
}
export interface SeedHost {
  messages: readonly SeedMessage[];
  rooms: Readonly<Record<string, { kind: 'channel' | 'dm'; title: string }>>;
  names: Readonly<Record<string, string>>;
}

const TABS = ['all', 'messages', 'files', 'links', 'images'] as const;
type Tab = (typeof TABS)[number];
const LINK = /https?:\/\/[^\s<>()\]]+/g;
const linksOf = (text: string) => [...new Set((text.match(LINK) ?? []).map(url => url.replace(/[.,;:!?]+$/, '')))];
const termsOf = (q: string) => [...q.toLowerCase().matchAll(/"([^"]+)"|(\S+)/g)].map(match => (match[1] ?? match[2]!).trim());
const has = (text: string, terms: readonly string[]) => terms.every(term => text.toLowerCase().includes(term));

function inTab(message: SeedMessage, tab: Tab, terms: readonly string[]): boolean {
  const files = (message.files ?? []).filter(file => (tab === 'files' ? !file.image : tab === 'images' ? file.image : true));
  const said = has(message.text, terms);
  const named = files.some(file => has(file.name, terms));
  switch (tab) {
    case 'all': return terms.length > 0 && (said || named);
    case 'messages': return terms.length > 0 && said;
    case 'links': return linksOf(message.text).length > 0 && said;
    default: return files.length > 0 && (said || named);
  }
}

const json = (body: unknown, status = 200) => ({ status, body });

/** The answer to a read of the search or of who is in a conversation; null: not one of those. */
export function historyReply(host: SeedHost, path: string): { status: number; body: unknown } | null {
  const url = new URL(path, 'https://gian.example.test');
  const get = (name: string) => url.searchParams.get(name) ?? '';
  const sorted = [...host.messages].sort((a, b) => b.at - a.at);
  const nameOf = (id: string) => host.names[id] ?? id;
  const terms = termsOf(get('q'));
  const after = (list: SeedMessage[], limit: number) => {
    const from = get('cursor') ? list.findIndex(message => `after:${message.id}` === get('cursor')) + 1 : 0;
    const page = list.slice(from, from + limit);
    return { page, next: from + page.length < list.length ? `after:${page.at(-1)!.id}` : null };
  };

  const members = /^\/api\/im\/conversations\/([^/]+)\/members$/.exec(url.pathname);
  if (members) {
    const conv = decodeURIComponent(members[1]!);
    const ids = [...new Set(host.messages.filter(message => message.conv === conv).map(message => message.from))];
    return json({ members: ids.map(id => ({ id, kind: id.startsWith('bot_') ? 'bot' : 'human', status: 'active', handle: id, display_name: nameOf(id) })) });
  }

  const one = /^\/api\/im\/conversations\/([^/]+)\/search$/.exec(url.pathname);
  if (one && url.searchParams.has('kind')) {
    const conv = decodeURIComponent(one[1]!);
    if (!host.rooms[conv]) return json({ code: 'IM_NOT_FOUND' }, 404);
    const here = sorted.filter(message => message.conv === conv && (!get('sender_id') || message.from === get('sender_id')));
    const tab = get('kind') as Tab;
    const { page, next } = after(here.filter(message => inTab(message, tab, terms)), Number(get('limit') || 50));
    return json({
      items: page.map(message => {
        const said = has(message.text, terms);
        const created = new Date(message.at).toISOString();
        const files = (message.files ?? []).filter(file => ((tab !== 'files' && tab !== 'images') || (Boolean(file.image) === (tab === 'images') && (said || has(file.name, terms)))));
        return {
          conversation_id: conv, message_id: message.id, root_id: message.root ?? null, thread_reply: Boolean(message.root),
          sender_member_id: message.from, sender: nameOf(message.from), created_at: created, snippet: message.text,
          entryId: message.id, senderId: message.from, timestamp: created, rootId: message.root ?? null,
          links: linksOf(message.text),
          attachments: files.map(file => ({ id: file.id, kind: file.image ? 'image' : 'file', name: file.name, type: file.type, size: file.size,
            raw_url: `/api/pa/channels/${conv}/attachments/${file.id}` })),
        };
      }),
      counts: Object.fromEntries(TABS.map(name => [name, here.filter(message => inTab(message, name, terms)).length])),
      next_cursor: next, has_more: next !== null,
    });
  }

  if (url.pathname === '/api/im/search') {
    const matching = terms.length === 0 ? [] : sorted.filter(message => has(message.text, terms)
      && (!get('kind') || (get('kind') === 'thread' ? Boolean(message.root) : host.rooms[message.conv]?.kind === get('kind'))));
    const shown = matching.filter(message => (!get('sender_id') || message.from === get('sender_id')) && (!get('conversation_id') || message.conv === get('conversation_id')));
    const { page, next } = after(shown, Number(get('limit') || 25));
    const tally = (key: (message: SeedMessage) => string) => [...matching.reduce((seen, message) => seen.set(key(message), (seen.get(key(message)) ?? 0) + 1), new Map<string, number>())];
    return json({
      items: page.map(message => ({
        conversationId: message.conv, conversationKind: host.rooms[message.conv]!.kind, conversationTitle: host.rooms[message.conv]!.title,
        entryId: message.id, rootId: message.root ?? null, senderId: message.from, sender: nameOf(message.from), timestamp: new Date(message.at).toISOString(), snippet: message.text,
        ranges: terms.map(term => ({ start: message.text.toLowerCase().indexOf(term), end: message.text.toLowerCase().indexOf(term) + term.length })).sort((a, b) => a.start - b.start),
      })),
      nextCursor: next,
      coverage: { state: 'ready', complete: true, indexed: host.messages.length, pending: 0 },
      ...(get('cursor') ? {} : {
        total: { count: Math.min(1000, shown.length), complete: shown.length <= 1000 },
        senders: tally(message => message.from).map(([id, count]) => ({ id, name: nameOf(id), count })),
        conversations: tally(message => message.conv).map(([id, count]) => ({ id, ...host.rooms[id], count })),
      }),
    });
  }
  return null;
}

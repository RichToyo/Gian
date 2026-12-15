/** Pure helpers for the company IM view. */
import type { ImConversation, ImConversationSummary, ImMember, ImMessage } from '../types.js';

export type ImSelection =
  | { kind: 'home' } | { kind: 'threads' } | { kind: 'later' } | { kind: 'drafts' } | { kind: 'directory' } | { kind: 'browse' }
  | { kind: 'conversation'; id: string };

export function memberMap(members: readonly ImMember[] | undefined): Map<string, ImMember> {
  return new Map((members ?? []).map(member => [member.id, member]));
}

/** A DM's other member (the first one that isn't you). */
export function dmPeer(conversation: ImConversation, me: string, members: Map<string, ImMember>): ImMember | undefined {
  const id = conversation.member_ids.find(member => member !== me) ?? conversation.member_ids[0];
  return id ? members.get(id) : undefined;
}

export function conversationTitle(conversation: ImConversation, me: string, members: Map<string, ImMember>): string {
  if (conversation.kind === 'channel') return conversation.name ?? 'channel';
  return dmPeer(conversation, me, members)?.display_name ?? 'Direct message';
}

/** Unread when the newest message isn't yours and is past your read cursor. */
export function isUnread(summary: ImConversationSummary, me: string): boolean {
  const last = summary.last_message;
  if (!last || last.sender_member_id === me) return false;
  return summary.read_cursor?.last_read_message_id !== last.id;
}

/** The @handles in a body that match a member, as member ids (sent as `mentions`). */
export function mentionsIn(body: string, members: readonly ImMember[]): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(/(^|[^\w@])@([A-Za-z0-9_.-]{1,64})/g)) {
    const handle = match[2]!.replace(/[.]+$/, '').toLowerCase();
    const member = members.find(m => m.handle.toLowerCase() === handle);
    if (member) ids.add(member.id);
  }
  return [...ids];
}

export function dayLabel(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
}

export function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** Consecutive messages from one sender within 5 minutes share a header. */
export function startsGroup(message: ImMessage, previous: ImMessage | undefined): boolean {
  if (!previous || previous.sender_member_id !== message.sender_member_id) return true;
  if (dayLabel(previous.created_at) !== dayLabel(message.created_at)) return true;
  return Date.parse(message.created_at) - Date.parse(previous.created_at) > 5 * 60_000;
}

// ---- inline body tokens: code, bold, italic, strike, URL, path, @mention ----
export type BodyToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold' | 'italic' | 'strike'; text: string }
  | { kind: 'url'; url: string }
  | { kind: 'path'; path: string; line?: number }
  | { kind: 'mention'; handle: string };

const INLINE = new RegExp([
  '`([^`\\n]+)`',
  '\\*\\*([^*\\n]+)\\*\\*',
  '~~([^~\\n]+)~~',
  '(?<![\\w*])[*_]([^*_\\n]+)[*_](?![\\w*])',
  '(https?:\\/\\/[^\\s<>()]+[^\\s<>().,;:!?\'"])',
  '((?:~|\\.{1,2})?(?:\\/?[\\w.-]+\\/)+[\\w.-]+\\.[A-Za-z][A-Za-z0-9]{0,7}(?::\\d+)?|\\b[\\w-]+\\.(?:md|ts|tsx|js|mjs|json|css|yml|yaml|py|go|rs|swift)(?::\\d+)?\\b)',
  '(?<![\\w@])@([A-Za-z0-9_-]{1,64})',
].join('|'), 'g');

export function tokenize(text: string): BodyToken[] {
  const out: BodyToken[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ kind: 'text', text: text.slice(last, index) });
    const [, code, bold, strike, italic, url, path, mention] = match;
    if (code !== undefined) out.push({ kind: 'code', text: code });
    else if (bold !== undefined) out.push({ kind: 'bold', text: bold });
    else if (strike !== undefined) out.push({ kind: 'strike', text: strike });
    else if (italic !== undefined) out.push({ kind: 'italic', text: italic });
    else if (url !== undefined) out.push({ kind: 'url', url });
    else if (path !== undefined) {
      const [, file, line] = /^(.*?)(?::(\d+))?$/.exec(path)!;
      out.push(line ? { kind: 'path', path: file!, line: Number(line) } : { kind: 'path', path: file! });
    } else if (mention !== undefined) out.push({ kind: 'mention', handle: mention });
    last = index + match[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

export type BodyBlock =
  | { kind: 'p'; text: string }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'pre'; text: string };

export function blocks(body: string): BodyBlock[] {
  const out: BodyBlock[] = [];
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith('```')) {
      const code: string[] = [];
      for (i += 1; i < lines.length && !lines[i]!.startsWith('```'); i += 1) code.push(lines[i]!);
      out.push({ kind: 'pre', text: code.join('\n') });
      continue;
    }
    const ul = /^\s*[-*] (.*)$/.exec(line);
    const ol = /^\s*\d+\. (.*)$/.exec(line);
    const quote = /^> ?(.*)$/.exec(line);
    const prev = out.at(-1);
    if (ul) { if (prev?.kind === 'ul') prev.items.push(ul[1]!); else out.push({ kind: 'ul', items: [ul[1]!] }); }
    else if (ol) { if (prev?.kind === 'ol') prev.items.push(ol[1]!); else out.push({ kind: 'ol', items: [ol[1]!] }); }
    else if (quote) { if (prev?.kind === 'quote') prev.text += '\n' + quote[1]; else out.push({ kind: 'quote', text: quote[1]! }); }
    else if (!line.trim()) continue;
    else if (prev?.kind === 'p' && lines[i - 1]?.trim()) prev.text += '\n' + line;
    else out.push({ kind: 'p', text: line });
  }
  return out;
}

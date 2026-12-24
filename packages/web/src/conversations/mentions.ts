/**
 * v0.8.4 WS-B1: where the `@Name` mentions are in a text, for display only.
 *
 * The wire format does not change: a message still carries its plain text
 * and its `mentionedBotIds`. These helpers find the `@displayName` and
 * `@handle` spans of the people and bots a conversation knows, so the
 * timeline can draw them as pills and the composer can highlight them.
 *
 * A span starts at an `@` that does not continue a word, a path or an
 * address (`a@b`, `/x/@y` and `.@z` are not mentions), and it ends where
 * the label ends and no word continues (`@Inbox` is not found in
 * `@Inboxes`). The longest label wins, so `@Release bot` beats `@Release`.
 * Labels match without regard to case (`@inbox` is Inbox's handle).
 */

export interface MentionTarget {
  /** The member's ID (a bot ID, or the owner's). */
  id: string;
  kind: 'bot' | 'owner' | 'human';
  /** The display name, shown as the pill's title. */
  name: string;
  /** What may follow `@`: the display name and any handles. */
  labels: readonly string[];
  /** The owner: a mention of yourself. */
  self: boolean;
}

export type MentionPart =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; text: string; target: MentionTarget };

/** A member of the conversation as the directory lists it. */
export interface MentionMember { kind: 'owner' | 'bot' | 'human'; id: string; name: string; handle?: string | null }

const WORD = /[\p{L}\p{N}_]/u;
/** Characters an `@` may not follow: a word, an address or a path goes on. */
const JOINED = /[\p{L}\p{N}_@./\\-]/u;

/** The handle form of a member ID: bot IDs may carry the Host's `bot_` prefix. */
function handlesOf(member: MentionMember): string[] {
  const handles = [member.handle ?? null, member.id, member.id.replace(/^bot_/, '')];
  return handles.filter((value): value is string => Boolean(value) && /^[\p{L}\p{N}_.-]+$/u.test(value!));
}

/**
 * The mention targets of a conversation: its members (by display name and
 * handle), plus the owner as `@You` (the label bots address the owner with)
 * and by the owner's own name.
 */
export function mentionTargets(members: readonly MentionMember[], youLabel: string | null): MentionTarget[] {
  const targets: MentionTarget[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    const self = member.kind === 'owner';
    const labels = [member.name, ...handlesOf(member), ...(self && youLabel ? [youLabel] : [])]
      .map(label => label.trim())
      .filter((label, index, all) => label.length > 0 && all.findIndex(other => other.toLocaleLowerCase() === label.toLocaleLowerCase()) === index);
    targets.push({ id: member.id, kind: member.kind, name: member.name, labels, self });
  }
  if (youLabel && !targets.some(target => target.self)) {
    targets.push({ id: 'owner', kind: 'owner', name: youLabel, labels: [youLabel], self: true });
  }
  return targets;
}

interface Label { lower: string; length: number; target: MentionTarget }

function labelIndex(targets: readonly MentionTarget[]): Label[] {
  return targets
    .flatMap(target => target.labels.map(label => ({ lower: label.toLocaleLowerCase(), length: label.length, target })))
    .sort((a, b) => b.length - a.length);
}

/** The mention at `at` (the index of an `@`) in `text`, if one starts there. */
function mentionAt(text: string, lower: string, at: number, labels: readonly Label[]): Label | null {
  const before = at > 0 ? text[at - 1]! : '';
  if (before && JOINED.test(before)) return null;
  for (const label of labels) {
    if (!lower.startsWith(label.lower, at + 1)) continue;
    const after = text[at + 1 + label.length] ?? '';
    if (after && (WORD.test(after) || (after === '-' && WORD.test(text[at + 2 + label.length] ?? '')))) continue;
    return label;
  }
  return null;
}

/** Splits plain text into text and mention parts (`@` included in the mention's text). */
export function splitMentions(text: string, targets: readonly MentionTarget[]): MentionPart[] {
  const labels = labelIndex(targets);
  if (labels.length === 0 || !text.includes('@')) return text ? [{ kind: 'text', text }] : [];
  const lower = text.toLocaleLowerCase();
  const parts: MentionPart[] = [];
  let cursor = 0;
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    const label = mentionAt(text, lower, at, labels);
    if (!label) continue;
    if (at > cursor) parts.push({ kind: 'text', text: text.slice(cursor, at) });
    const end = at + 1 + label.length;
    parts.push({ kind: 'mention', text: text.slice(at, end), target: label.target });
    cursor = end;
    at = end - 1;
  }
  if (cursor < text.length) parts.push({ kind: 'text', text: text.slice(cursor) });
  return parts;
}

/** The `[start, end)` offsets of each mention in plain text. */
export function mentionRanges(text: string, targets: readonly MentionTarget[]): Array<{ start: number; end: number; target: MentionTarget }> {
  const ranges: Array<{ start: number; end: number; target: MentionTarget }> = [];
  let offset = 0;
  for (const part of splitMentions(text, targets)) {
    if (part.kind === 'mention') ranges.push({ start: offset, end: offset + part.text.length, target: part.target });
    offset += part.text.length;
  }
  return ranges;
}

/** The marker MarkdownText swaps for an inline widget (chat-ui `inlineSlotToken`). */
const SLOT_OPEN = String.fromCharCode(0xe000);
const SLOT_CLOSE = String.fromCharCode(0xe001);
export const mentionSlotToken = (index: number): string => `${SLOT_OPEN}${index}${SLOT_CLOSE}`;

/**
 * Markdown with each mention outside code replaced by an inline slot token,
 * and the mentions by slot index. Fenced and indented code blocks and inline
 * code spans keep their text: a mention inside code is code.
 */
export function markdownMentionSlots(markdown: string, targets: readonly MentionTarget[]): { source: string; mentions: Array<Extract<MentionPart, { kind: 'mention' }>> } {
  const mentions: Array<Extract<MentionPart, { kind: 'mention' }>> = [];
  if (targets.length === 0 || !markdown.includes('@') || markdown.includes(SLOT_OPEN)) return { source: markdown, mentions };
  const replace = (text: string) => splitMentions(text, targets).map(part => {
    if (part.kind === 'text') return part.text;
    mentions.push(part);
    return mentionSlotToken(mentions.length - 1);
  }).join('');
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/(?<=\n)/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (fence) {
      out.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      continue;
    }
    if (marker) { fence = marker; out.push(line); continue; }
    // An indented code block line (four spaces or a tab) stays as it is.
    if (/^( {4}|\t)/.test(line) && (out.length === 0 || /^\s*\n?$/.test(out[out.length - 1]!) || /^( {4}|\t)/.test(out[out.length - 1]!))) {
      out.push(line);
      continue;
    }
    out.push(replaceOutsideCodeSpans(line, replace));
  }
  return { source: out.join(''), mentions };
}

/** Applies `replace` to the parts of a line outside `code spans`. */
function replaceOutsideCodeSpans(line: string, replace: (text: string) => string): string {
  const runs = [...line.matchAll(/`+/g)].map(match => ({ at: match.index, length: match[0].length }));
  let result = '';
  let cursor = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const open = runs[i]!;
    if (open.at < cursor) continue;
    // A span closes at the next run of the same length; an unmatched run is literal text.
    const close = runs.slice(i + 1).find(run => run.length === open.length);
    if (!close) continue;
    result += replace(line.slice(cursor, open.at)) + line.slice(open.at, close.at + close.length);
    cursor = close.at + close.length;
  }
  return result + replace(line.slice(cursor));
}

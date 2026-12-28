/**
 * v0.8.4 WS-B1: `@Name` mentions in sent messages are drawn as quiet pills in
 * the skin's mention colours (`--mention-pill-bg` / `--mention-pill-fg`); a
 * mention of yourself is a little stronger. Presentation only: the message's
 * text and `mentionedBotIds` are unchanged.
 *
 * ConversationView provides the conversation's mention targets (its members
 * and the bots it knows); a message body renders through MentionMarkdown,
 * which splices the pills into the Markdown flow with chat-ui's inline slots,
 * so Markdown around a mention (lists, quotes, emphasis) is unchanged and a
 * mention inside code stays code.
 *
 * v0.8.4 WS-B2: the same pills everywhere a message's words show outside its
 * conversation: Followed threads, Saved, forwarded quotes and the "replied
 * to a thread" excerpt. `ConversationMentions` gives a subtree the targets
 * of one conversation (its directory entry and this Gian's bots), and
 * `MentionPlain` draws a plain one-line excerpt with pills.
 */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { MarkdownText } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { markdownMentionSlots, mentionTargets, splitMentions, type MentionMember, type MentionTarget } from './mentions.js';
import type { ConversationDirectoryEntry } from './shared-types.js';
import { tip } from '../ui/index.js';

export const MentionTargetsContext = createContext<readonly MentionTarget[]>([]);

export function MentionPill({ text, target }: { text: string; target: MentionTarget }) {
  return (
    <span className="cv-mention" data-self={target.self ? 'true' : undefined} data-kind={target.kind}
          data-testid="mention-pill" {...tip(target.self ? undefined : `@${target.name}`)}>
      {text}
    </span>
  );
}

/** A message body: MarkdownText with the conversation's mentions as pills. */
export function MentionMarkdown({ text, softBreaks = false }: { text: string; softBreaks?: boolean }) {
  const targets = useContext(MentionTargetsContext);
  const { source, mentions } = useMemo(() => markdownMentionSlots(text, targets), [text, targets]);
  const renderSlot = useCallback((index: number) => {
    const mention = mentions[index];
    return mention ? <MentionPill text={mention.text} target={mention.target} /> : null;
  }, [mentions]);
  return mentions.length > 0
    ? <MarkdownText softBreaks={softBreaks} renderSlot={renderSlot}>{source}</MarkdownText>
    : <MarkdownText softBreaks={softBreaks}>{text}</MarkdownText>;
}

/** Plain text (an excerpt, not Markdown) with the mentions as pills; a
 *  mention inside `backticks` stays as typed (code stays code). */
export function MentionPlain({ text }: { text: string }) {
  const targets = useContext(MentionTargetsContext);
  const parts = useMemo(() => text.split(/(`+[^`]*`+)/).flatMap(chunk => (chunk.startsWith('`')
    ? [{ kind: 'text' as const, text: chunk }]
    : splitMentions(chunk, targets))), [text, targets]);
  if (!parts.some(part => part.kind === 'mention')) return <>{text}</>;
  return <>{parts.map((part, index) => (part.kind === 'mention'
    ? <MentionPill key={index} text={part.text} target={part.target} />
    : <span key={index}>{part.text}</span>))}</>;
}

/** The mention targets of one conversation: its members, this Gian's bots and you. */
export function useConversationMentionTargets(entry: Pick<ConversationDirectoryEntry, 'members'> | null | undefined,
  bots: Iterable<{ id: string; name: string }>): MentionTarget[] {
  const t = useT();
  const botList = useMemo(() => [...bots], [bots]);
  return useMemo(() => {
    const members: MentionMember[] = [
      ...(entry?.members ?? []).map(member => ({ kind: member.kind, id: member.id, name: member.name })),
      ...botList.map(bot => ({ kind: 'bot' as const, id: bot.id, name: bot.name })),
    ];
    return mentionTargets(members, t('channel.you'));
  }, [entry, botList, t]);
}

/** A subtree that shows one conversation's words: its mentions become pills. */
export function ConversationMentions({ entry, bots, children }: {
  entry: Pick<ConversationDirectoryEntry, 'members'> | null | undefined;
  bots: ReadonlyMap<string, { id: string; name: string }>;
  children: ReactNode;
}) {
  const targets = useConversationMentionTargets(entry, useMemo(() => [...bots.values()], [bots]));
  return <MentionTargetsContext.Provider value={targets}>{children}</MentionTargetsContext.Provider>;
}

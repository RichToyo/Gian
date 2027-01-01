import { useState, type ReactNode } from 'react';
import type { PaNeedsYouItem } from '@gian/shared';
import { formatDayTime, MarkdownText } from '@gian/chat-ui';
import { useApprovalChoice, type ApprovalChoice } from '../controllers/approval-choice.js';
import { useWatchedQuestion } from '../conversations/questions.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, Input } from '../ui/index.js';
import { useCarried } from '../workbench/carry.js';
import { HoldTab } from '../workbench/dirty-tabs.js';
import { answerBotAsk } from './bots-client.js';
import { patchBotActivity, refreshBot, refreshBotActivity } from './bots-store.js';

export interface AskAnswer {
  /** What was sent, and whether the Host has it. */
  sent: { text: string; done: boolean } | null;
  send(value: string): void;
}

/** Sends the owner's answer to a question once. The bot's Activity and its
 *  detail show it at once, in every place the question stands. */
export function useAskAnswer(botId: string, ask: { id: string }): AskAnswer {
  const t = useT();
  const [sent, setSent] = useState<AskAnswer['sent']>(null);
  const send = async (value: string) => {
    const text = value.trim();
    if (!text || sent) return;
    setSent({ text, done: false });
    try {
      await answerBotAsk(botId, ask.id, text);
      setSent({ text, done: true });
      patchBotActivity(botId, view => {
        const needsYou = view.needsYou.filter(entry => entry.id !== ask.id);
        return { ...view, needsYou, counts: { ...view.counts, needsYou: Math.max(0, view.counts.needsYou - (view.needsYou.length - needsYou.length)) } };
      });
      void refreshBotActivity(botId);
      void refreshBot(botId);
    } catch (error) {
      setSent(null);
      toast({ kind: 'error', message: error instanceof Error ? error.message : t('bot.ask.failed') });
    }
  };
  return { sent, send: value => { void send(value); } };
}

/**
 * What waits for the owner, wherever it stands (v0.8.5): in the bot's
 * conversation where it asked, and in its tab "Tasks". The frame and the
 * buttons are those of any request (styles/message-row.css), and it has a
 * field when it can be answered in words.
 */
export function OwnerQuestion({ id, card = false, kind, about, children, options = [], answer, decide, open, locked = false, testId }: {
  /** Its id for the page, which knows whether its buttons are on the screen. */
  id: string;
  /** It stands in no message, but on a page of the bot's. */
  card?: boolean;
  /** What it is, in a word or two; "Needs you" without it. */
  kind?: string | undefined;
  /** Behind it: which Worker, when. */
  about?: ReadonlyArray<string | null | undefined> | undefined;
  children: ReactNode;
  options?: readonly string[];
  answer?: AskAnswer | undefined;
  /** A request that is allowed or denied. */
  decide?: ApprovalChoice['decide'] | undefined;
  /** The way to where there is more of it. */
  open?: { label: string; go: () => void } | undefined;
  /** It can only be read here. */
  locked?: boolean;
  testId: string;
}) {
  const t = useT();
  const [words, setWords] = useCarried(`ask:${id}:${card}`, '');
  const buttons = useWatchedQuestion(id, !locked, card);
  const busy = Boolean(answer?.sent);
  const head = kind ?? t('bot.ask.head');
  return (
    <div className="cv-decision" data-testid={testId} role="group" aria-label={head} data-state={busy || decide?.busy ? 'sending' : 'open'}
         {...(card && { 'data-question-card': id, tabIndex: -1 })}>
      <p className="cv-decision-k">
        {head}
        {about?.filter(Boolean).map(part => <span key={part} className="cv-decision-w">{part}</span>)}
      </p>
      {children}
      {!locked && <div className="bot-ask-acts" ref={buttons}>
        {(options.length > 0 || decide || open) && <div className="cv-decision-opts">
          {options.map((option, index) => (
            <Button key={option} variant={index === 0 ? 'primary' : 'secondary'} disabled={busy} data-testid={`bot-ask-option-${option}`} onClick={() => answer?.send(option)}>
              {option}
            </Button>
          ))}
          {decide && <>
            <Button variant="primary" disabled={decide.busy} onClick={decide.allow}>{t('chats.needsYou.allow')}</Button>
            <Button variant="secondary" disabled={decide.busy} onClick={decide.deny}>{t('chats.needsYou.deny')}</Button>
          </>}
          {open && <Button variant="secondary" onClick={open.go}>{open.label}</Button>}
        </div>}
        {answer && <form className="bot-ask-answer" onSubmit={event => { event.preventDefault(); answer.send(words); }}>
          {words.trim() && <HoldTab carried />}
          <Input value={words} placeholder={t('bot.ask.placeholder')} aria-label={t('bot.ask.placeholder')} disabled={busy} onChange={event => setWords(event.target.value)} />
          <Button type="submit" variant={options.length > 0 ? 'secondary' : 'primary'} disabled={busy || !words.trim()} data-testid="bot-ask-send">{t('bot.ask.answer')}</Button>
        </form>}
      </div>}
    </div>
  );
}

/** What the Host lists under a bot's "Needs you": a question of its own, or a
 *  request of its session or of one of its Workers. */
export function NeedsYou({ botId, item, worker, onOpen }: {
  botId: string;
  item: PaNeedsYouItem;
  /** Whose request it is, where the page knows its Workers. */
  worker?: string | undefined;
  /** Where the request itself stands; a question without a session has no such place. */
  onOpen: (item: PaNeedsYouItem) => void;
}) {
  const t = useT();
  const answer = useAskAnswer(botId, item);
  const approval = item.kind === 'approval';
  // The same request may stand in the conversation too, by its own id: it is one.
  const id = item.interactionId ?? item.id;
  const { decide } = useApprovalChoice(approval ? item.sessionId ?? '' : '', id);
  const at = item.at ? formatDayTime(item.at) : null;
  return (
    <OwnerQuestion id={id} card testId={`botpane-ask-${item.id}`} kind={approval ? t('transcript.cardKind.approval') : undefined}
                   about={[worker ? `${t('assistant.needsYou.worker')} “${worker}”` : approval ? item.detail : null, at]} options={item.options} decide={decide} answer={approval ? undefined : answer}
                   open={item.sessionId ? { label: t(approval ? 'bot.ask.showInConversation' : 'assistant.needsYou.open'), go: () => onOpen(item) } : undefined}>
      <div className="bot-ask-words">{approval ? item.title : <MarkdownText linksOnly>{item.title}</MarkdownText>}</div>
      {!approval && item.detail && <p className="cv-decision-note">{item.detail}</p>}
    </OwnerQuestion>
  );
}

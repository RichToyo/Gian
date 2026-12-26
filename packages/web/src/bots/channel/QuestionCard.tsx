/**
 * A question for the owner, shown once where it was asked (the channel for
 * a channel question, the job's thread for a job question). Its options
 * answer through the existing ask or approval path; once answered it reads
 * "You chose …" everywhere. Approvals stay here: reactions never answer.
 */
import { useState } from 'react';
import { MarkdownText } from '@gian/chat-ui';
import { Check, CircleHelp } from 'lucide-react';
import type { ChannelRow, ThreadRow } from './channel-model.js';
import { useT } from '../../i18n/index.js';
import { useChannelEnv } from './channel-context.js';
import { HoldTab } from '../../workbench/dirty-tabs.js';

type Question = Extract<ChannelRow | ThreadRow, { kind: 'question' }>;

export function QuestionCard({ question }: { question: Question }) {
  const t = useT();
  const env = useChannelEnv();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const resolution = question.resolution ?? chosen;
  const answer = async (value: string, optionId?: string) => {
    const reply = value.trim();
    if (!reply || busy || question.target.type !== 'ask') return;
    setBusy(true);
    setError(null);
    try {
      await env.answerAsk(question.target.askId, optionId === undefined ? reply : { optionId });
      setChosen(reply);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('channel.question.failed'));
    } finally {
      setBusy(false);
    }
  };
  if (resolution !== null) {
    return (
      <div className="bc-ask answered" data-testid={`question-${question.id}`}>
        <small><Check aria-hidden />{t('channel.question.answered')}</small>
        <div className="q"><MarkdownText linksOnly>{question.text}</MarkdownText></div>
        <div className="ans"><Check aria-hidden />{t('channel.question.chose').replace('{answer}', resolution)}</div>
      </div>
    );
  }
  if (question.target.type === 'approval') {
    return (
      <div className="bc-ask" role="group" aria-label={question.text} data-testid={`question-${question.id}`}>
        <div className="q"><MarkdownText linksOnly>{question.text}</MarkdownText></div>
        {env.renderApproval?.(question.target, question.response)}
      </div>
    );
  }
  const options: { label: string; optionId?: string }[] = question.response
    ? question.response.choices.filter(choice => choice.kind === 'ask')
    : question.options.map(label => ({ label }));
  return (
    <div className="bc-ask" role="group" aria-label={question.text} data-testid={`question-${question.id}`}>
      <small><CircleHelp aria-hidden />{t('channel.question.label')}</small>
      <div className="q"><MarkdownText linksOnly>{question.text}</MarkdownText></div>
      {options.length > 0 && (
        <div className="opts">
          {options.map((option, index) => (
            <button key={option.optionId ?? index} type="button" className={index === 0 ? 'first' : undefined}
                    disabled={busy || env.readOnly} onClick={() => void answer(option.label, option.optionId)}>
              {option.label}
            </button>
          ))}
        </div>
      )}
      {question.freeText && !env.readOnly && (typing || options.length === 0 ? (
        <form className="bc-ask-own" onSubmit={event => { event.preventDefault(); void answer(text); }}>
          {text.trim() && <HoldTab />}
          <input className="input" value={text} autoFocus={typing} disabled={busy}
                 aria-label={t('channel.question.own')} placeholder={t('channel.question.ownPlaceholder')}
                 onChange={event => setText(event.target.value)}
                 onKeyDown={event => { if (event.key === 'Escape' && typing) { event.stopPropagation(); setTyping(false); } }} />
          <button type="submit" disabled={busy || !text.trim()}>{t('channel.question.send')}</button>
        </form>
      ) : (
        <div className="alt">
          {t('channel.question.or')}{' '}
          <button type="button" className="link" onClick={() => setTyping(true)}>{t('channel.question.own')}</button>
        </div>
      ))}
      {error && <div className="bc-fail" role="alert">{error}</div>}
    </div>
  );
}

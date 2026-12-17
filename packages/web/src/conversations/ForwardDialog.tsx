/**
 * Forward / merged forward (PRD §4.8; M4.1, screen 3a): a searchable
 * destination picker over DMs, channels and active threads; a compact
 * preview of the bundle (source, how many messages, who); an optional note
 * with @ mentions of the destination's bots; Send makes one merged message
 * (note + card) whose payload carries the full transcript, to local and
 * remote bots alike (P4). From one message, "Select messages" switches to
 * multi-select (up to 50). Delivery is the Host's (local IM extras
 * `forward`, M4.H).
 */
import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Forward, Hash, ListChecks, MessagesSquare, Search, X } from 'lucide-react';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { botLookFor, type BotLook } from './ConversationMessages.js';
import type { ForwardCard, ForwardInput, ForwardedMessage, LocalImExtras } from './local-im-extras.js';
import type { ConversationActor } from './shared-types.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export const MAX_FORWARD = 50;

export interface ForwardTarget {
  key: string;
  kind: 'dm' | 'group' | 'thread';
  channelId: string;
  rootId: string | null;
  title: string;
  /** A thread's conversation (`in #release`). */
  sub?: string;
  /** The destination's bots (for @ in the note). */
  bots: ReadonlyArray<Pick<ConversationActor, 'id' | 'name' | 'remote'>>;
}

export function ForwardDialog({ extras, source, messages, targets, bots, onClose, onSelectMultiple, onSent }: {
  extras: LocalImExtras;
  source: ForwardInput['source'];
  messages: readonly ForwardedMessage[];
  targets: readonly ForwardTarget[];
  bots: ReadonlyMap<string, BotLook>;
  onClose: () => void;
  /** From a single message: switch to multi-select. */
  onSelectMultiple?: () => void;
  onSent: (card: ForwardCard, target: ForwardTarget) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<ForwardTarget | null>(null);
  const [note, setNote] = useState('');
  const [mentions, setMentions] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return targets.filter(target => !q || target.title.toLowerCase().includes(q) || (target.sub ?? '').toLowerCase().includes(q));
  }, [targets, query]);
  const participants = [...new Set(messages.map(message => (message.author.kind === 'owner' ? t('channel.you') : message.author.name)))];
  // @ in the note: the destination's bots whose name starts with what follows the @.
  const caretWord = /@([^\s@]*)$/.exec(note.slice(0, noteRef.current?.selectionStart ?? note.length));
  const suggestions = picked && caretWord
    ? picked.bots.filter(bot => bot.name.toLowerCase().startsWith(caretWord[1]!.toLowerCase())).slice(0, 6) : [];
  const mention = (bot: ForwardTarget['bots'][number]) => {
    const at = noteRef.current?.selectionStart ?? note.length;
    const before = note.slice(0, at).replace(/@[^\s@]*$/, `@${bot.name} `);
    setNote(before + note.slice(at));
    setMentions(current => new Map(current).set(bot.id, bot.name));
    noteRef.current?.focus();
  };
  const send = async () => {
    if (!picked || busy) return;
    setBusy(true);
    setError(null);
    try {
      const mentionedBotIds = [...mentions].filter(([, name]) => note.includes(`@${name}`)).map(([id]) => id);
      const card = await extras.forward({ target: { channelId: picked.channelId, rootId: picked.rootId }, note: note.trim(), mentionedBotIds, source, messages: [...messages] });
      onSent(card, picked);
    } catch (failure) {
      setError(fill(t('im.forward.failed'), { reason: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setBusy(false);
    }
  };
  const icon = (target: ForwardTarget) => {
    if (target.kind === 'group') return <Hash aria-hidden />;
    if (target.kind === 'thread') return <MessagesSquare aria-hidden />;
    const bot = target.bots[0];
    return bot ? <BotAvatar bot={botLookFor(bots, bot.id) ?? { id: bot.id, name: bot.name }} size={18} /> : <MessagesSquare aria-hidden />;
  };
  return createPortal(
    <div className="cv-modal-back" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="cv-modal cv-forward" role="dialog" aria-modal="true" aria-labelledby="cv-forward-title" data-testid="forward-dialog"
           onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
        <header className="cv-modal-hd">
          <Forward aria-hidden />
          <h2 id="cv-forward-title">{t(messages.length > 1 ? 'im.forward.titleMany' : 'im.forward.title')}</h2>
          <span className="cv-tr-fill" />
          <button type="button" className="cv-tr-btn" aria-label={t('im.edit.cancel')} onClick={onClose}><X aria-hidden /></button>
        </header>
        <div className="cv-forward-bundle" data-testid="forward-preview">
          <b>{source.kind === 'group' ? `#${source.title}` : source.title}</b>
          <span>{fill(t(messages.length === 1 ? 'im.forward.countOne' : 'im.forward.countMany'), { n: messages.length })}</span>
          <span className="cv-forward-who">{participants.join(', ')}</span>
          {onSelectMultiple && (
            <button type="button" className="cv-li-btn" data-testid="forward-select-multiple" onClick={onSelectMultiple}>
              <ListChecks aria-hidden />{t('im.forward.selectMultiple')}
            </button>
          )}
        </div>
        <label className="cv-forward-search">
          <Search aria-hidden />
          <input autoFocus value={query} onChange={event => setQuery(event.target.value)} placeholder={t('im.forward.search')}
                 aria-label={t('im.forward.search')} data-testid="forward-search" />
        </label>
        <ul className="cv-forward-targets" role="listbox" aria-label={t('im.forward.to')}>
          {shown.map(target => (
            <li key={target.key} role="option" aria-selected={picked?.key === target.key}>
              <button type="button" className="cv-row" data-testid={`forward-target-${target.key}`} aria-current={picked?.key === target.key ? 'true' : undefined}
                      onClick={() => setPicked(target)}>
                {icon(target)}
                <span className="cv-row-main">
                  <span className="cv-row-title">{target.title}</span>
                  {target.sub && <span className="cv-row-sub">{target.sub}</span>}
                </span>
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="cv-empty-line">{t('im.forward.none')}</li>}
        </ul>
        <div className="cv-forward-note">
          <textarea ref={noteRef} rows={2} value={note} placeholder={t('im.forward.note')} aria-label={t('im.forward.note')} data-testid="forward-note"
                    onChange={event => setNote(event.target.value)} disabled={!picked} />
          {suggestions.length > 0 && (
            <ul className="cv-forward-mentions" role="listbox" aria-label={t('imComposer.mention')} data-testid="forward-mentions">
              {suggestions.map(bot => (
                <li key={bot.id}>
                  <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => mention(bot)} data-testid={`forward-mention-${bot.id}`}>
                    <BotAvatar bot={botLookFor(bots, bot.id) ?? { id: bot.id, name: bot.name }} size={16} />{bot.name}
                    {bot.remote && <span className="cv-host"><span>@ {bot.remote.environmentName}</span></span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {error && <p className="cv-fail" role="alert" data-testid="forward-error">{error}</p>}
        <footer className="cv-modal-ft">
          <span className="cv-composer-note">{t('im.forward.payload')}</span>
          <button type="button" className="cv-li-btn" onClick={onClose}>{t('im.edit.cancel')}</button>
          <button type="button" className="cv-li-btn primary" disabled={!picked || busy} data-testid="forward-send" onClick={() => { void send(); }}>
            <Forward aria-hidden />{t('im.forward.send')}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

/** A merged forward in its target conversation: the note, then the card
 *  (source, how many, each message with author and time; long ones fold). */
export function ForwardedCardView({ card, bots }: { card: ForwardCard; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const [open, setOpen] = useState(card.messages.length <= 3);
  const shown = open ? card.messages : card.messages.slice(0, 3);
  return (
    <article className="cv-msg cv-forwarded" data-testid={`forwarded-${card.id}`}>
      <div className="cv-gut"><span className="cv-forward-ic" aria-hidden><Forward /></span></div>
      <div className="cv-main">
        <header className="cv-hd"><b>{t('channel.you')}</b><span className="cv-tag">{t('im.forward.tag')}</span></header>
        {card.note && <div className="cv-bd msg-text">{card.note}</div>}
        <div className="cv-fcard">
          <div className="cv-fcard-hd">
            {card.source.kind === 'group' ? <Hash aria-hidden /> : <MessagesSquare aria-hidden />}
            <b>{card.source.kind === 'group' ? `#${card.source.title}` : card.source.title}</b>
            <span>{fill(t(card.messages.length === 1 ? 'im.forward.countOne' : 'im.forward.countMany'), { n: card.messages.length })}</span>
          </div>
          {shown.map(message => (
            <div key={message.entryId} className="cv-fcard-row">
              {message.author.kind === 'bot' && <BotAvatar bot={botLookFor(bots, message.author.id) ?? { id: message.author.id, name: message.author.name }} size={16} />}
              <b>{message.author.kind === 'owner' ? t('channel.you') : message.author.name}</b>
              {message.author.remote && <span className="cv-host"><span>@ {message.author.remote.environmentName}</span></span>}
              <span className="cv-fcard-text">{message.text}</span>
            </div>
          ))}
          {card.messages.length > 3 && (
            <button type="button" className="cv-retry" onClick={() => setOpen(value => !value)} data-testid={`forwarded-more-${card.id}`}>
              {open ? t('im.forward.less') : fill(t('im.forward.more'), { n: card.messages.length - 3 })}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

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
import { Hash, ListChecks, MessagesSquare } from 'lucide-react';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { botLookFor, type BotLook } from './ConversationMessages.js';
import type { ForwardCard, ForwardInput, ForwardedMessage, LocalImExtras } from './local-im-extras.js';
import type { ConversationActor } from './shared-types.js';
import { Button, Dialog, EmptyLine, PickList, PickRow, SearchInput, TextArea } from '../ui/index.js';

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
  /** Then on to the note, from where ⌘Enter sends. */
  const pickFirst = () => {
    if (!shown[0]) return;
    setPicked(shown[0]);
    requestAnimationFrame(() => noteRef.current?.focus());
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
    return bot ? <BotAvatar bot={botLookFor(bots, bot.id) ?? { id: bot.id, name: bot.name }} size={20} /> : <MessagesSquare aria-hidden />;
  };
  return (
    <Dialog
      title={t(messages.length > 1 ? 'im.forward.titleMany' : 'im.forward.title')}
      busy={busy}
      error={error}
      errorTestId="forward-error"
      onClose={onClose}
      data-testid="forward-dialog"
      footer={(
        <>
          <span className="cv-forward-hint is-apart">{t('im.forward.payload')}</span>
          <Button onClick={onClose}>{t('im.edit.cancel')}</Button>
          <Button variant="primary" busy={busy} disabled={!picked} data-testid="forward-send" onClick={() => { void send(); }}>{t('im.forward.send')}</Button>
        </>
      )}
    >
      <div className="cv-forward-bundle" data-testid="forward-preview">
        <b>{source.kind === 'group' ? `#${source.title}` : source.title}</b>
        <span>{fill(t(messages.length === 1 ? 'im.forward.countOne' : 'im.forward.countMany'), { n: messages.length })}</span>
        <span className="cv-forward-who">{participants.join(', ')}</span>
        {onSelectMultiple && (
          <Button size="sm" icon={<ListChecks />} data-testid="forward-select-multiple" onClick={onSelectMultiple}>{t('im.forward.selectMultiple')}
          </Button>
        )}
      </div>
      <SearchInput value={query} onValueChange={setQuery} placeholder={t('im.forward.search')} data-testid="forward-search" onEnter={pickFirst} />
      <PickList aria-label={t('im.forward.to')} className="cv-forward-targets">
        {shown.map(target => (
          <PickRow key={target.key} icon={icon(target)} name={target.title} sub={target.sub} picked={picked?.key === target.key}
                   data-testid={`forward-target-${target.key}`} onClick={() => setPicked(target)} />
        ))}
      </PickList>
      {shown.length === 0 && <EmptyLine>{t('im.forward.none')}</EmptyLine>}
      <div className="cv-forward-note">
        <TextArea ref={noteRef} rows={2} value={note} placeholder={t('im.forward.note')} aria-label={t('im.forward.note')} data-testid="forward-note"
                  onChange={event => setNote(event.target.value)} disabled={!picked} />
        {suggestions.length > 0 && (
          <PickList className="cv-forward-mentions" aria-label={t('imComposer.mention')} data-testid="forward-mentions">
            {suggestions.map(bot => (
              <PickRow key={bot.id} icon={<BotAvatar bot={botLookFor(bots, bot.id) ?? { id: bot.id, name: bot.name }} size={20} />}
                       name={bot.name} end={bot.remote && `@ ${bot.remote.environmentName}`}
                       data-testid={`forward-mention-${bot.id}`} onMouseDown={event => event.preventDefault()} onClick={() => mention(bot)} />
            ))}
          </PickList>
        )}
      </div>
    </Dialog>
  );
}

/**
 * The 0.7.7 channel controls, styled in the 0.7.6 conversation layout
 * (`.cv-*` tokens): the Channels "+" and its channel dialogs, the
 * channel header's Members popover, the composer's @ picker, the no-@ hint
 * chips and the exchange-cap pause banner. Presentational only: the group
 * bindings (GroupSlotsProvider.tsx) give them data and run the writes.
 * Each bot shows its avatar; a bot on another Gian carries a host pill.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AtSign, Pause, Plus, Users, X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { DialogShell } from '../../views/workspace-dialog.js';
import type { MemberCandidate } from './group-model.js';
import { BotAvatar } from '../../components/AssistantAvatar.js';
import type { IdentityLook } from '../../identity/looks.js';
import './groups.css';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** Closes a popover on Escape or a press outside it. */
function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) close(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [ref, open, close]);
}

/** "· Host" next to a bot on another of the owner's Gians. */
export function HostPill({ name, connected = true }: { name: string; connected?: boolean }) {
  const t = useT();
  return (
    <span className="grp-host" data-offline={connected ? undefined : 'true'} title={connected ? name : fill(t('groups.host.offline'), { host: name })}>
      {name}
    </span>
  );
}

// ── Create channel ─────────────────────────────────────────────────────────

export function ChannelCreateDialog({ candidates, busy, error, onCreate, onBrowse, onClose }: {
  candidates: readonly MemberCandidate[];
  busy: boolean;
  error: string | null;
  onCreate: (title: string, keys: string[]) => void;
  onBrowse?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState('');
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = title.trim().replace(/^#+/, '').trim();
    if (!busy && name) onCreate(name, candidates.filter(bot => chosen.has(bot.key)).map(bot => bot.key));
  };
  const toggle = (key: string, on: boolean) => setChosen(current => {
    const next = new Set(current);
    if (on) next.add(key); else next.delete(key);
    return next;
  });
  // Rendered into the document body, as the app's other dialogs.
  return createPortal(
    <DialogShell title={t('groups.create.title')} busy={busy} onClose={onClose}>
      <form className="assistant-form grp-create" onSubmit={submit} data-testid="channel-create-form">
        <label className="field">
          <span className="field-lbl">{t('groups.create.name')}</span>
          <input className="input" name="title" required maxLength={80} autoFocus value={title} disabled={busy}
                 placeholder={t('groups.create.namePlaceholder')} onChange={event => setTitle(event.target.value)} />
        </label>
        <fieldset className="field grp-pick" disabled={busy}>
          <legend className="field-lbl">{t('groups.create.bots')}</legend>
          {candidates.length === 0 && <p className="grp-note">{t('groups.create.noBots')}</p>}
          {candidates.map(bot => (
            <label key={bot.key} className="grp-pick-row" data-testid={`channel-create-bot-${bot.key}`}>
              <input type="checkbox" checked={chosen.has(bot.key)} onChange={event => toggle(bot.key, event.target.checked)} />
              <CandidateAvatar candidate={bot} />
              <span className="grp-name">{bot.name}</span>
              {bot.remote && <HostPill name={bot.remote.environmentName} connected={bot.remote.connected} />}
            </label>
          ))}
        </fieldset>
        {error && <p className="assistant-form-error" role="alert">{error}</p>}
        <div className="wsn-actions">
          {onBrowse && <button type="button" className="btn sm ghost" onClick={onBrowse} disabled={busy}>{t('im.browse.browseInstead')}</button>}
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn sm primary" disabled={busy || !title.trim()} data-testid="channel-create-submit">
            {busy ? t('groups.create.creating') : t('groups.create.submit')}
          </button>
        </div>
      </form>
    </DialogShell>,
    document.body,
  );
}

/** The Channels header's "+". */
export function ChannelCreateButton({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  return (
    <button type="button" className="cv-add" aria-label={t('groups.create.title')} title={t('groups.create.title')}
            data-testid="channel-create" onClick={event => { event.stopPropagation(); onOpen(); }}>
      <Plus aria-hidden />
    </button>
  );
}

// ── Members ────────────────────────────────────────────────────────────────

export interface MemberRow {
  id: string;
  name: string;
  color?: string | null;
  look?: IdentityLook | null;
  avatarUrl?: string | null;
  remote: { environmentName: string; connected: boolean } | null;
}
export interface DeviceRow { id: string; name: string; visible: boolean | null }

export function MembersPopover({ members, candidates, devices, busy, error, onAdd, onRemove, onVisibility, onOpen, onOpenChange }: {
  members: readonly MemberRow[];
  candidates: readonly MemberCandidate[];
  devices: readonly DeviceRow[];
  busy: boolean;
  error: string | null;
  onAdd: (candidate: MemberCandidate) => void;
  onRemove: (botId: string) => void;
  onVisibility: (deviceId: string, visible: boolean) => void;
  /** Each time the popover opens (to read candidates and devices again). */
  onOpen?: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const setOpenState = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  useDismiss(ref, open, () => setOpenState(false));
  return (
    <div className="grp-wrap" ref={ref}>
      <button type="button" className="grp-btn" aria-expanded={open} aria-controls={id} data-testid="members-toggle"
              onClick={() => { if (!open) onOpen?.(); setOpenState(!open); }}>
        <Users aria-hidden />{t('groups.members.title')}
      </button>
      {open && (
        <div className="grp-pop" id={id} role="dialog" aria-label={t('groups.members.title')} data-testid="members-popover">
          {error && <p className="cv-fail grp-error" role="alert" data-testid="members-error">{error}</p>}
          <h4>{t('groups.members.in')}</h4>
          {members.length === 0 && <p className="grp-note">{t('groups.members.none')}</p>}
          <ul className="grp-list">
            {members.map(member => (
              <li key={member.id} data-testid={`member-${member.id}`}>
                <BotAvatar
                  bot={{ id: member.id, name: member.name, color: member.color, look: member.look }}
                  size={16}
                  remote={member.remote ? { avatarUrl: member.avatarUrl } : undefined}
                />
                <span className="grp-name">{member.name}</span>
                {member.remote && <HostPill name={member.remote.environmentName} connected={member.remote.connected} />}
                <button type="button" className="grp-act" disabled={busy} data-testid={`member-remove-${member.id}`}
                        onClick={() => onRemove(member.id)}>{t('groups.members.remove')}</button>
              </li>
            ))}
          </ul>
          {candidates.length > 0 && (
            <>
              <h4>{t('groups.members.add')}</h4>
              <ul className="grp-list">
                {candidates.map(candidate => (
                  <li key={candidate.key} data-testid={`member-candidate-${candidate.key}`}>
                    <CandidateAvatar candidate={candidate} />
                    <span className="grp-name">{candidate.name}</span>
                    {candidate.remote && <HostPill name={candidate.remote.environmentName} connected={candidate.remote.connected} />}
                    <button type="button" className="grp-act" disabled={busy} data-testid={`member-add-${candidate.key}`}
                            onClick={() => onAdd(candidate)}>{t('groups.members.addOne')}</button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {devices.length > 0 && (
            <>
              <h4>{t('groups.devices.title')}</h4>
              <p className="grp-note">{t('groups.devices.note')}</p>
              <ul className="grp-list">
                {devices.map(device => (
                  <li key={device.id}>
                    <label className="grp-check">
                      <input type="checkbox" checked={device.visible === true} disabled={busy || device.visible === null}
                             data-testid={`device-visible-${device.id}`}
                             onChange={event => onVisibility(device.id, event.target.checked)} />
                      <span className="grp-name">{device.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ── @ mentions ─────────────────────────────────────────────────────────────

/**
 * "@" in a channel composer: picks member bots into the draft
 * (`ScopeDraft.mentionedBotIds`, which also writes "@Name" into the text).
 * Only an explicit pick sends an ID, even when two members share a name.
 */
export function MentionPicker({ members, picked, onPick, onUnpick }: {
  members: readonly MemberRow[];
  picked: readonly string[];
  onPick: (botId: string, name: string) => void;
  onUnpick: (botId: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => { setOpen(false); setQuery(''); setIndex(0); };
  useDismiss(ref, open, close);
  const options = members.filter(bot => !picked.includes(bot.id)
    && bot.name.toLocaleLowerCase().includes(query.replace(/^@/, '').toLocaleLowerCase()));
  const active = Math.min(index, options.length - 1);
  const choose = (bot: MemberRow) => { onPick(bot.id, bot.name); close(); };
  const chips = members.filter(bot => picked.includes(bot.id));
  return (
    <div className="grp-mention" ref={ref}>
      {chips.map(bot => (
        <span key={bot.id} className="grp-chip" data-testid={`mention-chip-${bot.id}`}>
          @{bot.name}
          <button type="button" aria-label={fill(t('groups.mention.remove'), { name: bot.name })} onClick={() => onUnpick(bot.id)}><X aria-hidden /></button>
        </span>
      ))}
      <button type="button" className="grp-at" aria-label={t('groups.mention.open')} title={t('groups.mention.open')} aria-expanded={open}
              data-testid="mention-open" disabled={members.length === 0} onClick={() => (open ? close() : setOpen(true))}>
        <AtSign aria-hidden />
      </button>
      {open && (
        <div className="grp-pop grp-pop-up" data-testid="mention-popover">
          <input className="grp-q" role="combobox" aria-expanded="true" aria-controls={id} aria-autocomplete="list" autoFocus
                 aria-label={t('groups.mention.search')} placeholder={t('groups.mention.search')} value={query}
                 aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
                 onChange={event => { setQuery(event.target.value); setIndex(0); }}
                 onKeyDown={event => {
                   if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                     event.preventDefault();
                     setIndex(Math.max(0, Math.min(options.length - 1, active + (event.key === 'ArrowDown' ? 1 : -1))));
                   } else if (event.key === 'Enter') {
                     event.preventDefault();
                     const bot = options[active];
                     if (bot) choose(bot);
                   }
                 }} />
          <ul id={id} role="listbox" aria-label={t('groups.mention.open')} className="grp-list">
            {options.length === 0 && <li className="grp-note">{t('groups.mention.none')}</li>}
            {options.map((bot, i) => (
              <li key={bot.id} id={`${id}-${i}`} role="option" aria-selected={i === active} data-testid={`mention-option-${bot.id}`}
                  onMouseDown={event => event.preventDefault()} onClick={() => choose(bot)}>
                <BotAvatar bot={bot} remote={bot.remote ? { avatarUrl: bot.avatarUrl } : undefined} />
                <span className="grp-name">@{bot.name}</span>
                {bot.remote && <HostPill name={bot.remote.environmentName} connected={bot.remote.connected} />}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ── No-@ hint ──────────────────────────────────────────────────────────────

/** "Send to @Bot" under an owner message no bot was asked in; × hides
 *  them for this scope. */
export function HintChips({ candidates, disabled, onSelect, onDismiss, messageId }: {
  candidates: readonly { id: string; name: string }[];
  disabled: boolean;
  onSelect: (botId: string) => void;
  onDismiss: () => void;
  messageId: string;
}) {
  const t = useT();
  if (candidates.length === 0) return null;
  return (
    <div className="grp-hint" data-testid={`hint-${messageId}`}>
      {candidates.map(bot => (
        <button key={bot.id} type="button" className="grp-hint-chip" disabled={disabled} data-testid={`hint-send-${bot.id}`}
                onClick={() => onSelect(bot.id)}>
          {fill(t('groups.hint.send'), { name: bot.name })}
        </button>
      ))}
      <button type="button" className="grp-hint-x" disabled={disabled} aria-label={t('groups.hint.dismiss')} title={t('groups.hint.dismiss')}
              data-testid="hint-dismiss" onClick={onDismiss}><X aria-hidden /></button>
    </div>
  );
}

// ── Exchange cap ───────────────────────────────────────────────────────────

export function ExchangePauseBanner({ cap, children }: { cap: number; children?: ReactNode }) {
  const t = useT();
  return (
    <div className="grp-pause" role="status" data-testid="exchange-pause">
      <Pause aria-hidden />
      <span>{fill(t(cap === 1 ? 'groups.pause.one' : 'groups.pause.many'), { n: cap })}</span>
      {children}
    </div>
  );
}

/** A candidate's face (PRD §8): a local bot's look, or a remote bot's
 *  read-only monogram (its home host manages its avatar). */
function CandidateAvatar({ candidate }: { candidate: MemberCandidate }) {
  return (
    <BotAvatar
      bot={{ id: candidate.key, name: candidate.name, color: candidate.color, look: candidate.look }}
      size={16}
      remote={candidate.remote ? { avatarUrl: candidate.avatarUrl } : undefined}
    />
  );
}

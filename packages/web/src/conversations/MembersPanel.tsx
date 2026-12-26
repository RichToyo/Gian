/**
 * v0.8.4 WS-B2: one Members control and a modern Members panel.
 *
 * - `MembersPill`: the conversation head's only Members control, on the
 *   right with Search and Threads: up to three faces in a soft stack and the
 *   member count.
 * - `ImSidePanel`: the right drawer the Members and Search panels share
 *   (PanelSideDrawer), with their keyboard: Esc closes, Tab stays in the
 *   card, focus goes back to the opener (panel-keys.ts).
 * - `MembersPanel`: a quick find box over everyone, the members with their
 *   role (Owner, Bot, Person) and, for a member from another Gian or a bridge
 *   such as Slack, its label and avatar; Remove on a member. "Add member",
 *   under the find box, shows a picker in the list's place (MemberPicker.tsx).
 *   Whom nobody here is called can be added from the find box as well. A
 *   channel that can't change says why instead. ↑ / ↓ move between rows, Delete
 *   removes a member, Esc goes one step back.
 *
 * Presentational only: the slot (GroupSlotsProvider) or ConversationView
 * gives the rows and runs the writes. Quiet by design: soft rounded rows,
 * no dividers, skin tokens only (im-panels.css).
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowLeft, Search, UserMinus, UserPlus, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OwnerAvatar, PeerAvatar } from '../bots/channel/avatars.js';
import { PanelSideDrawer } from '../components/PanelSideDrawer.js';
import type { IdentityLook } from '../identity/looks.js';
import { Button, IconButton } from '../ui/Button.js';
import { CandidateMain, PickerRows, type AddMembers } from './MemberPicker.js';
import { moveInList, usePanelKeys } from './panel-keys.js';
import './im-panels.css';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** Where a member from elsewhere lives: another Gian, or a bridge (Slack). */
export interface MemberOrigin { environmentName: string; connected: boolean }

/** A member as the panel shows it. */
export interface PanelMember {
  id: string;
  name: string;
  kind: 'owner' | 'bot' | 'human';
  color?: string | null;
  look?: IdentityLook | null;
  avatarUrl?: string | null;
  remote: MemberOrigin | null;
  /** Shows Remove (the owner never has it). */
  removable?: boolean;
}

export interface PanelDevice { id: string; name: string; visible: boolean | null }

/** A member's face: yours, a person's (their avatar when sent), or a bot's look. */
export function MemberFace({ member, size }: { member: Pick<PanelMember, 'id' | 'name' | 'kind' | 'color' | 'look' | 'avatarUrl' | 'remote'>; size: number }) {
  if (member.kind === 'owner') return <OwnerAvatar size={size} />;
  if (member.kind === 'human') return <PeerAvatar id={member.id} name={member.name} size={size} avatarUrl={member.avatarUrl ?? null} />;
  return <BotAvatar bot={{ id: member.id, name: member.name, color: member.color ?? null, look: member.look ?? null }} size={size}
                    remote={member.remote ? { avatarUrl: member.avatarUrl ?? null } : undefined} />;
}

/** The head's one Members control: a soft avatar stack and the count. */
export function MembersPill({ members, summary = null, pressed, onClick, buttonRef }: {
  members: readonly PanelMember[];
  /** Its tooltip ("You and 2 bots"); else "Members (N)". */
  summary?: string | null;
  pressed: boolean;
  onClick: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const t = useT();
  // Others first (bots, then people): the owner is always in the count.
  const faces = useMemo(() => [...members.filter(member => member.kind === 'bot'), ...members.filter(member => member.kind === 'human'),
    ...members.filter(member => member.kind === 'owner')].slice(0, 3), [members]);
  const label = fill(t('im.members.pill'), { n: members.length });
  return (
    <button ref={buttonRef} type="button" className="cv-head-btn cv-members-pill" aria-pressed={pressed} aria-label={label}
            title={summary ?? fill(t('im.members.pillTitle'), { n: members.length })} data-testid="members-toggle" onClick={onClick}>
      <span className="cv-members-stack" aria-hidden>
        {faces.map(member => <span key={member.id} className="cv-members-face"><MemberFace member={member} size={18} /></span>)}
      </span>
      <span className="cv-members-count">{members.length}</span>
    </button>
  );
}

/** The Members / Search drawer with its keyboard (Esc, focus trap and restore). */
export function ImSidePanel({ hostRef, panel, title, onClose, returnTo, children }: {
  hostRef: RefObject<HTMLDivElement | null>;
  panel: 'members' | 'search';
  title: string;
  onClose: () => void;
  returnTo?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <PanelSideDrawer hostRef={hostRef} storageId={`conversation-${panel}`} scope={`conversation-${panel}`} defaultWidth={340} minWidth={300}
                     ariaLabel={title} testId={`conversation-${panel}-pane`} className="cv-info-drawer cv-panel-drawer" title={title}
                     closeLabel={t('common.close')} onClose={onClose}>
      <PanelKeys onClose={onClose} {...(returnTo ? { returnTo } : {})}>{children}</PanelKeys>
    </PanelSideDrawer>
  );
}

function PanelKeys({ onClose, returnTo, children }: { onClose: () => void; returnTo?: RefObject<HTMLElement | null>; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  usePanelKeys(ref, onClose, returnTo);
  return <div ref={ref} className="cv-panel">{children}</div>;
}

const matches = (query: string, ...values: Array<string | null | undefined>) =>
  !query || values.some(value => value?.toLocaleLowerCase().includes(query));

/** "Ann, Bo and Cy". */
const together = (t: (key: string) => string, names: readonly string[]) =>
  (names.length < 2 ? names.join('') : fill(t('im.members.and'), { names: names.slice(0, -1).join(', '), last: names.at(-1)! }));

export function MembersPanel({ members, adding = null, devices = [], busy = false, error = null, onRemove, onVisibility, readOnlyNote = null }: {
  members: readonly PanelMember[];
  /** Null: nobody can be added here (`readOnlyNote` says why). */
  adding?: AddMembers | null;
  devices?: readonly PanelDevice[];
  busy?: boolean;
  error?: string | null;
  /** Answers whether the member is gone. */
  onRemove?: (id: string) => Promise<boolean>;
  onVisibility?: (deviceId: string, visible: boolean) => void;
  /** Why nothing here can change. */
  readOnlyNote?: string | null;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [picking, setPicking] = useState(false);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  /** What the last change did, and what it didn't. */
  const [said, setSaid] = useState('');
  const [failed, setFailed] = useState<readonly string[]>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const noteId = useId();
  const candidates = adding?.candidates ?? [];
  const open = picking && adding !== null;
  // Out of the picker, the focus goes back to its button, or to the find box
  // when the button is gone as well.
  const was = useRef(open);
  useLayoutEffect(() => {
    if (was.current && !open) (addRef.current ?? searchRef.current)?.focus();
    was.current = open;
  }, [open]);
  const tick = (key: string, on: boolean) => setTicked(current => {
    const next = new Set(current);
    if (on) next.add(key); else next.delete(key);
    return next;
  });
  const made = adding?.made ?? null;
  useEffect(() => { if (made) tick(made, true); }, [made]);

  const show = (picker: boolean) => { setPicking(picker); setQuery(''); setTicked(new Set()); setFailed([]); };
  const add = async (keys: readonly string[]) => {
    const byKey = new Map(candidates.map(who => [who.key, who]));
    setSaid('');
    setFailed([]);
    const result = await adding!.add(keys);
    const names = (of: readonly string[]) => together(t, of.map(key => byKey.get(key)!.name));
    if (result.added.length > 0) {
      const slack = result.added.map(key => byKey.get(key)!.slack);
      setSaid(fill(t(slack.includes('invited') ? 'im.members.addedSlack' : slack.some(Boolean) ? 'im.members.addedGian' : 'im.members.added'), { names: names(result.added) }));
    }
    const reasons = new Map<string, string[]>();
    for (const { key, reason } of result.failed) reasons.set(reason, [...reasons.get(reason) ?? [], key]);
    setFailed([...reasons].map(([reason, of]) => fill(t(of.length > 1 ? 'im.members.failed.many' : 'im.members.failed.one'), { names: names(of), reason })));
    return result.failed.length === 0;
  };
  const chosen = candidates.filter(who => ticked.has(who.key)).map(who => who.key);
  const submit = async () => { if (!busy && chosen.length > 0 && await add(chosen)) { setPicking(false); setQuery(''); } };
  const remove = async (member: PanelMember) => {
    if (busy) return;
    setSaid('');
    setFailed([]);
    if (!await onRemove!(member.id)) return;
    setSaid(fill(t('im.members.removed'), { name: member.name }));
    // Its row had the focus.
    if (!document.activeElement || document.activeElement === document.body) searchRef.current?.focus();
  };

  const q = query.trim().toLocaleLowerCase();
  const roleOf = (member: PanelMember) => t(member.kind === 'owner' ? 'im.members.owner' : member.kind === 'bot' ? 'im.members.bot' : 'im.members.person');
  const shown = members.filter(member => matches(q, member.name, member.remote?.environmentName, roleOf(member)));
  const found = candidates.filter(who => matches(q, who.name, who.remote?.environmentName));
  const offers = q && shown.length === 0 ? found : [];
  const nobodyLeft = open && candidates.length === 0;
  const noMatch = q !== '' && (open ? found : [...shown, ...offers]).length === 0;
  const searchLabel = t(open ? 'im.members.pickSearch' : 'im.members.search');
  const errors = [error, ...failed].filter((text): text is string => !!text);
  return (
    <div className="cv-mp" data-testid="members-popover"
         onKeyDownCapture={event => {
           if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
           event.preventDefault();
           event.stopPropagation();
           show(false);
         }}
         onKeyDown={event => { moveInList(event, listRef.current, searchRef.current); }}>
      {open && (
        <div className="cv-mp-top">
          <IconButton size="sm" label={t('im.members.back')} icon={<ArrowLeft size={16} />} onClick={() => show(false)} />
          <h4>{t('im.members.addTitle')}</h4>
        </div>
      )}
      {!nobodyLeft && (
        <label key={open ? 'pick' : 'find'} className="cv-panel-search">
          <Search aria-hidden />
          <input ref={searchRef} type="search" autoFocus value={query} aria-label={searchLabel} placeholder={searchLabel}
                 aria-describedby={!adding && readOnlyNote ? noteId : undefined}
                 data-testid={open ? 'members-pick-search' : 'members-search'} onChange={event => setQuery(event.target.value)}
                 onKeyDown={event => {
                   if (!open || event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                   event.preventDefault();
                   // Enter ticks who was looked for, and Enter again adds.
                   if (q && found[0] && !found.some(who => ticked.has(who.key))) tick(found[0].key, true);
                   else void submit();
                 }} />
          {query && (
            <button type="button" className="cv-panel-clear" aria-label={t('common.clear')} title={t('common.clear')}
                    onClick={() => { setQuery(''); searchRef.current?.focus(); }}><X aria-hidden /></button>
          )}
        </label>
      )}
      {!open && adding && (
        <Button ref={addRef} className="cv-mp-add" icon={<UserPlus size={16} />} disabled={busy} data-testid="members-add"
                onClick={() => { setSaid(''); show(true); }}>{t('im.members.add')}</Button>
      )}
      {!open && !adding && readOnlyNote && <p id={noteId} className="cv-panel-quiet cv-mp-note" data-testid="members-read-only">{readOnlyNote}</p>}
      <p className="cv-mp-said" role="status" data-testid="members-status">{said}</p>
      {errors.length > 0 && <div className="cv-panel-error" role="alert" data-testid="members-error">{errors.map(text => <p key={text}>{text}</p>)}</div>}
      {open ? (
        <div className="cv-mp-scroll" ref={listRef} data-testid="members-picker">
          <PickerRows shown={found} ticked={ticked} busy={busy} onTick={tick} />
          {noMatch && <p className="cv-panel-quiet">{fill(t('im.members.noMatch'), { q: query.trim() })}</p>}
          {adding.loading ? <p className="cv-panel-quiet">{t('common.loading')}</p> : nobodyLeft && (
            <div className="cv-mp-nobody">
              <p className="cv-panel-quiet">{t('im.members.nobodyLeft')}</p>
              {adding.newBot && <Button autoFocus onClick={adding.newBot}>{t('im.members.newBot')}</Button>}
            </div>
          )}
          {adding.notes?.map(text => <p key={text} className="cv-panel-quiet">{text}</p>)}
        </div>
      ) : (
        <div className="cv-mp-scroll" ref={listRef}>
          {shown.length > 0 && (
            <section className="cv-mp-section" aria-labelledby={headingId}>
              <h4 id={headingId} className="cv-panel-label">{q ? fill(t('im.members.inCountOf'), { n: shown.length, total: members.length }) : fill(t('im.members.inCount'), { n: members.length })}</h4>
              <ul className="cv-mp-list">
                {shown.map(member => {
                  const removable = Boolean(onRemove && member.removable && member.kind !== 'owner');
                  return (
                    <li key={member.id} className="cv-mp-row" tabIndex={-1} data-nav-item data-testid={`member-${member.id}`}
                        data-offline={member.remote && !member.remote.connected ? 'true' : undefined}
                        onKeyDown={event => {
                          if (removable && event.target === event.currentTarget && (event.key === 'Delete' || event.key === 'Backspace')) {
                            event.preventDefault();
                            void remove(member);
                          }
                        }}>
                      <MemberFace member={member} size={28} />
                      <span className="cv-mp-main">
                        <span className="cv-mp-name">{member.name}</span>
                        <span className="cv-mp-meta">
                          <span className="cv-mp-badge" data-role={member.kind}>{roleOf(member)}</span>
                          {member.remote && <OriginLabel origin={member.remote} />}
                        </span>
                      </span>
                      {removable && (
                        <button type="button" className="cv-mp-act" data-tone="remove" aria-disabled={busy || undefined}
                                aria-label={fill(t('im.members.removeOne'), { name: member.name })} title={fill(t('im.members.removeOne'), { name: member.name })}
                                data-testid={`member-remove-${member.id}`} onClick={() => void remove(member)}>
                          <UserMinus aria-hidden />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {!q && members.length <= 1 && <p className="cv-panel-quiet">{t('im.members.none')}</p>}
          {offers.length > 0 && (
            <ul className="cv-mp-list">
              {offers.map(who => {
                const words = fill(t('im.members.addOne'), { name: who.name });
                return (
                  <li key={who.key}>
                    <button type="button" className="cv-mp-row cv-mp-offer" data-nav-item disabled={busy} aria-label={words}
                            aria-describedby={`${headingId}-${who.key}`} data-testid={`member-add-${who.key}`}
                            onClick={() => { void add([who.key]); searchRef.current?.focus(); }}>
                      <CandidateMain who={who} title={words} id={`${headingId}-${who.key}`} />
                      <UserPlus aria-hidden />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {noMatch && <p className="cv-panel-quiet" data-testid="members-no-match">{fill(t('im.members.noMatch'), { q: query.trim() })}</p>}
          {devices.length > 0 && onVisibility && !q && (
            <section className="cv-mp-section">
              <h4 className="cv-panel-label">{t('im.members.devices')}</h4>
              <p className="cv-panel-quiet">{t('im.members.devicesNote')}</p>
              <ul className="cv-mp-list">
                {devices.map(device => (
                  <li key={device.id} className="cv-mp-row cv-mp-device">
                    <label className="cv-mp-check">
                      <input type="checkbox" checked={device.visible === true} disabled={busy || device.visible === null}
                             data-testid={`device-visible-${device.id}`} onChange={event => onVisibility(device.id, event.target.checked)} />
                      <span className="cv-mp-name">{device.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
      {open && !nobodyLeft && (
        <div className="cv-mp-foot">
          <Button variant="primary" disabled={chosen.length === 0} aria-disabled={busy || undefined} aria-busy={busy || undefined} data-testid="members-pick-submit" onClick={() => void submit()}>
            {chosen.length > 1 ? fill(t('im.members.submit.many'), { n: chosen.length }) : t('im.members.submit.one')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** "Studio" or "Slack", with a quiet dot; offline says so. */
export function OriginLabel({ origin }: { origin: MemberOrigin }) {
  const t = useT();
  return (
    <span className="cv-mp-origin" data-offline={origin.connected ? undefined : 'true'}
          title={origin.connected ? origin.environmentName : `${origin.environmentName} · ${t('im.members.offline')}`}>
      <i aria-hidden />{origin.environmentName}{!origin.connected && <span className="cv-mp-off"> · {t('im.members.offline')}</span>}
    </span>
  );
}

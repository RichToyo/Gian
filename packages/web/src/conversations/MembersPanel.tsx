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
 *   such as Slack, its label and avatar; Remove on a member and Add on a
 *   candidate when the conversation can change (the group track's
 *   `runSetGroupMembership`, through the membership slot). ↑ / ↓ move
 *   between rows; Enter adds a candidate, Delete removes a member.
 *
 * Presentational only: the slot (GroupSlotsProvider) or ConversationView
 * gives the rows and runs the writes. Quiet by design: soft rounded rows,
 * no dividers, skin tokens only (im-panels.css).
 */
import { useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Plus, Search, UserMinus, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OwnerAvatar, PeerAvatar } from '../bots/channel/avatars.js';
import { PanelSideDrawer } from '../components/PanelSideDrawer.js';
import type { IdentityLook } from '../identity/looks.js';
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

/** Someone the conversation may take. */
export interface PanelCandidate {
  key: string;
  name: string;
  color?: string | null;
  look?: IdentityLook | null;
  avatarUrl?: string | null;
  remote: MemberOrigin | null;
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

export function MembersPanel({ members, candidates = [], devices = [], busy = false, error = null, onAdd, onRemove, onVisibility, readOnlyNote = null }: {
  members: readonly PanelMember[];
  candidates?: readonly PanelCandidate[];
  devices?: readonly PanelDevice[];
  busy?: boolean;
  error?: string | null;
  onAdd?: (key: string) => void;
  onRemove?: (id: string) => void;
  onVisibility?: (deviceId: string, visible: boolean) => void;
  /** Shown under the list when nothing here can change. */
  readOnlyNote?: string | null;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const q = query.trim().toLocaleLowerCase();
  const roleOf = (member: PanelMember) => t(member.kind === 'owner' ? 'im.members.owner' : member.kind === 'bot' ? 'im.members.bot' : 'im.members.person');
  const shown = members.filter(member => matches(q, member.name, member.remote?.environmentName, roleOf(member)));
  const adds = onAdd ? candidates.filter(candidate => matches(q, candidate.name, candidate.remote?.environmentName)) : [];
  const noMatch = q !== '' && shown.length === 0 && adds.length === 0;
  return (
    <div className="cv-mp" data-testid="members-popover" onKeyDown={event => { moveInList(event, listRef.current, searchRef.current); }}>
      <label className="cv-panel-search">
        <Search aria-hidden />
        <input ref={searchRef} type="search" autoFocus value={query} aria-label={t('im.members.search')} placeholder={t('im.members.search')}
               data-testid="members-search" onChange={event => setQuery(event.target.value)} />
        {query && (
          <button type="button" className="cv-panel-clear" aria-label={t('common.clear')} title={t('common.clear')}
                  onClick={() => { setQuery(''); searchRef.current?.focus(); }}><X aria-hidden /></button>
        )}
      </label>
      {error && <p className="cv-panel-error" role="alert" data-testid="members-error">{error}</p>}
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
                        if (removable && !busy && event.target === event.currentTarget && (event.key === 'Delete' || event.key === 'Backspace')) {
                          event.preventDefault();
                          onRemove!(member.id);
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
                      <button type="button" className="cv-mp-act" data-tone="remove" disabled={busy}
                              aria-label={fill(t('im.members.removeOne'), { name: member.name })} title={fill(t('im.members.removeOne'), { name: member.name })}
                              data-testid={`member-remove-${member.id}`} onClick={() => onRemove!(member.id)}>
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
        {adds.length > 0 && (
          <section className="cv-mp-section">
            <h4 className="cv-panel-label">{t('im.members.add')}</h4>
            <ul className="cv-mp-list">
              {adds.map(candidate => (
                <li key={candidate.key} className="cv-mp-row" data-candidate tabIndex={-1} data-nav-item data-testid={`member-candidate-${candidate.key}`}
                    onKeyDown={event => {
                      if (!busy && event.target === event.currentTarget && event.key === 'Enter') { event.preventDefault(); onAdd!(candidate.key); }
                    }}>
                  <MemberFace member={{ ...candidate, id: candidate.key, kind: 'bot' }} size={28} />
                  <span className="cv-mp-main">
                    <span className="cv-mp-name">{candidate.name}</span>
                    <span className="cv-mp-meta">
                      <span className="cv-mp-badge" data-role="bot">{t('im.members.bot')}</span>
                      {candidate.remote && <OriginLabel origin={candidate.remote} />}
                    </span>
                  </span>
                  <button type="button" className="cv-mp-act" data-tone="add" disabled={busy} aria-label={fill(t('im.members.addOne'), { name: candidate.name })}
                          data-testid={`member-add-${candidate.key}`} onClick={() => onAdd!(candidate.key)}>
                    <Plus aria-hidden /><span>{t('groups.members.addOne')}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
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
        {readOnlyNote && !q && <p className="cv-panel-quiet" data-testid="members-read-only">{readOnlyNote}</p>}
      </div>
    </div>
  );
}

/** "Studio" or "Slack", with a quiet dot; offline says so. */
function OriginLabel({ origin }: { origin: MemberOrigin }) {
  const t = useT();
  return (
    <span className="cv-mp-origin" data-offline={origin.connected ? undefined : 'true'}
          title={origin.connected ? origin.environmentName : `${origin.environmentName} · ${t('im.members.offline')}`}>
      <i aria-hidden />{origin.environmentName}{!origin.connected && <span className="cv-mp-off"> · {t('im.members.offline')}</span>}
    </span>
  );
}

/**
 * The 0.7.7 channel controls, styled in the 0.7.6 conversation layout
 * (`.cv-*` tokens): the Channels "+" and its channel dialogs, the no-@ hint
 * chips and the exchange-cap pause banner. Presentational only: the group
 * bindings (GroupSlotsProvider.tsx) give them data and run the writes.
 * Each bot shows its avatar; a bot on another Gian carries a host pill.
 */
import { useState, type ReactNode } from 'react';
import { Pause, Plus, X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import type { MemberCandidate } from './group-model.js';
import { BotAvatar } from '../../components/AssistantAvatar.js';
import type { IdentityLook } from '../../identity/looks.js';
import { Alert, Button, Checkbox, Dialog, EmptyLine, Field, IconButton, Input, tip } from '../../ui/index.js';
import './groups.css';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** "· Host" next to a bot on another of the owner's Gians. */
export function HostPill({ name, connected = true }: { name: string; connected?: boolean }) {
  const t = useT();
  return (
    <span className="grp-host" data-offline={connected ? undefined : 'true'} {...tip(connected ? name : fill(t('groups.host.offline'), { host: name }))}>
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
  const submit = () => {
    const name = title.trim().replace(/^#+/, '').trim();
    if (!busy && name) onCreate(name, candidates.filter(bot => chosen.has(bot.key)).map(bot => bot.key));
  };
  const toggle = (key: string, on: boolean) => setChosen(current => {
    const next = new Set(current);
    if (on) next.add(key); else next.delete(key);
    return next;
  });
  return (
    <Dialog
      title={t('groups.create.title')}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      data-testid="channel-create-form"
      footer={(
        <>
          {onBrowse && <Button className="is-apart" onClick={onBrowse}>{t('im.browse.browseInstead')}</Button>}
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!title.trim()} data-testid="channel-create-submit">
            {busy ? t('groups.create.creating') : t('groups.create.submit')}
          </Button>
        </>
      )}
    >
      <Field label={t('groups.create.name')}>
        <Input name="title" required maxLength={80} value={title}
               placeholder={t('groups.create.namePlaceholder')} onChange={event => setTitle(event.target.value)} />
      </Field>
      <Field group label={t('groups.create.bots')}>
        {candidates.length === 0 && <EmptyLine>{t('groups.create.noBots')}</EmptyLine>}
        {candidates.map(bot => (
          <Checkbox key={bot.key} rowClass="grp-pick-row" rowProps={{ 'data-testid': `channel-create-bot-${bot.key}` }}
                    checked={chosen.has(bot.key)} onCheckedChange={on => toggle(bot.key, on)}>
            <span className="grp-pick-bot">
              <CandidateAvatar candidate={bot} />
              <span className="grp-name">{bot.name}</span>
              {bot.remote && <HostPill name={bot.remote.environmentName} connected={bot.remote.connected} />}
            </span>
          </Checkbox>
        ))}
      </Field>
    </Dialog>
  );
}

/** The Channels header's "+". */
export function ChannelCreateButton({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  return (
    <IconButton size="row" icon={<Plus />} label={t('groups.create.title')}
                data-testid="channel-create" onClick={event => { event.stopPropagation(); onOpen(); }} />
  );
}

// ── Members ────────────────────────────────────────────────────────────────
// v0.8.4 WS-B2: the Members popover became the Members panel
// (conversations/MembersPanel.tsx); these rows feed it and the @ picker.

export interface MemberRow {
  id: string;
  name: string;
  color?: string | null;
  look?: IdentityLook | null;
  avatarUrl?: string | null;
  remote: { environmentName: string; connected: boolean } | null;
}
export interface DeviceRow { id: string; name: string; visible: boolean | null }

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
      <IconButton size="sm" icon={<X />} label={t('groups.hint.dismiss')} disabled={disabled} data-testid="hint-dismiss" onClick={onDismiss} />
    </div>
  );
}

// ── Exchange cap ───────────────────────────────────────────────────────────

export function ExchangePauseBanner({ cap, children }: { cap: number; children?: ReactNode }) {
  const t = useT();
  return (
    <Alert small tone="neutral" className="grp-pause" icon={<Pause />} data-testid="exchange-pause" action={children}>
      {fill(t(cap === 1 ? 'groups.pause.one' : 'groups.pause.many'), { n: cap })}
    </Alert>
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

/**
 * Who a channel can take (v0.8.4): the rows of the Members panel's "Add
 * member" picker, several can be ticked. Bots of this Gian come first, then
 * bots from elsewhere with where they are from, then people. In a channel that
 * is in Slack too, each bot says what happens there.
 */
import { useT } from '../i18n/index.js';
import type { IdentityLook } from '../identity/looks.js';
import { MemberFace, OriginLabel, type MemberOrigin } from './MembersPanel.js';
import { Checkbox } from '../ui/index.js';

/** Someone the channel may take. */
export interface PanelCandidate {
  key: string;
  name: string;
  kind: 'bot' | 'human';
  color?: string | null;
  look?: IdentityLook | null;
  avatarUrl?: string | null;
  remote: MemberOrigin | null;
  /** What adding it does in Slack; null for a channel that isn't there. */
  slack?: SlackSide | null;
}

/** Gian invites it there, or it is only in Gian: it has no Slack app, comes
 *  from Slack itself, or Slack Bridge doesn't run. `asked` (v0.8.6): somebody
 *  from Slack, whom Gian invites when the channel is private there; `gianOnly`:
 *  somebody who isn't. */
export type SlackSide = 'invited' | 'asked' | 'noApp' | 'gianOnly' | 'peer' | 'off';

/** What "Add member" needs. */
export interface AddMembers {
  candidates: readonly PanelCandidate[];
  /** Some may still be missing. */
  loading?: boolean;
  /** Quiet words on who isn't offered. */
  notes?: readonly string[];
  /** Adds them one after the other. Someone in neither list wasn't tried. */
  add: (keys: readonly string[]) => Promise<{ added: readonly string[]; failed: ReadonlyArray<{ key: string; reason: string }> }>;
  newBot?: () => void;
  /** The bot that `newBot` made: it is ticked. */
  made?: string | null;
}

const GROUPS = [
  ['im.members.group.here', (who: PanelCandidate) => who.kind === 'bot' && !who.remote],
  ['im.members.group.elsewhere', (who: PanelCandidate) => who.kind === 'bot' && !!who.remote],
  ['im.members.group.people', (who: PanelCandidate) => who.kind === 'human'],
] as const;

export function CandidateMain({ who, title = who.name, id }: { who: PanelCandidate; title?: string; id?: string }) {
  const t = useT();
  return (
    <>
      <span className="cv-mp-face" aria-hidden><MemberFace member={{ ...who, id: who.key }} size={28} /></span>
      <span className="cv-mp-main">
        <span className="cv-mp-name">{title}</span>
        {(who.remote || who.slack) && (
          <span className="cv-mp-meta" id={id}>
            {who.remote && <OriginLabel origin={who.remote} />}
            {who.slack && <span className="cv-mp-slack">{t(`im.members.slack.${who.slack}`)}</span>}
          </span>
        )}
      </span>
    </>
  );
}

export function PickerRows({ shown, ticked, busy, onTick }: {
  shown: readonly PanelCandidate[];
  ticked: ReadonlySet<string>;
  busy: boolean;
  onTick: (key: string, on: boolean) => void;
}) {
  const t = useT();
  return GROUPS.map(([label, is]) => {
    const rows = shown.filter(is);
    return rows.length > 0 && (
      <section key={label} className="cv-mp-section">
        <h5 className="cv-panel-label">{t(label)}</h5>
        <ul className="cv-mp-list">
          {rows.map(who => (
            <li key={who.key}>
              <label className="cv-mp-row cv-mp-pick" data-testid={`member-pick-${who.key}`} data-offline={who.remote && !who.remote.connected ? 'true' : undefined}>
                <Checkbox data-nav-item checked={ticked.has(who.key)} aria-disabled={busy || undefined} onCheckedChange={on => { if (!busy) onTick(who.key, on); }} />
                <CandidateMain who={who} />
              </label>
            </li>
          ))}
        </ul>
      </section>
    );
  });
}

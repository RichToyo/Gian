import type { OfficialQuotaSnapshot, UserAgentStatus } from '@gian/shared';
import type { RoutingProfile } from '../../api.js';
import { AgentLogo } from '../../components/AgentLogo.js';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { formatResetCountdown } from '../../menubar/quota-row.js';
import { OpenRow, Switch, tip, tipIfCut } from '../../ui/index.js';
import { isKnownShape, say, summaryOf, tightestQuota, whyOf } from './model.js';
import { switchDelegation } from './profiles.js';

/** One agent: what the owner said about it, what is left of its plan, and
 *  whether the bots may hand it work. The switch counts at once. */
export function DelegationRow({ profile, agent, name, wish, quota, onOpen }: {
  profile: RoutingProfile;
  agent: UserAgentStatus | undefined;
  name: string;
  /** Just switched, and not yet saved. */
  wish: boolean | undefined;
  /** null: not read. */
  quota: OfficialQuotaSnapshot | null;
  onOpen: () => void;
}) {
  const t = useT();
  const known = isKnownShape(profile);
  const on = wish ?? profile.paDelegationEnabled;
  const left = tightestQuota(profile.agentId, quota);
  const resets = left && formatResetCountdown(left.window.resetAt);
  const words = !known ? t('delegation.unknownShape')
    : on ? [...summaryOf(profile, t), profile.planLabel].filter(Boolean).join(' · ')
      : profile.exclusionReason || t('delegation.row.off');
  const disabled = agent?.enabled === false;
  const flip = (next: boolean) => {
    void switchDelegation(profile.agentId, next).catch(failure => toast({
      kind: 'error', title: say(t, next ? 'delegation.notOn' : 'delegation.notOff', { name }), message: whyOf(failure, t),
    }));
  };
  return (
    <OpenRow
      className="dlg-agent"
      data-testid={`delegation-agent-${profile.agentId}`}
      data-off={!on || undefined}
      leading={<AgentLogo proxy={agent ? agent.proxy ?? agent.pluginId : null} fallback={name} size={20} />}
      label={<span {...tipIfCut(name)}>{name}</span>}
      help={(
        <>
          {disabled && <span>{t('delegation.row.disabled')}</span>}
          <span {...tipIfCut(words)}>{words}</span>
        </>
      )}
      end={quota && <span {...tip(resets?.exact)}>{left ? say(t, 'delegation.row.left', { window: left.window.label, n: left.percent }) : t('delegation.row.unreported')}</span>}
      onOpen={known ? onOpen : undefined}
      openTestId={`delegation-open-${profile.agentId}`}
      openProps={{ 'aria-haspopup': 'dialog' }}
      control={<Switch checked={on} idle={disabled} disabled={!known} label={say(t, 'delegation.row.switch', { name })} data-testid={`delegation-switch-${profile.agentId}`} onCheckedChange={flip} />}
    />
  );
}

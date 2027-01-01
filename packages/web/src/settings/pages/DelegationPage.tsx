import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { OfficialQuotaSnapshot, UserAgentStatus } from '@gian/shared';
import { loadAgents, loadOfficialQuota, peekAgents, peekOfficialQuota, type RoutingProfile } from '../../api.js';
import { useT } from '../../i18n/index.js';
import { Alert, Button, EmptyLine, Section } from '../../ui/index.js';
import { DelegationDialog } from '../delegation/DelegationDialog.js';
import { DelegationRow } from '../delegation/DelegationRow.js';
import { say, whyOf } from '../delegation/model.js';
import { refreshProfiles, useProfiles } from '../delegation/profiles.js';
import { RoutePreview } from '../delegation/RoutePreview.js';
import type { SettingsPageProps } from '../registry.js';

/**
 * Settings › Delegation (v0.8.8): how the bots pick an agent for a task. One
 * row for each agent, its dialog, and who would get the work now. The row, the
 * dialog and the store know nothing of this page (settings/delegation/), so
 * they can stand on an agent's own page as well.
 */
export function DelegationPage({ navigate }: SettingsPageProps) {
  const t = useT();
  const saved = useProfiles();
  const { profiles, failed, wishes, looks } = saved;
  const { agents, settled, quota } = useAgentsAndQuota(looks);
  const [open, setOpen] = useState<{ profile: RoutingProfile; name: string } | null>(null);
  const nameOf = (agentId: string) => agents.find(agent => agent.id === agentId)?.name ?? agentId;
  // The dialog keeps its agent when the list doesn't have it any more.
  const current = open && profiles?.find(({ agentId }) => agentId === open.profile.agentId);
  const ready = profiles !== null && settled;
  return (
    <div data-testid="settings8-delegation" data-sections="delegation">
      {failed !== null && (
        <Alert small tone="danger" className="dlg-failed" data-testid="delegation-failed" action={<Button size="sm" icon={<RotateCcw />} data-testid="delegation-retry" onClick={() => void refreshProfiles()}>{t('common.retry')}</Button>}>
          {say(t, 'delegation.failed', { why: whyOf(failed, t) })}
        </Alert>
      )}
      {(ready || failed === null) && <Section id="settings-section-delegation" data-settings-section="delegation" title={t('delegation.agents')} about={t('delegation.agents.about')}>
        {!ready && <EmptyLine busy role="status">{t('common.loading')}</EmptyLine>}
        {ready && profiles.length === 0 && <EmptyLine data-testid="delegation-none">{t('delegation.none')} <Button size="sm" onClick={() => navigate('agents')}>{t('delegation.none.open')}</Button></EmptyLine>}
        {ready && profiles.map(profile => (
          <DelegationRow key={profile.agentId} profile={profile} agent={agents.find(agent => agent.id === profile.agentId)} name={nameOf(profile.agentId)}
                         wish={wishes.get(profile.agentId)} quota={quota} onOpen={() => setOpen({ profile, name: nameOf(profile.agentId) })} />
        ))}
      </Section>}
      {ready && profiles.length > 0 && <RoutePreview saved={saved} agents={agents} nameOf={nameOf} />}
      {open && <DelegationDialog key={open.profile.agentId} profile={current ?? open.profile} name={open.name} gone={profiles !== null && !current} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** The names and what is left of each plan, from what was read last; read again
 *  when the page opens and when the window is in front again. */
function useAgentsAndQuota(looks: number): { agents: readonly UserAgentStatus[]; settled: boolean; quota: OfficialQuotaSnapshot | null } {
  const [agents, setAgents] = useState(peekAgents);
  const [settled, setSettled] = useState(agents !== null);
  const [quota, setQuota] = useState(peekOfficialQuota);
  useEffect(() => {
    let gone = false;
    void loadAgents(looks > 0 ? { refresh: true } : {}).then(found => { if (!gone) setAgents(found); }, () => undefined).finally(() => { if (!gone) setSettled(true); });
    void loadOfficialQuota().then(found => { if (!gone) setQuota(found); }, () => undefined);
    return () => { gone = true; };
  }, [looks]);
  return { agents: agents ?? [], settled, quota };
}

import { useT } from '../../i18n/index.js';
import { Button, Row, Section } from '../../ui/index.js';
import { useDelegationCapability } from './capability.js';
import { sentenceOf } from './model.js';
import { useProfiles } from './profiles.js';

/** On an agent's own page: how the bots may use it, in one line, and the way
 *  to where that is said. */
export function DelegationLine({ agentId, onOpen }: { agentId: string; onOpen: () => void }) {
  const t = useT();
  const has = useDelegationCapability() === 'available';
  const profile = useProfiles(has).profiles?.find(one => one.agentId === agentId);
  if (!has || !profile) return null;
  return (
    <Section data-testid="agent-delegation">
      <Row label={t('settings8.nav.delegation')} help={sentenceOf(profile, t)} control={<Button size="sm" data-testid="agent-delegation-open" onClick={onOpen}>{t('delegation.line.open')}</Button>} />
    </Section>
  );
}

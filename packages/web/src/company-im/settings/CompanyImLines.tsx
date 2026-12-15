/**
 * Small company IM lines that live in other surfaces:
 * - the Avatar popover's identity line (R6-D5), under the unchanged local line;
 * - the New local bot note (R6-D6): new bots publish automatically while enrolled.
 */
import { Building2 } from 'lucide-react';
import { CONNECTION_LABEL, useImStatus } from '../index.js';
import { hostOf, proposedHandle } from './copy.js';
import './company-im-settings.css';

export function CompanyImIdentityLine({ onOpen }: { onOpen?: () => void }) {
  const { data } = useImStatus();
  if (data?.state !== 'enrolled') return null;
  const tone = data.connectionState === 'connected' ? 'ok' : data.connectionState === 'auth_failed' ? 'fail' : 'off';
  return (
    <button type="button" className="coim-idline" data-testid="avatar-company-im" onClick={onOpen}
            title={`${CONNECTION_LABEL[data.connectionState]} · open Settings › Company IM`}>
      <span className="coim-idline-dot" data-tone={tone} aria-hidden />
      <span>Company IM · <b>@{data.member.handle}</b> on {hostOf(data.server_url)}</span>
      {data.connectionState === 'auth_failed' && <span className="coim-idline-state">Access ended</span>}
    </button>
  );
}

export function CompanyImPublishNote({ name }: { name: string }) {
  const { data } = useImStatus();
  if (data?.state !== 'enrolled' || data.connectionState === 'auth_failed') return null;
  return (
    <p className="coim-newbot" data-testid="new-bot-company-im-note">
      <Building2 aria-hidden />
      <span>Will be published as <b>@{proposedHandle(name || 'bot')}</b> on {hostOf(data.server_url)}.</span>
    </p>
  );
}

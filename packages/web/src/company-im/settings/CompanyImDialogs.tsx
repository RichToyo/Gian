/** Rev 6 dialogs: Publish bots to company IM, Remove this Mac (R6-D7: no Unpublish). */
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleAlert, Info, KeyRound, Laptop, Pause, Trash2 } from 'lucide-react';
import { DialogShell } from '../../views/workspace-dialog.js';
import { failureMessage, useImAction, type ImBotFailure, type ImBotSync } from '../index.js';
import { proposedHandle } from './copy.js';

export interface LocalBotRef { id: string; name: string }

/** Why the server refused one bot (R6-X1): shown under that row; the others still publish. */
export function publishFailureText(failure: ImBotFailure, host: string): string {
  return failure.code === 'HANDLE_ALREADY_TAKEN'
    ? `@${failure.handle} is already taken on ${host}. This bot stays local.`
    : `${host} refused to publish this bot${failure.message ? `: ${failure.message}` : ''}. It stays local.`;
}

export function PublishBotsDialog({ host, bots, local, initial = [], onClose }: {
  host: string; bots: ImBotSync[]; local: LocalBotRef[]; initial?: string[]; onClose: () => void;
}) {
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(initial));
  // Per-row refusals from the last publish in this dialog (the adapter's UI-only `failure`).
  const [refused, setRefused] = useState<Record<string, ImBotFailure>>({});
  const publish = useImAction((api, ids: string[]) => api.publishBots(ids));
  const rows = bots.map(bot => ({
    id: bot.local_bot_id,
    name: local.find(l => l.id === bot.local_bot_id)?.name ?? bot.local_bot_id,
    handle: bot.handle,
    failure: refused[bot.local_bot_id] ?? bot.failure ?? null,
  }));
  const retrying = chosen.size > 0 && [...chosen].every(id => rows.find(row => row.id === id)?.failure);
  const toggle = (id: string) => setChosen(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  async function confirm() {
    const ids = [...chosen];
    const result = await publish.call(ids);
    if (!result.ok) return;
    const failed = result.value.bots.filter(bot => ids.includes(bot.local_bot_id) && bot.failure && bot.sync_state === 'unpublished');
    if (failed.length === 0) { onClose(); return; }
    // The others published; keep the refused rows checked with their reason (mock note 5).
    setRefused(Object.fromEntries(failed.map(bot => [bot.local_bot_id, bot.failure!])));
    setChosen(new Set(failed.map(bot => bot.local_bot_id)));
  }
  return createPortal(
    <DialogShell title="Publish bots to company IM" busy={publish.pending} onClose={onClose}>
      <div className="coim-dialog" data-testid="coim-publish-dialog">
        <p className="coim-muted">Choose which existing bots colleagues on {host} can find, DM and @mention. Nothing is published until you confirm.</p>
        <ul className="coim-pick">
          {rows.map(row => {
            const on = chosen.has(row.id);
            return (
              <li key={row.id}>
                <button type="button" role="checkbox" aria-checked={on} className={`coim-pickrow${on ? ' on' : ''}`}
                        onClick={() => toggle(row.id)} disabled={publish.pending} data-testid={`coim-pick-${row.id}`}
                        aria-describedby={row.failure ? `coim-pick-err-${row.id}` : undefined}>
                  <span className="coim-cbx" aria-hidden>{on && <Check />}</span>
                  <span className="av-mono coim-av" aria-hidden>{row.name.charAt(0).toUpperCase()}</span>
                  <b>{row.name}</b>
                  <span className={`coim-handle${row.failure?.code === 'HANDLE_ALREADY_TAKEN' ? ' taken' : ''}`}>
                    @{row.failure?.code === 'HANDLE_ALREADY_TAKEN' ? row.failure.handle : row.handle || proposedHandle(row.name, row.id)}
                  </span>
                </button>
                {row.failure && (
                  <p className="coim-pick-err" role="alert" id={`coim-pick-err-${row.id}`} data-testid={`coim-pick-error-${row.id}`}>
                    <CircleAlert aria-hidden />{publishFailureText(row.failure, host)}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        <div className="coim-note"><Info aria-hidden /><span><b>Published bots are visible to everyone on {host}.</b> Replies run on this Mac; instructions, memory and files stay here. While enrolled, new bots you create publish automatically. A published bot leaves the server only when you delete it or remove this Mac.</span></div>
        {publish.error && <p className="coim-error" role="alert">{failureMessage(publish.error)}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={publish.pending}>Cancel</button>
          <button type="button" className="btn sm primary" disabled={chosen.size === 0 || publish.pending}
                  onClick={() => void confirm()} data-testid="coim-publish-confirm">
            {publish.pending ? 'Publishing…' : retrying ? 'Retry'
              : `Publish ${chosen.size || ''} bot${chosen.size === 1 ? '' : 's'}`.replace('  ', ' ')}
          </button>
        </div>
      </div>
    </DialogShell>,
    document.body,
  );
}

export function RemoveMacDialog({ host, published, onClose }: { host: string; published: string[]; onClose: () => void }) {
  const remove = useImAction(api => api.unenroll());
  const names = published.length ? published.map(name => `@${proposedHandle(name)}`).join(', ') : 'your published bots';
  async function confirm() {
    const result = await remove.call();
    if (result.ok) onClose();
  }
  return createPortal(
    <DialogShell title="Remove this Mac from company IM?" busy={remove.pending} onClose={onClose}>
      <div className="coim-dialog" data-testid="coim-remove-dialog">
        <ul className="coim-vis tight">
          <li><span className="coim-vis-ic" aria-hidden><Pause /></span><span><b>Your bots stop replying</b> in company rooms right away.</span></li>
          <li><span className="coim-vis-ic" aria-hidden><Trash2 /></span><span>Gian first removes <b>{names}</b> from {host}. Past messages stay, shown as a removed bot.</span></li>
          <li><span className="coim-vis-ic" aria-hidden><KeyRound /></span><span>Then this Mac’s key and company data are cleared. <b>If a bot can’t be removed, nothing is cleared</b> and you can retry.</span></li>
          <li><span className="coim-vis-ic" aria-hidden><Laptop /></span><span>Local IM, your bots, their memory and Remote & Devices stay as they are.</span></li>
        </ul>
        <p className="coim-muted">Your company account isn’t deleted. To revoke this device on the server, ask your admin.</p>
        {remove.error && <p className="coim-error" role="alert">{failureMessage(remove.error)}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={remove.pending}>Cancel</button>
          <button type="button" className="btn sm coim-dangerfill" disabled={remove.pending} onClick={() => void confirm()}
                  data-testid="coim-remove-confirm">{remove.pending ? 'Removing…' : 'Remove this Mac'}</button>
        </div>
      </div>
    </DialogShell>,
    document.body,
  );
}

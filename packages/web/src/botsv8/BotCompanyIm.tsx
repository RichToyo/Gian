/**
 * A bot's company IM state on the Bots side (Rev 6 M5, design-v1
 * `4-bots-sessions-workbench--co-*`): the header chip, the Gear sheet's
 * Company IM section, the "Removal failed" rows for deleted bots in the
 * Bots sidebar, and the one Delete-bot confirmation every entry point uses.
 *
 * Reads only through the company IM adapter (`useImStatus`, `useImBots`) and
 * acts only with the existing S5 calls: publish (a failed publish's Retry)
 * and reconcile (Reconcile and a failed removal's Retry). Nothing renders
 * unless this Mac is enrolled and the bot list loaded, so local bots work
 * the same with company IM off, unenrolled or unreachable. Per-bot failure
 * reasons, handles and names are UI-only fields the Host doesn't send yet
 * (R6.H): when absent, rows fall back to the proposed handle and generic copy.
 */
import { forgetBotLook } from '../identity/looks.js';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Building2, CircleAlert, LoaderCircle, Pause, RefreshCw, Trash2, Archive } from 'lucide-react';
import { deleteBot } from '../bots/bots-client.js';
import { refreshBots } from '../bots/bots-store.js';
import {
  failureMessage, invalidateCompanyIm, useImAction, useImBots, useImStatus,
  type ImBotSync, type ImEnrolledStatus,
} from '../company-im/index.js';
import { hostOf, proposedHandle } from '../company-im/settings/copy.js';
import { PublishBotsDialog } from '../company-im/settings/CompanyImDialogs.js';
import { companyBotName, pruneDeletedBots, rememberDeletedBot } from '../company-im/settings/deleted-bots.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { DialogShell } from '../views/workspace-dialog.js';
import '../company-im/settings/company-im-settings.css';

/** How a bot stands on company IM, from the S5 sync state plus a UI-only failure. */
export type BotCompanyState = 'local' | 'failed' | 'publishing' | 'reconcile' | 'published' | 'removing';

export function botCompanyState(sync: ImBotSync): BotCompanyState {
  switch (sync.sync_state) {
    case 'active': return 'published';
    case 'publishing': return 'publishing';
    case 'ambiguous': case 'unsynced': return 'reconcile';
    case 'pending_offboard': return 'removing';
    default: return sync.failure ? 'failed' : 'local';
  }
}

/** True when deleting the bot also removes it from the server (it is, or may be, published). */
export function mayBeOnServer(sync: ImBotSync | null | undefined): boolean {
  return !!sync && ['active', 'publishing', 'ambiguous', 'unsynced'].includes(sync.sync_state);
}

export interface BotCompanyIm {
  status: ImEnrolledStatus;
  host: string;
  sync: ImBotSync;
  state: BotCompanyState;
  handle: string;
  revoked: boolean;
}

/** The bot's company IM view, or null when not enrolled, not loaded or not listed. */
export function useBotCompanyIm(bot: { id: string; name: string }): BotCompanyIm | null {
  const status = useImStatus().data;
  const enrolled = status?.state === 'enrolled' ? status : null;
  const bots = useImBots(enrolled !== null).data;
  const sync = bots?.bots.find(item => item.local_bot_id === bot.id) ?? null;
  if (!enrolled || !sync) return null;
  return {
    status: enrolled,
    host: hostOf(enrolled.server_url),
    sync,
    state: botCompanyState(sync),
    handle: sync.handle || proposedHandle(bot.name, bot.id),
    revoked: enrolled.connectionState === 'auth_failed',
  };
}

const useReconcile = () => useImAction((api, ids: string[]) => api.reconcileBots(ids));
const usePublish = () => useImAction((api, ids: string[]) => api.publishBots(ids));

/** Header chip beside "Local bot" (mock 1239): `@handle`, amber with Reconcile while unsettled. */
export function BotCompanyChip({ bot }: { bot: { id: string; name: string } }) {
  const co = useBotCompanyIm(bot);
  const reconcile = useReconcile();
  if (!co || co.revoked || !['published', 'reconcile', 'publishing'].includes(co.state)) return null;
  const unsettled = co.state !== 'published';
  const title = co.state === 'published' ? `Published on ${co.host}`
    : co.state === 'publishing' ? `Publishing to ${co.host}…`
    : `Held out of company routing until reconciled with ${co.host}`;
  return (
    <>
      <span className="pill8 b8-co" data-tone={unsettled ? 'needs' : 'kind'} data-state={co.state} title={title} data-testid="bot-co-chip">
        <Building2 aria-hidden />@{co.handle}
      </span>
      {co.state === 'reconcile' && (
        <button type="button" className="btn8 b8-co-act" disabled={reconcile.pending} data-testid="bot-co-reconcile"
                onClick={() => void reconcile.call([bot.id])}>
          <RefreshCw aria-hidden />{reconcile.pending ? 'Reconciling…' : 'Reconcile'}
        </button>
      )}
    </>
  );
}

const GEAR_PILL: Record<Exclude<BotCompanyState, 'removing'>, { tone: string; label: string }> = {
  published: { tone: 'running', label: 'Published' },
  reconcile: { tone: 'needs', label: 'Needs reconcile' },
  publishing: { tone: 'waiting', label: 'Publishing…' },
  failed: { tone: 'failed', label: 'Couldn’t publish · stays local' },
  local: { tone: 'kind', label: 'Local only' },
};

/** The Gear sheet's Company IM section (mock 1167–1175). */
export function GearCompanyIm({ bot, onOpenSettings }: { bot: { id: string; name: string }; onOpenSettings?: () => void }) {
  const co = useBotCompanyIm(bot);
  const reconcile = useReconcile();
  const publish = usePublish();
  const [choosing, setChoosing] = useState(false);
  if (!co || co.state === 'removing') return null;
  const pill = GEAR_PILL[co.state];
  const { host, handle, state } = co;
  const error = reconcile.error ?? publish.error;
  let text: React.ReactNode;
  if (co.revoked) {
    text = <>{host} ended this Mac’s access, so {bot.name} stopped replying in company rooms. Local chats are unaffected.</>;
  } else if (state === 'published') {
    text = <>Colleagues can find, DM and @mention {bot.name}. Its replies run on this Mac; instructions, memory and files stay here.</>;
  } else if (state === 'reconcile') {
    text = <>Publishing didn’t finish, so Gian can’t tell yet whether {host} created <b>@{handle}</b>. Until that’s settled, {bot.name} takes no company messages. Local chats are unaffected.</>;
  } else if (state === 'publishing') {
    text = <>Publishing <b>@{handle}</b> to {host}. {bot.name} takes no company messages until the server confirms.</>;
  } else if (state === 'failed') {
    text = co.sync.failure?.code === 'HANDLE_ALREADY_TAKEN'
      ? <><b>@{co.sync.failure.handle}</b> is already taken on {host}, so {bot.name} wasn’t published and stays local.</>
      : <>{host} refused to publish {bot.name}{co.sync.failure?.code === 'PUBLISH_FAILED' && co.sync.failure.message ? `: ${co.sync.failure.message}` : ''}. It stays local; nothing was published.</>;
  } else {
    text = <>Only you can reach {bot.name}. Publish it so colleagues on {host} can find, DM and @mention it.</>;
  }
  return (
    <section className="card8 cog8" data-state={co.revoked ? 'revoked' : state} data-testid="gear-company-im">
      <h4 className="cap8">Company IM</h4>
      <div className="row8 cog8-head">
        <div className="row8-text">
          <strong className="cog8-who"><Building2 aria-hidden />@{handle}</strong>
          <span>on {host}</span>
        </div>
        <div className="row8-ctl">
          {co.revoked
            ? <span className="pill8" data-tone="failed">Access ended</span>
            : <span className="pill8" data-tone={pill.tone} data-testid="gear-co-pill">{pill.label}</span>}
        </div>
      </div>
      <p className="cog8-text" data-testid="gear-co-text">{text}</p>
      {!co.revoked && state === 'reconcile' && (
        <div className="cog8-act">
          <button type="button" className="btn8 primary8" disabled={reconcile.pending} data-testid="gear-co-reconcile"
                  onClick={() => void reconcile.call([bot.id])}>
            {reconcile.pending ? <LoaderCircle className="spin" aria-hidden /> : <RefreshCw aria-hidden />}Reconcile
          </button>
          <span>Checks the server first. Never publishes twice.</span>
        </div>
      )}
      {!co.revoked && state === 'failed' && (
        <div className="cog8-act">
          <button type="button" className="btn8 primary8" disabled={publish.pending} data-testid="gear-co-retry"
                  onClick={() => void publish.call([bot.id])}>
            {publish.pending ? <LoaderCircle className="spin" aria-hidden /> : <RefreshCw aria-hidden />}Retry
          </button>
          <span>{co.sync.failure?.code === 'HANDLE_ALREADY_TAKEN' ? 'The server picks the handle. Rename the bot first if you want a different one.' : 'Tries to publish again.'}</span>
        </div>
      )}
      {!co.revoked && state === 'local' && (
        <div className="cog8-act">
          <button type="button" className="btn8" data-testid="gear-co-publish" onClick={() => setChoosing(true)}>Publish…</button>
          <span>Nothing is published until you confirm.</span>
        </div>
      )}
      {co.revoked && onOpenSettings && (
        <div className="cog8-act">
          <button type="button" className="btn8" onClick={onOpenSettings}>Open Settings › Company IM</button>
        </div>
      )}
      {error && <p className="coim-error" role="alert">{failureMessage(error)}</p>}
      {choosing && (
        <PublishBotsDialog host={host} bots={[co.sync]} local={[{ id: bot.id, name: bot.name }]} initial={[bot.id]}
                           onClose={() => setChoosing(false)} />
      )}
    </section>
  );
}

/**
 * Deleted bots the server hasn't confirmed removing (R6-D8, mock
 * `co-offboard-failed`): one "Removal failed" row each, in the Bots group,
 * with Retry. The same rows are listed in Settings › Company IM.
 */
export function BotRemovalRows({ localIds }: { localIds: readonly string[] }) {
  const t = useT();
  const status = useImStatus().data;
  const enrolled = status?.state === 'enrolled' && status.connectionState !== 'auth_failed';
  const bots = useImBots(enrolled).data;
  const reconcile = useReconcile();
  const localKey = localIds.join('\n');
  const pending = useMemo(() => (bots?.bots ?? [])
    .filter(item => item.sync_state === 'pending_offboard' && !localKey.split('\n').includes(item.local_bot_id)), [bots, localKey]);
  useEffect(() => { if (bots) pruneDeletedBots(bots.bots.map(item => item.local_bot_id)); }, [bots]);
  if (!enrolled || pending.length === 0) return null;
  const host = hostOf(status.server_url);
  return (
    <>
      {pending.map(item => {
        const name = companyBotName(item.local_bot_id, item.display_name, undefined);
        return (
          <div key={item.local_bot_id} className="b8-row b8-gone" data-testid={`bots8-removal:${item.local_bot_id}`}
               title={`Deleted here and stopped replying, but ${host} hasn’t confirmed its removal. Gian retries with backoff and after reconnect.`}>
            <span className="b8-av"><span className="b8-gone-av" aria-hidden>{name.charAt(0).toUpperCase()}</span></span>
            <span className="b8-main">
              <span className="b8-gone-line">
                <span className="b8-title">{name}</span>
                <span className="pill8" data-tone="failed">{t('bots8.removal.failed')}</span>
              </span>
              <span className="b8-gone-line">
                <span className="b8-sub">{t('bots8.removal.sub')}</span>
                <button type="button" className="link8" disabled={reconcile.pending} data-testid={`bots8-removal:${item.local_bot_id}:retry`}
                        onClick={() => void reconcile.call([item.local_bot_id])}>
                  <RefreshCw aria-hidden />{t('bots8.removal.retry')}
                </button>
              </span>
            </span>
          </div>
        );
      })}
    </>
  );
}

// ---- Delete bot: one confirmation for every entry point (R6-S14, mock 1189–1199) ----

interface DeleteRequest { bot: { id: string; name: string }; resolve: (result: { ok: boolean; published: boolean }) => void }
let request: DeleteRequest | null = null;
const listeners = new Set<() => void>();
function setRequest(next: DeleteRequest | null) { request = next; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** Ask to delete a bot. Resolves `ok: false` on Cancel; `published` when the server removal applies. */
export function confirmBotDelete(bot: { id: string; name: string }): Promise<{ ok: boolean; published: boolean }> {
  request?.resolve({ ok: false, published: false });
  return new Promise(resolve => setRequest({ bot, resolve }));
}

/**
 * Confirm, delete locally, then refresh. For a published bot the Host stops
 * it before offboarding (R6.H); the bot list is refetched so a failed
 * removal shows up as a "Removal failed" row.
 */
export async function deleteBotWithConfirm(bot: { id: string; name: string }, onDeleted?: () => void): Promise<boolean> {
  const answer = await confirmBotDelete(bot);
  if (!answer.ok) return false;
  if (answer.published) rememberDeletedBot(bot.id, bot.name);
  try {
    await deleteBot(bot.id);
    forgetBotLook(bot.id);
  } catch (err) {
    toast({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    return false;
  }
  onDeleted?.();
  invalidateCompanyIm();
  await refreshBots().catch(() => undefined);
  return true;
}

/** Mount once (App): renders the pending Delete-bot confirmation. */
export function BotDeleteHost() {
  const current = useSyncExternalStore(subscribe, () => request, () => null);
  if (!current) return null;
  return <BotDeleteDialog key={current.bot.id} request={current} />;
}

function BotDeleteDialog({ request: current }: { request: DeleteRequest }) {
  const t = useT();
  const { bot } = current;
  const co = useBotCompanyIm(bot);
  const published = mayBeOnServer(co?.sync);
  const close = (ok: boolean) => { setRequest(null); current.resolve({ ok, published: ok && published }); };
  const title = t('bot.delete.title').replace('{name}', bot.name);
  return createPortal(
    <DialogShell title={title} busy={false} onClose={() => close(false)}>
      <div className="coim-dialog" data-testid="bot-delete-dialog" data-published={published ? 'true' : 'false'}>
        {published && co ? (
          <ul className="coim-vis tight">
            <li><span className="coim-vis-ic" aria-hidden><Pause /></span>
              <span><b>{bot.name} stops right away.</b> Queued and running turns are cancelled, and it replies nowhere, company IM included.</span></li>
            <li><span className="coim-vis-ic" aria-hidden><Trash2 /></span>
              <span>Then Gian removes <b>@{co.handle}</b> from {co.host}. Its past messages stay, shown as a removed bot.</span></li>
            <li><span className="coim-vis-ic" aria-hidden><RefreshCw /></span>
              <span>If the server can’t be reached, {bot.name} is still deleted here. Gian keeps the removal and retries it; Bots shows it until it’s done.</span></li>
            <li><span className="coim-vis-ic" aria-hidden><Archive /></span><span>{t('bot.delete.message')}</span></li>
          </ul>
        ) : (
          <p className="coim-muted" data-testid="bot-delete-message"><CircleAlert aria-hidden className="b8-del-ic" />{t('bot.delete.message')}</p>
        )}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={() => close(false)} data-testid="bot-delete-cancel">{t('common.cancel')}</button>
          <button type="button" className="btn sm coim-dangerfill" onClick={() => close(true)} data-testid="bot-delete-confirm">
            {t('bot.delete.confirm')}
          </button>
        </div>
      </div>
    </DialogShell>,
    document.body,
  );
}

/**
 * The one Delete-bot confirmation every entry point uses (R6-S14): the bot
 * page's menu, the Bots sidebar and the Gear sheet all call
 * `deleteBotWithConfirm`, and App mounts `BotDeleteHost` once.
 *
 * v0.8.4 removed Company IM: this file no longer reads company IM state, so
 * the dialog always shows the local message (it used to add the server
 * removal steps for a published bot). Deleting a bot never touches a
 * company server from the app.
 */
import { forgetBotLook } from '../identity/looks.js';
import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert } from 'lucide-react';
import { deleteBot } from '../bots/bots-client.js';
import { refreshBots } from '../bots/bots-store.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { DialogShell } from '../views/workspace-dialog.js';

interface DeleteRequest { bot: { id: string; name: string }; resolve: (result: { ok: boolean }) => void }
let request: DeleteRequest | null = null;
const listeners = new Set<() => void>();
function setRequest(next: DeleteRequest | null) { request = next; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** Ask to delete a bot. Resolves `ok: false` on Cancel. */
export function confirmBotDelete(bot: { id: string; name: string }): Promise<{ ok: boolean }> {
  request?.resolve({ ok: false });
  return new Promise(resolve => setRequest({ bot, resolve }));
}

/** Confirm, delete locally, then refresh the bot list. */
export async function deleteBotWithConfirm(bot: { id: string; name: string }, onDeleted?: () => void): Promise<boolean> {
  const answer = await confirmBotDelete(bot);
  if (!answer.ok) return false;
  try {
    await deleteBot(bot.id);
    forgetBotLook(bot.id);
  } catch (err) {
    toast({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    return false;
  }
  onDeleted?.();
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
  const close = (ok: boolean) => { setRequest(null); current.resolve({ ok }); };
  const title = t('bot.delete.title').replace('{name}', bot.name);
  return createPortal(
    <DialogShell title={title} busy={false} onClose={() => close(false)}>
      <div className="b8-del-dialog" data-testid="bot-delete-dialog">
        <p className="b8-del-message" data-testid="bot-delete-message"><CircleAlert aria-hidden className="b8-del-ic" />{t('bot.delete.message')}</p>
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={() => close(false)} data-testid="bot-delete-cancel">{t('common.cancel')}</button>
          <button type="button" className="btn sm b8-del-confirm" onClick={() => close(true)} data-testid="bot-delete-confirm">
            {t('bot.delete.confirm')}
          </button>
        </div>
      </div>
    </DialogShell>,
    document.body,
  );
}

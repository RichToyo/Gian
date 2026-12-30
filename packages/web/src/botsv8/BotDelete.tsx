/**
 * The one Delete-bot confirmation every entry point uses (R6-S14): the bot
 * page's menu, the Bots sidebar and the Gear sheet all call
 * `deleteBotWithConfirm`, and App mounts `BotDeleteHost` once.
 *
 * v0.8.4 removed Company IM: this file no longer reads company IM state, so
 * the dialog always shows the local message (it used to add the server
 * removal steps for a published bot). Deleting a bot never touches a
 * company server from the app.
 *
 * v0.8.6: a bot with an app of its own in Slack has a box for that app, on a
 * Host that can delete it. The box starts empty each time. The bot goes first:
 * when Slack then refuses, the bot is deleted all the same, and Settings › Slack
 * Bridge has its app for another try.
 */
import { useState, useSyncExternalStore } from 'react';
import { deleteBot } from '../bots/bots-client.js';
import { refreshBots } from '../bots/bots-store.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { forgetBotLook } from '../identity/looks.js';
import { slackBridgeApp } from '../settings/slack-bridge/app-bridge.js';
import { fmt, type Translate } from '../settings/slack-bridge/copy.js';
import { useFreshSlackWatch, readSlackWatch } from '../settings/slack-bridge/slack-watch.js';
import { slackWhy } from '../settings/slack-bridge/slack-words.js';
import { canManageApps, managesSlack, ownSlackApp } from '../settings/slack-bridge/status-model.js';
import { Button, Checkbox, Dialog } from '../ui/index.js';

/** `app`: its own app in Slack; `withApp`: that goes, too. */
interface Answer { ok: boolean; app?: string | null; withApp?: boolean; t?: Translate }
interface DeleteRequest { bot: { id: string; name: string }; resolve: (result: Answer) => void }
let request: DeleteRequest | null = null;
const listeners = new Set<() => void>();
function setRequest(next: DeleteRequest | null) { request = next; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** Ask to delete a bot. Resolves `ok: false` on Cancel. */
export function confirmBotDelete(bot: { id: string; name: string }): Promise<Answer> {
  request?.resolve({ ok: false });
  return new Promise(resolve => setRequest({ bot, resolve }));
}

/** Confirm, delete locally, then refresh the bot list. */
export async function deleteBotWithConfirm(bot: { id: string; name: string }, onDeleted?: () => void): Promise<boolean> {
  const answer = await confirmBotDelete(bot);
  if (!answer.ok) return false;
  try {
    const { slackWarning } = await deleteBot(bot.id, !!answer.withApp);
    forgetBotLook(bot.id);
    if (answer.t && answer.app) tellDeleted(answer.t, bot.name, answer.app, !!answer.withApp, slackWarning);
  } catch (err) {
    toast({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    return false;
  }
  onDeleted?.();
  if (answer.app) void readSlackWatch();
  await refreshBots().catch(() => undefined);
  return true;
}

/** It is deleted here either way; this is what became of its app in Slack. */
function tellDeleted(t: Translate, name: string, app: string, withApp: boolean, refused: string | undefined): void {
  if (!refused) {
    toast({ kind: 'success', message: fmt(t, withApp ? 'bot.delete.slack.gone' : 'bot.delete.slack.stays', { name, app }) });
    return;
  }
  const open = slackBridgeApp().openSetup;
  toast({
    kind: 'warning', duration: 0,
    title: fmt(t, withApp ? 'bot.delete.slack.refused' : 'bot.delete.slack.linked', { name, app }),
    message: `${slackWhy(t, refused)} ${t(withApp ? 'bot.delete.slack.refused.todo' : 'bot.delete.slack.linked.todo')}`,
    ...(open ? { action: { label: t('bot.delete.slack.open'), run: () => open() } } : {}),
  });
}

/** Mount once (App): renders the pending Delete-bot confirmation. */
export function BotDeleteHost() {
  const current = useSyncExternalStore(subscribe, () => request, () => null);
  if (!current) return null;
  return <BotDeleteDialog key={current.bot.id} request={current} />;
}

function BotDeleteDialog({ request: current }: { request: DeleteRequest }) {
  const t = useT() as Translate;
  const { bot } = current;
  const watch = useFreshSlackWatch(bot.id);
  const status = watch.kind === 'ready' && managesSlack(watch.status) ? watch.status : null;
  const app = status && ownSlackApp(status, bot.id);
  const canDelete = !!status && canManageApps(status);
  const [ticked, setTicked] = useState(false);
  const withApp = !!app && canDelete && ticked;
  const close = (ok: boolean) => { setRequest(null); current.resolve(ok ? { ok, app, withApp, t } : { ok }); };
  const title = t('bot.delete.title').replace('{name}', bot.name);
  return (
    <Dialog
      size="sm"
      role="alertdialog"
      title={title}
      description={<span data-testid="bot-delete-message">{t('bot.delete.message')}</span>}
      onClose={() => close(false)}
      data-testid="bot-delete-dialog"
      footer={(
        <>
          <Button onClick={() => close(false)} data-testid="bot-delete-cancel">{t('common.cancel')}</Button>
          <Button variant="danger" onClick={() => close(true)} data-testid="bot-delete-confirm">
            {t(withApp ? 'bot.delete.confirmWithApp' : 'bot.delete.confirm')}
          </Button>
        </>
      )}
    >
      {app && (
        <Checkbox checked={withApp} disabled={!canDelete} onCheckedChange={setTicked} data-testid="bot-delete-slack-app"
                  help={t(canDelete ? 'bot.delete.slack.help' : 'bot.delete.slack.needPair')}>
          {fmt(t, 'bot.delete.slack.box', { app })}
        </Checkbox>
      )}
    </Dialog>
  );
}

/**
 * 0.8.3 Slack app management on Settings › Slack Bridge
 * (docs/releases/0.8.3/slack-bridge-contract.md, Desktop flow and HTTP):
 *
 * - `UpdateAppDialog`: warns that Update REPLACES the app's manifest in
 *   Slack, custom features included, before `POST /apps/update`. A Host with
 *   onboarding adds what is missing and keeps the rest, and the dialog says so.
 *   It serves a bot's app and the app of the whole workspace.
 * - `DeleteAppDialog`: deletes the Slack app itself (`POST /apps/delete`)
 *   only after the owner types the exact app ID. The local binding stays;
 *   the dialog says how to unbind. Never used for a local disconnect.
 * - `AppCreatedPanel`: after create or update, the returned status with
 *   Install in Slack (`installUrl`) and Generate app token (`appTokenUrl`)
 *   links, then the existing bind + verify step (Connect…). Opening a link is
 *   not verification.
 * - `StopRelayDialog`: the short confirm before `DELETE /channels/{id}`.
 */
import { useState } from 'react';
import { ExternalLink, Plug, X } from 'lucide-react';
import type { SlackAppDiff, SlackBridgeAppResult, SlackBridgeBot } from '../../api.js';
import {
  deleteSlackBridgeBotApp,
  unbindSlackBridgeBot,
  unmapSlackBridgeChannel,
  type SlackBridgeDispatch,
} from '../../operations/slack-bridge.js';
import { Alert, Button, ButtonLink, Dialog, Field, IconButton, Input } from '../../ui/index.js';
import { toast } from '../../feedback.js';
import { errorText, fmt, type Translate } from './copy.js';
import { addedGroups, CopyPrompt } from './onboarding.js';
import { Note } from './parts.js';
import { botName, slackLink } from './status-model.js';

/** What the page remembers about a bot's app after create or update (the
 *  Host's answer; no secret). It lives only while the page is open. */
export interface CreatedApp extends SlackBridgeAppResult {
  action: 'create' | 'update';
}

export function UpdateAppDialog({ t, title, appId, update, onClose, onDone, adds = false, diff, after }: {
  t: Translate;
  title: string;
  appId: string;
  update: () => Promise<SlackBridgeAppResult>;
  onClose: () => void;
  onDone: (result: SlackBridgeAppResult) => void;
  /** This Host keeps what the app has, and adds what it lacks. */
  adds?: boolean;
  /** What it lacks, when somebody has looked. */
  diff?: SlackAppDiff | undefined;
  /** What has to be done in Slack then. */
  after?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    update().then(
      result => onDone(result),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'apps')); },
    );
  };
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={title}
      onClose={onClose}
      busy={busy}
      hideClose
      error={failure}
      errorTestId="sb-app-update-error"
      data-testid="sb-app-update-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-app-update-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" busy={busy} onClick={confirm} data-testid="sb-app-update-confirm">
            {t(busy ? 'slackBridge.appUpdate.busy' : adds ? 'slackBridge.appUpdate.adds' : 'slackBridge.appUpdate.confirm')}
          </Button>
        </>
      )}
    >
      {adds ? <p data-testid="sb-app-update-adds">{fmt(t, 'slackBridge.appUpdate.addsBody', { app: appId })}</p> : (
        <Note tone="warn" title={t('slackBridge.appUpdate.warnTitle')} testId="sb-app-update-warning">
          <span>{fmt(t, 'slackBridge.appUpdate.warnBody', { app: appId })}</span>
        </Note>
      )}
      {adds && diff && <AppAdds t={t} diff={diff} />}
      <p className="slb-quiet">{after ?? t('slackBridge.appUpdate.after')}</p>
    </Dialog>
  );
}

/** What the update adds, in words, with Slack's own names behind them. */
export function AppAdds({ t, diff }: { t: Translate; diff: SlackAppDiff }) {
  return (
    <div className="slb-adds" data-testid="sb-app-adds">
      {addedGroups(t, diff).map(group => (
        <div key={group.id} data-group={group.id}>
          <p>{group.title}</p>
          <ul>{group.items.map(item => <li key={item.name ?? item.words}>{item.words}{item.name && <> <span className="mono">{item.name}</span></>}</li>)}</ul>
        </div>
      ))}
    </div>
  );
}

export function DeleteAppDialog({ t, bot, appId, dispatch, onClose, onDone }: {
  t: Translate;
  bot: SlackBridgeBot;
  appId: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onDone: (result: SlackBridgeAppResult) => void;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const name = botName(bot);
  // The exact ID: no trimming, no case folding.
  const matches = typed === appId;
  const confirm = () => {
    if (!matches || busy) return;
    setBusy(true);
    setFailure(null);
    deleteSlackBridgeBotApp(dispatch, appId, typed).then(
      result => onDone(result),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'apps')); },
    );
  };
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={fmt(t, 'slackBridge.appDelete.title', { bot: name })}
      onClose={onClose}
      busy={busy}
      hideClose
      description={fmt(t, 'slackBridge.appDelete.body', { app: appId })}
      error={failure}
      errorTestId="sb-app-delete-error"
      data-testid="sb-app-delete-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-app-delete-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" busy={busy} onClick={confirm} disabled={!matches} data-testid="sb-app-delete-confirm">
            {busy ? t('slackBridge.appDelete.busy') : t('slackBridge.appDelete.confirm')}
          </Button>
        </>
      )}
    >
      <p className="slb-quiet" data-testid="sb-app-delete-local">{t('slackBridge.appDelete.local')}</p>
      <Field label={fmt(t, 'slackBridge.appDelete.typeLabel', { app: appId })}>
        <Input
          code
          value={typed}
          placeholder={appId}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={(typed !== '' && !matches) || undefined}
          onChange={event => { setTyped(event.target.value); setFailure(null); }}
          data-testid="sb-app-delete-input"
        />
      </Field>
    </Dialog>
  );
}

/** The app of a bot that is deleted in Gian already (v0.8.6): Slack refused it
 *  the first time. Asked for once more, with its own Yes. */
export function DeleteLeftAppDialog({ t, bot, dispatch, onClose, onDone }: {
  t: Translate;
  bot: SlackBridgeBot;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const app = bot.slackAppId ?? '';
  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    unbindSlackBridgeBot(dispatch, bot.botId, true).then(
      () => onDone(),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'apps')); },
    );
  };
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={fmt(t, 'slackBridge.left.title', { app })}
      description={fmt(t, 'slackBridge.left.body', { name: botName(bot) })}
      busy={busy}
      onClose={onClose}
      hideClose
      error={failure}
      errorTestId="sb-left-error"
      data-testid="sb-left-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-left-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" busy={busy} onClick={confirm} data-testid="sb-left-confirm">{t('slackBridge.left.confirm')}</Button>
        </>
      )}
    />
  );
}

export function StopRelayDialog({ t, gianConvId, name, dispatch, onClose, onDone }: {
  t: Translate;
  gianConvId: string;
  name: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    unmapSlackBridgeChannel(dispatch, gianConvId).then(
      () => onDone(),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'channel')); },
    );
  };
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={fmt(t, 'slackBridge.stop.title', { channel: name })}
      description={t('slackBridge.stop.body')}
      onClose={onClose}
      busy={busy}
      hideClose
      error={failure}
      errorTestId="sb-stop-error"
      data-testid="sb-stop-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-stop-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" busy={busy} onClick={confirm} data-testid="sb-stop-confirm">
            {t('slackBridge.stop.confirm')}
          </Button>
        </>
      )}
    />
  );
}

/** A link that looks like a small secondary button and opens in the browser. */
export function SlackLinkButton({ href, children, testId }: { href: string; children: string; testId: string }) {
  return (
    <ButtonLink size="sm" icon={<ExternalLink />} href={href} target="_blank" rel="noopener noreferrer" data-testid={testId}>
      {children}
    </ButtonLink>
  );
}

/** Under a bot row after Create Slack app or Update app. */
export function AppCreatedPanel({ t, bot, app, bound, onConnect, onDismiss, onDelete, onboarding = false }: {
  t: Translate;
  bot: SlackBridgeBot;
  app: CreatedApp;
  /** The bot already has tokens saved (after an update). */
  bound: boolean;
  onConnect: () => void;
  onDismiss: () => void;
  /** An unbound bot's new app can be deleted from here. */
  onDelete?: () => void;
  /** The bot can do the rest itself. */
  onboarding?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const install = slackLink(app.oauthUrl ?? app.installUrl);
  const appToken = slackLink(app.appTokenUrl);
  const name = botName(bot);
  const title = app.action === 'create'
    ? fmt(t, 'slackBridge.appCreated.titleCreated', { app: app.appId })
    : fmt(t, 'slackBridge.appCreated.titleUpdated', { app: app.appId });
  return (
    <Alert
      small
      tone="neutral"
      icon={null}
      title={title}
      className="slb-note"
      data-testid={`sb-app-created-${bot.botId}`}
      data-status={app.status}
      action={<IconButton size="sm" label={t('slackBridge.common.dismiss')} icon={<X />} onClick={onDismiss} />}
    >
        <span>{t(app.status === 'install_required' ? 'slackBridge.appCreated.installRequired' : 'slackBridge.appCreated.statusOther')}</span>
        <ol className="slb-app-steps">
          <li>
            <span>{t(app.action === 'create' ? 'slackBridge.appCreated.step1' : 'slackBridge.appCreated.step1Update')}</span>
            {install && <SlackLinkButton href={install} testId={`sb-app-install-${bot.botId}`}>{t('slackBridge.appCreated.install')}</SlackLinkButton>}
          </li>
          <li>
            <span>{t('slackBridge.appCreated.step2Before')}<span className="mono">connections:write</span>{t('slackBridge.appCreated.step2After')}</span>
            {appToken && <SlackLinkButton href={appToken} testId={`sb-app-token-link-${bot.botId}`}>{t('slackBridge.appCreated.appToken')}</SlackLinkButton>}
          </li>
          <li>
            <span>{fmt(t, bound ? 'slackBridge.appCreated.step3Bound' : 'slackBridge.appCreated.step3', { bot: name })}</span>
            <Button size="sm" variant="primary" icon={<Plug />} onClick={onConnect} data-testid={`sb-app-connect-${bot.botId}`}>
              {t(bound ? 'slackBridge.menu.replace' : 'slackBridge.action.connect')}
            </Button>
          </li>
        </ol>
        {onboarding && !bound && (
          <div className="slb-or" aria-live="polite">
            <span>{fmt(t, copied ? 'slackBridge.setUp.bot.next' : 'slackBridge.appCreated.orBot', { bot: name })}</span>
            <CopyPrompt t={t} bot={bot} appId={app.appId} onCopied={() => setCopied(true)} onError={message => toast({ kind: 'error', message })} />
          </div>
        )}
        <span className="slb-quiet">{t('slackBridge.appCreated.notVerified')}</span>
        {onDelete && (
          <span>
            <Button size="sm" variant="danger-soft" onClick={onDelete} data-testid={`sb-app-created-delete-${bot.botId}`}>
              {t('slackBridge.menu.deleteApp')}
            </Button>
          </span>
        )}
    </Alert>
  );
}

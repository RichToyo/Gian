/**
 * 0.8.3 Slack app management on Settings › Slack Bridge
 * (docs/releases/0.8.3/slack-bridge-contract.md, Desktop flow and HTTP):
 *
 * - `UpdateAppDialog`: warns that Update REPLACES the app's manifest in
 *   Slack, custom features included, before `POST /apps/update`.
 * - `DeleteAppDialog`: deletes the Slack app itself (`POST /apps/delete`)
 *   only after the owner types the exact app ID. The local binding stays;
 *   the dialog says how to unbind. Never used for a local disconnect.
 * - `AppCreatedPanel`: after create or update, the returned status with
 *   Install in Slack (`installUrl`) and Generate app token (`appTokenUrl`)
 *   links, then the existing bind + verify step (Connect…). Opening a link is
 *   not verification.
 * - `StopRelayDialog`: the short confirm before `DELETE /channels/{id}`.
 */
import { useId, useState } from 'react';
import { ExternalLink, Plug, X } from 'lucide-react';
import type { SlackBridgeAppResult, SlackBridgeBot } from '../../api.js';
import {
  deleteSlackBridgeBotApp,
  unmapSlackBridgeChannel,
  updateSlackBridgeBotApp,
  type SlackBridgeDispatch,
} from '../../operations/slack-bridge.js';
import { Button, Dialog, IconButton, cx } from '../../ui/index.js';
import { errorText, fmt, type Translate } from './copy.js';
import { Note, Spinner } from './parts.js';
import { botName, slackLink } from './status-model.js';

/** What the page remembers about a bot's app after create or update (the
 *  Host's answer; no secret). It lives only while the page is open. */
export interface CreatedApp extends SlackBridgeAppResult {
  action: 'create' | 'update';
}

export function UpdateAppDialog({ t, bot, appId, dispatch, onClose, onDone }: {
  t: Translate;
  bot: SlackBridgeBot;
  appId: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onDone: (result: SlackBridgeAppResult) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const name = botName(bot);
  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    updateSlackBridgeBotApp(dispatch, bot.botId, appId).then(
      result => onDone(result),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'apps')); },
    );
  };
  const close = () => { if (!busy) onClose(); };
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={fmt(t, 'slackBridge.appUpdate.title', { bot: name })}
      onClose={close}
      hideClose
      data-testid="sb-app-update-dialog"
      aria-busy={busy || undefined}
      footer={(
        <>
          <Button onClick={close} disabled={busy} data-autofocus="" data-testid="sb-app-update-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" onClick={confirm} disabled={busy} data-testid="sb-app-update-confirm">
            {busy ? <><Spinner inverse />{t('slackBridge.appUpdate.busy')}</> : t('slackBridge.appUpdate.confirm')}
          </Button>
        </>
      )}
    >
      <div className="slb-dialog-body">
        <Note tone="warn" title={t('slackBridge.appUpdate.warnTitle')} testId="sb-app-update-warning">
          <span>{fmt(t, 'slackBridge.appUpdate.warnBody', { app: appId })}</span>
        </Note>
        <p className="slb-quiet">{t('slackBridge.appUpdate.after')}</p>
        {failure && <Note tone="err" alert title={failure} testId="sb-app-update-error" />}
      </div>
    </Dialog>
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
  const inputId = useId();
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
  const close = () => { if (!busy) onClose(); };
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={fmt(t, 'slackBridge.appDelete.title', { bot: name })}
      onClose={close}
      hideClose
      dismissOnScrim={false}
      data-testid="sb-app-delete-dialog"
      aria-busy={busy || undefined}
      footer={(
        <>
          <Button onClick={close} disabled={busy} data-autofocus="" data-testid="sb-app-delete-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" onClick={confirm} disabled={!matches || busy} data-testid="sb-app-delete-confirm">
            {busy ? <><Spinner inverse />{t('slackBridge.appDelete.busy')}</> : t('slackBridge.appDelete.confirm')}
          </Button>
        </>
      )}
    >
      <div className="slb-dialog-body">
        <p className="slb-dialog-text">{fmt(t, 'slackBridge.appDelete.body', { app: appId })}</p>
        <p className="slb-quiet" data-testid="sb-app-delete-local">{t('slackBridge.appDelete.local')}</p>
        <div className="slb-field">
          <label className="slb-field-label" htmlFor={inputId}>{fmt(t, 'slackBridge.appDelete.typeLabel', { app: appId })}</label>
          <span className={cx('slb-input-wrap', typed !== '' && !matches && 'is-invalid')}>
            <input
              id={inputId}
              className="slb-input slb-mono"
              value={typed}
              placeholder={appId}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              aria-invalid={typed !== '' && !matches ? true : undefined}
              onChange={event => { setTyped(event.target.value); setFailure(null); }}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); confirm(); } }}
              data-testid="sb-app-delete-input"
            />
          </span>
        </div>
        {failure && <Note tone="err" alert title={failure} testId="sb-app-delete-error" />}
      </div>
    </Dialog>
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
  const close = () => { if (!busy) onClose(); };
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={fmt(t, 'slackBridge.stop.title', { channel: name })}
      description={t('slackBridge.stop.body')}
      onClose={close}
      hideClose
      data-testid="sb-stop-dialog"
      aria-busy={busy || undefined}
      footer={(
        <>
          <Button onClick={close} disabled={busy} data-autofocus="" data-testid="sb-stop-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" onClick={confirm} disabled={busy} data-testid="sb-stop-confirm">
            {busy && <Spinner inverse />}{t('slackBridge.stop.confirm')}
          </Button>
        </>
      )}
    >
      {failure && <Note tone="err" alert title={failure} testId="sb-stop-error" />}
    </Dialog>
  );
}

/** A link that looks like a small secondary button and opens in the browser. */
function SlackLinkButton({ href, children, testId }: { href: string; children: string; testId: string }) {
  return (
    <a className="ui-btn ui-btn-secondary ui-btn-sm slb-link-btn" href={href} target="_blank" rel="noopener noreferrer" data-testid={testId}>
      <span className="ui-btn-icon" aria-hidden><ExternalLink /></span>
      {children}
    </a>
  );
}

/** Under a bot row after Create Slack app or Update app. */
export function AppCreatedPanel({ t, bot, app, bound, onConnect, onDismiss, onDelete }: {
  t: Translate;
  bot: SlackBridgeBot;
  app: CreatedApp;
  /** The bot already has tokens saved (after an update). */
  bound: boolean;
  onConnect: () => void;
  onDismiss: () => void;
  /** An unbound bot's new app can be deleted from here. */
  onDelete?: () => void;
}) {
  const install = slackLink(app.installUrl);
  const appToken = slackLink(app.appTokenUrl);
  const name = botName(bot);
  const title = app.action === 'create'
    ? fmt(t, 'slackBridge.appCreated.titleCreated', { app: app.appId })
    : fmt(t, 'slackBridge.appCreated.titleUpdated', { app: app.appId });
  return (
    <div className="slb-note slb-note-info slb-app-created" role="status" data-testid={`sb-app-created-${bot.botId}`} data-status={app.status}>
      <div className="slb-note-text">
        <strong>{title}</strong>
        <span>{t(app.status === 'install_required' ? 'slackBridge.appCreated.installRequired' : 'slackBridge.appCreated.statusOther')}</span>
        <ol className="slb-app-steps">
          <li>
            <span>{t(app.action === 'create' ? 'slackBridge.appCreated.step1' : 'slackBridge.appCreated.step1Update')}</span>
            {install && <SlackLinkButton href={install} testId={`sb-app-install-${bot.botId}`}>{t('slackBridge.appCreated.install')}</SlackLinkButton>}
          </li>
          <li>
            <span>{t('slackBridge.appCreated.step2Before')}<span className="slb-mono">connections:write</span>{t('slackBridge.appCreated.step2After')}</span>
            {appToken && <SlackLinkButton href={appToken} testId={`sb-app-token-link-${bot.botId}`}>{t('slackBridge.appCreated.appToken')}</SlackLinkButton>}
          </li>
          <li>
            <span>{fmt(t, bound ? 'slackBridge.appCreated.step3Bound' : 'slackBridge.appCreated.step3', { bot: name })}</span>
            <Button size="sm" variant="primary" icon={<Plug />} onClick={onConnect} data-testid={`sb-app-connect-${bot.botId}`}>
              {t(bound ? 'slackBridge.menu.replace' : 'slackBridge.action.connect')}
            </Button>
          </li>
        </ol>
        <span className="slb-quiet-inline">{t('slackBridge.appCreated.notVerified')}</span>
        {onDelete && (
          <span>
            <Button size="sm" variant="ghost" className="slb-danger-text" onClick={onDelete} data-testid={`sb-app-created-delete-${bot.botId}`}>
              {t('slackBridge.menu.deleteApp')}
            </Button>
          </span>
        )}
      </div>
      <IconButton size="sm" className="slb-note-dismiss" label={t('slackBridge.common.dismiss')} icon={<X />} onClick={onDismiss} />
    </div>
  );
}

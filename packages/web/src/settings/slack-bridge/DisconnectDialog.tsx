/**
 * Disconnect a bot from Slack (slack-bridge.md §5): an `alertdialog` with
 * focus on Cancel; Disconnect sends `DELETE /bots/{botId}`.
 */
import { useState } from 'react';
import type { SlackBridgeBot } from '../../api.js';
import { unbindSlackBridgeBot, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { Button, Dialog } from '../../ui/index.js';
import { fmt, type Translate } from './copy.js';
import { Spinner } from './parts.js';
import { botName } from './status-model.js';

export function DisconnectDialog({ t, bot, dispatch, onClose, onDone, onFailed }: {
  t: Translate;
  bot: SlackBridgeBot;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onDone: () => void;
  onFailed: (error: unknown) => void;
}) {
  const [busy, setBusy] = useState(false);
  const name = botName(bot);
  const confirm = () => {
    if (busy) return;
    setBusy(true);
    unbindSlackBridgeBot(dispatch, bot.botId).then(
      () => onDone(),
      (error: unknown) => { setBusy(false); onFailed(error); },
    );
  };
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={fmt(t, 'slackBridge.unbind.title', { bot: name })}
      description={t('slackBridge.unbind.body')}
      onClose={() => { if (!busy) onClose(); }}
      hideClose
      data-testid="sb-unbind-dialog"
      footer={(
        <>
          <Button onClick={onClose} disabled={busy} data-autofocus="" data-testid="sb-unbind-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" onClick={confirm} disabled={busy} data-testid="sb-unbind-confirm">
            {busy && <Spinner inverse />}{t('slackBridge.unbind.confirm')}
          </Button>
        </>
      )}
    />
  );
}

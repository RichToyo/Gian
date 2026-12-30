/**
 * Delete a channel for good (v0.8.6). For one that is in Slack, too, a box asks
 * whether its private channel there is archived; it starts empty each time, and
 * the button says what it does either way. Slack never deletes it: an archived
 * channel keeps its messages.
 */
import { useState } from 'react';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { CHANNEL_GONE, runDeleteChannel } from '../operations/groups.js';
import { fmt } from '../settings/slack-bridge/copy.js';
import { tellSlackRefused } from '../settings/slack-bridge/SlackTroubleNote.js';
import { readSlackWatch } from '../settings/slack-bridge/slack-watch.js';
import { Button, Checkbox, Dialog } from '../ui/index.js';
import { channelErrorText } from './channel-actions.js';

export function DeleteChannelDialog({ channelId, name, mapped, onClose, onDeleted }: {
  channelId: string;
  name: string;
  /** It is in Slack, too. */
  mapped: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const t = useT();
  const [archiveSlack, setArchiveSlack] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { slackWarning } = await runDeleteChannel({ channelId, archiveSlack });
      if (slackWarning) tellSlackRefused(t, fmt(t, archiveSlack ? 'im.channel.deletedNotArchived' : 'im.channel.deletedStillLinked', { name }), slackWarning, archiveSlack ? t('im.channel.deletedNotArchived.todo') : '');
      else toast({ kind: 'success', message: fmt(t, archiveSlack ? 'im.channel.deletedArchived' : mapped ? 'im.channel.deletedOpen' : 'im.channel.deleted', { name }) });
      if (mapped) void readSlackWatch();
      onDeleted();
    } catch (cause) {
      // Somebody was faster: that is what was wanted.
      if (cause instanceof Error && cause.message === CHANNEL_GONE) { onDeleted(); return; }
      setError(channelErrorText(t, cause));
      setBusy(false);
    }
  };
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={fmt(t, 'im.channel.deleteTitle', { name })}
      description={t('im.channel.deleteBody')}
      busy={busy}
      error={error}
      onClose={onClose}
      hideClose
      data-testid="channel-delete-dialog"
      footer={(
        <>
          <Button onClick={onClose} disabled={busy} data-testid="channel-delete-cancel">{t('common.cancel')}</Button>
          <Button variant="danger" busy={busy} onClick={() => { void remove(); }} data-testid="channel-delete-confirm">{t(archiveSlack ? 'im.channel.deleteAndArchive' : 'im.channel.deleteConfirm')}</Button>
        </>
      )}
    >
      {mapped && (
        <Checkbox checked={archiveSlack} disabled={busy} onCheckedChange={setArchiveSlack} help={t('im.channel.archiveSlackHelp')} data-testid="channel-delete-archive-slack">
          {t('im.channel.archiveSlack')}
        </Checkbox>
      )}
    </Dialog>
  );
}

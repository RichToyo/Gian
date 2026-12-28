/**
 * Relay a local channel (slack-bridge.md §2): a small picker over
 * `unmappedLocalChannels[]` (already sorted by the Host), then the Slack
 * channel ID. Adding only changes the page draft; the save bar sends it.
 */
import { useState } from 'react';
import { Hash } from 'lucide-react';
import type { SlackBridgeLocalChannel } from '../../api.js';
import { Button, Dialog, EmptyLine, Field, Input, PickList, PickRow } from '../../ui/index.js';
import type { Translate } from './copy.js';
import { CHANNEL_ID, channelName } from './status-model.js';

export function RelayChannelDialog({ t, channels, onClose, onAdd }: {
  t: Translate;
  channels: SlackBridgeLocalChannel[];
  onClose: () => void;
  onAdd: (channel: SlackBridgeLocalChannel, slackChannelId: string) => void;
}) {
  const [picked, setPicked] = useState<string | null>(channels[0]?.gianConvId ?? null);
  const [slackId, setSlackId] = useState('');
  const [touched, setTouched] = useState(false);
  const trimmed = slackId.trim();
  const idValid = CHANNEL_ID.test(trimmed);
  const channel = channels.find(item => item.gianConvId === picked) ?? null;
  const canAdd = channel !== null && idValid;
  const add = () => { if (canAdd && channel) onAdd(channel, trimmed); };

  const none = channels.length === 0;
  const wrong = touched && trimmed !== '' && !idValid;
  return (
    <Dialog
      title={t('slackBridge.channels.pickerTitle')}
      description={!none && t('slackBridge.channels.pickerBody')}
      onClose={onClose}
      onSubmit={add}
      data-testid="sb-relay-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-relay-cancel">{t('slackBridge.common.cancel')}</Button>
          {!none && <Button variant="primary" type="submit" disabled={!canAdd} data-testid="sb-relay-add">{t('slackBridge.channels.pickerAdd')}</Button>}
        </>
      )}
    >
      {none ? <EmptyLine data-testid="sb-relay-empty">{t('slackBridge.channels.pickerEmpty')}</EmptyLine> : (
        <>
          <Field group label={t('slackBridge.channels.pickerLocal')}>
            <PickList role="radiogroup" aria-label={t('slackBridge.channels.pickerLocal')}>
              {channels.map(item => (
                <PickRow
                  key={item.gianConvId}
                  role="radio"
                  aria-checked={item.gianConvId === picked}
                  aria-pressed={undefined}
                  picked={item.gianConvId === picked}
                  icon={<Hash />}
                  name={channelName(item)}
                  onClick={() => setPicked(item.gianConvId)}
                  data-testid={`sb-relay-pick-${item.gianConvId}`}
                />
              ))}
            </PickList>
          </Field>
          <Field label={t('slackBridge.channels.slackId')} error={wrong && t('slackBridge.channels.slackIdInvalid')}>
            <Input
              code
              data-autofocus
              value={slackId}
              placeholder="C0EXAMPLE01"
              autoComplete="off"
              spellCheck={false}
              onChange={event => setSlackId(event.target.value)}
              onBlur={() => setTouched(true)}
              data-testid="sb-relay-slack-id"
            />
          </Field>
        </>
      )}
    </Dialog>
  );
}

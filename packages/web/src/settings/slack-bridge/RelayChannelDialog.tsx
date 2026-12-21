/**
 * Relay a local channel (slack-bridge.md §2): a small picker over
 * `unmappedLocalChannels[]` (already sorted by the Host), then the Slack
 * channel ID. Adding only changes the page draft; the save bar sends it.
 */
import { useId, useState } from 'react';
import { Hash } from 'lucide-react';
import type { SlackBridgeLocalChannel } from '../../api.js';
import { Button, Dialog, cx } from '../../ui/index.js';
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
  const idField = useId();
  const listLabel = useId();
  const trimmed = slackId.trim();
  const idValid = CHANNEL_ID.test(trimmed);
  const channel = channels.find(item => item.gianConvId === picked) ?? null;
  const canAdd = channel !== null && idValid;
  const add = () => { if (canAdd && channel) onAdd(channel, trimmed); };

  return (
    <Dialog
      open
      size="sm"
      title={t('slackBridge.channels.pickerTitle')}
      onClose={onClose}
      hideClose
      data-testid="sb-relay-dialog"
      footer={channels.length === 0 ? (
        <Button onClick={onClose} data-testid="sb-relay-cancel">{t('slackBridge.common.cancel')}</Button>
      ) : (
        <>
          <Button onClick={onClose} data-testid="sb-relay-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" onClick={add} disabled={!canAdd} data-testid="sb-relay-add">{t('slackBridge.channels.pickerAdd')}</Button>
        </>
      )}
    >
      {channels.length === 0 ? (
        <p className="slb-dialog-text" data-testid="sb-relay-empty">{t('slackBridge.channels.pickerEmpty')}</p>
      ) : (
        <div className="slb-dialog-body">
          <p className="slb-dialog-text">{t('slackBridge.channels.pickerBody')}</p>
          <span className="slb-field-label" id={listLabel}>{t('slackBridge.channels.pickerLocal')}</span>
          <div className="slb-picker" role="radiogroup" aria-labelledby={listLabel}>
            {channels.map(item => (
              <button
                key={item.gianConvId}
                type="button"
                role="radio"
                aria-checked={item.gianConvId === picked}
                className={cx('slb-picker-item', item.gianConvId === picked && 'is-on')}
                onClick={() => setPicked(item.gianConvId)}
                data-testid={`sb-relay-pick-${item.gianConvId}`}
              >
                <Hash aria-hidden />{channelName(item)}
              </button>
            ))}
          </div>
          <div className="slb-field">
            <label className="slb-field-label" htmlFor={idField}>{t('slackBridge.channels.slackId')}</label>
            <span className={cx('slb-input-wrap', touched && trimmed !== '' && !idValid && 'is-invalid')}>
              <input
                id={idField}
                className="slb-input slb-mono"
                value={slackId}
                placeholder="C0EXAMPLE01"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={touched && trimmed !== '' && !idValid ? true : undefined}
                aria-describedby={touched && trimmed !== "" && !idValid ? `${idField}-hint` : undefined}
                onChange={event => setSlackId(event.target.value)}
                onBlur={() => setTouched(true)}
                onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(); } }}
                data-testid="sb-relay-slack-id"
              />
            </span>
            {touched && trimmed !== '' && !idValid && (
              <span id={`${idField}-hint`} className="slb-field-hint is-error">{t('slackBridge.channels.slackIdInvalid')}</span>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

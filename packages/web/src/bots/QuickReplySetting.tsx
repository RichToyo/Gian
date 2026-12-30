/**
 * Settings › Chat: whether bots send a quick first reply (v0.8.6), for all
 * bots without a choice of their own. Off is the default, and nothing but this
 * switch changes it. A Host without the setting, or one that isn't started
 * for it, shows nothing; is it on there all the same, the switch says that
 * nothing comes of it and can turn it off.
 */
import { useState } from 'react';
import { useT } from '../i18n/index.js';
import { runSetFirstReplies } from '../operations/bots.js';
import { ToggleRow } from '../settings/pages/page-kit.js';
import { FieldError } from '../ui/index.js';
import { putQuickReplies, useQuickReplies, type QuickReplyMode } from './quick-replies.js';

export function QuickReplySetting() {
  const t = useT();
  const settings = useQuickReplies();
  const [saving, setSaving] = useState<QuickReplyMode | null>(null);
  const [failed, setFailed] = useState(false);
  if (!settings || (!settings.pathOn && settings.mode === 'off' && !failed)) return null;
  const change = (next: boolean) => {
    const mode = next ? 'ack' : 'off';
    setSaving(mode);
    setFailed(false);
    void runSetFirstReplies({ mode }).then(putQuickReplies, () => setFailed(true)).finally(() => setSaving(null));
  };
  return (
    <ToggleRow
      id="settings-control-chat.firstReply"
      testId="settings-first-reply"
      label={t('settings.chat.firstReply')}
      help={(
        <>
          {t('settings.chat.firstReply.hint')}
          {!settings.pathOn && <p data-testid="settings-first-reply-note">{t('bots8.gear.firstReply.notHere')}</p>}
          {failed && <FieldError>{t('groups.settings.failed')}</FieldError>}
        </>
      )}
      checked={(saving ?? settings.mode) === 'ack'}
      disabled={saving !== null}
      onChange={change}
    />
  );
}

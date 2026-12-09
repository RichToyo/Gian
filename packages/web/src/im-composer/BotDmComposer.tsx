/**
 * A bot's conversation (the 0.7.3 bot session view) with the IM composer
 * instead of the Worker session's composer: no Model, Thinking or Approval
 * controls (Bot Settings has them). It sends the full message — text,
 * `items`, `context_items`, `composer_document` — with its client key
 * (`bot.sendMessage`, `POST /api/pa/bots/:botId/messages`), so a retry is
 * the same send.
 */
import { useT } from '../i18n/index.js';
import { useScopeComposer } from '../conversations/scope-memory.js';
import { ImComposer, type ImUploader } from './ImComposer.js';
import { buildPayload, ownerSendFields, type ComposerSendFields } from './model.js';

export function BotDmComposer({ botId, botName, onSend, upload = null, disabled = false }: {
  botId: string;
  botName: string;
  onSend: (text: string, clientKey: string, fields: ComposerSendFields) => Promise<unknown> | void;
  /** Where its pictures that are not on the Host go (the bot's session). */
  upload?: ImUploader | null;
  disabled?: boolean;
}) {
  const t = useT();
  const composer = useScopeComposer(`bot:${botId}`, async input => {
    await onSend(input.text, input.clientKey, ownerSendFields(buildPayload(input.text, input.parts)));
  });
  const placeholder = t('conversations.composer.dm').split('{bot}').join(botName);
  return (
    <ImComposer composer={composer} upload={upload} placeholder={placeholder} testId="bot-dm-composer" retryTestId="bot-dm-retry"
                className="cv-main-composer bot-dm-composer" disabled={disabled}
                failedLabel={t('channel.failed')} sendLabel={t('conversations.composer.send')} retryLabel={t('conversations.composer.retry')} />
  );
}

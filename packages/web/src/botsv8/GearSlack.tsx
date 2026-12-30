/**
 * The bot in Slack (v0.8.6), in its settings: what people read there under its
 * name. Only for a bot with an app of its own, on a Host that can change it.
 *
 * The Host sends the words on to Slack and never says what stands there now, so
 * the field starts empty and says so. The instructions above it stay private:
 * nothing of them goes to Slack.
 */
import { useState } from 'react';
import { updateBotDescription, type BotView } from '../bots/bots-client.js';
import { useT } from '../i18n/index.js';
import { fmt } from '../settings/slack-bridge/copy.js';
import { SlackTroubleNote, useSlackTroubles } from '../settings/slack-bridge/SlackTroubleNote.js';
import { followSlack, useFreshSlackWatch } from '../settings/slack-bridge/slack-watch.js';
import { managesSlack, ownSlackApp } from '../settings/slack-bridge/status-model.js';
import { Button, Field, Section, TextArea } from '../ui/index.js';

/** What Slack takes. */
export const DESCRIPTION_MAX = 140;
const length = (text: string) => [...text].length;

export function GearSlack({ bot }: { bot: BotView }) {
  const t = useT();
  const watch = useFreshSlackWatch(bot.id);
  const troubles = useSlackTroubles('bot', bot.id, bot.name);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [said, setSaid] = useState('');
  const app = watch.kind === 'ready' && managesSlack(watch.status) ? ownSlackApp(watch.status, bot.id) : null;
  if (!app) return null;
  const words = text.trim();
  const over = length(words) - DESCRIPTION_MAX;
  const save = async () => {
    if (busy || !words || over > 0) return;
    setBusy(true);
    setError('');
    setSaid('');
    try {
      await updateBotDescription(bot.id, words);
      setSaid(t('bots8.gear.slack.sent'));
      void followSlack(bot.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };
  return (
    <Section title={t('bots8.gear.slack')} about={fmt(t, 'bots8.gear.slack.about', { app })} data-testid="gear-slack">
      <Field label={t('bots8.gear.slack.description')} aside={fmt(t, 'bots8.gear.slack.count', { n: length(words), max: DESCRIPTION_MAX })}
             help={t('bots8.gear.slack.help')} error={over > 0 ? fmt(t, 'bots8.gear.slack.over', { n: over }) : error} errorTestId="gear-slack-error">
        <TextArea rows={2} value={text} placeholder={t('bots8.gear.slack.placeholder')} data-testid="gear-slack-description"
                  onChange={event => { setText(event.target.value); setSaid(''); setError(''); }} />
      </Field>
      <div className="ui-section-acts">
        <Button size="sm" busy={busy} disabled={!words || over > 0} data-testid="gear-slack-save" onClick={() => { void save(); }}>{t('bots8.gear.slack.save')}</Button>
        <span className="gear8-said" role="status" data-testid="gear-slack-said">{said}</span>
      </div>
      {troubles && <SlackTroubleNote narrow troubles={troubles} testId="gear-slack-trouble" />}
    </Section>
  );
}

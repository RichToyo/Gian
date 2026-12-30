import { useState } from 'react';
import type { BotView } from '../bots/bots-client.js';
import { putBot, refreshBot, useBotAgents } from '../bots/bots-store.js';
import { useQuickReplies, type BotFront, type BotFrontChange, type QuickReplyMode } from '../bots/quick-replies.js';
import { useT } from '../i18n/index.js';
import { runSetBotFirstReply } from '../operations/bots.js';
import { Button, FieldError, Row, Select } from '../ui/index.js';

/** Why no first reply is sent although it is on, and what helps. */
const WHY: Record<string, string> = {
  request_path_disabled: 'bots8.gear.firstReply.notHere',
  unsupported_agent: 'bots8.gear.firstReply.unsupported',
  paused: 'bots8.gear.firstReply.paused',
  agent_mismatch: 'bots8.gear.firstReply.mismatch',
  invalid_settings: 'bots8.gear.firstReply.invalid',
  unverified: 'bots8.gear.firstReply.unverified',
  ineligible_proxy: 'bots8.gear.firstReply.ineligible',
};
/** How strictly the agent is held to that one reply: only what the Host reports of it, never guessed from the agent. */
const PROMISE: Record<string, string> = { strict: 'bots8.gear.firstReply.strict', best_effort: 'bots8.gear.firstReply.bestEffort' };
/** What the Host takes for an agent whose model can be chosen; the others get their light model and low thinking from it. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const nameOfEffort = (effort: string) => (effort === 'xhigh' ? 'Extra High' : effort.replace(/^./, letter => letter.toUpperCase()));
const nameOfModel = (model: string) => (model === 'haiku' ? 'Haiku' : model);

/**
 * Gear › How it runs: whether this bot sends a quick first reply (v0.8.6): the
 * default from Settings › Chat, or a choice of its own. Which of the two it is
 * says `override` alone: a bot can have its own On while the default is on too.
 * Under it stands what is in force: how strictly the agent keeps to it, or why
 * it can't and what helps.
 */
export function GearFirstReply({ bot }: { bot: BotView }) {
  const t = useT();
  const all = useQuickReplies();
  const agents = useBotAgents();
  const [saving, setSaving] = useState<QuickReplyMode | 'default' | null>(null);
  const [failed, setFailed] = useState(false);
  const { front } = bot;
  // A Host without it, or one that isn't started for it: nothing to choose,
  // unless it is on all the same. Then it says why nothing comes.
  if (!all || !front || (!all.pathOn && front.mode !== 'ack')) return null;

  const agent = agents.find(one => one.id === bot.agentId);
  const fill = (key: string) => t(key).split('{agent}').join(agent?.name ?? t('bots8.gear.firstReply.itsAgent')).split('{bot}').join(bot.name);
  const chosen = front.override ? front.mode : 'default';
  /** Without a mode the bot goes on following, or keeps its own choice. */
  const save = async (change: BotFrontChange) => {
    setSaving(change.mode === undefined ? chosen : change.mode ?? 'default');
    setFailed(false);
    try {
      putBot((await runSetBotFirstReply({ botId: bot.id, ...change })).bot);
    } catch {
      setFailed(true);
      void refreshBot(bot.id);
    } finally {
      setSaving(null);
    }
  };

  const value = saving ?? chosen;
  const on = (value !== 'default' ? value : saving ? all.mode : front.mode) === 'ack';
  const cant = front.stateReason === 'unsupported_agent';
  const why = (cant && agent?.enabled === false ? 'bots8.gear.firstReply.agentOff' : WHY[front.stateReason]) ?? (front.stateReason ? 'bots8.gear.firstReply.other' : undefined);
  const chooses = on && front.provider === 'claude' && !cant && all.pathOn;
  const label = t('bots8.gear.firstReply');
  const choice = (name: 'model' | 'effort', values: readonly string[], nameOf: (value: string) => string) => {
    const words = t(`bots8.gear.firstReply.${name}`);
    const now = front[name];
    return (
      <Row label={words} control={(
        <Select aria-label={words} data-testid={`gear-first-reply-${name}`} value={now} disabled={saving !== null}
                onValueChange={next => { void save({ [name]: next }); }}
                options={[{ value: '', label: t('bot.settings.agentDefault') }, ...[...new Set([...values, now])].filter(Boolean).map(one => ({ value: one, label: nameOf(one) }))]} />
      )} />
    );
  };

  return (
    <>
      <Row
        data-testid="gear-first-reply"
        label={label}
        help={`${fill('bots8.gear.firstReply.hint')} ${t('bots8.gear.firstReply.default')}`}
        control={(
          <Select
            aria-label={label}
            data-testid="gear-first-reply-select"
            value={value}
            disabled={saving !== null}
            onValueChange={next => { if (next !== chosen) void save({ mode: next === 'ack' || next === 'off' ? next : null }); }}
            options={[
              { value: 'default', label: t(all.mode === 'ack' ? 'bots8.gear.firstReply.defaultOn' : 'bots8.gear.firstReply.defaultOff') },
              { value: 'ack', label: t('bots8.gear.on'), ...((cant || !all.pathOn) && { disabled: true, detail: t('bots8.gear.firstReply.cant'), tip: why && fill(why) }) },
              { value: 'off', label: t('bots8.gear.off') },
            ]}
          />
        )}
      >
        {on && <FirstReplyNote front={front} fill={fill} why={why} />}
        {on && front.stateReason === 'invalid_settings' && (
          <div className="ui-section-acts">
            <Button size="sm" disabled={saving !== null} data-testid="gear-first-reply-reset" onClick={() => { void save({ model: '', effort: '' }); }}>{t('bots8.gear.firstReply.useDefault')}</Button>
          </div>
        )}
        {failed && <FieldError data-testid="gear-first-reply-error">{t('groups.settings.failed')}</FieldError>}
      </Row>
      {chooses && choice('model', ['haiku', agent?.defaults?.model ?? ''], nameOfModel)}
      {chooses && choice('effort', EFFORTS, nameOfEffort)}
    </>
  );
}

function FirstReplyNote({ front, fill, why }: { front: BotFront; fill: (key: string) => string; why: string | undefined }) {
  // Said by the Host, so it is so for the agents whose model it chooses itself.
  const uses = front.provider === 'claude' || why ? null
    : front.model ? fill('bots8.gear.firstReply.uses').replace('{model}', front.model) : fill('bots8.gear.firstReply.usesDefault');
  return (
    <p className="ui-section-about" data-testid="gear-first-reply-note" data-reason={front.stateReason || undefined}>
      {why ? fill(why) : fill(PROMISE[front.enforcement] ?? 'bots8.gear.firstReply.unknown')}
      {uses && ` ${uses}`}
    </p>
  );
}

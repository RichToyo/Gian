import { useEffect, useState } from 'react';
import { quickest, thinkingName, useAgentChoices, type AgentChoices, type BotConfigChoice } from '../assistants/bot-session-config.js';
import type { BotView } from '../bots/bots-client.js';
import { putBot, refreshBot, useBotAgents } from '../bots/bots-store.js';
import { useQuickReplies, type BotFrontChange, type QuickReplyMode } from '../bots/quick-replies.js';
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
const has = (choices: readonly BotConfigChoice[], value: string) => choices.some(choice => choice.value === value);
const nameIn = (choices: readonly BotConfigChoice[] | undefined, value: string) => choices?.find(choice => choice.value === value)?.label;

/**
 * Gear › How it runs: whether this bot sends a quick first reply (v0.8.6): the
 * default from Settings › Chat, or a choice of its own. Which of the two it is
 * says `override` alone: a bot can have its own On while the default is on too.
 * Under it stands what is in force: how strictly the agent keeps to it, or why
 * it can't and what helps.
 *
 * Its model and thinking (v0.8.7) are what the agent offers, for each agent
 * that can do it. Nothing chosen is the agent's default model with the quickest
 * thinking, which is low for most.
 */
export function GearFirstReply({ bot }: { bot: BotView }) {
  const t = useT();
  const all = useQuickReplies();
  const agents = useBotAgents();
  const [saving, setSaving] = useState<QuickReplyMode | 'default' | null>(null);
  const [failed, setFailed] = useState(false);
  /** The model just chosen, and the thinking it doesn't have. */
  const [dropped, setDropped] = useState<{ model: string; thinking: string } | null>(null);
  const { front } = bot;
  const cant = front?.stateReason === 'unsupported_agent';
  const value = saving ?? (front?.override ? front.mode : 'default');
  const on = !!all && !!front && (value !== 'default' ? value : saving ? all.mode : front.mode) === 'ack';
  const chooses = on && !cant && all.pathOn;
  const { choices, read } = useAgentChoices(bot.agentId, front?.provider ?? '', front?.model ?? '', chooses);
  const gone = !!front && !!choices && ((front.model !== '' && !has(choices.models, front.model)) || (front.effort !== '' && !has(choices.thinking, front.effort)));
  // The Host judges a choice by what the agent tells it. Of an agent that doesn't run it knows the usual levels alone,
  // so another one counts as wrong until then. By now the agent runs: the Host is asked once more before this says so.
  const [asked, setAsked] = useState<AgentChoices | null>(null);
  const doubtful = chooses && front.stateReason === 'invalid_settings' && !gone && (choices === undefined || (choices !== null && asked !== choices));
  useEffect(() => {
    if (doubtful && choices) void refreshBot(bot.id).then(() => setAsked(choices));
  }, [doubtful, choices, bot.id]);
  // A Host without it, or one that isn't started for it: nothing to choose,
  // unless it is on all the same. Then it says why nothing comes.
  if (!all || !front || (!all.pathOn && front.mode !== 'ack')) return null;

  const agent = agents.find(one => one.id === bot.agentId);
  const fill = (key: string, more: Record<string, string> = {}) => Object.entries({ agent: agent?.name ?? t('bots8.gear.firstReply.itsAgent'), bot: bot.name, ...more })
    .reduce((words, [name, one]) => words.split(`{${name}}`).join(one), t(key));
  const chosen = front.override ? front.mode : 'default';
  /** Without a mode the bot goes on following, or keeps its own choice. Whether it was saved. */
  const save = async (change: BotFrontChange): Promise<boolean> => {
    setSaving(change.mode === undefined ? chosen : change.mode ?? 'default');
    setFailed(false);
    setDropped(null);
    try {
      putBot((await runSetBotFirstReply({ botId: bot.id, ...change })).bot);
      return true;
    } catch {
      setFailed(true);
      void refreshBot(bot.id);
      return false;
    } finally {
      setSaving(null);
    }
  };

  const reason = chooses && gone ? 'invalid_settings' : front.stateReason;
  const why = (cant && agent?.enabled === false ? 'bots8.gear.firstReply.agentOff' : WHY[reason]) ?? (reason ? 'bots8.gear.firstReply.other' : undefined);
  const thinkingOf = (level: string) => nameIn(choices?.thinking, level) ?? thinkingName(level);
  const modelOf = (model: string, from = choices) => (model ? nameIn(from?.models, model) ?? model : t('bots8.gear.firstReply.theDefault'));

  /** The thinking that the Host asks for when none is chosen; null: none, or not known. */
  const standard = quickest((choices?.thinking ?? []).map(choice => choice.value));
  const chooseModel = async (model: string) => {
    setSaving(chosen);
    setDropped(null);
    setFailed(false);
    // The thinking of the model that is about to be saved.
    const next = await read(model);
    // A level that the new model doesn't have goes back to the default.
    const effort = !next || has(next.thinking, front.effort) ? front.effort : '';
    const saved = await save({ agentId: bot.agentId, model, ...(effort !== front.effort && { effort }) });
    if (saved && next && !next.inModel && effort !== front.effort) setDropped({ model: modelOf(model, next), thinking: thinkingOf(front.effort) });
  };

  /** Nothing else is in the way of a first reply. */
  const comes = chooses && (!reason || reason === 'unverified');
  /** The model and thinking in force, once the agent's names are read. */
  const uses = () => {
    if (!comes || choices === undefined) return null;
    const model = modelOf(front.model), level = front.effort || standard;
    if (choices?.inModel) return fill('bots8.gear.firstReply.usesInModel', { model });
    if (level === null) return fill('bots8.gear.firstReply.usesModel', { model });
    return /^(on|off|none)$/.test(level) ? fill('bots8.gear.firstReply.usesSwitch', { model, thinking: level === 'on' ? 'on' : 'off' })
      : fill('bots8.gear.firstReply.uses', { model, thinking: thinkingOf(level).toLowerCase() });
  };
  const note = () => {
    if (doubtful) return [t('common.loading')];
    if (chooses && choices === null && reason === 'invalid_settings') return [fill('bots8.gear.firstReply.unchecked')];
    return [fill(why ?? PROMISE[front.enforcement] ?? 'bots8.gear.firstReply.unknown'), uses(),
      dropped && fill('bots8.gear.firstReply.dropped', dropped), chooses && choices === null && fill('bots8.gear.firstReply.notKnown')];
  };

  const label = t('bots8.gear.firstReply');
  const choice = (name: 'model' | 'effort', offered: readonly BotConfigChoice[], first: BotConfigChoice, choose: (value: string) => void) => {
    const words = t(`bots8.gear.firstReply.${name}`), now = front[name], reading = choices === undefined;
    const all = [first, ...offered.filter(one => one.value !== first.value)];
    // A saved one that the agent no longer offers stays in the list.
    if (!has(all, now)) all.push({ value: now, label: name === 'model' ? now : thinkingOf(now) });
    return (
      <Row label={words} control={(
        <Select aria-label={words} data-testid={`gear-first-reply-${name}`} value={now} disabled={saving !== null || reading}
                onValueChange={next => { if (next !== now) choose(next); }}
                options={reading ? [{ value: now, label: t('common.loading') }] : all} />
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
        {on && (
          <p className="ui-section-about" data-testid="gear-first-reply-note" data-reason={reason || undefined}>
            {note().filter(Boolean).join(' ')}
          </p>
        )}
        {on && !doubtful && reason === 'invalid_settings' && (
          <div className="ui-section-acts">
            <Button size="sm" disabled={saving !== null} data-testid="gear-first-reply-reset" onClick={() => { void save({ model: '', effort: '' }); }}>{t('bots8.gear.firstReply.useDefault')}</Button>
          </div>
        )}
        {failed && <FieldError data-testid="gear-first-reply-error">{t('groups.settings.failed')}</FieldError>}
      </Row>
      {chooses && choice('model', choices?.models ?? [], { value: '', label: t('bot.settings.agentDefault') }, model => { void chooseModel(model); })}
      {chooses && (!choices || choices.thinking.length > 0) && choice('effort', choices?.thinking ?? [],
        { value: '', label: standard === null ? t('bot.settings.agentDefault') : fill('bots8.gear.firstReply.standard', { thinking: thinkingOf(standard) }) }, effort => { void save({ agentId: bot.agentId, effort }); })}
    </>
  );
}

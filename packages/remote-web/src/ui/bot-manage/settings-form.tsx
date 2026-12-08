/**
 * A bot's settings: name, charter, Agent with model and effort, workspace
 * and appearance. The same form creates a bot (bots.create) and edits one
 * (bots.update sends only what changed). The Agent changes only while the
 * bot is idle with settled Workers; the Host refuses otherwise and the form
 * says so before the owner tries.
 */

import { useEffect, useId, useMemo, useState } from 'react';
import { BOT_COLORS, BOT_ICONS, type BotColor, type BotIcon } from '@gian/shared';
import type { RemoteBot } from '@gian/remote-protocol';
import type { BotCommandResult } from '../../controller/types.js';
import { useT } from '../../i18n/index.js';
import { useRemoteState } from '../controller-context.js';
import { BotAvatar, BotGlyph } from '../bots.js';
import { ProxyLogo } from '../proxy-logo.js';

export type BotSettingsValue = {
  name: string;
  instructions: string;
  agent_id: string;
  model_id: string | null;
  effort: string | null;
  icon: string;
  color: string;
  workspace_id: string | null;
};

export const NAME_MAX = 120;
export const CHARTER_MAX = 8000;

export function settingsValue(settings: BotCommandResult<'bots.settings'>): BotSettingsValue {
  return { name: settings.name, instructions: settings.instructions, agent_id: settings.agent_id, model_id: settings.model_id,
    effort: settings.effort, icon: settings.icon, color: settings.color, workspace_id: settings.workspace_id };
}

/** The fields of `next` that differ from `base` (what bots.update sends). */
export function settingsChanges(base: BotSettingsValue, next: BotSettingsValue): Partial<BotSettingsValue> {
  const changes: Partial<BotSettingsValue> = {};
  for (const key of Object.keys(next) as Array<keyof BotSettingsValue>) {
    if (next[key] !== base[key]) (changes as Record<string, unknown>)[key] = key === 'name' ? next.name.trim() : next[key];
  }
  return changes;
}

/** The Agent may change only when nothing runs (Host rule). */
export function botBusy(bot: RemoteBot | null, working: boolean): boolean {
  if (!bot) return false;
  return working || bot.state === 'working' || bot.state === 'needs_you' || bot.active_workers > 0;
}

export function BotSettingsFields({ value, onChange, agentLocked, seed, disabled = false }: {
  value: BotSettingsValue;
  onChange: (next: BotSettingsValue) => void;
  /** The bot is not idle: the Agent stays as it is. */
  agentLocked: boolean;
  seed: string;
  disabled?: boolean;
}) {
  const t = useT();
  const state = useRemoteState();
  const ids = { name: useId(), charter: useId(), charterHint: useId(), model: useId(), effort: useId(), workspace: useId(), agentNote: useId() };
  const catalog = state.catalog;
  const agents = catalog?.agents ?? [];
  const agent = agents.find(item => item.id === value.agent_id) ?? null;
  const models = agent?.models ?? [];
  const defaultModel = agent?.defaults?.model ?? models.find(item => item.is_default)?.id ?? '';
  const model = models.find(item => item.id === (value.model_id ?? defaultModel)) ?? null;
  const efforts = model?.supported_thinking ?? [];
  const workspaces = catalog?.workspaces ?? [];
  const set = (patch: Partial<BotSettingsValue>) => onChange({ ...value, ...patch });
  return (
    <div className="rw-form rw-bm-form">
      <div className="rw-form-row">
        <label className="rw-form-label" htmlFor={ids.name}>{t('botm.field.name')}</label>
        <input id={ids.name} className="rw-input" value={value.name} maxLength={NAME_MAX} disabled={disabled}
          required aria-invalid={value.name.trim() === '' || undefined} onChange={event => set({ name: event.target.value })} />
      </div>

      <div className="rw-form-row">
        <label className="rw-form-label" htmlFor={ids.charter}>{t('botm.field.charter')}</label>
        <textarea id={ids.charter} className="rw-input rw-bm-textarea" rows={6} value={value.instructions} maxLength={CHARTER_MAX}
          disabled={disabled} aria-describedby={ids.charterHint} onChange={event => set({ instructions: event.target.value })} />
        <span className="rw-form-note" id={ids.charterHint}>
          {t('botm.field.charterHint')} <span className="rw-bm-count">{value.instructions.length}/{CHARTER_MAX}</span>
        </span>
      </div>

      <div className="rw-form-row">
        <span className="rw-form-label" id={`${ids.agentNote}-label`}>{t('botm.field.agent')}</span>
        <div className="segm sm" role="radiogroup" aria-labelledby={`${ids.agentNote}-label`}
          aria-describedby={agentLocked ? ids.agentNote : undefined}>
          {agents.map(item => {
            const selected = item.id === value.agent_id;
            return (
              <button key={item.id} type="button" role="radio" aria-checked={selected}
                className={`segm-item${selected ? ' active' : ''}`}
                disabled={disabled || item.readiness !== 'ready' || (agentLocked && !selected)}
                onClick={() => { if (!selected) set({ agent_id: item.id, model_id: null, effort: null }); }}>
                <ProxyLogo proxy={item.proxy} name={item.name} size={14} />
                {item.name}
              </button>
            );
          })}
          {!agent && value.agent_id && <span className="rw-form-note">{t('botm.field.agentGone')}</span>}
        </div>
        {agentLocked && <span className="rw-form-note" id={ids.agentNote}>{t('botm.field.agentLocked')}</span>}
      </div>

      <div className="rw-bm-pair">
        <div className="rw-form-row">
          <label className="rw-form-label" htmlFor={ids.model}>{t('botm.field.model')}</label>
          <select id={ids.model} className="rw-select" value={value.model_id ?? ''} disabled={disabled || !agent}
            onChange={event => set({ model_id: event.target.value || null, effort: null })}>
            <option value="">{t('newchat.modelDefault', { model: models.find(item => item.id === defaultModel)?.label ?? (defaultModel || '—') })}</option>
            {models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </div>
        <div className="rw-form-row">
          <label className="rw-form-label" htmlFor={ids.effort}>{t('chat.sheet.effort')}</label>
          <select id={ids.effort} className="rw-select" value={value.effort ?? ''} disabled={disabled || efforts.length === 0}
            onChange={event => set({ effort: event.target.value || null })}>
            <option value="">{t('botm.field.effortDefault', { effort: agent?.defaults?.thinking ?? '—' })}</option>
            {efforts.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </div>
      </div>

      <div className="rw-form-row">
        <label className="rw-form-label" htmlFor={ids.workspace}>{t('botm.field.workspace')}</label>
        <select id={ids.workspace} className="rw-select" value={value.workspace_id ?? ''} disabled={disabled}
          onChange={event => set({ workspace_id: event.target.value || null })}>
          {value.workspace_id === null && <option value="">{t('botm.field.workspaceNone')}</option>}
          {value.workspace_id !== null && !workspaces.some(item => item.id === value.workspace_id) && (
            <option value={value.workspace_id}>{t('botm.field.workspaceUnknown')}</option>
          )}
          {workspaces.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>

      <BotLook name={value.name} seed={seed} icon={value.icon} color={value.color} disabled={disabled}
        onChange={look => set(look)} />
    </div>
  );
}

/** Icon and colour, with the tile as it will look (desktop BotLookPicker). */
function BotLook({ name, seed, icon, color, disabled, onChange }: {
  name: string; seed: string; icon: string; color: string; disabled: boolean;
  onChange: (look: { icon: BotIcon; color: BotColor }) => void;
}) {
  const t = useT();
  const labelId = useId();
  const safeIcon = (BOT_ICONS as readonly string[]).includes(icon) ? icon as BotIcon : 'bot';
  const safeColor = (BOT_COLORS as readonly string[]).includes(color) ? color as BotColor : 'plum';
  const [showAll, setShowAll] = useState(false);
  const icons = useMemo(() => (showAll ? BOT_ICONS : BOT_ICONS.slice(0, 16)), [showAll]);
  useEffect(() => { if (!BOT_ICONS.slice(0, 16).includes(safeIcon)) setShowAll(true); }, [safeIcon]);
  return (
    <div className="rw-form-row rw-bm-look">
      <span className="rw-form-label" id={labelId}>{t('botm.field.look')}</span>
      <div className="rw-bm-look-head">
        <BotAvatar bot={{ id: seed, name: name || t('botm.new.title'), icon: safeIcon, color: safeColor }} size={36} />
        <div className="rw-bm-colors" role="radiogroup" aria-label={t('botm.field.color')}>
          {BOT_COLORS.map(option => (
            <button key={option} type="button" role="radio" aria-checked={option === safeColor} disabled={disabled}
              aria-label={t(`botm.color.${option}`)} title={t(`botm.color.${option}`)} className="rw-bm-swatch"
              onClick={() => onChange({ icon: safeIcon, color: option })}>
              <span className="rw-bot-avatar" data-color={option} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
      <div className="rw-bm-icons" role="radiogroup" aria-label={t('botm.field.icon')}>
        {icons.map(option => (
          <button key={option} type="button" role="radio" aria-checked={option === safeIcon} disabled={disabled}
            aria-label={option.replace(/-/g, ' ')} title={option.replace(/-/g, ' ')} className="rw-bm-icon"
            onClick={() => onChange({ icon: option, color: safeColor })}>
            <BotGlyph icon={option} size={16} />
          </button>
        ))}
        {!showAll && (
          <button type="button" className="btn xs ghost rw-bm-icons-more" onClick={() => setShowAll(true)}>
            {t('botm.field.moreIcons')}
          </button>
        )}
      </div>
    </div>
  );
}

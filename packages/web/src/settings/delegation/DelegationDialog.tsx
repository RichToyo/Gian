import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { RoutingProfile } from '../../api.js';
import { thinkingName } from '../../assistants/bot-session-config.js';
import { confirm, toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { Button, Checkbox, Dialog, Field, Input, Row, Select, Switch, TagInput } from '../../ui/index.js';
import {
  addTags, changesOf, DIFFICULTIES, draftOf, EFFORTS, isDefault, isGone, PACING, refusedField, say, tagError, whyOf, type Draft, type DraftErrors, type DraftField,
} from './model.js';
import { resetProfile, saveProfile } from './profiles.js';

const NO_LIMIT = 'none';

/**
 * Everything the owner can say about one agent (v0.8.8). It knows nothing of
 * the page it is opened from. What somebody touched stays as they typed it;
 * every other field shows what is saved now, also when that changes while the
 * dialog is open.
 */
export function DelegationDialog({ profile, name, gone = false, onClose }: {
  profile: RoutingProfile;
  /** The agent's. */
  name: string;
  /** The agent was deleted meanwhile. */
  gone?: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const [touched, setTouched] = useState<Partial<Draft>>({});
  const [errors, setErrors] = useState<DraftErrors>({});
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState<'save' | 'reset' | null>(null);
  const saved = useMemo(() => draftOf(profile), [profile]);
  const draft: Draft = { ...saved, ...touched };
  const differs = (Object.keys(touched) as DraftField[]).some(field => JSON.stringify(touched[field]) !== JSON.stringify(saved[field]));

  const edit = (change: Partial<Draft>) => {
    setTouched(before => ({ ...before, ...change }));
    setErrors(before => Object.fromEntries(Object.entries(before).filter(([field]) => !(field in change))));
    setFailed('');
  };
  // The dialog is longer than the window: a field that was refused is shown.
  const form = useId();
  const refused = useRef(false);
  const showErrors = (wrong: DraftErrors) => { refused.current = true; setErrors(wrong); };
  useEffect(() => {
    if (!refused.current) return;
    refused.current = false;
    document.getElementById(form)?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors, form]);
  const wrongTag = tagError(draft.tags, draft.typed, t);
  const refuse = (failure: unknown) => {
    const field = refusedField(failure, draft, t);
    if (field) showErrors(field); else setFailed(isGone(failure) ? say(t, 'delegation.dialog.gone', { name }) : whyOf(failure, t));
  };

  async function save() {
    const { changes, errors: wrong } = changesOf(touched, t);
    if (Object.keys(wrong).length > 0) { showErrors(wrong); return; }
    // Nothing to save.
    if (!differs) { onClose(); return; }
    setBusy('save');
    setFailed('');
    try {
      await saveProfile(profile.agentId, changes);
      onClose();
    } catch (failure) {
      refuse(failure);
      setBusy(null);
    }
  }

  async function reset() {
    const yes = await confirm({
      title: say(t, 'delegation.reset.title', { name }),
      message: t(profile.paDelegationEnabled ? 'delegation.reset.body' : 'delegation.reset.bodyOff'),
      confirmLabel: t('delegation.reset.confirm'), danger: true,
    });
    if (!yes) return;
    setBusy('reset');
    setFailed('');
    try {
      await resetProfile(profile.agentId);
      toast({ kind: 'success', message: say(t, 'delegation.reset.done', { name }) });
      onClose();
    } catch (failure) {
      refuse(failure);
      setBusy(null);
    }
  }

  const error = gone ? say(t, 'delegation.dialog.gone', { name }) : failed;
  return (
    <Dialog
      title={say(t, 'delegation.dialog.title', { name })}
      description={t('delegation.dialog.about')}
      id={form}
      data-testid="delegation-dialog"
      onClose={onClose}
      onSubmit={() => { if (!gone) void save(); }}
      unsaved={differs}
      busy={busy !== null}
      error={error}
      errorTestId="delegation-dialog-error"
      footer={(
        <>
          <Button className="is-apart" busy={busy === 'reset'} disabled={gone || isDefault(profile)} data-testid="delegation-reset" onClick={() => void reset()}>{t('delegation.reset')}</Button>
          <Button data-testid="delegation-cancel" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" busy={busy === 'save'} disabled={gone} data-testid="delegation-save">{t(busy === 'save' ? 'common.saving' : 'common.save')}</Button>
        </>
      )}
    >
      <Row
        labelId="delegation-on" helpId="delegation-on-help" label={t('delegation.field.enabled')} help={t('delegation.field.enabled.help')}
        control={<Switch checked={draft.enabled} aria-labelledby="delegation-on" aria-describedby="delegation-on-help" data-testid="delegation-enabled" onCheckedChange={enabled => edit({ enabled })} />}
      />
      {!draft.enabled && (
        <Field label={t('delegation.field.reason')} help={t('delegation.field.reason.help')} error={errors.reason} errorTestId="delegation-reason-error">
          <Input value={draft.reason} data-testid="delegation-reason" onChange={event => edit({ reason: event.target.value })} />
        </Field>
      )}
      <Field label={t('delegation.field.plan')} help={t('delegation.field.plan.help')} error={errors.plan} errorTestId="delegation-plan-error">
        <Input value={draft.plan} data-testid="delegation-plan" onChange={event => edit({ plan: event.target.value })} />
      </Field>
      <Field label={t('delegation.field.weight')} help={t('delegation.field.weight.help')} error={errors.weight} errorTestId="delegation-weight-error">
        <Input className="dlg-number" inputMode="decimal" autoComplete="off" value={draft.weight} data-testid="delegation-weight" onChange={event => edit({ weight: event.target.value })} />
      </Field>
      <Field label={t('delegation.field.pacing')} help={t('delegation.field.pacing.help')} error={errors.pacing}>
        <Select value={draft.pacing} data-testid="delegation-pacing" options={PACING.map(value => ({ value, label: t(`delegation.pacing.${value}`) }))} onValueChange={pacing => edit({ pacing })} />
      </Field>
      <Field label={t('delegation.field.lowWater')} help={t('delegation.field.lowWater.help')} error={errors.lowWater} errorTestId="delegation-low-water-error">
        <Input className="dlg-number" inputMode="decimal" autoComplete="off" value={draft.lowWater} end={<span aria-hidden>%</span>} data-testid="delegation-low-water" onChange={event => edit({ lowWater: event.target.value })} />
      </Field>
      <Field group label={t('delegation.field.difficulties')} help={t('delegation.field.difficulties.help')} error={errors.difficulties}>
        <div className="dlg-checks">
          {DIFFICULTIES.map(one => (
            <Checkbox key={one} checked={draft.difficulties.includes(one)} data-testid={`delegation-difficulty-${one}`}
                      onCheckedChange={on => edit({ difficulties: DIFFICULTIES.filter(other => (other === one ? on : draft.difficulties.includes(other))) })}>
              {t(`delegation.difficulty.${one}`)}
            </Checkbox>
          ))}
        </div>
      </Field>
      <Field label={t('delegation.field.effort')} help={t('delegation.field.effort.help')} error={errors.effort}>
        <Select value={draft.effort || NO_LIMIT} data-testid="delegation-effort"
                options={[{ value: NO_LIMIT, label: t('delegation.effort.none') }, ...EFFORTS.map(value => ({ value, label: say(t, 'delegation.upTo', { level: thinkingName(value) }) }))]}
                onValueChange={value => edit({ effort: value === NO_LIMIT ? '' : value })} />
      </Field>
      <Field label={t('delegation.field.tags')} help={t('delegation.field.tags.help')} error={errors.tags ?? wrongTag} errorTestId="delegation-tags-error">
        <TagInput tags={draft.tags} typed={draft.typed} add={addTags} data-testid="delegation-tags" placeholder={t('delegation.field.tags.placeholder')} onChange={(tags, typed) => edit({ tags, typed })} />
      </Field>
    </Dialog>
  );
}

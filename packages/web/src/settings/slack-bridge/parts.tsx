/**
 * Small pieces of Settings › Slack Bridge: the status chip, notes, check
 * lists, the write-only token field and the Connect stepper. Styled by
 * styles/slack-bridge.css on top of the WS-2 primitives.
 */
import { forwardRef, useId, type ReactNode } from 'react';
import { AlertTriangle, Check, Circle, Info, Lock, X } from 'lucide-react';
import type { SlackBridgePrimaryTestResult, SlackBridgeStepResult, SlackBridgeVerification } from '../../api.js';
import { Chip, IconButton, cx } from '../../ui/index.js';
import { fmt, type Translate } from './copy.js';
import { stepErrorLeadKey, type SlackCheckStep } from './error-copy.js';
import { chipFor } from './status-model.js';

export function Spinner({ inverse = false }: { inverse?: boolean }) {
  return <span className={cx('slb-spin', inverse && 'slb-spin-inv')} aria-hidden />;
}

export function StatusChip({ state, t }: { state: string; t: Translate }) {
  const chip = chipFor(state);
  return (
    <Chip
      tone={chip.tone}
      dot={chip.dot}
      icon={chip.spinner ? <Spinner /> : undefined}
      className={cx('slb-chip', chip.outline && 'slb-chip-outline')}
      data-state={state}
    >
      {t(chip.labelKey)}
    </Chip>
  );
}

export type NoteTone = 'ok' | 'err' | 'warn' | 'info';

/** A soft note under a row or inside a dialog. */
export function Note({ tone, title, children, action, onDismiss, dismissLabel, alert = false, className, testId }: {
  tone: NoteTone;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  /** `role="alert"` (verification failure), else a polite status. */
  alert?: boolean;
  className?: string;
  testId?: string;
}) {
  const Icon = tone === 'ok' ? Check : tone === 'info' ? Info : AlertTriangle;
  return (
    <div className={cx('slb-note', `slb-note-${tone}`, className)} role={alert ? 'alert' : 'status'} data-testid={testId}>
      <Icon className="slb-note-icon" aria-hidden />
      <div className="slb-note-text">
        <strong>{title}</strong>
        {children}
      </div>
      {action}
      {onDismiss && dismissLabel && (
        <IconButton size="sm" className="slb-note-dismiss" label={dismissLabel} icon={<X />} onClick={onDismiss} />
      )}
    </div>
  );
}

export type CheckState = 'ok' | 'bad' | 'run' | 'wait';

export interface CheckItem {
  id: string;
  state: CheckState;
  label: ReactNode;
}

export function CheckList({ items, big = false, live = false }: { items: CheckItem[]; big?: boolean; live?: boolean }) {
  return (
    <ul className={cx('slb-checks', big && 'slb-checks-big')} {...(live ? { 'aria-live': 'polite' as const } : {})}>
      {items.map(item => (
        <li key={item.id} className={`slb-check-${item.state}`} data-check={item.id} data-state={item.state}>
          {item.state === 'ok' ? <Check aria-hidden /> : item.state === 'bad' ? <X aria-hidden /> : item.state === 'run' ? <Spinner /> : <Circle aria-hidden />}
          <span>{item.label}</span>
        </li>
      ))}
    </ul>
  );
}

const STEP_LABEL: Record<SlackCheckStep, string> = {
  authTest: 'slackBridge.check.authStep',
  socketMode: 'slackBridge.check.socketStep',
  dmOpen: 'slackBridge.check.dmStep',
  userAuth: 'slackBridge.check.userStep',
};

function failed(t: Translate, step: SlackCheckStep, result: SlackBridgeStepResult): ReactNode {
  const detail = result.error?.trim() || result.errorCode || t('slackBridge.error.step');
  return <>{t(STEP_LABEL[step])}: <span className="slb-mono">{detail}</span></>;
}

function stepItem(t: Translate, step: SlackCheckStep, result: SlackBridgeStepResult | undefined, ok: string, skipped: string | null, pending: string): CheckItem {
  if (!result) return { id: step, state: 'wait', label: pending };
  if (result.skipped && skipped) return { id: step, state: 'wait', label: skipped };
  if (result.ok) return { id: step, state: 'ok', label: ok };
  return { id: step, state: 'bad', label: failed(t, step, result) };
}

/** The three checks of a bot's test or verification. */
export function botChecks(t: Translate, result: SlackBridgeVerification, fallbackBot: string): CheckItem[] {
  return [
    stepItem(t, 'authTest', result.authTest, fmt(t, 'slackBridge.check.authOk', { team: result.team ?? '', bot: result.botUser ?? fallbackBot }), null, t('slackBridge.check.auth')),
    stepItem(t, 'socketMode', result.socketMode, t('slackBridge.check.socketOk'), null, t('slackBridge.check.socket')),
    stepItem(t, 'dmOpen', result.dmOpen, t('slackBridge.check.dmOk'), t('slackBridge.check.dmSkipped'), t('slackBridge.check.dm')),
  ];
}

/** The three checks of the shared app's test. */
export function sharedChecks(t: Translate, result: SlackBridgePrimaryTestResult): CheckItem[] {
  return [
    stepItem(t, 'authTest', result.authTest, fmt(t, 'slackBridge.check.authOk', { team: result.team ?? '', bot: result.botUser ?? '' }), null, t('slackBridge.check.auth')),
    stepItem(t, 'socketMode', result.socketMode, t('slackBridge.check.socketOk'), null, t('slackBridge.check.socket')),
    stepItem(t, 'userAuth', result.userAuth, fmt(t, 'slackBridge.check.userOk', { user: result.userDisplay ?? '' }), t('slackBridge.check.userSkipped'), t('slackBridge.check.user')),
  ];
}

/** The cause sentences of the failed steps, once each. */
export function failureCauses(t: Translate, steps: Partial<Record<SlackCheckStep, SlackBridgeStepResult | undefined>>): string[] {
  const out: string[] = [];
  for (const [step, result] of Object.entries(steps) as Array<[SlackCheckStep, SlackBridgeStepResult | undefined]>) {
    if (!result || result.ok || result.skipped) continue;
    const sentence = t(stepErrorLeadKey(step, result.errorCode));
    if (!out.includes(sentence)) out.push(sentence);
  }
  return out;
}

/**
 * A write-only token field (slack-bridge.md §6): `type="password"`, no
 * reveal, no autocomplete or spellcheck. It is uncontrolled, so the value
 * lives only in the input itself (never in React state or an attribute);
 * the dialog reads it from the ref when it sends, and clears it on close.
 */
export const TokenField = forwardRef<HTMLInputElement, {
  label: ReactNode;
  hint?: ReactNode;
  /** An error under the field (replaces the hint). */
  error?: string | null;
  /** Marks the field without a message (a failed check names it). */
  invalid?: boolean;
  placeholder?: string;
  disabled?: boolean;
  testId: string;
  onInput: () => void;
  onBlur?: () => void;
  autoFocus?: boolean;
}>(function TokenField({ label, hint, error, invalid = false, placeholder, disabled, testId, onInput, onBlur, autoFocus }, ref) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="slb-field">
      <label className="slb-field-label" htmlFor={id}>{label}</label>
      <span className={cx('slb-input-wrap', (error || invalid) && 'is-invalid')}>
        <input
          ref={ref}
          id={id}
          className="slb-input slb-mono"
          type="password"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          placeholder={placeholder}
          disabled={disabled}
          aria-invalid={error || invalid ? true : undefined}
          aria-describedby={hint || error ? hintId : undefined}
          data-testid={testId}
          data-autofocus={autoFocus ? '' : undefined}
          onInput={onInput}
          onBlur={onBlur}
          onPaste={event => {
            // Pasted text is trimmed (a copied token often ends in a newline).
            const text = event.clipboardData?.getData('text');
            if (text == null || text === text.trim()) return;
            event.preventDefault();
            const input = event.currentTarget;
            input.value = text.trim();
            onInput();
          }}
        />
        <Lock className="slb-input-lock" aria-hidden />
      </span>
      {(error || hint) && <span id={hintId} className={cx('slb-field-hint', error && 'is-error')}>{error || hint}</span>}
    </div>
  );
});

export function Stepper({ t, step, done }: { t: Translate; step: 1 | 2 | 3; done: number }) {
  const labels = ['slackBridge.connect.step1', 'slackBridge.connect.step2', 'slackBridge.connect.step3'];
  return (
    <ol className="slb-stepper" aria-label={t('slackBridge.connect.steps')}>
      {labels.map((key, index) => {
        const n = (index + 1) as 1 | 2 | 3;
        const isDone = n <= done && n !== step;
        return (
          <li key={key} className={cx(n === step && 'on', isDone && 'done')} aria-current={n === step ? 'step' : undefined}>
            <b aria-hidden>{isDone ? <Check /> : n}</b>{t(key)}
          </li>
        );
      })}
    </ol>
  );
}

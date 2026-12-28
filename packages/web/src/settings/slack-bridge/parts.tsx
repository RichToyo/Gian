/**
 * Small pieces of Settings › Slack Bridge: a bot's state, notes, check lists,
 * the write-only token field, what is said about saved tokens and the steps of
 * Connect. What only they need is in styles/slack-bridge.css.
 */
import { forwardRef, useId, type ReactNode } from 'react';
import { Check, Circle, CircleCheck, Lock, ShieldCheck, X } from 'lucide-react';
import type { SlackBridgePrimaryTestResult, SlackBridgeStepResult, SlackBridgeVerification } from '../../api.js';
import { Alert, Field, IconButton, Input, Row, Spinner, Status, StepMark, Switch, cx } from '../../ui/index.js';
import { fmt, type Translate } from './copy.js';
import { stepErrorLeadKey, type SlackCheckStep } from './error-copy.js';
import { chipFor, secretNoteKey } from './status-model.js';

export function BotState({ state, t }: { state: string; t: Translate }) {
  const look = chipFor(state);
  return <Status state={look.look} data-bridge={state}>{t(look.labelKey)}</Status>;
}

export type NoteTone = 'ok' | 'err' | 'warn';
const TONE = { ok: 'neutral', err: 'danger', warn: 'warning' } as const;

/** What came of something, under a row or in a dialog. */
export function Note({ tone, title, children, action, onDismiss, dismissLabel, alert = false, testId }: {
  tone: NoteTone;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  /** `role="alert"` (verification failure), else a polite status. */
  alert?: boolean;
  testId?: string;
}) {
  return (
    <Alert
      small
      tone={TONE[tone]}
      {...(tone === 'ok' ? { icon: <CircleCheck /> } : {})}
      role={alert ? 'alert' : 'status'}
      title={title}
      className="slb-note"
      data-testid={testId}
      action={(action || (onDismiss && dismissLabel)) && (
        <>
          {action}
          {onDismiss && dismissLabel && <IconButton size="sm" label={dismissLabel} icon={<X />} onClick={onDismiss} />}
        </>
      )}
    >
      {children}
    </Alert>
  );
}

/** Where the tokens are kept, under the fields that take them. */
export const SecretNote = ({ t, backend }: { t: Translate; backend: string }) => <p className="slb-secret"><ShieldCheck aria-hidden />{t(secretNoteKey(backend))}</p>;

/** "Check with Slack before saving". */
export function VerifyRow({ t, checked, onChange, testId }: { t: Translate; checked: boolean; onChange: (next: boolean) => void; testId?: string }) {
  const id = useId();
  return (
    <Row label={t('slackBridge.verify.label')} labelId={id} help={t('slackBridge.verify.hint')} helpId={`${id}-help`}
         control={<Switch checked={checked} onCheckedChange={onChange} aria-labelledby={id} aria-describedby={`${id}-help`} data-testid={testId} />} />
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
  return <>{t(STEP_LABEL[step])}: <span className="mono">{detail}</span></>;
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
  /** An error under the field. */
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
  return (
    <Field label={label} help={hint} error={error}>
      <Input
        ref={ref}
        code
        end={<Lock aria-hidden />}
        type="password"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore=""
        data-lpignore="true"
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalid || undefined}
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
    </Field>
  );
});

export function Stepper({ t, step, done }: { t: Translate; step: 1 | 2 | 3; done: number }) {
  const labels = ['slackBridge.connect.step1', 'slackBridge.connect.step2', 'slackBridge.connect.step3'];
  return (
    <ol className="slb-stepper" aria-label={t('slackBridge.connect.steps')}>
      {labels.map((key, index) => {
        const n = (index + 1) as 1 | 2 | 3;
        return (
          <li key={key} className={cx(n === step && 'on')} aria-current={n === step ? 'step' : undefined}>
            <StepMark n={n} on={n === step} done={n <= done && n !== step} />{t(key)}
          </li>
        );
      })}
    </ol>
  );
}

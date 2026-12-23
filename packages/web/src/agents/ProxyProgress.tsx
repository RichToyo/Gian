import { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import type { ProxyStage } from '../api.js';
import { useT } from '../i18n/index.js';
import { cx, type Tone } from '../ui/index.js';
import { PROXY_STAGES, type ProxyView } from './proxy-model.js';

/** Replaces `{name}` placeholders. */
export function fill(template: string, values: Record<string, string | number>): string {
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, String(value)), template);
}

const STEP_KEYS: Record<ProxyStage, string> = {
  downloading: 'agents.proxy.step.download',
  verifying: 'agents.proxy.step.verify',
  extracting: 'agents.proxy.step.extract',
  testing: 'agents.proxy.step.test',
  activating: 'agents.proxy.step.activate',
};

/** "Downloading 42%" / "Verifying…" (§11.6 `stage.*`). */
export function stageLabel(t: (key: string) => string, view: Pick<ProxyView, 'stage' | 'percent'>): string {
  const stage = view.stage ?? 'downloading';
  if (stage === 'downloading') {
    return view.percent == null
      ? t('agents.proxy.stage.downloadingPlain')
      : fill(t('agents.proxy.stage.downloading'), { p: view.percent });
  }
  return t(`agents.proxy.stage.${stage}`);
}

/** A spinner that stops under reduced motion (styles). */
export function Spinner({ className }: { className?: string }) {
  return <span className={cx('agp-spin', className)} aria-hidden />;
}

/** A status word with a dot, or a spinner while busy (never colour alone). */
export function StatusWord({ tone, busy, children, className, ...rest }: {
  tone: Tone;
  busy?: boolean;
  children: React.ReactNode;
  className?: string;
  /** The full text, for a value that may be cut short at narrow widths. */
  title?: string;
  'data-testid'?: string;
}) {
  return (
    <span className={cx('agp-st', `ui-tone-${tone}`, busy && 'is-busy', className)} {...rest}>
      {busy ? <Spinner /> : <span className="agp-st-dot" aria-hidden />}
      <span className="agp-st-text">{children}</span>
    </span>
  );
}

/** Determinate during `downloading` with a total, else indeterminate (§11.7). */
export function ProxyBar({ percent, label, large }: { percent: number | null; label: string; large?: boolean }) {
  return (
    <span
      className={cx('agp-bar', percent == null && 'is-indeterminate', large && 'is-large')}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent != null ? { 'aria-valuenow': percent } : {})}
    >
      <i style={{ width: `${percent ?? 100}%` }} />
    </span>
  );
}

/** Download · Verify · Extract · Test · Activate, the current one marked. */
export function ProxySteps({ stage }: { stage: ProxyStage | null }) {
  const t = useT();
  const current = PROXY_STAGES.indexOf(stage ?? 'downloading');
  return (
    <ol className="agp-steps" aria-label={t('agents.proxy.steps')}>
      {PROXY_STAGES.map((step, index) => {
        const state = index < current ? 'done' : index === current ? 'on' : 'todo';
        return (
          <li key={step} className={cx(state === 'done' && 'is-done', state === 'on' && 'is-on')}
              {...(state === 'on' ? { 'aria-current': 'step' as const } : {})}>
            {state === 'done' ? <Check aria-hidden className="agp-step-ic" />
              : state === 'on' ? <Spinner className="agp-step-spin" />
                : <b aria-hidden />}
            {t(STEP_KEYS[step])}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The polite live region of §11.7: one announcement per stage change and per
 * 25% of the download, never per frame.
 */
export function ProxyAnnouncer({ view }: { view: ProxyView | null }) {
  const t = useT();
  const [message, setMessage] = useState('');
  const last = useRef<string>('');
  const running = view && (view.state === 'installing' || view.state === 'updating');
  const bucket = view?.stage === 'downloading' && view.percent != null ? Math.floor(view.percent / 25) * 25 : null;
  const key = running ? `${view.pluginId}:${view.stage}:${bucket ?? ''}` : '';
  useEffect(() => {
    if (!running || key === last.current) return;
    last.current = key;
    const word = view.stage === 'downloading' && bucket != null
      ? fill(t('agents.proxy.stage.downloading'), { p: bucket })
      : stageLabel(t, { stage: view.stage, percent: null });
    setMessage(`${view.name}: ${word}`);
  }, [key]);
  return <span className="agp-sr" aria-live="polite" role="status">{message}</span>;
}

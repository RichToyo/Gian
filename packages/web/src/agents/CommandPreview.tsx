import { Copy } from 'lucide-react';
import type { AgentLaunchPreview } from '@gian/shared';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Button, Row, Section, Status, cx } from '../ui/index.js';
import { fill } from './ProxyProgress.js';
import { previewParts, previewText } from './launch-model.js';

export type PreviewState =
  | { kind: 'pending' }
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'ready'; preview: AgentLaunchPreview };

/**
 * Command preview (§4.4): read-only, monospace, wrapping. Gian's part is
 * muted, the user's part is plain text, secrets are always masked, and Copy
 * copies exactly the masked text. Built by the Host from the same code path
 * as a real spawn (`POST /api/agents/{id}/launch-preview`).
 */
export function CommandPreview({ state, stale, pendingSecrets = [], notSet = [] }: {
  state: PreviewState;
  stale: boolean;
  /** Typed, unsaved secret keys: listed masked. */
  pendingSecrets?: readonly string[];
  /** "Not set" secret keys: left out of the command until a value is saved. */
  notSet?: readonly string[];
}) {
  const t = useT();
  const parts = state.kind === 'ready' ? previewParts(state.preview, pendingSecrets) : [];

  async function copy() {
    if (state.kind !== 'ready') return;
    try {
      await navigator.clipboard.writeText(previewText(parts));
      toast({ kind: 'success', message: t('agents.launch.preview.copied') });
    } catch {
      // The clipboard can be unavailable (no permission); nothing to report.
    }
  }

  const note = state.kind === 'pending' ? t('agents.proxy.preview.pending') : t('agents.launch.preview.note');

  return (
    <Section
      title={t('agents.launch.preview')}
      about={note}
      aside={state.kind === 'ready' && (
        <Button size="sm" icon={<Copy />} data-testid="agent-preview-copy" onClick={() => { void copy(); }}>{t('agents.launch.preview.copy')}</Button>
      )}
      data-testid="agent-preview-card"
      data-state={state.kind}
    >
      {state.kind === 'ready' && (
        <pre className={cx('ui-code', stale && 'is-stale')} aria-label={t('agents.launch.preview.label')} data-testid="agent-preview-command" aria-busy={stale || undefined}>
          {parts.map((part, index) => (
            <span key={index} className={cx(part.kind !== 'user' && 'is-gians')}>
              {index > 0 ? ' ' : ''}{part.text}
            </span>
          ))}
        </pre>
      )}
      {state.kind === 'ready' && notSet.length > 0 && (
        <p className="ui-section-foot" data-testid="agent-preview-not-set">
          {fill(t(notSet.length === 1 ? 'agents.launch.preview.notSet.one' : 'agents.launch.preview.notSet.many'), { keys: notSet.join(', ') })}
        </p>
      )}
      {state.kind === 'loading' && <Row label={<Status state="busy">{t('agents.launch.preview.loading')}</Status>} />}
      {state.kind === 'failed' && <Row label={<Status state="setup">{t('agents.launch.preview.failed')}</Status>} />}
    </Section>
  );
}

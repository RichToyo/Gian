import { useT } from '../i18n/index.js';
import { useOperationDispatchOptional, useOperationPending } from '../operations/use-operations.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
// Registers approval.resolve (also done by the session commands).
import '../operations/approval.js';
import type { PaInteraction, PaJobDetail } from './pa-client.js';

type NativeOption = NonNullable<PaInteraction['nativeOptions']>[number];

/** The exact thing to decide: a command, a path, or the request text. */
export function interactionDetail(interaction: PaInteraction): string {
  const subject = interaction.subject?.trim() ?? '';
  if (subject) {
    const newline = subject.indexOf('\n');
    const body = newline >= 0 ? subject.slice(newline + 1).trim() : subject;
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (typeof parsed.command === 'string') return parsed.command;
      if (typeof parsed.path === 'string') return parsed.path;
      if (typeof parsed.file_path === 'string') return parsed.file_path;
    } catch {
      // Not JSON: the subject itself is the target.
    }
    return body;
  }
  return interaction.description.trim();
}

/** The Agent's own option for allowing once / denying, when it has one.
 *  Options never widen to "always". */
export function decisionOption(interaction: PaInteraction, decision: 'allow' | 'deny'): NativeOption | null | undefined {
  const options = interaction.nativeOptions ?? [];
  if (options.length === 0) return undefined;
  const found = decision === 'allow'
    ? options.find(option => option.kind === 'allow_once')
      ?? options.find(option => option.kind === 'approved' || option.optionId === 'approved')
    : options.find(option => option.kind === 'reject_once')
      ?? options.find(option => option.kind === 'rejected' || option.optionId === 'rejected');
  return found ?? null;
}

/**
 * Above an assistant's composer (0.7.0 mockup): the first Worker request
 * waiting on the owner, with the exact command and Deny / Open Worker /
 * Allow once. Questions and plan reviews only open the Worker: they need
 * the full card there.
 */
export function AssistantNeedsYou({ job }: { job: PaJobDetail }) {
  const t = useT();
  const dispatch = useOperationDispatchOptional();
  const directory = useSessionDirectory();
  const pending = (job.interactions ?? []).filter(interaction => interaction.sessionId !== job.job.sessionId);
  const first = pending[0];
  const resolving = useOperationPending(`approval:${first?.id ?? ''}`, 'approval.resolve');
  if (!first) return null;
  const worker = directory?.find(first.sessionId);
  const assignment = job.assignments.find(candidate => candidate.sessionId === first.sessionId);
  const workerTitle = assignment?.title || worker?.name || t('assistant.needsYou.worker');
  const agentName = worker?.agent_name ?? '';
  const allow = decisionOption(first, 'allow');
  const deny = decisionOption(first, 'deny');
  const decidable = dispatch !== null && !first.question && first.category !== 'exit_plan_mode'
    && allow !== null && deny !== null;
  const detail = interactionDetail(first);
  const resolve = (decision: 'allow_once' | 'decline', option: NativeOption | null | undefined) => {
    dispatch?.('approval.resolve', {
      sessionId: first.sessionId,
      approvalId: first.id,
      decision,
      ...(option ? { nativeOptionId: option.optionId } : {}),
    });
  };
  const head = [t('assistant.needsYou.head'), `${t('assistant.needsYou.worker')} “${workerTitle}”`, agentName]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="needs-you-card" data-testid="assistant-needs-you" role="group" aria-label={head}>
      <div className="needs-you-top">
        <small className="needs-you-head">{head}</small>
        {pending.length > 1 && (
          <small className="needs-you-more">
            {t('assistant.needsYou.more').replace('{n}', String(pending.length - 1))}
          </small>
        )}
      </div>
      {first.question
        ? <p className="needs-you-note">{t('assistant.needsYou.question')}</p>
        : detail && <pre className="needs-you-detail">{detail}</pre>}
      <div className="needs-you-actions">
        {decidable && (
          <button type="button" className="btn sm danger-ghost" data-testid="needs-you-deny" disabled={resolving}
                  onClick={() => resolve('decline', deny)}>
            {deny?.label ?? t('assistant.needsYou.deny')}
          </button>
        )}
        <button type="button" className="btn sm secondary" data-testid="needs-you-open" disabled={!directory}
                onClick={() => directory?.open(first.sessionId)}>
          {t('assistant.needsYou.open')}
        </button>
        {decidable && (
          <button type="button" className="btn sm primary" data-testid="needs-you-allow" disabled={resolving}
                  onClick={() => resolve('allow_once', allow)}>
            {t('assistant.needsYou.allow')}
          </button>
        )}
      </div>
    </div>
  );
}

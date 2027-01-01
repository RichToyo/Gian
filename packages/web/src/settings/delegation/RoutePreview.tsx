import { useEffect, useRef, useState, type RefObject } from 'react';
import { RotateCcw } from 'lucide-react';
import type { UserAgentStatus } from '@gian/shared';
import { loadRoutes, RoutingRequestError, type RouteCandidate } from '../../api.js';
import { thinkingName } from '../../assistants/bot-session-config.js';
import { AgentLogo } from '../../components/AgentLogo.js';
import { useT } from '../../i18n/index.js';
import { Alert, Button, Chip, cx, EmptyLine, Field, OpenRow, Section, Segmented, TagInput, tipIfCut } from '../../ui/index.js';
import { addTags, DIFFICULTIES, hostWords, percentOf, say, tagError, whyOf, type Difficulty } from './model.js';
import type { Profiles } from './profiles.js';

type T = ReturnType<typeof useT>;

/** Whether `box` has been, and is, on the screen. */
function useOnScreen(box: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (!box.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => setSeen(entries.at(-1)!.isIntersecting));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [box]);
  return seen;
}

type Answer = { candidates: RouteCandidate[] } | { failure: unknown };

/** Asks who would get it, each time the question is another one. An answer that
 *  comes late never takes the place of a newer one. `question` holds what else
 *  the answer depends on; it isn't sent. */
function useRoutes(difficulty: Difficulty, tags: readonly string[], question: string, wanted: boolean): { answer: Answer | null; busy: boolean; again: () => void } {
  const [nonce, setNonce] = useState(0);
  const key = JSON.stringify([difficulty, tags, question, nonce]);
  const [answered, setAnswered] = useState<{ key: string; answer: Answer } | null>(null);
  const done = answered?.key === key;
  useEffect(() => {
    if (!wanted || done) return;
    const stop = new AbortController();
    const settle = (answer: Answer) => { if (!stop.signal.aborted) setAnswered({ key, answer }); };
    loadRoutes(difficulty, tags, stop.signal).then(candidates => settle({ candidates }), (failure: unknown) => settle({ failure }));
    return () => stop.abort();
    // `key` stands for all that is asked.
  }, [key, wanted, done]);
  return { answer: answered?.answer ?? null, busy: !done, again: () => setNonce(count => count + 1) };
}

/** What the Host says as a note for itself. */
const isToken = (reason: string): boolean => /^[a-z_]+(?::[a-z]+)?$/.test(reason);
/** Its two sentences for the rules of this page, in the page's words. */
function excludedWords(candidate: RouteCandidate, difficulty: Difficulty, t: T): string {
  const { profile, excludedReason } = candidate;
  if (!profile.paDelegationEnabled) return profile.exclusionReason ? say(t, 'delegation.routes.offBecause', { why: profile.exclusionReason }) : t('delegation.routes.off');
  if (profile.allowedDifficulties.length > 0 && !profile.allowedDifficulties.includes(difficulty)) return say(t, 'delegation.routes.notThis', { kind: t(`delegation.difficulty.${difficulty}`).toLowerCase() });
  return hostWords(excludedReason);
}

function Candidate({ candidate, difficulty, agent }: { candidate: RouteCandidate; difficulty: Difficulty; agent: UserAgentStatus | undefined }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { excluded, excludedReason, quota } = candidate;
  const first = candidate.recommended && !excluded;
  const reasons = candidate.reasons.filter(reason => !isToken(reason) && reason !== excludedReason);
  const left = quota.remainingRatio === null || quota.state === 'unknown' ? t('delegation.row.unreported') : say(t, 'delegation.routes.left', { n: percentOf(quota.remainingRatio) });
  const words = excluded ? excludedWords(candidate, difficulty, t) : [
    ...(candidate.recommendedEffort ? [say(t, 'delegation.routes.effort', { level: thinkingName(candidate.recommendedEffort) })] : []),
    left, ...(candidate.warnings.includes('low_quota_guardrail') ? [t('delegation.routes.spared')] : []),
  ].join(' · ');
  return (
    <OpenRow
      role="listitem"
      className={cx(excluded && 'is-off')}
      data-testid={`delegation-route-${candidate.agentId}`}
      data-state={excluded ? 'excluded' : first ? 'recommended' : 'candidate'}
      leading={<AgentLogo proxy={agent ? agent.proxy ?? agent.pluginId : null} fallback={candidate.agentName} size={20} />}
      label={<span {...tipIfCut(candidate.agentName)}>{candidate.agentName}</span>}
      help={<span {...tipIfCut(words)}>{words}</span>}
      end={first ? <Chip tone="accent" data-testid="delegation-route-first">{t('delegation.routes.first')}</Chip> : excluded && t('delegation.routes.excluded')}
      open={reasons.length > 0 ? open : undefined}
      onOpen={reasons.length > 0 ? () => setOpen(now => !now) : undefined}
      openTestId={`delegation-route-open-${candidate.agentId}`}
    >
      {open && <ul className="dlg-reasons" aria-label={say(t, 'delegation.routes.why', { name: candidate.agentName })}>{reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
    </OpenRow>
  );
}

/** Who would get the work now (v0.8.8), as the Host would pick, from what is
 *  saved. It starts nothing. */
export function RoutePreview({ saved, agents, nameOf }: {
  saved: Profiles;
  agents: readonly UserAgentStatus[];
  nameOf: (agentId: string) => string;
}) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [difficulty, setDifficulty] = useState<Difficulty>('standard');
  const [tags, setTags] = useState<readonly string[]>([]);
  const [typed, setTyped] = useState('');
  const seen = useOnScreen(box);
  const { answer, busy, again } = useRoutes(difficulty, tags, JSON.stringify([saved.profiles, saved.looks]), seen);
  const candidates = answer && 'candidates' in answer ? answer.candidates : null;
  const failure = answer && 'failure' in answer ? answer.failure : null;
  const nobody = failure instanceof RoutingRequestError && failure.status === 409;
  const missing = candidates ? (saved.profiles ?? []).filter(profile => !candidates.some(one => one.agentId === profile.agentId)) : [];
  return (
    <Section title={t('delegation.routes.title')} about={t('delegation.routes.about')} id="settings-control-delegation.routes" data-testid="delegation-routes">
      <div className="dlg-ask" ref={box}>
        <Field group label={t('delegation.routes.difficulty')}>
          <Segmented label={t('delegation.routes.difficulty')} value={difficulty} onValueChange={setDifficulty} testIdPrefix="delegation-ask"
                     options={DIFFICULTIES.map(value => ({ value, label: t(`delegation.difficulty.${value}`) }))} />
        </Field>
        <Field label={t('delegation.routes.tags')} error={tagError(tags, typed, t)}>
          <TagInput tags={tags} typed={typed} add={addTags} data-testid="delegation-ask-tags" placeholder={t('delegation.field.tags.placeholder')} onChange={(next, words) => { setTags(next); setTyped(words); }} />
        </Field>
      </div>
      {!answer && <EmptyLine busy role="status">{t('delegation.routes.asking')}</EmptyLine>}
      {nobody && <Alert small tone="info" data-testid="delegation-routes-nobody" title={t('delegation.routes.nobody')}>{hostWords((failure as RoutingRequestError).said)}</Alert>}
      {failure !== null && !nobody && (
        <Alert small tone="danger" data-testid="delegation-routes-failed" action={<Button size="sm" icon={<RotateCcw />} onClick={again}>{t('common.retry')}</Button>}>
          {say(t, 'delegation.routes.failed', { why: whyOf(failure, t) })}
        </Alert>
      )}
      {candidates && (
        <>
          {!candidates.some(one => one.recommended && !one.excluded) && <Alert small tone="info" data-testid="delegation-routes-nobody">{t('delegation.routes.nobody')}</Alert>}
          <div role="list" aria-label={t('delegation.routes.title')} aria-busy={busy || undefined} className={cx('dlg-routes', busy && 'is-old')}>
            {candidates.map(candidate => <Candidate key={candidate.agentId} candidate={candidate} difficulty={difficulty} agent={agents.find(agent => agent.id === candidate.agentId)} />)}
          </div>
          {missing.length > 0 && <p className="ui-section-foot" data-testid="delegation-routes-missing">{say(t, 'delegation.routes.missing', { names: missing.map(profile => nameOf(profile.agentId)).join(', ') })}</p>}
        </>
      )}
    </Section>
  );
}

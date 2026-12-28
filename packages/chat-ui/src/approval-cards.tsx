import { useMemo, useState, type ReactNode, type Ref } from 'react';
import { ChevronRight } from 'lucide-react';
import { requestCommand } from './request-command.js';
import { displayToolText } from './tool-names.js';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ApprovalDecision } from '@gian/shared';
import { useChatUiT } from './i18n.js';
import { normalizeGfmTables } from './markdown-tables.js';
import { LinkAnchor } from './links/LinkAnchor.js';
import type { ApprovalItem, OnApprove } from './types.js';
import { ICON_SIZE_SMALL } from './icons.js';
import { buttonClass } from './button-class.js';

/**
 * Caret used in expand toggles: a right-pointing chevron the parent's `.open`
 * class rotates 90deg. The class selects the positioning context:
 * `.evt-caret` for legacy `.evt` heads, `.trow-caret` for P1 `.trow` rows.
 */
export function Caret({ className = 'evt-caret' }: { className?: string }) {
  return <ChevronRight className={className} size={ICON_SIZE_SMALL} aria-hidden />;
}

/** The bar at its left: red for what is dangerous, amber for everything else
 *  that waits. The risk the agent reports and the tone it asks for compete,
 *  and the more severe one wins. */
const toneOf = (item: ApprovalItem): 'danger' | 'warning' =>
  (item.risk === 'high' || item.tone === 'danger' ? 'danger' : 'warning');

/** Medium and high risk in words; a low or unknown one says nothing. */
function RiskWord({ risk }: { risk?: ApprovalItem['risk'] }) {
  const t = useChatUiT();
  if (risk !== 'medium' && risk !== 'high') return null;
  return <span className="cv-decision-w" data-risk={risk}>{t(risk === 'high' ? 'transcript.approval.highRisk' : 'transcript.approval.mediumRisk')}</span>;
}

/**
 * A request in the row of the agent that asks (v0.8.5): the same bar at the
 * left, the same buttons under the words as a question in IM
 * (styles/message-row.css). What every kind of request shares is here; the
 * kinds below only say what stands in it.
 */
function Request({ item, kind, step, actions, actionsRef, resolving, lockedReason, children }: {
  item: ApprovalItem;
  kind: 'approval' | 'question' | 'plan' | 'choice' | 'confirmation';
  /** Which of several questions: "1 / 3". */
  step?: string | undefined;
  actions: ReactNode;
  actionsRef?: Ref<HTMLDivElement> | undefined;
  resolving: boolean;
  lockedReason?: string | undefined;
  children: ReactNode;
}) {
  const t = useChatUiT();
  return (
    <div className="cv-decision" role="group" aria-label={t(`transcript.cardKind.${kind}`)} data-tone={toneOf(item)}
         data-state={lockedReason !== undefined ? 'locked' : resolving ? 'sending' : 'open'} data-transcript-interaction-id={item.approvalId}>
      <p className="cv-decision-k">
        {t(`transcript.cardKind.${kind}`)}
        {step && <span className="cv-decision-w">{step}</span>}
        <RiskWord risk={item.risk} />
      </p>
      {children}
      <div className="cv-decision-opts" ref={actionsRef}>{actions}</div>
      {(resolving || lockedReason !== undefined) && <p className="cv-decision-note" role="status">{lockedReason ?? t('transcript.approval.resolving')}</p>}
    </div>
  );
}

/** The first way to say yes stands out; saying no never does. */
const look = (kind: 'yes' | 'other' | 'no') => buttonClass(kind === 'yes' ? 'primary' : kind === 'no' ? 'danger-ghost' : 'secondary');

interface RequestProps {
  item: ApprovalItem;
  onApprove: OnApprove;
  resolving?: boolean;
  /** Read-only surfaces (archived transcript, 0.6.7): every action disabled
   *  and the reason under them. */
  lockedReason?: string | undefined;
  /** The row of its buttons, for a page that watches whether they are seen. */
  actionsRef?: Ref<HTMLDivElement> | undefined;
}

/**
 * kimi-proxy's ACP adapter surfaces AskUserQuestion as a permission request
 * whose toolCall title is the bare string 'AskUserQuestion' (the question
 * text itself travels in the approval `reason`); normalize-kimi tags the
 * category 'other' and passes the answer options through as nativeOptions.
 * That title is the only marker the web layer can key on without host
 * changes — see kimi-proxy service.ts `permissionContentText`.
 */
function isKimiQuestion(item: ApprovalItem): boolean {
  return (item.nativeOptions?.length ?? 0) > 0 && item.title === 'AskUserQuestion';
}

/**
 * A request, and once it is answered the one line that says so.
 *
 * `resolving` is the app's in-flight signal for this card's resolve mutation:
 * while true the card is disabled and says so; the app re-enables it on
 * failure (the Host's error envelope surfaces the error).
 */
export function ApprovalCard({ item, onApprove, resolving: resolvingProp = false, lockedReason, actionsRef }: RequestProps) {
  const t = useChatUiT();
  const isQuestion = item.category === 'question' && item.questions && item.questions.length > 0;
  const isPlanExit = item.category === 'exit_plan_mode' && item.planActions && item.planActions.length > 0;
  const protocolActions = item.actions ?? [];
  const hasProtocolActions = protocolActions.length > 0;
  const isNative = !hasProtocolActions && (item.nativeOptions?.length ?? 0) > 0;
  const [inputValues, setInputValues] = useState<Record<string, string | boolean | string[]>>({});
  const [externalUrlOpened, setExternalUrlOpened] = useState(false);
  // A locked card (read-only transcript) behaves like a resolving one for
  // every action, with the reason in place of the resolving note.
  const resolving = resolvingProp || lockedReason !== undefined;
  const kimiQuestion = isKimiQuestion(item);
  const command = requestCommand(item);
  // Plan bodies are model-written markdown — repair spec-invalid tables the
  // same way the transcript renderer does.
  const planMarkdown = useMemo(
    () => (item.category === 'exit_plan_mode' && item.cmd ? normalizeGfmTables(item.cmd) : ''),
    [item.category, item.cmd],
  );
  const sessionScopeAllowed = (item.scopeOptions ?? ['once']).includes('session');

  // Resolved approvals and questions compress to a single line that reads
  // inline with the surrounding process rows.
  if (item.status !== 'pending') {
    return <ApprovalLine item={item} />;
  }

  // gian.proxy/2.0 §12 unified interaction card: any v2 signal (actions,
  // inputs, or an explicit presentation kind) takes this single rendering
  // path — kind label + subject + description + generic inputs + verbatim
  // action buttons. The legacy QuestionCard / KimiQuestionCard / plan /
  // generic branches below stay as v1-fallback-only paths.
  const isProtocol = hasProtocolActions || (item.inputs?.length ?? 0) > 0 || item.interactionKind !== undefined;
  if (isProtocol) {
    const answers = interactionAnswers(item.inputs, inputValues);
    const inputsReady = protocolInputsReady(item.inputs, inputValues);
    // The Go Host files a question by its category alone.
    const kind = item.interactionKind === 'question' || (item.interactionKind === undefined && item.category === 'question') ? 'question'
      : item.interactionKind === 'choice' ? 'choice'
      : item.interactionKind === 'confirmation' ? 'confirmation'
      : 'approval';
    return (
      <Request
        item={item} kind={kind} resolving={resolvingProp} lockedReason={lockedReason} actionsRef={actionsRef}
        actions={(
          <>
            {item.externalUrl && !externalUrlOpened && (
              <a
                className={buttonClass('secondary')}
                href={item.externalUrl}
                target="_blank"
                rel="noreferrer"
                onClick={() => setExternalUrlOpened(true)}
              >
                {t('transcript.approval.openReconnect')}
              </a>
            )}
            <ProtocolActions item={item} disabled={resolving} inputsReady={inputsReady} answers={answers} opened={externalUrlOpened} onApprove={onApprove} />
          </>
        )}
      >
        {command !== null ? <div className="cv-ask-cmd">{displayToolText(command)}</div>
          : item.cmd && <div className="cv-ask-text">{displayToolText(item.cmd)}</div>}
        {item.reason && item.reason !== command && <div className="cv-ask-why">{item.reason}</div>}
        {item.inputs && item.inputs.length > 0 && (
          <InteractionInputs
            approvalId={item.approvalId}
            inputs={item.inputs}
            values={inputValues}
            disabled={resolving}
            onChange={(id, value) => setInputValues(current => ({ ...current, [id]: value }))}
          />
        )}
      </Request>
    );
  }

  if (isQuestion) {
    return <QuestionCard item={item} onApprove={onApprove} resolving={resolvingProp} lockedReason={lockedReason} actionsRef={actionsRef} />;
  }

  if (kimiQuestion) {
    return <KimiQuestionCard item={item} onApprove={onApprove} resolving={resolvingProp} lockedReason={lockedReason} actionsRef={actionsRef} />;
  }

  // Bash gets a `$ ` prompt prefix; everything else just shows the value
  // (file path / URL / pattern / query) — no shell prefix to avoid the
  // "$ /Users/.../foo.ts" weirdness.
  const cmdPrefix = item.category === 'command' ? '$ ' : '';
  // Only surface "Allow session" when the category supports it (host
  // disables session scope for `other` / `exit_plan_mode` / `question`).
  const allowSession = sessionScopeAllowed;
  const button = (kind: 'yes' | 'other' | 'no', label: string, decision: ApprovalDecision, nativeOptionId?: string) => (
    <button
      key={nativeOptionId ?? decision}
      type="button"
      className={look(kind)}
      disabled={resolving}
      onClick={() => (nativeOptionId === undefined
        ? onApprove(item.approvalId, decision)
        : onApprove(item.approvalId, decision, undefined, { category: item.category, nativeOptionId }))}
    >
      {label}
    </button>
  );
  const native = isNative ? dangerLastNative(item.nativeOptions!) : [];
  const firstYes = native.find(option => !option.kind.startsWith('reject'));
  const actions = isNative ? native.map(option => {
    const rejected = option.kind.startsWith('reject');
    return button(rejected ? 'no' : option === firstYes ? 'yes' : 'other', option.label,
      rejected ? 'decline' : option.kind === 'allow_always' ? 'allow_session' : 'allow_once', option.optionId);
  }) : isPlanExit ? (
    <>
      {button('yes', t('transcript.approval.manualApprove'), 'accept_with_ask')}
      {button('other', t('transcript.approval.autoAccept'), 'accept_with_auto')}
      {button('no', t('transcript.approval.keepPlanning'), 'keep_planning')}
    </>
  ) : (
    <>
      {button('yes', t('transcript.approval.allowOnce'), 'allow_once')}
      {allowSession && button('other', t('transcript.approval.allowSession'), 'allow_session')}
      {button('no', t('transcript.approval.decline'), 'decline')}
    </>
  );
  return (
    <Request item={item} kind={isPlanExit ? 'plan' : 'approval'} resolving={resolvingProp} lockedReason={lockedReason} actionsRef={actionsRef} actions={actions}>
      {item.cmd && (
        item.category === 'exit_plan_mode'
          ? (
            <div className="cv-ask-plan">
              <div className="approval-plan-md">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: LinkAnchor as never }}>{planMarkdown}</ReactMarkdown>
              </div>
            </div>
          )
          : (
            <div className="cv-ask-cmd">
              {cmdPrefix && <span className="prompt">{cmdPrefix}</span>}
              {displayToolText(command ?? item.cmd)}
            </div>
          )
      )}
    </Request>
  );
}

/** The buttons an agent sends itself, the refusing ones last. */
function ProtocolActions({ item, disabled, inputsReady, answers, opened, onApprove }: {
  item: ApprovalItem;
  disabled: boolean;
  inputsReady: boolean;
  answers: ReturnType<typeof interactionAnswers>;
  opened: boolean;
  onApprove: OnApprove;
}) {
  const t = useChatUiT();
  const actions = dangerLast(item.actions ?? []);
  const yes = actions.find(action => action.style === 'primary')
    ?? actions.find(action => action.style !== 'danger' && actionDecision(action.id) !== 'decline');
  return (
    <>
      {actions.map(action => {
        const leaves = cancelsWithoutInputs(item, action.id);
        const signsIn = Boolean(item.externalUrl) && action.id === 'accept';
        return (
          <button
            key={action.id}
            type="button"
            className={look(action.style === 'danger' ? 'no' : action === yes ? 'yes' : 'other')}
            disabled={disabled || (!leaves && !inputsReady) || (signsIn && !opened)}
            onClick={() => onApprove(
              item.approvalId,
              leaves ? 'decline' : actionDecision(action.id),
              answers,
              { category: item.category, nativeOptionId: action.id },
            )}
          >
            {signsIn ? t('transcript.approval.confirmReconnect') : action.label}
          </button>
        );
      })}
    </>
  );
}

/** Danger-styled actions pin to the end of the row (stable partition). */
function dangerLast<T extends { style: 'primary' | 'secondary' | 'danger' }>(actions: T[]): T[] {
  return [...actions.filter(a => a.style !== 'danger'), ...actions.filter(a => a.style === 'danger')];
}

/** Reject-kind native options pin to the end of the row (stable partition). */
function dangerLastNative<T extends { kind: string }>(options: T[]): T[] {
  return [...options.filter(o => !o.kind.startsWith('reject')), ...options.filter(o => o.kind.startsWith('reject'))];
}

// Preserve legacy required-input behavior unless the producing Proxy explicitly
// opts into valueless cancellation. Rejection with feedback is not cancellation.
function cancelsWithoutInputs(item: ApprovalItem, actionId: string): boolean {
  return item.cancelInputOptionalActions?.includes(actionId) === true;
}

function actionDecision(actionId: string): ApprovalDecision {
  if (actionId.startsWith('reject') || ['decline', 'cancel', 'cancelled', 'dismiss'].includes(actionId)) {
    return 'decline';
  }
  if (actionId.includes('always') || actionId.includes('session')) return 'allow_session';
  return 'allow_once';
}

function interactionAnswers(
  inputs: ApprovalItem['inputs'],
  values: Record<string, string | boolean | string[]>,
): Record<string, string | boolean | string[]> | undefined {
  if (!inputs?.length) return undefined;
  const answers: Record<string, string | boolean | string[]> = {};
  for (const input of inputs) {
    const value = values[input.id];
    if (value === undefined) continue;
    answers[input.id] = value;
  }
  return Object.keys(answers).length > 0 ? answers : undefined;
}

function protocolInputsReady(
  inputs: ApprovalItem['inputs'],
  values: Record<string, string | boolean | string[]>,
): boolean {
  if (!inputs?.length) return true;
  return inputs.every(input => {
    if (!input.required) return true;
    const value = values[input.id];
    if (input.type === 'boolean') return typeof value === 'boolean';
    if (Array.isArray(value)) return value.length > 0;
    return typeof value === 'string' && value.trim().length > 0;
  });
}

function InteractionInputs({
  approvalId,
  inputs,
  values,
  disabled,
  onChange,
}: {
  approvalId: string;
  inputs: NonNullable<ApprovalItem['inputs']>;
  values: Record<string, string | boolean | string[]>;
  disabled: boolean;
  onChange: (id: string, value: string | boolean | string[]) => void;
}) {
  return (
    <div className="approval-inputs">
      {inputs.map(input => {
        const value = values[input.id];
        const description = input.description
          ? <span className="approval-input-desc">{input.description}</span>
          : null;
        if (input.type === 'boolean') {
          return (
            <label key={input.id} className="approval-input approval-input-bool">
              <input
                type="checkbox"
                className="ui-check"
                disabled={disabled}
                checked={value === true}
                onChange={event => onChange(input.id, event.target.checked)}
              />
              <span>{input.label}</span>
              {description}
            </label>
          );
        }
        if (input.type === 'single_select' || input.type === 'multi_select') {
          const multi = input.type === 'multi_select';
          const selected = Array.isArray(value) ? value : [];
          return (
            <div key={input.id} className="approval-input approval-input-select">
              <span>{input.label}</span>
              {description}
              <ul className="cv-asks">
                {(input.choices ?? []).map(choice => {
                  const picked = multi ? selected.includes(choice.value) : value === choice.value;
                  return (
                    <li key={choice.value} className="cv-ask" data-picked={picked ? 'true' : undefined}>
                      <label>
                        <input
                          className="ui-check"
                          type={multi ? 'checkbox' : 'radio'}
                          name={`approval-input-${approvalId}-${input.id}`}
                          disabled={disabled}
                          checked={picked}
                          onChange={event => {
                            if (multi) {
                              onChange(
                                input.id,
                                event.target.checked
                                  ? [...selected, choice.value]
                                  : selected.filter(item => item !== choice.value),
                              );
                            } else {
                              onChange(input.id, choice.value);
                            }
                          }}
                        />
                        <span>
                          <span className="cv-ask-label">{choice.displayName}</span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        }
        const multiline = input.type === 'multiline_text' || input.multiline;
        return (
          <label key={input.id} className="approval-input approval-input-text">
            <span>{input.label}</span>
            {description}
            {multiline ? (
              <textarea
                className="ui-input"
                disabled={disabled}
                placeholder={input.placeholder}
                value={typeof value === 'string' ? value : ''}
                onChange={event => onChange(input.id, event.target.value)}
              />
            ) : (
              <input
                className="ui-input"
                type={input.sensitive ? 'password' : 'text'}
                disabled={disabled}
                placeholder={input.placeholder}
                value={typeof value === 'string' ? value : ''}
                onChange={event => onChange(input.id, event.target.value)}
              />
            )}
          </label>
        );
      })}
    </div>
  );
}

/**
 * Resolved approval / question, compressed to a single line
 * (`.approval-line`) that mixes in with the process rows: ✓ (ok) / ✕
 * (danger) + subject (the command or the question text) + right note
 * (`Allowed once · by web` / the picked answer / `Declined · by web`).
 * Exported for the event feed, where a resolved interaction joins the live
 * tail as the same one-line summary.
 */
export function ApprovalLine({ item }: { item: ApprovalItem }) {
  const t = useChatUiT();
  // Only canonical approvals count as ok: an unknown/native outcome
  // ('resolved') is neutral — never the ✓ of an allow.
  const ok = item.status === 'approved-once' || item.status === 'approved-session';
  const command = requestCommand(item);
  let subject: React.ReactNode;
  let note: string;
  if (item.category === 'question') {
    subject = item.questions?.[0]?.question ?? item.title;
    note = item.status === 'declined'
      ? t('transcript.question.cancelled')
      : (item.answeredWith ?? t('transcript.question.answered'));
  } else {
    const label =
      item.status === 'approved-once' ? t('transcript.approval.allowedOnce') :
      item.status === 'approved-session' ? t('transcript.approval.allowedSession') :
      item.status === 'resolved' ? t('transcript.approval.resolved') :
      t('transcript.approval.declined');
    note = `${label} · ${t('transcript.approval.byWeb')}`;
    if (item.category === 'exit_plan_mode' || !item.cmd) {
      // A resolved plan is markdown — the title is the only one-line summary.
      subject = item.title;
    } else {
      subject = (
        <>
          {item.category === 'command' && <span className="prompt">$ </span>}
          {displayToolText(command ?? item.cmd)}
        </>
      );
    }
  }
  return (
    <div className="approval-line" data-transcript-interaction-id={item.approvalId}>
      <span className={`al-mark ${ok ? 'ok' : item.status === 'declined' ? 'no' : 'neutral'}`}>
        {ok ? '✓' : item.status === 'declined' ? '✕' : '·'}
      </span>
      <span className="al-subject" data-command={command !== null ? 'true' : undefined}>{subject}</span>
      <span className="al-note">{note}</span>
    </div>
  );
}

/**
 * Pending AskUserQuestion approval from the structured cc-proxy bridge,
 * tagged with `category='question'` plus parsed questions. Every option is a
 * row to click; "Other" is one more row with a field in it. One question at a
 * time (Back and Next); the answers of all of them go out together, as an
 * `answers` map keyed by question text.
 */
function QuestionCard({ item, onApprove, resolving: resolvingProp = false, lockedReason, actionsRef }: RequestProps) {
  const resolving = resolvingProp || lockedReason !== undefined;
  const t = useChatUiT();
  // Per-question selection state. Single-select stores the chosen label;
  // multi-select stores a list. "Other" (free text) lives in a parallel map.
  const [selections, setSelections] = useState<Record<string, string | string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  // Present one question at a time — mirrors how native Claude Code surfaces a
  // multi-question AskUserQuestion (one selector per question) rather than a
  // wall of them. Answers are still collected across all and submitted together.
  const [idx, setIdx] = useState(0);
  const questions = item.questions ?? [];

  const isAnswered = (q: { question: string; multiSelect?: boolean }): boolean => {
    const sel = selections[q.question];
    const free = other[q.question]?.trim();
    if (q.multiSelect) {
      return (Array.isArray(sel) && sel.length > 0) || !!free;
    }
    return (typeof sel === 'string' && sel.length > 0) || !!free;
  };
  const total = questions.length;
  const cur = questions[Math.min(idx, total - 1)];
  const curAnswered = cur ? isAnswered(cur) : false;
  const isLast = idx >= total - 1;

  function pickSingle(qText: string, label: string) {
    setSelections(prev => ({ ...prev, [qText]: label }));
  }

  function toggleMulti(qText: string, label: string) {
    setSelections(prev => {
      const current = Array.isArray(prev[qText]) ? prev[qText] as string[] : [];
      const next = current.includes(label)
        ? current.filter(x => x !== label)
        : [...current, label];
      return { ...prev, [qText]: next };
    });
  }

  function submit() {
    const answers: Record<string, string | string[]> = {};
    for (const q of questions) {
      const sel = selections[q.question];
      const free = other[q.question]?.trim();
      if (q.multiSelect) {
        const list = Array.isArray(sel) ? [...sel] : [];
        if (free) list.push(free);
        answers[q.question] = list;
      } else if (free) {
        answers[q.question] = free;
      } else if (typeof sel === 'string') {
        answers[q.question] = sel;
      }
    }
    onApprove(item.approvalId, 'allow_once', answers, { category: item.category });
  }

  const q = cur;
  const sel = q ? selections[q.question] : undefined;
  return (
    <Request
      item={item} kind="question" step={total > 1 ? `${idx + 1} / ${total}` : undefined}
      resolving={resolvingProp} lockedReason={lockedReason} actionsRef={actionsRef}
      actions={(
        <>
          {!isLast ? (
            <button type="button" className={buttonClass('primary')} disabled={!curAnswered || resolving} onClick={() => setIdx(i => Math.min(total - 1, i + 1))}>
              {t('transcript.question.next')}
            </button>
          ) : (
            <button type="button" className={buttonClass('primary')} disabled={!curAnswered || resolving} onClick={submit}>
              {t('common.submit')}
            </button>
          )}
          {idx > 0 && (
            <button type="button" className={buttonClass('secondary')} disabled={resolving} onClick={() => setIdx(i => Math.max(0, i - 1))}>
              {t('transcript.question.back')}
            </button>
          )}
          <button type="button" className={buttonClass('ghost')} disabled={resolving}
                  onClick={() => onApprove(item.approvalId, 'decline', undefined, { category: item.category })}>
            {t('common.cancel')}
          </button>
        </>
      )}
    >
      {q && (
        <>
          {q.header && <div className="cv-ask-why">{q.header}</div>}
          <div className="cv-ask-text">{q.question}</div>
          <ul className="cv-asks">
            {q.options.map((opt, oi) => {
              const isPicked = q.multiSelect
                ? Array.isArray(sel) && sel.includes(opt.label)
                : sel === opt.label;
              return (
                <li key={oi} className="cv-ask" data-picked={isPicked ? 'true' : undefined}>
                  <label>
                    <input
                      className="ui-check"
                      type={q.multiSelect ? 'checkbox' : 'radio'}
                      name={`q-${item.approvalId}-${idx}`}
                      checked={isPicked}
                      onChange={() => q.multiSelect
                        ? toggleMulti(q.question, opt.label)
                        : pickSingle(q.question, opt.label)}
                    />
                    <span>
                      <span className="cv-ask-label">{opt.label}</span>
                      {opt.description && (
                        <span className="cv-ask-desc">{opt.description}</span>
                      )}
                    </span>
                  </label>
                </li>
              );
            })}
            <li className="cv-ask cv-ask-other">
              <label>
                <span className="cv-ask-label">{t('transcript.question.other')}</span>
                <input
                  type="text"
                  className="ui-input"
                  placeholder={t('transcript.question.placeholder')}
                  value={other[q.question] ?? ''}
                  onChange={e => setOther(prev => ({ ...prev, [q.question]: e.target.value }))}
                />
              </label>
            </li>
          </ul>
        </>
      )}
    </Request>
  );
}

/**
 * Kimi's AskUserQuestion, which arrives as a nativeOptions approval (see
 * `isKimiQuestion`): one question, one answer, no words of your own. The
 * refusing option is the Cancel button (its click resolves with that option
 * id so ACP gets the executor's own reject choice); Submit sends the picked
 * `nativeOptionId`, no answers map.
 */
function KimiQuestionCard({ item, onApprove, resolving: resolvingProp = false, lockedReason, actionsRef }: RequestProps) {
  const resolving = resolvingProp || lockedReason !== undefined;
  const t = useChatUiT();
  const [picked, setPicked] = useState<string | null>(null);
  const options = item.nativeOptions ?? [];
  const acceptOptions = options.filter(o => !o.kind.startsWith('reject'));
  const rejectOption = options.find(o => o.kind.startsWith('reject'));
  const questionText = item.reason || item.title;
  return (
    <Request
      item={item} kind="question" resolving={resolvingProp} lockedReason={lockedReason} actionsRef={actionsRef}
      actions={(
        <>
          <button
            type="button"
            className={buttonClass('primary')}
            disabled={!picked || resolving}
            onClick={() => picked && onApprove(item.approvalId, 'allow_once', undefined, { category: item.category, nativeOptionId: picked })}
          >
            {t('common.submit')}
          </button>
          <button
            type="button"
            className={buttonClass('ghost')}
            disabled={resolving}
            onClick={() => onApprove(item.approvalId, 'decline', undefined, {
              category: item.category,
              ...(rejectOption ? { nativeOptionId: rejectOption.optionId } : {}),
            })}
          >
            {t('common.cancel')}
          </button>
        </>
      )}
    >
      <div className="cv-ask-text">{questionText}</div>
      <ul className="cv-asks">
        {acceptOptions.map(opt => (
          <li key={opt.optionId} className="cv-ask" data-picked={picked === opt.optionId ? 'true' : undefined}>
            <label>
              <input
                type="radio"
                className="ui-check"
                name={`kimi-q-${item.approvalId}`}
                disabled={resolving}
                checked={picked === opt.optionId}
                onChange={() => setPicked(opt.optionId)}
              />
              <span className="cv-ask-label">{opt.label}</span>
            </label>
          </li>
        ))}
      </ul>
    </Request>
  );
}

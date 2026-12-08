import { z } from 'zod';
import type { NativeApprovalOption } from '@gian/shared';
import { questionResponseSchema, type QuestionResponse } from '@gian/shared/bot-channel';

const input = questionResponseSchema.shape.inputs.element.strip();
const legacyQuestion = z.object({
  question: z.string().min(1),
  multiSelect: z.boolean(),
  options: z.array(z.object({ label: z.string() })),
});
const planAction = z.enum(['accept_with_auto', 'accept_with_ask', 'keep_planning']);
const decisionLabels = {
  allow_once: 'Allow once',
  allow_session: 'Allow for this session',
  decline: 'Decline',
  accept_with_auto: 'Accept with auto mode',
  accept_with_ask: 'Accept and ask before edits',
  keep_planning: 'Keep planning',
};

/** The identifier sent to the executor is always the advertised optionId. The
 * decision field is the compatibility field required by approval:resolve. */
export function approvalResponse(
  native: readonly NativeApprovalOption[] | undefined,
  payload: Record<string, unknown> | undefined,
  isQuestion: boolean,
): QuestionResponse {
  const rawInputs = payload?.inputs ?? [];
  const parsed = z.array(input).safeParse(rawInputs);
  const questions = z.array(legacyQuestion).safeParse(payload?.questions ?? []);
  if (!parsed.success || !questions.success) return { choices: [], inputs: [] };
  const inputs = parsed.data.length
    ? parsed.data
    : questions.data.map((q) => ({
        id: q.question,
        label: q.question,
        type: q.multiSelect ? ('multi_select' as const) : ('single_select' as const),
        required: true,
        choices: q.options.map((o) => ({ value: o.label, displayName: o.label })),
      }));
  if (native?.length) {
    const cancel = Array.isArray(payload?.cancelInputOptionalActions) ? payload.cancelInputOptionalActions : [];
    return {
      inputs,
      choices: native.map((option) => ({
        kind: 'native',
        optionId: option.optionId,
        label: option.label,
        decision:
          cancel.includes(option.optionId) ||
          ['reject_once', 'reject_always', 'decline', 'cancel', 'dismiss'].includes(option.kind)
            ? 'decline'
            : ['allow_always', 'allow_session'].includes(option.kind)
              ? 'allow_session'
              : 'allow_once',
      })),
    };
  }
  // A native action without an entry in the Host's pending native-option
  // registry cannot be submitted through respondApproval.
  if (Array.isArray(payload?.actions) && payload.actions.length) return { choices: [], inputs };
  const plan = z.array(planAction).safeParse(payload?.planActions ?? []);
  if (!plan.success) return { choices: [], inputs };
  // A structured PA/provider question requires its original answer fields.
  const decisions: Array<keyof typeof decisionLabels> = plan.data.length
    ? plan.data
    : isQuestion && !inputs.length
      ? []
      : !isQuestion && Array.isArray(payload?.scopeOptions) && payload.scopeOptions.includes('session')
        ? ['allow_once', 'allow_session', 'decline']
        : ['allow_once', 'decline'];
  return {
    inputs,
    choices: decisions.map((decision) => ({ kind: 'decision', decision, label: decisionLabels[decision] })),
  };
}

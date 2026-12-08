import type { ConfigOption, ConfigValue } from '@gian/shared';

/** Native ids of the "no approval prompts" mode, per Agent family: Codex,
 *  Claude Code, the ACP Agents (Kimi, ZCode…) and Grok (`always_approve`). */
const KNOWN_FULL_ACCESS = ['full-access', 'bypassPermissions', 'yolo', 'always_approve'] as const;
/** Fallback for Agents whose id is unknown: the advertised label or hint. */
const FULL_ACCESS_HINT = /\bfull access\b|\bbypass\b|\byolo\b|\balways approve\b|skip (all )?(permission|approval)/i;

export interface FullAccessConfig {
  session?: Record<string, ConfigValue>;
  turn?: Record<string, ConfigValue>;
}

/**
 * The owner's choice for assistants (0.7.0): an assistant's own chat and the
 * Workers it starts run with Full access, so supervised work does not stall
 * on approval prompts nobody is watching. Returns the exact Agent's mode
 * option set to its full-access choice, or null when the Agent advertises
 * no such choice (it then keeps its saved default).
 */
export function fullAccessConfig(options: readonly ConfigOption[]): FullAccessConfig | null {
  const modes = options.filter(option => option.role === 'approval_mode' || option.role === 'execution_mode');
  if (modes.length !== 1) return null;
  const option = modes[0]!;
  const choices = option.choices ?? [];
  const choice = KNOWN_FULL_ACCESS
    .map(value => choices.find(candidate => candidate.value === value))
    .find(candidate => candidate !== undefined)
    ?? choices.find(candidate => FULL_ACCESS_HINT.test(`${candidate.displayName ?? ''} ${candidate.description ?? ''}`));
  if (!choice) return null;
  return option.binding === 'session'
    ? { session: { [option.id]: choice.value } }
    : { turn: { [option.id]: choice.value } };
}

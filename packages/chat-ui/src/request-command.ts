import type { ApprovalItem } from './types.js';

/** Tools that run what they are given: their name says nothing, the words under
 *  it are the command. */
const SHELL = /^(?:bash|shell|terminal|exec(?:ute)?(?:_command)?|run(?:_shell)?_command)$/i;

/** An agent's own words, not a command: "Run the migration now?", "Run all
 *  tests." (`git add .` ends with a point of its own.) */
const SENTENCE = /^(?:the|all|an?|this|these|that|those|it|my|your|our|every|some|again)\b|[\p{L}\p{N})"'`][.?!\u2026]+$/iu;

/**
 * What a request wants to run, word for word, or null when it is about
 * something else or nobody can be sure: its title then stands whole, in words.
 * It is what the owner decides on, so it has to be told from the words around
 * it. Agents put it in different places, and the Go Host hands on only their
 * title and description: Codex says "Run git push", Antigravity "Run" and the
 * name of a tool, others quote it ("Execute `git push`") or name their shell
 * and describe the command.
 */
export function requestCommand(item: ApprovalItem): string | null {
  if (item.category === 'question' || item.category === 'exit_plan_mode'
    || item.interactionKind === 'question' || item.interactionKind === 'choice') return null;
  if (item.cmd && (item.category === 'command' || item.hasSubject)) return item.cmd;
  // Something to agree to in words, not a permission.
  if (item.interactionKind === 'confirmation') return null;
  const title = item.title.trim();
  if (SHELL.test(title)) return item.reason || null;
  // Any other verb says what happens to the quoted thing: it has to stay.
  const quoted = /^(?:(?:run|execute) )?`([^`]+)`$/i.exec(title)?.[1];
  if (quoted) return quoted;
  const run = /^Run (\S[\s\S]*)$/.exec(title)?.[1];
  return run && !SENTENCE.test(run) ? run : null;
}

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CommandExecutionData,
  EventEnvelope,
  PaCheckFact,
  PaCommandFact,
  PaLinkFact,
  PaWorkerFacts,
} from '@gian/shared';
import { runGit } from '../workspace/git-runner.js';

/**
 * What a Worker's delivery produced, from facts Gian can observe itself: the
 * Worker's checkout before and after (Git), the commands it ran with their
 * exit codes, recognised check runners, and pull/merge request links. Nothing
 * here asks the Worker's model.
 */

/** The checkout at the start of a delivery. */
export interface WorkerBaseline {
  head: string;
  /** Uncommitted changes then, as `added\tremoved` per path. */
  changed: Record<string, string>;
  untracked: string[];
}

const MAX_COMMANDS = 50;
const MAX_LISTED_FILES = 200;
const MAX_UNTRACKED = 5_000;
const GIT_TIMEOUT_MS = 15_000;

function numstat(output: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const line of output.split('\n')) {
    const [added, removed, ...rest] = line.split('\t');
    const path = rest.join('\t');
    if (path && added !== undefined && removed !== undefined) files.set(path, added + '\t' + removed);
  }
  return files;
}
const count = (value: string | undefined): number | null =>
  value === undefined || value === '-' ? null : Number.isFinite(Number(value)) ? Number(value) : null;

/** Null when the directory is not a Git checkout with a commit. */
export async function captureBaseline(cwd: string): Promise<WorkerBaseline | null> {
  try {
    const head = (await runGit(cwd, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: GIT_TIMEOUT_MS })).stdout.trim();
    if (!head) return null;
    const diff = await runGit(cwd, ['diff', '--numstat', '--no-renames', 'HEAD'], { timeoutMs: GIT_TIMEOUT_MS });
    const others = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], {
      timeoutMs: GIT_TIMEOUT_MS,
      truncateStdout: true,
    });
    return {
      head,
      changed: Object.fromEntries(numstat(diff.stdout)),
      untracked: others.stdout.split('\0').filter(Boolean).slice(0, MAX_UNTRACKED),
    };
  } catch {
    return null;
  }
}

function lineCount(path: string): number | null {
  try {
    if (statSync(path).size > 1_000_000) return null;
    const text = readFileSync(path);
    if (text.includes(0)) return null;
    const lines = text.toString('utf8').split('\n').length;
    return text.length && text[text.length - 1] === 0x0a ? lines - 1 : lines;
  } catch {
    return null;
  }
}

/** The files the delivery changed: the checkout now against its start, less
 *  what was already changed then. Null when it cannot be measured. */
export async function measureFiles(cwd: string, baseline: WorkerBaseline): Promise<PaWorkerFacts['files'] | null> {
  try {
    const diff = await runGit(cwd, ['diff', '--numstat', '--no-renames', baseline.head], { timeoutMs: GIT_TIMEOUT_MS });
    const changed: Array<{ path: string; added: number | null; removed: number | null }> = [];
    for (const [path, stat] of numstat(diff.stdout)) {
      if (baseline.changed[path] === stat) continue; // as it was at the start
      const [added, removed] = stat.split('\t');
      changed.push({ path, added: count(added), removed: count(removed) });
    }
    const before = new Set(baseline.untracked);
    const others = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], {
      timeoutMs: GIT_TIMEOUT_MS,
      truncateStdout: true,
    });
    for (const path of others.stdout.split('\0').filter(Boolean)) {
      if (before.has(path)) continue;
      changed.push({ path, added: lineCount(join(cwd, path)), removed: 0 });
    }
    return { changed: changed.slice(0, MAX_LISTED_FILES), total: changed.length, shared: false };
  } catch {
    return null;
  }
}

/**
 * Tools that run a shell command, by the name an Agent gives them: `Bash`
 * (Claude Code, Kimi, ZCode), `bash` (DSH), the ACP kind `execute` (Grok,
 * and Antigravity when its input names no command) and other common names.
 * Codex, and Antigravity otherwise, send command activities of their own.
 */
const SHELL_TOOLS = new Set([
  'bash', 'shell', 'sh', 'zsh', 'execute', 'exec', 'exec_command', 'shell_command', 'local_shell',
  'run_shell_command', 'run_command', 'run_terminal_cmd', 'run_terminal_command', 'terminal',
]);
const COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'command_line'] as const;

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const exitCodeIn = (value: unknown): number | null => {
  const data = record(value);
  for (const key of ['exitCode', 'exit_code']) if (Number.isInteger(data[key])) return data[key] as number;
  return null;
};

/** A tool input's command: an object, or its JSON text once complete
 *  (streamed partial input is not a command yet). */
function commandIn(input: unknown): string | null {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const data = record(value);
  for (const key of COMMAND_KEYS) {
    const command = data[key];
    if (typeof command === 'string' && command.trim()) return command;
    if (Array.isArray(command) && command.length && command.every((part) => typeof part === 'string'))
      return command.join(' ');
  }
  return null;
}

/** The text of a tool's output: plain text, content blocks (also as their
 *  JSON text), or a record of stdout/stderr/output. */
function textOf(value: unknown, depth = 0): string {
  if (depth > 3 || value === null || value === undefined) return '';
  if (typeof value === 'string') {
    if (/^\s*[["]/.test(value)) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed === 'string' || (Array.isArray(parsed) && parsed.every((item) => record(item).type === 'text')))
          return textOf(parsed, depth + 1);
      } catch {
        // Plain text.
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => textOf(item, depth + 1)).filter(Boolean).join('\n');
  const data = record(value);
  if (typeof data.text === 'string') return data.text;
  if (data.truncated === true && typeof data.preview === 'string') return data.preview;
  return ['stdout', 'stderr', 'output', 'aggregatedOutput', 'content']
    .map((key) => textOf(data[key], depth + 1))
    .filter(Boolean)
    .join('\n');
}

/** An exit code an Agent states in a failed command's output: Claude Code's
 *  "Exit code 1" first line, Kimi's "Command failed with exit code: 1." last. */
function statedExitCode(output: string): number | null {
  const first = /^Exit code (\d+)$/.exec(output.trimStart().split('\n')[0]?.trim() ?? '');
  if (first) return Number(first[1]);
  const last = /\bexit(?:ed)? (?:with )?code:? (\d+)\.?$/i.exec(output.trimEnd().split('\n').at(-1)?.trim() ?? '');
  return last ? Number(last[1]) : null;
}

interface CommandRun {
  command: string | null;
  status: PaCommandFact['status'];
  exitCode: number | null;
  output: string;
  /** Started in the background: its result comes later, if at all. */
  background?: boolean;
}

/**
 * Commands the Worker ran, newest kept, each in the last state its Agent
 * reported: command activities, and shell tool activities, whose command
 * comes from the tool input (complete, not a streamed partial) and whose
 * output, status and exit code come with the result. An Agent may send the
 * input and the result in different updates of the same activity.
 */
export function commandsFrom(envelopes: readonly EventEnvelope[]): Array<PaCommandFact & { output: string }> {
  const runs = new Map<string, CommandRun>();
  const update = (id: string, run: CommandRun) => {
    runs.delete(id);
    runs.set(id, run);
  };
  for (const env of envelopes) {
    const raw = record(env.data);
    const presentation = record(record(raw.presentation).data);
    const details = record(raw.details);
    const prior = runs.get(env.call_id);
    if (env.display?.type === 'activity.command') {
      const data = record(env.display.data) as Partial<CommandExecutionData>;
      const output = [data.stdout, data.stderr].filter((text) => typeof text === 'string' && text).join('\n');
      const status = data.status === 'success' || data.status === 'error' ? data.status : 'running';
      update(env.call_id, {
        command: typeof data.command === 'string' && data.command.trim() ? data.command : (prior?.command ?? null),
        status,
        exitCode:
          (typeof data.exitCode === 'number' ? data.exitCode : null) ??
          exitCodeIn(presentation) ??
          exitCodeIn(details.item) ??
          exitCodeIn(details.output) ??
          (status === 'error' ? statedExitCode(output) : null),
        output: output || (prior?.output ?? ''),
      });
      continue;
    }
    if (env.display?.type !== 'activity.tool') continue;
    const tool = record(env.display.data);
    const name = String(presentation.name ?? tool.kind ?? '');
    // A later update of a shell tool may name it otherwise (DSH names its
    // result by the call id).
    if (!SHELL_TOOLS.has(name.toLowerCase()) && !prior) continue;
    const input = presentation.input ?? tool.input ?? details.input ?? (commandIn(details) ? details : undefined);
    const result = [
      textOf(presentation.output ?? tool.output),
      textOf(presentation.error),
      textOf(details.output) || textOf(details.outputDelta),
    ]
      .filter(Boolean)
      .join('\n');
    const output = result || (typeof raw.summary === 'string' ? raw.summary : '') || (prior?.output ?? '');
    let status: PaCommandFact['status'] =
      tool.status === 'success' || tool.status === 'error'
        ? tool.status
        : raw.status === 'succeeded'
          ? 'success'
          : raw.status === 'failed' || raw.status === 'cancelled'
            ? 'error'
            : 'running';
    const background = record(input).run_in_background === true || !!prior?.background;
    if (background) status = 'running';
    const exitCode =
      exitCodeIn(presentation) ??
      exitCodeIn(details) ??
      exitCodeIn(details.output) ??
      exitCodeIn(presentation.output) ??
      (status === 'error' ? statedExitCode(output) : null);
    update(env.call_id, {
      command: commandIn(input) ?? prior?.command ?? null,
      status,
      exitCode: exitCode ?? (status === 'running' ? null : (prior?.exitCode ?? null)),
      output,
      background,
    });
  }
  return [...runs.values()]
    .filter((run): run is CommandRun & { command: string } => !!run.command)
    .slice(-MAX_COMMANDS)
    .map((run) => ({
      command: run.command.length > 500 ? run.command.slice(0, 500) + '…' : run.command,
      exitCode: run.exitCode,
      status: run.status,
      output: run.output.slice(-4_000),
    }));
}

const RUNNERS: Array<[PaCheckFact['kind'], RegExp]> = [
  ['typecheck', /\b(tsc|vue-tsc|mypy|pyright)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?(typecheck|type-check|tsc)\b/],
  ['lint', /\b(eslint|ruff|flake8|pylint|golangci-lint|rubocop|stylelint|swiftlint|shellcheck)\b|\bcargo\s+clippy\b|\bbiome\s+(lint|check)\b|\bprettier\s+(--check|-c)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?lint\b/],
  ['test', /\b(vitest|jest|pytest|mocha|rspec|phpunit|ctest)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\bnode\s+--test\b|\b(go|cargo|deno|swift|dotnet)\s+test\b|\bplaywright\s+test\b|\b(mvn|gradle|gradlew)\b.*\btest\b/],
  ['build', /\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|\b(cargo|go|swift|dotnet)\s+build\b|\b(vite|next|webpack|tsup|esbuild)\s+build\b|\bxcodebuild\b|\b(mvn|gradle|gradlew)\b.*\b(package|install|assemble|build)\b|^make\b/],
];

/** Test counts, only when the output states them. `# pass 2` is TAP, and
 *  `ℹ pass 2` Node's own test reporter. */
function testCounts(output: string): { passed?: number; failed?: number } {
  const tapPass = /^\s*[#ℹ] pass (\d+)\s*$/m.exec(output);
  const tapFail = /^\s*[#ℹ] fail (\d+)\s*$/m.exec(output);
  if (tapPass) return { passed: Number(tapPass[1]), ...(tapFail ? { failed: Number(tapFail[1]) } : {}) };
  const passed = [...output.matchAll(/\b(\d+)\s+(?:passed|passing)\b/gi)].at(-1);
  const failed = [...output.matchAll(/\b(\d+)\s+(?:failed|failing)\b/gi)].at(-1);
  return {
    ...(passed ? { passed: Number(passed[1]) } : {}),
    ...(failed ? { failed: Number(failed[1]) } : {}),
  };
}

/** Test, lint, typecheck and build runs, recognised by command. Passed or
 *  failed from the exit code; counts only when the output states them. */
export function checksFrom(commands: ReadonlyArray<PaCommandFact & { output?: string }>): PaCheckFact[] {
  const checks: PaCheckFact[] = [];
  for (const command of commands) {
    const kind = RUNNERS.find(([, pattern]) => pattern.test(command.command))?.[0];
    if (!kind) continue;
    const status: PaCheckFact['status'] =
      command.exitCode !== null
        ? command.exitCode === 0
          ? 'passed'
          : 'failed'
        : command.status === 'success'
          ? 'passed'
          : command.status === 'error'
            ? 'failed'
            : 'running';
    checks.push({
      kind,
      command: command.command,
      status,
      ...(kind === 'test' && status !== 'running' ? testCounts(command.output ?? '') : {}),
    });
  }
  return checks;
}

/** Pull and merge request links seen in the given texts. */
export function linksFrom(texts: readonly string[]): PaLinkFact[] {
  const links = new Map<string, PaLinkFact>();
  for (const text of texts) {
    for (const m of text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/g))
      links.set(m[0], { kind: 'pull_request', url: m[0], number: Number(m[1]) });
    for (const m of text.matchAll(/https:\/\/[\w.-]+(?:\/[\w.-]+)+\/-\/merge_requests\/(\d+)/g))
      links.set(m[0], { kind: 'merge_request', url: m[0], number: Number(m[1]) });
  }
  return [...links.values()].slice(0, 10);
}

export async function workerFacts(input: {
  cwd: string | null;
  baseline: WorkerBaseline | null;
  envelopes: readonly EventEnvelope[];
  finalText: string;
  shared: boolean;
}): Promise<PaWorkerFacts> {
  const commands = commandsFrom(input.envelopes);
  const files = input.cwd && input.baseline ? await measureFiles(input.cwd, input.baseline) : null;
  return {
    files: files ? { ...files, shared: input.shared } : null,
    commands: commands.map(({ output: _output, ...command }) => command),
    checks: checksFrom(commands),
    links: linksFrom([input.finalText, ...commands.flatMap((c) => [c.command, c.output])]),
  };
}

/** One compact line for the bot about what a Worker produced. */
export function factsLine(facts: PaWorkerFacts | null | undefined): string | null {
  if (!facts) return null;
  const parts: string[] = [];
  if (facts.files)
    parts.push(
      `${facts.files.total} file${facts.files.total === 1 ? '' : 's'} changed` +
        (facts.files.total
          ? ' (' +
            facts.files.changed
              .slice(0, 8)
              .map((f) => `${f.path}${f.added !== null ? ` +${f.added}` : ''}${f.removed !== null ? ` -${f.removed}` : ''}`)
              .join(', ') +
            (facts.files.total > 8 ? ', …' : '') +
            ')'
          : '') +
        (facts.files.shared ? ' [checkout shared with another Worker]' : ''),
    );
  for (const check of facts.checks)
    parts.push(
      `${check.kind} ${check.status}` +
        (check.passed !== undefined || check.failed !== undefined
          ? ` (${[check.passed !== undefined ? `${check.passed} passed` : '', check.failed !== undefined ? `${check.failed} failed` : ''].filter(Boolean).join(', ')})`
          : '') +
        ` \`${check.command}\``,
    );
  const failed = facts.commands.filter((c) => (c.exitCode !== null ? c.exitCode !== 0 : c.status === 'error'));
  if (facts.commands.length)
    parts.push(`${facts.commands.length} command${facts.commands.length === 1 ? '' : 's'} run${failed.length ? `, ${failed.length} failed` : ''}`);
  for (const link of facts.links) parts.push(link.url);
  return parts.length ? 'Facts: ' + parts.join('; ') : null;
}

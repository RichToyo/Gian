/**
 * Agent Launch Command Management, the pure part (v0.8.2 WS-4c,
 * agents-page.md §4–7): shell-style quoting and parsing without a shell,
 * argument chips, the editable draft, client-side validation (V8–V11), the
 * mapping of the Host's validation issues onto rows (BE-1 `LOCKED_ARG`,
 * `LOCKED_ENV`, …), the PUT / preview bodies, reset, duplicate and the
 * masked command preview.
 *
 * The rules mirror the Host (packages/host-go/internal/agentlaunch, BE-1):
 * `ParseArgsText`, `ValidateLaunchConfig` and `prepareLaunchMutation`. The
 * Host stays the authority; this module only answers early and maps the
 * Host's answer back onto the editor.
 *
 * Secrets: a draft holds a secret value only while the user types it (it
 * lives in component state). `buildLaunchPatch` sends it once; a stored
 * secret the user did not replace is sent as `{ key, secret: true }` without
 * a value, which the Host reads as "keep the stored value". The preview body
 * never carries a secret value. No function here logs or stores anything.
 */
import type {
  AgentLaunchConfig,
  AgentLaunchEnvPreviewEntry,
  AgentLaunchLockedArgSpec,
  AgentLaunchPreview,
  AgentLaunchSuggestedArgSpec,
  AgentLaunchValidationResult,
  ProviderLaunchCatalog,
} from '@gian/shared';
import { officialAgent } from './official-agents.js';

export const MAX_CUSTOM_ARGS = 128;
export const MAX_ARG_BYTES = 16 * 1024;
export const MAX_ENV_COUNT = 128;
export const MAX_ENV_VALUE_BYTES = 32 * 1024;
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** What the preview and the editor show for any secret value. */
export const SECRET_MASK = '••••';
/**
 * Whether the Launch tab may edit an Agent's arguments and environment.
 * The Host decides whenever it says anything: its provider catalog first,
 * then the `supported` flag of the launch config it returned, then the one on
 * the Agent itself. Only when all three are absent (an older Host) does the
 * client go by its own list of Agents. An explicit `supported: false` from the
 * Host is never overridden by it.
 */
export function launchProviderSupported(input: {
  catalog: Pick<ProviderLaunchCatalog, 'supported'> | null | undefined;
  hostLaunch: Pick<AgentLaunchConfig, 'supported'> | null | undefined;
  agentLaunch: Pick<AgentLaunchConfig, 'supported'> | null | undefined;
  providerKey: string;
}): boolean {
  if (input.catalog) return input.catalog.supported;
  return input.hostLaunch?.supported ?? input.agentLaunch?.supported ?? officialAgent(input.providerKey)?.launch === true;
}

/** Keys the spec reserves on top of the Host catalog (V11): HOME and PATH. */
const CLIENT_RESERVED_ENV = ['HOME', 'PATH'];

const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).length;

// ── Quoting and parsing (never through a shell) ──────────────────────────────

export type ArgsParseResult =
  | { ok: true; args: string[] }
  | { ok: false; code: 'UNCLOSED_QUOTE' | 'INVALID_ESCAPE'; index: number };

/**
 * Splits shell-style text into an argv list the way the Host does
 * (`agentlaunch.ParseArgsText`): whitespace separates, single quotes are
 * literal, double quotes allow backslash escapes, a backslash outside quotes
 * escapes the next character. No expansion of any kind.
 */
export function parseArgsText(raw: string): ArgsParseResult {
  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const ch of raw) {
    if (escaped) {
      current += ch;
      escaped = false;
      inToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (escaped) return { ok: false, code: 'INVALID_ESCAPE', index: args.length };
  if (quote) return { ok: false, code: 'UNCLOSED_QUOTE', index: args.length };
  if (inToken) args.push(current);
  return { ok: true, args };
}

const SAFE_TOKEN = /^[A-Za-z0-9_@%+=:,./~^-]+$/;

/** One argument as shell-quoted text that `parseArgsText` reads back unchanged. */
export function quoteArg(arg: string): string {
  if (arg === '') return "''";
  if (SAFE_TOKEN.test(arg)) return arg;
  if (!/["\\$`\n]/.test(arg)) return `"${arg}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The argv list as one shell-quoted line ("Edit as text"). */
export function formatArgs(args: readonly string[]): string {
  return args.map(quoteArg).join(' ');
}

/**
 * A pasted flag with an unclosed quote kept as one token (`--note "draft`):
 * the Host's `hasUnbalancedInlineQuote`, which reports it as UNCLOSED_QUOTE.
 */
export function hasUnbalancedInlineQuote(arg: string): boolean {
  if (!arg.startsWith('-')) return false;
  let quote: string | null = null;
  let escaped = false;
  for (const ch of arg) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
  }
  return quote !== null;
}

/** How a token reads in a chip: raw when it is a broken paste, else quoted. */
export function displayToken(token: string): string {
  return hasUnbalancedInlineQuote(token) || isUnclosedQuoteToken(token) ? token : quoteArg(token);
}

/**
 * A chip typed with an opening quote it never closed (`"unfinished`, after
 * Space already committed `--note`): the add field keeps the raw text as one
 * token, and the editor reports it as UNCLOSED_QUOTE so it is fixed rather
 * than saved with a stray quote. Stricter than the Host, which only checks
 * `-`-prefixed tokens: an argument that starts with one unpaired quote is
 * treated as a typing slip.
 */
export function isUnclosedQuoteToken(arg: string): boolean {
  return /^["']/.test(arg) && !parseArgsText(arg).ok;
}

/** `--flag=value` → `--flag`; anything else unchanged (the Host's `splitFlagToken`). */
export function flagName(token: string): string {
  if (token.startsWith('-')) {
    const eq = token.indexOf('=');
    if (eq > 0) return token.slice(0, eq);
  }
  return token;
}

// ── Catalog lookups ─────────────────────────────────────────────────────────

function lockedSpec(catalog: ProviderLaunchCatalog | null, flag: string): AgentLaunchLockedArgSpec | undefined {
  return catalog?.lockedArgs.find(spec => spec.flag === flag || spec.aliases?.includes(flag));
}

function suggestedSpec(catalog: ProviderLaunchCatalog | null, flag: string): AgentLaunchSuggestedArgSpec | undefined {
  return catalog?.suggestedArgs.find(spec => spec.flag === flag || spec.aliases?.includes(flag));
}

/** The Host's locked-environment rule: prefixes compare upper-case, keys exactly. */
export function lockedEnvReason(catalog: ProviderLaunchCatalog | null, key: string): string | null {
  for (const spec of catalog?.lockedEnv ?? []) {
    if (spec.prefix ? key.toUpperCase().startsWith(spec.key.toUpperCase()) : key === spec.key) return spec.reason;
  }
  if (CLIENT_RESERVED_ENV.includes(key)) return 'Managed by Gian.';
  if (!catalog && key.toUpperCase().startsWith('GIAN_')) return 'Managed by Gian.';
  return null;
}

// ── Argument chips ──────────────────────────────────────────────────────────

/** One chip: a flag and its value, or a single token. `start` is its argv index. */
export interface ArgChip {
  start: number;
  tokens: string[];
}

/**
 * Groups an argv list into chips: a flag takes the next token as its value
 * when the catalog says it takes one, or, for a flag the catalog does not
 * know, when the next token is not a flag. `--flag=value` stays one chip.
 */
export function groupArgs(args: readonly string[], catalog: ProviderLaunchCatalog | null): ArgChip[] {
  const chips: ArgChip[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    const next = args[index + 1];
    let takesNext = false;
    if (token.startsWith('-') && !token.includes('=') && next !== undefined && !next.startsWith('-') && !hasUnbalancedInlineQuote(token)) {
      const spec = lockedSpec(catalog, token) ?? suggestedSpec(catalog, token);
      takesNext = spec ? spec.takesValue : true;
    }
    if (takesNext) {
      chips.push({ start: index, tokens: [token, next!] });
      index++;
    } else {
      chips.push({ start: index, tokens: [token] });
    }
  }
  return chips;
}

export function chipLabel(chip: Pick<ArgChip, 'tokens'>): string {
  return chip.tokens.map(displayToken).join(' ');
}

/** Removes one chip from the argv list. */
export function removeChip(args: readonly string[], chip: ArgChip): string[] {
  return [...args.slice(0, chip.start), ...args.slice(chip.start + chip.tokens.length)];
}

/** Moves chip `from` to position `to` (chip indexes) and returns the new argv list. */
export function moveChip(args: readonly string[], chips: readonly ArgChip[], from: number, to: number): string[] {
  if (from === to || from < 0 || to < 0 || from >= chips.length || to >= chips.length) return [...args];
  const order = chips.map(chip => chip.tokens);
  const [moved] = order.splice(from, 1);
  order.splice(to, 0, moved!);
  return order.flat();
}

/**
 * What the chip input commits: the parsed tokens, or the raw text as one
 * token when it does not parse (the Host reports it, V8), never nothing.
 */
export function commitChipText(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parsed = parseArgsText(trimmed);
  return parsed.ok ? parsed.args : [trimmed];
}

/** Space commits a chip only outside quotes. */
export function quotesBalanced(text: string): boolean {
  return parseArgsText(text).ok;
}

// ── Draft ───────────────────────────────────────────────────────────────────

export interface EnvDraftRow {
  /** Stable local id (React key, issue target). */
  id: string;
  key: string;
  secret: boolean;
  /** The plain value, or a secret value typed in this session (never one from the Host). */
  value: string;
  /** The Host holds a value for this secret. */
  stored: boolean;
  /** The user chose Replace… on a stored secret. */
  replace: boolean;
  /** As saved (`stored`: the Host held a value); null for a row added in this session. */
  saved: { key: string; secret: boolean; value: string; stored: boolean } | null;
}

/**
 * A secret row without a value ("Not set"): a key kept with no value, as
 * Duplicate leaves them and as a new secret row starts. It saves as
 * `{ key, secret: true, unset: true }` and is left out of the spawn and the
 * preview until a value is saved.
 */
export function isNotSet(row: Pick<EnvDraftRow, 'secret' | 'stored' | 'value'>): boolean {
  return row.secret && !row.stored && row.value === '';
}

export interface LaunchDraft {
  args: string[];
  env: EnvDraftRow[];
}

let rowSeq = 0;
/** A new environment row; Secret starts on for credential-looking keys (§6). */
export function newEnvRow(key = '', value = ''): EnvDraftRow {
  rowSeq += 1;
  return { id: `env-new-${rowSeq}`, key, secret: looksSecret(key), value, stored: false, replace: false, saved: null };
}

/** `*TOKEN*`, `*KEY*`, `*SECRET*`, `*PASSWORD*` (§6). */
export function looksSecret(key: string): boolean {
  return /TOKEN|KEY|SECRET|PASSWORD/i.test(key);
}

/** The editable draft for a saved, redacted launch configuration. */
export function draftFromConfig(config: AgentLaunchConfig | null | undefined): LaunchDraft {
  if (!config) return { args: [], env: [] };
  const entries = config.env?.length
    ? config.env
    : [
        ...Object.entries(config.customEnv ?? {}).map(([key, value]) => ({ key, value, secret: false })),
        ...(config.secretEnvKeys ?? []).map(key => ({ key, secret: true, hasValue: true })),
      ].sort((a, b) => a.key.localeCompare(b.key));
  const env = entries.map((entry, index): EnvDraftRow => {
    const secret = entry.secret === true;
    // Defense in depth: a secret value never enters the draft, even if a Host sent one.
    const value = secret ? '' : String(('value' in entry ? entry.value : undefined) ?? '');
    return {
      id: `env-${index}-${entry.key}`,
      key: entry.key,
      secret,
      value,
      stored: secret && ('hasValue' in entry ? entry.hasValue !== false : true),
      replace: false,
      saved: { key: entry.key, secret, value, stored: secret && ('hasValue' in entry ? entry.hasValue !== false : true) },
    };
  });
  return { args: [...(config.customArgs ?? [])], env };
}

/** Whether a row differs from what was saved (the sticky bar and the row's changed mark). */
export function rowChanged(row: EnvDraftRow): boolean {
  if (!row.saved) return true;
  if (row.key !== row.saved.key || row.secret !== row.saved.secret) return true;
  if (row.secret) {
    // A saved "Not set" row changes once a value is typed.
    if (!row.saved.stored) return row.value !== '';
    return !row.stored || (row.replace && row.value !== '');
  }
  return row.value !== row.saved.value;
}

const sameArgs = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((token, i) => token === b[i]);

export interface DraftChanges {
  args: number;
  env: number;
}

/** How many chips and variables differ from the saved launch (the sticky bar's count). */
export function draftChanges(draft: LaunchDraft, saved: LaunchDraft, catalog: ProviderLaunchCatalog | null): DraftChanges {
  let args = 0;
  if (!sameArgs(draft.args, saved.args)) {
    const before = groupArgs(saved.args, catalog).map(chipLabel);
    const after = groupArgs(draft.args, catalog).map(chipLabel);
    const pool = [...before];
    let added = 0;
    for (const label of after) {
      const at = pool.indexOf(label);
      if (at >= 0) pool.splice(at, 1);
      else added += 1;
    }
    // A changed chip (`--max-turns 40` → `60`) is one change, not an add and a remove.
    args = Math.max(added, pool.length);
    if (args === 0) args = 1; // same chips, new order
  }
  const kept = new Set(draft.env.filter(row => row.saved).map(row => row.id));
  const removed = saved.env.filter(row => !kept.has(row.id)).length;
  const env = draft.env.filter(rowChanged).length + removed;
  return { args, env };
}

export function draftDirty(draft: LaunchDraft, saved: LaunchDraft): boolean {
  if (!sameArgs(draft.args, saved.args)) return true;
  if (draft.env.length !== saved.env.length) return true;
  return draft.env.some(rowChanged);
}

/** The provider's default launch (B4): no extra arguments, no extra environment. */
export function isDefaultLaunch(draft: LaunchDraft): boolean {
  return draft.args.length === 0 && draft.env.length === 0;
}

// ── Validation ─────────────────────────────────────────────────────────────

export type LaunchIssueTarget =
  | { kind: 'arg'; index: number }
  | { kind: 'args' }
  | { kind: 'env'; rowId: string }
  | { kind: 'envs' };

export interface LaunchIssue {
  code: string;
  severity: 'error' | 'warning';
  target: LaunchIssueTarget;
  /** The flag or token the issue is about. */
  token?: string;
  key?: string;
  /** The catalog's reason for a locked flag or key. */
  reason?: string;
  /** The Host's own sentence, used only for codes the editor has no copy for. */
  message?: string;
  /** `client` (this module) or `host` (BE-1 validation). */
  source: 'client' | 'host';
}

/**
 * V8–V11 against the provider catalog, in the Host's order. `catalog` null
 * (a Host before BE-1) still checks the syntax, `GIAN_*`, HOME and PATH.
 */
export function validateDraft(draft: LaunchDraft, catalog: ProviderLaunchCatalog | null): LaunchIssue[] {
  const issues: LaunchIssue[] = [];
  const error = (issue: Omit<LaunchIssue, 'severity' | 'source'>) => issues.push({ ...issue, severity: 'error', source: 'client' });
  const warn = (issue: Omit<LaunchIssue, 'severity' | 'source'>) => issues.push({ ...issue, severity: 'warning', source: 'client' });
  const args = draft.args;
  if (args.length > MAX_CUSTOM_ARGS) error({ code: 'TOO_MANY_ARGS', target: { kind: 'args' } });

  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const at = { kind: 'arg' as const, index };
    if (arg.includes('\0') || /[\r\n]/.test(arg)) { error({ code: 'INVALID_ARG_CHAR', target: at, token: arg }); continue; }
    if (byteLength(arg) > MAX_ARG_BYTES) { error({ code: 'ARG_TOO_LONG', target: at }); continue; }
    if (arg.trim() === '') { error({ code: 'EMPTY_ARG', target: at }); continue; }
    if (hasUnbalancedInlineQuote(arg) || isUnclosedQuoteToken(arg)) { error({ code: 'UNCLOSED_QUOTE', target: at, token: arg }); continue; }
    const flag = flagName(arg);
    const locked = lockedSpec(catalog, flag);
    if (locked) {
      const hasInline = flag !== arg;
      if (locked.valueMatch) {
        const value = hasInline ? arg.slice(flag.length + 1) : args[index + 1] ?? '';
        if (value.startsWith(locked.valueMatch)) {
          error({ code: 'LOCKED_ARG', target: at, token: flag, reason: locked.reason });
          if (!hasInline && locked.takesValue && index + 1 < args.length) index++;
          continue;
        }
      } else {
        error({ code: 'LOCKED_ARG', target: at, token: flag, reason: locked.reason });
        if (!hasInline && locked.takesValue && index + 1 < args.length && !args[index + 1]!.startsWith('-')) index++;
        continue;
      }
    }
    const suggested = suggestedSpec(catalog, flag);
    if (suggested) {
      if (!suggested.repeatable) {
        if (seen.has(suggested.flag)) warn({ code: 'DUPLICATE_ARG', target: at, token: flag });
        seen.add(suggested.flag);
      }
      if (suggested.takesValue && flag === arg) {
        if (index + 1 >= args.length) error({ code: 'MISSING_ARG_VALUE', target: at, token: flag });
        else index++;
      }
      continue;
    }
    if (catalog && arg.startsWith('-')) warn({ code: 'UNKNOWN_FLAG', target: at, token: flag });
  }

  if (draft.env.length > MAX_ENV_COUNT) error({ code: 'TOO_MANY_ENV', target: { kind: 'envs' } });
  const keys = new Set<string>();
  for (const row of draft.env) {
    const at = { kind: 'env' as const, rowId: row.id };
    const key = row.key.trim();
    if (!key) { error({ code: 'EMPTY_ENV_KEY', target: at }); continue; }
    if (!ENV_KEY_RE.test(key)) { error({ code: 'INVALID_ENV_KEY', target: at, key }); continue; }
    if (keys.has(key)) { error({ code: 'DUPLICATE_ENV_KEY', target: at, key }); continue; }
    keys.add(key);
    const reason = lockedEnvReason(catalog, key);
    if (reason) { error({ code: 'LOCKED_ENV', target: at, key, reason }); continue; }
    const fresh = row.secret ? !row.stored || row.replace : true;
    if (fresh && row.value.includes('\0')) { error({ code: 'INVALID_ENV_VALUE', target: at, key }); continue; }
    if (fresh && byteLength(row.value) > MAX_ENV_VALUE_BYTES) { error({ code: 'ENV_VALUE_TOO_LONG', target: at, key }); continue; }
  }
  return issues;
}

/**
 * The Host's validation (a 400 from PUT, or the preview's `validation`)
 * mapped onto the draft: `customArgs` issues by argv index, `env` issues by
 * key. The Web never parses the Host's sentences; it keeps them only as the
 * fallback text for a code it has no copy for.
 */
export function hostIssues(
  result: AgentLaunchValidationResult | null | undefined,
  draft: LaunchDraft,
  catalog: ProviderLaunchCatalog | null = null,
): LaunchIssue[] {
  if (!result) return [];
  const all = [...(result.errors ?? []), ...(result.warnings ?? [])];
  return all.map((issue): LaunchIssue => {
    let target: LaunchIssueTarget;
    if (issue.field === 'env') {
      const row = issue.key ? draft.env.find(candidate => candidate.key.trim() === issue.key) : undefined;
      target = row ? { kind: 'env', rowId: row.id } : { kind: 'envs' };
    } else {
      target = typeof issue.index === 'number' && issue.index >= 0 && issue.index < draft.args.length
        ? { kind: 'arg', index: issue.index }
        : { kind: 'args' };
    }
    // The Host names a locked `--flag=value` whole, and an empty `--flag=` not at all.
    const arg = typeof issue.index === 'number' ? draft.args[issue.index] : undefined;
    const token = (issue.code === 'LOCKED_ARG' || issue.code === 'MISSING_ARG_VALUE') && arg !== undefined ? flagName(arg) : issue.token;
    return {
      code: issue.code,
      severity: issue.severity === 'warning' ? 'warning' : 'error',
      target,
      ...(token ? { token } : {}),
      ...(issue.key ? { key: issue.key } : {}),
      // A Host LOCKED_ENV (HOME, PATH, GIAN_*, the provider's home variable)
      // reads exactly like the client's check on the same row.
      ...(issue.code === 'LOCKED_ENV' && issue.key ? { reason: lockedEnvReason(catalog, issue.key) ?? 'Managed by Gian.' } : {}),
      message: issue.message,
      source: 'host',
    };
  });
}

function sameTarget(a: LaunchIssueTarget, b: LaunchIssueTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'arg' && b.kind === 'arg') return a.index === b.index;
  if (a.kind === 'env' && b.kind === 'env') return a.rowId === b.rowId;
  return true;
}

/** Client issues first; a Host issue with the same code and target is dropped. */
export function mergeIssues(client: readonly LaunchIssue[], host: readonly LaunchIssue[]): LaunchIssue[] {
  const merged = [...client];
  for (const issue of host) {
    if (!merged.some(existing => existing.code === issue.code && sameTarget(existing.target, issue.target))) merged.push(issue);
  }
  return merged;
}

/** The issues of one chip (any of its tokens). */
export function chipIssues(issues: readonly LaunchIssue[], chip: ArgChip): LaunchIssue[] {
  return issues.filter(issue => issue.target.kind === 'arg' && issue.target.index >= chip.start && issue.target.index < chip.start + chip.tokens.length);
}

export function rowIssues(issues: readonly LaunchIssue[], rowId: string): LaunchIssue[] {
  return issues.filter(issue => issue.target.kind === 'env' && issue.target.rowId === rowId);
}

/** The arguments in use that name a program the owner chose (`programArgs`), each once. */
export function programFlags(args: readonly string[], catalog: ProviderLaunchCatalog | null): string[] {
  const known = officialAgent(catalog?.pluginId)?.programArgs ?? [];
  return [...new Set(groupArgs(args, catalog).map(chip => flagName(chip.tokens[0]!)).filter(flag => known.includes(flag)))];
}

export const hasBlockingIssue = (issues: readonly LaunchIssue[]) => issues.some(issue => issue.severity === 'error');

// ── Request bodies ─────────────────────────────────────────────────────────

export interface LaunchEnvPatchEntry {
  key: string;
  secret: boolean;
  /** Omitted for a stored secret the user kept: the Host keeps its value. */
  value?: string;
  /** A secret key saved without a value ("Not set"); never sent with a value. */
  unset?: boolean;
}

export interface LaunchPatch {
  customArgs: string[];
  env: LaunchEnvPatchEntry[];
}

/**
 * The `PUT /api/agents/{id}/launch` body. Every row is listed (the Host
 * deletes secrets that are missing). A stored secret goes without a value
 * unless the user typed a replacement; a secret without a value goes as
 * `unset: true` ("Not set"). An empty secret value is never sent.
 */
export function buildLaunchPatch(draft: LaunchDraft): LaunchPatch {
  return {
    customArgs: [...draft.args],
    env: draft.env.map(row => {
      const key = row.key.trim();
      if (!row.secret) return { key, secret: false, value: row.value };
      if (row.stored) return row.replace && row.value !== '' ? { key, secret: true, value: row.value } : { key, secret: true };
      return row.value !== '' ? { key, secret: true, value: row.value } : { key, secret: true, unset: true };
    }),
  };
}

/**
 * The `POST /api/agents/{id}/launch-preview` body: like the PUT body but no
 * secret value ever leaves the editor for a preview. A stored secret is kept
 * (the Host lists it masked); any other secret goes as `unset: true`, which
 * the Host validates but leaves out of the command. A typed, unsaved secret
 * is added back to the preview text by the editor (`pendingSecretKeys`).
 */
export function buildPreviewPatch(draft: LaunchDraft): LaunchPatch {
  return {
    customArgs: [...draft.args],
    env: draft.env.map(row => {
      const key = row.key.trim();
      if (!row.secret) return { key, secret: false, value: row.value };
      return row.stored ? { key, secret: true } : { key, secret: true, unset: true };
    }),
  };
}

/** Secret keys with a typed, unsaved value: shown as `KEY=••••` in the preview. */
export function pendingSecretKeys(draft: LaunchDraft): string[] {
  return draft.env.filter(row => row.secret && !row.stored && row.value !== '' && row.key.trim()).map(row => row.key.trim());
}

/** "Not set" secret keys: left out of the command until a value is saved. */
export function notSetKeys(draft: LaunchDraft): string[] {
  return draft.env.filter(row => isNotSet(row) && row.key.trim()).map(row => row.key.trim());
}

// ── Reset and duplicate ─────────────────────────────────────────────────────

export interface ResetSummary {
  chips: string[];
  keys: string[];
}

/** What "Reset launch settings" removes (V14). */
export function resetSummary(saved: LaunchDraft, catalog: ProviderLaunchCatalog | null): ResetSummary {
  return { chips: groupArgs(saved.args, catalog).map(chipLabel), keys: saved.env.map(row => row.key) };
}

/**
 * Duplicate (§7): arguments and plain environment; secret keys come over as
 * "not set" (`unset: true`), never with a value.
 */
export function duplicateLaunch(saved: LaunchDraft): { patch: LaunchPatch; unsetSecrets: string[] } {
  return {
    patch: {
      customArgs: [...saved.args],
      env: saved.env.map(row => (row.secret
        ? { key: row.key, secret: true, unset: true }
        : { key: row.key, secret: false, value: row.value })),
    },
    unsetSecrets: saved.env.filter(row => row.secret).map(row => row.key),
  };
}

// ── Preview ─────────────────────────────────────────────────────────────────

export interface PreviewPart {
  text: string;
  kind: 'env' | 'command' | 'gian' | 'user';
}

const isPlaceholder = (token: string) => /^<[^<>]+>$/.test(token);
const placeholder = (token: string) => (isPlaceholder(token) ? `‹${token.slice(1, -1)}›` : token);
/** A Host token as shown: `<session-id>` reads ‹session-id›, anything else is quoted. */
const shownToken = (token: string) => (isPlaceholder(token) ? placeholder(token) : displayToken(token));

/** One user environment entry as `KEY=value`; secrets are always masked here. */
export function envAssignment(entry: Pick<AgentLaunchEnvPreviewEntry, 'key' | 'value' | 'secret'>): string {
  return `${entry.key}=${entry.secret ? SECRET_MASK : quoteArg(entry.value)}`;
}

/**
 * The command preview (§4.4): the user's environment, the executable, then
 * Gian's arguments (muted) and the user's, in the order the Host builds argv.
 * Secret values are masked here whatever the Host sent.
 */
export function previewParts(preview: AgentLaunchPreview, pendingSecrets: readonly string[] = []): PreviewPart[] {
  // A typed, unsaved secret (sent to the preview as unset) is listed masked,
  // in the Host's key order.
  const listed = new Set((preview.userEnv ?? []).map(entry => entry.key));
  const env = [
    ...(preview.userEnv ?? []),
    ...pendingSecrets.filter(key => !listed.has(key)).map(key => ({ key, value: '', secret: true })),
  ].sort((a, b) => a.key.localeCompare(b.key));
  const parts: PreviewPart[] = env.map(entry => ({ text: envAssignment(entry), kind: 'env' as const }));
  parts.push({ text: quoteArg(preview.command || preview.argv?.[0] || ''), kind: 'command' });
  const managed = (preview.managedArgs ?? []).map(token => token.token);
  const custom = preview.customArgs ?? [];
  const rest = (preview.argv ?? []).slice(1);
  const managedFirst = managed.length === 0 || managed.every((token, index) => rest[index] === token);
  const gian = managed.map(token => ({ text: shownToken(token), kind: 'gian' as const }));
  const user = custom.map(token => ({ text: displayToken(token), kind: 'user' as const }));
  parts.push(...(managedFirst ? [...gian, ...user] : [...user, ...gian]));
  return parts;
}

/** What Copy puts on the clipboard: the masked preview text, never a secret. */
export function previewText(parts: readonly PreviewPart[]): string {
  return parts.map(part => part.text).join(' ');
}

/** `/Users/<name>/…` and `/home/<name>/…` read as `~/…` (§6: home paths are masked). */
export function tildePath(value: string): string {
  return value.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, '~');
}

/**
 * The "Set by Gian" environment line (§6): Gian's variables with their
 * values, secrets masked, home paths shortened, and the runtime path left out
 * (the Runtime card shows it). Without a preview, the catalog's keys.
 */
export function gianEnvLine(preview: AgentLaunchPreview | null, catalog: ProviderLaunchCatalog | null): string[] {
  if (preview?.managedEnv?.length) {
    return preview.managedEnv.map(entry => {
      if (entry.secret) return `${entry.key}=${SECRET_MASK}`;
      if (entry.key === 'GIAN_RUNTIME_BIN') return entry.key;
      return `${entry.key}=${tildePath(entry.value)}`;
    });
  }
  return (catalog?.lockedEnv ?? []).map(spec => (spec.prefix ? `${spec.key}*` : spec.key));
}

/** One locked "Set by Gian" chip with where it comes from (Q12: locked in 0.8.2). */
export interface LockedChip {
  label: string;
  flag: string;
  reason: string;
}

/**
 * The "Set by Gian" chips: the flags the Host's preview passes, labelled with
 * the catalog's placeholder (‹from Defaults›, ‹per session›) when it has one;
 * without a preview, every locked flag of the catalog. `reserved` lists the
 * locked flags the preview does not pass (they are refused all the same).
 */
export function lockedChips(catalog: ProviderLaunchCatalog | null, preview: AgentLaunchPreview | null): { chips: LockedChip[]; reserved: string[] } {
  const specs = catalog?.lockedArgs ?? [];
  const label = (spec: AgentLaunchLockedArgSpec | undefined, flag: string, value?: string) => {
    const shown = spec?.placeholder && isPlaceholder(spec.placeholder) ? placeholder(spec.placeholder) : value !== undefined ? shownToken(value) : spec?.placeholder;
    return shown ? `${flag} ${shown}` : flag;
  };
  if (!preview?.managedArgs?.length) {
    return { chips: specs.map(spec => ({ flag: spec.flag, label: label(spec, spec.flag), reason: spec.reason })), reserved: [] };
  }
  const tokens = preview.managedArgs.map(token => token.token);
  const chips: LockedChip[] = [];
  const used = new Set<AgentLaunchLockedArgSpec>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const flag = flagName(token);
    const spec = lockedSpec(catalog, flag);
    const next = tokens[index + 1];
    const takesValue = spec ? spec.takesValue : token.startsWith('-') && next !== undefined && !next.startsWith('-');
    if (spec) used.add(spec);
    if (takesValue && flag === token && next !== undefined) {
      chips.push({ flag, label: label(spec, flag, next), reason: spec?.reason ?? '' });
      index++;
    } else {
      chips.push({ flag, label: flag === token ? label(spec, flag) : token, reason: spec?.reason ?? '' });
    }
  }
  return { chips, reserved: specs.filter(spec => !used.has(spec)).map(spec => spec.flag) };
}

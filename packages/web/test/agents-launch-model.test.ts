import { describe, expect, it } from 'vitest';
import type { AgentLaunchConfig, AgentLaunchPreview, ProviderLaunchCatalog } from '@gian/shared';
import {
  LAUNCH_PROVIDERS,
  SECRET_MASK,
  buildLaunchPatch,
  buildPreviewPatch,
  chipLabel,
  commitChipText,
  draftChanges,
  draftDirty,
  draftFromConfig,
  duplicateLaunch,
  formatArgs,
  gianEnvLine,
  groupArgs,
  hasBlockingIssue,
  hostIssues,
  isNotSet,
  launchProviderSupported,
  lockedChips,
  looksSecret,
  mergeIssues,
  moveChip,
  newEnvRow,
  notSetKeys,
  parseArgsText,
  pendingSecretKeys,
  previewParts,
  previewText,
  quoteArg,
  removeChip,
  resetSummary,
  tildePath,
  validateDraft,
  type LaunchDraft,
} from '../src/agents/launch-model.js';

// v0.8.2 WS-4c: the pure launch model (agents-page.md §4–7). The rules mirror
// the Host's agentlaunch package (BE-1); sample values are obvious fakes.

const CLAUDE: ProviderLaunchCatalog = {
  pluginId: 'claude',
  displayName: 'Claude Code',
  supported: true,
  lockedArgs: [
    { flag: '-p', aliases: ['--print'], takesValue: false, reason: 'Gian runs Claude Code in streaming print mode.' },
    { flag: '--output-format', takesValue: true, placeholder: 'stream-json', reason: 'Gian parses stream-json stdout events.' },
    { flag: '--permission-mode', takesValue: true, placeholder: '<from Defaults>', reason: 'Configured from Agent Defaults and per-session mode.' },
    { flag: '--session-id', takesValue: true, placeholder: '<per session>', reason: 'Assigned uniquely per Gian session.' },
    { flag: '--continue', aliases: ['-c'], takesValue: false, reason: 'Conflicts with Gian session tracking.' },
  ],
  suggestedArgs: [
    { flag: '--append-system-prompt', takesValue: true, valueHint: 'text', description: 'Append instructions.' },
    { flag: '--max-turns', takesValue: true, valueHint: 'count', description: 'Limit turns.' },
    { flag: '--debug', takesValue: false, description: 'Verbose logging.' },
    { flag: '--allowedTools', takesValue: true, repeatable: true, description: 'Allow tools.' },
  ],
  lockedEnv: [
    { key: 'GIAN_', prefix: true, reason: 'Managed by Gian.' },
    { key: 'CLAUDE_CONFIG_DIR', reason: 'Managed by Gian from the Agent Home setting.' },
  ],
  suggestedEnv: [],
};

const CODEX: ProviderLaunchCatalog = {
  ...CLAUDE,
  pluginId: 'codex',
  displayName: 'Codex',
  lockedArgs: [
    { flag: '--json', takesValue: false, reason: 'Managed by Gian’s Codex transport.' },
    { flag: '-c', aliases: ['--config'], takesValue: true, valueMatch: 'check_for_update_on_startup=', reason: 'Gian disables startup self-updates.' },
  ],
  suggestedArgs: [{ flag: '--config', aliases: ['-c'], takesValue: true, repeatable: true, description: 'Override a setting.' }],
  lockedEnv: [{ key: 'GIAN_', prefix: true, reason: 'Managed by Gian.' }, { key: 'CODEX_HOME', reason: 'Managed by Gian from the Agent Home setting.' }],
};

const SAVED: AgentLaunchConfig = {
  supported: true,
  customArgs: ['--append-system-prompt', 'Answer briefly.', '--max-turns', '40'],
  env: [
    { key: 'LOG_LEVEL', value: 'info', secret: false },
    { key: 'MY_API_TOKEN', secret: true, hasValue: true },
  ],
  customEnv: { LOG_LEVEL: 'info' },
  secretEnvKeys: ['MY_API_TOKEN'],
};

const draft = (args: string[], env: LaunchDraft['env'] = []): LaunchDraft => ({ args, env });

describe('parseArgsText / quoteArg (no shell)', () => {
  it('splits like the Host: quotes keep spaces, single quotes are literal, backslashes escape', () => {
    expect(parseArgsText(`--append-system-prompt "Answer briefly." --max-turns 40`)).toEqual({ ok: true, args: ['--append-system-prompt', 'Answer briefly.', '--max-turns', '40'] });
    expect(parseArgsText(`--note 'a "b" $HOME' x\\ y`)).toEqual({ ok: true, args: ['--note', 'a "b" $HOME', 'x y'] });
    expect(parseArgsText(`--a "say \\"hi\\""`)).toEqual({ ok: true, args: ['--a', 'say "hi"'] });
    expect(parseArgsText('   ')).toEqual({ ok: true, args: [] });
  });

  it('reports an unclosed quote or a trailing escape with the argument index', () => {
    expect(parseArgsText('--config profile=work --note "unfinished')).toEqual({ ok: false, code: 'UNCLOSED_QUOTE', index: 3 });
    expect(parseArgsText('--debug \\')).toEqual({ ok: false, code: 'INVALID_ESCAPE', index: 1 });
  });

  it('round-trips any list through formatArgs', () => {
    const lists = [
      ['--append-system-prompt', 'Answer briefly.'],
      ['--note', `it's "quoted" $NOT_EXPANDED \\ back`],
      ['', 'plain', 'tab\there', 'ünïcode'],
    ];
    for (const args of lists) expect(parseArgsText(formatArgs(args))).toEqual({ ok: true, args });
    expect(quoteArg('profile=work')).toBe('profile=work');
    expect(quoteArg('Answer briefly.')).toBe('"Answer briefly."');
  });

  it('commits typed text as parsed tokens, or the raw text as one token when it does not parse', () => {
    expect(commitChipText('--max-turns 60')).toEqual(['--max-turns', '60']);
    expect(commitChipText('--note "unfinished')).toEqual(['--note "unfinished']);
    expect(commitChipText('  ')).toEqual([]);
  });
});

describe('chips', () => {
  it('groups a flag with its value by the catalog, else by the next token', () => {
    const chips = groupArgs(['--append-system-prompt', 'Answer briefly.', '--debug', '--max-turns', '40', '--fast', 'yes', 'loose'], CLAUDE);
    expect(chips.map(chipLabel)).toEqual(['--append-system-prompt "Answer briefly."', '--debug', '--max-turns 40', '--fast yes', 'loose']);
    expect(groupArgs(['--config', 'profile=work', '--json', '--note "unfinished'], CODEX).map(chipLabel))
      .toEqual(['--config profile=work', '--json', '--note "unfinished']);
  });

  it('removes and reorders whole chips', () => {
    const args = ['--append-system-prompt', 'Answer briefly.', '--max-turns', '40', '--debug'];
    const chips = groupArgs(args, CLAUDE);
    expect(removeChip(args, chips[1]!)).toEqual(['--append-system-prompt', 'Answer briefly.', '--debug']);
    expect(moveChip(args, chips, 2, 0)).toEqual(['--debug', '--append-system-prompt', 'Answer briefly.', '--max-turns', '40']);
  });
});

describe('validateDraft (V8–V11)', () => {
  it('refuses Gian’s flags, aliases and --flag=value forms (V9, Q12)', () => {
    const issues = validateDraft(draft(['--print', '--output-format=json', '--permission-mode', 'plan', '--debug']), CLAUDE);
    expect(issues.filter(issue => issue.code === 'LOCKED_ARG').map(issue => [issue.target, issue.token])).toEqual([
      [{ kind: 'arg', index: 0 }, '--print'],
      [{ kind: 'arg', index: 1 }, '--output-format'],
      [{ kind: 'arg', index: 2 }, '--permission-mode'],
    ]);
    expect(issues.find(issue => issue.code === 'LOCKED_ARG')?.reason).toBe('Gian runs Claude Code in streaming print mode.');
    expect(hasBlockingIssue(issues)).toBe(true);
  });

  it('locks only the matching value of a value-matched flag (Codex -c)', () => {
    expect(validateDraft(draft(['-c', 'profile=work']), CODEX).filter(issue => issue.code === 'LOCKED_ARG')).toEqual([]);
    expect(validateDraft(draft(['-c', 'check_for_update_on_startup=true']), CODEX).map(issue => issue.code)).toEqual(['LOCKED_ARG']);
  });

  it('flags a broken paste, an empty or multi-line argument and a missing value (V8)', () => {
    const codes = validateDraft(draft(['--note "unfinished', ' ', 'a\nb', '--max-turns']), CLAUDE).map(issue => issue.code);
    expect(codes).toEqual(['UNCLOSED_QUOTE', 'EMPTY_ARG', 'INVALID_ARG_CHAR', 'MISSING_ARG_VALUE']);
  });

  it('flags a chip that opens a quote it never closes, and shows it as typed', () => {
    const args = ['--config', 'profile=work', '--note', '"unfinished'];
    const issues = validateDraft(draft(args), CODEX).filter(issue => issue.severity === 'error');
    expect(issues.map(issue => [issue.code, issue.target])).toEqual([['UNCLOSED_QUOTE', { kind: 'arg', index: 3 }]]);
    expect(groupArgs(args, CODEX).map(chipLabel)).toEqual(['--config profile=work', '--note "unfinished']);
    expect(validateDraft(draft(['--append-system-prompt', '"quoted" text']), CLAUDE)).toEqual([]);
  });

  it('warns, without blocking, about unknown flags and repeats (V10)', () => {
    const issues = validateDraft(draft(['--fast', '--debug', '--debug', '--allowedTools', 'Read', '--allowedTools', 'Edit']), CLAUDE);
    expect(issues.map(issue => [issue.code, issue.severity])).toEqual([['UNKNOWN_FLAG', 'warning'], ['DUPLICATE_ARG', 'warning']]);
    expect(hasBlockingIssue(issues)).toBe(false);
    // Without a catalog the Host's list is unknown: no V10.
    expect(validateDraft(draft(['--fast']), null)).toEqual([]);
  });

  it('checks environment keys: syntax, duplicates, Gian’s keys, HOME and PATH (V11)', () => {
    const rows = ['1BAD', 'LOG_LEVEL', 'LOG_LEVEL', 'gian_host_binding_key', 'CLAUDE_CONFIG_DIR', 'HOME', 'PATH', ''].map(key => newEnvRow(key, 'x'));
    const issues = validateDraft(draft([], rows), CLAUDE);
    expect(issues.map(issue => [issue.code, issue.key ?? ''])).toEqual([
      ['INVALID_ENV_KEY', '1BAD'],
      ['DUPLICATE_ENV_KEY', 'LOG_LEVEL'],
      ['LOCKED_ENV', 'gian_host_binding_key'],
      ['LOCKED_ENV', 'CLAUDE_CONFIG_DIR'],
      ['LOCKED_ENV', 'HOME'],
      ['LOCKED_ENV', 'PATH'],
      ['EMPTY_ENV_KEY', ''],
    ]);
    expect(issues.every(issue => issue.target.kind === 'env')).toBe(true);
  });

  it('accepts a secret without a value: it is "Not set", not an error (WS-4c follow-up)', () => {
    const saved = draftFromConfig(SAVED);
    expect(validateDraft(saved, CLAUDE)).toEqual([]);
    const fresh = { ...newEnvRow('NEW_TOKEN'), secret: true };
    expect(isNotSet(fresh)).toBe(true);
    expect(validateDraft({ ...saved, env: [...saved.env, fresh] }, CLAUDE)).toEqual([]);
  });
});

describe('hostIssues: BE-1 validation onto rows', () => {
  it('maps LOCKED_ARG by argv index and LOCKED_ENV by key', () => {
    const rows = [newEnvRow('MY_API_TOKEN', 'x'), newEnvRow('GIAN_HOST_BINDING_KEY', 'abc')];
    const current = draft(['--config', 'profile=work', '--json'], rows);
    const issues = hostIssues({
      valid: false,
      errors: [
        { code: 'LOCKED_ARG', severity: 'error', field: 'customArgs', index: 2, token: '--json', message: '--json is set by Gian. Remove it.' },
        { code: 'LOCKED_ENV', severity: 'error', field: 'env', key: 'GIAN_HOST_BINDING_KEY', message: 'GIAN_HOST_BINDING_KEY is managed by Gian.' },
        { code: 'SOMETHING_NEW', severity: 'error', field: 'customArgs', message: 'A new rule.' },
      ],
      warnings: [{ code: 'UNKNOWN_FLAG', severity: 'warning', field: 'customArgs', index: 0, token: '--config', message: '' }],
    }, current);
    expect(issues.map(issue => [issue.code, issue.target, issue.severity])).toEqual([
      ['LOCKED_ARG', { kind: 'arg', index: 2 }, 'error'],
      ['LOCKED_ENV', { kind: 'env', rowId: rows[1]!.id }, 'error'],
      ['SOMETHING_NEW', { kind: 'args' }, 'error'],
      ['UNKNOWN_FLAG', { kind: 'arg', index: 0 }, 'warning'],
    ]);
    expect(issues[0]!.token).toBe('--json');
    expect(issues[2]!.message).toBe('A new rule.');
  });

  it('gives a Host LOCKED_ENV on HOME or PATH the client’s own reason (same row message)', () => {
    // The Host's catalog at 45cd3f12 locks HOME and PATH itself; older ones don't.
    const withSystem: ProviderLaunchCatalog = {
      ...CLAUDE,
      lockedEnv: [
        ...CLAUDE.lockedEnv,
        { key: 'HOME', reason: 'Managed by Gian from the Agent Home and system environment.' },
        { key: 'PATH', reason: 'Managed by Gian and the system environment.' },
      ],
    };
    for (const catalog of [withSystem, CLAUDE, { ...CLAUDE, lockedEnv: [] }, null]) {
      const rows = [newEnvRow('HOME', '/tmp/x'), newEnvRow('PATH', '/tmp/bin')];
      const current = draft([], rows);
      const host = hostIssues({
        valid: false,
        errors: rows.map(row => ({ code: 'LOCKED_ENV', severity: 'error' as const, field: 'env' as const, key: row.key, message: `${row.key} is managed by Gian.` })),
        warnings: [],
      }, current, catalog);
      const client = validateDraft(current, catalog).filter(issue => issue.code === 'LOCKED_ENV');
      expect(host.map(issue => [issue.target, issue.reason])).toEqual(client.map(issue => [issue.target, issue.reason]));
      expect(mergeIssues(client, host).filter(issue => issue.code === 'LOCKED_ENV')).toHaveLength(2);
    }
  });

  it('keeps one issue per code and target when the client already found it', () => {
    const current = draft(['--json'], []);
    const client = validateDraft(current, CODEX);
    const host = hostIssues({ valid: false, errors: [{ code: 'LOCKED_ARG', severity: 'error', field: 'customArgs', index: 0, message: '' }], warnings: [] }, current);
    expect(mergeIssues(client, host)).toHaveLength(1);
  });
});

describe('draft, patches and secrets', () => {
  it('never takes a secret value into the draft, even if a Host sent one', () => {
    const leaky = { ...SAVED, env: [...SAVED.env.slice(0, 1), { key: 'MY_API_TOKEN', secret: true, value: 'EXAMPLE-0000', hasValue: true }] };
    const result = draftFromConfig(leaky);
    expect(result.env.find(row => row.key === 'MY_API_TOKEN')).toMatchObject({ secret: true, stored: true, value: '' });
    expect(JSON.stringify(result)).not.toContain('EXAMPLE-0000');
  });

  it('omits a kept secret’s value from the PUT body and sends a replaced or new one', () => {
    const saved = draftFromConfig(SAVED);
    expect(buildLaunchPatch(saved)).toEqual({
      customArgs: ['--append-system-prompt', 'Answer briefly.', '--max-turns', '40'],
      env: [{ key: 'LOG_LEVEL', secret: false, value: 'info' }, { key: 'MY_API_TOKEN', secret: true }],
    });
    const replaced = saved.env.map(row => (row.secret ? { ...row, replace: true, value: 'EXAMPLE-1111' } : row));
    const fresh = { ...newEnvRow('NEW_TOKEN'), value: 'EXAMPLE-2222' };
    expect(buildLaunchPatch({ ...saved, env: [...replaced, fresh] }).env).toEqual([
      { key: 'LOG_LEVEL', secret: false, value: 'info' },
      { key: 'MY_API_TOKEN', secret: true, value: 'EXAMPLE-1111' },
      { key: 'NEW_TOKEN', secret: true, value: 'EXAMPLE-2222' },
    ]);
    // Replace… with nothing typed keeps the stored value.
    expect(buildLaunchPatch({ ...saved, env: saved.env.map(row => ({ ...row, replace: row.secret })) }).env[1]).toEqual({ key: 'MY_API_TOKEN', secret: true });
  });

  it('never puts a secret value in the preview body', () => {
    const saved = draftFromConfig(SAVED);
    const typed = { ...saved, env: [...saved.env.map(row => (row.secret ? { ...row, replace: true, value: 'EXAMPLE-1111' } : row)), { ...newEnvRow('NEW_TOKEN'), value: 'EXAMPLE-2222' }] };
    const body = buildPreviewPatch(typed);
    expect(JSON.stringify(body)).not.toMatch(/EXAMPLE-1111|EXAMPLE-2222/);
    // A stored secret stays listed (masked by the Host); any other secret is
    // validated but left out (`unset`), and the editor lists it masked itself.
    expect(body.env).toEqual([
      { key: 'LOG_LEVEL', secret: false, value: 'info' },
      { key: 'MY_API_TOKEN', secret: true },
      { key: 'NEW_TOKEN', secret: true, unset: true },
    ]);
    expect(pendingSecretKeys(typed)).toEqual(['NEW_TOKEN']);
    expect(notSetKeys(typed)).toEqual([]);
  });

  it('keeps a "Not set" secret row: unchanged when loaded, saved as unset, never with an empty value', () => {
    const config: AgentLaunchConfig = { ...SAVED, env: [...SAVED.env, { key: 'OTHER_TOKEN', secret: true, hasValue: false }] };
    const saved = draftFromConfig(config);
    const row = saved.env.find(candidate => candidate.key === 'OTHER_TOKEN')!;
    expect(row).toMatchObject({ secret: true, stored: false, value: '' });
    expect(isNotSet(row)).toBe(true);
    expect(draftDirty(saved, saved)).toBe(false);
    expect(buildLaunchPatch(saved).env).toContainEqual({ key: 'OTHER_TOKEN', secret: true, unset: true });
    expect(buildPreviewPatch(saved).env).toContainEqual({ key: 'OTHER_TOKEN', secret: true, unset: true });
    expect(notSetKeys(saved)).toEqual(['OTHER_TOKEN']);
    // Add value: a typed value makes the row changed and is sent once, on Save.
    const filled = { ...saved, env: saved.env.map(candidate => (candidate.id === row.id ? { ...candidate, replace: true, value: 'EXAMPLE-3333' } : candidate)) };
    expect(draftChanges(filled, saved, CLAUDE)).toEqual({ args: 0, env: 1 });
    expect(buildLaunchPatch(filled).env).toContainEqual({ key: 'OTHER_TOKEN', secret: true, value: 'EXAMPLE-3333' });
    expect(JSON.stringify(buildPreviewPatch(filled))).not.toContain('EXAMPLE-3333');
    // No body ever carries an empty secret value.
    for (const body of [buildLaunchPatch(saved), buildPreviewPatch(saved), buildLaunchPatch({ ...saved, env: [...saved.env, { ...newEnvRow('NEW_TOKEN') }] })]) {
      expect(body.env.some(entry => entry.secret && entry.value === '')).toBe(false);
    }
  });

  it('counts changed chips and variables for the sticky bar', () => {
    const saved = draftFromConfig(SAVED);
    expect(draftDirty(saved, saved)).toBe(false);
    const edited: LaunchDraft = {
      args: ['--append-system-prompt', 'Answer briefly.', '--max-turns', '60', '--debug'],
      env: [{ ...saved.env[0]!, value: 'debug' }, saved.env[1]!, newEnvRow('PROXY_REGION', 'eu-west')],
    };
    expect(draftDirty(edited, saved)).toBe(true);
    // The mockup's V12 line: "2 arguments, 2 variables" (one changed chip, one new).
    expect(draftChanges(edited, saved, CLAUDE)).toEqual({ args: 2, env: 2 });
    expect(draftChanges({ ...saved, args: ['--append-system-prompt', 'Answer briefly.'] }, saved, CLAUDE)).toEqual({ args: 1, env: 0 });
    expect(draftChanges({ ...saved, env: saved.env.slice(1) }, saved, CLAUDE)).toEqual({ args: 0, env: 1 });
  });

  it('starts Secret on for credential-looking keys (§6)', () => {
    expect(['API_TOKEN', 'MY_KEY', 'DB_PASSWORD', 'CLIENT_SECRET'].every(looksSecret)).toBe(true);
    expect(looksSecret('LOG_LEVEL')).toBe(false);
    expect(newEnvRow('OPENAI_API_KEY').secret).toBe(true);
  });
});

describe('reset and duplicate (§7)', () => {
  it('lists what a reset removes', () => {
    expect(resetSummary(draftFromConfig(SAVED), CLAUDE)).toEqual({
      chips: ['--append-system-prompt "Answer briefly."', '--max-turns 40'],
      keys: ['LOG_LEVEL', 'MY_API_TOKEN'],
    });
  });

  it('copies arguments and plain variables; secret keys come over as "not set", never with a value', () => {
    expect(duplicateLaunch(draftFromConfig(SAVED))).toEqual({
      patch: {
        customArgs: ['--append-system-prompt', 'Answer briefly.', '--max-turns', '40'],
        env: [{ key: 'LOG_LEVEL', secret: false, value: 'info' }, { key: 'MY_API_TOKEN', secret: true, unset: true }],
      },
      unsetSecrets: ['MY_API_TOKEN'],
    });
  });
});

describe('preview (§4.4)', () => {
  const preview: AgentLaunchPreview = {
    supported: true,
    valid: true,
    command: '/home/sample/.gian/runtimes/claude/2.1.40/claude',
    managedArgs: [
      { token: '-p' }, { token: '--output-format' }, { token: 'stream-json' }, { token: '--permission-mode' }, { token: 'default' },
      { token: '--session-id' }, { token: '<session-id>', placeholder: true },
    ],
    customArgs: ['--append-system-prompt', 'Answer briefly.'],
    argv: ['/home/sample/.gian/runtimes/claude/2.1.40/claude', '-p', '--output-format', 'stream-json', '--permission-mode', 'default', '--session-id', '<session-id>', '--append-system-prompt', 'Answer briefly.'],
    displayCommand: '',
    managedEnv: [
      { key: 'CLAUDE_CONFIG_DIR', value: '/home/sample/.gian/agents/claude', secret: false, source: 'gian' },
      { key: 'GIAN_RUNTIME_BIN', value: '/home/sample/.gian/runtimes/claude/2.1.40/claude', secret: false, source: 'gian' },
      { key: 'GIAN_HOST_BINDING_KEY', value: '••••', secret: true, source: 'gian' },
    ],
    // A Host bug that sent a real value would still be masked.
    userEnv: [{ key: 'LOG_LEVEL', value: 'info', secret: false, source: 'user' }, { key: 'MY_API_TOKEN', value: 'EXAMPLE-0000', secret: true, source: 'user' }],
    validation: { valid: true, errors: [], warnings: [] },
    runningSessionCount: 0,
    runningSessionIds: [],
  };

  it('masks secrets whatever the Host sent and keeps Gian’s part apart from the user’s', () => {
    const parts = previewParts(preview);
    const text = previewText(parts);
    expect(text).toBe(`LOG_LEVEL=info MY_API_TOKEN=${SECRET_MASK} /home/sample/.gian/runtimes/claude/2.1.40/claude -p --output-format stream-json --permission-mode default --session-id ‹session-id› --append-system-prompt "Answer briefly."`);
    expect(text).not.toContain('EXAMPLE-0000');
    expect(parts.filter(part => part.kind === 'user').map(part => part.text)).toEqual(['--append-system-prompt', '"Answer briefly."']);
  });

  it('puts the user’s arguments first when the Host builds them first (Codex)', () => {
    const codex = { ...preview, managedArgs: [{ token: 'app-server' }], customArgs: ['--search'], argv: ['codex', '--search', 'app-server'], command: 'codex', userEnv: [] };
    expect(previewParts(codex).map(part => [part.kind, part.text])).toEqual([['command', 'codex'], ['user', '--search'], ['gian', 'app-server']]);
  });

  it('lists Gian’s environment with home paths shortened, secrets masked and the runtime path left out', () => {
    expect(gianEnvLine(preview, CLAUDE)).toEqual(['CLAUDE_CONFIG_DIR=~/.gian/agents/claude', 'GIAN_RUNTIME_BIN', `GIAN_HOST_BINDING_KEY=${SECRET_MASK}`]);
    expect(gianEnvLine(null, CLAUDE)).toEqual(['GIAN_*', 'CLAUDE_CONFIG_DIR']);
    expect(tildePath('/Users/sample/x')).toBe('~/x');
  });

  it('labels the locked chips with the catalog’s placeholders and lists the reserved rest', () => {
    const { chips, reserved } = lockedChips(CLAUDE, preview);
    expect(chips.map(chip => chip.label)).toEqual(['-p', '--output-format stream-json', '--permission-mode ‹from Defaults›', '--session-id ‹per session›']);
    expect(chips[2]!.reason).toBe('Configured from Agent Defaults and per-session mode.');
    expect(reserved).toEqual(['--continue']);
    expect(lockedChips(CLAUDE, null).chips.map(chip => chip.label)).toEqual(['-p', '--output-format stream-json', '--permission-mode ‹from Defaults›', '--session-id ‹per session›', '--continue']);
  });
});

describe('launchProviderSupported: the Host decides, the fallback list only fills silence (v0.8.4)', () => {
  const on = { supported: true };
  const off = { supported: false };
  const none = { catalog: null, hostLaunch: null, agentLaunch: undefined };

  it('lists Antigravity, by canonical plugin ID and Host aliases, next to Claude Code and Codex', () => {
    for (const key of ['claude', 'codex', 'io.gian.antigravity', 'antigravity', 'agy']) {
      expect(LAUNCH_PROVIDERS.has(key)).toBe(true);
      expect(launchProviderSupported({ ...none, providerKey: key })).toBe(true);
    }
    for (const key of ['kimi', 'grok', 'ai.deepseek.harness', 'com.zhipu.zcode', '']) {
      expect(launchProviderSupported({ ...none, providerKey: key })).toBe(false);
    }
  });

  it('never lets the fallback override an explicit supported: false from the Host', () => {
    for (const providerKey of ['claude', 'codex', 'io.gian.antigravity', 'antigravity']) {
      expect(launchProviderSupported({ ...none, catalog: off, providerKey })).toBe(false);
      expect(launchProviderSupported({ ...none, hostLaunch: off, providerKey })).toBe(false);
      expect(launchProviderSupported({ ...none, agentLaunch: off, providerKey })).toBe(false);
    }
  });

  it('follows the Host’s supported: true even for a provider outside the fallback list', () => {
    expect(launchProviderSupported({ ...none, catalog: on, providerKey: 'kimi' })).toBe(true);
    expect(launchProviderSupported({ ...none, hostLaunch: on, providerKey: 'kimi' })).toBe(true);
    expect(launchProviderSupported({ ...none, agentLaunch: on, providerKey: 'kimi' })).toBe(true);
  });

  it('ranks the Host’s answers: catalog, then the GET /launch config, then the Agent’s own launch', () => {
    expect(launchProviderSupported({ catalog: off, hostLaunch: on, agentLaunch: on, providerKey: 'antigravity' })).toBe(false);
    expect(launchProviderSupported({ catalog: on, hostLaunch: off, agentLaunch: off, providerKey: 'kimi' })).toBe(true);
    expect(launchProviderSupported({ catalog: null, hostLaunch: off, agentLaunch: on, providerKey: 'antigravity' })).toBe(false);
    expect(launchProviderSupported({ catalog: null, hostLaunch: null, agentLaunch: off, providerKey: 'antigravity' })).toBe(false);
  });
});

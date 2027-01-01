import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { AgentLaunchValidationResult, ProviderLaunchCatalog } from '@gian/shared';
import { ArgsEditor } from '../src/agents/ArgsEditor.js';
import { groupArgs, hasBlockingIssue, hostIssues, lockedEnvReason, mergeIssues, newEnvRow, validateDraft, type LaunchIssue } from '../src/agents/launch-model.js';
import { agentName } from '../src/agents/official-agents.js';
import host from './fixtures/launch-catalogs-host.json';

// The Launch of all nine agents (v0.8.8) on what a real Host answered: its
// catalogs, and its words on some arguments.
interface Answer { args: string[]; validation: AgentLaunchValidationResult }
const NINE = host as unknown as { catalog: ProviderLaunchCatalog; answers: Answer[] }[];
const by = (id: string) => NINE.find(({ catalog }) => catalog.pluginId === id)!;
const early = (args: string[], catalog: ProviderLaunchCatalog) => validateDraft({ args, env: [] }, catalog);
const all = ({ args, validation }: Answer, catalog: ProviderLaunchCatalog) => mergeIssues(early(args, catalog), hostIssues(validation, { args, env: [] }, catalog));

function editor(catalog: ProviderLaunchCatalog | null, args: string[], issues: LaunchIssue[] = []) {
  return render(<ArgsEditor catalog={catalog} preview={null} providerLabel={`${catalog?.displayName ?? ''} 1.2.3`} args={args} savedArgs={args} issues={issues}
                            editable pending={false} readOnlyNote={null} keptFlags={new Set()} onKeepFlag={() => {}} onChange={() => {}} />);
}
const said = () => screen.queryByTestId('agent-args-errors')?.textContent ?? '';

it('the Host has a Launch for all nine', () => {
  expect(NINE.map(({ catalog }) => [catalog.pluginId, catalog.supported])).toEqual([
    'ai.deepseek.harness', 'claude', 'codex', 'com.zhipu.zcode', 'grok', 'io.gian.antigravity', 'io.minimax.code', 'kimi', 'works.earendil.pi',
  ].map(id => [id, true]));
});

describe.each(NINE.map(({ catalog, answers }) => [catalog.displayName, catalog, answers] as const))('%s', (_name, catalog, answers) => {
  it('takes its suggestions, by every name, split and in one', () => {
    for (const { flag, aliases = [], takesValue } of catalog.suggestedArgs) {
      for (const name of [flag, ...aliases]) {
        expect(early(takesValue ? [name, 'one'] : [name], catalog), name).toEqual([]);
        if (!takesValue) continue;
        expect(early([`${name}=one`], catalog), name).toEqual([]);
        expect(groupArgs([name, 'one', `${name}=two`], catalog).map(chip => chip.tokens)).toEqual([[name, 'one'], [`${name}=two`]]);
        expect(early([name], catalog)).toMatchObject([{ code: 'MISSING_ARG_VALUE', severity: 'error', token: name }]);
      }
    }
  });

  it('keeps to itself what it manages, by every name', () => {
    for (const { flag, aliases = [], takesValue, valueMatch, reason } of catalog.lockedArgs) {
      if (valueMatch) continue;
      for (const args of [flag, ...aliases].flatMap(name => [[name], ...(takesValue ? [[name, 'one'], [`${name}=one`]] : [])])) {
        expect(early(args, catalog), args.join(' ')).toMatchObject([{ code: 'LOCKED_ARG', severity: 'error', reason }]);
      }
    }
    for (const { key, prefix, reason } of catalog.lockedEnv) {
      const name = prefix ? `${key}DEMO` : key;
      expect(lockedEnvReason(catalog, name)).toBe(reason);
      expect(validateDraft({ args: [], env: [newEnvRow(name, 'one')] }, catalog)).toMatchObject([{ code: 'LOCKED_ENV', severity: 'error' }]);
    }
  });

  it('blocks what the Host refuses and nothing else, and names the argument', () => {
    for (const answer of answers) {
      const issues = all(answer, catalog);
      expect(hasBlockingIssue(issues), answer.args.join(' ')).toBe(!answer.validation.valid);
      const { unmount } = editor(catalog, answer.args, issues);
      if (issues.length === 0) expect(said()).toBe('');
      else expect(said()).toContain(answer.args[0]!.split('=')[0]);
      unmount();
    }
  });
});

describe('words', () => {
  it('a value that isn’t there: the argument by its name, also where the Host leaves it out', () => {
    const { catalog, answers } = by('works.earendil.pi');
    const empty = answers.find(({ args }) => args[0] === '--tools=')!;
    expect(empty.validation.errors![0]!.token).toBeUndefined();
    editor(catalog, empty.args, all(empty, catalog));
    expect(said()).toBe('--tools needs a value.');
  });

  it('the Host’s own words about one argument: the flag alone, and a dash only where one is', () => {
    const { catalog } = by('works.earendil.pi');
    const refused = (code: string, args: string[], token?: string) => hostIssues({ valid: false, errors: [{ code, severity: 'error', field: 'customArgs', index: 0, message: 'raw', ...(token ? { token } : {}) }], warnings: [] }, { args, env: [] }, catalog);
    expect(refused('LOCKED_ARG', ['--mode=rpc'], '--mode=rpc')[0]!.token).toBe('--mode');
    for (const [args, token] of [[['--tools='], undefined], [['--tools=', '--no-tools'], undefined], [['--tools'], '--tools'], [['--tools', ''], '--tools']] as const) {
      const { unmount } = editor(catalog, [...args], refused('MISSING_ARG_VALUE', [...args], token));
      expect(said(), args.join(' ')).toBe('--tools needs a value.');
      unmount();
    }
  });

  it('a value that starts with a dash: how to write it', () => {
    const { catalog, answers } = by('claude');
    const dash = answers.find(({ args }) => args[1] === '- one')!;
    editor(catalog, dash.args, all(dash, catalog));
    expect(said()).toMatch(/^--append-system-prompt needs a value\. One that starts with a dash goes right behind it, as --append-system-prompt=value\./);
    expect(early(['--append-system-prompt=- one'], catalog)).toEqual([]);
  });

  it('twice: a word only where it counts once', () => {
    for (const { catalog, answers } of NINE) {
      for (const answer of answers.filter(({ args }) => args.length === 4)) {
        const once = !catalog.suggestedArgs.find(({ flag }) => flag === answer.args[0])!.repeatable;
        expect(all(answer, catalog).map(({ code, severity }) => [code, severity])).toEqual(once ? [['DUPLICATE_ARG', 'warning']] : []);
      }
    }
  });
});

describe('programs of the owner’s choice', () => {
  const note = () => screen.queryByTestId('agent-args-program')?.textContent ?? null;
  const pi = by('works.earendil.pi').catalog;

  it('Pi’s extensions and skills say what they are, by every name', () => {
    for (const [args, flag] of [[['-e', '/demo/one.js'], '-e'], [['--skill=/demo/skill'], '--skill']] as const) {
      const { unmount } = editor(pi, [...args]);
      expect(note()).toBe(`${flag} loads code that you chose. Pi runs it with your rights on this Mac, so add only what you trust.`);
      unmount();
    }
    editor(pi, ['--extension=/demo/one.js', '--extension', '/demo/two.js', '--skill', '/demo/skill', '--tools', 'read']);
    expect(note()).toBe('--extension, --skill load code that you chose. Pi runs it with your rights on this Mac, so add only what you trust.');
  });

  it('nothing beside other arguments, a value of that name, and other agents', () => {
    for (const [catalog, args] of [[pi, ['--tools', 'read']], [pi, ['--append-system-prompt=--skill']], [pi, []], [by('kimi').catalog, ['--skill', 'x']], [null, ['--skill', 'x']]] as const) {
      const { unmount } = editor(catalog, [...args]);
      expect(note(), args.join(' ')).toBeNull();
      unmount();
    }
    expect(agentName('works.earendil.pi')).toBe('Pi');
  });
});

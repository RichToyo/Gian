// What a Worker's delivery produced, as Gian observes it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { EventEnvelope, ProxyNotification } from '@gian/shared';
import { projectNotification } from '../src/event/project-notification.js';
import { canonicalizeHistoryEnvelopes } from '../src/session/history-store.js';
import { captureBaseline, checksFrom, commandsFrom, factsLine, linksFrom, measureFiles, workerFacts } from '../src/pa/worker-facts.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });

test('files changed during a delivery: commits and edits since its start, not what was already there', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'gian-pa-facts-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(repo, 'e.txt'), 'e\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'start');
  // Already changed before the Worker starts.
  writeFileSync(join(repo, 'b.txt'), 'owner draft\n');
  writeFileSync(join(repo, 'e.txt'), 'e\nowner line\n');
  const baseline = await captureBaseline(repo);
  assert.ok(baseline?.head);
  assert.deepEqual(baseline!.untracked, ['b.txt']);
  // The Worker's delivery.
  writeFileSync(join(repo, 'a.txt'), 'one\n2\nthree\nfour\n');
  writeFileSync(join(repo, 'd.txt'), 'x\ny\nz\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'worker');
  const files = await measureFiles(repo, baseline!);
  assert.deepEqual(files?.changed.sort((x, y) => x.path.localeCompare(y.path)), [
    { path: 'a.txt', added: 2, removed: 1 },
    { path: 'd.txt', added: 3, removed: 0 },
  ]);
  assert.equal(files?.total, 2);
  const outside = mkdtempSync(join(tmpdir(), 'gian-pa-facts-plain-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.equal(await captureBaseline(outside), null, 'not a Git checkout: no file facts');
});

test('commands, recognised checks with stated counts, and pull request links', async () => {
  const command = (callId: string, data: Record<string, unknown>) =>
    ({ session_id: 's', turn: 1, call_id: callId, event: 'x', ts: 1, data: {}, display: { type: 'activity.command', data } }) as unknown as EventEnvelope;
  const envelopes = [
    command('1', { command: 'pnpm test', status: 'running' }),
    command('1', { command: 'pnpm test', status: 'error', exitCode: 1, stdout: ' Tests  2 failed | 75 passed (77)\n' }),
    command('2', { command: 'pnpm lint', status: 'success', exitCode: 0 }),
    command('3', { command: 'pnpm exec tsc --noEmit -p .', status: 'success', exitCode: 0 }),
    command('4', { command: 'node --test test/a.test.ts', status: 'success', exitCode: 0, stdout: '# tests 12\n# pass 12\n# fail 0\n' }),
    command('5', { command: 'echo done', status: 'success', exitCode: 0 }),
    command('6', { command: 'gh pr create --fill', status: 'success', exitCode: 0, stdout: 'https://github.com/o/gian-app/pull/231\n' }),
    command('7', { command: 'pnpm build', status: 'running' }),
  ];
  const commands = commandsFrom(envelopes);
  assert.equal(commands.length, 7, 'one per command, latest state');
  assert.deepEqual(commands[0], { command: 'pnpm test', exitCode: 1, status: 'error', output: commands[0]!.output });
  assert.deepEqual(checksFrom(commands).map((c) => [c.kind, c.status, c.passed, c.failed]), [
    ['test', 'failed', 75, 2],
    ['lint', 'passed', undefined, undefined],
    ['typecheck', 'passed', undefined, undefined],
    ['test', 'passed', 12, 0],
    ['build', 'running', undefined, undefined],
  ]);
  assert.deepEqual(linksFrom(['See https://github.com/o/gian-app/pull/231.', 'https://gitlab.example.com/g/p/-/merge_requests/7']), [
    { kind: 'pull_request', url: 'https://github.com/o/gian-app/pull/231', number: 231 },
    { kind: 'merge_request', url: 'https://gitlab.example.com/g/p/-/merge_requests/7', number: 7 },
  ]);
  const facts = await workerFacts({ cwd: null, baseline: null, envelopes, finalText: 'Opened https://github.com/o/gian-app/pull/231', shared: false });
  assert.equal(facts.files, null, 'unknown, not zero');
  assert.equal(facts.links.length, 1);
  assert.ok(!('output' in facts.commands[0]!), 'command output stays out of the facts');
  assert.equal(
    factsLine({ ...facts, files: { changed: [{ path: 'a.ts', added: 4, removed: 1 }], total: 1, shared: true } }),
    'Facts: 1 file changed (a.ts +4 -1) [checkout shared with another Worker]; test failed (75 passed, 2 failed) `pnpm test`; '
      + 'lint passed `pnpm lint`; typecheck passed `pnpm exec tsc --noEmit -p .`; test passed (12 passed, 0 failed) `node --test test/a.test.ts`; '
      + 'build running `pnpm build`; 7 commands run, 1 failed; https://github.com/o/gian-app/pull/231',
  );
  assert.equal(factsLine(null), null);
});

/** Activity updates as each official Proxy sends them, through the Host's
 *  own projection and history compaction, as the Worker facts read them. */
function proxied(provider: string, updates: Array<Record<string, unknown>>): EventEnvelope[] {
  const events = updates.flatMap((data, index) => {
    const projected = projectNotification(provider, {
      jsonrpc: '2.0',
      method: 'activity.updated',
      params: {
        eventId: `event-${index}`, streamId: 'stream-1', sequence: index + 1, sessionId: 'worker-1',
        turnId: 'turn-1', sourceTurnId: 'source-1', emittedAt: new Date(1_000 + index).toISOString(), data,
      },
    } as ProxyNotification, 'worker-1', 1);
    assert.ok(projected.every((e) => e.display), `${provider} update ${index} is a standard activity`);
    return projected as unknown as EventEnvelope[];
  });
  return canonicalizeHistoryEnvelopes(events);
}
const brief = (envelopes: EventEnvelope[]) => {
  const commands = commandsFrom(envelopes);
  return {
    commands: commands.map(({ command, exitCode, status }) => [command, exitCode, status]),
    checks: checksFrom(commands).map(({ kind, status, passed, failed }) => [kind, status, passed, failed]),
  };
};
const NODE_PASS = '✔ sums price times quantity (0.3ms)\n✔ applies a percentage discount (0.06ms)\nℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ duration_ms 44.0\n';
const NODE_FAIL = '✔ sums price times quantity (0.3ms)\n✖ applies a percentage discount (0.4ms)\nℹ tests 2\nℹ suites 0\nℹ pass 1\nℹ fail 1\nℹ duration_ms 60.5\n';

test('Claude Code: Bash tool, the command on the call and the output on the result', () => {
  const tool = (id: string, status: string, data: Record<string, unknown>) =>
    ({ activityId: id, kind: 'tool', title: 'Bash', status, presentation: { type: 'tool', data: { name: 'Bash', ...data } } });
  assert.deepEqual(brief(proxied('claude', [
    tool('toolu_1', 'running', { input: { command: 'npm test', description: 'Run the tests' } }),
    { activityId: 'toolu_2', kind: 'tool', title: 'mcp__gian__pa_progress', status: 'running',
      presentation: { type: 'tool', data: { name: 'mcp__gian__pa_progress', input: { note: 'Running tests' } } } },
    tool('toolu_1', 'failed', { output: 'Exit code 1\n\n> pa-demo@1.0.0 test\n> node --test\n\n' + NODE_FAIL }),
    tool('toolu_3', 'running', { input: { command: 'npm test 2>&1; echo "exit=$?"' } }),
    tool('toolu_3', 'succeeded', { output: '> node --test\n\n' + NODE_PASS + 'exit=0' }),
    tool('toolu_4', 'running', { input: { command: 'npm run build', run_in_background: true } }),
    tool('toolu_4', 'succeeded', { output: 'Command running in background with ID: bash_1' }),
  ])), {
    commands: [['npm test', 1, 'error'], ['npm test 2>&1; echo "exit=$?"', null, 'success'], ['npm run build', null, 'running']],
    checks: [['test', 'failed', 1, 1], ['test', 'passed', 2, 0], ['build', 'running', undefined, undefined]],
  });
});

test('Codex: command activities, with the exit code on the completed item', () => {
  const command = (id: string, status: string, data: Record<string, unknown>, summary?: string) =>
    ({ activityId: id, kind: 'command', title: 'Command', status, ...(summary ? { summary } : {}),
      presentation: { type: 'command', data: { cwd: '/repo', ...data } } });
  assert.deepEqual(brief(proxied('codex', [
    command('exec-1', 'running', { command: "/bin/zsh -lc 'node --test'" }),
    command('exec-1', 'running', { command: "/bin/zsh -lc 'node --test'" }, '✔ sums price times quantity\n'),
    command('exec-1', 'failed', { command: "/bin/zsh -lc 'node --test'", exitCode: 1 }, NODE_FAIL),
    command('exec-2', 'running', { command: "/bin/zsh -lc 'node --test'" }),
    command('exec-2', 'succeeded', { command: "/bin/zsh -lc 'node --test'", exitCode: 0 }, NODE_PASS),
  ])), {
    commands: [["/bin/zsh -lc 'node --test'", 1, 'error'], ["/bin/zsh -lc 'node --test'", 0, 'success']],
    checks: [['test', 'failed', 1, 1], ['test', 'passed', 2, 0]],
  });
});

test('Kimi: Bash tool with streamed partial input; a failure carries its output as the error', () => {
  const id = (call: string) => 'kimi:gian-1:' + call;
  const bash = (call: string, status: string, data: Record<string, unknown>) =>
    ({ activityId: id(call), kind: 'tool:Bash', title: 'Bash', status, presentation: { type: 'tool', data: { name: 'Bash', ...data } } });
  const input = { command: 'node --test', timeout: 120000 };
  assert.deepEqual(brief(proxied('kimi', [
    bash('call_1', 'running', {}),
    bash('call_1', 'running', { input: '{"' }),
    bash('call_1', 'running', { input: '{"command": "node --te' }),
    bash('call_1', 'running', { input, output: NODE_FAIL }),
    // The shell process also shows as a task of its own; it is not a second command.
    { activityId: 'task:gian-1:bash-1', kind: 'task:shell', title: 'Bash: node --test', status: 'failed',
      presentation: { type: 'agent', data: { agentId: 'bash-1', state: 'failed', parentToolCallId: id('call_1') } } },
    bash('call_1', 'failed', { input, error: NODE_FAIL + '\n✖ failing tests:\n  AssertionError\nCommand failed with exit code: 1.' }),
    { activityId: id('call_2'), kind: 'tool:Edit', title: 'Edit', status: 'succeeded',
      presentation: { type: 'tool', data: { name: 'Edit', input: { path: 'price.js' }, output: 'Replaced 1 occurrence in price.js' } } },
    bash('call_3', 'running', { input: '{"command":"node --test","timeout":120000}' }),
    bash('call_3', 'succeeded', { input, output: NODE_PASS }),
  ])), {
    commands: [['node --test', 1, 'error'], ['node --test', null, 'success']],
    checks: [['test', 'failed', 1, 1], ['test', 'passed', 2, 0]],
  });
});

test('Grok: the ACP execute kind, with its raw input and the result content', () => {
  assert.deepEqual(brief(proxied('grok', [
    { activityId: 'tc-1', kind: 'tool', title: 'npm test', status: 'running',
      presentation: { type: 'tool', data: { name: 'execute' } }, details: { command: 'npm test' } },
    { activityId: 'tc-1', kind: 'tool', title: 'npm test', status: 'succeeded',
      presentation: { type: 'tool', data: { name: 'execute' } },
      details: { outputDelta: 'Tests: 3 passed, 3 total', content: [{ type: 'content', content: { type: 'text', text: 'Tests: 3 passed, 3 total' } }] } },
    { activityId: 'tc-2', kind: 'tool', title: 'Read', status: 'succeeded', presentation: { type: 'tool', data: { name: 'read' } }, details: { path: 'a.ts' } },
  ])), { commands: [['npm test', null, 'success']], checks: [['test', 'passed', 3, undefined]] });
});

test('ZCode: Bash tool, the input carried onto the result', () => {
  const bash = (status: string, data: Record<string, unknown>) =>
    ({ activityId: 'call_1', kind: 'tool:Bash', title: 'Bash', status, presentation: { type: 'tool', data: { name: 'Bash', input: { command: 'pnpm lint' }, ...data } } });
  assert.deepEqual(brief(proxied('zcode', [
    bash('running', {}),
    bash('failed', { output: 'src/a.ts\n  1:1  error  Unexpected var  no-var\n\n✖ 1 problem (1 error, 0 warnings)' }),
  ])), { commands: [['pnpm lint', null, 'error']], checks: [['lint', 'failed', undefined, undefined]] });
});

test('DSH: bash tool with JSON input; the result is named by its call id and carries content blocks', () => {
  assert.deepEqual(brief(proxied('dsh', [
    { activityId: 'call_00', kind: 'bash', title: 'bash', status: 'running', stepId: 'source-1:step:1',
      presentation: { type: 'tool', data: { name: 'bash', input: '{"command":"cargo test"}' } } },
    { activityId: 'call_00', kind: 'call_00', title: 'call_00', status: 'succeeded',
      presentation: { type: 'tool', data: { name: 'call_00', output: JSON.stringify([{ type: 'text', text: 'test result: ok. 4 passed; 0 failed' }]) } },
      details: { native: [{ type: 'text', text: 'test result: ok. 4 passed; 0 failed' }] } },
    { activityId: 'call_01', kind: 'grep', title: 'grep', status: 'running', presentation: { type: 'tool', data: { name: 'grep', input: '{"pattern":"x"}' } } },
  ])), { commands: [['cargo test', null, 'success']], checks: [['test', 'passed', 4, 0]] });
});

test('Antigravity: command activities, else the execute tool with its input under details', () => {
  assert.deepEqual(brief(proxied('antigravity', [
    { activityId: 'agy-1', kind: 'tool', title: 'Run npm run build', status: 'running',
      presentation: { type: 'command', data: { command: 'npm run build' } }, details: { input: { CommandLine: 'npm run build', Cwd: '/repo' } } },
    { activityId: 'agy-1', kind: 'tool', title: 'Run npm run build', status: 'succeeded', summary: 'built in 1.2s',
      presentation: { type: 'command', data: { command: 'npm run build' } }, details: { input: { CommandLine: 'npm run build' }, output: { exitCode: 0 } } },
    { activityId: 'agy-2', kind: 'tool', title: 'pytest', status: 'failed', summary: '1 failed, 3 passed in 0.2s',
      presentation: { type: 'tool', data: { name: 'execute' } }, details: { input: { CommandLine: 'pytest -q' } } },
  ])), {
    commands: [['npm run build', 0, 'success'], ['pytest -q', null, 'error']],
    checks: [['build', 'passed', undefined, undefined], ['test', 'failed', 3, 1]],
  });
});

test('the live Kimi Worker: two node --test runs become two checks, and the facts line counts the failure', async () => {
  const bash = (call: string, status: string, data: Record<string, unknown>) =>
    ({ activityId: 'kimi:gian-1:' + call, kind: 'tool:Bash', title: 'Bash', status, presentation: { type: 'tool', data: { name: 'Bash', ...data } } });
  const input = { command: 'node --test', timeout: 120000 };
  const facts = await workerFacts({ cwd: null, baseline: null, shared: false, finalText: '', envelopes: proxied('kimi', [
    bash('a', 'running', { input: '{"' }),
    bash('a', 'failed', { input, error: NODE_FAIL + 'Command failed with exit code: 1.' }),
    bash('b', 'succeeded', { input, output: NODE_PASS }),
  ]) });
  assert.equal(factsLine(facts), 'Facts: test failed (1 passed, 1 failed) `node --test`; test passed (2 passed, 0 failed) `node --test`; 2 commands run, 1 failed');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ManagedHostProcessTree,
  descendantsOf,
  parseCommandList,
  parseProcessList,
  type ProcessTreeOps,
  type TreeProcess,
} from '../src/process-tree.js';

const PS = [
  '  100     1   100 Thu Dec  3 16:52:01 2026',
  '  200   100   100 Thu Dec  3 16:52:02 2026',
  '  300   200   300 Thu Dec  3 16:52:03 2026',
  '  301   300   300 Thu Dec  3 16:52:04 2026',
  '  400   200   400 Thu Dec  3 16:52:05 2026',
  '  500     1   500 Thu Dec  3 16:52:06 2026',
].join('\n');

test('parses ps output into pid, parent, group and start time', () => {
  const list = parseProcessList(PS);
  assert.equal(list.length, 6);
  assert.deepEqual(list[2], { pid: 300, ppid: 200, pgid: 300, started: 'Thu Dec 3 16:52:03 2026' });
});

test('walks every descendant of the Host, not its siblings', () => {
  const pids = descendantsOf(200, parseProcessList(PS)).map(entry => entry.pid);
  assert.deepEqual(pids.sort(), [300, 301, 400]);
});

function fakeOps(initial: TreeProcess[]) {
  let processes = initial;
  const kills: Array<[number, string]> = [];
  const ops: ProcessTreeOps = {
    list: () => processes,
    commands: () => [],
    kill: (pid, signal) => { kills.push([pid, signal]); },
    ownPgid: 100,
  };
  return { ops, kills, set: (next: TreeProcess[]) => { processes = next; } };
}

test('reaps what the Host left running, by group for Proxy leaders, after the Host is gone', () => {
  const list = parseProcessList(PS);
  const { ops, kills, set } = fakeOps(list);
  const tree = new ManagedHostProcessTree(ops);
  assert.equal(tree.snapshot(200), 3);
  // The Host exits; its children are re-parented to launchd. 301 has exited,
  // and 400's pid now belongs to an unrelated new process.
  set([
    { ...list[2]!, ppid: 1 },
    { pid: 400, ppid: 1, pgid: 400, started: 'Thu Dec 3 18:00:00 2026' },
  ]);
  assert.deepEqual(tree.reap(), [300]);
  assert.deepEqual(kills, [[-300, 'SIGKILL'], [300, 'SIGKILL']]);
  assert.deepEqual(tree.reap(), [], 'a reap forgets the snapshot');
});

test('never signals the app\'s own process group', () => {
  const { ops, kills } = fakeOps([
    { pid: 200, ppid: 100, pgid: 100, started: 'a' },
    { pid: 100, ppid: 200, pgid: 100, started: 'b' },
  ]);
  const tree = new ManagedHostProcessTree(ops);
  tree.snapshot(200);
  tree.reap();
  assert.deepEqual(kills, [[100, 'SIGKILL']]);
});

test('is a no-op where process trees are not supported', () => {
  const tree = new ManagedHostProcessTree(null);
  assert.equal(tree.snapshot(200), 0);
  assert.deepEqual(tree.reap(), []);
});

test('stops orphaned Hosts of this app with their trees, and nothing else', () => {
  const host = '/Applications/Gian.app/Contents/Resources/runtime/node /Applications/Gian.app/Contents/Resources/app.asar.unpacked/node_modules/@gian/host/dist/index.js';
  const kills: Array<[number, string]> = [];
  const ops: ProcessTreeOps = {
    list: () => [
      { pid: 1222, ppid: 1, pgid: 1222, started: 'a' },
      { pid: 2000, ppid: 1222, pgid: 2000, started: 'b' },
      { pid: 3000, ppid: 900, pgid: 3000, started: 'c' },
    ],
    commands: () => [
      { pid: 1222, ppid: 1, command: host },
      { pid: 3000, ppid: 900, command: host },
      { pid: 4000, ppid: 1, command: `${host} --other` },
      { pid: 2000, ppid: 1222, command: '/bin/zsh -l' },
    ],
    kill: (pid, signal) => { kills.push([pid, signal]); },
    ownPgid: 900,
  };
  const tree = new ManagedHostProcessTree(ops);
  assert.deepEqual(tree.reapOrphanedHosts(host), [1222]);
  assert.deepEqual(kills, [[1222, 'SIGKILL'], [-2000, 'SIGKILL'], [2000, 'SIGKILL']]);
});

test('an orphan PID reused during the tree snapshot cannot target the replacement or its children', () => {
  const host = '/app/runtime/host';
  const { ops, kills } = fakeOps([
    { pid: 1222, ppid: 1, pgid: 1222, started: 'new' },
    { pid: 2000, ppid: 1222, pgid: 2000, started: 'later' },
  ]);
  let command = host;
  ops.commands = () => [{ pid: 1222, ppid: 1, command }];
  const list = ops.list;
  ops.list = () => {
    command = '/other/app';
    return list();
  };
  const tree = new ManagedHostProcessTree(ops);
  const reaped = tree.reapOrphanedHosts(host);
  assert.deepEqual(kills, []);
  assert.deepEqual(reaped, []);
  assert.deepEqual(tree.reap(), []);
});

test('parses full command lines with spaces', () => {
  assert.deepEqual(parseCommandList('  12     1 /bin/zsh -l\n'), [{ pid: 12, ppid: 1, command: '/bin/zsh -l' }]);
});

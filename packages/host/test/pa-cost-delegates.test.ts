import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { createBotCostDelegates, prepareFirstPrompt, RULES_VERSION, sessionStartSeed } from '../src/pa/cost/index.js';
import { readMemoryPage, searchMemory } from '../src/pa/cost/memory.js';
import { PaMemory } from '../src/pa/memory.js';

const scene = conversationScene();
const worker = scene.task.workers[0]!;
const dm = { kind: 'dm' as const, channelId: 'dm', privateMemory: 'PRIVATE_JOURNAL', continuation: 'Open task t1; owner question q1; approved option o1' };
const group = { kind: 'group' as const, origin: scene.task.origin!, authorizedRoomSummary: 'Room only' };

test('accepted native seed survives restart, failed launch retries and scope/version changes require rotation', () => {
  let loads = 0;
  const load = () => { loads++; return sessionStartSeed({ nativeId: 'a', rulesVersion: RULES_VERSION, scope: dm }); };
  const start = () => prepareFirstPrompt('a', RULES_VERSION, dm, null, load)!;
  const first = start();
  assert.deepEqual(start(), first);
  assert.equal(prepareFirstPrompt('a', RULES_VERSION, dm, JSON.parse(JSON.stringify(first.receipt)), load), null);
  assert.equal(loads, 2);
  assert.throws(() => prepareFirstPrompt('a', 'changed', dm, first.receipt, load), /rotate/);
  assert.throws(() => prepareFirstPrompt('a', RULES_VERSION, group, first.receipt, load), /rotate/);
  const next = prepareFirstPrompt('b', RULES_VERSION, dm, null, load)!;
  assert.equal(next.text, first.text);
  assert.ok(next.text.includes(dm.continuation));
  assert.notEqual(next.receipt.seedKey, first.receipt.seedKey);
  const room = sessionStartSeed({ nativeId: 'c', rulesVersion: RULES_VERSION, scope: group });
  assert.equal(room, 'Room only');
});

test('compact worker and status carry authorized expansion, blockers, timestamps and overflow', () => {
  const blocker = { taskId: scene.task.taskId, assignmentId: worker.assignmentId, text: worker.latestProgress!, progressAt: worker.progressAt };
  const cost = createBotCostDelegates(({ authorizedOrigin }) => {
    assert.deepEqual(authorizedOrigin, group.origin);
    return { counts: { waiting: 52 }, blockers: Array(52).fill(blocker), overflowCount: 0 };
  });
  const summary = cost.summarizeStatus({ botId: worker.botId, authorizedOrigin: group.origin });
  assert.deepEqual(summary.blockers[0], blocker);
  assert.equal(summary.blockers.length + summary.overflowCount, 52);
  assert.ok(JSON.stringify(summary).length <= 1600);
  const event = { ...blocker, status: 'waiting', awaitingReply: true, blocker: blocker.text,
    detailId: worker.detailId, summary: 'a'.repeat(10000), nextStep: 'Review' };
  const compact = cost.compactEvent(event);
  assert.ok(compact.includes(worker.detailId) && compact.includes(blocker.text) && compact.length <= 1000);
  assert.ok(cost.compactEvent({ ...event, blocker: 'x'.repeat(1200) }).includes('x'.repeat(1200)));
});

test('rotation uses occupancy and waits until idle, including estimated and small-window sessions', () => {
  const { rotation } = createBotCostDelegates(() => ({ counts: {}, blockers: [], overflowCount: 0 }));
  const sample = { nativeId: 'n', freshContextTokens: 99000, estimatedTokens: 110000, dispatchActive: false, windowSafetyLimit: 600000 };
  assert.equal(rotation(sample).action, 'continue');
  assert.equal(rotation({ ...sample, freshContextTokens: 100000, dispatchActive: true }).action, 'rotate_when_idle');
  assert.deepEqual(rotation({ ...sample, freshContextTokens: null }), { basis: 'estimated', threshold: 100000, action: 'rotate_now' });
  assert.equal(rotation({ ...sample, windowSafetyLimit: 50000 }).action, 'rotate_now');
});

test('private memory search locates journal lines and read pagination round trips UTF-16', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-cost-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new PaMemory(dir);
  const active = { kind: 'dm' as const, botId: 'bot' };
  const path = 'journal/2026-12-08.md';
  const content = 'start\n😀 token\nsecond token\n';
  memory.write('bot', 'Bot', path, content);
  assert.deepEqual(searchMemory(memory, active, 'bot', 'token', 1), { scope: 'memory', complete: false,
    results: [{ path, start_line: 2, end_line: 2, excerpt: '😀 token' }] });
  let position: { line: number; column: number } | null = { line: 1, column: 0 };
  let text = '';
  while (position) {
    const page = readMemoryPage(memory, active, 'bot', { path, ...position, max_chars: 3 });
    text += page.text;
    position = page.next;
  }
  assert.equal(text, content);
  assert.throws(() => searchMemory(memory, { kind: 'group', botId: 'bot' }, 'bot', 'token'));
  assert.throws(() => readMemoryPage(memory, active, 'other', { path, line: 1 }));
  symlinkSync(dir, join(memory.dir('bot'), 'notes', 'escape'));
  assert.throws(() => readMemoryPage(memory, active, 'bot', { path: 'notes/escape/file.md', line: 1 }));
});

import { continuationSummary, contextOccupancy } from '../src/pa/cost/continuation.js';

test('bounded reseed keeps questions, decisions, exact locks and evidence when work overflows', () => {
  const continuation = continuationSummary({ work: Array.from({ length: 100 }, (_, i) => ({ id: 'task-' + i, text: 'a'.repeat(500) })),
    questions: [{ id: 'ask-1', text: 'Approve?' }], decisions: [{ id: 'int-1', text: 'option-01' }],
    locks: [{ id: 'worker', text: 'model/effort' }], deadlines: [{ id: 'timer', text: 'Tomorrow' }],
    evidence: [{ id: worker.detailId, text: 'Build evidence' }] });
  const seed = sessionStartSeed({ nativeId: 'new', rulesVersion: RULES_VERSION, scope: { ...dm, continuation } });
  for (const value of ['task-0', 'Additional records', 'ask-1', 'option-01', 'model/effort', 'timer', worker.detailId])
    assert.ok(seed.includes(value));
  const sample = { nativeId: 'new', observedAt: 4, requestId: 'r', effectiveCacheTtlSeconds: null, inputTokensIncludingCachedPrefix: 87654 };
  const chars = { seedChars: 10000, transcriptChars: 120000, toolChars: 80000 };
  assert.equal(contextOccupancy('new', sample, 4, chars).freshContextTokens, 87654);
  for (const stale of [null, { ...sample, nativeId: 'old' }, { ...sample, observedAt: 3 }])
    assert.deepEqual(contextOccupancy('new', stale, 4, chars), { freshContextTokens: null, estimatedTokens: 105000 });
});

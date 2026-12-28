// An assistant's chat reads as the owner's words and one-line event notes,
// not the engine's instruction blocks.
import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_DELIVERY_PREFIX,
  assistantEventTag,
  describeAssistantEvent,
  presentAssistantItems,
  presentBotItems,
  presentWorkerItems,
} from '../src/presentation/assistant-transcript.js';
import type { MsgItem, TranscriptItem } from '../src/types.js';

const INSTRUCTIONS = `${ASSISTANT_DELIVERY_PREFIX}You are the responsible assistant in this one job.\nAssistant: Release bot\nJob: Ship 0.7`;

function delivered(id: string, body: string, turn: number): MsgItem {
  return { kind: 'user', id, text: `${INSTRUCTIONS}\n\n${body}`, exec: 'claude', ts: turn * 1000, turn };
}

describe('presentAssistantItems', () => {
  it('leaves ordinary chats untouched (same array)', () => {
    const items: TranscriptItem[] = [
      { kind: 'user', id: 'u', text: 'hello', exec: 'codex', ts: 1, turn: 1 },
      { kind: 'assistant', id: 'a', text: 'hi', exec: 'codex', ts: 2, turn: 1 },
    ];
    expect(presentAssistantItems(items)).toBe(items);
  });

  it('shows an owner message as just what the owner typed', () => {
    const [item] = presentAssistantItems([delivered('u1', 'Owner: Please ship it today.', 1)]);
    expect(item).toMatchObject({ kind: 'user', text: 'Please ship it today.' });
    expect((item as MsgItem).text).not.toContain('[Gian PA]');
  });

  it('turns a Worker report into one status line naming the Worker', () => {
    const report = delivered('u2', `[Gian event / worker / worker.completed / ev-1]\n${JSON.stringify({
      sessionId: 'w-1', summary: 'Tests pass on CI.\nDetails follow.',
    })}`, 2);
    const [item] = presentAssistantItems([report], id => (id === 'w-1' ? 'Fix the flaky test' : undefined));
    expect(item).toMatchObject({ kind: 'status', id: 'u2', turn: 2, text: 'Fix the flaky test finished: Tests pass on CI.' });
  });

  it('keeps a trimmed, unparseable payload readable', () => {
    const report = delivered('u3', '[Gian event / timer / timer.due / ev-2]\n{"note":"Check CI', 3);
    const [item] = presentAssistantItems([report]);
    expect(item).toMatchObject({ kind: 'status', text: 'Follow-up due' });
  });
});

describe('describeAssistantEvent', () => {
  it('names each kind of event', () => {
    expect(describeAssistantEvent('worker', 'worker.needs_user', { description: 'Approve npm publish' }))
      .toBe('Worker needs you: Approve npm publish');
    expect(describeAssistantEvent('worker', 'worker.needs_user', { description: 'Tool mcp__gian__pa_progress requires permission.' }))
      .toBe('Worker needs you: Tool gian.pa_progress requires permission.');
    expect(describeAssistantEvent('worker', 'worker.progress', { note: 'Half done' }))
      .toBe('Worker reported progress: Half done');
    expect(describeAssistantEvent('worker', 'job.accepted', { summary: 'Released 0.7.0' }))
      .toBe('Closed work: Released 0.7.0');
    expect(describeAssistantEvent('connector', 'connector.github.ci', { name: 'GitHub' }))
      .toBe('GitHub: github ci');
    expect(describeAssistantEvent('connector', 'connector.ci.build',
      { name: 'GitHub CI', data: { build: 101, branch: 'main', status: 'failed', nested: { a: 1 } } }))
      .toBe('GitHub CI: ci build · 101 · main · failed');
  });

  it('reads every bot event as words, never as a raw kind', () => {
    const lines = [
      describeAssistantEvent('bot', 'work.opened', { title: 'Get #231 green', goal: 'CI green' }),
      describeAssistantEvent('user', 'work.created', { title: 'Ship 0.7', goal: '' }),
      describeAssistantEvent('bot', 'job.accepted', { title: 'Get #231 green', summary: 'All checks pass' }),
      describeAssistantEvent('bot', 'ask.opened', { question: 'Send the draft to Mara?' }),
      describeAssistantEvent('user', 'message', { text: 'Also bump Electron' }),
      describeAssistantEvent('worker', 'worker.approval', { workerTitle: 'Fix relay', description: 'Run pnpm test' }),
      describeAssistantEvent('worker', 'worker.question', { workerTitle: 'Fix relay', description: 'Which branch?' }),
      describeAssistantEvent('worker', 'worker.unknown', { workerTitle: 'Fix relay' }),
      describeAssistantEvent('worker', 'worker.lost_track', { workerTitle: 'Fix relay' }),
      describeAssistantEvent('bot', 'memory.updated', {}),
      describeAssistantEvent('connector', 'connector.check_suite.completed', { name: 'GitHub CI', data: { pr: 231 } }),
    ];
    expect(lines).toEqual([
      'Started work: Get #231 green',
      'Started work: Ship 0.7',
      'Closed work: Get #231 green · All checks pass',
      'Asked you: Send the draft to Mara?',
      'You wrote: Also bump Electron',
      'Fix relay asks for approval: Run pnpm test',
      'Fix relay asks: Which branch?',
      'Fix relay ended without a clear result',
      'Fix relay lost track',
      'Updated memory',
      'GitHub CI: check suite completed · 231',
    ]);
    for (const line of lines) expect(line).not.toMatch(/\b[a-z]+\.[a-z_]+\b|Event ·|bot ·/);
    expect(assistantEventTag('bot', 'work.opened')).toBe('Work');
    expect(assistantEventTag('bot', 'memory.updated')).toBe('Memory');
    expect(describeAssistantEvent('bot', 'memory.updated', {
      files: [{ path: 'MEMORY.md', change: 'modified' }, { path: 'notes/relay.md', change: 'created' }],
    })).toBe('Updated memory: MEMORY.md, notes/relay.md');
    expect(assistantEventTag('user', 'message')).toBe('You');
    for (const [source, kind] of [['bot', 'x.y'], ['user', 'x'], ['timer', 'x'], ['gian', 'x']] as const) {
      expect(assistantEventTag(source, kind)).not.toBe('Event');
    }
  });

  it('tags events by where they came from, with the Worker\'s Agent logo', () => {
    expect(assistantEventTag('worker', 'worker.completed')).toBe('Worker');
    expect(assistantEventTag('connector', 'connector.ci.build')).toBe('Connector');
    expect(assistantEventTag('timer', 'timer.due')).toBe('Follow-up');
    expect(assistantEventTag('worker', 'job.accepted')).toBe('Work');
    const report = delivered('u9', '[Gian event / worker / worker.completed / ev-9]\n{"sessionId":"w-1","summary":"Tests pass"}', 4);
    const [item] = presentAssistantItems([report], id => (id === 'w-1' ? { name: 'Fix the test', proxy: 'codex' } : undefined));
    expect(item).toMatchObject({
      kind: 'status',
      tag: 'Worker',
      text: 'Fix the test finished: Tests pass',
      icon: { light: '/api/proxies/codex/logo/light', dark: '/api/proxies/codex/logo/dark' },
    });
  });
});

describe('presentWorkerItems', () => {
  it('shows the task without the supervision block, and says who gave it where its author is not known', () => {
    const task = { kind: 'user', id: 'w1', text: '[Supervised Gian Worker] Use pa.progress for material intermediate results.\n\nCount the lines of price.js.', ts: 1, turn: 1 } as TranscriptItem;
    const plain = { kind: 'user', id: 'w2', text: 'Thanks', ts: 2, turn: 2 } as TranscriptItem;
    // The bot is the message's author (authors.tsx): its words alone.
    const [first, second] = presentWorkerItems([task, plain], true);
    expect(first).toMatchObject({ kind: 'user', text: 'Count the lines of price.js.' });
    expect(second).toBe(plain);
    // A bot this app does not know, a deleted one: the words say it.
    expect(presentWorkerItems([task], false)[0]).toMatchObject({ text: '[From your assistant] Count the lines of price.js.' });
    expect(presentWorkerItems([plain], false)[0]).toBe(plain);
  });
});

describe('presentBotItems (0.7 bots)', () => {
  const user = (id: string, text: string): MsgItem => ({ kind: 'user', id, text, exec: 'claude', ts: 1000, turn: 1 });

  it('leaves a single owner message as typed', () => {
    const plain = user('u1', 'Ship it today');
    const { items, shownEventIds } = presentBotItems([plain]);
    expect(items).toEqual([plain]);
    expect(shownEventIds.size).toBe(0);
  });

  it('splits a batch into the owner\'s words and one line per event, and reports the events shown', () => {
    const batch = user('u1', [
      '[Gian: 4 items arrived]',
      '',
      'Owner: Ship it today',
      '',
      'Owner (work item job-1): And the notes',
      '',
      '[Gian event / worker / worker.stalled / ev-2] (work item job-1)',
      '{"sessionId":"w-1","workerTitle":"Fix relay","minutes":12}',
      '',
      'Owner answered your question ask-1 "Reply now?": Later',
    ].join('\n'));
    const { items, shownEventIds } = presentBotItems([batch], id => (id === 'w-1' ? { name: 'Fix relay' } : undefined));
    expect(items.map(item => (item.kind === 'user' || item.kind === 'status' ? item.text : item.kind))).toEqual([
      'Ship it today',
      'And the notes',
      'Fix relay shows no output for 12 min',
      'You answered: Later',
    ]);
    expect(items.map(item => item.id)).toEqual(['u1', 'u1#1', 'u1#2', 'u1#3']);
    expect(items[2]).toMatchObject({ kind: 'status', tag: 'Worker', targetSessionId: 'w-1' });
    expect([...shownEventIds]).toEqual(['ev-2']);
  });

  it('has no line for a question that stands in the conversation itself, nor for its answer', () => {
    const batch = user('u1', [
      '[Gian: 3 items arrived]',
      '',
      '[Gian event / bot / ask.opened / ev-7]',
      '{"askId":"ask-1","question":"Reply now?"}',
      '',
      '[Gian event / bot / ask.opened / ev-8]',
      '{"askId":"ask-9","question":"Which branch?"}',
      '',
      'Owner answered your question ask-1 "Reply now?": Later',
    ].join('\n'));
    const told = (askIds?: Set<string>) => presentBotItems([batch], undefined, askIds).items.map(item => (item as { text: string }).text);
    expect(told()).toHaveLength(3);
    expect(told(new Set(['ask-1']))).toEqual([told()[1]]);
  });

  it('says a Worker that finished by asking something waits for a reply, and when it works again', () => {
    expect(describeAssistantEvent('worker', 'worker.completed', { sessionId: 'w', report: 'Should I merge?', awaitingReply: true }, () => ({ name: 'Fix relay' })))
      .toBe('Fix relay finished and waits for a reply');
    expect(describeAssistantEvent('worker', 'worker.resumed', { workerTitle: 'Fix relay' })).toBe('Fix relay is working again');
  });

  it('reads an urgent Worker note steered into a running turn as a Worker line', () => {
    const { items } = presentBotItems([user('u1', '[Gian, while you work] Worker "Fix relay" (session w-1) failed: tests broke')]);
    expect(items[0]).toMatchObject({ kind: 'status', tag: 'Worker', text: 'Worker "Fix relay" failed: tests broke', targetSessionId: 'w-1' });
  });

  it('turns a task the bot or the owner started into a task start, not a line', () => {
    const batch = user('u1', [
      '[Gian: 2 items arrived]',
      '',
      'Owner opened work item job-7: Ship 0.7\nGoal: Ship it',
      '',
      '[Gian event / bot / work.opened / ev-3] (work item job-8)',
      '{"title":"Get #231 green","goal":"CI green"}',
    ].join('\n'));
    const { items, shownEventIds, taskStarts } = presentBotItems([batch]);
    expect(items).toEqual([]);
    expect(taskStarts).toEqual([
      { id: 'u1', taskId: 'job-7', title: 'Ship 0.7', ts: 1000 },
      { id: 'u1#1', taskId: 'job-8', title: 'Get #231 green', ts: 1000 },
    ]);
    expect([...shownEventIds]).toEqual(['ev-3']);
  });

  it('shows no Worker progress in the conversation (it belongs in the Activity)', () => {
    const batch = user('u1', [
      '[Gian: 3 items arrived]',
      '',
      '[Gian event / worker / worker.progress / ev-4] (work item job-1)',
      '{"sessionId":"w-1","note":"pa.progress: halfway"}',
      '',
      '[Gian event / worker / worker.resumed / ev-5]',
      '{"sessionId":"w-1","workerTitle":"Fix relay"}',
      '',
      '[Gian event / bot / memory.updated / ev-6] (work item job-1)',
      '{"files":[{"path":"MEMORY.md","change":"modified"}]}',
    ].join('\n'));
    const { items, shownEventIds } = presentBotItems([batch]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'status', tag: 'Memory', text: 'Updated memory: MEMORY.md' });
    expect([...shownEventIds]).toEqual(['ev-4', 'ev-5', 'ev-6']);
  });

  it('reads a Worker\'s event as the Go Host words it: its name, its session and what it says', () => {
    const batch = user('u1', [
      '[Gian: 3 items arrived]',
      '',
      '[Gian event / worker / worker.completed / ev-7] (work item job-1) conversation_id: c-1 root_id: m-1',
      'Worker "Tidy the importer" (session w-1, assignment as-1) completed.',
      'Report:',
      'The importer has one job now.',
      '',
      '- Both callers use it',
      '',
      '[Gian event / worker / worker.completed / ev-8]',
      'Worker "Worker" (session w-2, assignment as-2) completed and waits for a reply (awaitingReply).',
      '',
      '[Gian event / worker / worker.approval / ev-9]',
      'Worker "Fix relay" (session w-3, assignment as-3) asks for approval: git push origin release',
      'category: command',
      'session_id: w-3',
      'interaction_id: i-1',
      'options: allow=Allow once, reject=Reject',
      'Decide with interaction.respond or ask the owner with pa.ask.',
    ].join('\n'));
    const { items, shownEventIds } = presentBotItems([batch], id => (id === 'w-2' ? { name: 'Read the notes', proxy: 'codex' } : undefined));
    expect(items.map(item => (item.kind === 'status' ? [item.tag, item.text, item.targetSessionId] : item.kind))).toEqual([
      ['Worker', 'Tidy the importer finished: The importer has one job now.', 'w-1'],
      ['Worker', 'Read the notes finished and waits for a reply', 'w-2'],
      ['Worker', 'Fix relay asks for approval: git push origin release', 'w-3'],
    ]);
    expect([...shownEventIds]).toEqual(['ev-7', 'ev-8', 'ev-9']);
  });

  it('still reads turns from the first 0.7 Hosts, which began with the instructions', () => {
    const { items } = presentBotItems([user('u1', '[Gian bot] You are Lead, a bot.\nCharter: x\n\nOwner: Ship it')]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'user', text: 'Ship it' });
  });
});

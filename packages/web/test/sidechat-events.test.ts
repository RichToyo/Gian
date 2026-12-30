/**
 * Side Chat snapshot projector (`src/presentation/sidechat-events.ts`,
 * gian.proxy/2.0 proposal §10.5): folds the Host-broadcast public snapshot
 * (raw notifications + user_inputs + uncertain_turn_id) through the shared
 * display pipeline, with deterministic turn numbering, and merges live
 * optimistic echoes until the snapshot catches up (SES-003 semantics).
 */
import { describe, expect, it } from 'vitest';
import type { SideChatInfo } from '@gian/shared';

import {
  mergeSideChatEchoes,
  projectSideChatSnapshot,
} from '../src/presentation/sidechat-events.js';
import type { MsgItem, TranscriptItem } from '../src/types.js';

function snapshot(overrides: Partial<SideChatInfo> = {}): SideChatInfo {
  return {
    id: 'sc-1',
    parent_session_id: 's-parent',
    ordinal: 1,
    name: null,
    stream_id: 'stream-1',
    state: 'idle',
    status: 'open',
    anchor: { type: 'empty' },
    session_config: {},
    last_error: null,
    uncertain_turn_id: null,
    events: [],
    user_inputs: [],
    created_at: '2026-08-20T08:00:00.000Z',
    updated_at: '2026-08-20T08:00:00.000Z',
    ...overrides,
  };
}

function notify(
  method: string,
  data: Record<string, unknown>,
  turnId: string | null = 'pt-1',
  emittedAt = '2026-08-20T08:01:00.000Z',
): unknown {
  return {
    jsonrpc: '2.0',
    method,
    params: { sessionId: 'sc-1', ...(turnId !== null ? { turnId } : {}), emittedAt, data },
  };
}

const OPTIONS = { uncertainTurnMessage: 'Turn interrupted — outcome uncertain.' };

describe('projectSideChatSnapshot', () => {
  it('ends a failed turn and releases only optimistic sends older than the terminal', () => {
    const at = '2026-08-20T08:01:00.000Z';
    const terminalTs = Date.parse(at);
    const failedSnapshot = snapshot({ state: 'idle', events: [
      notify('turn.started', {}, 'pt-1'),
      notify('turn.failed', { error: { message: 'Runtime fenced' } }, 'pt-1', at),
    ] });
    const projected = projectSideChatSnapshot(failedSnapshot, 'kimi', OPTIONS);
    expect(projected.some(item => item.kind === 'error')).toBe(true);
    expect(projected.some(item => item.kind === 'turn-end')).toBe(true);
    const echo: MsgItem = {
      kind: 'user', id: 'optimistic:sc-1:send-old', text: 'unmatched input', exec: 'kimi',
      ts: terminalTs - 1, turn: 0, pending: true,
    };
    expect(mergeSideChatEchoes(projected, [echo], failedSnapshot).at(-1))
      .toMatchObject({ pending: false, failed: true });
    expect(mergeSideChatEchoes(projected, [{ ...echo, ts: terminalTs + 1 }], failedSnapshot).at(-1))
      .toMatchObject({ pending: true });
    expect(mergeSideChatEchoes(projected, [echo], { ...failedSnapshot, state: 'running' }).at(-1))
      .toMatchObject({ pending: true });
  });
  it('preserves the ordered composer document for inline quote rendering', () => {
    const quote = {
      type: 'pastedText' as const,
      id: 'quote-1',
      text: 'selected answer',
      lineCount: 1,
      byteSize: 15,
      origin: 'selection' as const,
    };
    const composerDocument = {
      version: 1 as const,
      segments: [
        { type: 'reference' as const, id: quote.id, referenceType: 'context' as const, label: 'selected answer' },
        { type: 'text' as const, text: ' follow up' },
      ],
    };

    const items = projectSideChatSnapshot(snapshot({
      user_inputs: [{
        turn_id: 'pt-1',
        input: [{ type: 'text', text: 'follow up' }],
        context_items: [quote],
        composer_document: composerDocument,
        created_at: '2026-08-20T08:00:30.000Z',
      }],
    }), 'codex', OPTIONS);

    expect(items[0]).toMatchObject({
      kind: 'user',
      contextItems: [quote],
      composerDocument,
    });
  });

  it('projects user inputs ahead of their turn and runtime events in order, with sequential turn numbers', () => {
    const items = projectSideChatSnapshot(snapshot({
      user_inputs: [
        { turn_id: 'pt-1', input: [{ type: 'text', text: 'first question' }], created_at: '2026-08-20T08:00:30.000Z' },
        { turn_id: 'pt-2', input: [{ type: 'text', text: 'second question' }], created_at: '2026-08-20T08:03:30.000Z' },
      ],
      events: [
        notify('turn.started', {}, 'pt-1', '2026-08-20T08:00:31.000Z'),
        notify('content.delta', { contentId: 'c-1', kind: 'text', delta: 'answer one' }, 'pt-1', '2026-08-20T08:01:00.000Z'),
        notify('turn.completed', {}, 'pt-1', '2026-08-20T08:02:00.000Z'),
        notify('turn.started', {}, 'pt-2', '2026-08-20T08:03:31.000Z'),
        notify('content.delta', { contentId: 'c-2', kind: 'text', delta: 'answer two' }, 'pt-2', '2026-08-20T08:04:00.000Z'),
      ],
    }), 'codex', OPTIONS);

    const visible = items.filter(item => item.kind !== 'turn-end');
    expect(visible.map(item => item.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(visible[0]).toMatchObject({ text: 'first question', turn: 1, exec: 'codex' });
    expect(visible[1]).toMatchObject({ text: 'answer one', turn: 1 });
    expect(visible[2]).toMatchObject({ text: 'second question', turn: 2 });
    expect(visible[3]).toMatchObject({ text: 'answer two', turn: 2 });
  });

  it('renders reasoning, tool, command, interaction and diff content through the shared pipeline (never a fake tool-less mode)', () => {
    const items = projectSideChatSnapshot(snapshot({
      events: [
        notify('turn.started', {}, 'pt-1', '2026-08-20T08:00:31.000Z'),
        notify('content.delta', { contentId: 'r-1', kind: 'reasoning', delta: 'thinking' }, 'pt-1', '2026-08-20T08:00:40.000Z'),
        notify('activity.updated', {
          activityId: 'a-cmd', status: 'succeeded', title: 'ls',
          presentation: { type: 'command', data: { command: 'ls -la' } },
        }, 'pt-1', '2026-08-20T08:00:50.000Z'),
        notify('activity.updated', {
          activityId: 'a-tool', status: 'running', title: 'Custom Gadget',
          presentation: { type: 'gadget', data: { input: { x: 1 } } },
        }, 'pt-1', '2026-08-20T08:01:00.000Z'),
        notify('interaction.requested', {
          interactionId: 'i-1', title: 'Allow?', description: 'rm it',
          presentation: { kind: 'permission', tone: 'danger' },
          actions: [{ id: 'allow', label: 'Allow', style: 'primary' }],
          context: { subject: { toolName: 'Bash', inputPreview: 'rm -rf /tmp/x' } },
        }, 'pt-1', '2026-08-20T08:01:30.000Z'),
        notify('interaction.resolved', { interactionId: 'i-1', outcome: 'submitted', actionId: 'allow' }, 'pt-1', '2026-08-20T08:02:00.000Z'),
        notify('diff.updated', { diffId: 'd-1', files: [{ path: 'a.ts', status: 'added' }], diff: '+++ b/a.ts' }, 'pt-1', '2026-08-20T08:02:30.000Z'),
      ],
    }), 'claude', OPTIONS);

    const kinds = items.map(item => item.kind);
    expect(kinds).toContain('reasoning');
    expect(kinds).toContain('command');
    // Unknown activity kinds land on the stable generic tool card (§15).
    expect(kinds).toContain('tool');
    expect(kinds).toContain('approval');
    expect(kinds).toContain('diff');
    const approval = items.find(item => item.kind === 'approval');
    // The legacy "allow" id is not a verified native option kind. A
    // submitted transport outcome alone cannot claim that permission won.
    expect(approval).toMatchObject({ approvalId: 'i-1', nativeOptionId: 'allow', status: 'resolved' });
  });

  it.each([
    ['allow_once', 'Reject', 'approved-once'],
    ['allow_always', 'Reject', 'approved-session'],
    ['reject_once', 'Allow', 'declined'],
    ['allow', 'Allow', 'resolved'],
    ['opaque-allow_once', 'Allow', 'resolved'],
    ['reject_future', 'Reject', 'declined'],
    ['deny', 'Deny', 'declined'],
    ['grantForSession', 'Allow for session', 'approved-session'],
  ])('projects native kind %s honestly and keeps its terminal state on replay', (optionId, label, status) => {
    const request = notify('interaction.requested', {
      interactionId: 'i-native',
      presentation: { kind: 'permission' },
      actions: [{ id: optionId, label }],
    }, 'pt-1', '2026-08-20T08:01:00.000Z');
    const resolved = notify('interaction.resolved', {
      interactionId: 'i-native', actionId: optionId, outcome: 'submitted',
    }, 'pt-1', '2026-08-20T08:02:00.000Z');
    const snap = snapshot({ events: [request, resolved] });
    const items = projectSideChatSnapshot(snap, 'claude', OPTIONS);
    const approval = items.find(item => item.kind === 'approval');
    expect(approval).toMatchObject({ approvalId: 'i-native', nativeOptionId: optionId, status });
    expect(projectSideChatSnapshot(JSON.parse(JSON.stringify(snap)) as SideChatInfo, 'claude', OPTIONS))
      .toEqual(items);

    const replay = projectSideChatSnapshot(snapshot({ events: [
      request,
      resolved,
      notify('interaction.requested', {
        interactionId: 'i-native', presentation: { kind: 'permission' }, actions: [{ id: optionId, label }],
      }, 'pt-1', '2026-08-20T08:03:00.000Z'),
      notify('interaction.resolved', {
        interactionId: 'i-native', outcome: 'cancelled',
      }, 'pt-1', '2026-08-20T08:04:00.000Z'),
    ] }), 'claude', OPTIONS);
    expect(replay.filter(item => item.kind === 'approval')).toHaveLength(1);
    expect(replay.find(item => item.kind === 'approval')).toMatchObject({
      approvalId: 'i-native', nativeOptionId: optionId, status,
    });
  });

  it('takes the kind the agent names over the words of the id', () => {
    // Ids that say nothing, or the opposite of what they mean.
    const kinds = { one: 'allow_once', 'allow-forever': 'reject_always', two: 'allow_always' };
    const asked = notify('interaction.requested', {
      interactionId: 'i-kinds',
      presentation: { kind: 'permission' },
      actions: Object.keys(kinds).map(id => ({ id, label: id })),
      context: { permissionOptionKinds: kinds },
    }, 'pt-1', '2026-08-20T08:01:00.000Z');
    const card = (...events: ReturnType<typeof notify>[]) =>
      projectSideChatSnapshot(snapshot({ events }), 'claude', OPTIONS).find(item => item.kind === 'approval');
    expect(card(asked)).toMatchObject({
      nativeOptions: Object.entries(kinds).map(([optionId, kind]) => ({ optionId, label: optionId, kind })),
    });
    const after = (actionId: string) => card(asked, notify('interaction.resolved', {
      interactionId: 'i-kinds', actionId, outcome: 'submitted',
    }, 'pt-1', '2026-08-20T08:02:00.000Z'));
    expect(after('one')).toMatchObject({ status: 'approved-once' });
    expect(after('allow-forever')).toMatchObject({ status: 'declined' });
    expect(after('two')).toMatchObject({ status: 'approved-session' });
  });

  it('skips trace-only and unknown notifications (step/request updated, catalog.changed)', () => {
    const items = projectSideChatSnapshot(snapshot({
      events: [
        notify('step.updated', { stepId: 's-1' }),
        notify('request.updated', { requestId: 'req-1' }),
        notify('catalog.changed', {}, null),
        notify('some.future.method', { whatever: true }),
      ],
    }), 'codex', OPTIONS);
    expect(items).toEqual([]);
  });

  it('rebuilds completed text and reasoning from a compacted Host snapshot without delta events', () => {
    const completed = snapshot({
      events: [
        notify('turn.started', {}),
        notify('content.completed', { contentId: 'thought', kind: 'reasoning', content: 'check context' }),
        notify('content.completed', { contentId: 'answer', kind: 'text', format: 'plain', content: 'SIDECHAT_OK' }),
        notify('turn.completed', { stopReason: 'completed' }),
      ],
    });
    const reloaded = JSON.parse(JSON.stringify(completed)) as SideChatInfo;
    const items = projectSideChatSnapshot(reloaded, 'kimi', OPTIONS);
    expect(items.filter(item => item.kind === 'assistant')).toHaveLength(1);
    expect(items.find(item => item.kind === 'assistant')).toMatchObject({ text: 'SIDECHAT_OK', turn: 1 });
    expect(items.find(item => item.kind === 'reasoning')).toMatchObject({ text: 'check context', turn: 1 });
    expect(projectSideChatSnapshot(reloaded, 'kimi', OPTIONS)).toEqual(items);
  });

  it('marks a crash-interrupted uncertain turn as failed/interrupted (§10.5.3) — but not one that terminated', () => {
    const uncertain = projectSideChatSnapshot(snapshot({
      uncertain_turn_id: 'pt-1',
      events: [notify('turn.started', {}, 'pt-1', '2026-08-20T08:00:31.000Z')],
    }), 'codex', OPTIONS);
    expect(uncertain.some(item => item.kind === 'error')).toBe(true);

    const terminated = projectSideChatSnapshot(snapshot({
      uncertain_turn_id: 'pt-1',
      events: [
        notify('turn.started', {}, 'pt-1', '2026-08-20T08:00:31.000Z'),
        notify('turn.completed', {}, 'pt-1', '2026-08-20T08:02:00.000Z'),
      ],
    }), 'codex', OPTIONS);
    expect(terminated.some(item => item.kind === 'error')).toBe(false);
  });

  it('is pure: the same snapshot projects to identical items (stable ids for re-projection)', () => {
    const snap = snapshot({
      user_inputs: [{ turn_id: 'pt-1', input: [{ type: 'text', text: 'q' }], created_at: '2026-08-20T08:00:30.000Z' }],
      events: [notify('content.delta', { contentId: 'c-1', kind: 'text', delta: 'a' })],
    });
    expect(projectSideChatSnapshot(snap, 'codex', OPTIONS))
      .toEqual(projectSideChatSnapshot(snap, 'codex', OPTIONS));
  });
});

describe('mergeSideChatEchoes', () => {
  const echo = (text: string, overrides: Partial<MsgItem> = {}): MsgItem => ({
    kind: 'user',
    id: `optimistic:sc-1:run-1`,
    text,
    exec: 'codex',
    ts: 1,
    turn: 0,
    pending: true,
    sendRunId: 'run-1',
    ...overrides,
  });
  const projectedUser = (text: string): TranscriptItem => ({
    kind: 'user', id: `sidechat-input:pt-1:1`, text, exec: 'codex', ts: 1, turn: 1,
  });

  it('keeps a pending echo while the snapshot has not caught up, drops it once the canonical user message is projected', () => {
    const previous = [echo('hello')];
    expect(mergeSideChatEchoes([], previous)).toHaveLength(1);
    expect(mergeSideChatEchoes([projectedUser('hello')], previous)).toEqual([projectedUser('hello')]);
  });

  it('always keeps FAILED echoes (the retry affordance) and never touches non-echo items', () => {
    const failed = echo('lost', { pending: false, failed: true });
    const merged = mergeSideChatEchoes([projectedUser('lost')], [failed]);
    expect(merged).toHaveLength(2);
    expect(merged[1]).toMatchObject({ failed: true });
  });
});

// The Go Host, which the app runs, prepares a side chat's events itself and
// writes its database's times: UTC without saying so, and in whole seconds.
describe('a Side Chat of the Go Host', () => {
  let id = 0;
  const event = (type: string, data: Record<string, unknown>, turnId: string, callId: string, second: number): unknown =>
    ({ id: ++id, session_id: 'sc-1', turn_id: turnId, call_id: callId, ts: Date.UTC(2026, 11, 26, 9, 30, second), type, data });
  const input = (text: string, turnId: string, second: number) =>
    ({ turn_id: turnId, input: [{ type: 'text', text }], created_at: `2026-12-26 09:30:${String(second).padStart(2, '0')}` });
  const talk = snapshot({
    user_inputs: [input('Which file is it?', 't-1', 5), input('And the test?', 't-2', 6)],
    events: [
      event('state.turn-started', { turnId: 't-1' }, 't-1', 't-1', 5),
      event('activity.command', { command: 'ls src', itemId: 'c', status: 'success', stdout: 'store.ts' }, 't-1', 'c', 5),
      event('message', { delta: true, itemId: 'm', text: 'It is ' }, 't-1', 'm', 6),
      event('message', { delta: true, itemId: 'm', text: 'store.ts.' }, 't-1', 'm', 6),
      event('state.turn-completed', { turnId: 't-1' }, 't-1', 't-1', 6),
      event('state.turn-started', { turnId: 't-2' }, 't-2', 't-2', 6),
      event('message', { delta: false, itemId: 'm', text: 'store.test.ts.' }, 't-2', 'm', 7),
      event('state.turn-completed', { turnId: 't-2' }, 't-2', 't-2', 7),
    ],
  });

  it('shows what the agent did and answered, each turn after its own message', () => {
    const items = projectSideChatSnapshot(talk, 'claude', OPTIONS);
    expect(items.filter(item => item.kind === 'user' || item.kind === 'assistant').map(item => [item.kind, item.turn, 'text' in item && item.text]))
      .toEqual([['user', 1, 'Which file is it?'], ['assistant', 1, 'It is store.ts.'], ['user', 2, 'And the test?'], ['assistant', 2, 'store.test.ts.']]);
    expect(items.some(item => item.turn === 1 && 'command' in item && item.command === 'ls src')).toBe(true);
    expect(items[0]!.ts).toBe(Date.UTC(2026, 11, 26, 9, 30, 5));
  });

  it('takes the message on its way back once the Host has it, and marks one it never got', () => {
    const echo = (text: string, at: number): MsgItem => ({ kind: 'user', id: `optimistic:sc-1:${at}`, text, exec: 'claude', ts: Date.UTC(2026, 11, 26, 9, 30, 0, at), turn: 0, pending: true });
    const items = projectSideChatSnapshot(talk, 'claude', OPTIONS);
    // Sent at 5.4 s; the Host wrote 5.
    expect(mergeSideChatEchoes(items, [echo('Which file is it?', 5400)], talk)).toEqual(items);
    // The same words a second later are another message.
    expect(mergeSideChatEchoes(items, [echo('Which file is it?', 6400)], talk)).toHaveLength(items.length + 1);
    expect(mergeSideChatEchoes(items, [echo('Never came', 6400)], talk).at(-1)).toMatchObject({ text: 'Never came', pending: false, failed: true });
  });
});

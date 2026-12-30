import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GIAN_TOOL_ERROR_CODES,
  GIAN_TOOL_METHODS,
  GIAN_TOOL_MUTATION_METHODS,
  validateGianToolCall,
  validateGianToolParams,
  validateGianToolResult,
} from '../dist/tool.js';

test('Gian Tool contract exposes a closed method and error surface', () => {
  assert.equal(new Set(GIAN_TOOL_METHODS).size, 78);
  assert.equal(new Set(GIAN_TOOL_MUTATION_METHODS).size, 47);
  assert.ok(GIAN_TOOL_ERROR_CODES.includes('IDEMPOTENCY_CONFLICT'));
  assert.ok(GIAN_TOOL_ERROR_CODES.includes('AGENT_DELETED'));
  assert.ok(GIAN_TOOL_ERROR_CODES.includes('PERMISSION_DENIED'));
  assert.ok(GIAN_TOOL_ERROR_CODES.includes('PRECONDITION_FAILED'));
  assert.ok(GIAN_TOOL_ERROR_CODES.includes('UNKNOWN_OUTCOME'));
  assert.ok(GIAN_TOOL_ERROR_CODES.includes('COMMAND_EXPIRED'));
  assert.ok(GIAN_TOOL_ERROR_CODES.includes('SCHEDULE_CREATE_REJECTED'));
});

test('every mutation requires a stable idempotency key', () => {
  const params = {
    'task.create': { name: 'Ship Tool' },
    'task.update': { task_id: 'task-1', pinned: true },
    'session.fork': { session_id: 'session-1' },
    'session.create': { workspace_id: 'workspace-1', agent_id: 'agent-1' },
    'session.update': { session_id: 'session-1', name: 'Renamed' },
    'session.assign_task': { session_id: 'session-1', task_id: 'task-1' },
    'session.set_subtask_state': { session_id: 'session-1', state: 'completed' },
    'session.archive': { session_id: 'session-1', archived: true },
    'session.send': { session_id: 'session-1', text: 'Continue' },
    'session.cancel_delivery': { delivery_id: 'delivery-1' },
    'session.stop': { session_id: 'session-1' },
    'queue.update': { session_id: 'session-1', queue_id: 'queue-1', text: 'Edited' },
    'queue.remove': { session_id: 'session-1', queue_id: 'queue-1' },
    'queue.clear': { session_id: 'session-1' },
    'queue.send_now': { session_id: 'session-1' },
    'browser.open': { url: 'https://example.com' },
    'browser.click': { tab_id: 'tab-1', snapshot_id: 'snapshot-1', ref: '@e1' },
    'browser.fill': { tab_id: 'tab-1', snapshot_id: 'snapshot-1', ref: '@e1', text: 'hello' },
    'browser.press': { tab_id: 'tab-1', key: 'Enter' },
    'browser.go_back': { tab_id: 'tab-1' },
    'browser.reload': { tab_id: 'tab-1' },
    'browser.close': { tab_id: 'tab-1' },
    'interaction.respond': { session_id: 'session-1', interaction_id: 'interaction-1', decision: 'decline' },
    'pa.delegate': {title:'Investigate',spec:'Read logs',reason:'Query only',difficulty:'simple'},
    'pa.progress': {note:'Found the failing check'},
    'pa.connectors.create': {name:'Build'},
    'pa.connectors.rotate': {binding_id:'binding'},
    'pa.connectors.revoke': {binding_id:'binding'},
    'pa.deadline': {due_at:'2026-12-02T12:00:00Z',note:'Check the result'},
    'pa.finish': {summary:'Acceptance criteria verified'},
    'pa.work': {title:'Release 0.7',goal:'Ship the bots core'},
    'pa.ask': {question:'Allow the Worker to push?',options:['Allow','Deny']},
    'pa.channel.react': {entry_id:'entry',emoji:'👍',present:true},
    'pa.channel.reply': {text:'Ready'},
    'pa.channel.post': {channel_id:'room',text:'Start'},
    'pa.bot.update': { name: 'Release Bot' },
    'pa.job.cancel': { job_id: 'job-1' },
    'pa.memory.write': { path: 'notes/release.md', content: 'Ready' },
    'schedule.create': { name: 'Nightly', prompt: 'Run checks', trigger: { kind: 'cron', expression: '30 9 * * *' }, timezone: 'UTC' },
    'schedule.update': { schedule_id: 'schedule-1', expected_revision: 1, name: 'Renamed' },
    'schedule.pause': { schedule_id: 'schedule-1' },
    'schedule.resume': { schedule_id: 'schedule-1' },
    'schedule.run_now': { schedule_id: 'schedule-1' },
    'schedule.archive': { schedule_id: 'schedule-1' },
    'im.messages.send': { text: 'Ready' },
    'im.messages.manage': { message_id: 'message-1', action: 'pin' },
    'im.conversations.manage': { action: 'create_channel', name: 'release' },
  };
  assert.deepEqual(Object.keys(params), [...GIAN_TOOL_MUTATION_METHODS]);
  for (const [method, methodParams] of Object.entries(params)) {
    assert.throws(() => validateGianToolCall({
      request_id: 'request-1',
      caller_id: 'caller-1',
      method,
      params: methodParams,
    }), /idempotency_key is required/, method);
  }

  assert.deepEqual(validateGianToolCall({
    request_id: 'request-1',
    caller_id: 'caller-1',
    idempotency_key: 'task-create-1',
    method: 'task.create',
    params: { name: 'Ship Tool' },
  }).params, { name: 'Ship Tool' });
});

test('result envelopes reject open error codes and contradictory payloads', () => {
  assert.deepEqual(validateGianToolResult({
    ok: true,
    request_id: 'request-1',
    data: { tasks: [] },
  }).data, { tasks: [] });
  assert.throws(() => validateGianToolResult({
    ok: false,
    request_id: 'request-1',
    error: { code: 'SURPRISE', message: 'nope', retryable: false },
  }), /code is invalid/);
  assert.throws(() => validateGianToolResult({
    ok: true,
    request_id: 'request-1',
    data: {},
    error: { code: 'INTERNAL_ERROR', message: 'nope', retryable: true },
  }), /must not contain error/);
});

test('session.create is Agent-based and accepts standard plus generic config', () => {
  const params = validateGianToolParams('session.create', {
    workspace_id: 'workspace-1',
    task_id: 'task-1',
    agent_id: 'agent-1',
    config: {
      model: null,
      thinking_effort: 'high',
      approval_mode: 'ask',
      session: { mode: 'default', enabled: true },
      turn: { effort: 'high', count: 2 },
    },
  });
  assert.equal(params.agent_id, 'agent-1');
  assert.equal(params.config.turn.effort, 'high');
  assert.throws(() => validateGianToolParams('session.create', {
    workspace_id: 'workspace-1',
    executor: 'grok',
  }), /unknown field|agent_id/);
});

test('session.list accepts an open Proxy pluginId filter', () => {
  assert.deepEqual(validateGianToolParams('session.list', {
    proxy: 'io.gian.fixture',
  }), { proxy: 'io.gian.fixture' });
  assert.throws(() => validateGianToolParams('session.list', {
    proxy: 'not a plugin',
  }), /valid pluginId/);
});

test('bounded inputs and closed enums fail at the contract boundary', () => {
  assert.throws(() => validateGianToolParams('session.wait', {
    session_id: 'session-1', timeout_ms: 45_001,
  }), /0 to 45000/);
  assert.throws(() => validateGianToolParams('task.update', {
    task_id: 'task-1', status: 'deleted',
  }), /status is invalid/);
  assert.throws(() => validateGianToolParams('interaction.respond', {
    session_id: 'session-1', interaction_id: 'interaction-1', decision: 'approve_everything',
  }), /decision is invalid/);
  assert.throws(() => validateGianToolParams('session.send', {
    session_id: 'session-1', text: 'hello', attachment: '/tmp/secret',
  }), /unknown field/);
  assert.deepEqual(validateGianToolParams('session.send', {
    session_id: 'session-1',
    text: 'hello',
    items: [{ type: 'text', text: 'hello' }],
  }).items[0].type, 'text');
  assert.throws(() => validateGianToolParams('session.send', {
    session_id: 'session-1',
    text: '   ',
  }), /params\.text must be a non-empty string/);
  assert.equal(validateGianToolParams('session.send', {
    session_id: 'session-1',
    text: '',
    items: [{ type: 'localImage', path: '/tmp/shot.png' }],
  }).text, '');
  assert.equal(validateGianToolParams('session.send', {
    session_id: 'session-1',
    text: '',
    context_items: [{ type: 'pastedText', id: 'p1', text: 'body', lineCount: 1, byteSize: 4 }],
  }).text, '');
  assert.throws(() => validateGianToolParams('queue.update', {
    session_id: 'session-1', queue_id: 'queue-1', text: 'x', extra: true,
  }), /unknown field/);
  assert.deepEqual(validateGianToolParams('browser.press', {
    tab_id: 'tab-1', key: 'Enter', snapshot_id: 'snapshot-1', ref: '@e1',
  }), { tab_id: 'tab-1', key: 'Enter', snapshot_id: 'snapshot-1', ref: '@e1' });
  assert.throws(() => validateGianToolParams('browser.press', {
    tab_id: 'tab-1', key: 'Enter', ref: '@e1',
  }), /snapshot_id and ref together/);
  assert.throws(() => validateGianToolParams('browser.wait', {
    tab_id: 'tab-1', condition: 'text',
  }), /requires text/);
  assert.throws(() => validateGianToolParams('browser.screenshot', {
    tab_id: 'tab-1', max_width: 200,
  }), /320 to 2000/);
});

test('pa.status accepts full, summary or legacy empty params', () => {
  for (const params of [{}, { mode: 'full' }, { mode: 'summary' }]) validateGianToolParams('pa.status', params);
  assert.throws(() => validateGianToolParams('pa.status', { mode: 'other' }));
});

test('memory search results carry confined file locators and inclusive line ranges', async () => {
  const { botMemorySearchResultSchema } = await import('../dist/bot-cost.js');
  validateGianToolParams('pa.search', { query: 'build', scope: 'memory', limit: 2 });
  assert.throws(() => validateGianToolParams('pa.search', { query: 'build', scope: 'other' }));
  const hit = { path: 'notes/build.md', start_line: 2, end_line: 4, excerpt: 'build status' };
  const parse = row => botMemorySearchResultSchema.parse({ scope: 'memory', complete: true, results: [row] });
  for (const path of ['MEMORY.md', 'journal/2026-12-08.md', 'notes/build.md']) parse({ ...hit, path });
  for (const path of ['notes/../other.md', '/private/a.md', 'notes/x.txt']) assert.throws(() => parse({ ...hit, path }));
  assert.throws(() => parse({ ...hit, end_line: 1 }));
});

test('registered channel writes require a nonempty key and a bound receipt', () => {
  const receipt = { channelId: 'channel', epoch: 'epoch', revision: 3, entryId: 'message', rootId: 'root' };
  for (const [method, params] of [
    ['pa.channel.reply', { text: 'Ready' }],
    ['pa.channel.reply', { text: 'Ready', root_id: 'root-1' }],
    ['pa.channel.post', { text: 'Ready', channel_id: 'channel' }],
  ]) {
    const call = { method, params, caller_id: 'bot', request_id: 'request' };
    for (const key of ['', ' ']) assert.throws(() => validateGianToolCall({ ...call, idempotency_key: key }));
    validateGianToolCall({ ...call, idempotency_key: 'stable' });
    validateGianToolResult({ ok: true, request_id: 'request', data: receipt }, call);
    assert.throws(() => validateGianToolResult({ ok: true, request_id: 'request', data: { entryId: 'message' } }, call));
  }
  validateGianToolParams('pa.delegate', {
    title: 'Investigate',
    spec: 'Read logs',
    reason: 'Query only',
    difficulty: 'simple',
    root_id: 'root-1',
  });
  assert.throws(() => validateGianToolParams('pa.delegate', {
    title: 'Investigate',
    spec: 'Read logs',
    reason: 'Query only',
    difficulty: 'simple',
    root_id: 'x'.repeat(129),
  }));
  assert.throws(() => validateGianToolParams('pa.channel.reply', { text: 'Ready', root_id: '' }));
  assert.throws(() => validateGianToolResult({ ok: true, request_id: 'request', data: { results: [], complete: true } },
    { method: 'pa.search', params: { query: 'build', scope: 'memory' } }));
});

test('memory read binds a bounded page to the search locator and position', () => {
  const params = { path: 'notes/build.md', line: 2, max_chars: 5 };
  const call = { method: 'pa.memory.read', params };
  validateGianToolParams(call.method, params);
  for (const invalid of [{ path: '../MEMORY.md' }, { line: 0 }, { column: -1 }, { max_chars: 8193 }, { bot_id: 'other' }]) {
    assert.throws(() => validateGianToolParams(call.method, { ...params, ...invalid }));
  }
  const data = { path: params.path, line: 2, column: 0, text: '🟢\nab', next: { line: 3, column: 2 } };
  const result = fields => validateGianToolResult({ ok: true, request_id: 'request', data: { ...data, ...fields } }, call);
  result({});
  for (const invalid of [{ path: 'MEMORY.md' }, { line: 1 }, { text: 'longer', next: null }, { next: { line: 2, column: 0 } }]) {
    assert.throws(() => result(invalid));
  }
});

test('evidence detail and channel-keyed reads reject incomplete or mixed requests', () => {
  const params = { mode: 'detail', detail_id: 'evidence' };
  validateGianToolParams('pa.status', params);
  assert.throws(() => validateGianToolParams('pa.status', { mode: 'detail' }));
  assert.throws(() => validateGianToolParams('pa.status', { mode: 'summary', ...{ detail_id: 'private' } }));
  assert.throws(() => validateGianToolResult({ ok: true, request_id: 's', data: { ...params, detail_id: 'other', text: '', next_cursor: null } },
    { method: 'pa.status', params }));
  validateGianToolParams('pa.channel.read', { channel_id: 'room', epoch: 'current' });
  assert.throws(() => validateGianToolParams('pa.channel.read', { channel_id: 'room' }));
});

test('private memory authority binds the authenticated bot to its active DM', async () => {
  const { privateMemoryBotId } = await import('../dist/bot-cost.js');
  assert.equal(privateMemoryBotId({ kind: 'dm', botId: 'inbox' }, 'inbox'), 'inbox');
  for (const dispatch of [null, { kind: 'group', botId: 'inbox' }, { kind: 'dm', botId: 'other' }]) {
    assert.throws(() => privateMemoryBotId(dispatch, 'inbox'));
  }
});

test('Browser Use accepts an existing tab and preserves explicit activation preferences', () => {
  assert.deepEqual(validateGianToolParams('browser.tabs', {}), {});
  for (const activate of [true, false]) {
    const input = { url: 'https://example.test', tab_id: 'existing-tab', activate };
    assert.deepEqual(validateGianToolParams('browser.open', input), input);
  }
  assert.throws(() => validateGianToolParams('browser.open', { url: 'https://example.test', activate: 'true' }));
});

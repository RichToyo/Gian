import assert from 'node:assert/strict';
import test from 'node:test';
import { GIAN_TOOL_METHODS } from '@gian/shared';
import {
  GIAN_MCP_TOOL_DEFINITIONS,
  dispatchGianMcpCall,
  dispatchGianMcpTool,
} from '../dist/adapter.js';
import { gianMcpPortabilityProblems } from '../dist/portable.js';
import { gianMcpParamsSignature, gianMcpToolDefinitions } from '../dist/schemas.js';

const tool = inputSchema => ({ name: 'probe_tool', inputSchema });
const object = (properties, extra = {}) => ({ type: 'object', properties, ...extra });

test('every Gian Tool input schema is in the subset OpenAI, Gemini and Anthropic all accept', () => {
  const problems = GIAN_MCP_TOOL_DEFINITIONS.flatMap(gianMcpPortabilityProblems);
  assert.deepEqual(problems, []);
  for (const methods of [[...GIAN_TOOL_METHODS], ['pa.progress'], ['task.list', 'session.get']]) {
    assert.deepEqual(gianMcpToolDefinitions(methods).flatMap(gianMcpPortabilityProblems), []);
  }
});

test('the portability check rejects the shapes model APIs refuse', () => {
  const cases = [
    // OpenAI 400: schema must not have anyOf at the top level.
    [object({ a: { type: 'string' } }, { anyOf: [{ required: ['a'] }] }), 'root must not have anyOf'],
    [{ type: 'string' }, 'root type must be object'],
    [object({ a: { type: 'string' } }, { enum: ['x'] }), 'root must not have enum'],
    // Gemini 400: parameters.properties[items].items: missing field.
    [object({ items: { type: 'array' } }), 'array needs items'],
    [object({ a: { type: ['string', 'null'] } }), 'type must be one string'],
    [object({ a: { oneOf: [{ type: 'string' }, { type: 'integer' }] } }), 'keyword oneOf is not portable'],
    [object({ a: { const: 'fast' } }), 'keyword const is not portable'],
    [object({ a: { $ref: '#/$defs/a' } }), 'keyword $ref is not portable'],
    [object({ a: { type: 'integer', exclusiveMinimum: 0 } }), 'keyword exclusiveMinimum is not portable'],
    [object({ a: { type: 'integer', enum: [1, 2] } }), 'enum needs type string'],
    [object({ a: { type: 'null' } }), 'type null is allowed only as an anyOf branch'],
    [object({ a: { description: 'untyped' } }), 'needs a type or anyOf'],
    [object({ a: { type: 'array', items: { description: 'untyped' } } }), 'needs a type or anyOf'],
    [object({ a: { type: 'string' } }, { required: ['b'] }), 'required: must name declared properties'],
  ];
  for (const [schema, expected] of cases) {
    const problems = gianMcpPortabilityProblems(tool(schema));
    assert.ok(problems.some(problem => problem.includes(expected)), `${expected}: ${JSON.stringify(problems)}`);
  }
  assert.deepEqual(gianMcpPortabilityProblems({ name: 'pa.delegate', inputSchema: object({}) }), []);
  assert.ok(gianMcpPortabilityProblems({ name: 'pa delegate', inputSchema: object({}) }).length > 0);
});

test('"at least one of" rules are stated in the description and enforced by the handler', async () => {
  const cases = [
    ['task.update', { task_id: 'task-1' }, 'name, description, status or pinned'],
    ['session.update', { session_id: 'session-1' }, 'name, config or both'],
    ['interaction.respond', { session_id: 'session-1', interaction_id: 'i-1' }, 'decision, answers or native_option_id'],
    ['schedule.update', { schedule_id: 'schedule-1', expected_revision: 1 }, 'name, prompt, trigger, timezone or misfire_policy'],
  ];
  for (const [method, args, fields] of cases) {
    const definition = GIAN_MCP_TOOL_DEFINITIONS.find(entry => entry.name === method);
    assert.ok(definition.description.includes(fields), `${method} description names ${fields}`);
    const result = await dispatchGianMcpTool({
      method,
      args: { ...args, idempotency_key: `${method}-empty` },
      requestId: `${method}-empty`,
      hostRequestId: () => `${method}-empty`,
      dataDir: '/tmp/gian-mcp-test',
      callerId: 'caller-1',
      call: async () => { throw new Error('must not dispatch'); },
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENT');
    assert.match(result.structuredContent.error.message, new RegExp(fields));
  }
});

test('schedule triggers are one object whose invalid shapes get an actionable error', async () => {
  const trigger = GIAN_MCP_TOOL_DEFINITIONS.find(entry => entry.name === 'schedule.create')
    .inputSchema.properties.trigger;
  assert.equal(trigger.type, 'object');
  assert.deepEqual(trigger.properties.kind.enum, ['once', 'cron', 'interval']);
  const result = await dispatchGianMcpTool({
    method: 'schedule.preview',
    args: { trigger: { kind: 'cron', expression: '0 9 * * *', at: null }, timezone: 'UTC' },
    requestId: 'trigger-extra',
    hostRequestId: () => 'trigger-extra',
    dataDir: '/tmp/gian-mcp-test',
    callerId: 'caller-1',
    call: async () => { throw new Error('must not dispatch'); },
  });
  assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENT');
  assert.match(result.structuredContent.error.message, /kind:"cron", expression/);
});

test('the dispatcher lists the exact params of each granted method and only those', async () => {
  const bot = ['pa.routes', 'pa.delegate', 'session.send', 'schedule.create'];
  const dispatcher = gianMcpToolDefinitions(bot).at(-1);
  assert.equal(dispatcher.name, 'gian_call');
  const params = dispatcher.inputSchema.properties.params.description;
  assert.ok(params.includes(
    'pa.delegate (write) {difficulty*=simple|standard|complex, agent_id, model, effort, '
    + 'required_capabilities:string[], deadline_at, estimated_minutes:integer, title*, spec*, reason*, '
    + 'job_id, root_id, step:integer|string}',
  ), params);
  assert.ok(params.includes('pa.routes {difficulty*=simple|standard|complex'), params);
  assert.ok(params.includes('trigger*:{kind*=once|cron|interval, at, expression, every_ms:integer, anchor_at}'), params);
  assert.ok(params.includes('items:object[]'), params);
  assert.equal(params.includes('task.update'), false);
  assert.equal(params.includes('idempotency_key,'), false);

  const full = GIAN_MCP_TOOL_DEFINITIONS.at(-1).inputSchema.properties.params.description;
  assert.ok(full.includes(
    'pa.channel.reply (write) {text*, root_id, mentioned_bot_ids:string[], also_send:boolean}',
  ), full);
  for (const definition of GIAN_MCP_TOOL_DEFINITIONS.slice(0, -1)) {
    assert.ok(full.includes(gianMcpParamsSignature(definition)), definition.name);
  }

  // A guessed call names the accepted params in its error.
  const guessed = await dispatchGianMcpCall({
    args: {
      method: 'pa.delegate',
      params: { prompt: 'do it', cwd: '/tmp', difficulty: 'easy' },
      idempotency_key: 'guess-1',
    },
    requestId: 'guess-1',
    hostRequestId: () => 'guess-1',
    dataDir: '/tmp/gian-mcp-test',
    callerId: 'caller-1',
    allowedMethods: bot,
    call: async () => { throw new Error('must not dispatch'); },
  });
  assert.equal(guessed.structuredContent.error.code, 'INVALID_ARGUMENT');
  assert.match(guessed.structuredContent.error.message, /unknown field: prompt/);
  assert.match(guessed.structuredContent.error.message, /Accepted params: pa\.delegate \(write\) \{difficulty\*=simple\|standard\|complex/);

  const flat = await dispatchGianMcpCall({
    args: { method: 'pa.status', params: {}, query: 'x' },
    requestId: 'flat-1',
    dataDir: '/tmp/gian-mcp-test',
    callerId: 'caller-1',
    call: async () => { throw new Error('must not dispatch'); },
  });
  assert.match(flat.structuredContent.error.message, /params \(the method's own fields\)/);

  const unknownMethod = await dispatchGianMcpCall({
    args: { method: 'pa_delegate', params: {} },
    requestId: 'method-1',
    dataDir: '/tmp/gian-mcp-test',
    callerId: 'caller-1',
    allowedMethods: bot,
    call: async () => { throw new Error('must not dispatch'); },
  });
  assert.match(unknownMethod.structuredContent.error.message, /Use one of: pa\.routes, pa\.delegate, session\.send, schedule\.create$/);
});

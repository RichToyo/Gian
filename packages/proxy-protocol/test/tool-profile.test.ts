import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  HostProtocolValidator,
  hasHostOnlyToolProof,
  hostOnlyToolProfileSupport,
  parseProxyRequest,
  sessionSchema,
} from '../src/index.js';

test('only strict enforcement and exact agent evidence can qualify', () => {
  const base = { 'session.toolProfile': 1 };
  const strict = { ...base, 'session.toolProfile.host_only.strict': 1 };
  const best = { ...base, 'session.toolProfile.host_only.best_effort': 1 };
  const expected = ['mcp__gian__a', 'mcp__gian__b'];
  const session = { toolProfile: 'host_only' as const, reportedTools: [...expected].reverse() };
  assert.deepEqual(hostOnlyToolProfileSupport(best), {
    supportsHostOnlyToolProfile: true, enforcement: 'best_effort',
  });
  assert.equal(hasHostOnlyToolProof(strict, session, expected), true);
  for (const capabilities of [{}, base, best, { ...strict, ...best }]) {
    assert.equal(hasHostOnlyToolProof(capabilities, session, expected), false);
  }
  assert.equal(hasHostOnlyToolProof(strict, { toolProfile: 'host_only' }, []), false);
  for (const reportedTools of [[], [...expected, 'Bash'], [expected[0]!, expected[0]!]]) {
    assert.equal(hasHostOnlyToolProof(strict, { ...session, reportedTools }, expected), false);
  }
});

const params = { sessionId: 's', workspace: { cwd: '/tmp', roots: ['/tmp'] }, config: {} };
const create = (fields: object) => parseProxyRequest({
  jsonrpc: '2.0', id: 'req', method: 'session.create', params: { ...params, ...fields },
});

test('toolProfile is optional and closed', () => {
  assert.deepEqual(create({}).params, params);
  assert.throws(() => create({ toolProfile: 'host_only', nativeSession: { id: 'old' } }), /fresh session/);
  for (const toolProfile of ['full', 'host_only']) {
    assert.deepEqual(create({ toolProfile }).params, { ...params, toolProfile });
  }
  for (const toolProfile of [null, false, 0, '', 'host-only', 'FULL']) {
    assert.throws(() => create({ toolProfile }), /toolProfile/);
  }
});

test('host_only needs negotiation and cannot silently downgrade on create or get', () => {
  const protocol = { name: 'gian.proxy', version: '2.3' };
  const session = {
    id: 's', streamId: 'stream', state: 'idle', sessionConfig: {},
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
  };
  for (const mode of ['unsupported', 'downgrade', 'get']) {
    const validator = new HostProtocolValidator({ pluginId: 'codex', processScope: 'shared' });
    const accept = (id: string, result: object) =>
      validator.acceptLine(JSON.stringify({ jsonrpc: '2.0', id, result }));
    validator.registerRequest({
      jsonrpc: '2.0', id: 'init', method: 'initialize',
      params: { protocol: { name: protocol.name, versions: ['2.3'] }, host: { name: 'test', version: '0.9.0' } },
    });
    accept('init', {
      protocol, plugin: { id: 'codex', name: 'Codex', version: '0.9.0' }, process: { scope: 'shared' },
      capabilities: mode === 'unsupported' ? {} : { 'session.toolProfile': 1 },
    });
    const register = () => validator.registerRequest(create({ toolProfile: 'host_only' }));
    if (mode === 'unsupported') {
      assert.throws(register, /session.toolProfile/);
      continue;
    }
    register();
    if (mode === 'downgrade') {
      assert.throws(() => accept('req', { session }), /toolProfile/);
      continue;
    }
    accept('req', { session: { ...session, toolProfile: 'host_only' } });
    validator.registerRequest({ jsonrpc: '2.0', id: 'get', method: 'session.get', params: { sessionId: 's' } });
    assert.throws(() => accept('get', { session }), /toolProfile/);
  }
});

test('missing tool evidence is distinct from a reported empty list', () => {
  const session = {
    id: 's', streamId: 'stream', state: 'idle', sessionConfig: {}, toolProfile: 'host_only',
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
  };
  assert.equal(sessionSchema.parse(session).reportedTools, undefined);
  assert.deepEqual(sessionSchema.parse({ ...session, reportedTools: [] }).reportedTools, []);
  assert.equal(sessionSchema.safeParse({ ...session, reportedTools: [''] }).success, false);
});

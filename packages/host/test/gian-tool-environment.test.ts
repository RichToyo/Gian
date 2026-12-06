// GIAN-TOOL-001: a Gian-launched Proxy/Provider does not inherit the external
// Tool control surface, even when the parent Host process was given such vars.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { proxyChildEnvironment, withLoopbackNoProxy } from '../src/proxy/protocol-v2-client.js';

test('GIAN-TOOL-001: Proxy child environment strips all GIAN_TOOL_* values', () => {
  const env = proxyChildEnvironment({
    PATH: '/usr/bin',
    GIAN_TOOL_SOCKET: '/tmp/do-not-inherit.sock',
    GIAN_TOOL_CALLER_ID: 'recursive-caller',
  }, {
    CLAUDE_BIN: '/test/claude',
    GIAN_TOOL_OVERRIDE: 'also-strip',
  });
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    CLAUDE_BIN: '/test/claude',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
  });
});

test('Proxy child environment drops inherited Claude discovery variables', () => {
  const env = proxyChildEnvironment({
    PATH: '/usr/bin',
    CLAUDE_CONFIG_DIR: '/inherited/claude',
    ANTHROPIC_API_KEY: 'inherited-key',
    ANTHROPIC_BASE_URL: 'https://inherited.example',
  }, {
    CLAUDE_CONFIG_DIR: '/agent/claude',
    ANTHROPIC_AUTH_TOKEN: 'agent-token',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.CLAUDE_CONFIG_DIR, '/agent/claude');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'agent-token');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

test('Proxy child environment never proxies loopback, keeping existing NO_PROXY entries', () => {
  // A system or environment proxy that also answers for 127.0.0.1 cut Codex
  // off from the Host's Gian tool endpoint (HTTP 403 from the proxy).
  const env = proxyChildEnvironment({ PATH: '/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:6152', no_proxy: 'corp.example' }, undefined);
  assert.equal(env.NO_PROXY, 'corp.example,127.0.0.1,localhost,::1');
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:6152');
  assert.equal(withLoopbackNoProxy('localhost, 10.0.0.1'), 'localhost,10.0.0.1,127.0.0.1,::1');
  assert.equal(withLoopbackNoProxy('*'), '*');
  assert.equal(withLoopbackNoProxy(undefined), '127.0.0.1,localhost,::1');
});

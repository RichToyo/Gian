import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { gianMcpPortabilityProblems } from '@gian/tool-mcp';
import type { GianToolMethod } from '@gian/shared';
import { loadConfig } from '../src/storage/config.js';
import { defaultInternalSessionGrants } from '../src/tool/credentials.js';
import { PA_BOT_TOOL_GRANTS, PA_WORKER_TOOL_GRANTS } from '../src/pa/session-tools.js';
import { makeTestApp, type TestAppCtx } from './fixtures/test-app.js';

function mcpTransport(ctx: TestAppCtx, token: string): StreamableHTTPClientTransport {
  const config = loadConfig(ctx.db);
  return new StreamableHTTPClientTransport(new URL(`http://${config.host}:${config.port}/internal/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => ctx.app.app.fetch(new Request(input, init)),
  });
}

// Every model API a Gian Agent uses must accept every Tool the Host
// advertises: one rejected schema fails the whole request, so a bot on an
// OpenAI-compatible or Gemini provider could not take a single turn.
test('every Gian Tool catalog the Host advertises is portable across model APIs', async () => {
  const ctx = await makeTestApp();
  try {
    const credentials = ctx.app.toolCredentials;
    const internal = (role: 'admin' | 'standard', grants?: readonly GianToolMethod[]) =>
      credentials.issueProvisionalInternalSession({
        sessionId: `portable-${role}-${grants?.length ?? 'default'}`,
        agentId: null,
        workspaceId: null,
        taskId: null,
        role,
        ...(grants ? { grants } : {}),
        ttlMs: 60_000,
      }).token;
    const catalogs: Array<[string, string, readonly GianToolMethod[]]> = [
      ['ordinary Session (admin)', internal('admin'), defaultInternalSessionGrants('admin')],
      ['ordinary Session (standard)', internal('standard'), defaultInternalSessionGrants('standard')],
      ['bot conversation', internal('standard', PA_BOT_TOOL_GRANTS), PA_BOT_TOOL_GRANTS],
      ['Worker', internal('standard', PA_WORKER_TOOL_GRANTS), PA_WORKER_TOOL_GRANTS],
      ['external controller (admin)', credentials.issueExternalController({
        clientId: 'portable-admin', role: 'admin', ttlMs: 60_000,
      }).token, []],
      ['external controller (standard)', credentials.issueExternalController({
        clientId: 'portable-standard', ttlMs: 60_000,
      }).token, []],
    ];
    for (const [label, token, expected] of catalogs) {
      const client = new Client({ name: 'gian-portable-test', version: '1.0.0' });
      await client.connect(mcpTransport(ctx, token));
      try {
        const { tools } = await client.listTools();
        assert.ok(tools.length > 1, label);
        if (expected.length > 0) {
          assert.deepEqual(
            tools.map(tool => tool.name).sort(),
            [...expected, 'gian_call'].sort(),
            label,
          );
        }
        assert.deepEqual(tools.flatMap(tool => gianMcpPortabilityProblems(tool)), [], label);
        const dispatcher = tools.find(tool => tool.name === 'gian_call');
        const params = (dispatcher?.inputSchema.properties?.['params'] as { description?: string }).description ?? '';
        for (const tool of tools) {
          if (tool.name !== 'gian_call') assert.ok(params.includes(`${tool.name} `), `${label}: ${tool.name}`);
        }
      } finally {
        await client.close();
      }
    }
  } finally {
    await ctx.cleanup();
  }
});

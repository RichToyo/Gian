// A session that runs on another Gian offers steering (Ctrl/⌘+Enter during a
// turn, the queue's Send now) exactly when that Host reports its Agent can
// steer, through the Host's `turn.steer` catalog action.

import { beforeEach, describe, expect, it } from 'vitest';
import { loadProxyCapabilities } from '../src/api.js';
import { clearComposerCapabilityCaches, fetchSteerCached } from '../src/components/composer/capabilities.js';
import { mockFetch } from './setup.js';

const environmentId = '11111111-1111-4111-8111-111111111111';
const hostAgentId = '22222222-2222-4222-8222-222222222222';
const agentId = `remote:${environmentId}:${hostAgentId}`;
const sidechat = { id: 'sidechat.create', supported: false, reason: 'Remote Sidechat is unavailable' };

function serveCatalog(actions?: Array<{ id: string; supported: boolean; reason?: string }>): string[] {
  const urls: string[] = [];
  mockFetch(async input => {
    urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return Response.json({ configOptions: [], input: [{ type: 'text' }], resolveSupported: false,
      ...(actions ? { actions } : {}) });
  });
  return urls;
}

async function capabilities() {
  return await loadProxyCapabilities('claude', agentId) as unknown as {
    capabilities?: Record<string, unknown>; actions?: unknown[];
  };
}

describe('steering a session that runs on another Gian', () => {
  beforeEach(() => clearComposerCapabilityCaches());

  it('is offered when the Host reports that its Agent can steer', async () => {
    const urls = serveCatalog([sidechat, { id: 'turn.steer', supported: true }]);
    const loaded = await capabilities();
    expect(urls).toEqual([`/api/remote/environments/${environmentId}/agents/${hostAgentId}/catalog`]);
    expect(loaded.capabilities).toEqual({ 'turn.steer': 1 });
    expect(loaded.actions).toEqual([sidechat]);
    await expect(fetchSteerCached('claude', agentId)).resolves.toBe(true);
  });

  it('is not offered when the Host reports that its Agent cannot steer', async () => {
    serveCatalog([sidechat, { id: 'turn.steer', supported: false, reason: 'This Agent cannot take messages during a turn' }]);
    const loaded = await capabilities();
    expect(loaded.capabilities).toEqual({});
    expect(loaded.actions).toEqual([sidechat]);
    await expect(fetchSteerCached('claude', agentId)).resolves.toBe(false);
  });

  it('is not offered by a Host that does not report it', async () => {
    serveCatalog([sidechat]);
    expect((await capabilities()).capabilities).toEqual({});
    clearComposerCapabilityCaches();
    serveCatalog();
    await expect(fetchSteerCached('claude', agentId)).resolves.toBe(false);
  });
});

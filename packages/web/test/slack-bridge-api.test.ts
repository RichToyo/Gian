/**
 * Settings › Slack Bridge api.ts block (v0.8.2 WS-3d, slack-bridge.md §10,
 * §11): capability gating, the Host's error shape, `cache: 'no-store'`,
 * and empty token fields left out of every request body.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  deleteSlackBridgeChannel,
  loadSlackBridgeAvailability,
  loadSlackBridgeStatus,
  SlackBridgeRequestError,
  testSlackBridgeBot,
  testSlackBridgePrimary,
  updateSlackBridgeConfig,
  upsertSlackBridgeBot,
} from '../src/api.js';
import { mockFetch } from './setup.js';

type Call = { url: string; init: RequestInit | undefined };

function respond(status: number, body: unknown): { calls: Call[] } {
  const calls: Call[] = [];
  mockFetch(async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  return { calls };
}

const sentBody = (call: Call | undefined) => JSON.parse(String(call?.init?.body ?? 'null')) as Record<string, unknown>;

describe('capability gating', () => {
  it.each([
    [{ features: { slackBridge: true, slackBridgeStatus: { available: true } } }, { available: true }],
    [{ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'im_unavailable' } } }, { available: false, reason: 'im_unavailable' }],
    [{ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'unsupported' } } }, { available: false, reason: 'unsupported' }],
    [{ features: { slackBridge: false, slackBridgeStatus: { available: false } } }, { available: false, reason: 'unsupported' }],
    [{ features: { slackBridge: true } }, { available: true }],
    [{ features: {} }, { available: false, reason: 'unsupported' }],
    [{}, { available: false, reason: 'unsupported' }],
  ])('%o → %o', async (body, flag) => {
    const { calls } = respond(200, body);
    await expect(loadSlackBridgeAvailability()).resolves.toEqual(flag);
    expect(calls[0]?.url).toBe('/api/capabilities');
    expect(calls[0]?.init?.cache).toBe('no-store');
  });

  it('reads a 404 on /api/capabilities (an older Host) as unsupported', async () => {
    respond(404, { error: 'Not found' });
    await expect(loadSlackBridgeAvailability()).resolves.toEqual({ available: false, reason: 'unsupported' });
  });

  it('throws on a 5xx and on a network failure (status 0)', async () => {
    respond(503, {});
    await expect(loadSlackBridgeAvailability()).rejects.toMatchObject({ status: 503 });
    mockFetch(async () => { throw new TypeError('Failed to fetch'); });
    await expect(loadSlackBridgeAvailability()).rejects.toMatchObject({ status: 0, code: 'NETWORK' });
  });

  it('reads a 404 on /status as unavailable (the safety net)', async () => {
    respond(404, { code: 'NOT_FOUND', error: 'Not found' });
    await expect(loadSlackBridgeStatus()).resolves.toEqual({ unavailable: true });
  });
});

describe('writes', () => {
  it('parses the Host error shape, with the verification of a 422', async () => {
    const verification = { ok: false, authTest: { ok: true }, socketMode: { ok: false, error: 'invalid_auth', errorCode: 'invalid_auth' }, dmOpen: { ok: true } };
    respond(422, { code: 'VERIFICATION_FAILED', error: 'Slack verification failed', verification });
    const error = await upsertSlackBridgeBot('bot-03', { botToken: 'xoxb-EXAMPLE-0001', appToken: 'xapp-EXAMPLE-0001', verify: true }).catch(e => e as unknown);
    expect(error).toBeInstanceOf(SlackBridgeRequestError);
    expect(error).toMatchObject({ status: 422, code: 'VERIFICATION_FAILED', error: 'Slack verification failed', verification });
    // The message is the Host's text, never a request value.
    expect(String((error as Error).message)).not.toContain('EXAMPLE-0001');
  });

  it('omits empty bot token fields (an empty field keeps the saved token)', async () => {
    const { calls } = respond(200, { bot: {} });
    await upsertSlackBridgeBot('bot-02', { botToken: '', appToken: 'xapp-EXAMPLE-0002', slackAppId: '', verify: true });
    expect(calls[0]?.url).toBe('/api/slack-bridge/bots/bot-02');
    expect(calls[0]?.init).toMatchObject({ method: 'PUT', cache: 'no-store' });
    expect(sentBody(calls[0])).toEqual({ appToken: 'xapp-EXAMPLE-0002', verify: true });
    await upsertSlackBridgeBot('bot-02', { verify: true });
    expect(sentBody(calls[1])).toEqual({ verify: true });
  });

  it('omits empty fields from both tests', async () => {
    const { calls } = respond(200, { ok: true });
    await testSlackBridgeBot('bot-01');
    expect(calls[0]).toMatchObject({ url: '/api/slack-bridge/bots/bot-01/test', init: { method: 'POST' } });
    expect(sentBody(calls[0])).toEqual({});
    await testSlackBridgePrimary({ botToken: '', appToken: '', userToken: 'xoxp-EXAMPLE-0003' });
    expect(calls[1]?.url).toBe('/api/slack-bridge/primary/test');
    expect(sentBody(calls[1])).toEqual({ userToken: 'xoxp-EXAMPLE-0003' });
  });

  it('keeps "" for a shared app token (the contract removes it that way)', async () => {
    const { calls } = respond(200, {});
    await updateSlackBridgeConfig({ primaryUserToken: '' });
    expect(calls[0]?.init?.method).toBe('PUT');
    expect(sentBody(calls[0])).toEqual({ primaryUserToken: '' });
  });

  it('stops relaying one channel with DELETE /channels/{gianConvId}', async () => {
    const { calls } = respond(200, { ok: true, gianConvId: 'ch release/notes' });
    await deleteSlackBridgeChannel('ch release/notes');
    expect(calls[0]?.url).toBe('/api/slack-bridge/channels/ch%20release%2Fnotes');
    expect(calls[0]?.init?.method).toBe('DELETE');
  });

  it('never logs a request', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
    respond(500, { code: 'INTERNAL_ERROR', error: 'boom' });
    await upsertSlackBridgeBot('bot-01', { botToken: 'xoxb-EXAMPLE-0004', appToken: 'xapp-EXAMPLE-0004' }).catch(() => {});
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

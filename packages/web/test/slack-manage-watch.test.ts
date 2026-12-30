/**
 * What Slack Bridge says, for the pages outside its settings (v0.8.6): read
 * once for all of them, read again after a change until Slack's refusal is in
 * it, and never sent again. The Host tells nobody, so the reads have times;
 * the clock here is the test's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { dismissSlackWarning, followSlack, FOLLOW_MS, noteSlackStatus, openWarnings, readSlackWatch, resetSlackWatch } from '../src/settings/slack-bridge/slack-watch.js';
import { olderStatus, playHost, statusOf, warningIn } from './fixtures/slack-manage.js';

const STATUS = '/api/slack-bridge/status';
const reads = (host: ReturnType<typeof playHost>) => host.sent('GET').filter(path => path === STATUS).length;
/** The refusal of `renameWarning` in a status that is otherwise as before. */
const refused = (at = warningIn('renameWarning').at) => statusOf('running', { managementWarning: { ...warningIn('renameWarning'), at } });

beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); resetSlackBridgeCapability(); resetSlackWatch(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('reading it', () => {
  it('asks once for all who want to know at the same time', async () => {
    const host = playHost(statusOf('running'));
    const both = await Promise.all([readSlackWatch(), readSlackWatch()]);
    expect(both[0]).toMatchObject({ kind: 'ready' });
    expect(reads(host)).toBe(1);
  });

  it('a Host without a bridge is never asked for its status', async () => {
    const host = playHost(null);
    expect(await readSlackWatch()).toEqual({ kind: 'none' });
    expect(reads(host)).toBe(0);
  });

  it('a read that fails keeps what is known, and says so where nothing is', async () => {
    const host = playHost(statusOf('running'));
    host.status = null;
    host.routes[`GET ${STATUS}`] = { status: 500, answer: { error: 'Starting' } };
    vi.mocked(fetch).mockImplementationOnce(async () => Response.json({ features: { slackBridge: true } }));
    expect(await readSlackWatch()).toEqual({ kind: 'unreadable' });
    noteSlackStatus(statusOf('running'));
    expect(await readSlackWatch()).toMatchObject({ kind: 'ready' });
  });
});

describe('after a change', () => {
  it('reads until Slack’s refusal is there, then stops, and never sends the change again', async () => {
    const host = playHost(statusOf('running'));
    await readSlackWatch();
    let said: unknown = 'waiting';
    void followSlack().then(result => { said = result; });
    await vi.advanceTimersByTimeAsync(FOLLOW_MS[0]);
    expect(reads(host)).toBe(2);
    expect(said).toBe('waiting');
    host.status = refused();
    await vi.advanceTimersByTimeAsync(FOLLOW_MS[1] - FOLLOW_MS[0]);
    expect(said).toMatchObject({ operation: 'conversations.rename', target: 'conv-06', code: 'missing_scope' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads(host)).toBe(3);
    expect(host.requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('gives up when Slack says nothing against it', async () => {
    const host = playHost(statusOf('running'));
    await readSlackWatch();
    let said: unknown = 'waiting';
    void followSlack().then(result => { said = result; });
    await vi.advanceTimersByTimeAsync(FOLLOW_MS.at(-1)!);
    expect(said).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads(host)).toBe(1 + FOLLOW_MS.length);
  });

  it('the same refusal once more has another time, so it counts; an old one doesn’t', async () => {
    const host = playHost(refused());
    await readSlackWatch();
    let said: unknown = 'waiting';
    void followSlack().then(result => { said = result; });
    await vi.advanceTimersByTimeAsync(FOLLOW_MS[0]);
    expect(said).toBe('waiting');
    host.status = refused('2026-12-29T10:09:00.5Z');
    await vi.advanceTimersByTimeAsync(FOLLOW_MS[1] - FOLLOW_MS[0]);
    expect(said).toMatchObject({ at: '2026-12-29T10:09:00.5Z' });
  });

  it('finds the new one among several, also when it isn’t the first', async () => {
    const host = playHost(statusOf('oneWarningLeft'));
    await readSlackWatch();
    let said: unknown = 'waiting';
    void followSlack().then(result => { said = result; });
    await vi.advanceTimersByTimeAsync(FOLLOW_MS[0]);
    expect(said).toBe('waiting');
    const both = statusOf('twoWarnings');
    host.status = { ...both, managementWarnings: [...both.managementWarnings!].reverse() };
    await vi.advanceTimersByTimeAsync(FOLLOW_MS[1] - FOLLOW_MS[0]);
    expect(said).toMatchObject({ operation: 'conversations.setTopic' });
  });

  it('is content as soon as one of several is gone: the others are older', async () => {
    const host = playHost(statusOf('twoWarnings'));
    await readSlackWatch();
    let said: unknown = 'waiting';
    void followSlack().then(result => { said = result; });
    host.status = statusOf('oneWarningLeft');
    await vi.advanceTimersByTimeAsync(FOLLOW_MS[0]);
    expect(said).toBeNull();
    expect(reads(host)).toBe(2);
  });

  it.each([['an older Host', olderStatus()], ['a bridge that is off', statusOf('running', { enabled: false })]])('%s changes nothing in Slack, so nobody asks', async (_name, status) => {
    const host = playHost(status);
    await readSlackWatch();
    expect(await followSlack()).toBeNull();
    expect(reads(host)).toBe(1);
  });
});

describe('a refusal that is still open', () => {
  it('is gone once somebody put it away, also after a start, until Slack refuses again', () => {
    const status = refused();
    expect(openWarnings(status)).toEqual([status.managementWarning]);
    dismissSlackWarning(status.managementWarning!);
    expect(openWarnings(status)).toEqual([]);
    resetSlackWatch();
    expect(openWarnings(status)).toEqual([]);
    expect(openWarnings(refused('2026-12-29T10:09:00Z'))).toHaveLength(1);
  });

  it('is one of several on a Host that keeps them all: the newest first, each put away by itself', () => {
    const both = statusOf('twoWarnings');
    const [topic, rename] = both.managementWarnings!;
    expect(openWarnings(both).map(one => one.operation)).toEqual(['conversations.setTopic', 'conversations.rename']);
    noteSlackStatus(both);
    dismissSlackWarning(topic!);
    expect(openWarnings(both)).toEqual([rename]);
    dismissSlackWarning(rename!);
    expect(openWarnings(both)).toEqual([]);
    resetSlackWatch();
    expect(openWarnings(both)).toEqual([]);
    // What the Host has forgotten needn't be kept here, either.
    noteSlackStatus(refused());
    dismissSlackWarning(refused().managementWarning!);
    expect(localStorage.getItem('gian.slack-warning-seen.v1')).toBe(`conversations.rename|conv-06|${warningIn('renameWarning').at}`);
  });

  it('is none on an older Host, and none when nothing is left of it', () => {
    expect(openWarnings({ ...olderStatus(), managementWarning: warningIn('renameWarning') })).toEqual([]);
    expect(openWarnings(statusOf('end'))).toEqual([]);
  });
});

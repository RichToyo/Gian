/**
 * Replies the Go Host writes otherwise than the older one, as the web reads
 * them (`packages/host-go`). What has a page of its own is tested there: a
 * bot's question (bot-questions), its memory (bot-memory-tab), the pickers of
 * an Agent (api-proxy-runtime).
 */
import { describe, expect, it, vi } from 'vitest';
import { loadCommits, loadRepoInfo, scheduleAction, ScheduleApiError } from '../src/api.js';
import { loadBot } from '../src/bots/bots-client.js';
import { makeRun, makeSchedule } from './schedule-fixtures.js';
import { mockFetch } from './setup.js';

const now = { idempotencyKey: 'k' };

describe('replies of the Go Host', () => {
  it('Run now: the run, with a name around it or without', async () => {
    const run = makeRun({ trigger_kind: 'manual' });
    mockFetch(async () => Response.json({ run }));
    expect(await scheduleAction('sch-1', 'run', now)).toEqual(run);
    mockFetch(async () => Response.json(run));
    expect(await scheduleAction('sch-1', 'run', now)).toEqual(run);
    const paused = makeSchedule({ status: 'paused' });
    mockFetch(async () => Response.json(paused));
    expect(await scheduleAction('sch-1', 'pause', now)).toEqual(paused);
  });

  it('a refused automation keeps the words of the Host, plain ones or with a code', async () => {
    const refusal = async (body: unknown, status = 409) => {
      mockFetch(async () => new Response(JSON.stringify(body), { status }));
      const error = await scheduleAction('sch-1', 'archive', now).then(() => null, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(ScheduleApiError);
      const { message, code, retryable } = error as ScheduleApiError;
      return { message, code, retryable };
    };
    expect(await refusal({ error: 'the key was used for something else' })).toEqual({ message: 'the key was used for something else', code: 'INTERNAL_ERROR', retryable: false });
    expect(await refusal({ error: { code: 'SCHEDULE_REVISION_CONFLICT', message: 'it changed', retryable: true } }))
      .toEqual({ message: 'it changed', code: 'SCHEDULE_REVISION_CONFLICT', retryable: true });
    expect(await refusal({}, 500)).toMatchObject({ message: 'Schedule request failed (500)' });
  });

  it('a Worker’s moments are numbers, also those of the database, which are UTC', async () => {
    mockFetch(async () => Response.json({ bot: { id: 'lead' }, workers: [
      { id: 'as-1', sessionId: 'w', title: 'Fix it', status: 'running', createdAt: '2026-12-26 09:01:00', updatedAt: '2026-12-26T09:20:00Z' },
    ] }));
    expect((await loadBot('lead')).workers[0]).toMatchObject({ title: 'Fix it', createdAt: Date.UTC(2026, 11, 26, 9, 1), updatedAt: Date.UTC(2026, 11, 26, 9, 20) });
  });

  it('commits: how long ago, from their dates', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 27, 12) });
    try {
      const commit = (sha: string, authored_at?: string) => ({ sha, subject: `Change ${sha}`, author: 'A', ...(authored_at && { authored_at }) });
      mockFetch(async () => Response.json([
        commit('a', '2026-12-27T11:59:40+00:00'), commit('b', '2026-12-27T11:15:00+00:00'), commit('c', '2026-12-26T17:00:00+00:00'),
        commit('d', '2026-12-24T12:00:00+00:00'), commit('e', '2026-12-10T12:00:00+00:00'), commit('f', '2026-10-01T12:00:00+00:00'), commit('g', '2024-10-01T12:00:00+00:00'),
        commit('h'), { ...commit('i'), rel: '3 hours ago' },
      ]));
      const commits = await loadCommits('ws:1');
      expect(commits.map(({ rel }) => rel)).toEqual([
        '20 seconds ago', '45 minutes ago', '19 hours ago', '3 days ago', '2 weeks ago', '2 months ago', '2 years ago', '', '3 hours ago',
      ]);
      expect(commits[0]).toEqual({ sha: 'a', subject: 'Change a', rel: '20 seconds ago' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a repository: whether it is one, and what is unfinished in it', async () => {
    const claudeMd = { exists: false, lines: 0, mtime: null };
    const read = async (git: Record<string, unknown>) => {
      mockFetch(async () => Response.json({ git, claudeMd }));
      return (await loadRepoInfo('w'))!.git;
    };
    expect(await read({ isGit: true, branch: 'main', remote: 'https://example.test/a.git', isDirty: false, pendingOp: null }))
      .toEqual({ isRepo: true, remote: 'https://example.test/a.git', pendingOp: null });
    expect(await read({ isGit: true, branch: 'main', remote: null, pendingOp: 'merge' })).toEqual({ isRepo: true, remote: null, pendingOp: { kind: 'merge' } });
    expect(await read({ isGit: false, branch: null, remote: null, pendingOp: null })).toMatchObject({ isRepo: false });
    // The older Host.
    expect(await read({ isRepo: true, remote: null, pendingOp: { kind: 'rebase' } })).toEqual({ isRepo: true, remote: null, pendingOp: { kind: 'rebase' } });
  });
});

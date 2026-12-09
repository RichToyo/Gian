import { askQuestionResponse, type QuestionResponse } from '@gian/shared/bot-channel';
import { isProxyPluginId, type PaTaskPlan } from '@gian/shared';
import { basename } from 'node:path';
import { ownerPathItemRef } from './composer.js';
import { resolveAttachmentPath } from '../storage/attachments.js';
import { randomUUID } from 'node:crypto';
import { redactRemoteText } from '@gian/remote-protocol';
import type { BackgroundPage, ChannelPage, JobCard, ThreadPage, ThreadReply } from '@gian/shared/bot-channel';
import type { Db } from '../storage/db.js';
import type { PaAsk, PaEvent, PaJob, PaChannelRoute } from './store.js';

type Entry = BackgroundPage['items'][number] | ChannelPage['items'][number] | ThreadPage['items'][number];
type Content<T> = T extends Entry ? Omit<T, 'id' | 'seq' | 'revision' | 'createdAt'> : never;
type EntryContent = Content<Entry>;
const emptySummary = (): JobCard['summary'] => ({
  replyCount: 0,
  newCount: 0,
  questionCount: 0,
  participants: [],
  lastReplyAt: null,
  questionEntryId: null,
});

/** Writers share the enclosing PA transaction with the source of the change. */
export class ChannelProjection {
  constructor(private readonly db: Db) {}

  write(epoch: string, key: string, at: number, body: EntryContent): string {
    if (!this.db.inTransaction) throw new Error('Channel projection requires a transaction');
    const serialized = JSON.stringify(body);
    const existing = this.db
      .prepare<
        [string, string],
        { id: string; body: string; created_at: number }
      >('SELECT id,body,created_at FROM pa_channel_entries WHERE epoch=? AND source_key=?')
      .get(epoch, key);
    if (existing?.body === serialized) return existing.id;
    const revision = this.db
      .prepare<[string], number>('UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=? RETURNING revision')
      .pluck()
      .get(epoch);
    if (!revision) throw new Error('Unknown channel epoch');
    if (existing) {
      const previous = JSON.parse(existing.body) as EntryContent;
      if (
        previous.kind !== body.kind ||
        previous.destination.scope !== body.destination.scope ||
        previous.destination.botId !== body.destination.botId ||
        (previous.destination.scope === 'thread' &&
          body.destination.scope === 'thread' &&
          previous.destination.rootId !== body.destination.rootId)
      )
        throw new Error('Conflicting channel source destination');
      this.db
        .prepare('UPDATE pa_channel_entries SET body=?,attention=?,revision=? WHERE id=?')
        .run(serialized, body.attention, revision, existing.id);
      if (body.kind === 'reply') {
        this.db
          .prepare(
            `UPDATE pa_channel_entries SET revision=?,body=json_patch(body,?) WHERE epoch=? AND origin_id=? AND kind='mirror'`,
          )
          .run(
            revision,
            JSON.stringify({
              author: body.author,
              text: body.text,
              attachments: body.attachments,
              reactions: body.reactions,
            }),
            epoch,
            existing.id,
          );
        this.db
          .prepare(
            "UPDATE pa_channel_entries SET body=json_set(body,'$.receipt',?,'$.receiptDetail',?) WHERE epoch=? AND origin_id=? AND kind='mirror'",
          )
          .run(body.receipt, body.receiptDetail, epoch, existing.id);
      }
      if (body.destination.scope === 'thread')
        this.updateSummary(epoch, body, previous, existing.created_at, revision, existing.id);
      return existing.id;
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO pa_channel_entries
      (id,epoch,source_key,scope,root_id,origin_id,kind,created_at,revision,attention,body)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        epoch,
        key,
        body.destination.scope,
        body.destination.scope === 'thread' ? body.destination.rootId : null,
        'originEntryId' in body ? body.originEntryId : null,
        body.kind,
        at,
        revision,
        body.attention,
        serialized,
      );
    if (body.destination.scope === 'thread') this.updateSummary(epoch, body, null, at, revision, id);
    return id;
  }

  private updateSummary(
    epoch: string,
    body: EntryContent,
    old: EntryContent | null,
    at: number,
    revision: number,
    id: string,
  ) {
    if (body.destination.scope !== 'thread') return;
    const root = this.db
      .prepare<[string, string], string>('SELECT body FROM pa_channel_entries WHERE epoch=? AND id=?')
      .pluck()
      .get(epoch, body.destination.rootId);
    if (!root) throw new Error('Thread root unavailable');
    const entry = JSON.parse(root) as Content<ThreadPage['root']>;
    const summary = entry.summary;
    if (!old) summary.replyCount++;
    summary.lastReplyAt = Math.max(summary.lastReplyAt ?? 0, at);
    const delta = Number(body.attention === 'thread') - Number(old?.attention === 'thread');
    if (
      delta &&
      this.db
        .prepare(
          `SELECT 1 FROM pa_channel_entries WHERE id=? AND seq>coalesce(
        (SELECT read_through FROM pa_channel_reads WHERE epoch=? AND actor_id='owner-local' AND scope_key=?),0)`,
        )
        .get(id, epoch, body.destination.rootId)
    )
      summary.newCount += delta;
    if (body.kind === 'question') {
      const open = body.resolution === null;
      const wasOpen = old?.kind === 'question' && old.resolution === null;
      summary.questionCount += Number(open) - Number(wasOpen);
      summary.questionEntryId =
        this.db
          .prepare<[string, string], string>(
            `SELECT id FROM pa_channel_entries
        WHERE epoch=? AND root_id=? AND scope='thread' AND kind='question' AND json_extract(body,'$.resolution') IS NULL
        ORDER BY created_at,seq LIMIT 1`,
          )
          .pluck()
          .get(epoch, body.destination.rootId) ?? null;
    }
    const actor =
      body.kind === 'timeline'
        ? body.actor
        : body.kind === 'reply' && body.author === 'owner'
          ? { kind: 'owner' as const, name: 'You' }
          : {
              kind: 'bot' as const,
              name: this.db
                .prepare<[string], string>('SELECT name FROM pa_bots WHERE id=?')
                .pluck()
                .get(body.destination.botId)!,
            };
    if (!summary.participants.some((other) => other.kind === actor.kind && other.name === actor.name))
      summary.participants.push(actor);
    if (entry.kind === 'job' && entry.closedAt === null && 'text' in body && at >= (entry.latestUpdateAt ?? 0)) {
      entry.latestUpdate = body.text;
      entry.latestUpdateAt = at;
    }
    this.db
      .prepare('UPDATE pa_channel_entries SET body=?,revision=? WHERE id=? AND epoch=?')
      .run(JSON.stringify(entry), revision, body.destination.rootId, epoch);
  }

  row(epoch: string, key: string) {
    return this.db
      .prepare<
        [string, string],
        { id: string; body: string; created_at: number }
      >('SELECT id,body,created_at FROM pa_channel_entries WHERE epoch=? AND source_key=?')
      .get(epoch, key);
  }

  background(
    epoch: string,
    botId: string,
    sourceKey: string,
    at: number,
    fields: Pick<BackgroundPage['items'][number], 'category' | 'sourceId' | 'sourceName' | 'title' | 'subtitle'>,
    detail: string,
  ) {
    const safeDetail = redactRemoteText(detail).slice(0, 262144);
    const previous = this.row(epoch, sourceKey);
    const id = this.write(epoch, sourceKey, at, {
      ...fields,
      kind: 'background',
      attention: 'none',
      countsAsUnread: false,
      destination: { botId, scope: 'background' },
      hasDetail: !!safeDetail,
    });
    const changed = this.db
      .prepare(
        `INSERT INTO pa_channel_details(entry_id,safe_detail) VALUES(?,?)
      ON CONFLICT(entry_id) DO UPDATE SET safe_detail=excluded.safe_detail WHERE safe_detail IS NOT excluded.safe_detail`,
      )
      .run(id, safeDetail).changes;
    if (previous && changed) {
      const revision = this.db
        .prepare('UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=? RETURNING revision')
        .pluck()
        .get(epoch);
      this.db.prepare('UPDATE pa_channel_entries SET revision=? WHERE id=?').run(revision, id);
    }
    return id;
  }

  timeline(
    epoch: string,
    botId: string,
    rootId: string,
    key: string,
    at: number,
    workerId: string | null,
    event: Extract<Entry, { kind: 'timeline' }>['event'],
    tone: Extract<Entry, { kind: 'timeline' }>['tone'],
    text: string,
    historical: boolean,
  ) {
    const worker =
      workerId &&
      this.db
        .prepare<[string], { agentKind: string; name: string }>(
          `
      SELECT coalesce(proxy_plugin_id,executor) agentKind,coalesce(name,executor) name FROM sessions WHERE id=?`,
        )
        .get(workerId);
    if (workerId && (!worker || !isProxyPluginId(worker.agentKind))) return;
    const actor =
      worker && isProxyPluginId(worker.agentKind)
        ? { kind: 'worker' as const, name: worker.name.slice(0, 512), agentKind: worker.agentKind }
        : {
            kind: 'bot' as const,
            name: this.db.prepare<[string], string>('SELECT name FROM pa_bots WHERE id=?').pluck().get(botId)!,
          };
    const old = this.row(epoch, key);
    this.write(epoch, key, at, {
      kind: 'timeline',
      actor,
      event,
      tone,
      text: text.slice(0, 262144),
      workerSessionId: workerId,
      attention: old ? JSON.parse(old.body).attention : historical ? 'none' : 'thread',
      destination: { scope: 'thread', rootId, botId },
    });
  }

  approval(
    epoch: string,
    botId: string,
    sessionId: string,
    interactionId: string,
    at: number,
    rootId: string | null,
    prompt: { text: string; response: QuestionResponse; freeText: boolean } | null,
    resolution: string | null,
    workerTurnId?: string,
    workerName?: string,
  ) {
    if (prompt && workerTurnId) {
      const older=this.db.prepare<[string,string,string,string],{source_key:string;created_at:number;body:string}>(`
        SELECT source_key,created_at,body FROM pa_channel_entries WHERE epoch=? AND kind='question'
        AND json_extract(body,'$.target.sessionId')=? AND json_extract(body,'$.target.interactionId')=?
        AND json_extract(body,'$.workerTurnId') IS NOT ? AND json_extract(body,'$.resolution') IS NULL`)
        .all(epoch,sessionId,interactionId,workerTurnId);
      for (const row of older) this.write(epoch,row.source_key,row.created_at,{
        ...JSON.parse(row.body),resolution:'Superseded',resolvedAt:at,attention:'none',
      });
    }
    const key = 'approval:' + sessionId + ':' + interactionId + (workerTurnId ? ':' + workerTurnId : '');
    const prior = this.row(epoch, key);
    if (!prior && !prompt) return;
    const old = prior ? JSON.parse(prior.body) : null;
    if (old?.resolvedAt != null) {
      if (!old.response && prompt) this.write(epoch, key, prior!.created_at, {
        ...old, response: prompt.response, options: prompt.response.choices.map(choice => choice.label), freeText: false,
      });
      return;
    }
    const root = old?.destination?.rootId ?? rootId;
    const fields = {
      kind: 'question' as const,
      text: prompt?.text ?? old.text,
      ...(workerTurnId ? {workerTurnId,workerName: workerName ?? old?.workerName} : {}),
      options: prompt ? prompt.response.choices.map(choice => choice.label) : old.options,
      response: prompt?.response ?? old?.response ?? { choices: [], inputs: [] },
      target: { type: 'approval' as const, sessionId, interactionId },
      freeText: prompt?.freeText ?? old.freeText,
      resolution,
      resolvedAt: resolution ? at : null,
    };
    this.write(
      epoch,
      key,
      prior?.created_at ?? at,
      root
        ? {
            ...fields,
            destination: { scope: 'thread', botId, rootId: root },
            attention: resolution ? 'none' : 'thread',
          }
        : {
            ...fields,
            destination: { scope: 'channel', botId },
            attention: resolution ? 'none' : 'channel',
            summary: old?.summary ?? emptySummary(),
          },
    );
  }

  question(epoch: string, ask: PaAsk, at: number, historical: boolean, rootId?: string) {
    const key = 'ask:' + ask.id;
    const prior = this.row(epoch, key);
    const old = prior ? JSON.parse(prior.body) : null;
    const root = old?.destination.rootId ?? rootId ?? (ask.jobId ? this.row(epoch, 'job:' + ask.jobId)?.id : null);
    const unresolved = ask.status === 'open';
    const fields = {
      kind: 'question' as const,
      text: ask.question,
      options: ask.options,
      response: askQuestionResponse(ask.id, ask.options),
      target: { type: 'ask' as const, askId: ask.id },
      freeText: true,
      resolution: unresolved ? null : (ask.answer ?? 'Closed'),
      resolvedAt: unresolved ? null : (ask.answeredAt ?? old?.resolvedAt ?? at),
    };
    return this.write(
      epoch,
      key,
      ask.createdAt,
      root
        ? {
            ...fields,
            destination: { scope: 'thread', botId: ask.botId, rootId: root },
            attention: unresolved ? (old?.attention ?? (historical ? 'none' : 'thread')) : 'none',
          }
        : {
            ...fields,
            destination: { scope: 'channel', botId: ask.botId },
            attention: unresolved ? (old?.attention ?? (historical ? 'none' : 'channel')) : 'none',
            summary: old?.summary ?? emptySummary(),
          },
    );
  }

  assistant(
    epoch: string,
    key: string,
    at: number,
    botId: string,
    rootId: string | null,
    text: string,
    historical: boolean,
    attachments: ThreadReply['attachments'] = [],
  ) {
    const prior = this.row(epoch, key);
    const old = prior ? JSON.parse(prior.body) : null;
    const fields = {
      author: 'bot' as const,
      text: text.slice(0, 262144),
      attachments,
      reactions: old?.reactions ?? [],
      receipt: null,
      receiptDetail: null,
    };
    return this.write(
      epoch,
      key,
      at,
      rootId
        ? {
            ...fields,
            kind: 'reply',
            destination: { scope: 'thread', botId, rootId },
            attention: old?.attention ?? (historical ? 'none' : 'thread'),
          }
        : {
            ...fields,
            kind: 'message',
            destination: { scope: 'channel', botId },
            attention: old?.attention ?? (historical ? 'none' : 'channel'),
            summary: old?.summary ?? emptySummary(),
          },
    );
  }

  owner(event: PaEvent, route: PaChannelRoute, mirror: boolean): string {
    if (route.scope === 'background') throw new Error('Invalid owner destination');
    const { epoch } = route;
    const botId = event.botId;
    const attachments: Array<{ ref: string; name: string; kind: 'image' | 'file' }> = [];
    const files = Array.isArray(event.payload.items) ? event.payload.items : [];
    if (files.length) {
      const session = this.db
        .prepare<[string], string>('SELECT session_id FROM pa_channel_epochs WHERE epoch=?')
        .pluck()
        .get(epoch)!;
      for (const [index, item] of files.entries()) {
        if (!item || !['localFile', 'localImage'].includes(item.type) || typeof item.path !== 'string') continue;
        const base = basename(item.path);
        const inStore = base.length <= 128 && resolveAttachmentPath(session, base) === item.path;
        const ref = inStore ? base : ownerPathItemRef(index, item.path);
        attachments.push({
          ref,
          name: String(item.name || base || ref).slice(0, 512),
          kind: item.type === 'localImage' ? 'image' : 'file',
        });
      }
    }
    const key = 'owner:' + event.id;
    const previous = this.row(epoch, key);
    const old = previous ? JSON.parse(previous.body) : null;
    const body = {
      text: String(event.payload.text ?? '').slice(0, 262144),
      ...(event.payload.contextItems ? { context_items: event.payload.contextItems as ThreadReply['context_items'] } : {}),
      ...(event.payload.composer_document ? { composer_document: event.payload.composer_document as ThreadReply['composer_document'] } : {}),
      author: 'owner' as const,
      receipt:
        event.state === 'failed'
          ? ('failed' as const)
          : event.state === 'handled'
            ? ('done' as const)
            : event.seenAt !== null
              ? ('picked_up' as const)
              : ('pending' as const),
      receiptDetail: event.state === 'failed' ? event.error : null,
      attention: 'none' as const,
      reactions: old?.reactions ?? [],
      attachments,
    };
    if (route.scope === 'channel') {
      return this.write(epoch, key, event.createdAt, {
        ...body,
        kind: 'message',
        destination: { scope: 'channel', botId },
        summary: old?.summary ?? emptySummary(),
      });
    }
    const rootId = route.rootId;
    const originEntryId = this.write(epoch, key, event.createdAt, {
      ...body,
      kind: 'reply',
      destination: { scope: 'thread', rootId, botId },
    });
    const root = this.db
      .prepare<
        [string, string],
        { body: string; source_key: string; created_at: number }
      >('SELECT body,source_key,created_at FROM pa_channel_entries WHERE epoch=? AND id=?')
      .get(epoch, rootId)!;
    const rootBody = JSON.parse(root.body) as Content<ThreadPage['root']>;
    if (mirror) {
      const originTitle = (rootBody.kind === 'job' ? rootBody.title : rootBody.text).slice(0, 512) || 'Thread';
      this.write(epoch, 'mirror:' + event.id, event.createdAt, {
        ...body,
        kind: 'mirror',
        destination: { scope: 'channel', botId },
        countsAsUnread: false,
        originEntryId,
        originTitle,
        originRootId: rootId,
      });
    }
    return originEntryId;
  }

  job(epoch: string, job: PaJob, acceptedSummary?: string): void {
    const key = 'job:' + job.id;
    const previous = this.db
      .prepare<[string, string], string>('SELECT body FROM pa_channel_entries WHERE epoch=? AND source_key=?')
      .pluck()
      .get(epoch, key);
    const old: Content<JobCard> | null = previous ? JSON.parse(previous) : null;
    if (old?.closedAt != null) return;
    const destination = { scope: 'channel' as const, botId: job.botId };
    const terminal = job.status === 'done' || job.status === 'cancelled';
    const state =
      job.status === 'open'
        ? 'working'
        : job.status === 'needs_user'
          ? 'needs_you'
          : job.status === 'done' && job.outcome === 'failed'
            ? 'failed'
            : job.status;
    const outcome = state === 'failed' || state === 'cancelled' ? state : 'done';
    const text = acceptedSummary || (terminal ? job.title : old?.latestUpdate || '');
    const summary = old?.summary ?? emptySummary();
    const plan: PaTaskPlan | null = job.planJson ? JSON.parse(job.planJson) : null;
    let step: JobCard['step'] = null;
    if (!terminal && plan?.steps.length) {
      let i = plan.steps.findIndex((s) => s.status === 'current');
      if (i < 0) i = plan.steps.findIndex((s) => s.status === 'todo');
      if (i >= 0) step = { index: i + 1, total: plan.steps.length, title: plan.steps[i]!.title };
    }
    const assignments = this.db
      .prepare<[string], { sessionId: string; agent: string; agentKind: string; title: string; status: string }>(
        `
      SELECT a.session_id sessionId,coalesce(a.agent_id,s.executor) agent,coalesce(s.proxy_plugin_id,s.executor) agentKind,
        a.title,CASE
        WHEN (SELECT e.kind FROM pa_events e WHERE e.job_id=a.job_id AND json_extract(e.payload,'$.assignmentId')=a.id
          AND e.kind IN ('approval.denied','approval.granted') ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1)='approval.denied' THEN 'denied'
        WHEN a.status='active' AND s.status='pending' THEN 'waiting' ELSE a.status END status
        FROM pa_assignments a JOIN sessions s ON s.id=a.session_id WHERE a.job_id=? AND a.rowid=(
        SELECT x.rowid FROM pa_assignments x WHERE x.job_id=a.job_id AND x.session_id=a.session_id ORDER BY x.created_at DESC,x.rowid DESC LIMIT 1)
        ORDER BY a.created_at,a.rowid`,
      )
      .all(job.id);
    const workers: JobCard['workers'] = [];
    for (const a of assignments) {
      if (isProxyPluginId(a.agentKind))
        workers.push({
          sessionId: a.sessionId,
          agent: a.agent,
          agentKind: a.agentKind,
          title: a.title,
          state:
            a.status === 'denied' || a.status === 'waiting'
              ? a.status
              : a.status === 'completed'
                ? 'done'
                : a.status === 'active'
                  ? 'working'
                  : a.status === 'stopped'
                    ? 'stopped'
                    : 'failed',
        });
    }
    const card: Content<JobCard> = {
      kind: 'job',
      destination,
      jobId: job.id,
      state,
      title: job.title,
      latestUpdate: text,
      latestUpdateAt: terminal ? (job.finishedAt ?? job.updatedAt) : (old?.latestUpdateAt ?? job.updatedAt),
      startedAt: job.createdAt,
      closedAt: terminal ? (job.finishedAt ?? job.updatedAt) : null,
      step,
      summary,
      workers,
      attention: 'none',
    };
    const rootId = this.write(epoch, key, job.createdAt, card);
    if (!terminal) return;
    const at = job.finishedAt ?? job.updatedAt;
    const fields = { attention: 'none' as const, countsAsUnread: false as const, jobId: job.id, outcome, text };
    const originEntryId = this.write(epoch, key + ':result', at, {
      ...fields,
      kind: 'result',
      destination: { scope: 'thread', botId: job.botId, rootId },
      outcome,
    });
    this.write(epoch, key + ':excerpt', at, {
      ...fields,
      kind: 'excerpt',
      destination,
      originEntryId,
      originRootId: rootId,
      originTitle: job.title,
      outcome,
    });
  }
}

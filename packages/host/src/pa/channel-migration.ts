import type { EventEnvelope } from '@gian/shared';
import type { ThreadReply } from '@gian/shared/bot-channel';
import { lstatSync } from 'node:fs';
import { mimeForAttachment, resolveAttachmentPath } from '../storage/attachments.js';
import { randomUUID } from 'node:crypto';
import { foldTurnMessages } from '../search/fold.js';
import { canonicalizeHistoryEnvelopes, SessionHistoryStore } from '../session/history-store.js';
import type { Db } from '../storage/db.js';
import type { PaBot, PaChannelRoute, PaStore } from './store.js';
import { approvalResponse } from './channel-question.js';
import { ChannelProjection } from './channel-projection.js';

const sources = {
  jobs: ['pa_jobs', 'bot_id=?'],
  events: ['pa_events', 'bot_id=?'],
  asks: ['pa_asks', 'bot_id=?'],
  runs: ['schedule_runs', 'schedule_id IN (SELECT id FROM schedules WHERE control_session_id=?)'],
  turns: ['turns', 'session_id=?'],
} as const;
type Source = keyof typeof sources;
const order = Object.keys(sources) as Source[];
const time = (s: string) => Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z') || 0;

function assistantParts(events: readonly EventEnvelope[]) {
  const parts = new Map<string, { createdAt: number; attachments: unknown[] }>();
  for (const event of events) {
    if (event.display?.type !== 'message' || ('role' in event.display.data && event.display.data.role === 'user'))
      continue;
    const id = event.turn + ':assistant:' + (event.display.data.itemId ?? event.call_id);
    const part = parts.get(id) ?? { createdAt: event.ts, attachments: [] };
    if (Array.isArray(event.data.attachments)) part.attachments = event.data.attachments;
    parts.set(id, part);
  }
  return parts;
}

function sessionAttachments(sessionId: string, candidates: unknown[], text: string): ThreadReply['attachments'] {
  const prefix = '/api/sessions/' + sessionId + '/attachments/';
  const attachments = new Map<string, ThreadReply['attachments'][number]>();
  function add(url: unknown, name?: unknown) {
    if (typeof url !== 'string' || !url.startsWith(prefix)) return;
    const ref = url.slice(prefix.length);
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/.test(ref) || attachments.has(ref)) return;
    const path = resolveAttachmentPath(sessionId, ref);
    if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
    attachments.set(ref, {
      ref,
      name: typeof name === 'string' && name.trim() ? name.slice(0, 512) : ref,
      kind: mimeForAttachment(ref).startsWith('image/') ? 'image' : 'file',
    });
  }
  for (const value of candidates) {
    if (value && typeof value === 'object' && 'url' in value) add(value.url, 'name' in value ? value.name : undefined);
  }
  for (const match of text.matchAll(/!\[([^\]\n]*)\]\((\/api\/sessions\/[^\s)]+)\)/g)) add(match[2], match[1]);
  return [...attachments.values()];
}

function safeConnectorDetail(kind: string, data: unknown): string {
  const lines = [kind];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const fields = data as Record<string, unknown>;
    for (const key of ['title', 'status', 'summary', 'name']) {
      if (typeof fields[key] === 'string') lines.push(key + ': ' + fields[key].slice(0, 2048));
    }
  }
  return lines.join('\n');
}

/** Each call commits at most one source batch or tail batch. SQLite serializes
 * the cutover with capture triggers, including writers on other connections. */
export class ChannelMigration {
  private readonly projection: ChannelProjection;
  private readonly history: SessionHistoryStore;
  constructor(
    private readonly db: Db,
    private readonly store: PaStore,
  ) {
    this.projection = new ChannelProjection(db);
    this.history = new SessionHistoryStore(db);
  }

  private checkpoint(bot: PaBot, epoch: string) {
    for (const source of order) {
      const [table, where] = sources[source];
      const watermark = this.db
        .prepare<[string], number>(`SELECT coalesce(max(rowid),0) FROM ${table} WHERE ${where}`)
        .pluck()
        .get(source === 'turns' || source === 'runs' ? bot.sessionId! : bot.id)!;
      const floor =
        this.db
          .prepare<[string, string], number>('SELECT floor FROM pa_channel_import_floors WHERE bot_id=? AND source=?')
          .pluck()
          .get(bot.id, source) ?? 0;
      this.db
        .prepare('INSERT INTO pa_channel_checkpoints(epoch,source,watermark,scanned) VALUES(?,?,?,?)')
        .run(epoch, source, watermark, floor);
    }
  }

  /** Operator-initiated source replay, followed by the same bounded step()
   * work as startup. Keep addresses backing in-flight deliveries and receipts.
   * The new epoch invalidates old browser windows before publishing new ones. */
  rebuild(botId: string): string {
    return this.db
      .transaction(() => {
        const bot = this.store.requireBot(botId);
        const old = this.db
          .prepare<
            [string, string | null],
            string
          >('SELECT epoch FROM pa_channel_epochs WHERE bot_id=? AND session_id=?')
          .pluck()
          .get(botId, bot.sessionId);
        if (!old) throw new Error('Channel has no projection to rebuild');
        const epoch = randomUUID();
        this.db.pragma('defer_foreign_keys=ON');
        this.db
          .prepare('UPDATE pa_channel_epochs SET epoch=?,ready=0,revision=revision+1 WHERE epoch=?')
          .run(epoch, old);
        for (const name of ['entries', 'event_routes', 'reads', 'send_keys', 'tail', 'terminal_turns', 'turn_routes']) {
          this.db.prepare('UPDATE pa_channel_' + name + ' SET epoch=? WHERE epoch=?').run(epoch, old);
        }
        for (const name of ['checkpoints', 'seen', 'issued'])
          this.db.prepare('DELETE FROM pa_channel_' + name + ' WHERE epoch=?').run(old);
        this.db.prepare('UPDATE pa_channel_reads SET delivered_through=read_through WHERE epoch=?').run(epoch);
        this.checkpoint(bot, epoch);
        return epoch;
      })
      .immediate();
  }

  ensureEpoch(bot: PaBot) {
    if (!bot.sessionId || !this.db.inTransaction) throw new Error('Cannot initialize channel outside a conversation transaction');
    const botId = bot.id;
    let state = this.db
      .prepare<
        [string, string],
        { epoch: string; ready: number }
      >('SELECT epoch,ready FROM pa_channel_epochs WHERE bot_id=? AND session_id=?')
      .get(botId, bot.sessionId);
    if (!state) {
      state = { epoch: randomUUID(), ready: 0 };
      this.db
        .prepare(
          'INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,legacy_unread) SELECT ?,?,id,unread FROM sessions WHERE id=?',
        )
        .run(state.epoch, botId, bot.sessionId);
      this.checkpoint(bot, state.epoch);
    }
    return state;
  }

  step(botId: string, limit = 64): { epoch: string; ready: boolean; pending: boolean } {
    if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw new Error('Invalid import batch size');
    return this.db
      .transaction(() => {
        const bot = this.store.requireBot(botId);
        if (!bot.sessionId) throw new Error('Bot conversation unavailable');
        const state = this.ensureEpoch(bot);
        const { epoch } = state;
        const checkpoints = this.db
          .prepare<
            [string],
            { source: Source; watermark: number; scanned: number }
          >('SELECT source,watermark,scanned FROM pa_channel_checkpoints WHERE epoch=? AND scanned<watermark')
          .all(epoch);
        for (const source of order) {
          const cp = checkpoints.find((c) => c.source === source);
          if (!cp) continue;
          const [table, where] = sources[source];
          const rows = this.db
            .prepare<unknown[], { id: string; n: number }>(
              `SELECT id,rowid n FROM ${table}
          WHERE ${where} AND rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`,
            )
            .all(source === 'turns' || source === 'runs' ? bot.sessionId : botId, cp.scanned, cp.watermark, limit);
          for (const row of rows) this.project(epoch, bot, source, row.id, true);
          this.db
            .prepare('UPDATE pa_channel_checkpoints SET scanned=? WHERE epoch=? AND source=?')
            .run(rows.length < limit ? cp.watermark : rows.at(-1)!.n, epoch, source);
          return { epoch, ready: false, pending: true };
        }
        if (!state.ready) this.initializeReads(epoch);
        const tail = this.db
          .prepare<
            [string, number],
            { seq: number; source: Source; source_id: string }
          >('SELECT seq,source,source_id FROM pa_channel_tail WHERE epoch=? ORDER BY seq LIMIT ?')
          .all(epoch, limit);
        for (const row of tail) {
          this.project(epoch, bot, row.source, row.source_id, false);
          this.db.prepare('DELETE FROM pa_channel_tail WHERE seq=?').run(row.seq);
        }
        if (tail.length === limit) return { epoch, ready: !!state.ready, pending: true };
        if (!state.ready) {
          if (!this.verifySummaries(epoch, limit)) return { epoch, ready: false, pending: true };
          const missing = this.db
            .prepare(
              `SELECT 1 FROM pa_channel_entries j WHERE j.epoch=? AND j.kind='job' AND json_extract(j.body,'$.closedAt') IS NOT NULL
            AND (NOT EXISTS(SELECT 1 FROM pa_channel_entries r WHERE r.epoch=j.epoch AND r.source_key=j.source_key||':result' AND r.root_id=j.id)
            OR NOT EXISTS(SELECT 1 FROM pa_channel_entries e WHERE e.epoch=j.epoch AND e.source_key=j.source_key||':excerpt'
              AND json_extract(e.body,'$.originRootId')=j.id)) LIMIT 1`,
            )
            .get(epoch);
          if (missing) throw new Error('Incomplete channel terminal pair');
          this.db.prepare('UPDATE pa_channel_epochs SET ready=1 WHERE epoch=?').run(epoch);
        }
        return { epoch, ready: true, pending: false };
      })
      .immediate();
  }

  private verifySummaries(epoch: string, limit: number): boolean {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO pa_channel_checkpoints(epoch,source,watermark)
      SELECT ?,'summaries',coalesce(max(seq),0) FROM pa_channel_entries WHERE epoch=?`,
      )
      .run(epoch, epoch);
    const checkpoint = this.db
      .prepare<
        [string],
        { watermark: number; scanned: number }
      >("SELECT watermark,scanned FROM pa_channel_checkpoints WHERE epoch=? AND source='summaries'")
      .get(epoch)!;
    if (checkpoint.scanned >= checkpoint.watermark) return true;
    const page = this.db
      .prepare<
        [string, number, number, number],
        { seq: number; id: string; scope: string; kind: string; body: string }
      >('SELECT seq,id,scope,kind,body FROM pa_channel_entries WHERE epoch=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?')
      .all(epoch, checkpoint.scanned, checkpoint.watermark, limit);
    const roots = page.filter((r) => r.scope === 'channel' && ['job', 'question', 'message'].includes(r.kind));
    const counts = this.db
      .prepare<
        [string, string],
        { root_id: string; replyCount: number; newCount: number; questionCount: number; lastReplyAt: number }
      >(
        `SELECT e.root_id,count(*) replyCount,
          sum(e.attention='thread' AND e.seq>coalesce(r.read_through,0)) newCount,
          sum(e.kind='question' AND json_extract(e.body,'$.resolution') IS NULL) questionCount,max(e.created_at) lastReplyAt
        FROM pa_channel_entries e LEFT JOIN pa_channel_reads r ON r.epoch=e.epoch AND r.scope_key=e.root_id AND r.actor_id='owner-local'
        WHERE e.epoch=? AND e.root_id IN (SELECT value FROM json_each(?)) GROUP BY e.root_id`,
      )
      .all(epoch, JSON.stringify(roots.map((r) => r.id)));
    const byRoot = new Map(counts.map((c) => [c.root_id, c]));
    for (const root of roots) {
      const body = JSON.parse(root.body);
      const c = byRoot.get(root.id);
      const expected = {
        replyCount: c?.replyCount ?? 0,
        newCount: c?.newCount ?? 0,
        questionCount: c?.questionCount ?? 0,
        lastReplyAt: c?.lastReplyAt ?? null,
      };
      if (Object.entries(expected).every(([key, value]) => body.summary[key] === value)) continue;
      Object.assign(body.summary, expected);
      const revision = this.db
        .prepare('UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=? RETURNING revision')
        .pluck()
        .get(epoch);
      this.db
        .prepare('UPDATE pa_channel_entries SET revision=?,body=? WHERE id=?')
        .run(revision, JSON.stringify(body), root.id);
    }
    const scanned = page.length < limit ? checkpoint.watermark : page.at(-1)!.seq;
    this.db
      .prepare("UPDATE pa_channel_checkpoints SET scanned=? WHERE epoch=? AND source='summaries'")
      .run(scanned, epoch);
    return scanned >= checkpoint.watermark;
  }

  private initializeReads(epoch: string) {
    const initial = this.db
      .prepare<
        [string],
        { imported: number; legacy_unread: number }
      >('SELECT imported,legacy_unread FROM pa_channel_epochs WHERE epoch=?')
      .get(epoch)!;
    if (initial.imported) return;
    if (initial.legacy_unread) {
      this.db
        .prepare(
          `UPDATE pa_channel_entries SET attention='channel',body=json_set(body,'$.attention','channel')
        WHERE seq=(SELECT seq FROM pa_channel_entries WHERE epoch=? AND scope='channel' AND kind='message'
          AND json_extract(body,'$.author')='bot' ORDER BY created_at DESC,seq DESC LIMIT 1)`,
        )
        .run(epoch);
    }
    this.db
      .prepare(
        `INSERT INTO pa_channel_reads(epoch,actor_id,scope_key,read_through,delivered_through)
      SELECT epoch,'owner-local',coalesce(root_id,'channel'),
        coalesce(min(CASE WHEN attention!='none' THEN seq END)-1,max(seq)),coalesce(min(CASE WHEN attention!='none' THEN seq END)-1,max(seq))
      FROM pa_channel_entries WHERE epoch=? AND scope!='background' GROUP BY epoch,scope,root_id`,
      )
      .run(epoch);
    this.db.prepare('UPDATE pa_channel_epochs SET imported=1 WHERE epoch=?').run(epoch);
  }

  private importResolvedApprovals(
    epoch: string,
    bot: PaBot,
    turnId: string,
    envelopes: ReturnType<SessionHistoryStore['canonicalTurnEvents']>,
  ) {
    const requests = envelopes.filter(
      (e) => e.display?.type === 'interaction.approval' || e.display?.type === 'interaction.question',
    );
    if (!requests.length) return;
    const route = this.store.turnRoute(bot.id, turnId);
    for (const event of requests) {
      const display = event.display!;
      if (display.type !== 'interaction.approval' && display.type !== 'interaction.question') continue;
      const id = display.data.approvalId;
      const resolution = envelopes.find(
        (e) => e.display?.type === 'interaction.resolved' && e.display.data.approvalId === id,
      );
      const durable = this.db
        .prepare<[string, string, string], { answer: string; at: string }>(
          `SELECT coalesce(action_id,outcome) answer,resolved_at at
        FROM proxy_interactions WHERE session_id=? AND interaction_id=? AND turn_id=? AND resolved_at IS NOT NULL`,
        )
        .get(bot.sessionId!, id, turnId);
      const answer =
        resolution?.display?.type === 'interaction.resolved'
          ? (resolution.display.data.nativeOptionId ?? resolution.display.data.decision)
          : durable?.answer;
      if (!answer) continue;
      const root = route?.scope === 'thread' ? route.rootId : null;
      this.projection.approval(
        epoch,
        bot.id,
        bot.sessionId!,
        id,
        event.ts,
        root,
        {
          text: display.data.description || display.data.title,
          response: approvalResponse(display.data.nativeOptions, { ...display.data }, display.type === 'interaction.question' || display.data.category === 'question'),
          freeText: false,
        },
        null,
      );
      this.projection.approval(
        epoch,
        bot.id,
        bot.sessionId!,
        id,
        resolution?.ts ?? time(durable!.at),
        root,
        null,
        answer,
      );
    }
  }

  private project(epoch: string, bot: PaBot, source: Source, id: string, historical: boolean) {
    const p = this.projection;
    if (source === 'jobs' || source === 'events' || source === 'asks') {
      const belowFloor = this.db
        .prepare(
          `SELECT 1 FROM pa_channel_import_floors f JOIN ${sources[source][0]} s
        ON s.bot_id=f.bot_id AND s.rowid<=f.floor WHERE f.bot_id=? AND f.source=? AND s.id=?`,
        )
        .get(bot.id, source, id);
      if (belowFloor) return;
    }
    if (source === 'jobs') {
      const job = this.store.getJob(id);
      if (!job || job.botId !== bot.id) return;
      const summary = this.db
        .prepare<[string], string>(
          `SELECT json_extract(payload,'$.summary') FROM pa_events
        WHERE job_id=? AND kind='job.accepted' ORDER BY created_at,rowid LIMIT 1`,
        )
        .pluck()
        .get(id);
      p.job(epoch, job, summary);
      const root = p.row(epoch, 'job:' + job.id)!;
      for (const a of this.store.listAssignments(bot.id, job.id)) {
        p.timeline(
          epoch,
          bot.id,
          root.id,
          'timeline:' + job.id + ':worker.started:' + a.id,
          a.createdAt,
          a.sessionId,
          'worker',
          'started',
          a.title,
          historical,
        );
      }
      return;
    }
    if (source === 'asks') {
      const ask = this.store.getAsk(id);
      if (ask?.botId === bot.id) p.question(epoch, ask, ask.answeredAt ?? ask.createdAt, historical);
      return;
    }
    if (source === 'events') {
      const event = this.store.getEvent(id);
      if (!event || event.botId !== bot.id) return;
      if (!this.store.eventRoute(id)) {
        const jobRoot =
          event.jobId && ['worker', 'bot'].includes(event.source) ? p.row(epoch, 'job:' + event.jobId) : null;
        const scope = event.source === 'user' ? 'channel' : jobRoot ? 'thread' : 'background';
        this.db
          .prepare('INSERT INTO pa_channel_event_routes(event_id,epoch,scope,root_id) VALUES(?,?,?,?)')
          .run(id, epoch, scope, scope === 'thread' && jobRoot ? jobRoot.id : null);
      }
      if (event.source === 'user' && event.kind === 'message') {
        const route = this.store.ownerEntryRoute(id) ?? this.store.eventRoute(id) ?? { epoch, scope: 'channel', rootId: null };
        if (route.epoch === epoch) p.owner(event, route, false);
      } else if (event.source === 'connector') {
        const name = String(event.payload.name ?? 'Connector').slice(0, 512);
        p.background(
          epoch,
          bot.id,
          'connector:' + id,
          event.createdAt,
          {
            category: 'connector_event',
            sourceId: id,
            sourceName: name,
            title: name,
            subtitle: event.kind.slice(0, 1024),
          },
          safeConnectorDetail(event.kind, event.payload.data),
        );
      } else if (event.jobId) {
        const root = p.row(epoch, 'job:' + event.jobId);
        if (!root) return;
        const fields = event.payload;
        const workerId = typeof fields.sessionId === 'string' ? fields.sessionId : null;
        const key = 'timeline:' + event.jobId + ':' + event.id;
        if (event.kind === 'worker.progress' || event.kind === 'worker.stalled')
          p.timeline(
            epoch,
            bot.id,
            root.id,
            key,
            event.createdAt,
            workerId,
            'progress',
            'progress',
            String(fields.note ?? 'Worker stalled'),
            historical,
          );
        else if (event.source === 'worker' && event.key.startsWith('settled:')) {
          p.timeline(
            epoch,
            bot.id,
            root.id,
            key,
            event.createdAt,
            workerId,
            'worker',
            fields.status === 'completed' ? 'done' : 'failed',
            String(fields.summary ?? fields.report ?? fields.status),
            historical,
          );
          const facts = fields.facts as import('@gian/shared').PaWorkerFacts | null;
          for (const link of facts?.links ?? []) {
            p.timeline(
              epoch,
              bot.id,
              root.id,
              key + ':link:' + link.url,
              event.createdAt,
              workerId,
              'artifact',
              'info',
              link.url,
              historical,
            );
          }
        } else if (['approval.granted', 'approval.denied', 'question.answered'].includes(event.kind)) {
          p.timeline(
            epoch,
            bot.id,
            root.id,
            key,
            event.createdAt,
            workerId,
            'decision',
            event.kind === 'approval.denied' ? 'denied' : 'allowed',
            String(fields.subject ?? fields.description ?? event.kind),
            historical,
          );
        } else if (event.kind === 'timer.due') {
          p.timeline(
            epoch,
            bot.id,
            root.id,
            key,
            event.createdAt,
            null,
            'follow_up',
            'info',
            String(fields.note ?? 'Follow-up'),
            historical,
          );
        }
      }
      return;
    }
    if (source === 'runs') {
      const run = this.db
        .prepare<
          [string, string],
          {
            created_at: string;
            status: string;
            schedule_id: string;
            name: string;
            target_session_id: string | null;
            turn_id: string | null;
          }
        >(
          `
        SELECT r.created_at,r.status,r.schedule_id,s.name,t.id turn_id,r.target_session_id FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id
          LEFT JOIN turns t ON t.id=r.turn_id AND t.session_id=r.target_session_id
        WHERE r.id=? AND s.control_session_id=?`,
        )
        .get(id, bot.sessionId!);
      if (!run) return;
      if (run.turn_id && run.target_session_id === bot.sessionId)
        this.db
          .prepare(
            `INSERT OR IGNORE INTO pa_channel_turn_routes(turn_id,epoch,scope,run_id)
        VALUES(?,?,'background',?)`,
          )
          .run(run.turn_id, epoch, id);
      const envelopes = run.turn_id ? this.history.canonicalTurnEvents(run.turn_id) : [];
      const user = envelopes.find(
        (e) => e.event === 'user_message' && (e.data.scheduled_task as { run_id?: string } | undefined)?.run_id === id,
      );
      const meta = user?.data.scheduled_task as { schedule_name?: string } | undefined;
      const prior = p.row(epoch, 'run:' + id);
      const snapshot = user
        ? String(user.data.text ?? '')
        : prior
          ? this.db
              .prepare<[string], string>('SELECT safe_detail FROM pa_channel_details WHERE entry_id=?')
              .pluck()
              .get(prior.id)
          : '';
      const detail = user
        ? [
            snapshot,
            ...foldTurnMessages(envelopes)
              .filter((m) => m.messageKind === 'assistant')
              .map((m) => m.text),
          ].join('\n\n')
        : snapshot;
      p.background(
        epoch,
        bot.id,
        'run:' + id,
        time(run.created_at),
        {
          category: run.schedule_id === bot.reviewScheduleId ? 'memory_prompt' : 'automation',
          sourceId: id,
          sourceName: 'Sent by the automation',
          title: String(meta?.schedule_name || run.name).slice(0, 512),
          subtitle: run.status,
        },
        detail ?? '',
      );
      return;
    }
    const turn = this.db
      .prepare<
        [string, string],
        { tool_request_id: string | null; status: string }
      >('SELECT tool_request_id,status FROM turns WHERE id=? AND session_id=?')
      .get(id, bot.sessionId!);
    if (!turn) return;
    const fragments = this.history.turnEventEnvelopes(id);
    const envelopes = canonicalizeHistoryEnvelopes(fragments);
    this.importResolvedApprovals(epoch, bot, id, envelopes);
    const user = envelopes.find((e) => e.event === 'user_message' && e.data.scheduled_task);
    const origin = user?.data.scheduled_task as
      | { run_id?: string; schedule_id?: string; schedule_name?: string }
      | undefined;
    if (origin?.run_id) {
      this.project(epoch, bot, 'runs', origin.run_id, historical);
      return;
    }
    const bound = this.db
      .prepare<
        [string, string],
        { scope: string; root_id: string | null }
      >('SELECT scope,root_id FROM pa_channel_turn_routes WHERE epoch=? AND turn_id=?')
      .get(epoch, id);
    const scheduled = this.db
      .prepare('SELECT 1 FROM schedule_runs WHERE turn_id=? AND target_session_id=?')
      .get(id, bot.sessionId);
    const inputs = this.db
      .prepare<unknown[], { source: string; scope: PaChannelRoute['scope'] | null; root_id: string | null }>(
        `
      SELECT DISTINCT e.source,r.scope,r.root_id FROM tool_deliveries d JOIN pa_events e ON e.delivery_id=d.id AND e.bot_id=?
      LEFT JOIN pa_channel_event_routes r ON r.event_id=e.id AND r.epoch=?
      WHERE d.session_id=? AND (d.turn_id=? OR d.request_id=?)`,
      )
      .all(bot.id, epoch, bot.sessionId, id, turn.tool_request_id);
    if (
      !bound &&
      inputs.length &&
      inputs.every((i) => i.scope && i.scope === inputs[0]!.scope && i.root_id === inputs[0]!.root_id)
    ) {
      this.db
        .prepare('INSERT OR IGNORE INTO pa_channel_turn_routes(turn_id,epoch,scope,root_id) VALUES(?,?,?,?)')
        .run(id, epoch, inputs[0]!.scope, inputs[0]!.root_id);
    }
    const explicitBackgroundRoot = this.db
      .prepare<[string, string], string>(
        `SELECT o.root_id FROM pa_background_origins o
         JOIN pa_channel_entries e ON e.id=o.root_id
         WHERE o.turn_id=? AND e.epoch=? AND o.source_key LIKE 'background-bind:%'`,
      )
      .pluck()
      .get(id, epoch);
    if (
      !explicitBackgroundRoot &&
      (bound?.scope === 'background' ||
        scheduled ||
        (inputs.length && inputs.every((i) => i.scope === 'background' || (!i.scope && i.source !== 'user'))))
    ) {
      const connectorEvents = this.db
        .prepare<[string, string, string, string | null], { id: string }>(
          `SELECT DISTINCT e.id
        FROM tool_deliveries d JOIN pa_events e ON e.delivery_id=d.id
        WHERE e.bot_id=? AND e.source='connector' AND d.session_id=? AND (d.turn_id=? OR d.request_id=?) ORDER BY e.id`,
        )
        .all(bot.id, bot.sessionId!, id, turn.tool_request_id);
      if (connectorEvents.length) {
        const first = this.store.getEvent(connectorEvents[0]!.id)!;
        const single = connectorEvents.length === 1;
        const title = single ? String(first.payload.name ?? 'Connector') : 'Connector batch';
        const details = connectorEvents
          .map((event) => this.store.getEvent(event.id)!)
          .map((event) => safeConnectorDetail(event.kind, event.payload.data));
        const output = foldTurnMessages(envelopes)
          .filter((m) => m.messageKind === 'assistant')
          .map((m) => m.text);
        if (output.length)
          p.background(
            epoch,
            bot.id,
            'connector-turn:' + id,
            first.createdAt,
            {
              category: 'connector_event',
              sourceId: id,
              sourceName: title.slice(0, 512),
              title: title.slice(0, 512),
              subtitle: 'Bot response',
            },
            [...details, ...output].join('\n\n'),
          );
      }
      return;
    }
    // A finish Tool records its accepted summary before the producing turn settles.
    // Wait for that identity before publishing ordinary assistant rows.
    if (turn.status === 'running') return;
    if (this.db.prepare('SELECT 1 FROM pa_dm_publications WHERE turn_id=?').get(id)) return;
    const rootId =
      explicitBackgroundRoot ??
      (bound
        ? bound.root_id
        : inputs.length && inputs.every((i) => i.scope === 'thread' && i.root_id === inputs[0]!.root_id)
          ? inputs[0]!.root_id
          : null);
    const dispatch = this.db.prepare<[string,string,string],string>(`SELECT x.event_id FROM tool_deliveries d JOIN pa_events e ON e.delivery_id=d.id
      JOIN pa_dm_dispatches x ON x.event_id=e.id WHERE d.session_id=? AND (d.turn_id=? OR d.request_id=(SELECT tool_request_id FROM turns WHERE id=?)) LIMIT 1`)
      .pluck().get(bot.sessionId!,id,id);
    if (dispatch && !this.store.dispatchAuthorized(dispatch,true)) return;
    const terminalSummaries = new Set(
      this.db
        .prepare<[string, string], string>('SELECT summary FROM pa_channel_terminal_turns WHERE epoch=? AND turn_id=?')
        .pluck()
        .all(epoch, id)
        .map((text) => text.trim()),
    );
    const parts = assistantParts(fragments);
    for (const m of foldTurnMessages(envelopes)) {
      if (m.messageKind === 'assistant' && !terminalSummaries.has(m.text.trim())) {
        const entry = p.assistant(
          epoch,
          'assistant:' + id + ':' + m.messageId,
          parts.get(m.messageId)?.createdAt ?? time(m.updatedAt),
          bot.id,
          rootId,
          m.text,
          historical,
          sessionAttachments(bot.sessionId!, parts.get(m.messageId)?.attachments ?? [], m.text),
        );
        if ((dispatch || explicitBackgroundRoot) && !historical)
          this.db.prepare('INSERT OR IGNORE INTO pa_dm_notifications(entry_id,turn_id) VALUES(?,?)').run(entry, id);
      }
    }
  }
}

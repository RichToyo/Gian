import { createHash } from 'node:crypto';
import type { BotCostDelegates, BotStatusSummary, ConversationOrigin } from '@gian/shared';
import type { NativeRulesReceipt } from '@gian/proxy-protocol';
import type { Db } from '../storage/db.js';
import { continuationSummary } from './cost/continuation.js';
import { prepareFirstPrompt, RULES_VERSION } from './cost/index.js';
import type { PaBot, PaStore } from './store.js';

interface DmScope {
  channelId: string;
  epoch: string;
  generation: number;
}
interface Transition {
  channel_id: string;
  epoch: string;
  generation: number;
  continuation: string;
  pending_prompt: string | null;
  accepted_receipt: string | null;
}

export class BotNativeContext {
  constructor(private db: Db, private store: PaStore) {}

  private scope(sessionId: string) {
    return this.db.prepare<[string], DmScope>(`SELECT l.channel_id channelId,p.epoch,m.generation
      FROM pa_dm_lifetimes l JOIN pa_channel_epochs p USING(bot_id,session_id)
      JOIN pa_bots b ON b.id=l.bot_id AND b.session_id=l.session_id
      JOIN pa_conversation_members m ON m.channel_id=l.channel_id AND m.actor_id=b.id AND m.actor_kind='bot'
      WHERE l.session_id=? AND p.ready=1 AND b.deleted_at IS NULL AND m.active=1`).get(sessionId);
  }

  /** An owner-only DM can retain pre-migration work without an origin.
   * An explicit origin always has to match the current membership. */
  private rows(botId: string, scope: DmScope) {
    const assignments = this.store.listAssignments(botId);
    const foreignJobs = new Set<string>();
    const workers = assignments.filter(a => {
      const origin = this.store.assignmentOrigin(a.id);
      const visible = !origin || (origin.botId === botId && origin.channelId === scope.channelId
        && origin.epoch === scope.epoch && origin.membershipGeneration === scope.generation);
      if (!visible && a.jobId) foreignJobs.add(a.jobId);
      return visible;
    });
    const jobs = this.store.openJobs(botId).filter(j => !foreignJobs.has(j.id));
    const questions = this.store.asks(botId,'open').filter(q => (!q.jobId || !foreignJobs.has(q.jobId))
      && (!q.sessionId || workers.some(w => w.sessionId === q.sessionId)));
    return { jobs, workers, questions, foreignJobs };
  }

  status(botId: string, origin: ConversationOrigin | null): Omit<BotStatusSummary,'mode'> {
    const bot = this.store.getBot(botId);
    const scope = bot?.sessionId && this.scope(bot.sessionId);
    if (!origin || !scope || origin.botId !== botId || origin.channelId !== scope.channelId ||
        origin.epoch !== scope.epoch || origin.membershipGeneration !== scope.generation)
      throw new Error('Scoped status unavailable');
    const { jobs, workers, questions } = this.rows(botId,scope);
    const awaiting = new Set(this.store.workersAwaitingReply(botId).map(w => w.id));
    const blockers: BotStatusSummary['blockers'] = questions.map(q => ({
      taskId: q.jobId ?? q.id, assignmentId: workers.find(w => w.sessionId === q.sessionId)?.id ?? null,
      text: q.question, progressAt: q.createdAt,
    }));
    const pending = this.db.prepare<[string],{id:string; root_id:string|null; body:string; at:number}>(`SELECT id,root_id,body,created_at at
      FROM pa_dm_messages WHERE epoch=? AND kind='question' AND json_extract(body,'$.target.type')='approval'
      AND json_extract(body,'$.resolution') IS NULL ORDER BY seq`).all(scope.epoch);
    for (const card of pending) {
      const data = JSON.parse(card.body);
      const worker = workers.find(w => w.sessionId === data.target.sessionId);
      blockers.push({ taskId: worker?.jobId ?? card.id, assignmentId: worker?.id ?? null, text: data.text, progressAt: card.at });
    }
    for (const job of jobs.filter(j => j.status === 'waiting' && !blockers.some(b => b.taskId === j.id))) {
      blockers.push({ taskId:job.id, assignmentId:null, text:job.title, progressAt:job.updatedAt });
    }
    for (const w of workers) {
      const latest = this.latestEvent(botId,w.id);
      if (!awaiting.has(w.id) && w.status !== 'failed' && w.status !== 'unknown' &&
          !(w.status === 'active' && latest?.kind === 'worker.stalled')) continue;
      blockers.push({ taskId:w.jobId ?? w.id, assignmentId:w.id,
        text:latest?.text || w.title, progressAt: latest?.at ?? w.updatedAt });
    }
    return { counts:{ openTasks:jobs.length, activeWorkers:workers.filter(w=>w.status==='active').length,
      openQuestions:questions.length, pendingDecisions:pending.length, blockers:blockers.length }, blockers, overflowCount:0 };
  }

  private latestEvent(botId:string, assignmentId:string) {
    return this.db.prepare<[string,string],{id:string;text:string|null;kind:string;at:number}>(`SELECT id,kind,created_at at,
      coalesce(json_extract(payload,'$.report'),json_extract(payload,'$.note'),json_extract(payload,'$.description')) text
      FROM pa_events WHERE bot_id=? AND source='worker' AND json_extract(payload,'$.assignmentId')=?
      ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(botId,assignmentId);
  }

  /** Called in the same write transaction as the native ID change. */
  capture(sessionId: string, nativeId: string) {
    const bot = this.store.getBotBySession(sessionId);
    const scope = bot && this.scope(sessionId);
    if (!bot || !scope || this.db.prepare('SELECT 1 FROM pa_native_transitions WHERE session_id=? AND native_id=?').get(sessionId,nativeId)) return;
    const { jobs, workers, questions, foreignJobs } = this.rows(bot.id,scope);
    const decisions = this.db.prepare<[string],{id:string;text:string}>(`SELECT id,json_extract(body,'$.text') text
      FROM pa_dm_messages WHERE epoch=? AND kind='question' AND json_extract(body,'$.target.type')='approval'
      AND json_extract(body,'$.resolution') IS NULL ORDER BY seq`).all(scope.epoch);
    for (const ask of this.store.asks(bot.id,'answered').reverse().slice(0,20)) {
      if (ask.jobId && foreignJobs.has(ask.jobId)) continue;
      if (ask.sessionId && !workers.some(w => w.sessionId === ask.sessionId)) continue;
      const answer = this.store.findEvent(bot.id,'user','ask:'+ask.id);
      decisions.push({id:ask.id,text:JSON.stringify({optionId:answer?.payload.optionId,answer:ask.answer})});
    }
    const summary = continuationSummary({
      work:jobs.map(j=>({id:j.id,text:j.title+' ('+j.status+') '+j.goal})),
      questions:questions.map(q=>({id:q.id,text:q.question})), decisions,
      locks:workers.filter(w=>w.status==='active').map(w=>({id:w.id,text:JSON.stringify({agent:w.agentId,model:w.modelId,effort:w.effort})})),
      deadlines:this.store.timers(bot.id).filter(t=>t.status==='scheduled' && (!t.jobId || !foreignJobs.has(t.jobId)))
        .map(t=>({id:t.id,text:new Date(t.dueAt).toISOString()+' '+t.note})),
      evidence:workers.flatMap(w=>{
        const event = this.store.liveAssignmentOrigin(w.id) && this.latestEvent(bot.id,w.id);
        return event ? [{id:event.id,text:event.text ?? w.title}] : [];
      }),
    });
    this.db.prepare(`INSERT INTO pa_native_transitions(session_id,native_id,channel_id,epoch,generation,continuation)
      VALUES(?,?,?,?,?,?)`).run(sessionId,nativeId,scope.channelId,scope.epoch,scope.generation,summary);
  }

  needsRotation(sessionId: string, nativeId: string) {
    const scope = this.scope(sessionId);
    if (!scope) return false;
    const row = this.db.prepare<[string,string],Transition>(
      'SELECT * FROM pa_native_transitions WHERE session_id=? AND native_id=?',
    ).get(sessionId,nativeId);
    const version = this.db.prepare<[string,string],string>(
      'SELECT rules_version FROM pa_native_seed_receipts WHERE session_id=? AND native_id=?',
    ).pluck().get(sessionId,nativeId);
    return Boolean((version && version !== RULES_VERSION) || (row && (row.channel_id !== scope.channelId ||
      row.epoch !== scope.epoch || row.generation !== scope.generation)));
  }

  prepare(bot: PaBot, sessionId:string, nativeId:string, cost:BotCostDelegates, memory:()=>string) {
    return this.db.transaction(() => {
      const scope = this.scope(sessionId);
      if (!scope || bot.pausedAt) throw new Error('Private bot seed unavailable');
      this.capture(sessionId,nativeId);
      const transition = this.db.prepare<[string,string],Transition>('SELECT * FROM pa_native_transitions WHERE session_id=? AND native_id=?')
        .get(sessionId,nativeId)!;
      if (transition.channel_id !== scope.channelId || transition.epoch !== scope.epoch || transition.generation !== scope.generation)
        throw new Error('Conversation scope changed: rotate before dispatch');
      const dm = { kind:'dm' as const, channelId:scope.channelId };
      const receipt:NativeRulesReceipt|null = transition.accepted_receipt ? JSON.parse(transition.accepted_receipt) : null;
      // Derive the canonical receipt before loading any private context. A
      // pending row already contains the exact prefix of the previous attempt.
      const first = prepareFirstPrompt(nativeId,RULES_VERSION,dm,receipt,()=>'');
      if (!first) return null;
      const old = this.db.prepare<[string,string],{seed_key:string;rules_version:string}>(
        'SELECT seed_key,rules_version FROM pa_native_seed_receipts WHERE session_id=? AND native_id=?').get(sessionId,nativeId);
      const accept = () => this.db.transaction(() => {
        const current = this.scope(sessionId);
        if (!current || current.channelId !== scope.channelId || current.epoch !== scope.epoch || current.generation !== scope.generation)
          throw new Error('Conversation scope changed before acceptance');
        this.db.prepare(`UPDATE pa_native_transitions SET accepted_receipt=?,pending_prompt=NULL
          WHERE session_id=? AND native_id=?`).run(JSON.stringify(first.receipt),sessionId,nativeId);
        this.db.prepare(`INSERT INTO pa_native_seed_receipts VALUES(?,?,?,?) ON CONFLICT(session_id,native_id)
          DO UPDATE SET rules_version=excluded.rules_version,seed_key=excluded.seed_key`).run(sessionId,nativeId,RULES_VERSION,first.receipt.seedKey);
        // A late provider receipt can only bind the native it acknowledged.
        if (this.db.prepare('SELECT 1 FROM sessions WHERE id=? AND native_session_id=?').get(sessionId,nativeId)) {
          const currentBot = this.store.requireBot(bot.id);
          if (currentBot.nativeSessionSeen !== nativeId) this.store.setNativeSeen(bot.id,nativeId);
          if (currentBot.rotateReason && currentBot.rotateFromNative !== nativeId) this.store.clearRotation(bot.id);
        }
      }).immediate();
      if (old) {
        const oldKey=createHash('sha256').update(JSON.stringify([nativeId,RULES_VERSION,dm.channelId,cost.rulesPrefix(RULES_VERSION)])).digest('hex');
        if (old.rules_version!==RULES_VERSION || (old.seed_key!==oldKey && old.seed_key!==first.receipt.seedKey))
          throw new Error('Changed bot rules require rotation');
        accept();
        return null;
      }
      const text = transition.pending_prompt ?? [cost.rulesPrefix(RULES_VERSION), cost.sessionStartSeed({
        nativeId, rulesVersion:RULES_VERSION, scope:{...dm,continuation:transition.continuation,privateMemory:memory()},
      })].filter(Boolean).join('\n\n');
      if (transition.pending_prompt === null) this.db.prepare('UPDATE pa_native_transitions SET pending_prompt=? WHERE session_id=? AND native_id=?')
        .run(text,sessionId,nativeId);
      return { text, accepted:accept };
    }).immediate();
  }
}

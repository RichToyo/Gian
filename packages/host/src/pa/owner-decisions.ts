import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { conversationLocalMethods, routeConversationDecisionAnswer, type ConversationEntryTarget } from '@gian/shared';
import type { questionSchema } from '@gian/shared/bot-channel';
import type { z } from 'zod';
import type { Db } from '../storage/db.js';
import { ChannelError } from './channel-reader.js';
import { ChannelProjection } from './channel-projection.js';
import type { PaEngine } from './engine.js';
import type { PaStore } from './store.js';

type Request = z.infer<typeof conversationLocalMethods.answerDecision.params>;
type Receipt = z.infer<typeof conversationLocalMethods.answerDecision.result>;
type Row = { id:string; epoch:string; root_id:string|null; body:string; channel_id:string; bot_id:string; assignment_id:string|null };
const unavailable = () => new ChannelError(409,'Decision occurrence unavailable');

export class OwnerDecisions {
  private inFlight = new Map<string,{ hash:string; work:Promise<Receipt> }>();
  constructor(private db:Db, private store:PaStore, private engine:PaEngine, private enabled:()=>boolean) {}

  private lookup(id:string) {
    if (!this.enabled()) return;
    const row = this.db.prepare<[string],Row>(`SELECT e.*,l.channel_id,p.bot_id,s.assignment_id
      FROM pa_dm_messages e JOIN pa_decision_scope s ON s.entry_id=e.id
      JOIN pa_channel_epochs p ON p.epoch=e.epoch AND p.ready=1
      JOIN pa_bots b ON b.id=p.bot_id AND b.session_id=p.session_id AND b.deleted_at IS NULL
      JOIN pa_dm_lifetimes l USING(bot_id,session_id)
      JOIN pa_conversation_members o ON o.channel_id=l.channel_id AND o.actor_kind='owner' AND o.actor_id='owner-local'
        AND o.active=1 AND o.generation=s.owner_generation
      JOIN pa_conversation_members m ON m.channel_id=l.channel_id AND m.actor_kind='bot' AND m.actor_id=p.bot_id
        AND m.active=1 AND m.generation=s.bot_generation WHERE e.id=? AND e.kind='question'`).get(id);
    if (!row) return;
    const body = JSON.parse(row.body) as z.infer<typeof questionSchema> & { workerTurnId?:string; workerName?:string };
    const target:ConversationEntryTarget = {kind:'channel_entry',channelId:row.channel_id,epoch:row.epoch,rootId:row.root_id ?? id,entryId:id};
    const ask = body.target.type==='ask' ? this.store.getAsk(body.target.askId) : null;
    const session = body.target.type==='approval' ? body.target.sessionId : ask?.sessionId;
    const bot = this.store.requireBot(row.bot_id);
    const assignment = row.assignment_id && this.store.getAssignment(row.assignment_id);
    if (session && session!==bot.sessionId) {
      if (!assignment || assignment.botId!==bot.id || assignment.sessionId!==session || (ask?.jobId && ask.jobId!==assignment.jobId)) return;
      if (!this.db.prepare('SELECT 1 FROM pa_authorized_task_assignments WHERE id=?').get(assignment.id)) return;
      const origin = this.store.liveAssignmentOrigin(assignment.id);
      if (!origin || origin.channelId!==target.channelId || origin.epoch!==target.epoch || origin.rootId!==target.rootId) return;
    }
    return {row,body,target,bot,ask,assignment};
  }

  card(id:string) {
    const item = this.lookup(id);
    if (!item) return;
    const {body,ask,assignment,bot} = item;
    if (!body.response || body.resolution!==null) return;
    if (assignment && assignment.status!=='active') return;
    if (body.target.type==='ask') {
      if (ask?.botId!==bot.id || ask.status!=='open') return;
      if (ask.sessionId && ask.interactionId) {
        const live=this.engine.interactions(bot.id).find(i=>i.sessionId===ask.sessionId && i.id===ask.interactionId);
        if (!assignment || !live?.turnId || !this.db.prepare(`SELECT 1 FROM tool_deliveries d JOIN turns t
          ON t.session_id=d.session_id AND (t.id=d.turn_id OR t.tool_request_id=d.request_id)
          WHERE d.id=? AND t.id=? AND t.session_id=?`).get(assignment.deliveryId,live.turnId,ask.sessionId)) return;
      }
    } else {
      const backing=body.target;
      const live=this.engine.interactions(bot.id).find(i=>i.id===backing.interactionId && i.sessionId===backing.sessionId);
      if (!body.workerTurnId || live?.turnId!==body.workerTurnId || !isDeepStrictEqual(live.response,body.response)) return;
    }
    return {occurrenceId:id,target:item.target,response:body.response,...(body.workerName ? {workerName:body.workerName} : {})};
  }

  forTask(botId:string,jobId:string) {
    const ids = this.db.prepare<[string,string,string],string>(`SELECT e.id FROM pa_dm_messages e JOIN pa_channel_epochs p USING(epoch)
      JOIN pa_decision_scope s ON e.id=s.entry_id LEFT JOIN pa_assignments a ON a.id=s.assignment_id
      LEFT JOIN pa_asks q ON q.id=json_extract(e.body,'$.target.askId')
      WHERE p.bot_id=? AND (a.job_id=? OR q.job_id=?) AND json_extract(e.body,'$.resolution') IS NULL ORDER BY e.seq`).pluck().all(botId,jobId,jobId);
    for (const id of ids) {const card=this.card(id); if (card) return card;}
  }

  answer(req:Request) {
    const {params:p,idempotency_key:key}=req;
    const hash=createHash('sha256').update(JSON.stringify([p.occurrenceId,p.target.channelId,p.target.epoch,p.target.rootId,
      p.target.entryId,p.optionId,Object.entries(p.inputs).sort(([a],[b])=>a<b?-1:a>b?1:0)])).digest('hex');
    const item=this.lookup(p.occurrenceId);
    if (!item || !isDeepStrictEqual(item.target,p.target)) throw unavailable();
    const prior=this.db.prepare<[string],{payload_hash:string;receipt:string|null;response_id:string|null}>(
      "SELECT payload_hash,receipt,response_id FROM pa_decision_answers WHERE viewer='owner-local' AND request_key=?").get(key);
    if (prior && prior.payload_hash!==hash) throw new ChannelError(409,'Decision idempotency key conflict');
    if (prior?.receipt) return conversationLocalMethods.answerDecision.result.parse(JSON.parse(prior.receipt));
    const running=this.inFlight.get(key);
    if (running) {
      if (running.hash!==hash) throw unavailable();
      return running.work;
    }
    const finish=()=>{
      const revision=this.db.prepare<[string],number>('SELECT revision FROM pa_channel_entries WHERE id=?').pluck().get(p.occurrenceId);
      const receipt=conversationLocalMethods.answerDecision.result.parse({occurrenceId:p.occurrenceId,target:item.target,answered:true,revision});
      this.db.prepare("UPDATE pa_decision_answers SET receipt=? WHERE viewer='owner-local' AND request_key=?").run(JSON.stringify(receipt),key);
      return receipt;
    };
    const backing=item.body.target;
    if (prior?.response_id && backing.type==='approval' && item.body.workerTurnId && this.db.prepare(`
      SELECT 1 FROM proxy_interactions WHERE session_id=? AND interaction_id=? AND turn_id=? AND response_id=?
      AND resolved_at IS NOT NULL`).get(backing.sessionId,backing.interactionId,item.body.workerTurnId,prior.response_id)) {
      return this.db.transaction(()=>{
        new ChannelProjection(this.db).approval(item.row.epoch,item.bot.id,backing.sessionId,backing.interactionId,
          Date.now(),null,null,p.optionId,item.body.workerTurnId);
        return finish();
      }).immediate();
    }
    const card=this.card(p.occurrenceId);
    if (!card) throw unavailable();
    let action;
    try { action=routeConversationDecisionAnswer(req,{...card,backing:item.body.target}); }
    catch {throw new ChannelError(400,'Invalid decision answer');}
    const reserve=()=>{
      const responseId=prior?.response_id ?? randomUUID();
      this.db.prepare("INSERT OR IGNORE INTO pa_decision_answers(viewer,request_key,entry_id,payload_hash,response_id) VALUES('owner-local',?,?,?,?)")
        .run(key,p.occurrenceId,hash,responseId);
      if (!this.db.prepare("SELECT 1 FROM pa_decision_answers WHERE viewer='owner-local' AND request_key=? AND entry_id=? AND payload_hash=?")
        .get(key,p.occurrenceId,hash)) throw unavailable();
      return responseId;
    };
    if (action.type==='ask') {
      const {askId,optionId}=action;
      return this.db.transaction(()=>{
        reserve();
        this.engine.answerAskOption(item.bot.id,askId,optionId);
        return finish();
      }).immediate();
    }
    const {sessionId,interactionId,decision,answers,nativeOptionId}=action;
    const work=this.engine.submitOwnerApproval(sessionId,interactionId,item.body.workerTurnId!,decision,answers,nativeOptionId,reserve)
      .then(()=>this.db.transaction(()=>{
        new ChannelProjection(this.db).approval(item.row.epoch,item.bot.id,sessionId,interactionId,Date.now(),null,null,
          nativeOptionId ?? decision,item.body.workerTurnId);
        return finish();
      }).immediate()).finally(()=>this.inFlight.delete(key));
    this.inFlight.set(key,{hash,work});
    return work;
  }
}

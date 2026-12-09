import { createHmac } from 'node:crypto';
import { taskActivityPageSchema, type TaskActivityPage } from '@gian/shared';
import type { Db } from '../storage/db.js';
import { ChannelError } from './channel-reader.js';

const visible = ` FROM pa_task_activity e JOIN pa_authorized_task_assignments a ON a.id=e.assignment_id
  AND a.session_id=e.worker_session AND a.bot_id=e.bot_id AND a.job_id=e.job_id
  WHERE e.bot_id=? AND e.job_id=?`;
type Entry = TaskActivityPage['items'][number];

export class TaskActivity {
  constructor(private db:Db, private secret:Buffer, private enabled:()=>boolean) {}

  page(botId:string, taskId:string, limit=32, cursor?:string):TaskActivityPage {
    return this.db.transaction(()=>{
      const task=this.enabled() && this.db.prepare<[string,string],{name:string;epoch:string;ownerGeneration:number;botGeneration:number}>(`
        SELECT b.name,p.epoch,o.generation ownerGeneration,m.generation botGeneration FROM pa_jobs j JOIN pa_bots b ON b.id=j.bot_id
        JOIN pa_dm_lifetimes l ON l.bot_id=b.id AND l.session_id=b.session_id JOIN pa_channel_epochs p ON p.bot_id=l.bot_id AND p.session_id=l.session_id
        JOIN pa_conversation_members o ON o.channel_id=l.channel_id AND o.actor_kind='owner' AND o.actor_id='owner-local' AND o.active=1
        JOIN pa_conversation_members m ON m.channel_id=l.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id AND m.active=1
        WHERE b.id=? AND j.id=? AND b.deleted_at IS NULL AND p.ready=1`).get(botId,taskId);
      if (!task) throw new ChannelError(404,'Task unavailable');
      // The positional cursor expires on new activity and on a change in which
      // assignments the owner can see, even when the last sequence is unchanged.
      const revision=this.db.prepare<[string,string],number>('SELECT coalesce(max(e.seq),0)'+visible).pluck().get(botId,taskId)!;
      const scope=this.db.prepare<[string,string],string>(`SELECT group_concat(id,',') FROM
        (SELECT id FROM pa_authorized_task_assignments WHERE bot_id=? AND job_id=? ORDER BY id)`).pluck().get(botId,taskId);
      const sign=(seq:number)=>createHmac('sha256',this.secret)
        .update(JSON.stringify(['taskActivity','owner-local',botId,taskId,task.epoch,task.ownerGeneration,task.botGeneration,scope,revision,seq]))
        .digest('base64url');
      let after=0;
      if (cursor!==undefined) {
        const [position]=cursor.split('.');
        after=Number(position);
        if (!Number.isSafeInteger(after) || after<1 || cursor!==after+'.'+sign(after)) throw new ChannelError(409,'Task activity cursor expired');
      }
      const rows=this.db.prepare<[string,string,number,number],{
        seq:number;id:string;at:number;assignmentId:string;workerSessionId:string;title:string;speaker:'bot'|'worker';tone:Entry['tone'];text:string
      }>(`SELECT e.seq,e.id,e.at,e.assignment_id assignmentId,e.worker_session workerSessionId,a.title,e.speaker,e.tone,e.text`
        +visible+' AND e.seq>? ORDER BY e.seq LIMIT ?').all(botId,taskId,after,limit+1);
      const items=rows.slice(0,limit).map(({speaker,title,text,...entry})=>({...entry,text:text.slice(0,8192),from:{
        kind:speaker,id:speaker==='bot'?botId:entry.workerSessionId,name:(speaker==='bot'?task.name:title).slice(0,512),
      }}));
      const last=items.at(-1);
      return taskActivityPageSchema.parse({botId,taskId,revision,items,nextCursor:last && rows.length>limit ? last.seq+'.'+sign(last.seq) : null});
    })();
  }
}

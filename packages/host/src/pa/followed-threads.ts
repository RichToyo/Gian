import { ownerDmRows } from './dm-reader.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { followedThreadsPageSchema, type FollowedThread } from '@gian/shared';
import type { Db } from '../storage/db.js';
import { ChannelError } from './channel-reader.js';

interface FollowScope { channelId:string; botId:string; epoch:string; title:string; revision:number }
interface Position { at:number; channel:string; root:string }

export class FollowedThreads {
  constructor(private readonly db:Db, private readonly secret:Buffer) {}

  private snapshot(viewer:string, allowed?:ReadonlySet<string>) {
    const scopes = this.db.prepare<unknown[],FollowScope>(`${ownerDmRows}
      ${allowed ? 'AND b.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY d.channel_id`)
      .all(...(allowed ? [JSON.stringify([...allowed])] : []));
    const fingerprint = createHash('sha256').update(JSON.stringify(scopes)).digest('hex');
    const revision = this.db.prepare<[string,string],number>(`INSERT INTO pa_follow_revisions VALUES(?,?,1)
      ON CONFLICT(viewer) DO UPDATE SET revision=revision+(fingerprint IS NOT excluded.fingerprint),fingerprint=excluded.fingerprint
      RETURNING revision`).pluck().get(viewer,fingerprint)!;
    return {scopes,revision};
  }

  revision(viewer:string,allowed?:ReadonlySet<string>) { return this.snapshot(viewer,allowed).revision; }

  private mac(payload:string) {
    return createHmac('sha256',this.secret).update('followed:').update(payload).digest('base64url');
  }

  private cursor(viewer:string, revision:number, value?:string):Position|null {
    if (!value) return null;
    const [data,sig,extra] = value.split('.');
    if (!data || !sig || extra!==undefined) throw new ChannelError(400,'Invalid followed cursor');
    const expected = this.mac(data);
    if (Buffer.byteLength(sig)!==expected.length || !timingSafeEqual(Buffer.from(expected),Buffer.from(sig)))
      throw new ChannelError(400,'Invalid followed cursor');
    const [actor,rev,position] = JSON.parse(Buffer.from(data,'base64url').toString());
    if (actor!==viewer || rev!==revision) throw new ChannelError(409,'Followed threads changed');
    return position;
  }

  page(viewer:string, limit:number, cursor?:string, allowed?:ReadonlySet<string>) {
    return this.db.transaction(() => {
      const {scopes,revision} = this.snapshot(viewer,allowed);
      const seek = this.cursor(viewer,revision,cursor);
      const visible = new Map(scopes.map(s=>[s.epoch,s]));
      const context = JSON.stringify(scopes.map(s=>s.epoch));
      const base = `FROM pa_dm_follows f JOIN pa_channel_entries r ON r.id=f.root_id
        WHERE r.epoch IN (SELECT value FROM json_each(?)) AND f.following=1`;
      const unreadThreadCount = this.db.prepare<[string],number>(`SELECT count(*) ${base}
        AND EXISTS(SELECT 1 FROM pa_dm_unread u WHERE u.root_id=r.id)`).pluck().get(context)!;
      type Row = { id:string; epoch:string; seq:number; at:number; body:string; channel:string; last:number; reason:FollowedThread['followedReason'] };
      const rows = this.db.prepare<unknown[],Row>(`SELECT * FROM (
        SELECT r.id,r.epoch,r.seq,r.created_at at,r.body,f.reason,coalesce((SELECT max(created_at) FROM pa_dm_messages m
          WHERE m.root_id=r.id),r.created_at) last,(SELECT d.channel_id FROM pa_dm_lifetimes d JOIN pa_channel_epochs p
          USING(bot_id,session_id) WHERE p.epoch=r.epoch) channel ${base})
        ${seek ? 'WHERE last<? OR (last=? AND (channel,id)>(?,?))' : ''} ORDER BY last DESC,channel,id LIMIT ?`)
        .all(context,...(seek ? [seek.at,seek.at,seek.channel,seek.root] : []),limit+1);
      const items = rows.slice(0,limit).map(row => {
        const scope = visible.get(row.epoch)!;
        const author = (kind:string) => kind==='owner' ? {kind:'owner',id:'owner-local',name:'You'} : {kind:'bot',id:scope.botId,name:scope.title};
        const body = JSON.parse(row.body);
        const latest = this.db.prepare<[string],{id:string;at:number;body:string}>(`SELECT id,created_at at,body FROM pa_dm_messages
          WHERE root_id=? ORDER BY created_at DESC,seq DESC LIMIT 1`).get(row.id);
        const replyCount = this.db.prepare<[string],number>('SELECT count(*) FROM pa_dm_messages WHERE root_id=?').pluck().get(row.id)!;
        const unreadReplyCount = this.db.prepare<[string],number>('SELECT count(*) FROM pa_dm_unread WHERE root_id=?').pluck().get(row.id)!;
        const last = latest && JSON.parse(latest.body);
        return {channelId:scope.channelId,epoch:scope.epoch,channelKind:'dm',channelTitle:scope.title,lastActivityAt:row.last,followedReason:row.reason,
          root:{id:row.id,seq:row.seq,kind:'post',createdAt:row.at,author:author(body.author),text:body.text.slice(0,512),
            summary:{replyCount,unreadReplyCount,hasUnreadReplies:unreadReplyCount>0,
              latestReply:latest ? {id:latest.id,at:latest.at,author:author(last.author),excerpt:last.text.slice(0,512)} : null}}};
      });
      const last = items.at(-1);
      const data = last && rows.length>limit ? Buffer.from(JSON.stringify([viewer,revision,
        {at:last.lastActivityAt,channel:last.channelId,root:last.root.id}])).toString('base64url') : null;
      return followedThreadsPageSchema.parse({revision,unreadThreadCount,items,nextCursor:data && data+'.'+this.mac(data)});
    }).immediate();
  }

  set(key:string,p:{channelId:string;epoch:string;rootId:string;following:boolean}) {
    return this.db.transaction(() => {
      const scope = this.snapshot('owner').scopes.find(s=>s.channelId===p.channelId && s.epoch===p.epoch);
      if (!scope || !this.db.prepare('SELECT 1 FROM pa_dm_messages WHERE epoch=? AND id=? AND root_id IS NULL').get(p.epoch,p.rootId))
        throw new ChannelError(404,'Followed thread unavailable');
      const params = JSON.stringify([p.channelId,p.epoch,p.rootId,p.following]);
      const old = this.db.prepare<[string],{params:string;receipt:string}>('SELECT params,receipt FROM pa_follow_receipts WHERE request_key=?').get(key);
      if (old) {
        if (old.params!==params) throw new ChannelError(409,'Conflicting follow key');
        return JSON.parse(old.receipt) as typeof p & {revision:number};
      }
      const update = this.db.prepare(`INSERT INTO pa_dm_follows VALUES(?,'manual',?) ON CONFLICT(root_id) DO UPDATE
        SET following=excluded.following WHERE following IS NOT excluded.following`).run(p.rootId,Number(p.following));
      if (update.changes) this.db.prepare('UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=?').run(p.epoch);
      const receipt = {...p,revision:this.revision('owner')};
      this.db.prepare('INSERT INTO pa_follow_receipts VALUES(?,?,?)').run(key,params,JSON.stringify(receipt));
      return receipt;
    }).immediate();
  }
}

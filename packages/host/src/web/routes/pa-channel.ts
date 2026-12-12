import type { Context, Hono } from 'hono';
import { conversationLocalMethods, groupRoutes, groupOperationSchemas, groupOperationResults } from '@gian/shared';
import { z, ZodError } from 'zod';
import {
  entriesQuerySchema,
  locateQuerySchema,
  pageQuerySchema,
  reactionEmojiSchema,
  readRequestSchema,
  retryRequestSchema,
  threadReplyRequestSchema,
} from '@gian/shared/bot-channel';
import { ChannelError } from '../../pa/channel-reader.js';
import { ChannelService, localViewer } from '../../pa/channel-service.js';
import { FALLBACK_ATTACHMENT_MIME, MAX_ATTACHMENT_BYTES } from '../../storage/attachments.js';

export type OwnerGroupOperations = Partial<Record<keyof typeof groupRoutes,(body:unknown)=>unknown>>;
export function registerChannelRoutes(app: Hono, service: ChannelService, ownerGroupOperations?:OwnerGroupOperations) {
  const prefix = '/api/pa/bots/:id';
  const handle = (fn: (c: Context, id: string, epoch: string) => unknown) => async (c: Context) => {
    try {
      const id = c.req.param('id')!;
      return c.json((await fn(c, id, service.epoch(id))) as object);
    } catch (error) {
      if (error instanceof ChannelError) return c.json({ error: error.message }, error.status);
      if (error instanceof ZodError || error instanceof SyntaxError)
        return c.json({ error: 'Invalid channel request' }, 400);
      if (error instanceof Error && /idempotency key/.test(error.message)) return c.json({ error: error.message }, 409);
      throw error;
    }
  };
  const local = (fn: (c: Context) => unknown) => async (c: Context) => {
    try { return c.json(await fn(c) as object); }
    catch (error) {
      if (error instanceof ChannelError) return c.json({ error: error.message }, error.status);
      if (error instanceof ZodError || error instanceof SyntaxError) return c.json({ error: 'Invalid conversation request' }, 400);
      if (error instanceof Error && /idempotency key/.test(error.message)) return c.json({ error: error.message }, 409);
      throw error;
    }
  };
  const query = (c: Context) => ({ ...c.req.query(), ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}) });
  app.post('/api/pa/decisions/:occurrenceId/answer',local(async c => {
    const body=await c.req.json();
    const request=conversationLocalMethods.answerDecision.params.parse({...body,params:{...body?.params,occurrenceId:c.req.param('occurrenceId')}});
    return service.answerDecision(request);
  }));
  app.get('/api/pa/bots/:botId/tasks',local(c => {
    const p = conversationLocalMethods.tasks.params.parse({...query(c),...c.req.param()});
    return service.taskProjections(p.botId,p.cursor);
  }));
  app.get('/api/pa/bots/:botId/tasks/:taskId/activity',local(c => {
    const p=conversationLocalMethods.taskActivity.params.parse({...query(c),...c.req.param()});
    return service.taskActivity.page(p.botId,p.taskId,p.limit,p.cursor);
  }));
  app.get('/api/pa/bots/:botId/tasks/:taskId/projection',local(c => {
    const p = conversationLocalMethods.task.params.parse(c.req.param());
    return service.taskProjection(p.botId,p.taskId);
  }));
  for (const key of Object.keys(ownerGroupOperations ?? {}) as (keyof typeof groupRoutes)[]) {
    const handler = ownerGroupOperations?.[key];
    if (!handler) continue;
    const [verb,path] = groupRoutes[key].split(' ');
    app.on(verb!,path!,local(async c => {
      const body = verb==='GET' ? {} : await c.req.json();
      const input = groupOperationSchemas[key].parse({...body,...c.req.query(),...c.req.param()});
      return groupOperationResults[key].parse(await handler(input));
    }));
  }
  app.get('/api/pa/followed-threads',local(c => {
    const p = conversationLocalMethods.followedThreads.params.parse(query(c));
    return service.followed.page('owner',p.limit ?? 50,p.cursor,service.anyAvailable() ? undefined : new Set());
  }));
  app.put('/api/pa/followed-threads',local(async c => {
    const {params,idempotency_key} = conversationLocalMethods.setFollowing.params.parse(await c.req.json());
    if (service.isGroupChannel(params.channelId)) {
      return service.followed.set(idempotency_key, params);
    }
    const bot = service.dm(params.channelId).botId;
    service.epoch(bot);
    const receipt = service.followed.set(idempotency_key,params);
    service.changed(bot);
    return receipt;
  }));
  const channels = '/api/pa/channels';
  app.get(channels, local(c => {
    const p = conversationLocalMethods.list.params.parse(query(c));
    return service.listConversations(p.cursor,p.limit);
  }));
  for (const [op, suffix] of [['history','history'],['thread','threads/:rootId']] as const) {
    app.get(channels + '/:channelId/' + suffix, local(c => {
      const p = conversationLocalMethods[op].params.parse({ ...query(c), ...c.req.param() });
      return service.readConversationPage(p.channelId, c.req.param('rootId') ?? null, p);
    }));
  }
  app.post(channels + '/:channelId/messages', local(async c => {
    const p = conversationLocalMethods.send.params.parse({ ...await c.req.json(), channelId: c.req.param('channelId') });
    return service.sendConversation(p);
  }));
  const channelRetrySchema = z.object({ clientKey: z.string().trim().min(1).max(128) });
  app.post(channels + '/:channelId/messages/:entryId/retry', local(async c => {
    const body = channelRetrySchema.parse(await c.req.json());
    return service.retryConversationEntry(c.req.param('channelId')!, c.req.param('entryId')!, body.clientKey);
  }));
  app.post(channels + '/:channelId/attachments', async c => {
    try {
      const channelId = c.req.param('channelId')!;
      const body = await c.req.parseBody();
      const file = body['file'];
      if (!(file instanceof File)) return c.json({ error: 'file field required' }, 400);
      if (file.size > MAX_ATTACHMENT_BYTES) {
        return c.json({ error: `file too large: ${file.size} bytes` }, 413);
      }
      const mime = file.type.trim() || FALLBACK_ATTACHMENT_MIME;
      const stored = await service.storeGroupAttachment(channelId, {
        bytes: Buffer.from(await file.arrayBuffer()),
        mime,
        name: file.name || 'attachment',
      });
      return c.json(stored, 201);
    } catch (error) {
      if (error instanceof ChannelError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  const serveAttachment = (scope: (c: Context) => { channelId: string } | { botId: string }) => async (c: Context) => {
    try {
      const file = await service.readEntryAttachment(scope(c), c.req.param('entryId')!, c.req.param('ref')!);
      return c.body(new Uint8Array(file.bytes), 200, {
        'content-type': file.mime,
        'cache-control': file.cacheControl,
        'x-content-type-options': 'nosniff',
        ...(file.download ? { 'content-disposition': 'attachment' } : {}),
      });
    } catch (error) {
      if (error instanceof ChannelError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  };
  app.get(
    channels + '/:channelId/entries/:entryId/attachments/:ref',
    serveAttachment(c => ({ channelId: c.req.param('channelId')! })),
  );
  app.get(
    prefix + '/entries/:entryId/attachments/:ref',
    serveAttachment(c => ({ botId: c.req.param('id')! })),
  );
  app.put(channels + '/:channelId/reads', local(async c => {
    const p = conversationLocalMethods.acknowledge.params.parse({ ...await c.req.json(), channelId: c.req.param('channelId') });
    return service.acknowledgeAnyConversation(p.channelId,p.epoch,p.rootId,p.visibleFence,p.throughSeq);
  }));
  for (const method of ['put', 'delete'] as const) {
    app[method](
      channels + '/:channelId/entries/:entryId/reactions/:emoji',
      local(c =>
        service.channelReaction(
          c.req.param('channelId')!,
          c.req.param('entryId')!,
          { actorId: localViewer, emoji: reactionEmojiSchema.parse(c.req.param('emoji')) },
          method === 'put',
        ),
      ),
    );
  }
  // Before the page routes: a Find match's row in the channel or a thread.
  app.get(
    prefix + '/channel/locate',
    handle((c, _id, epoch) => {
      const { turnId, messageId } = locateQuerySchema.parse(c.req.query());
      return service.locate(epoch, turnId, messageId);
    }),
  );
  for (const [suffix, scope] of [
    ['channel', 'channel'],
    ['threads/:root', 'thread'],
    ['background', 'background'],
  ] as const) {
    app.get(
      prefix + '/' + suffix,
      handle((c, _id, epoch) => {
        const q = c.req.query();
        return service.page(
          epoch,
          localViewer,
          scope,
          c.req.param('root') ?? null,
          pageQuerySchema.parse({ ...q, ...('limit' in q ? { limit: Number(q.limit) } : {}) }),
        );
      }),
    );
  }
  app.get(
    prefix + '/background/:entry',
    handle((c, _id, epoch) => service.backgroundDetail(epoch, c.req.param('entry')!)),
  );
  app.get(
    prefix + '/entries',
    handle((c, _id, epoch) => {
      const { ids } = entriesQuerySchema.parse({ ids: c.req.query('ids')?.split(',') });
      return service.entries(epoch, ids);
    }),
  );
  app.post(
    prefix + '/threads/:root/replies',
    handle(async (c, id) => {
      const input = threadReplyRequestSchema.parse(await c.req.json());
      return service.reply(id, c.req.param('root')!, input);
    }),
  );
  for (const method of ['put', 'delete'] as const) {
    app[method](
      prefix + '/entries/:entry/reactions/:emoji',
      handle((c, id) =>
        service.reaction(
          id,
          c.req.param('entry')!,
          { actorId: localViewer, emoji: reactionEmojiSchema.parse(c.req.param('emoji')) },
          method === 'put',
        ),
      ),
    );
  }
  app.put(
    prefix + '/reads/:scopeKey',
    handle(async (c, _id, epoch) => {
      const body = readRequestSchema.parse(await c.req.json());
      if (epoch !== body.epoch) throw new ChannelError(409, 'Read epoch expired');
      service.changed(_id);
      return service.acknowledge(epoch, localViewer, c.req.param('scopeKey')!, body.throughSeq, body.deliveredThrough);
    }),
  );
  app.post(
    prefix + '/entries/:entry/retry',
    handle(async (c, id) => {
      const body = retryRequestSchema.parse(await c.req.json());
      return service.retry(id, c.req.param('entry')!, body.clientKey, body.expectedRevision);
    }),
  );
}

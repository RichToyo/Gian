import type { Context, Hono } from 'hono';
import { ZodError } from 'zod';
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

export function registerChannelRoutes(app: Hono, service: ChannelService) {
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
    handle(async (c, id) =>
      service.reply(id, c.req.param('root')!, threadReplyRequestSchema.parse(await c.req.json())),
    ),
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

import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type { ComposerDocument, InputItem, MessageContextItem } from '@gian/shared';
import { threadReplyRequestSchema } from '@gian/shared/bot-channel';
import { normalizeMessageComposerDocument, normalizeMessageContextItems } from '../session/context-items.js';
import { MAX_ATTACHMENT_BYTES, isOwnedAttachment, resolveAttachmentPath } from '../storage/attachments.js';
import type { Db } from '../storage/db.js';
import { resolveDataDir } from '../storage/paths.js';
import { ChannelError } from './channel-reader.js';

export interface BotComposerInput {
  items?: readonly unknown[];
  contextItems?: readonly unknown[];
  context_items?: readonly unknown[];
  composer_document?: ComposerDocument;
}

/** Deterministic opaque ref for a path-forwarded owner item (<= 128 chars). */
export function ownerPathItemRef(index: number, path: string): string {
  return 'path-' + createHash('sha256').update(`${index}\0${path}`).digest('hex').slice(0, 24);
}

/** Expand a leading `~` or `~/` using `os.homedir()` for trusted local owner paths. */
export function expandHomePath(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/** Other sessions' private attachment stores are never readable as owner paths. */
export function assertNotForeignAttachmentStore(sessionId: string, resolvedPath: string): void {
  const store = join(realpathSync.native(resolveDataDir()), 'attachments');
  if (resolvedPath !== store && !resolvedPath.startsWith(store + sep)) return;
  if (!isOwnedAttachment(sessionId, resolvedPath)) {
    throw new ChannelError(400, 'Invalid session attachment: file belongs to another session');
  }
}

/** Normalize trusted local owner paths before storage and validation:
 *  expand leading `~/` and promote any directory passed as `type: 'file'` to `folder`. */
export function normalizeLocalOwnerInputs(input: BotComposerInput): {
  items: InputItem[] | undefined;
  contexts: unknown[] | undefined;
} {
  let rawItems: InputItem[] | undefined;
  try {
    rawItems = threadReplyRequestSchema.shape.items.parse(input.items);
  } catch (error) {
    throw new ChannelError(400, error instanceof Error ? error.message : 'Invalid bot message attachments');
  }
  const items = rawItems?.map((item): InputItem => {
    if (item.type !== 'localFile' && item.type !== 'localImage') return item;
    const expanded = expandHomePath(item.path);
    return expanded === item.path ? item : { ...item, path: expanded };
  });
  const rawContexts = input.context_items ?? input.contextItems;
  const contexts = rawContexts?.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const record = entry as Record<string, unknown>;
    if ((record.type !== 'file' && record.type !== 'folder') || typeof record.path !== 'string') return entry;
    const expanded = expandHomePath(record.path);
    if (record.type === 'file' && isAbsolute(expanded)) {
      const info = statSync(expanded, { throwIfNoEntry: false });
      if (info?.isDirectory()) {
        return {
          type: 'folder',
          id: record.id,
          path: expanded,
          name: typeof record.name === 'string' && record.name ? record.name : basename(expanded) || expanded,
        };
      }
    }
    return expanded === record.path ? entry : { ...record, path: expanded };
  });
  return { items, contexts };
}

export function validateBotComposer(
  sessionId: string,
  input: BotComposerInput,
  contexts: readonly unknown[] | undefined,
  workingTree: () => string | null,
  localOwner = false,
): { items: InputItem[] | undefined; contexts: MessageContextItem[] } {
  try {
    const items = threadReplyRequestSchema.shape.items.parse(input.items);
    for (const item of items ?? []) {
      if (item.type !== 'localFile' && item.type !== 'localImage') continue;
      const storePath = resolveAttachmentPath(sessionId, basename(item.path));
      if (storePath && storePath === item.path) {
        const file = lstatSync(storePath, { throwIfNoEntry: false });
        if (!file?.isFile() || !isOwnedAttachment(sessionId, storePath)) {
          throw new ChannelError(400, 'Invalid session attachment: missing or not a session-owned regular file');
        }
        if (file.size > MAX_ATTACHMENT_BYTES || (item.size ?? 0) > MAX_ATTACHMENT_BYTES) {
          throw new ChannelError(413, 'File too large to attach');
        }
        try {
          accessSync(storePath, constants.R_OK);
        } catch {
          throw new ChannelError(400, `Attachment missing or unreadable: ${item.path}`);
        }
        continue;
      }
      if (!localOwner) {
        throw new ChannelError(400, 'Invalid session attachment: file belongs to another location');
      }
      if (!isAbsolute(item.path)) {
        throw new ChannelError(400, 'Attachment path must be absolute');
      }
      let real: string;
      try {
        real = realpathSync.native(item.path);
      } catch {
        throw new ChannelError(400, `Attachment missing or unreadable: ${item.path}`);
      }
      assertNotForeignAttachmentStore(sessionId, real);
      const file = lstatSync(real, { throwIfNoEntry: false });
      if (!file?.isFile()) {
        throw new ChannelError(400, 'Attachment is not a regular file');
      }
      if (file.size > MAX_ATTACHMENT_BYTES || (item.size ?? 0) > MAX_ATTACHMENT_BYTES) {
        throw new ChannelError(413, 'File too large to attach');
      }
      try {
        accessSync(real, constants.R_OK);
      } catch {
        throw new ChannelError(400, `Attachment missing or unreadable: ${item.path}`);
      }
    }
    const normalized = normalizeMessageContextItems(
      contexts,
      contexts?.length ? { workingTreeRoot: localOwner ? undefined : workingTree() } : undefined,
    );
    for (const context of normalized) {
      if (context.type === 'file' || context.type === 'folder') {
        try {
          accessSync(context.path, context.type === 'folder' ? constants.R_OK | constants.X_OK : constants.R_OK);
        } catch {
          throw new ChannelError(400, `Attachment missing or unreadable: ${context.path}`);
        }
        if (context.type === 'file') {
          assertNotForeignAttachmentStore(sessionId, realpathSync.native(context.path));
        }
      }
    }
    normalizeMessageComposerDocument(input.composer_document, items, normalized);
    return { items, contexts: normalized };
  } catch (error) {
    if (error instanceof ChannelError) throw error;
    throw new ChannelError(400, error instanceof Error ? error.message : 'Invalid bot message attachments');
  }
}

/** True when `toolRequestId` is a Host-dispatched owner message delivery into a bot's conversation. */
export function isBotOwnerDelivery(db: Db, sessionId: string, toolRequestId: string | undefined): boolean {
  if (!toolRequestId) return false;
  return !!db.prepare<[string, string]>(
    `SELECT 1 FROM tool_deliveries d JOIN pa_events e ON e.delivery_id=d.id JOIN pa_bots b ON b.id=e.bot_id
     WHERE d.request_id=? AND d.session_id=? AND b.session_id=d.session_id AND e.source='user' AND e.kind='message' LIMIT 1`,
  ).get(toolRequestId, sessionId);
}

/** Validate `localFile` / `localImage` items for a bot owner delivery without requiring copies in the upload store. */
export function assertBotOwnerInputItems(sessionId: string, items: InputItem[] | undefined): void {
  for (const item of items ?? []) {
    if (item.type !== 'localFile' && item.type !== 'localImage') continue;
    const storePath = resolveAttachmentPath(sessionId, basename(item.path));
    if (storePath && resolve(item.path) === storePath) {
      const stat = lstatSync(storePath, { throwIfNoEntry: false });
      if (!stat?.isFile() || !isOwnedAttachment(sessionId, storePath)) {
        throw new Error(`invalid local file attachment for session ${sessionId}`);
      }
      continue;
    }
    if (!isAbsolute(item.path)) {
      throw new Error(`invalid local file attachment for session ${sessionId}`);
    }
    const real = realpathSync.native(item.path);
    assertNotForeignAttachmentStore(sessionId, real);
    const stat = lstatSync(real, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      throw new Error(`invalid local file attachment for session ${sessionId}`);
    }
  }
}

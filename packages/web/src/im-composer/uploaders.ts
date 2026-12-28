/**
 * Where the IM composer's clipboard images go (the only thing it uploads:
 * files and pictures on disk go by path): the Host attachment store of a
 * session, through the registered `message.uploadAttachment` operation. A
 * bot DM (0.7.3 bot conversation or a 0.7.4 DM channel) uploads into its
 * bot's session. A group channel (0.7.7) has no session of its own: its
 * clipboard images go to the channel's Host store (`conversation.upload`).
 * Either way the Host answers with the stored file's path, and the message
 * forwards that path (never a copy of a file on disk).
 */
import { useMemo } from 'react';
import { servedAttachmentUrl } from '../attachments.js';
import { dispatchAttachmentUpload } from '../operations/message.js';
import { nextClientKey } from '../conversations/scope-memory.js';
import { runUploadChannelAttachment } from '../operations/groups.js';
import { useOperationDispatchOptional } from '../operations/use-operations.js';
import type { ImUploader } from './ImComposer.js';

export function useSessionUploader(sessionId: string | null | undefined): ImUploader | null {
  const dispatch = useOperationDispatchOptional();
  return useMemo(() => (dispatch && sessionId
    ? Object.assign((file: File) => dispatchAttachmentUpload(dispatch, { sessionId, blob: file, filename: file.name }), {
        urlOf: (path: string) => servedAttachmentUrl(sessionId, path),
      })
    : null), [dispatch, sessionId]);
}

/** The session a DM channel's attachments go to: its bot's. */
export function dmUploadSession(entry: { kind: 'dm' | 'group'; members: readonly { kind: string; id: string }[] } | null,
  bots: readonly { id: string; sessionId: string | null }[]): string | null {
  if (!entry || entry.kind !== 'dm') return null;
  const bot = entry.members.find(member => member.kind === 'bot');
  return bot ? bots.find(item => item.id === bot.id)?.sessionId ?? null : null;
}

/** A group channel's clipboard images: its own Host attachment store. */
export function useChannelUploader(channelId: string | null): ImUploader | null {
  return useMemo(() => (channelId
    ? (file: File) => runUploadChannelAttachment({ channelId, key: nextClientKey(), blob: file, filename: file.name })
    : null), [channelId]);
}

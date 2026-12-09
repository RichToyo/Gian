/**
 * Where the IM composer's clipboard images go (the only thing it uploads:
 * files and pictures on disk go by path): the Host attachment store of a
 * session, through the registered `message.uploadAttachment` operation. A
 * bot DM (0.7.3 bot conversation or a 0.7.4 DM channel) uploads into its
 * bot's session. A group channel has no session of its own and no channel
 * upload route yet, so a pasted image there says it can't be sent yet.
 */
import { useMemo } from 'react';
import { dispatchAttachmentUpload } from '../operations/message.js';
import { useOperationDispatchOptional } from '../operations/use-operations.js';
import type { ImUploader } from './ImComposer.js';

export function useSessionUploader(sessionId: string | null | undefined): ImUploader | null {
  const dispatch = useOperationDispatchOptional();
  return useMemo(() => (dispatch && sessionId
    ? (file: File) => dispatchAttachmentUpload(dispatch, { sessionId, blob: file, filename: file.name })
    : null), [dispatch, sessionId]);
}

/** The session a DM channel's attachments go to: its bot's. */
export function dmUploadSession(entry: { kind: 'dm' | 'group'; members: readonly { kind: string; id: string }[] } | null,
  bots: readonly { id: string; sessionId: string | null }[]): string | null {
  if (!entry || entry.kind !== 'dm') return null;
  const bot = entry.members.find(member => member.kind === 'bot');
  return bot ? bots.find(item => item.id === bot.id)?.sessionId ?? null : null;
}

/**
 * v0.8.5: a file in a message of a session, a bot's page, a Worker or a side
 * chat. Its card opens it in Preview, as a card in IM does (SentAttachments.tsx),
 * and so does its name inside the words.
 */
import { useMemo, type ComponentProps, type ReactNode } from 'react';
import { MessageFileContext, MessageFileFace } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { named, useRowMenu } from '../ui/index.js';
import type { AttachmentPreview } from './preview-routing.js';
import { FileMore, useSharedFileActions } from './shared-file-actions.js';
import { useFileGone } from './shared-file.js';

type Attachment = ComponentProps<typeof MessageFileFace>['attachment'];

const shared = ({ url, name, mime, size }: Attachment): AttachmentPreview =>
  ({ key: url, name, url, ...(mime && { type: mime }), ...(size !== undefined && { size }) });

function MessageFileCard({ attachment }: { attachment: Attachment }) {
  const t = useT();
  const menu = useRowMenu();
  const actions = useSharedFileActions();
  const gone = useFileGone(attachment.url);
  const file = shared(attachment);
  const entries = () => actions.entries(file);
  const { onContextMenu, ...keys } = menu(file.name, entries);
  const note = gone ? t('im.history.gone') : undefined;
  return (
    <span className="msg-file" data-gone={gone || undefined} onContextMenu={onContextMenu}>
      <button type="button" className="msg-file-att" {...keys} {...named(note ? `${file.name}. ${note}` : file.name)}
              onClick={event => actions.open(file, event.metaKey || event.ctrlKey)} onDoubleClick={() => actions.open(file, true)}>
        <MessageFileFace attachment={attachment} {...(note && { note })} />
      </button>
      <FileMore name={file.name} entries={entries} className="msg-file-more" />
    </span>
  );
}

export function MessageFilesProvider({ children }: { children: ReactNode }) {
  const { open } = useSharedFileActions();
  const files = useMemo(() => ({ open: (attachment: Attachment, pin: boolean) => open(shared(attachment), pin), Card: MessageFileCard }), [open]);
  return <MessageFileContext.Provider value={files}>{children}</MessageFileContext.Provider>;
}

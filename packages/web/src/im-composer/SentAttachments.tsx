/**
 * A sent message's chips: the same tiles and cards the composer showed.
 * Images and files come from the row's `attachments` — a picture from the
 * entry's attachment route (`attachmentUrl`), so it survives a reload, and
 * opens in the app-level image lightbox (Panel 2 › Preview as fallback); folded pastes and paths from its `context_items`
 * (else from what this window just sent, `sent.ts`). A path card copies its
 * path.
 */
import { useContext } from 'react';
import { ImageZoomContext } from '@gian/chat-ui';
import type { MessageContextItem } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { ClipboardPaste } from 'lucide-react';
import { FileChip, ImageTile, PasteChip } from './ImChips.js';
import { isStoredPasteName } from './model.js';
import { sentParts } from './sent.js';
import { usePreviewRoute } from '../panels8/preview-routing.js';
import './im-composer.css';

export interface RowAttachment { ref: string; name: string; kind: 'image' | 'file' }

export function SentAttachments({ entryId, attachments, context, testId, attachmentUrl }: {
  entryId: string;
  attachments: readonly RowAttachment[];
  /** The row's own context items, when the contract carries them. */
  context?: readonly MessageContextItem[] | null;
  testId: string;
  /** A picture's URL by attachment ref (the entry's attachment route). */
  attachmentUrl?: (ref: string) => string | null;
}) {
  const t = useT();
  const zoom = useContext(ImageZoomContext);
  const route = usePreviewRoute();
  const local = sentParts(entryId);
  const items = context ?? local?.context ?? [];
  const optimistic = attachments.length === 0 && (local?.uploads.length ?? 0) > 0;
  const effectiveAttachments: readonly RowAttachment[] = optimistic
    ? local!.uploads.map(upload => ({ ref: upload.ref, name: upload.name, kind: upload.kind }))
    : attachments;
  const images = effectiveAttachments.filter(file => file.kind === 'image');
  // A paste over the cap went as a text attachment: it shows as a paste.
  const storedPastes = effectiveAttachments.filter(file => file.kind === 'file' && isStoredPasteName(file.name));
  const files = effectiveAttachments.filter(file => file.kind === 'file' && !isStoredPasteName(file.name));
  const pastes = items.filter(item => item.type === 'pastedText');
  const paths = items.filter(item => item.type === 'file' || item.type === 'folder');
  if (images.length + files.length + storedPastes.length + pastes.length + paths.length === 0) return null;
  return (
    <div className="imc-sent" role="group" aria-label={t('conversations.attachments')} data-testid={testId}>
      {images.length > 0 && (
        <div className="imc-tiles">
          {images.map(file => {
            const url = optimistic ? null : (attachmentUrl?.(file.ref) ?? null);
            const preview = local?.previews.get(file.name) ?? null;
            const src = preview ?? url;
            const fallbackSrc = preview && url && preview !== url ? url : null;
            const openUrl = url ?? src;
            return (
              <ImageTile key={file.ref} name={file.name} src={src} fallbackSrc={fallbackSrc} screenshot={file.name.startsWith('Screenshot ')}
                         testId={`sent-image-${file.ref}`}
                         {...(openUrl && zoom ? { onOpen: () => zoom(openUrl, file.name) }
                           : openUrl && route ? { onOpen: () => route.openAttachment({ key: `${entryId}:${file.ref}`, name: file.name, url: openUrl }) } : {})} />
            );
          })}
        </div>
      )}
      {pastes.map(item => item.type === 'pastedText' && <PasteChip key={item.id} item={item} testId={`sent-paste-${item.id}`} />)}
      {storedPastes.map(file => {
        const known = local?.pastes.get(file.name);
        return known
          ? <PasteChip key={file.ref} item={{ type: 'pastedText', id: file.ref, ...known }} testId={`sent-paste-${file.ref}`} />
          : (
            <div key={file.ref} className="imc-paste" data-testid={`sent-paste-${file.ref}`}>
              <div className="imc-card"><span className="imc-card-main"><ClipboardPaste className="imc-type" aria-hidden />
                <span className="imc-card-name">{t('imComposer.paste.storedSent')}</span></span></div>
            </div>
          );
      })}
      {(files.length > 0 || paths.length > 0) && (
        <div className="imc-cards">
          {paths.map(item => (item.type === 'file' || item.type === 'folder') && (
            <FileChip key={item.id} name={item.name} path={item.path} folder={item.type === 'folder'} testId={`sent-path-${item.id}`} copyPath />
          ))}
          {files.map(file => {
            const url = optimistic ? null : (attachmentUrl?.(file.ref) ?? null);
            return <FileChip key={file.ref} name={file.name} downloadUrl={url} testId={`sent-file-${file.ref}`} />;
          })}
        </div>
      )}
    </div>
  );
}

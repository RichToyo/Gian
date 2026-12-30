/**
 * A sent message's chips: the same tiles and cards the composer showed.
 * Images and files come from the row's `attachments`, from the entry's
 * attachment route (`attachmentUrl`), so they survive a reload: a picture
 * opens in the app-level image lightbox (Panel 2 › Preview as fallback), a
 * file in Preview (v0.8.5, with all that "Files" can do with it). Folded pastes
 * and paths come from its `context_items` (else from what this window just
 * sent, `sent.ts`). The card of a file on this Mac opens it and copies its path.
 */
import { useContext, useEffect, useState } from 'react';
import { ImageZoomContext } from '@gian/chat-ui';
import type { MessageContextItem } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { ClipboardPaste } from 'lucide-react';
import { FileChip, ImageTile, PasteChip } from './ImChips.js';
import { isStoredPasteName } from '../components/composer/long-paste.js';
import { sentParts } from './sent.js';
import { toast } from '../feedback.js';
import { usePreviewRoute } from '../panels8/preview-routing.js';
import { onSecondClick, useSharedFileActions } from '../panels8/shared-file-actions.js';
import { useFileGone } from '../panels8/shared-file.js';
import './im-composer.css';

export interface RowAttachment { ref: string; name: string; kind: 'image' | 'file' }

/** How long a click waits for a file that has no address yet. */
const FILE_WAIT_MS = 15_000;

/** The card of a sent file: a click opens it in Preview. */
function SentFile({ entryId, file, url, path, waiting, onWait, picking }: {
  entryId: string;
  file: RowAttachment;
  /** Null until the Host has answered with the message. */
  url: string | null;
  /** Where it is on this Mac, when it was sent from here by its place. */
  path: string | null;
  /** It opens as soon as it has its address. */
  waiting: boolean;
  onWait: (pin: boolean) => void;
  picking: boolean;
}) {
  const t = useT();
  const actions = useSharedFileActions();
  const gone = useFileGone(url ?? '');
  const shared = url ? { key: `${entryId}:${file.ref}`, name: file.name, url } : null;
  const paste = isStoredPasteName(file.name);
  const card = (
    <FileChip name={file.name} testId={paste ? `sent-paste-${file.ref}` : `sent-file-${file.ref}`} gone={gone} waiting={waiting} path={path} copyPath
              {...(paste && { icon: <ClipboardPaste className="imc-type" aria-hidden />, label: t('imComposer.paste.storedSent') })}
              {...(!picking && { onOpen: pin => (shared ? actions.open(shared, pin) : onWait(pin)) })}
              {...(!picking && shared && { entries: () => actions.entries(shared) })} />
  );
  return paste ? <div className="imc-paste">{card}</div> : card;
}

export function SentAttachments({ entryId, attachments, context, testId, attachmentUrl, picking = false }: {
  entryId: string;
  attachments: readonly RowAttachment[];
  /** The row's own context items, when the contract carries them. */
  context?: readonly MessageContextItem[] | null;
  testId: string;
  /** A picture's URL by attachment ref (the entry's attachment route). */
  attachmentUrl?: (ref: string) => string | null;
  /** Messages are being picked: a click on a card picks this one. */
  picking?: boolean;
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
  // The Host takes a file that was sent by its place along with the message: one card for both.
  const placeOf = new Map<string, string>();
  const paths = items.filter(item => {
    if (item.type !== 'file') return item.type === 'folder';
    const taken = files.find(file => file.name === item.name && !placeOf.has(file.ref));
    if (taken) placeOf.set(taken.ref, item.path);
    return !taken;
  });
  const actions = useSharedFileActions();
  const openPath = (path: string, pin: boolean) => {
    route?.openPath(path, { pin });
    if (!pin) onSecondClick(() => openPath(path, true));
  };
  const addressOf = (file: RowAttachment) => (optimistic ? null : attachmentUrl?.(file.ref) ?? null);
  // A click on a file that has no address yet: it opens when the message is back with it.
  const [wanted, setWanted] = useState<{ name: string; at: number; pin: boolean } | null>(null);
  const sentAs = (name: string, at: number) => (effectiveAttachments[at]?.name === name ? effectiveAttachments[at] : effectiveAttachments.find(file => file.name === name));
  const found = wanted && sentAs(wanted.name, wanted.at);
  const address = found ? addressOf(found) : null;
  useEffect(() => {
    if (!wanted) return;
    if (found && address) {
      setWanted(null);
      actions.open({ key: `${entryId}:${found.ref}`, name: found.name, url: address }, wanted.pin);
      return;
    }
    const late = setTimeout(() => {
      setWanted(null);
      toast({ kind: 'error', message: t('imComposer.fileNotYet').replace('{name}', () => wanted.name) });
    }, FILE_WAIT_MS);
    return () => clearTimeout(late);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, address]);
  const cardOf = (file: RowAttachment) => (
    <SentFile key={file.ref} entryId={entryId} file={file} url={addressOf(file)} path={placeOf.get(file.ref) ?? null} picking={picking}
              waiting={wanted !== null && found === file}
              onWait={pin => setWanted({ name: file.name, at: effectiveAttachments.indexOf(file), pin: pin || (wanted?.pin === true && found === file) })} />
  );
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
          : cardOf(file);
      })}
      {(files.length > 0 || paths.length > 0) && (
        <div className="imc-cards">
          {paths.map(item => (item.type === 'file' || item.type === 'folder') && (
            <FileChip key={item.id} name={item.name} path={item.path} folder={item.type === 'folder'} testId={`sent-path-${item.id}`} copyPath
                      {...(item.type === 'file' && route && !picking && { onOpen: pin => openPath(item.path, pin) })} />
          ))}
          {files.map(cardOf)}
        </div>
      )}
    </div>
  );
}

/**
 * Attachment chips for the IM composer and for sent messages: image tiles
 * (thumbnail, screenshot badge), a folded paste (first line, size, expands
 * in place), local paths and uploaded files (type icon, name, the parent
 * folder shortened, the full path on hover). In the composer each chip has a
 * remove button; in a sent message none does.
 */
import { useEffect, useId, useState } from 'react';
import { AlertCircle, Check, ChevronDown, ChevronRight, ClipboardPaste, Copy, Download, File, FileCode, FileImage, FileText, Folder, Image as ImageIcon, Loader2, X } from 'lucide-react';
import type { PastedTextContextItem } from '@gian/shared';
import { fmtBytes } from '../attachments.js';
import { useT } from '../i18n/index.js';
import { parentFolder, pastePreview, type ImUpload, type PathItem } from './model.js';
import './im-composer.css';

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|zsh|sql|json|ya?ml|toml|css|scss|html|vue|svelte)$/i;
const TEXT = /\.(md|markdown|txt|log|csv|tsv|rtf|pdf|docx?)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|heic|tiff?|bmp)$/i;

/** The icon for a path or file name. */
export function TypeIcon({ name, folder = false }: { name: string; folder?: boolean }) {
  if (folder) return <Folder className="imc-type" aria-hidden />;
  if (IMAGE.test(name)) return <FileImage className="imc-type" aria-hidden />;
  if (CODE.test(name)) return <FileCode className="imc-type" aria-hidden />;
  if (TEXT.test(name)) return <FileText className="imc-type" aria-hidden />;
  return <File className="imc-type" aria-hidden />;
}

function Remove({ label, onRemove, testId }: { label: string; onRemove: () => void; testId: string }) {
  return (
    <button type="button" className="imc-remove" aria-label={label} title={label} data-testid={testId} onClick={event => {
      event.preventDefault();
      event.stopPropagation();
      onRemove();
    }}>
      <X aria-hidden />
    </button>
  );
}

/** An image tile: the picture, or an image icon when there is no preview. */
export function ImageTile({ name, src, fallbackSrc = null, screenshot = false, state = 'ready', error = null, onRemove, onOpen, testId }: {
  name: string;
  src: string | null;
  /** Durable server URL to try if an optimistic local preview URL fails. */
  fallbackSrc?: string | null;
  screenshot?: boolean;
  state?: ImUpload['state'];
  error?: string | null;
  onRemove?: () => void;
  /** Opens the picture large (the lightbox). */
  onOpen?: () => void;
  testId: string;
}) {
  const t = useT();
  const [activeSrc, setActiveSrc] = useState<string | null>(src);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setActiveSrc(src);
    setBroken(false);
  }, [src, fallbackSrc]);
  const handleImageError = () => {
    if (fallbackSrc && activeSrc !== fallbackSrc) {
      setActiveSrc(fallbackSrc);
      return;
    }
    setBroken(true);
  };
  const picture = activeSrc && !broken ? <img src={activeSrc} alt={name} draggable={false} onError={handleImageError} /> : <span className="imc-tile-ph"><ImageIcon aria-hidden /></span>;
  return (
    <figure className="imc-tile" data-state={state} data-testid={testId} title={error ?? name}>
      {onOpen && activeSrc && !broken
        ? <button type="button" className="imc-tile-open" aria-label={t('imComposer.openImage').replace('{name}', name)} onClick={onOpen}>{picture}</button>
        : picture}
      {screenshot && <span className="imc-badge">{t('imComposer.screenshot')}</span>}
      {state === 'uploading' && <span className="imc-tile-state" role="status" aria-label={t('imComposer.uploading')}><Loader2 className="imc-spin" aria-hidden /></span>}
      {state === 'failed' && <span className="imc-tile-state" data-tone="fail" role="img" aria-label={error ?? t('imComposer.uploadFailed')}><AlertCircle aria-hidden /></span>}
      <figcaption className="imc-sr">{name}</figcaption>
      {onRemove && <Remove label={t('imComposer.remove').replace('{name}', name)} onRemove={onRemove} testId={`${testId}-remove`} />}
    </figure>
  );
}

/** A folded paste: icon, first line, line count and size; click to read it all. */
export function PasteChip({ item, onRemove, testId, state = 'ready', error = null }: {
  item: PastedTextContextItem;
  onRemove?: () => void;
  testId: string;
  /** A paste stored as a text attachment: its upload. */
  state?: ImUpload['state'];
  error?: string | null;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const body = useId();
  const meta = `${t(item.lineCount === 1 ? 'imComposer.paste.line' : 'imComposer.paste.lines').replace('{n}', String(item.lineCount))} · ${fmtBytes(item.byteSize)}`;
  return (
    <div className="imc-paste" data-open={open ? 'true' : undefined} data-testid={testId}>
      <div className="imc-card" data-state={state} title={error ?? undefined}>
        <button type="button" className="imc-card-main" aria-expanded={open} aria-controls={body} data-testid={`${testId}-toggle`}
                title={t(open ? 'imComposer.paste.collapse' : 'imComposer.paste.expand')} onClick={() => setOpen(value => !value)}>
          {state === 'uploading' ? <Loader2 className="imc-type imc-spin" aria-hidden />
            : state === 'failed' ? <AlertCircle className="imc-type" data-tone="fail" aria-hidden />
            : <ClipboardPaste className="imc-type" aria-hidden />}
          <span className="imc-card-name">{pastePreview(item) || t(item.origin === 'selection' ? 'imComposer.paste.quote' : 'imComposer.paste.title')}</span>
          <span className="imc-card-meta">{meta}</span>
          {open ? <ChevronDown className="imc-chev" aria-hidden /> : <ChevronRight className="imc-chev" aria-hidden />}
        </button>
        {onRemove && <Remove label={t('imComposer.remove').replace('{name}', t('imComposer.paste.title'))} onRemove={onRemove} testId={`${testId}-remove`} />}
      </div>
      {open && <pre className="imc-paste-body" id={body} tabIndex={0}>{item.text}</pre>}
    </div>
  );
}

/** A local path (file or folder) or an uploaded file. */
export function FileChip({ name, path = null, folder = false, size = null, state = 'ready', error = null, onRemove, copyPath = false, downloadUrl = null, testId }: {
  name: string;
  /** The full path, shown on hover (and its parent folder in the chip). */
  path?: string | null;
  folder?: boolean;
  size?: number | null;
  state?: ImUpload['state'];
  error?: string | null;
  onRemove?: () => void;
  /** Offer to copy the full path (a sent message's card). */
  copyPath?: boolean;
  /** Durable Host URL to download a sent attachment file. */
  downloadUrl?: string | null;
  testId: string;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const where = path ? parentFolder(path) : null;
  const downloadLabel = `Download ${name}`;
  return (
    <div className="imc-card" data-state={state} data-testid={testId} title={error ?? path ?? name}>
      <span className="imc-card-main">
        {state === 'uploading' ? <Loader2 className="imc-type imc-spin" aria-hidden />
          : state === 'failed' ? <AlertCircle className="imc-type" data-tone="fail" aria-hidden />
          : <TypeIcon name={name} folder={folder} />}
        <span className="imc-card-name">{name}</span>
        {where ? <span className="imc-card-meta imc-card-path">{where}</span>
          : size != null && <span className="imc-card-meta">{fmtBytes(size)}</span>}
        {state === 'failed' && <span className="imc-sr" role="alert">{error ?? t('imComposer.uploadFailed')}</span>}
      </span>
      {downloadUrl && (
        <a className="imc-remove" href={downloadUrl} download={name} aria-label={downloadLabel} title={downloadLabel} data-testid={`${testId}-download`}>
          <Download aria-hidden />
        </a>
      )}
      {copyPath && path && (
        <button type="button" className="imc-remove" aria-label={t(copied ? 'imComposer.pathCopied' : 'imComposer.copyPath').replace('{name}', name)}
                title={t(copied ? 'imComposer.pathCopied' : 'imComposer.copyPath').replace('{name}', name)} data-testid={`${testId}-copy`}
                onClick={() => { void navigator.clipboard?.writeText(path).then(() => setCopied(true), () => undefined); }}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        </button>
      )}
      {onRemove && <Remove label={t('imComposer.remove').replace('{name}', name)} onRemove={onRemove} testId={`${testId}-remove`} />}
    </div>
  );
}

export const pathChipProps = (item: PathItem) => ({ name: item.name, path: item.path, folder: item.type === 'folder' });

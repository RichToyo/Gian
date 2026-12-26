/**
 * The IM composer (bot DM, channel, thread): one clean message box, not the
 * Worker session's AI-chat composer. No model, thinking or approval controls
 * (those live in Bot Settings), no rich-text toolbar, emoji, clips or
 * scheduled send. Five inputs:
 *
 * 1. Markdown text (Enter sends, Shift+Enter is a new line);
 * 2. images: the image button, dropped on the box, or pasted;
 * 3. clipboard screenshots (a pasted image without a name of its own);
 * 4. a large paste, folded into a compact chip that expands in place;
 * 5. local files and folders: "+" (a native dialog), dropped, or pasted as
 *    absolute paths.
 *
 * Nothing already on the Host is copied (owner decision): a file or folder
 * from "+", a drop or the image button is forwarded by its absolute path —
 * an image as `localImage`, anything else as a `file` / `folder` context
 * item — exactly as the Host reads a Worker's. A picture that is not on the
 * Host (a clipboard image or screenshot, or one picked in a plain browser)
 * can only be uploaded, through `message.uploadAttachment` (`upload`); a
 * non-image file without a path asks to be added in the app or pasted as a
 * path. Paths come from the desktop app (`gianDesktop.files`). A large paste
 * is text: it folds into a chip (`pastedText`) up to the per-item cap.
 *
 * The draft lives with the caller (`ScopeComposer`): this box edits it.
 *
 * v0.8.2 (im.md §9, D-09): this is the one IM composer, for the
 * conversation (`mode: 'compose'`), a thread (`'thread'`) and inline edit
 * (`'edit'`, see `ImEditComposer`; the old second composer is gone). The
 * input is on top; the row under it holds attach (+), emoji, mention (@) and
 * format (Aa) on the left, then the translate toggle and Send on the right.
 * The format bar shows above the input when Aa is on or text is selected,
 * never as a permanent row. Send is accent only when there is something to
 * send. ↑ in an empty box edits your last message (`onEditLast`); Esc closes
 * the emoji menu, or cancels an edit. Edit keeps the words and formatting
 * only: Enter is a new line, ⌘↵ saves, Esc cancels.
 */
import { useCallback, useContext, useMemo, useRef, useState, type DragEvent, type FormEvent, type ReactNode, type Ref } from 'react';
import {
  AtSign, Bold, Code, Italic, Link2, List, ListOrdered, Plus, Quote, RemoveFormatting, Scissors, SendHorizontal, Smile, SquareCode, Strikethrough, Type, ImagePlus, Paperclip,
} from 'lucide-react';
import { RichTextBox, type RichFormat, type RichTextBoxHandle } from './RichTextBox.js';
import type { ConversationActor } from '../conversations/shared-types.js';
import { ImageZoomContext } from '@gian/chat-ui';
import { MAX_MESSAGE_CONTEXT_ITEMS } from '@gian/shared';
import { MAX_FILE_BYTES, dedupeAttachmentName, isNativeImageMime } from '../attachments.js';
import { desktopBridge, type GianDesktopFilesApi } from '../desktop-bridge.js';
import { useT } from '../i18n/index.js';
import type { ScopeComposer } from '../conversations/scope-memory.js';
import { useLatestState } from '../utils/use-latest-state.js';
import { NO_PARTS } from './model.js';
import { useAutoGrow } from './auto-grow.js';
import { FileChip, ImageTile, PasteChip, pathChipProps } from './ImChips.js';
import {
  buildPayload, classifyPaste, contextCount, fitsSendLimit, isScreenshotPaste, mimeForName, ownerSendFields, partId, releasePreviews, screenshotName, uploadFor,
  type ImParts, type ImUpload, type PathItem,
} from './model.js';
import './im-composer.css';

export interface ImUploaded { path: string; name: string; mime: string; size: number }
/** Puts a clipboard image in the Host attachment store; null where this conversation has nowhere to put one. */
export type ImUploader = (file: File) => Promise<ImUploaded>;

/** A file or folder on disk, to forward by its absolute path. */
interface LocalEntry { path: string; name: string; mime: string | null; folder: boolean; size: number; file: File | null }

const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

function pathOf(files: GianDesktopFilesApi | null, file: File): string {
  if (!files) return '';
  try { return files.pathForFile(file) || ''; } catch { return ''; }
}

/** The chips for entries on disk: images as tiles (`localImage` by path),
 *  files and folders as path cards. Paths already in the draft are skipped. */
export function localParts(entries: readonly LocalEntry[], parts: ImParts, source: ImUpload['source']): { tiles: ImUpload[]; paths: PathItem[] } {
  const known = new Set<string>([...parts.paths.map(item => item.path), ...parts.uploads.flatMap(item => (item.path ? [item.path] : []))]);
  let room = MAX_MESSAGE_CONTEXT_ITEMS - contextCount(parts);
  const tiles: ImUpload[] = [];
  const paths: PathItem[] = [];
  for (const entry of entries) {
    if (known.has(entry.path)) continue;
    known.add(entry.path);
    const mime = entry.mime || mimeForName(entry.name);
    if (!entry.folder && isNativeImageMime(mime)) {
      tiles.push({
        id: partId(), kind: 'image', source, name: entry.name, mime, size: entry.size,
        previewUrl: entry.file && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(entry.file) : null,
        state: 'ready', path: entry.path, error: null,
      });
    } else if (room > 0) {
      room -= 1;
      paths.push({ type: entry.folder ? 'folder' : 'file', id: partId(), path: entry.path, name: entry.name });
    }
  }
  return { tiles, paths };
}

export interface ImComposerProps {
  composer: ScopeComposer;
  upload: ImUploader | null;
  placeholder: string;
  /** The form's test ID (`main-composer`, `thread-composer`, …). */
  testId: string;
  /** The retry button's test ID. */
  retryTestId: string;
  failedLabel: string;
  sendLabel: string;
  retryLabel: string;
  inputRef?: Ref<HTMLTextAreaElement>;
  rows?: number;
  /** Shown before Send (the thread's "Also send", a note, a mention picker). */
  extra?: ReactNode;
  className?: string;
  /** After a send the Host took. */
  onSent?: () => void;
  disabled?: boolean;
  /** 0.8 local IM (M1.10): the WYSIWYG Markdown box with Aa, emoji and @ instead of the plain textarea. */
  rich?: boolean;
  /** Region capture after Attach (M1.11): a picture to attach, null when cancelled.
   *  `null`: not available here (shown disabled with why); absent: no button. */
  capture?: (() => Promise<File | null>) | null;
  /** Typing `@` (the toolbar button): the caller's mention picker opens. */
  onMention?: () => void;
  mentionBots?: readonly ConversationActor[];
  /** Hide the rich toolbar's plain `@` button when the caller provides its own mention picker in `extra`. */
  hideMentionButton?: boolean;
  /** More controls in the rich footer, after the emoji (the translate toggle). */
  tools?: ReactNode;
  /** A failed send's own words and actions (a failed translation: Send original). */
  failure?: (composer: ScopeComposer) => { label: string; actions?: ReactNode } | null;
  /** v0.8.2 (im.md §9): the conversation, a thread, or inline edit (rich only). */
  mode?: ImComposerMode;
  /** ↑ in the empty box (im.md §11): opens your last message for edit; true when there was one. */
  onEditLast?: () => boolean;
  /** Edit mode: Esc or Cancel. */
  onCancel?: () => void;
}

export type ImComposerMode = 'compose' | 'thread' | 'edit';

const COMPOSER_EMOJI = ['👍', '✅', '👀', '🎉', '🙏', '🔥', '😄', '🚀'];
const FORMATS: Array<{ kind: RichFormat; icon: ReactNode; label: string }> = [
  { kind: 'bold', icon: <Bold aria-hidden />, label: 'imComposer.format.bold' },
  { kind: 'italic', icon: <Italic aria-hidden />, label: 'imComposer.format.italic' },
  { kind: 'strikethrough', icon: <Strikethrough aria-hidden />, label: 'imComposer.format.strike' },
  { kind: 'link', icon: <Link2 aria-hidden />, label: 'imComposer.format.link' },
  { kind: 'ol', icon: <ListOrdered aria-hidden />, label: 'imComposer.format.ol' },
  { kind: 'ul', icon: <List aria-hidden />, label: 'imComposer.format.ul' },
  { kind: 'quote', icon: <Quote aria-hidden />, label: 'imComposer.format.quote' },
  { kind: 'code', icon: <Code aria-hidden />, label: 'imComposer.format.code' },
  { kind: 'codeblock', icon: <SquareCode aria-hidden />, label: 'imComposer.format.codeBlock' },
];

export function ImComposer({
  composer, upload, placeholder, testId, retryTestId, failedLabel, sendLabel, retryLabel, inputRef, rows = 1, extra, className: extraClass = '', onSent, disabled = false,
  rich = false, capture, onMention, mentionBots = [], hideMentionButton = false, tools, failure, mode = 'compose', onEditLast, onCancel,
}: ImComposerProps) {
  const editing = rich && mode === 'edit';
  // v0.8.4: the picks are shown in the words (highlighted @Name), not as chips.
  const mentionNames = useMemo(() => mentionBots.filter(bot => composer.mentions.includes(bot.id)).map(bot => bot.name),
    [mentionBots, composer.mentions]);
  // The v0.8.2 IM card (im-composer.css `.imc-v2`) for the rich box.
  const className = rich ? `imc-v2 ${extraClass}` : extraClass;
  const failed = composer.failed ? failure?.(composer) ?? null : null;
  const box = useRef<RichTextBoxHandle>(null);
  const [toolbar, setToolbar] = useState(false);
  // A selection shows the format bar too (im.md §9), without turning Aa on.
  const [selected, setSelected] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const onEscape = useCallback(() => {
    if (emoji) { setEmoji(false); return true; }
    if (editing && onCancel) { onCancel(); return true; }
    return false;
  }, [emoji, editing, onCancel]);
  const [capturing, setCapturing] = useState(false);
  const t = useT();
  const zoomImage = useContext(ImageZoomContext);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const { parts } = composer;
  const files = desktopBridge()?.files ?? null;
  // As tall as the draft, up to a share of the pane; then it scrolls.
  const textareaRef = useAutoGrow(composer.text, rows, inputRef);

  const addLocal = (entries: readonly LocalEntry[], source: ImUpload['source']) => {
    if (entries.length === 0) return;
    // Room and duplicates against the draft as it is now (not as last
    // rendered): two quick adds never pass the cap or repeat a path.
    composer.editParts(current => {
      const local = localParts(entries, current, source);
      return local.tiles.length + local.paths.length === 0 ? current
        : { ...current, uploads: [...current.uploads, ...local.tiles], paths: [...current.paths, ...local.paths] };
    });
  };

  /** A picture with no place on the Host (clipboard, plain browser): uploaded. */
  const startUpload = (file: File, source: ImUpload['source'], name = file.name, paste?: ImUpload['paste']) => {
    if (!upload) { setNotice(t(paste ? 'imComposer.pasteNoStore' : 'imComposer.uploadUnavailable')); return; }
    if (!paste && file.size > MAX_FILE_BYTES) { setNotice(t('imComposer.tooLarge').replace('{name}', name)); return; }
    const named = name === file.name ? file : new File([file], name, { type: file.type });
    const chip = { ...uploadFor(named, source, name), ...(paste ? { paste } : {}) };
    composer.editParts(current => ({ ...current, uploads: [...current.uploads, chip] }));
    upload(named).then(
      done => composer.editParts(current => ({ ...current, uploads: current.uploads.map(item => (item.id === chip.id
        ? { ...item, state: 'ready', path: done.path, mime: done.mime || item.mime, size: done.size } : item)) }), { sameSend: true }),
      (error: unknown) => composer.editParts(current => ({ ...current, uploads: current.uploads.map(item => (item.id === chip.id
        ? { ...item, state: 'failed', error: error instanceof Error ? error.message : String(error) } : item)) }), { sameSend: true }),
    );
  };

  /** Files from a drop, the image button or the clipboard: by path when they have one. */
  const addFiles = (chosen: ReadonlyArray<{ file: File; folder?: boolean }>, source: 'pick' | 'drop' | 'paste') => {
    setNotice(null);
    const local: LocalEntry[] = [];
    const pathless: File[] = [];
    for (const { file, folder = false } of chosen) {
      const path = pathOf(files, file);
      if (path) local.push({ path, name: file.name || baseName(path), mime: folder ? null : file.type || null, folder, size: file.size, file: folder ? null : file });
      else pathless.push(file);
    }
    addLocal(local, source);
    const taken = new Set(composer.latest().parts.uploads.map(item => item.name));
    for (const file of pathless) {
      // A picture not on the Host can only be uploaded; another file needs its path.
      if (!file.type.startsWith('image/')) { setNotice(t('imComposer.needsPath')); continue; }
      const screenshot = source === 'paste' && isScreenshotPaste(file);
      const name = screenshot ? screenshotName(new Date(), taken, file.type) : dedupeAttachmentName(file.name || 'image.png', taken);
      taken.add(name);
      startUpload(file, screenshot ? 'screenshot' : source, name);
    }
  };

  const remove = (id: string) => {
    composer.editParts(current => {
      releasePreviews(current.uploads.filter(item => item.id === id));
      return {
        uploads: current.uploads.filter(item => item.id !== id),
        pastes: current.pastes.filter(item => item.id !== id),
        paths: current.paths.filter(item => item.id !== id),
      };
    });
  };

  /** A paste: images and files become chips, paths cards, a large text a folded chip;
   *  true when taken (anything else stays inline). */
  const takePaste = (event: Pick<ClipboardEvent, 'clipboardData' | 'preventDefault'>): boolean => {
    const pasted = [...(event.clipboardData?.items ?? [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => file !== null);
    if (pasted.length > 0) {
      event.preventDefault();
      addFiles(pasted.map(file => ({ file })), 'paste');
      return true;
    }
    const text = event.clipboardData?.getData('text/plain') ?? '';
    const action = classifyPaste(text, composer.latest().parts);
    if (action.kind === 'inline') return false;
    event.preventDefault();
    setNotice(null);
    if (action.kind === 'paths') composer.editParts(current => ({ ...current, paths: [...current.paths, ...action.paths] }));
    else if (action.kind === 'fold') composer.editParts(current => ({ ...current, pastes: [...current.pastes, action.item] }));
    // Over the per-item cap: stored in the session's attachments (like the Worker composer).
    else startUpload(action.file, 'paste', action.file.name, action.paste);
    return true;
  };

  /** Region capture (M1.11): the picture lands as a screenshot tile, like a pasted one. */
  const runCapture = async () => {
    if (!capture) return;
    setCapturing(true);
    setNotice(null);
    try {
      const file = await capture();
      if (!file) return;
      const taken = new Set(composer.latest().parts.uploads.map(item => item.name));
      startUpload(file, 'screenshot', screenshotName(new Date(), taken, file.type));
    } catch {
      setNotice(t('imComposer.captureFailed'));
    } finally {
      setCapturing(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLFormElement>) => {
    setDragging(false);
    const transfer = event.dataTransfer;
    // Items know a folder from a file; the file list is the fallback.
    const fromItems = [...(transfer?.items ?? [])].filter(item => item.kind === 'file').flatMap(item => {
      const file = item.getAsFile();
      const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }).webkitGetAsEntry?.() ?? null;
      return file ? [{ file, folder: entry?.isDirectory === true }] : [];
    });
    const dropped = fromItems.length ? fromItems : [...(transfer?.files ?? [])].map(file => ({ file }));
    if (dropped.length === 0) return;
    event.preventDefault();
    addFiles(dropped, 'drop');
  };

  /** "+": the desktop's native dialog for files and folders, answered with paths. */
  const pick = async () => {
    if (!files?.pick) { fileInput.current?.click(); return; }
    setPicking(true);
    setNotice(null);
    try {
      const result = await files.pick();
      if (!result) return;
      addLocal(result.paths.map(entry => ({ path: entry.path, name: entry.name, mime: entry.mime, folder: entry.kind === 'folder', size: 0, file: null })), 'pick');
      if (result.rejected.length > 0) setNotice(t('imComposer.pickRejected').replace('{names}', result.rejected.join(', ')));
    } catch {
      setNotice(t('imComposer.pickerFailed'));
    } finally {
      setPicking(false);
    }
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (disabled) return;
    box.current?.flush();
    const { text, parts } = composer.latest();
    if (!fitsSendLimit(text, ownerSendFields(buildPayload(text, parts)))) { setNotice(t('imComposer.tooBig')); return; }
    if (await composer.submit()) onSent?.();
  };

  const images = parts.uploads.filter(item => item.kind === 'image');
  const uploadedFiles = parts.uploads.filter(item => item.kind === 'file');
  const chips = images.length + uploadedFiles.length + parts.pastes.length + parts.paths.length > 0;
  const uploading = parts.uploads.some(item => item.state === 'uploading');

  const captureButton = capture !== undefined && (
    <button type="button" className="imc-tool" data-testid={`${testId}-capture`} disabled={disabled || capturing || capture === null}
            aria-label={t('imComposer.capture')} title={capture ? t('imComposer.capture') : t('imComposer.captureGated')}
            onClick={() => { void runCapture(); }}>
      <Scissors aria-hidden />
    </button>
  );
  const formatToggle = rich && (
    <button type="button" className="imc-tool" data-testid={`${testId}-format`} aria-pressed={toolbar} disabled={disabled}
            aria-label={t('imComposer.format.toggle')} title={t('imComposer.format.toggle')}
            // Aa keeps the caret in the box (the bar formats what you type next).
            onMouseDown={event => event.preventDefault()} onClick={() => setToolbar(open => !open)}>
      <Type aria-hidden />
    </button>
  );
  const emojiButton = rich && (
    <span className="imc-emoji-wrap">
      <button type="button" className="imc-tool" data-testid={`${testId}-emoji`} aria-expanded={emoji} disabled={disabled}
              aria-label={t('imComposer.emoji')} title={t('imComposer.emoji')} onClick={() => setEmoji(open => !open)}>
        <Smile aria-hidden />
      </button>
      {emoji && (
        <span className="imc-emoji" role="menu">
          {COMPOSER_EMOJI.map(item => (
            <button key={item} type="button" role="menuitem" onClick={() => { box.current?.insertText(item); setEmoji(false); }}>{item}</button>
          ))}
        </span>
      )}
    </span>
  );
  const hiddenInputs = (
    <>
      <input ref={imageInput} type="file" accept="image/*" multiple hidden data-testid={`${testId}-image-input`}
             onChange={event => { addFiles([...(event.target.files ?? [])].map(file => ({ file })), 'pick'); event.target.value = ''; }} />
      <input ref={fileInput} type="file" multiple hidden data-testid={`${testId}-file-input`}
             onChange={event => { addFiles([...(event.target.files ?? [])].map(file => ({ file })), 'pick'); event.target.value = ''; }} />
    </>
  );
  // Accent only when there is something to send (im.md §9); neutral otherwise.
  const sendButton = (
    <button type="submit" className="cv-send" disabled={disabled || !composer.ready || composer.sending}
            data-ready={composer.ready && !disabled ? 'true' : undefined}
            aria-label={uploading ? t('imComposer.uploading') : sendLabel} title={uploading ? t('imComposer.uploading') : sendLabel}>
      <SendHorizontal aria-hidden />
    </button>
  );

  return (
    <form className={`cv-composer im-composer ${className}`} data-mode={rich ? mode : undefined} data-testid={testId} data-dragging={dragging ? 'true' : undefined}
          onSubmit={event => { void submit(event); }}
          onDragOver={event => { if (event.dataTransfer?.types?.includes('Files')) { event.preventDefault(); setDragging(true); } }}
          onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
          onDrop={onDrop}>
      {chips && (
        <div className="imc-chips" data-testid={`${testId}-chips`}>
          {images.length > 0 && (
            <div className="imc-tiles">
              {images.map(item => (
                <ImageTile key={item.id} name={item.name} src={item.previewUrl} screenshot={item.source === 'screenshot'} state={item.state}
                           error={item.error} onOpen={() => { if (item.previewUrl) zoomImage?.(item.previewUrl, item.name); }}
                           onRemove={() => remove(item.id)} testId={`imc-image-${item.id}`} />
              ))}
            </div>
          )}
          {parts.pastes.map(item => <PasteChip key={item.id} item={item} onRemove={() => remove(item.id)} testId={`imc-paste-${item.id}`} />)}
          {uploadedFiles.filter(item => item.paste).map(item => (
            <PasteChip key={item.id} item={{ type: 'pastedText', id: item.id, ...item.paste! }} state={item.state} error={item.error}
                       onRemove={() => remove(item.id)} testId={`imc-paste-${item.id}`} />
          ))}
          {(uploadedFiles.length > 0 || parts.paths.length > 0) && (
            <div className="imc-cards">
              {parts.paths.map(item => <FileChip key={item.id} {...pathChipProps(item)} onRemove={() => remove(item.id)} testId={`imc-path-${item.id}`} />)}
              {uploadedFiles.filter(item => !item.paste).map(item => (
                <FileChip key={item.id} name={item.name} size={item.size} state={item.state} error={item.error}
                          onRemove={() => remove(item.id)} testId={`imc-file-${item.id}`} />
              ))}
            </div>
          )}
        </div>
      )}
      {rich && (toolbar || selected) && (
        <div className="imc-toolbar" role="toolbar" aria-label={t('imComposer.format.label')} data-testid={`${testId}-toolbar`}>
          {FORMATS.map(item => (
            <button key={item.kind} type="button" aria-label={t(item.label)} title={t(item.label)} data-testid={`${testId}-format-${item.kind}`}
                    onMouseDown={event => event.preventDefault()} onClick={() => box.current?.format(item.kind)}>{item.icon}</button>
          ))}
          <span className="imc-format-separator" aria-hidden>|</span>
          <button type="button" aria-label={t('imComposer.format.clear')} title={t('imComposer.format.clear')} data-testid={`${testId}-format-clear`}
                  onMouseDown={event => event.preventDefault()} onClick={() => box.current?.format('clear')}>
            <RemoveFormatting aria-hidden />
          </button>
        </div>
      )}
      {rich ? (
        <RichTextBox ref={box} value={composer.text} onChange={text => composer.edit({ text })} onSubmit={() => { void submit(); }}
                     mentionBots={mentionBots} onPick={composer.mention} mentionNames={mentionNames}
                     onPaste={takePaste} placeholder={placeholder} disabled={disabled} testId={testId}
                     submitOn={editing ? 'mod-enter' : 'enter'} onEscape={onEscape} onSelectionChange={setSelected}
                     {...(onEditLast && !editing ? { onArrowUpEmpty: onEditLast } : {})} />
      ) : (
        <textarea ref={textareaRef} rows={rows} value={composer.text} placeholder={placeholder} aria-label={placeholder} disabled={disabled}
                  onChange={event => composer.edit({ text: event.target.value })}
                  onPaste={event => { takePaste(event.nativeEvent); }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); }
                  }} />
      )}
      {editing ? (
        <div className="cv-composer-row imc-row imc-edit-row">
          {formatToggle}
          {emojiButton}
          <span className="imc-fill" />
          <span className="imc-hint" data-testid={`${testId}-hint`}>{t('im.edit.hint')}</span>
          <button type="button" className="imc-edit-btn" data-testid={`${testId}-cancel`} onClick={onCancel}>{t('im.edit.cancel')}</button>
          <button type="submit" className="imc-edit-btn primary" data-testid={`${testId}-save`} disabled={disabled || !composer.ready || composer.sending}>
            {t(composer.sending ? 'im.edit.saving' : 'im.edit.save')}
          </button>
        </div>
      ) : rich ? (
        <div className="cv-composer-row imc-row">
          {/* im.md §9: attach (+), emoji, mention (@), format (Aa) on the left. Pictures
              and files on the Host go by path; a picture from elsewhere uploads. */}
          <button type="button" className="imc-tool" data-testid={`${testId}-attach`} disabled={disabled || picking || (!files && !upload)}
                  aria-label={t('imComposer.attach')} title={files ? t('imComposer.attach') : upload ? t('imComposer.attachBrowser') : t('imComposer.needsPath')}
                  onClick={() => { void pick(); }}>
            <Plus aria-hidden />
          </button>
          {captureButton}
          {emojiButton}
          {!hideMentionButton && (
            <button type="button" className="imc-tool" data-testid={`${testId}-at`} disabled={disabled}
                    aria-label={t('imComposer.mention')} title={t('imComposer.mention')}
                    onClick={() => (onMention ? onMention() : box.current?.insertText('@'))}>
              <AtSign aria-hidden />
            </button>
          )}
          {formatToggle}
          {hiddenInputs}
          {extra}
          <span className="imc-fill" />
          {notice && <span className="imc-notice" role="status">{notice}</span>}
          {tools}
          {sendButton}
        </div>
      ) : (
        <div className="cv-composer-row imc-row">
          {/* Pictures and files on the Host go by path (the desktop app knows
              them); a picture from elsewhere uploads. */}
          <button type="button" className="imc-tool" data-testid={`${testId}-image`} disabled={disabled || (!files && !upload)}
                  aria-label={t('imComposer.addImage')} title={files || upload ? t('imComposer.addImage') : t('imComposer.uploadUnavailable')}
                  onClick={() => imageInput.current?.click()}>
            <ImagePlus aria-hidden />
          </button>
          <button type="button" className="imc-tool" data-testid={`${testId}-attach`} disabled={disabled || picking || (!files && !upload)}
                  aria-label={t('imComposer.attach')} title={files ? t('imComposer.attach') : upload ? t('imComposer.attachBrowser') : t('imComposer.needsPath')}
                  onClick={() => { void pick(); }}>
            <Paperclip aria-hidden />
          </button>
          {captureButton}
          {hiddenInputs}
          {extra}
          <span className="imc-fill" />
          {notice && <span className="imc-notice" role="status">{notice}</span>}
          {sendButton}
        </div>
      )}
      {dragging && <div className="imc-drop" aria-hidden>{t('imComposer.drop')}</div>}
      {composer.failed && (
        <p className="cv-fail" role="alert">
          {failed?.label ?? failedLabel}{' '}
          <button type="button" className="cv-retry" data-testid={retryTestId} disabled={composer.sending}
                  onClick={() => void submit()}>{retryLabel}</button>
          {failed?.actions}
        </p>
      )}
    </form>
  );
}

/** An edit's draft (im.md §9, D-09): the words only, in memory, saved by `save`. */
export function useEditDraft(initial: string, save: (markdown: string) => Promise<boolean> | boolean): ScopeComposer {
  const [text, setText, latestText] = useLatestState(initial);
  const [sending, setSending, isSending] = useLatestState(false);
  const submit = useCallback(async () => {
    const markdown = latestText().trim();
    if (!markdown || isSending()) return false;
    setSending(true);
    try { return await save(markdown); } finally { setSending(false); }
  }, [save, latestText, isSending, setSending]);
  return useMemo<ScopeComposer>(() => ({
    text, also: false, sending, failed: false, parts: NO_PARTS, ready: text.trim().length > 0, mentions: [],
    latest: () => ({ text: latestText(), parts: NO_PARTS }),
    edit: next => { if (next.text !== undefined) setText(next.text); },
    editParts: () => undefined, mention: () => undefined, unmention: () => undefined, submit,
  }), [text, sending, submit, latestText, setText]);
}

/**
 * Inline edit of a sent message (im.md §9): the same composer in `edit`
 * mode, in place of the row's body, with "Esc to cancel · ⌘↵ to save".
 * `onSave` resolves true to close (an unchanged text closes too).
 */
export function ImEditComposer({ initialMarkdown, placeholder, testId, onSave, onCancel }: {
  initialMarkdown: string;
  placeholder: string;
  testId: string;
  onSave: (markdown: string) => Promise<boolean> | boolean;
  onCancel: () => void;
}) {
  const t = useT();
  const draft = useEditDraft(initialMarkdown, onSave);
  return (
    <ImComposer mode="edit" rich composer={draft} upload={null} placeholder={placeholder} testId={testId} retryTestId={`${testId}-retry`}
                failedLabel="" sendLabel={t('im.edit.save')} retryLabel="" className="imc-edit-box" onCancel={onCancel} />
  );
}

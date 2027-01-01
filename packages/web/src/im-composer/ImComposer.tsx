/**
 * The composer of a conversation, a thread, a card on the page Threads, a
 * bot's thread and an edit (v0.8.5): the one box (`ComposerBox`) with the
 * scope's draft (`ScopeComposer`), which lives with the caller.
 *
 * What goes in besides words:
 * - pictures: from "+", dropped on the pane, or pasted; a picture of the
 *   screen from "+" where this conversation can take one;
 * - a large paste: folded into a card that opens in place;
 * - files and folders: from "+" (a native dialog), dropped, or pasted as
 *   absolute paths.
 *
 * Nothing already on the Host is copied (owner decision): a file or folder
 * goes by its absolute path, an image as `localImage`, anything else as a
 * `file` / `folder` context item, exactly as the Host reads a Worker's. A
 * picture that is not on the Host can only be uploaded, through
 * `message.uploadAttachment` (`upload`); another file without a path asks to
 * be added in the app or pasted as a path. Paths come from the desktop app
 * (`gianDesktop.files`). A large paste is text up to the per-item cap.
 *
 * Enter sends, Shift+Enter is a new line. ↑ in an empty box edits your last
 * message (`onEditLast`). An edit keeps the words only: Enter is a new line,
 * ⌘↵ saves, Esc cancels.
 */
import { useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { Crop, Paperclip } from 'lucide-react';
import { RichTextBox, type RichTextBoxHandle } from './RichTextBox.js';
import type { ConversationActor } from '../conversations/shared-types.js';
import { ImageZoomContext } from '@gian/chat-ui';
import { MAX_MESSAGE_CONTEXT_ITEMS } from '@gian/shared';
import { MAX_FILE_BYTES, dedupeAttachmentName, isNativeImageMime } from '../attachments.js';
import { desktopBridge } from '../desktop-bridge.js';
import { useT } from '../i18n/index.js';
import { useWriting, type ScopeComposer } from '../conversations/scope-memory.js';
import { goBack, lastFocus, trailOf, type Trail } from '../ui/dialog-stack.js';
import { useLatestState } from '../utils/use-latest-state.js';
import { broughtAlong, useGoesAlong } from '../workbench/carry.js';
import { INTERRUPTED } from '../conversations/kept-drafts.js';
import { ComposerBox } from '../components/composer/ComposerBox.js';
import { canAsk, kindsOf, pathOf, useLongWait, type DroppedFile } from '../components/composer/local-things.js';
import { pastedFiles } from '../components/composer/paste.js';
import { AddButton, SendGroup, useFormatting, WriteTools, type AddItem } from '../components/composer/write-tools.js';
import { EmojiButton } from './emoji.js';
import { NO_PARTS } from './model.js';
import { FileChip, ImageTile, PasteChip, pathChipProps } from './ImChips.js';
import {
  buildPayload, classifyPaste, contextCount, fitsSendLimit, isScreenshotPaste, mimeForName, ownerSendFields, partId, releasePreviews, screenshotName, uploadFor, waitingFor,
  type ImParts, type ImUpload, type PathItem,
} from './model.js';
import { Alert, Button } from '../ui/index.js';
import { plainExcerpt } from '../utils/excerpt.js';
import { cx } from '../ui/cx.js';
import './im-composer.css';

export interface ImUploaded { path: string; name: string; mime: string; size: number }
/** Puts a clipboard image in the Host attachment store; null where this conversation has nowhere to put one. */
export interface ImUploader {
  (file: File): Promise<ImUploaded>;
  /** Where the Host shows a stored picture again: its preview after a restart. */
  urlOf?: (path: string) => string | null;
}

/** A file or folder on disk, to forward by its absolute path. */
interface LocalEntry { path: string; name: string; mime: string | null; folder: boolean; size: number; file: File | null }

const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

const localEntry = (file: File, folder: boolean): LocalEntry => {
  const path = pathOf(file);
  return { path, name: file.name || baseName(path), mime: folder ? null : file.type || null, folder, size: file.size, file: folder ? null : file };
};

/** The chips for entries on disk: images as tiles (`localImage` by path),
 *  files and folders as path cards. Paths already in the draft are skipped;
 *  `over`: there was no room for all of them. */
export function localParts(entries: readonly LocalEntry[], parts: ImParts, source: ImUpload['source']): { tiles: ImUpload[]; paths: PathItem[]; over: boolean } {
  const known = new Set<string>([...parts.paths.map(item => item.path), ...parts.uploads.flatMap(item => (item.path ? [item.path] : []))]);
  let room = MAX_MESSAGE_CONTEXT_ITEMS - contextCount(parts);
  const tiles: ImUpload[] = [];
  const paths: PathItem[] = [];
  let over = false;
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
    } else over = true;
  }
  return { tiles, paths, over };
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
  /** For the caller to put the caret into the box. */
  inputRef?: Ref<ComposerFocus | null>;
  /** A row of its own over the tools (the thread's "Also send to …"). */
  extra?: ReactNode;
  className?: string;
  /** After a send the Host took. */
  onSent?: () => void;
  disabled?: boolean;
  /** A picture of a part of the screen, null when cancelled; null instead of it: not here yet. */
  capture?: (() => Promise<File | null>) | null;
  mentionBots?: readonly ConversationActor[];
  /** One more tool, after the ones for writing (the translate toggle). */
  tools?: ReactNode;
  /** A failed send's own words and actions (a failed translation: Send original). */
  failure?: (composer: ScopeComposer) => { label: string; actions?: ReactNode } | null;
  /** What it is there for: a message, a reply, or an edit in the message's place. */
  mode?: ImComposerMode;
  /** ↑ in the empty box (im.md §11): opens your last message for edit; true when there was one. */
  onEditLast?: () => boolean;
  /** Edit mode: Esc or Cancel. */
  onCancel?: () => void;
}

export type ImComposerMode = 'compose' | 'thread' | 'edit';
/** What a caller may do with the box. */
export interface ComposerFocus { focus(): void }

export function ImComposer({
  composer, upload, placeholder, testId, retryTestId, failedLabel, sendLabel, retryLabel, inputRef, extra, className, onSent, disabled = false,
  capture, mentionBots = NOBODY, tools, failure, mode = 'compose', onEditLast, onCancel,
}: ImComposerProps) {
  const editing = mode === 'edit';
  // The picks are shown in the words (highlighted @Name), not as chips.
  const mentionNames = useMemo(() => mentionBots.filter(bot => composer.mentions.includes(bot.id)).map(bot => bot.name),
    [mentionBots, composer.mentions]);
  const failed = composer.failed ? failure?.(composer) ?? null : null;
  const box = useRef<RichTextBoxHandle>(null);
  useImperativeHandle(inputRef, () => ({ focus: () => box.current?.focus() }), []);
  const formatting = useFormatting();
  const onEscape = useCallback(() => {
    if (!editing || !onCancel) return false;
    onCancel();
    return true;
  }, [editing, onCancel]);
  const [capturing, setCapturing] = useState(false);
  const t = useT();
  const zoomImage = useContext(ImageZoomContext);
  const fileInput = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const { parts } = composer;
  const files = desktopBridge()?.files ?? null;

  const addLocal = (entries: readonly LocalEntry[], source: ImUpload['source']) => {
    if (entries.length === 0) return;
    // Room and duplicates against the draft as it is now (not as last
    // rendered): two quick adds never pass the cap or repeat a path.
    let over = false;
    composer.editParts(current => {
      const local = localParts(entries, current, source);
      over = local.over;
      return local.tiles.length + local.paths.length === 0 ? current
        : { ...current, uploads: [...current.uploads, ...local.tiles], paths: [...current.paths, ...local.paths] };
    });
    if (over) setNotice(t('composer.context.limitReached'));
  };

  /** Dropped or pasted, and the desktop can say what each is: until it does, a
   *  card with its name waits, and sending with it. One taken out meanwhile stays out. */
  const addAsked = async (things: readonly DroppedFile[], source: ImUpload['source']) => {
    const cards = things.map(({ file }) => waitingFor(file.name, source));
    composer.editParts(current => ({ ...current, uploads: [...current.uploads, ...cards] }));
    const kinds = await kindsOf(things);
    let kept = new Set<string>();
    composer.editParts(current => {
      kept = new Set(current.uploads.map(item => item.id));
      return { ...current, uploads: current.uploads.filter(item => !cards.some(card => card.id === item.id)) };
    }, { sameSend: true });
    const left = things.map(({ file }, at) => ({ file, kind: kinds[at]! })).filter((_, at) => kept.has(cards[at]!.id));
    addLocal(left.flatMap(({ file, kind }) => (kind === 'none' ? [] : [localEntry(file, kind === 'folder')])), source);
    const gone = left.filter(({ kind }) => kind === 'none');
    if (gone.length > 0) setNotice(t('imComposer.pickRejected').replace('{names}', gone.map(({ file }) => file.name).join(', ')));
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
  const addFiles = (chosen: readonly DroppedFile[], source: 'pick' | 'drop' | 'paste') => {
    setNotice(null);
    const asked = chosen.filter(({ file }) => canAsk(file));
    if (asked.length > 0) void addAsked(asked, source);
    addLocal(chosen.filter(({ file }) => !canAsk(file) && pathOf(file)).map(({ file, folder }) => localEntry(file, folder)), source);
    const pathless = chosen.flatMap(({ file }) => (pathOf(file) ? [] : [file]));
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
    const pasted = pastedFiles(event.clipboardData);
    if (pasted.length > 0) {
      event.preventDefault();
      addFiles(pasted.map(file => ({ file, folder: false })), 'paste');
      return true;
    }
    const text = event.clipboardData?.getData?.('text/plain') ?? '';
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

  const submit = async () => {
    if (disabled) return;
    box.current?.flush();
    const { text, parts } = composer.latest();
    if (!fitsSendLimit(text, ownerSendFields(buildPayload(text, parts)))) { setNotice(t('imComposer.tooBig')); return; }
    if (await composer.submit()) onSent?.();
  };
  /** An edit keeps the words: any length of them, and no picture. */
  const editPaste = (event: ClipboardEvent): boolean => {
    if (pastedFiles(event.clipboardData).length === 0) return false;
    event.preventDefault();
    setNotice(t('imComposer.wordsOnly'));
    return true;
  };
  const why = (error: string | null) => (error === INTERRUPTED ? t('imComposer.interrupted') : error);

  const waits = (item: ImUpload) => item.waiting === true && item.state === 'uploading';
  const showWaiting = useLongWait(parts.uploads.some(waits));
  const uploads = showWaiting ? parts.uploads : parts.uploads.filter(item => !waits(item));
  const images = uploads.filter(item => item.kind === 'image');
  const uploadedFiles = uploads.filter(item => item.kind === 'file');
  const chips = images.length + uploadedFiles.length + parts.pastes.length + parts.paths.length > 0;
  const uploading = parts.uploads.some(item => item.state === 'uploading' && !waits(item));

  const canAdd = Boolean(files || upload);
  const adds: AddItem[] = [
    { id: 'add-files', label: t('imComposer.attach'), icon: Paperclip, disabled: !canAdd, onSelect: () => { void pick(); } },
    ...(capture !== undefined ? [{
      id: 'add-screenshot', label: t('imComposer.capture'), icon: Crop, disabled: capture === null, ...(capture === null && { tip: t('imComposer.captureGated') }), onSelect: () => { void runCapture(); },
    }] : []),
  ];

  return (
    <ComposerBox className={cx('cv-composer', disabled && 'is-off', className)} testId={testId} mode={mode} onSubmit={() => { void submit(); }}
                 onFiles={editing || disabled ? null : (dropped: DroppedFile[]) => addFiles(dropped, 'drop')} typing={composer.text !== ''} hint={editing ? null : t('composer.hint.newLine')}>
      <div className="composer-text" {...useWriting(composer.scope)}>
        <RichTextBox ref={box} place={composer.scope} value={composer.text} onChange={text => composer.edit({ text })} onSubmit={() => { void submit(); }}
                     mentionBots={mentionBots} onPick={composer.mention} mentionNames={mentionNames} onPaste={editing ? editPaste : takePaste} placeholder={placeholder} disabled={disabled} testId={testId}
                     submitOn={editing ? 'mod-enter' : 'enter'} onEscape={onEscape} formatRow={formatting ? `${testId}-formatting` : null} {...(onEditLast && !editing ? { onArrowUpEmpty: onEditLast } : {})} />
      </div>
      {extra && <div className="composer-row">{extra}</div>}
      {chips && (
        <div className="composer-files" data-testid={`${testId}-chips`}>
          {images.map(item => {
            // A picture on your disk is not in the Host's store: only what was uploaded can come from there.
            const stored = item.path && (item.source === 'paste' || item.source === 'screenshot') ? upload?.urlOf?.(item.path) : null;
            const src = item.previewUrl ?? stored ?? null;
            return (
              <ImageTile key={item.id} name={item.name} src={src} screenshot={item.source === 'screenshot'} state={item.state}
                         error={why(item.error)} onOpen={() => { if (src) zoomImage?.(src, item.name); }}
                         onRemove={() => remove(item.id)} testId={`imc-image-${item.id}`} />
            );
          })}
          {parts.pastes.map(item => <PasteChip key={item.id} item={item} onRemove={() => remove(item.id)} testId={`imc-paste-${item.id}`} />)}
          {uploadedFiles.filter(item => item.paste).map(item => (
            <PasteChip key={item.id} item={{ type: 'pastedText', id: item.id, ...item.paste! }} state={item.state} error={why(item.error)}
                       onRemove={() => remove(item.id)} testId={`imc-paste-${item.id}`} />
          ))}
          {parts.paths.map(item => <FileChip key={item.id} {...pathChipProps(item)} onRemove={() => remove(item.id)} testId={`imc-path-${item.id}`} />)}
          {uploadedFiles.filter(item => !item.paste).map(item => (
            <FileChip key={item.id} name={item.name} size={item.size} state={item.state} waiting={waits(item)} error={why(item.error)}
                      onRemove={() => remove(item.id)} testId={`imc-file-${item.id}`} />
          ))}
        </div>
      )}
      {composer.elsewhere && (
        <Alert small className="composer-notice" data-testid={`${testId}-elsewhere`} action={(
          <>
            <Button size="sm" data-testid={`${testId}-elsewhere-add`} onClick={composer.elsewhere.add}>{t('imComposer.elsewhere.add')}</Button>
            <Button size="sm" variant="ghost" data-testid={`${testId}-elsewhere-drop`} onClick={composer.elsewhere.drop}>{t('imComposer.elsewhere.drop')}</Button>
          </>
        )}>
          {t('imComposer.elsewhere')} <q>{plainExcerpt(composer.elsewhere.text, 160)}</q>
        </Alert>
      )}
      {composer.failed && (
        <Alert small tone="danger" className="composer-notice" action={(
          <>
            <Button size="sm" data-testid={retryTestId} disabled={composer.sending}
                  onClick={() => void submit()}>{retryLabel}</Button>
            {failed?.actions}
          </>
        )}>
          {failed?.label ?? failedLabel}
        </Alert>
      )}
      <div className="composer-bar">
        {!editing && (
          <AddButton items={adds} busy={picking || capturing} disabled={disabled || (!canAdd && adds.length === 1)} testId={`${testId}-attach`}
                     hint={files ? undefined : t(upload ? 'imComposer.attachBrowser' : 'imComposer.needsPath')} />
        )}
        <WriteTools box={box} testId={testId} disabled={disabled} emoji={<EmojiButton box={box} testId={testId} disabled={disabled} />} mention={mentionBots.length > 0 ? t('imComposer.mention') : null} />
        {tools}
        <span className="spacer" />
        {notice && <span className="composer-note" role="status">{notice}</span>}
        {editing ? (
          <>
            <span className="composer-note" data-testid={`${testId}-hint`}>{t('im.edit.hint')}</span>
            <Button size="sm" data-testid={`${testId}-cancel`} onClick={onCancel}>{t('im.edit.cancel')}</Button>
            <Button size="sm" variant="primary" type="submit" data-testid={`${testId}-save`} disabled={disabled || !composer.ready || composer.sending}>
              {t(composer.sending ? 'im.edit.saving' : 'im.edit.save')}
            </Button>
          </>
        ) : <SendGroup label={uploading ? t('imComposer.uploading') : sendLabel} ready={composer.ready && !disabled && !composer.sending} />}
      </div>
      <input ref={fileInput} type="file" multiple hidden data-testid={`${testId}-file-input`}
             onChange={event => { addFiles([...(event.target.files ?? [])].map(file => ({ file, folder: false })), 'pick'); event.target.value = ''; }} />
    </ComposerBox>
  );
}

const NOBODY: readonly ConversationActor[] = [];
/** An edit's draft (im.md §9, D-09): the words only, in memory, saved by `save`. */
export function useEditDraft(initial: string, save: (markdown: string) => Promise<boolean> | boolean, name: string): ScopeComposer {
  const [text, setText, latestText] = useLatestState(() => broughtAlong<string>(name) ?? initial);
  useGoesAlong(name, text, text !== initial);
  const [sending, setSending, isSending] = useLatestState(false);
  const submit = useCallback(async () => {
    const markdown = latestText().trim();
    if (!markdown || isSending()) return false;
    setSending(true);
    try { return await save(markdown); } finally { setSending(false); }
  }, [save, latestText, isSending, setSending]);
  return useMemo<ScopeComposer>(() => ({
    scope: 'edit', text, also: false, sending, failed: false, parts: NO_PARTS, ready: text.trim().length > 0, mentions: [],
    latest: () => ({ text: latestText(), parts: NO_PARTS }),
    edit: next => { if (next.text !== undefined) setText(next.text); },
    editParts: () => undefined, mention: () => undefined, unmention: () => undefined, submit,
  }), [text, sending, submit, latestText, setText]);
}

/**
 * Inline edit of a sent message (im.md §9): the same composer in `edit`
 * mode, in place of the row's body, with "Esc to cancel · ⌘↵ to save".
 * `onSave` resolves true to close (an unchanged text closes too). The caret is
 * in it from the start, after the last word; closed, the focus goes back to
 * where it was: the message box after ↑, the button of the row after E or its menu.
 */
export function ImEditComposer({ initialMarkdown, placeholder, testId, onSave, onCancel }: {
  initialMarkdown: string;
  placeholder: string;
  testId: string;
  onSave: (markdown: string) => Promise<boolean> | boolean;
  onCancel: () => void;
}) {
  const t = useT();
  const draft = useEditDraft(initialMarkdown, onSave, testId);
  const box = useRef<ComposerFocus>(null);
  const from = useRef<Trail | null>(null);
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const trail = from.current ??= trailOf(lastFocus());
    box.current?.focus();
    place.current?.scrollIntoView?.({ block: 'nearest' });
    return () => goBack(trail);
  }, []);
  return (
    <div ref={place}>
      <ImComposer mode="edit" inputRef={box} composer={draft} upload={null} placeholder={placeholder} testId={testId} retryTestId={`${testId}-retry`}
                  failedLabel="" sendLabel={t('im.edit.save')} retryLabel="" className="imc-edit-box" onCancel={onCancel} />
    </div>
  );
}

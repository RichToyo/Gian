import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { MarkdownText } from '@gian/chat-ui';
import type { OpenAppPrefs } from '@gian/shared';
import { loadAbsoluteFile, loadFile } from '../api.js';
import type { SheetOpenWith } from '../components/Sheet.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationStore, waitForRunSettle } from '../operations/use-operations.js';
import '../operations/files.js';
import { languageForFile } from '../components/file-language.js';
import { movedEdits, setTabDirty } from '../workbench/dirty-tabs.js';
import '../styles/file-editor.css';
import { PreviewActions, unsupportedPreview } from './PreviewActions.js';

const CodeEditor = lazy(() => import('./CodeEditor.js').then(module => ({ default: module.CodeEditor })));

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
const PREVIEW_EXT = /\.(md|markdown|mdx|html?|svg)$/i;

/** SHA-256 of the UTF-8 text, hex (what the Host compares before saving). */
export async function textSha256(text: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

type LoadState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; base: string; sha: string | null; revision: number };

/**
 * A file of a working tree as a main-area tab (0.7.0 Files and editor): code
 * opens in Monaco; Markdown, HTML and SVG open in Preview with a Source |
 * Preview switch (Preview re-renders from the edited text); images show
 * only the image. Editing marks the tab unsaved and pins a preview tab;
 * ⌘S saves through the Host (refusing a file changed on disk since it was
 * opened, with Reload / Overwrite to choose). Nothing is saved on its own.
 * A file that belongs to no working tree (`workingTreeId` null, `path`
 * absolute) is the same, but only for reading: the Host saves in working trees.
 */
export function FileEditorTab({
  tabId,
  workingTreeId,
  path,
  rootPath,
  line,
  lineNonce = 0,
  onEdited,
  externalEditors,
  openApps,
  installedApps,
  onOpenWith,
  onConfigureEditors,
}: {
  rootPath?: string;
  tabId: string;
  workingTreeId: string | null;
  path: string;
  /** Reveal this line (from a link); a new nonce reveals it again. */
  line?: number | null;
  lineNonce?: number;
  /** The first edit (pins a preview tab). */
  onEdited?: () => void;
  externalEditors?: Array<{ id: string; name: string }>;
  openApps?: OpenAppPrefs;
  installedApps?: string[];
  onOpenWith?: (workingTreeId: string | null, path: string, target: SheetOpenWith) => void;
  onConfigureEditors?: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const operations = useOperationStore();
  const isImage = IMAGE_EXT.test(path);
  const unsupported = unsupportedPreview.test(path);
  const fullPath = rootPath ? rootPath.replace(/\/$/, '') + '/' + path : path;
  const rawUrl = workingTreeId === null ? `/api/files/raw?path=${encodeURIComponent(path)}`
    : `/api/working_trees/${encodeURIComponent(workingTreeId)}/raw?path=${encodeURIComponent(path)}`;
  const handleOpenTarget = useCallback((target: SheetOpenWith) => {
    if (onOpenWith) {
      onOpenWith(workingTreeId, path, target);
      return;
    }
    const file = workingTreeId === null ? { absolutePath: path } : { workingTreeId, path };
    if (target.kind === 'editor') {
      dispatch('files.openExternal', { ...file, target: { kind: 'editor', editorId: target.id } });
      return;
    }
    if (target.kind === 'app') {
      dispatch('files.openExternal', { ...file, target: { kind: 'app', app: target.app } });
      return;
    }
    if (target.name === 'browser' || target.name === 'gian-browser') {
      window.open(rawUrl, '_blank', 'noopener');
      return;
    }
    dispatch('files.openExternal', { ...file, target: { kind: 'builtin', builtin: target.name } });
  }, [dispatch, onOpenWith, path, rawUrl, workingTreeId]);
  const actions = (
    <PreviewActions
      path={fullPath}
      onOpenWith={handleOpenTarget}
      externalEditors={externalEditors}
      openApps={openApps}
      installedApps={installedApps}
      onConfigureEditors={onConfigureEditors}
    />
  );
  const [moved] = useState(() => movedEdits<{ load: LoadState; text: string | null; mode: 'source' | 'preview' }>(tabId));
  const [load, setLoad] = useState<LoadState>(moved?.load ?? { phase: 'loading' });
  const [text, setText] = useState<string | null>(moved?.text ?? null);
  const [mode, setMode] = useState<'source' | 'preview'>(() => moved?.mode ?? (PREVIEW_EXT.test(path) ? 'preview' : 'source'));
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'conflict' | 'failed'>('idle');
  const [saveError, setSaveError] = useState('');
  const textRef = useRef<string | null>(null);
  textRef.current = text;
  const loadRef = useRef(load);
  loadRef.current = load;
  const editedOnce = useRef(false);

  const read = useCallback(async () => {
    try {
      const file = await (workingTreeId === null ? loadAbsoluteFile(path) : loadFile(workingTreeId, path));
      if (!file || file.content.includes('\0')) throw new Error(t('editor.notReadable'));
      const sha = await textSha256(file.content);
      setLoad(previous => ({
        phase: 'ready',
        base: file.content,
        sha,
        revision: previous.phase === 'ready' ? previous.revision + 1 : 0,
      }));
      setText(file.content);
      setStatus('idle');
    } catch (error) {
      setLoad({ phase: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }, [path, t, workingTreeId]);

  useEffect(() => {
    if (isImage || unsupported || moved) return;
    setLoad({ phase: 'loading' });
    setText(null);
    void read();
  }, [isImage, unsupported, moved, read]);

  const dirty = load.phase === 'ready' && text !== null && text !== load.base;

  const save = useCallback(async (options: { overwrite?: boolean } = {}): Promise<boolean> => {
    const current = loadRef.current;
    const content = textRef.current;
    if (current.phase !== 'ready' || content === null) return true;
    if (workingTreeId === null || (content === current.base && !options.overwrite)) return true;
    setStatus('saving');
    setSaveError('');
    const run = dispatch('files.write', {
      workingTreeId,
      path,
      content,
      baseSha256: options.overwrite ? null : current.sha,
    });
    const settled = await waitForRunSettle(operations, run.id);
    if (settled.phase === 'confirmed') {
      const result = settled.result as { sha256?: string } | undefined;
      setLoad(previous => (previous.phase === 'ready'
        ? { ...previous, base: content, sha: result?.sha256 ?? previous.sha }
        : previous));
      setStatus('saved');
      return true;
    }
    const message = settled.error ?? t('editor.saveFailed');
    if (/changed on disk/.test(message)) {
      setStatus('conflict');
    } else {
      setStatus('failed');
      setSaveError(message);
    }
    return false;
  }, [dispatch, operations, path, t, workingTreeId]);

  useEffect(() => {
    setTabDirty(tabId, dirty ? () => save() : null, () => ({ load: loadRef.current, text: textRef.current, mode }));
  }, [dirty, mode, save, tabId]);
  useEffect(() => () => setTabDirty(tabId, null), [tabId]);

  const onChange = (next: string) => {
    setText(next);
    if (status === 'saved') setStatus('idle');
    if (!editedOnce.current && load.phase === 'ready' && next !== load.base) {
      editedOnce.current = true;
      onEdited?.();
    }
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    // ⌘S outside Monaco (the Preview): Monaco handles its own.
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (dirty) void save();
    }
  };

  if (unsupported || ((rootPath || workingTreeId === null) && load.phase === 'error' && load.message === t('editor.notReadable'))) {
    return (
      <div className="doc-view file-editor">
        <div className="fhead"><span>{languageForFile(path)}</span><span className="sp" />{actions}</div>
        <div className="doc-body">
          <PreviewActions
            fallback
            path={fullPath}
            onOpenWith={handleOpenTarget}
            externalEditors={externalEditors}
            openApps={openApps}
            installedApps={installedApps}
            onConfigureEditors={onConfigureEditors}
          />
        </div>
      </div>
    );
  }
  if (isImage) {
    return (
      <div className="doc-view file-editor" data-testid="file-editor">
        {actions && <div className="fhead"><span>{languageForFile(path)}</span><span className="sp" />{actions}</div>}
        <div className="doc-body file-image"><img src={rawUrl} alt={path.split('/').pop() ?? path} /></div>
      </div>
    );
  }

  const shown = text ?? (load.phase === 'ready' ? load.base : '');
  const canPreview = PREVIEW_EXT.test(path);
  const lines = shown ? shown.split('\n').length : 0;
  return (
    <div className="doc-view file-editor" data-testid="file-editor" onKeyDown={onKeyDown}>
      <div className="fhead">
        <span>{languageForFile(path)}</span>
        {load.phase === 'ready' && <span>{t('ide.file.lines').replace('{n}', String(lines))}</span>}
        {workingTreeId === null && load.phase === 'ready' && <span data-testid="file-read-only" title={t('files.readOnlyMore')}>{t('files.readOnly')}</span>}
        <span className="sp" />
        {status === 'saving' && <span className="file-state" data-testid="file-saving">{t('editor.saving')}</span>}
        {status === 'saved' && !dirty && <span className="file-state" data-testid="file-saved">{t('editor.saved')}</span>}
        {canPreview && (
          <span className="seg-sm" role="group" aria-label={t('ide.file.view')}>
            <button type="button" className={mode === 'source' ? 'on' : ''} aria-pressed={mode === 'source'}
                    data-testid="file-mode-source" onClick={() => setMode('source')}>{t('ide.file.source')}</button>
            <button type="button" className={mode === 'preview' ? 'on' : ''} aria-pressed={mode === 'preview'}
                    data-testid="file-mode-preview" onClick={() => setMode('preview')}>{t('ide.file.preview')}</button>
          </span>
        )}
        {actions}
      </div>
      {status === 'conflict' && (
        <div className="file-banner warn" role="alert" data-testid="file-conflict">
          <span>{t('editor.conflict')}</span>
          <button type="button" className="btn xs secondary" onClick={() => { void read(); }}>{t('editor.reload')}</button>
          <button type="button" className="btn xs ghost" onClick={() => { void save({ overwrite: true }); }}>{t('editor.overwrite')}</button>
        </div>
      )}
      {status === 'failed' && (
        <div className="file-banner danger" role="alert" data-testid="file-save-failed">
          <span>{t('editor.saveFailedWith').replace('{error}', saveError)}</span>
          <button type="button" className="btn xs secondary" onClick={() => { void save(); }}>{t('editor.retry')}</button>
        </div>
      )}
      <div className="doc-body file-body">
        {load.phase === 'loading' && <div className="sheet-empty"><span className="spinner" aria-hidden="true" /> {t('sheet.loading')}</div>}
        {load.phase === 'error' && <div className="sheet-empty" role="alert">{load.message}</div>}
        {load.phase === 'ready' && mode === 'preview' && canPreview && <FilePreview path={path} text={shown} />}
        {load.phase === 'ready' && (
          <div className="file-source" hidden={mode === 'preview' && canPreview}>
            <Suspense fallback={<div className="sheet-empty"><span className="spinner" aria-hidden="true" /> {t('sheet.loading')}</div>}>
              <CodeEditor
                path={path}
                modelKey={(workingTreeId ?? '').replace(/[^A-Za-z0-9_-]/g, '_')}
                readOnly={workingTreeId === null}
                value={load.base}
                revision={load.revision}
                onChange={onChange}
                onSave={() => { void save(); }}
                line={line ?? null}
                lineNonce={lineNonce}
              />
            </Suspense>
          </div>
        )}
      </div>
    </div>
  );
}

/** Preview of the edited text: Markdown rendered, HTML in a sandbox that
 *  runs no scripts, SVG as an image. */
function FilePreview({ path, text }: { path: string; text: string }) {
  const t = useT();
  if (/\.svg$/i.test(path)) {
    return (
      <div className="file-preview file-svg" data-testid="file-preview">
        <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`} alt={path.split('/').pop() ?? path} />
      </div>
    );
  }
  if (/\.html?$/i.test(path)) {
    return (
      <iframe
        className="file-preview file-html"
        data-testid="file-preview"
        title={t('editor.htmlPreview')}
        sandbox=""
        srcDoc={text}
      />
    );
  }
  return (
    <div className="file-preview md-preview" data-testid="file-preview">
      <MarkdownText>{text}</MarkdownText>
    </div>
  );
}

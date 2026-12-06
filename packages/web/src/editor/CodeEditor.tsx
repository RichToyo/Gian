import { useEffect, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import { useT } from '../i18n/index.js';
import { loadMonaco, monacoLanguageFor } from './monaco.js';

/** Whether the app shows its dark theme (Monaco follows). */
function prefersDark(): boolean {
  return document.body.getAttribute('data-theme') === 'dark';
}

/**
 * A file in Monaco: the app's warm theme and mono font, line numbers, no
 * minimap, ⌘F find, IntelliSense from the language workers. Markdown wraps
 * lines. ⌘S calls `onSave`. The text is uncontrolled: `value` seeds the
 * model, and a new `value` (a reload) replaces it.
 */
export function CodeEditor({
  path,
  value,
  revision,
  onChange,
  onSave,
  readOnly = false,
  line,
  lineNonce = 0,
  modelKey,
}: {
  /** Picks the language and identifies the model. */
  path: string;
  /** Keeps models of the same path in different trees apart. */
  modelKey?: string;
  value: string;
  /** Bumped when `value` was reloaded from disk and should replace the text. */
  revision: number;
  onChange: (text: string) => void;
  onSave: () => void;
  readOnly?: boolean;
  /** Reveal this line once the text is there; a new nonce reveals it again. */
  line?: number | null;
  lineNonce?: number;
}) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const callbacks = useRef({ onChange, onSave });
  callbacks.current = { onChange, onSave };
  const [failed, setFailed] = useState<string | null>(null);
  const settingValue = useRef(false);

  useEffect(() => {
    let disposed = false;
    let editor: Monaco.editor.IStandaloneCodeEditor | null = null;
    let model: Monaco.editor.ITextModel | null = null;
    void loadMonaco().then(monaco => {
      if (disposed || !hostRef.current) return;
      // The model's URI ends in the file's name, so the language workers
      // treat a .ts file as TypeScript (not as plain JavaScript).
      const uri = monaco.Uri.from({ scheme: 'file', path: `/${modelKey ?? 'gian'}/${path}`.replace(/\/+/g, '/') });
      monaco.editor.getModel(uri)?.dispose();
      model = monaco.editor.createModel(value, monacoLanguageFor(monaco, path), uri);
      editor = monaco.editor.create(hostRef.current, {
        model,
        theme: prefersDark() ? 'gian-warm-dark' : 'gian-warm',
        automaticLayout: true,
        minimap: { enabled: false },
        fontFamily: 'var(--font-mono), "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace',
        fontSize: 12.5,
        lineHeight: 21,
        lineNumbersMinChars: 3,
        padding: { top: 10, bottom: 16 },
        scrollBeyondLastLine: false,
        renderLineHighlight: 'line',
        glyphMargin: false,
        overviewRulerLanes: 0,
        hideCursorInOverviewRuler: true,
        overviewRulerBorder: false,
        stickyScroll: { enabled: false },
        scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
        wordWrap: /\.(md|markdown|mdx)$/i.test(path) ? 'on' : 'off',
        readOnly,
        fixedOverflowWidgets: true,
        smoothScrolling: true,
      });
      editorRef.current = editor;
      model.onDidChangeContent(() => {
        if (settingValue.current) return;
        callbacks.current.onChange(model!.getValue());
      });
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => callbacks.current.onSave());
      if (line && line > 0) {
        editor.revealLineInCenter(line);
        editor.setPosition({ lineNumber: line, column: 1 });
      }
    }).catch(error => {
      if (!disposed) setFailed(error instanceof Error ? error.message : String(error));
    });
    return () => {
      disposed = true;
      editorRef.current = null;
      editor?.dispose();
      model?.dispose();
    };
    // The editor lives as long as the file; `value` changes arrive below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, modelKey]);

  // A reload from disk replaces the text (without marking it edited).
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (revision === lastRevision.current) return;
    lastRevision.current = revision;
    const model = editorRef.current?.getModel();
    if (!model || model.getValue() === value) return;
    settingValue.current = true;
    model.setValue(value);
    settingValue.current = false;
  }, [revision, value]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);

  useEffect(() => {
    if (!line || line <= 0) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.revealLineInCenter(line);
    editor.setPosition({ lineNumber: line, column: 1 });
  }, [line, lineNonce]);

  if (failed) {
    return <div className="code-editor-failed" role="alert">{t('editor.loadFailed').replace('{error}', failed)}</div>;
  }
  return <div className="code-editor" ref={hostRef} data-testid="code-editor" />;
}

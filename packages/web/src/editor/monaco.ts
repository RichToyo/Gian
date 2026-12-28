/**
 * Monaco (VS Code's editor), bundled by Vite and loaded on the first file
 * that opens. Its language services run in web workers built from Vite
 * worker imports, so completions, hovers and type checking work in the
 * desktop app as in a browser.
 */
import type * as Monaco from 'monaco-editor';
import { followTheme } from './editor-theme.js';

export type MonacoApi = typeof Monaco;

let loading: Promise<MonacoApi> | null = null;

/** Loads Monaco once; later calls share the same promise. */
export function loadMonaco(): Promise<MonacoApi> {
  if (loading) return loading;
  loading = (async () => {
    const [monaco, editorWorker, tsWorker, jsonWorker, cssWorker, htmlWorker] = await Promise.all([
      import('monaco-editor'),
      import('monaco-editor/editor/editor.worker?worker'),
      import('monaco-editor/language/typescript/ts.worker?worker'),
      import('monaco-editor/language/json/json.worker?worker'),
      import('monaco-editor/language/css/css.worker?worker'),
      import('monaco-editor/language/html/html.worker?worker'),
    ]);
    (self as unknown as { MonacoEnvironment: Monaco.Environment }).MonacoEnvironment = {
      getWorker(_workerId: string, label: string) {
        if (label === 'typescript' || label === 'javascript') return new tsWorker.default();
        if (label === 'json') return new jsonWorker.default();
        if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker.default();
        if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker.default();
        return new editorWorker.default();
      },
    };
    followTheme(monaco);
    // One file at a time: the worker cannot see the rest of the project, so
    // its "cannot find module" errors would be noise. Syntax errors,
    // completions and hovers stay.
    for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
      defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
    }
    monaco.typescript.typescriptDefaults.setCompilerOptions({
      target: monaco.typescript.ScriptTarget.ESNext,
      module: monaco.typescript.ModuleKind.ESNext,
      moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
      jsx: monaco.typescript.JsxEmit.ReactJSX,
      allowJs: true,
      allowNonTsExtensions: true,
      esModuleInterop: true,
    });
    return monaco;
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

/** Monaco's language id for a file, by its extension. */
export function monacoLanguageFor(monaco: MonacoApi, path: string): string {
  const lower = path.toLowerCase();
  const name = lower.split('/').pop() ?? lower;
  for (const language of monaco.languages.getLanguages()) {
    if (language.filenames?.some(candidate => candidate.toLowerCase() === name)) return language.id;
  }
  for (const language of monaco.languages.getLanguages()) {
    if (language.extensions?.some(extension => name.endsWith(extension.toLowerCase()))) return language.id;
  }
  return 'plaintext';
}

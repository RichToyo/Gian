/**
 * Monaco (VS Code's editor), bundled by Vite and loaded on the first file
 * that opens. Its language services run in web workers built from Vite
 * worker imports, so completions, hovers and type checking work in the
 * desktop app as in a browser.
 */
import type * as Monaco from 'monaco-editor';
import { DARK_CANVAS_TOKENS } from '../theme-engine/dark-canvas.js';

export type MonacoApi = typeof Monaco;

let loading: Promise<MonacoApi> | null = null;

/** The app's warm look (mockup): background, line numbers, selection and
 *  a plum caret; for dark mode the same accents on the dark canvas. */
function defineThemes(monaco: MonacoApi): void {
  monaco.editor.defineTheme('gian-warm', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: '', foreground: '3d281a' },
      { token: 'comment', foreground: '918377', fontStyle: 'italic' },
      { token: 'keyword', foreground: '7c3b8b' },
      { token: 'string', foreground: '2b7440' },
      { token: 'number', foreground: 'ad5c15' },
      { token: 'regexp', foreground: 'ad5c15' },
      { token: 'type', foreground: '036884' },
      { token: 'type.identifier', foreground: '036884' },
      { token: 'identifier', foreground: '3d281a' },
      { token: 'delimiter', foreground: '6d594a' },
      { token: 'tag', foreground: '7c3b8b' },
      { token: 'metatag', foreground: '7c3b8b' },
      { token: 'attribute.name', foreground: '344f8f' },
      { token: 'attribute.value', foreground: '2b7440' },
      { token: 'strong', fontStyle: 'bold' },
      { token: 'emphasis', fontStyle: 'italic' },
      { token: 'variable', foreground: 'ad5c15' },
    ],
    colors: {
      'editor.background': '#fffbf3',
      'editor.foreground': '#3d281a',
      'editorGutter.background': '#fffbf3',
      'editorLineNumber.foreground': '#91837799',
      'editorLineNumber.activeForeground': '#8b4a9a',
      'editorCursor.foreground': '#8b4a9a',
      'editor.selectionBackground': '#8b4a9a2e',
      'editor.inactiveSelectionBackground': '#8b4a9a1a',
      'editor.selectionHighlightBackground': '#8b4a9a14',
      'editor.lineHighlightBackground': '#faf2e6',
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': '#3d281a12',
      'editorIndentGuide.activeBackground1': '#3d281a2e',
      'editorWhitespace.foreground': '#3d281a22',
      'editor.findMatchBackground': '#c87a1559',
      'editor.findMatchHighlightBackground': '#c87a152b',
      'editorWidget.background': '#fffbf3',
      'editorWidget.border': '#3d281a24',
      'widget.shadow': '#3d281a2e',
      'editorWidget.foreground': '#3d281a',
      'editorSuggestWidget.background': '#fffbf3',
      'editorSuggestWidget.border': '#3d281a1f',
      'editorSuggestWidget.foreground': '#3d281a',
      'editorSuggestWidget.selectedBackground': '#8b4a9a24',
      'editorSuggestWidget.selectedForeground': '#3d281a',
      'editorSuggestWidget.highlightForeground': '#8b4a9a',
      'editorSuggestWidget.focusHighlightForeground': '#8b4a9a',
      'list.activeSelectionForeground': '#3d281a',
      'list.hoverBackground': '#3d281a0d',
      'editorHoverWidget.background': '#fffbf3',
      'input.background': '#faf2e6',
      'input.border': '#3d281a1f',
      'input.foreground': '#3d281a',
      'inputOption.activeBorder': '#8b4a9a',
      'inputOption.activeBackground': '#8b4a9a24',
      focusBorder: '#8b4a9a80',
      'scrollbarSlider.background': '#3d281a1c',
      'scrollbarSlider.hoverBackground': '#3d281a30',
      'scrollbarSlider.activeBackground': '#3d281a40',
      'scrollbar.shadow': '#00000000',
      'editorBracketMatch.background': '#8b4a9a14',
      'editorBracketMatch.border': '#8b4a9a55',
      'editorOverviewRuler.border': '#00000000',
    },
  });
  monaco.editor.defineTheme('gian-warm-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: 'a39484', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'd3a1df' },
      { token: 'string', foreground: '98c79f' },
      { token: 'number', foreground: 'e3a06a' },
      { token: 'type', foreground: '7fc4d6' },
      { token: 'type.identifier', foreground: '7fc4d6' },
    ],
    colors: {
      'editor.background': DARK_CANVAS_TOKENS['surface.base'],
      'editor.foreground': DARK_CANVAS_TOKENS['code.fg'],
      'editorGutter.background': DARK_CANVAS_TOKENS['surface.base'],
      'editorWidget.background': DARK_CANVAS_TOKENS['surface.overlay'],
      'editorSuggestWidget.background': DARK_CANVAS_TOKENS['surface.overlay'],
      'editorHoverWidget.background': DARK_CANVAS_TOKENS['surface.overlay'],
      'editor.lineHighlightBackground': DARK_CANVAS_TOKENS['fill.subtle'],
      'editorCursor.foreground': '#d3a1df',
      'editor.selectionBackground': '#d3a1df33',
      'editorLineNumber.activeForeground': '#d3a1df',
      'editor.lineHighlightBorder': '#00000000',
      'editorSuggestWidget.selectedForeground': '#f3e9dd',
      'list.activeSelectionForeground': '#f3e9dd',
      'scrollbar.shadow': '#00000000',
    },
  });
}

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
    defineThemes(monaco);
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

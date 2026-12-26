import type { SheetTab } from '../components/sheet-model.js';

const CODE = /^(m?jsx?|cjs|html?|xml|ya?ml|toml|ini|sh|zsh|bash|fish|ps1|py|rb|go|rs|c|cc|cpp|h|hpp|m|mm|swift|java|kt|cs|php|pl|lua|sql|r|dart|vue|svelte|graphql|proto|patch|diff)$/;

/** A file's icon kind (the tab and path icons), by its extension. */
export function fileIcoKind(path: string): SheetTab['icoKind'] {
  const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  if (/^(md|markdown|mdx|txt|rtf|log|pdf|docx?|pages)$/.test(ext)) return 'md';
  if (ext === 'ts' || ext === 'mts' || ext === 'cts') return 'ts';
  if (ext === 'tsx' || ext === 'jsx') return 'tsx';
  if (ext === 'json' || ext === 'jsonc') return 'json';
  if (ext === 'css' || ext === 'scss' || ext === 'less') return 'css';
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico|svg|heic|tiff?)$/.test(ext)) return 'img';
  return CODE.test(ext) ? 'ts' : 'file';
}

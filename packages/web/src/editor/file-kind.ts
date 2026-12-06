import type { SheetTab } from '../components/sheet-model.js';

/** A file's icon kind (the tab and path icons), by its extension. */
export function fileIcoKind(path: string): SheetTab['icoKind'] {
  const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'md';
  if (ext === 'ts' || ext === 'mts' || ext === 'cts') return 'ts';
  if (ext === 'tsx' || ext === 'jsx') return 'tsx';
  if (ext === 'json' || ext === 'jsonc') return 'json';
  if (ext === 'css' || ext === 'scss' || ext === 'less') return 'css';
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/.test(ext)) return 'img';
  return 'ts';
}

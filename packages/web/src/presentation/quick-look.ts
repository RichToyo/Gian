/** Documents the app cannot show itself. On the Mac they open in Quick Look
 *  instead of a source tab full of binary. */
export const QUICK_LOOK_EXTENSIONS: ReadonlySet<string> = new Set([
  // spreadsheets, documents, slides
  'xlsx', 'xlsm', 'xls', 'numbers', 'ods',
  'docx', 'doc', 'pages', 'odt', 'rtf',
  'pptx', 'ppt', 'key', 'odp',
  'pdf',
  // media
  'mov', 'mp4', 'm4v', 'avi', 'mkv', 'webm',
  'mp3', 'm4a', 'wav', 'aiff', 'flac', 'ogg',
  'heic', 'tiff', 'tif', 'psd',
  // archives and design files
  'zip', 'dmg', 'sketch', 'usdz',
]);

export function prefersQuickLook(path: string): boolean {
  const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  return QUICK_LOOK_EXTENSIONS.has(ext);
}

/** Quick Look is a local macOS previewer: only for files on this Mac. */
export function canQuickLook(path: string | undefined): path is string {
  return typeof path === 'string'
    && path.startsWith('/')
    && !path.startsWith('/api/')
    && typeof window !== 'undefined'
    && typeof window.gianDesktop?.quickLook === 'function'
    && window.gianDesktop.platform === 'darwin';
}

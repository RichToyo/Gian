/**
 * A made-up home folder that answers like the Host's local folders
 * (docs/desktop-local-files.md), for the harness and the tests.
 */
export type FakeNode = string | { link: string; dir?: boolean | null } | { denied: true } | { package: true } | FakeFolder;
export interface FakeFolder { [name: string]: FakeNode }

export interface FakeLocalFiles {
  home: string;
  /** Changing it is changing the disk. */
  files: FakeFolder;
  /** Every request, as `list /path` or `search /root words`. */
  asked: string[];
  /** Answers a request; null when it is for something else. */
  respond: (url: string, signal?: AbortSignal | null) => Promise<{ status: number; body: unknown }> | null;
  /** `old`: a Host without these routes. `browser`: not the desktop app. */
  mode: 'desktop' | 'old' | 'browser';
  /** How long an answer takes, in ms. */
  delay: (route: string, path: string) => number;
  pageSize: number;
}

const HOME = '/Users/owner';
const PROTECTED = ['Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Library'];
const isFolder = (node: FakeNode | undefined): node is FakeFolder => typeof node === 'object' && !('link' in node) && !('denied' in node) && !('package' in node);
const kindOf = (node: FakeNode) => (typeof node === 'string' ? 'file' : 'link' in node ? 'link' : 'package' in node ? 'package' : 'folder');
const order = new Intl.Collator('en', { numeric: true });

export function fakeLocalFiles(files: FakeFolder, home = HOME): FakeLocalFiles {
  const at = (path: string): FakeNode | undefined => {
    if (path === home) return fake.files;
    if (!path.startsWith(`${home}/`)) return home.startsWith(path === '/' ? '/' : `${path}/`) ? { [home.slice(path === '/' ? 1 : path.length + 1).split('/')[0]!]: {} } : undefined;
    let node: FakeNode | undefined = fake.files;
    for (const part of path.slice(home.length + 1).split('/')) node = isFolder(node) ? node[part] : undefined;
    return node;
  };
  const entry = (folder: string, name: string, node: FakeNode) => {
    const kind = kindOf(node);
    const link = typeof node === 'object' && 'link' in node ? node as { link: string; dir?: boolean | null } : null;
    return {
      name, path: `${folder === '/' ? '' : folder}/${name}`, kind, hidden: name.startsWith('.'), size: 0,
      // A folder's time changes with what is in it.
      modTime: isFolder(node) ? `2026-12-01T00:00:00Z#${Object.keys(node).join('|')}` : '2026-12-01T00:00:00Z',
      linkTarget: link?.link ?? null, linkIsDir: link ? link.dir ?? null : null,
      isDir: kind === 'folder' || kind === 'package', isRegular: kind === 'file', isSymlink: kind === 'link', hasChildren: null,
    };
  };
  const list = (query: URLSearchParams) => {
    const path = query.get('path') || home;
    const node = at(path);
    if (node === undefined) return { status: 404, body: { error: 'not_found' } };
    if (typeof node === 'object' && 'denied' in node) return { status: 403, body: { error: 'permission_denied' } };
    if (!isFolder(node)) return { status: 400, body: { error: 'not_a_folder' } };
    const entries = Object.entries(node).map(([name, child]) => entry(path, name, child))
      .filter(item => query.get('includeHidden') === 'true' || !item.hidden)
      .sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || order.compare(a.name, b.name));
    const from = Number(query.get('cursor') || 0);
    const next = from + fake.pageSize;
    return { status: 200, body: { path, entries: entries.slice(from, next), truncated: next < entries.length, nextCursor: next < entries.length ? String(next) : '' } };
  };
  const search = (query: URLSearchParams) => {
    const root = query.get('root') || home;
    const words = (query.get('q') ?? '').toLowerCase();
    const start = at(root);
    if (start === undefined) return { status: 404, body: { error: 'not_found' } };
    if (typeof start === 'object' && 'denied' in start) return { status: 403, body: { error: 'permission_denied' } };
    const matches: Array<ReturnType<typeof entry> & { rank?: number }> = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    const walk = (folder: string, node: FakeFolder) => {
      for (const [name, child] of Object.entries(node)) {
        const item = entry(folder, name, child);
        if (folder === home && PROTECTED.includes(name)) { skipped.push({ path: item.path, reason: 'tcc' }); continue; }
        if (item.hidden && query.get('includeHidden') !== 'true') continue;
        if (name === 'node_modules' && query.get('includeIgnored') !== 'true') { skipped.push({ path: item.path, reason: 'ignored' }); continue; }
        const lower = name.toLowerCase();
        const initials = (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? []).map(word => word[0]!.toLowerCase()).join('');
        const rank = lower === words || lower.replace(/\.[^.]+$/, '') === words ? 0 : lower.startsWith(words) ? 1
          : new RegExp(`[^a-z0-9]${words.replace(/[^a-z0-9]/g, '\\$&')}`).test(lower) ? 2 : words.length > 1 && initials.includes(words) ? 3 : lower.includes(words) ? 4 : -1;
        if (rank >= 0) matches.push({ ...item, ...(rank ? { rank } : {}) });
        if (isFolder(child)) walk(item.path, child);
        else if (item.kind === 'folder') skipped.push({ path: item.path, reason: 'permission_denied' });
      }
    };
    if (isFolder(start)) walk(root, start);
    matches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.path.split('/').length - b.path.split('/').length || order.compare(a.path, b.path));
    const limit = Number(query.get('limit') || 100);
    return { status: 200, body: { matches: matches.slice(0, limit), truncated: matches.length > limit, limitHit: matches.length > limit, limits: matches.length > limit ? ['results'] : [], skipped, skippedCount: skipped.length, scannedCount: 0, elapsedMs: 1 } };
  };
  const answer = (route: string, query: URLSearchParams) => {
    if (fake.mode === 'old') return { status: 404, body: { message: 'no such route' } };
    if (fake.mode === 'browser') return { status: 401, body: { error: 'desktop_client_required' } };
    if (route === 'roots') return { status: 200, body: { roots: [{ name: 'Home', path: home, readOnly: true }] } };
    return route === 'list' ? list(query) : search(query);
  };
  const fake: FakeLocalFiles = {
    home, files, asked: [], mode: 'desktop', delay: () => 0, pageSize: 500,
    respond(url, signal) {
      const { pathname, searchParams } = new URL(url, 'http://gian.test');
      const route = pathname.startsWith('/api/local-fs/') ? pathname.slice('/api/local-fs/'.length) : null;
      if (!route) return null;
      const path = searchParams.get(route === 'search' ? 'root' : 'path') || home;
      fake.asked.push(route === 'roots' ? 'roots' : route === 'search' ? `search ${path} ${searchParams.get('q')}` : `list ${path}`);
      const wait = fake.delay(route, path);
      return new Promise((resolve, reject) => {
        const stop = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        if (signal?.aborted) { stop(); return; }
        signal?.addEventListener('abort', stop, { once: true });
        if (wait) setTimeout(() => resolve(answer(route, searchParams)), wait); else resolve(answer(route, searchParams));
      });
    },
  };
  return fake;
}

const APP = { package: true } as const;
/** What the pictures show. */
export const OWNER_HOME = (): FakeFolder => ({
  Code: {
    'acme-web': {
      src: { cart: { 'selectors.ts': '', 'store.ts': '' }, 'app.tsx': '' },
      test: { 'cart.test.ts': '' }, node_modules: { react: { 'index.js': '' } },
      '.gitignore': 'node_modules\n', 'package.json': '{}\n', 'README.md': '# acme-web\n\nStorefront for Acme.\n',
    },
    infra: { terraform: { 'main.tf': '', 'network.tf': '' }, 'README.md': '# infra\n' },
    'sketches 2026': { 'cart-flow.svg': '', 'checkout.svg': '' },
  },
  Design: {
    '0.8 mockups': { 'session-file.png': '', 'switcher.png': '' },
    'Brand guide.pdf': '', 'Cart icons.sketch': '', 'colours.json': '{\n  "ink": "#1d1c1d"\n}\n',
  },
  Desktop: { 'Screenshot 2026-12-10 at 18.02.png': '', 'cart notes.txt': 'Ask about returns.\n' },
  Documents: {
    Invoices: { '2026-11.pdf': '', '2026-12.pdf': '' },
    'Launch plan.md': '# Launch plan\n\n- Freeze the cart API\n- Write the release notes\n- Tell support\n', 'Cart review.docx': '',
  },
  Downloads: { 'playwright-report.zip': '', 'Gian.dmg': '' },
  Music: {}, Pictures: { 'Team day': { 'IMG_2041.heic': '' } },
  Notes: { Journal: { '2026-12-08.md': '', '2026-12-09.md': '' }, 'cart ideas.md': '# Cart ideas\n\nOne list for saved items and the cart.\n', 'Reading list.md': '' },
  Workspace: { scratch: {}, 'todo.md': '- [ ] Refactor the cart store\n' },
  '.config': { 'settings.json': '{}' }, '.zshrc': '',
  'Color Picker.app': APP,
  'current-project': { link: 'Code/acme-web', dir: true },
  'part 2.csv': '', 'part 10.csv': '', 'to-do.md': '# To do\n\n- Water the plants\n- Book the train\n',
});

/** The text of a made-up file, for `/api/files/content`. */
export function fakeText(files: FakeLocalFiles, path: string): string | null {
  let node: FakeNode | undefined = files.files;
  for (const part of path.slice(files.home.length + 1).split('/')) node = isFolder(node) ? node[part] : undefined;
  return typeof node === 'string' ? node : null;
}

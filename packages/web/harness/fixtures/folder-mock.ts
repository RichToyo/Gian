import { joinPath, trimSlash, type FolderApi } from '../../src/panels8/folder-nav.js';

/** Fixture folders: `{ '/Users/me/Downloads': ['a.zip', 'shots/'] }`
 *  (a trailing `/` marks a folder). */
export function createMockFolderApi(tree: Record<string, string[]>): FolderApi {
  return {
    capabilities: { browseAny: true },
    async list(path) {
      const names = tree[trimSlash(path)];
      if (!names) throw new Error(`No such folder: ${path}`);
      return names.map(name => {
        const dir = name.endsWith('/');
        const clean = dir ? name.slice(0, -1) : name;
        return { name: clean, dir, path: joinPath(path, clean) };
      });
    },
  };
}

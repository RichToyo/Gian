// FILE-012 — PUT /api/working_trees/:id/file saves an edited text file: an
// existing regular file inside the working tree, never under .git, never
// through a symlink, at most 1 MiB, refusing to overwrite a file changed on
// disk since the editor loaded it.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTestApp, type TestAppCtx } from './fixtures/test-app.js';

interface Ctx {
  appCtx: TestAppCtx;
  root: string;
  outside: string;
  treeId: string;
  cleanup: () => Promise<void>;
}

async function setup(files: Record<string, string> = {}): Promise<Ctx> {
  const appCtx = await makeTestApp();
  const root = mkdtempSync(join(tmpdir(), 'gian-file012-'));
  const outside = mkdtempSync(join(tmpdir(), 'gian-file012-outside-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  const workspaceId = randomUUID();
  appCtx.db.prepare('INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)').run(workspaceId, 'FILE-012', root);
  return {
    appCtx,
    root,
    outside,
    treeId: `ws:${workspaceId}`,
    cleanup: async () => {
      await appCtx.cleanup();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    },
  };
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function put(ctx: Ctx, body: unknown, treeId = ctx.treeId): Promise<Response> {
  return ctx.appCtx.fetch(`/api/working_trees/${treeId}/file`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('FILE-012: saves an existing file atomically and keeps its mode', async () => {
  const ctx = await setup({ 'src/guard.ts': 'export const a = 1;\n' });
  try {
    chmodSync(join(ctx.root, 'src/guard.ts'), 0o640);
    const res = await put(ctx, { path: 'src/guard.ts', content: 'export const a = 2;\n', base_sha256: sha('export const a = 1;\n') });
    assert.equal(res.status, 200);
    const body = await res.json() as { size: number; sha256: string };
    assert.equal(body.sha256, sha('export const a = 2;\n'));
    assert.equal(readFileSync(join(ctx.root, 'src/guard.ts'), 'utf8'), 'export const a = 2;\n');
    assert.equal(statSync(join(ctx.root, 'src/guard.ts')).mode & 0o777, 0o640);
    // No temporary file is left behind.
    assert.deepEqual(readdirSync(join(ctx.root, 'src')), ['guard.ts']);
    // Without a base hash the save goes through too.
    const again = await put(ctx, { path: 'src/guard.ts', content: 'x' });
    assert.equal(again.status, 200);
  } finally {
    await ctx.cleanup();
  }
});

test('FILE-012: refuses to overwrite a file changed on disk since it was loaded', async () => {
  const ctx = await setup({ 'a.txt': 'mine' });
  try {
    writeFileSync(join(ctx.root, 'a.txt'), 'theirs');
    const res = await put(ctx, { path: 'a.txt', content: 'edited', base_sha256: sha('mine') });
    assert.equal(res.status, 409);
    assert.equal((await res.json() as { error: string }).error, 'file changed on disk');
    assert.equal(readFileSync(join(ctx.root, 'a.txt'), 'utf8'), 'theirs');
  } finally {
    await ctx.cleanup();
  }
});

test('FILE-012: stays inside the working tree', async () => {
  const ctx = await setup({ 'a.txt': 'a', '.git/config': '[core]' });
  try {
    writeFileSync(join(ctx.outside, 'secret.txt'), 'secret');
    symlinkSync(join(ctx.outside, 'secret.txt'), join(ctx.root, 'link.txt'));
    symlinkSync(ctx.outside, join(ctx.root, 'outdir'));
    const cases: Array<[unknown, number, string]> = [
      [{ path: '../escape.txt', content: 'x' }, 400, 'path escapes working tree'],
      [{ path: 'outdir/secret.txt', content: 'x' }, 400, 'path escapes working tree'],
      [{ path: 'link.txt', content: 'x' }, 400, 'path escapes working tree'],
      [{ path: '.git/config', content: 'x' }, 400, 'git metadata is read-only'],
      [{ path: 'missing.txt', content: 'x' }, 404, 'file not found'],
      [{ path: '', content: 'x' }, 400, 'path required'],
      [{ path: 'a.txt' }, 400, 'expected path and content'],
      [{ path: 'a.txt', content: 'x', base_sha256: 'nope' }, 400, 'invalid base_sha256'],
    ];
    for (const [body, status, error] of cases) {
      const res = await put(ctx, body);
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal((await res.json() as { error: string }).error, error, JSON.stringify(body));
    }
    assert.equal(readFileSync(join(ctx.outside, 'secret.txt'), 'utf8'), 'secret');
    assert.equal(readFileSync(join(ctx.root, '.git/config'), 'utf8'), '[core]');

    const unknownTree = await put(ctx, { path: 'a.txt', content: 'x' }, 'ws:no-such-tree');
    assert.equal(unknownTree.status, 404);
  } finally {
    await ctx.cleanup();
  }
});

test('FILE-012: refuses a directory and content over 1 MiB', async () => {
  const ctx = await setup({ 'dir/a.txt': 'a', 'big.txt': 'b' });
  try {
    const dir = await put(ctx, { path: 'dir', content: 'x' });
    assert.equal(dir.status, 400);
    assert.equal((await dir.json() as { error: string }).error, 'not a file');
    const big = await put(ctx, { path: 'big.txt', content: 'x'.repeat(1024 * 1024 + 1) });
    assert.equal(big.status, 413);
    assert.equal(readFileSync(join(ctx.root, 'big.txt'), 'utf8'), 'b');
  } finally {
    await ctx.cleanup();
  }
});

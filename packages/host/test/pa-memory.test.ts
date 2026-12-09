import { readMemoryPage, searchMemory } from '../src/pa/cost/memory.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localDate, PaMemory } from '../src/pa/memory.js';

test('a bot memory is plain files: core memory, a dated journal and notes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new PaMemory(dir);
  const root = memory.ensure('bot-1', 'Release bot');
  assert.equal(root, join(dir, 'bots', 'bot-1', 'memory'));
  assert.ok(existsSync(join(root, 'journal')) && existsSync(join(root, 'notes')));
  assert.match(readFileSync(join(root, 'MEMORY.md'), 'utf8'), /^# Memory of Release bot/);
  memory.ensure('bot-1', 'Release bot');
  writeFileSync(join(root, 'MEMORY.md'), '# Memory\n\nThe owner ships on Fridays.\n');
  assert.match(readFileSync(join(root, 'MEMORY.md'), 'utf8'), /Fridays/, 'ensure never overwrites');

  const now = new Date(2026, 11, 5, 9, 30).getTime();
  const yesterday = now - 86_400_000;
  memory.journal('bot-1', 'Release bot', 'Owner: start the\nrelease', yesterday);
  memory.journal('bot-1', 'Release bot', 'Worker "Build" completed', now);
  const today = readFileSync(join(root, 'journal', localDate(now) + '.md'), 'utf8');
  assert.equal(today, `# Journal ${localDate(now)}\n\n- 09:30 Worker "Build" completed\n`);
  const primer = memory.primer('bot-1', 'Release bot', now);
  assert.match(primer, new RegExp('Your memory directory is ' + root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(primer, /ships on Fridays/);
  assert.match(primer, /Owner: start the release/, 'yesterday, on one line');
  assert.match(primer, /Worker "Build" completed/);
  assert.ok(primer.indexOf(localDate(yesterday)) < primer.indexOf(localDate(now)), 'oldest day first');

  assert.deepEqual(memory.list('bot-1').map((f) => f.path), [
    'MEMORY.md',
    `journal/${localDate(yesterday)}.md`,
    `journal/${localDate(now)}.md`,
  ]);
  const written = memory.write('bot-1', 'Release bot', 'notes/ci.md', '# CI\n');
  assert.equal(written.path, 'notes/ci.md');
  assert.equal(memory.read('bot-1', 'notes/ci.md').content, '# CI\n');
  assert.ok(memory.coreUpdatedAt('bot-1'));
});

test('the memory API stays inside the memory directory', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-memory-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new PaMemory(dir);
  const root = memory.ensure('bot', 'Bot');
  writeFileSync(join(dir, 'secret.md'), 'secret');
  symlinkSync(join(dir, 'secret.md'), join(root, 'notes', 'link.md'));
  for (const bad of ['../secret.md', '../../secret.md', join(dir, 'secret.md'), '.hidden.md', 'notes/../../x.md', 'MEMORY.txt', '', 'a/b/c/d/e.md']) {
    assert.throws(() => memory.read('bot', bad), /Invalid memory path|Markdown|too deep|not found/, bad);
    assert.throws(() => memory.write('bot', 'Bot', bad, 'x'), /Invalid memory path|Markdown|too deep/, bad);
  }
  assert.throws(() => memory.read('bot', 'notes/link.md'), /Invalid memory path/, 'a link out is refused');
  assert.throws(() => memory.write('bot', 'Bot', 'notes/link.md', 'x'), /Invalid memory path/);
  assert.equal(readFileSync(join(dir, 'secret.md'), 'utf8'), 'secret');
  assert.throws(() => memory.write('bot', 'Bot', 'notes/big.md', 'x'.repeat(100_001)), /too large/);
  assert.throws(() => memory.read('bot', 'notes/missing.md'), /not found/);
});

test('private memory lookup pages long lines and rejects a linked file outside the bot', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-pages-'));
  t.after(() => rmSync(dir, { recursive:true,force:true }));
  const memory = new PaMemory(dir);
  const root = memory.ensure('lookup','Lookup');
  memory.write('lookup','Lookup','notes/progress.md','one\ntwo\nthree');
  const scope = { kind:'dm' as const, botId:'lookup' };
  assert.deepEqual(searchMemory(memory,scope,'lookup','two',1).results,[{path:'notes/progress.md',start_line:2,end_line:2,excerpt:'two'}]);
  const page = readMemoryPage(memory,scope,'lookup',{path:'notes/progress.md',line:2,column:1,max_chars:3});
  assert.deepEqual(page.next,{line:3,column:0});
  assert.equal(page.text,'wo\n');
  assert.equal(readMemoryPage(memory,scope,'lookup',{path:page.path,...page.next!}).text,'three');
  const outside = join(dir,'private.md');
  writeFileSync(outside,'private');
  symlinkSync(outside,join(root,'notes','link.md'));
  assert.throws(()=>readMemoryPage(memory,scope,'lookup',{path:'notes/link.md',line:1}),/Invalid memory path/);
});

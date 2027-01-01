// With a stand-in for the browser, which speaks just enough of the protocol. No real browser is started.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { startBrowser } from './start-browser.mjs';

const STAND_IN = `
import { spawn } from 'node:child_process';
import { createReadStream, writeFileSync, writeSync } from 'node:fs';
const [folder, behaviour] = process.argv.slice(2);
// Like the updater: a process group of its own, all of the browser's pipes, and no hurry.
const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { detached: true, stdio: ['ignore', 1, 2, 3, 4] });
left.unref();
writeFileSync(folder + '/pids.json', JSON.stringify({ browser: process.pid, left: left.pid }));
let text = '';
createReadStream('', { fd: 3 }).on('data', data => {
  const messages = (text + data).split('\\0');
  text = messages.pop();
  for (const message of messages) {
    const { id, method } = JSON.parse(message);
    if (method === 'Target.createBrowserContext' && behaviour === 'crashes') process.exit(7);
    if (method === 'Browser.close' && behaviour === 'hangs') continue;
    const result = method === 'Browser.getVersion' ? { product: 'HeadlessChrome/1.0.0.0', userAgent: 'Stand-in', revision: '1' } : {};
    writeSync(4, JSON.stringify({ id, result }) + '\\0');
    if (method === 'Browser.close') process.exit(0);
  }
});
`;

const options = { skip: process.platform === 'win32', timeout: 20_000 };

/** The started stand-in, and whether what it left behind is still there. */
async function start(t, behaviour) {
  const folder = await mkdtemp(join(tmpdir(), 'gian-start-browser-'));
  const pids = async () => JSON.parse(await readFile(join(folder, 'pids.json'), 'utf8'));
  t.after(async () => {
    process.kill((await pids()).left, 'SIGKILL');
    await rm(folder, { recursive: true, force: true });
  });
  await writeFile(join(folder, 'browser.mjs'), STAND_IN);
  const executablePath = join(folder, 'browser');
  await writeFile(executablePath, `#!/bin/sh\nexec '${process.execPath}' '${folder}/browser.mjs' '${folder}' ${behaviour} "$@"\n`, { mode: 0o755 });
  return { browser: await startBrowser(() => chromium.launch({ executablePath })), pids };
}

test('closing ends with the browser, and leaves alone what still holds its pipes', options, async t => {
  const { browser, pids } = await start(t, 'ends');
  await browser.close();
  assert.equal(browser.isConnected(), false);
  assert.equal(process.kill((await pids()).left, 0), true, 'still alive');
});

test('a browser that crashes is noticed although its pipes are held', options, async t => {
  const { browser } = await start(t, 'crashes');
  await assert.rejects(browser.newContext(), /has been closed/);
  await assert.rejects(browser.close(), /didn't end by itself: exit code 7/);
});

test('a browser that hangs when it should close is reported', options, async t => {
  const { browser, pids } = await start(t, 'hangs');
  const closed = assert.rejects(browser.close(), /didn't end by itself: SIGKILL/);
  // Playwright does this after half a minute.
  setTimeout(async () => process.kill((await pids()).browser, 'SIGKILL'), 200);
  await closed;
});

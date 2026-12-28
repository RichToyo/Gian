// A connector from the page to the event (v0.8.4), with nothing made up between:
// a real Host with a data folder and socket of its own in a temporary folder,
// the real page on it in a headless browser, and /bin/sh for what the page says
// to paste. Adds a connector by keyboard and by mouse, runs what it shows as it
// was copied (the Host's script, then curl), and reads the event off the open
// page without a reload; then the heartbeat, an event that fails, a new token, "Unbind",
// and an MCP server that is tested. Fails if a token gets anywhere but the one
// place on the page, or if anything stays running.
// Usage: go build -tags sqlite_fts5 -o <file> ./cmd/gian-host   (in packages/host-go)
//        node harness/check-connectors.mjs <that file> [folder for pictures]
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer as listen } from 'node:net';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { WEB_DIR, launchBrowser } from './acceptance/lib.mjs';

const [binary, pictures] = process.argv.slice(2);
assert(binary, 'Usage: node harness/check-connectors.mjs <gian-host> [folder for pictures]');
const freePort = () => new Promise((done, fail) => {
  const probe = listen().once('error', fail).listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); });
});
/** Something a person sees, waited for, or the check fails and says what. */
const until = async (what, look, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const seen = await look();
    if (seen) return seen;
    assert(Date.now() < end, `Never seen: ${what}`);
    await new Promise(done => setTimeout(done, 50));
  }
};

// A blank and a quote in the path: what the page shows has to be quoted for the shell. /tmp keeps the socket's path short.
const folder = await mkdtemp("/tmp/gian it's ");
const data = join(folder, 'data');
await mkdir(join(folder, 'home'), { recursive: true });
const [hostPort, webPort] = [await freePort(), await freePort()];
const origin = `http://127.0.0.1:${webPort}`;
const env = {
  HOME: join(folder, 'home'), PATH: '/usr/bin:/bin', TMPDIR: folder, TZ: 'UTC', LANG: 'en_US.UTF-8',
  GIAN_DATA_DIR: data, GIAN_PORT: String(hostPort), GIAN_AUTH_REQUIRED: 'false', GIAN_ALLOWED_ORIGINS: origin,
  GIAN_DISABLE_AUTO_LEGACY_IMPORT: '1', GIAN_CATALOG_AUTO_SYNC: 'false',
};
const logs = [];
const host = spawn(resolve(binary), [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const stopped = new Promise(done => host.once('exit', done));
for (const stream of [host.stdout, host.stderr]) stream.on('data', chunk => logs.push(String(chunk)));
process.env.GIAN_HOST_PORT = String(hostPort);
process.env.GIAN_WEB_PORT = String(webPort);
let vite, browser;
const problems = [];
try {
  await until('the Host', () => fetch(`http://127.0.0.1:${hostPort}/health`).then(answer => answer.ok, () => host.exitCode !== null && assert.fail(`The Host stopped: ${logs.join('')}`)));
  for (const name of ['Ada', 'Ben']) {
    const made = await fetch(`http://127.0.0.1:${hostPort}/api/pa/bots`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    assert(made.ok, `A bot: ${made.status} ${await made.text()}`);
  }

  vite = await createServer({ root: WEB_DIR, configFile: join(WEB_DIR, 'vite.config.ts'), logLevel: 'error', clearScreen: false, server: { hmr: false } });
  await vite.listen();
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' });
  // What is copied stays in the page: the clipboard of this computer isn't ours.
  await context.addInitScript(() => { navigator.clipboard.writeText = async text => { window.copied_ = text; }; });
  // An error note of the app is a fault too, also one that has gone again.
  await context.exposeBinding('noted_', (_from, text) => { problems.push(`Note: ${text}`); });
  await context.addInitScript(() => {
    const notes = '.ui-toast-error, .ui-toast-warning, [role="alert"]', said = new WeakMap();
    const see = note => { const text = note.textContent.trim(); if (text && said.get(note) !== text) { said.set(note, text); window.noted_(text); } };
    new MutationObserver(changes => {
      for (const { target, addedNodes } of changes) {
        const note = (target.nodeType === 1 ? target : target.parentElement)?.closest(notes);
        if (note) see(note);
        for (const node of addedNodes) if (node.nodeType === 1) { if (node.matches(notes)) see(node); node.querySelectorAll(notes).forEach(see); }
      }
    }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'role'] });
  });
  const page = await context.newPage();
  page.on('pageerror', error => problems.push(`Page: ${error}`));
  page.on('console', line => logs.push(line.text()));
  const it = name => page.locator(`[data-testid="${name}"]`);
  const button = name => page.getByRole('button', { name, exact: true });
  const shoot = async name => { if (pictures) { await mkdir(pictures, { recursive: true }); await page.screenshot({ path: join(pictures, `${name}.png`) }); } };
  const copy = async at => { await page.evaluate(() => { window.copied_ = undefined; }); await at.click(); return until('something copied', () => page.evaluate(() => window.copied_)); };
  /** As pasted into a terminal of somebody whose shell knows nothing of Gian. */
  const paste = command => spawnSync('/bin/sh', ['-c', command], { cwd: '/', env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  /** The page has its parts in the row under its header. */
  const part = name => it(`conn8-tab-${name}`).click();
  const rows = () => it('conn8-event').evaluateAll(all => all.map(row => `${row.querySelector('.ui-row-label').textContent} | ${row.querySelector('[data-result]').textContent}`));
  const tokens = [];

  await page.goto(origin);
  await it('topbar-scope-connectors').click();
  await until('"nothing yet"', () => it('conn8-empty').isVisible());
  await shoot('1-nothing-yet');

  // Added by keyboard alone, with Enter from the name.
  await it('conn8-add-button').focus();
  await page.keyboard.press('Enter');
  await until('the dialog', () => it('conn8-add').isVisible());
  await it('conn8-add-name').focus();
  await page.keyboard.type('Build watcher');
  await page.keyboard.press('Enter');
  await until('the bots', async () => await it('conn8-add').getAttribute('data-step') === 'bots');
  await page.keyboard.press('Space');
  await it('conn8-add-wake').focus();
  await page.keyboard.press('Space');
  await it('conn8-add-next').focus();
  await page.keyboard.press('Enter');
  await until('the finished connector', () => it('conn8-finished').isVisible());
  const field = page.locator('.conn-token');
  tokens.push(await copy(field.getByRole('button', { name: /^Copy/ })));
  assert(tokens[0].length > 20, 'A token');
  assert(!(await page.content()).includes(tokens[0]), 'The token is hidden until somebody asks for it');
  await shoot('2-added');

  // The Host's own script, exactly as shown.
  const script = await copy(it('conn8-finished').getByTestId('conn8-snippet-copy'));
  assert(!script.includes(tokens[0]), 'No token in the command');
  assert(script.includes(folder.replace("'", `'\\''`)), 'The path is quoted');
  const sent = paste(script);
  assert.equal(sent.status, 0, `The script: ${sent.stderr}${sent.stdout}`);
  await until('the event, on the page behind the dialog', async () => !/No event yet/.test(await it('conn8-about').textContent()));
  await button('Done').click();
  assert(!(await page.content()).includes(tokens[0]), 'The token went with the dialog');
  assert(!(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).includes(tokens[0]), 'The page kept the token');
  await part('events');
  await until('the event in the list', async () => (await rows()).length === 1);
  assert.deepEqual(await rows(), ['build.done | Only listed']);
  await shoot('3-event');

  // The same with curl, then a sign of life, which is no event.
  await part('send');
  await it('conn8-send-curl').click();
  const curl = await copy(it('conn8-snippet-copy'));
  const again = paste(curl);
  assert.equal(again.status, 0, `curl: ${again.stderr}${again.stdout}`);
  const beat = paste(await copy(it('conn8-snippet-beat-copy')));
  assert.equal(beat.status, 0, `The heartbeat: ${beat.stderr}${beat.stdout}`);
  await part('events');
  await until('the event of curl', async () => (await rows()).length === 2);
  await part('bots');
  const life = page.locator('[data-testid^="conn8-life-"]');
  await until('that it is alive', async () => /Heartbeat just now/.test(await life.textContent()));
  await shoot('4-alive');
  await part('events');
  assert.equal((await rows()).length, 2, 'A heartbeat is no event');

  // Ada may be woken, but no agent is installed here: the script fails, and the page says why.
  const mine = page.locator('[data-testid^="conn8-menu-"]');
  await part('bots');
  await page.locator('[data-testid^="conn8-wake-"]').click();
  await until('that it wakes Ada', async () => await page.locator('[data-testid^="conn8-wakes-"]').textContent() === 'Wakes the bot');
  assert.notEqual(paste(script).status, 0, 'An event nobody took is no success for the script');
  await part('events');
  await until('the event that failed', async () => (await rows())[0]?.startsWith('build.done | Not delivered'));
  await shoot('5-not-delivered');

  // A new token: the script goes on, what has the old token doesn't.
  const post = token => new Promise((done, fail) => {
    const body = JSON.stringify({ id: `by-hand-${tokens.length}`, kind: 'heartbeat' });
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': body.length };
    request({ socketPath: join(data, 'run/gian-tool-v1.sock'), path: '/integrations/pa/events', method: 'POST', headers }, answer => done(answer.resume().statusCode)).once('error', fail).end(body);
  });
  assert.equal(await post(tokens[0]), 202, 'The token itself works');
  await part('bots');
  await mine.click();
  await page.getByRole('menuitem', { name: 'New token…' }).click();
  await button('New token').click();
  tokens.push(await copy(it('conn8-new-token').locator('.conn-token').getByRole('button', { name: /^Copy/ })));
  await shoot('6-new-token');
  await it('conn8-new-token-done').click();
  assert.notEqual(tokens[1], tokens[0]);
  assert.equal(await post(tokens[0]), 401, 'The old token is over');
  assert.equal(await post(tokens[1]), 202, 'The new one works');
  await page.locator('[data-testid^="conn8-wake-"]').click();
  await until('that it only lists again', async () => await page.locator('[data-testid^="conn8-wakes-"]').textContent() === 'Only listed');
  assert.equal(paste(script).status, 0, 'The script pasted before the new token still works');
  await part('events');
  await until('its event', async () => (await rows()).length === 4);
  await part('bots');

  // Unbound from Ada: nothing of it is left, and nothing gets in.
  await mine.click();
  await page.getByRole('menuitem', { name: 'Unbind…' }).click();
  await button('Unbind').click();
  await until('that it is gone', () => it('conn8-empty').isVisible());
  assert.notEqual(paste(script).status, 0, 'The script of a connector that is gone');
  assert.equal(await post(tokens[1]), 401, 'The token of a connector that is gone');

  // An MCP server that is a command: looked up when it is added, started once by Test, and stopped.
  const program = join(folder, 'my tools', 'notes.mjs');
  await mkdir(join(folder, 'my tools'));
  await writeFile(program, `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(process.argv[2], process.pid + '\\n');
const tools = [{ name: 'find_note', description: 'Finds a note' }, { name: 'read_note' }];
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } } : { tools };
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`);
  const starts = join(folder, 'starts');
  const started = () => readFile(starts, 'utf8').then(text => text.trim().split('\n').map(Number), () => []);
  await it('conn8-add-button').click();
  await it('conn8-add-name').fill('Notes');
  await it('conn8-add-kind-mcp').check();
  await it('conn8-add-kind-inbound').uncheck();
  await it('conn8-add-next').click();
  await page.getByRole('radio', { name: 'Command' }).click();
  await it('conn8-add-target').fill([process.execPath, program, starts].map(word => `"${word}"`).join(' '));
  await shoot('7-command');
  await it('conn8-add-next').click();
  const server = it('conn8-add-server');
  await until('that the command is there', async () => /Command found/.test(await server.textContent()));
  assert.deepEqual(await started(), [], 'Adding and looking start nothing');
  await it('conn8-add-test').click();
  await until('what the test found', async () => /It works: 2 tools\./.test(await server.textContent()));
  await shoot('8-tested');
  const pids = await started();
  assert.equal(pids.length, 1, 'Started once');
  await until('that it was stopped', () => { try { process.kill(pids[0], 0); return false; } catch { return true; } });
  await button('Done').click();
  await part('tools');
  await until('its tools on the page', async () => /find_note/.test(await it('conn8-tools').textContent()));
  await shoot('9-server');

  // The tokens are nowhere: not in what the Host logged, answers or stored, and not in the browser.
  const lists = await fetch(`http://127.0.0.1:${hostPort}/api/pa/bots`).then(answer => answer.json());
  for (const { id } of lists.bots ?? lists) logs.push(await fetch(`http://127.0.0.1:${hostPort}/api/pa/bots/${id}/connectors`).then(answer => answer.text()));
  logs.push(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }])), await page.content());
  await browser.close();
  host.kill('SIGTERM');
  await stopped;
  for (const token of tokens) {
    assert(!logs.join('').includes(token), 'A token in the logs, an answer or the page');
    for (const file of await readdir(folder, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) assert(!(await readFile(join(file.parentPath, file.name))).includes(token), `A token in ${file.name}`);
    }
  }
  console.log('A connector from the page to the event: all there.');
} finally {
  await browser?.close();
  await vite?.close();
  host.kill('SIGTERM');
  await stopped;
  await rm(folder, { recursive: true, force: true });
}
assert.deepEqual(problems, []);
process.exit(0);

// 0.8.2 acceptance (WS-0): approved mockups, read from a git ref into a temp
// directory (nothing is copied into this branch) and shot offline at
// 1440 x 900.
//
// Two kinds of mockup reference (`scene.mockup` in scenes.mjs):
//   `<file>#<state>`  a spec mockup, `<mockups path>/<file>.html`, opened with
//                     `?shot=1&theme=light|dark&state=<state>`; the `.win`
//                     element is shot (it is exactly 1440 x 900).
//   `skins#<scene>`   the skins preview (`<skins path>`), opened with the
//                     default light / dark skin, `mode=light|dark`, no
//                     simulated vibrancy; the review bar, caption and contrast
//                     readout are hidden and the window is pinned at 0,0 at
//                     1440 x 900 (the page is clipped to exactly that).
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileAllow, git, gitBytes, offlinePage } from './lib.mjs';

export const DEFAULT_SOURCE = {
  ref: 'origin/design/0.8.2-ui-spec',
  mockups: 'docs/releases/0.8.2/design/mockups',
  skins: 'docs/releases/0.8.2/design/skins/preview.html',
};

const SKINS_FRAME_CSS = `
  header.tool, .readout, .caption, .capline, .datacheck { display: none !important; }
  .stage { inset: 0 !important; padding: 0 !important; gap: 0 !important; background: none !important; }
  .stage-main { gap: 0 !important; }
  .win { position: fixed !important; left: 0 !important; top: 0 !important; flex: none !important; width: 1440px !important; height: 900px !important;
    border-radius: 0 !important; box-shadow: none !important; }
`;

/**
 * Copies the mockup files at `ref` into a new temp directory. Returns the
 * resolved commit and where each mockup kind landed.
 */
export async function extractMockups({ ref = DEFAULT_SOURCE.ref, mockups = DEFAULT_SOURCE.mockups, skins = DEFAULT_SOURCE.skins } = {}) {
  let commit;
  try { commit = git('rev-parse', '--verify', `${ref}^{commit}`); } catch {
    throw new Error(`Cannot resolve ${ref}. Fetch it first (git fetch origin) or pass --ref.`);
  }
  const dir = await mkdtemp(join(tmpdir(), 'gian-acceptance-mockups-'));
  const mockupDir = join(dir, 'mockups');
  await mkdir(mockupDir, { recursive: true });
  const files = git('ls-tree', '--name-only', `${commit}:${mockups}`).split('\n').filter(name => name.endsWith('.html'));
  for (const name of files) await writeFile(join(mockupDir, name), gitBytes('show', `${commit}:${mockups}/${name}`));
  let skinsFile = null;
  try {
    const bytes = gitBytes('show', `${commit}:${skins}`);
    skinsFile = join(dir, basename(skins));
    await writeFile(skinsFile, bytes);
  } catch { /* the ref has no skins preview: skins#… scenes report it */ }
  return { ref, commit, dir, mockupDir, skinsFile, files: files.map(name => name.replace(/\.html$/, '')), paths: { mockups, skins } };
}

/** The states a mockup offers: a spec mockup's review-bar `<option>`s, or the
 *  skins preview's Scene picker (`file` = `skins`). */
export async function mockupStates(source, file) {
  if (file === 'skins') {
    const html = await readFile(source.skinsFile, 'utf8');
    const picker = /<select id="pick-scene"[\s\S]*?<\/select>/.exec(html)?.[0] ?? '';
    return [...picker.matchAll(/<option value="([^"]+)">/g)].map(match => match[1]);
  }
  const html = await readFile(join(source.mockupDir, `${file}.html`), 'utf8');
  return [...html.matchAll(/<option value="([^"]+)">/g)].map(match => match[1]);
}

/** Describes a mockup reference for sheets and indexes. */
export function describeMockup(source, reference) {
  const [file, state] = reference.split('#');
  return file === 'skins'
    ? { file: source.paths.skins, state, label: `skins preview · ${state} · default skin` }
    : { file: `${source.paths.mockups}/${file}.html`, state, label: `${file}.html · ${state}` };
}

/** Shoots one mockup reference in one theme. Same record shape as a build shot. */
export async function shootMockup(browser, source, reference, theme, out) {
  const [file, state] = reference.split('#');
  const skins = file === 'skins';
  if (skins && !source.skinsFile) return { ok: false, stepError: `No skins preview at ${source.paths.skins} in ${source.ref}`, pageErrors: [], consoleErrors: [], blocked: [] };
  if (!skins && !source.files.includes(file)) return { ok: false, stepError: `No mockup ${file}.html in ${source.paths.mockups} at ${source.ref}`, pageErrors: [], consoleErrors: [], blocked: [] };
  const { context, page, blocked, pageErrors, consoleErrors } = await offlinePage(browser, fileAllow(source.dir), { colorScheme: theme, clock: false });
  let stepError = null;
  try {
    if (skins) {
      const query = new URLSearchParams({ mode: theme, light: 'default-light', dark: 'default-dark', scene: state, vib: '0' });
      await page.goto(`${pathToFileURL(source.skinsFile).href}?${query}`);
      await page.addStyleTag({ content: SKINS_FRAME_CSS });
      await page.evaluate(() => document.fonts.ready);
      const check = await page.textContent('#datacheck').catch(() => null);
      if (check !== null && !/matches/.test(check)) stepError = `skins preview data check: ${check.trim()}`;
      const options = await page.$$eval('#pick-scene option', nodes => nodes.map(node => node.value));
      if (!options.includes(state)) stepError = `skins preview has no scene "${state}" (has ${options.join(', ')})`;
    } else {
      await page.goto(`${pathToFileURL(join(source.mockupDir, `${file}.html`)).href}?shot=1&theme=${theme}&state=${encodeURIComponent(state)}`);
      const states = await page.$$eval('#mk-state option', nodes => nodes.map(node => node.value)).catch(() => []);
      if (states.length && !states.includes(state)) stepError = `${file}.html has no state "${state}" (has ${states.join(', ')})`;
    }
    await page.waitForTimeout(200);
    if (skins) await page.screenshot({ path: out, animations: 'disabled', clip: { x: 0, y: 0, width: 1440, height: 900 } });
    else await page.locator('.win').first().screenshot({ path: out, animations: 'disabled' });
  } catch (error) {
    stepError = stepError ?? String(error?.message ?? error).split('\n')[0].slice(0, 300);
  }
  await context.close();
  return { ok: !stepError && pageErrors.length === 0 && blocked.length === 0, stepError, pageErrors, consoleErrors, blocked };
}

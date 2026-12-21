// 0.8.2 acceptance (WS-6a): the skin sweep. Shoots every skin of the
// catalog on five hero screens, each skin in its own mode, then composes
// contact sheets (one row per skin, one column per screen): a full sheet
// per mode, and per mode one sheet for the solid and one for the gradient
// skins (easier to read).
//
//   node packages/web/harness/acceptance/skins-sweep.mjs [--out <dir>] [--only skin,skin] [--glass]
//
// The frame is opaque (a browser has no vibrancy) unless --glass plays the
// macOS app (`&glass=mac`, translucent skins over a fixed wallpaper).
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { composeContact } from './compose.mjs';
import { git, launchBrowser, outputDir, parseArgs, shootBuildScene, shortSha, startHarnessServer, WEB_DIR, writeJson } from './lib.mjs';
import { SCENES } from './scenes.mjs';

/** The hero screens: IM channel with a thread, Settings › General, an
 *  Agents detail, a bot page and Connectors. */
export const SWEEP_SCENES = ['im-thread', 'settings-general', 'agents-ready', 'bot-page', 'settings-connectors'];

const args = parseArgs(process.argv.slice(2), ['glass']);
const catalog = JSON.parse(readFileSync(join(WEB_DIR, 'src/styles/skins/skins.json'), 'utf8')).skins;
const only = (args.only ?? '').split(',').filter(Boolean);
const skins = catalog.filter(skin => only.length === 0 || only.includes(skin.id));
const scenes = SWEEP_SCENES.map(id => {
  const scene = SCENES.find(entry => entry.id === id);
  if (!scene) throw new Error(`sweep scene ${id} is not in scenes.mjs`);
  return scene;
});
const out = await outputDir(args.out, 'gian-skins-sweep');
const head = git('rev-parse', 'HEAD');

const server = await startHarnessServer();
const browser = await launchBrowser();
const records = [];
try {
  for (const skin of skins) {
    for (const scene of scenes) {
      const query = `${scene.query ?? ''}&${skin.mode === 'dark' ? 'darkskin' : 'lightskin'}=${skin.id}&mode=${skin.mode}${args.glass ? '&glass=mac' : ''}`;
      const file = `${skin.id}--${scene.id}.png`;
      const result = await shootBuildScene(browser, server, { ...scene, query }, skin.mode, join(out, file));
      records.push({ skin: skin.id, mode: skin.mode, kind: skin.sidebar.kind, scene: scene.id, file, ok: result.ok, stepError: result.stepError, pageErrors: result.pageErrors });
      console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${skin.id} ${scene.id}${result.stepError ? ` STEP ${result.stepError}` : ''}${result.pageErrors.length ? ` PAGEERRORS ${JSON.stringify(result.pageErrors)}` : ''}`);
    }
  }
  const sheet = async (name, rows) => {
    if (rows.length === 0) return;
    const items = rows.flatMap(skin => records.filter(record => record.skin === skin.id)
      .map(record => ({ file: join(out, record.file), label: `${skin.name} · ${record.scene}${record.ok ? '' : ' (failed)'}` })));
    await composeContact(browser, { out: join(out, name), items, columns: scenes.length, width: 400 });
  };
  for (const mode of ['light', 'dark']) {
    const inMode = skins.filter(skin => skin.mode === mode);
    await sheet(`sweep-${mode}.png`, inMode);
    await sheet(`sweep-${mode}-solid.png`, inMode.filter(skin => skin.sidebar.kind === 'solid'));
    await sheet(`sweep-${mode}-gradient.png`, inMode.filter(skin => skin.sidebar.kind === 'gradient'));
  }
} finally {
  await browser.close();
  await server.close();
}

const failed = records.filter(record => !record.ok);
await writeJson(join(out, 'sweep.json'), { kind: 'skins-sweep', commit: head, glass: !!args.glass, viewport: '1440x900', scenes: SWEEP_SCENES, records });
await writeFile(join(out, 'SWEEP.md'), [
  '# Skin sweep',
  '',
  `Commit \`${shortSha(head)}\`, 1440 x 900, ${skins.length} skins x ${scenes.length} screens, each skin in its own mode, ${args.glass ? 'macOS frame (glass)' : 'opaque frame (browser)'}.`,
  '',
  `| Skin | Mode | Sidebar | ${scenes.map(scene => `\`${scene.id}\``).join(' | ')} |`,
  `|---|---|---|${scenes.map(() => '---').join('|')}|`,
  ...skins.map(skin => `| ${skin.name} | ${skin.mode} | ${skin.sidebar.kind} | ${scenes.map(scene => {
    const record = records.find(entry => entry.skin === skin.id && entry.scene === scene.id);
    return record ? `[${record.ok ? 'png' : 'png (failed)'}](${record.file})` : '';
  }).join(' | ')} |`),
  '',
].join('\n'));
console.log(`${records.length - failed.length}/${records.length} sweep shots ok -> ${out}`);
if (failed.length) process.exitCode = 1;

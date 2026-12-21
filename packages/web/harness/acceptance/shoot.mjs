// 0.8.2 acceptance (WS-0): shoots the build side of every registry scene in
// light and dark at 1440 x 900, offline, into a directory outside the repo.
//
// Usage (from the repository root):
//   node packages/web/harness/acceptance/shoot.mjs [--out <dir>] [--only id,prefix] [--themes light,dark] [--probe] [--real-clock]
//   node packages/web/harness/acceptance/shoot.mjs --list      (the scene list as Markdown)
//
// Writes <out>/<id>-<theme>.png, contact sheets <out>/contact-<theme>-<n>.png
// (24 thumbnails each), <out>/index.json and <out>/INDEX.md.
// Exits 1 if any scene had a page error or a failed step.
// Needs @gian/shared and @gian/chat-ui built first (see the acceptance README).
import { join } from 'node:path';
import { SCENES, selectScenes, validateScenes } from './scenes.mjs';
import { git, launchBrowser, outputDir, parseArgs, shootBuildScene, shortSha, startHarnessServer, THEMES, writeJson } from './lib.mjs';
import { writeFile } from 'node:fs/promises';
import { composeContact } from './compose.mjs';

const args = parseArgs(process.argv.slice(2), ['probe', 'list', 'real-clock']);
validateScenes();

if (args.list) {
  console.log('| Scene | Surface (audit.md §4) | Mockup |');
  console.log('|---|---|---|');
  for (const scene of SCENES) console.log(`| \`${scene.id}\` | ${scene.surface} | ${scene.skip ? `not shot: ${scene.skip}` : scene.mockup ? `\`${scene.mockup}\`` : 'baseline only'} |`);
  process.exit(0);
}

const only = (args.only ?? '').split(',').filter(Boolean);
const themes = (args.themes ?? THEMES.join(',')).split(',').filter(theme => THEMES.includes(theme));
const scenes = selectScenes(only);
if (scenes.length === 0) throw new Error(`No scene matches --only ${args.only}`);
const out = await outputDir(args.out, 'gian-acceptance-shots');
const head = git('rev-parse', 'HEAD');
const dirty = git('status', '--porcelain', '--', 'packages/web').length > 0;

const server = await startHarnessServer();
const browser = await launchBrowser();
const records = [];
try {
  for (const theme of themes) {
    for (const scene of scenes) {
      const file = `${scene.id}-${theme}.png`;
      const result = await shootBuildScene(browser, server, scene, theme, join(out, file), { clock: !args['real-clock'], probe: !!args.probe });
      records.push({ scene: scene.id, theme, file, surface: scene.surface, mockup: scene.mockup ?? null, ...result });
      const notes = [result.stepError && `STEP ${result.stepError}`, result.pageErrors.length && `PAGEERRORS ${JSON.stringify(result.pageErrors)}`,
        result.blocked.length && `blocked=${result.blocked.length}`, result.rawKeys?.length && `RAWKEYS ${result.rawKeys.join(',')}`].filter(Boolean).join(' ');
      console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${theme} ${scene.id}${notes ? ` ${notes}` : ''}`);
      if (args.probe) console.log(`     testids: ${result.testids.join(' ')}`);
    }
  }
  for (const theme of themes) {
    const shots = records.filter(record => record.theme === theme);
    for (let start = 0, n = 1; start < shots.length; start += 24, n += 1) {
      await composeContact(browser, { out: join(out, `contact-${theme}-${n}.png`), items: shots.slice(start, start + 24).map(record => ({ file: join(out, record.file), label: `${record.scene}${record.ok ? '' : ' (failed)'}` })) });
    }
  }
} finally {
  await browser.close();
  await server.close();
}

const failed = records.filter(record => !record.ok);
await writeJson(join(out, 'index.json'), { kind: 'build', commit: head, dirty, viewport: '1440x900', records });
const lines = [
  '# Acceptance build shots',
  '',
  `Commit \`${shortSha(head)}\`${dirty ? ' (with local changes in packages/web)' : ''}, 1440 x 900, light and dark, offline harness.`,
  '',
  '| Scene | Surface | Mockup | Light | Dark |',
  '|---|---|---|---|---|',
  ...scenes.map(scene => {
    const cell = theme => {
      const record = records.find(entry => entry.scene === scene.id && entry.theme === theme);
      return record ? `[${record.ok ? 'png' : 'png (failed)'}](${record.file})` : '';
    };
    return `| \`${scene.id}\` | ${scene.surface} | ${scene.mockup ? `\`${scene.mockup}\`` : 'baseline only'} | ${cell('light')} | ${cell('dark')} |`;
  }),
  '',
];
await writeFile(join(out, 'INDEX.md'), `${lines.join('\n')}`);
console.log(`${records.length - failed.length}/${records.length} shots ok -> ${out}`);
if (failed.length) process.exitCode = 1;

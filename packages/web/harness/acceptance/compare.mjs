// 0.8.2 acceptance (WS-0): for every registry scene with a mockup, shoots the
// approved mockup and the build in light and dark at 1440 x 900, offline, and
// writes a `mockup | build` sheet and a pixel-diff overlay per scene and theme.
//
// Usage (from the repository root):
//   node packages/web/harness/acceptance/compare.mjs [--out <dir>] [--only id,prefix] [--themes light,dark]
//     [--ref <git ref>] [--mockups <path>] [--skins <path>] [--threshold 40] [--build-dir <shoot.mjs output>] [--real-clock]
//
// Defaults: --ref origin/design/0.8.2-ui-spec, --mockups docs/releases/0.8.2/design/mockups,
// --skins docs/releases/0.8.2/design/skins/preview.html, --out $TMPDIR/gian-acceptance-compare.
// The mockups are read from the ref into a temp dir; nothing is written to the repo.
// Writes <out>/{mockup,build,sheets}/…, <out>/index.json and <out>/INDEX.md.
// Exits 1 if a scene had a page error, a failed step, a missing mockup, an
// external request, or a mockup and build of different sizes.
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { selectScenes, validateScenes } from './scenes.mjs';
import { git, launchBrowser, outputDir, parseArgs, shootBuildScene, shortSha, startHarnessServer, THEMES, writeJson } from './lib.mjs';
import { DEFAULT_SOURCE, describeMockup, extractMockups, mockupStates, shootMockup } from './mockups.mjs';
import { composeDiff, composeSheet } from './compose.mjs';

const args = parseArgs(process.argv.slice(2), ['real-clock', 'keep-mockups']);
validateScenes();
const only = (args.only ?? '').split(',').filter(Boolean);
const themes = (args.themes ?? THEMES.join(',')).split(',').filter(theme => THEMES.includes(theme));
const threshold = Number(args.threshold ?? 40);
const scenes = selectScenes(only).filter(scene => scene.mockup);
if (scenes.length === 0) throw new Error(`No scene with a mockup matches --only ${args.only ?? '(all)'}`);

const out = await outputDir(args.out, 'gian-acceptance-compare');
for (const sub of ['mockup', 'build', 'sheets']) await mkdir(join(out, sub), { recursive: true });
const source = await extractMockups({ ref: args.ref ?? DEFAULT_SOURCE.ref, mockups: args.mockups ?? DEFAULT_SOURCE.mockups, skins: args.skins ?? DEFAULT_SOURCE.skins });
const head = git('rev-parse', 'HEAD');
const dirty = git('status', '--porcelain', '--', 'packages/web').length > 0;
const buildTag = `${shortSha(head)}${dirty ? '+local' : ''}`;
console.log(`mockups: ${source.ref} @ ${shortSha(source.commit)} (${source.files.join(', ')}${source.skinsFile ? ', skins preview' : ''})`);
console.log(`build:   HEAD @ ${buildTag}`);

// Mockup states no scene compares against yet (coverage for later workstreams).
const referenced = new Set(selectScenes([]).filter(scene => scene.mockup).map(scene => scene.mockup));
const unmapped = [];
for (const file of [...source.files, ...(source.skinsFile ? ['skins'] : [])]) {
  for (const state of await mockupStates(source, file)) if (!referenced.has(`${file}#${state}`)) unmapped.push(`${file}#${state}`);
}

const exists = file => stat(file).then(() => true, () => false);
const server = await startHarnessServer();
const browser = await launchBrowser();
const records = [];
try {
  for (const theme of themes) {
    for (const scene of scenes) {
      const name = `${scene.id}-${theme}`;
      const mockupFile = join(out, 'mockup', `${name}.png`);
      const buildFile = join(out, 'build', `${name}.png`);
      const mockup = await shootMockup(browser, source, scene.mockup, theme, mockupFile);
      const reused = args['build-dir'] && await exists(join(args['build-dir'], `${name}.png`));
      const build = reused
        ? (await copyFile(join(args['build-dir'], `${name}.png`), buildFile), { ok: true, stepError: null, pageErrors: [], consoleErrors: [], blocked: [], reused: true })
        : await shootBuildScene(browser, server, scene, theme, buildFile, { clock: !args['real-clock'] });
      const described = describeMockup(source, scene.mockup);
      let diff = null;
      if (await exists(mockupFile) && await exists(buildFile)) {
        await composeSheet(browser, {
          left: mockupFile, right: buildFile, out: join(out, 'sheets', `${name}-sheet.png`),
          leftLabel: `MOCKUP  ${described.label} · ${theme} · ${shortSha(source.commit)}`,
          rightLabel: `BUILD  ${scene.id} · ${theme} · ${buildTag}`,
        });
        diff = await composeDiff(browser, { mockup: mockupFile, build: buildFile, out: join(out, 'sheets', `${name}-diff.png`), threshold });
      }
      const ok = mockup.ok && build.ok && !!diff && diff.sameSize;
      records.push({ scene: scene.id, theme, surface: scene.surface, mockup: scene.mockup, mockupFile: described.file, note: scene.note ?? null, ok,
        diffRatio: diff ? Number(diff.ratio.toFixed(4)) : null, sameSize: diff?.sameSize ?? null, mockupResult: mockup, buildResult: build });
      const problems = [mockup.stepError && `MOCKUP ${mockup.stepError}`, mockup.pageErrors.length && `MOCKUP PAGEERRORS ${JSON.stringify(mockup.pageErrors)}`,
        mockup.blocked.length && `MOCKUP EXTERNAL ${mockup.blocked.length}`, build.stepError && `BUILD ${build.stepError}`,
        build.pageErrors.length && `BUILD PAGEERRORS ${JSON.stringify(build.pageErrors)}`, diff && !diff.sameSize && 'SIZE mockup and build differ'].filter(Boolean).join(' ');
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${theme} ${scene.id} <- ${scene.mockup}${diff ? ` diff ${(diff.ratio * 100).toFixed(1)}%` : ''}${problems ? ` ${problems}` : ''}`);
    }
  }
} finally {
  await browser.close();
  await server.close();
  if (!args['keep-mockups']) await rm(source.dir, { recursive: true, force: true });
}

const failed = records.filter(record => !record.ok);
await writeJson(join(out, 'index.json'), {
  kind: 'compare', viewport: '1440x900', threshold, build: { commit: head, dirty }, mockups: { ref: source.ref, commit: source.commit, ...source.paths }, unmapped, records,
});
const pct = record => (record?.diffRatio == null ? 'n/a' : `${(record.diffRatio * 100).toFixed(1)}%`);
const cell = (scene, theme) => {
  const record = records.find(entry => entry.scene === scene.id && entry.theme === theme);
  if (!record) return '';
  const name = `${scene.id}-${theme}`;
  return `[sheet](sheets/${name}-sheet.png) · [diff](sheets/${name}-diff.png) ${pct(record)}${record.ok ? '' : ' **failed**'}`;
};
const lines = [
  '# Acceptance comparison',
  '',
  `Mockups: \`${source.ref}\` @ \`${shortSha(source.commit)}\`. Build: \`${buildTag}\`. 1440 x 900, offline. Diff threshold ${threshold} (max channel delta); the percentage is the share of pixels over it.`,
  '',
  'Review each row: **match**, **accepted deviation** (with a reason) or **fix**. Only match or accepted deviation passes.',
  '',
  '| Scene | Mockup | Light | Dark | Review |',
  '|---|---|---|---|---|',
  ...scenes.map(scene => `| \`${scene.id}\` | \`${scene.mockup}\`${scene.note ? ` (${scene.note})` : ''} | ${themes.includes('light') ? cell(scene, 'light') : ''} | ${themes.includes('dark') ? cell(scene, 'dark') : ''} | |`),
  '',
  unmapped.length ? `Mockup states with no scene yet: ${unmapped.map(entry => `\`${entry}\``).join(', ')}.` : 'Every mockup state has a scene.',
  '',
];
await writeFile(join(out, 'INDEX.md'), lines.join('\n'));
console.log(`${records.length - failed.length}/${records.length} comparisons ok -> ${out}`);
if (unmapped.length) console.log(`unmapped mockup states: ${unmapped.join(', ')}`);
if (failed.length) process.exitCode = 1;

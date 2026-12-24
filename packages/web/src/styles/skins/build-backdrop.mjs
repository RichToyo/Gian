// Generates backdrop-skins.css (the window gradient of every built-in skin)
// from skins.json with the theme engine (src/theme-engine/skin-backdrops.ts).
//
//   node packages/web/src/styles/skins/build-backdrop.mjs           write backdrop-skins.css
//   node packages/web/src/styles/skins/build-backdrop.mjs --check   exit 1 if stale
//   node packages/web/src/styles/skins/build-backdrop.mjs --report <file.json>
//                                                                   also write the contrast report
//
// The engine is TypeScript; Node 24 runs it with its built-in type
// stripping. The engine imports its siblings as `./x.js` (the web
// package's convention), so a small resolve hook maps those to `./x.ts`.
// test/theme-engine-core.test.ts regenerates the file and diffs it.
import { readFileSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

register(`data:text/javascript,${encodeURIComponent(`
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL && context.parentURL.endsWith('.ts')) {
    const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
  }
  return next(specifier, context);
}`)}`);

const here = dirname(fileURLToPath(import.meta.url));
const engine = await import(pathToFileURL(join(here, '../../theme-engine/skin-backdrops.ts')).href);
const data = JSON.parse(readFileSync(join(here, 'skins.json'), 'utf8'));
const out = join(here, 'backdrop-skins.css');
const next = engine.renderBackdropCss(data);

const reportAt = process.argv.indexOf('--report');
if (reportAt > 0) {
  const file = process.argv[reportAt + 1];
  const report = data.skins.map(skin => {
    const result = engine.skinBackdrop(skin, data);
    const pack = results => results.map(r => ({ id: r.id, ratio: Number(r.ratio.toFixed(3)), min: r.min, pass: r.pass }));
    return {
      id: skin.id, mode: skin.mode, kind: skin.sidebar.kind, band: result.band, style: result.style,
      on: pack(result.chrome.results), onCorrections: result.chrome.corrections,
      off: pack(result.off.results), offCorrections: result.off.corrections,
      content: pack(result.content),
    };
  });
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wrote ${file}`);
}

if (process.argv.includes('--check')) {
  const current = readFileSync(out, 'utf8');
  if (current !== next) {
    console.error('backdrop-skins.css is stale: run node packages/web/src/styles/skins/build-backdrop.mjs');
    process.exit(1);
  }
  console.log(`backdrop-skins.css ok (${data.skins.length} skins)`);
} else {
  writeFileSync(out, next);
  console.log(`wrote ${out}`);
}

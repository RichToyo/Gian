// Token discipline for the Admin Console (same rules as the design package's
// admin-console-lint): outside the TOKENS blocks of src/admin/styles/*.css,
// and in every inline style / icon size of the console and auth TSX, there
// are no colour literals and no length literals except 0, 1px/2px strokes,
// 100vh and percentages. Every var(--x) must be defined.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\(|\b(white|black|red|blue|green|gray|grey)\b(?![-\w])/;
const LEN = /(?<![\w-])(\d*\.?\d+)(px|rem|em|vh|vw|dvh|ms|s)\b/g;
const ALLOWED = new Set(['1px', '2px', '100vh']);
const LOCAL_HOOKS = new Set(['--bot-c', '--seg-c']);

function files(dir: string, test: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name), test) : test.test(entry.name) ? [join(dir, entry.name)] : []);
}

/** Splits CSS into token blocks (literals allowed) and the rest. */
export function splitTokens(css: string) {
  const blocks: string[] = [];
  const rest = css.replace(/\/\* =+ TOKENS[^*]*\*\/([\s\S]*?)\/\* =+ END TOKENS[^*]*\*\//g, (_, block: string) => { blocks.push(block); return ''; });
  return { tokens: blocks.join('\n'), rest: rest.replace(/\/\*[\s\S]*?\*\//g, '') };
}

export function lintCss(css: string) {
  const problems: string[] = [];
  const { tokens, rest } = splitTokens(css);
  const defined = new Set([...tokens.matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]!));
  const bp = tokens.match(/--bp-phone:\s*(\d+px)/)?.[1];
  rest.split('\n').forEach((line, index) => {
    if (/^\s*@media/.test(line)) {
      const width = line.match(/max-width:\s*(\d+px)/)?.[1];
      if (width && width !== bp) problems.push(`line ${index + 1}: @media breakpoint ${width} must equal --bp-phone (${bp})`);
      return;
    }
    if (/^\s*(src|unicode-range):/.test(line)) return; // @font-face file URLs and code points
    if (COLOR.test(line)) problems.push(`line ${index + 1}: colour literal: ${line.trim().slice(0, 100)}`);
    for (const match of line.matchAll(LEN)) if (!ALLOWED.has(match[0]) && !/^0(px)?$/.test(match[0])) problems.push(`line ${index + 1}: literal ${match[0]}: ${line.trim().slice(0, 100)}`);
    for (const match of line.matchAll(/var\((--[\w-]+)/g)) if (!defined.has(match[1]!) && !LOCAL_HOOKS.has(match[1]!)) problems.push(`line ${index + 1}: undefined token ${match[1]}`);
  });
  const light = tokens.slice(tokens.indexOf('[data-theme="light"]'), tokens.indexOf('[data-theme="dark"]'));
  const dark = tokens.slice(tokens.indexOf('[data-theme="dark"]'), tokens.indexOf('color-scheme: dark'));
  const names = (text: string) => new Set([...text.matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]!));
  const L = names(light), D = names(dark);
  for (const name of L) if (!D.has(name)) problems.push(`${name} is defined for light but not dark`);
  for (const name of D) if (!L.has(name)) problems.push(`${name} is defined for dark but not light`);
  return { problems, defined };
}

export function lintTsx(source: string, defined: Set<string>) {
  const problems: string[] = [];
  for (const match of source.matchAll(/style=\{([^}]*\}?)\}/g)) {
    const style = match[1]!;
    if (COLOR.test(style.replace(/var\(--[\w-]+\)/g, ''))) problems.push(`colour literal in style: ${style}`);
    for (const length of style.matchAll(LEN)) problems.push(`length literal ${length[0]} in style: ${style}`);
    if (/:\s*-?\d+(\.\d+)?\s*[,}]/.test(style)) problems.push(`numeric (px) value in style: ${style}`);
  }
  for (const match of source.matchAll(/'(var\((--[\w-]+)\))'/g)) if (!defined.has(match[2]!) && !LOCAL_HOOKS.has(match[2]!)) problems.push(`undefined token ${match[2]}`);
  for (const match of source.matchAll(/\b(size|strokeWidth|width|height)=\{\d/g)) problems.push(`literal ${match[0]}`);
  return problems;
}

describe('Admin Console token discipline', () => {
  const cssFiles = files(join(root, 'src/admin'), /\.css$/);
  const css = cssFiles.map(file => readFileSync(file, 'utf8')).join('\n');
  const { problems, defined } = lintCss(css);

  it('keeps every colour and length in the token blocks', () => {
    expect(cssFiles.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it('adopts the Option A Hearth token block verbatim', () => {
    const block = css.slice(css.indexOf('/* ===================== TOKENS ===================== */'), css.indexOf('/* =================== END TOKENS =================== */'));
    expect(block).toContain('--accent-h: 35; --accent-c: 0.14;');
    expect(block).toContain('--bg: oklch(0.955 0.020 80);');
    expect(block).toContain('--bg: oklch(0.150 0.006 60);');
    expect(block).toContain('--bp-phone: 720px;');
  });

  it('uses no literal colours or lengths in console and auth TSX', () => {
    const sources = [...files(join(root, 'src/admin'), /\.tsx$/), ...files(join(root, 'src/features/auth'), /\.tsx$/)];
    const found = sources.flatMap(file => lintTsx(readFileSync(file, 'utf8'), defined).map(problem => `${file.slice(root.length + 1)}: ${problem}`));
    expect(found).toEqual([]);
  });

  it('catches literals (self-test)', () => {
    const bad = lintCss('/* ===================== TOKENS ===================== */ :root { --a: 4px; --bp-phone: 720px; } [data-theme="light"] { --c: oklch(1 0 0); } [data-theme="dark"] { --c: oklch(0 0 0); color-scheme: dark; } /* =================== END TOKENS =================== */\n.x { padding: 6px; color: #fff; margin: var(--nope); }\n@media (max-width: 700px) {}');
    expect(bad.problems).toHaveLength(4);
    expect(lintTsx('<i style={{ width: 12, color: \'#000\' }} /><X size={16} />', new Set())).toHaveLength(3);
  });

  it('makes no requests to other origins', () => {
    const sources = [...files(join(root, 'src'), /\.(ts|tsx|css)$/), join(root, 'index.html')].map(file => readFileSync(file, 'utf8')).join('\n');
    expect(sources).not.toMatch(/https?:\/\/(?!mock\.local)[a-z]/i);
    expect(sources).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });
});

#!/usr/bin/env node
// Makes src/components/composer/emoji-list.ts from Unicode's emoji-test.txt:
//   node packages/web/scripts/emoji-list.mjs <emoji-test.txt> [newest emoji version, 17]
// The newest version is the one macOS draws, not the file's: an emoji the
// system has no picture for would show as an empty box. The names, groups and
// order are Unicode's (licence: public/emoji/UNICODE-LICENSE.txt), the pictures
// the system's own.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [source, newest = '17'] = process.argv.slice(2);
if (!source) throw new Error('Which emoji-test.txt?');
const text = readFileSync(source, 'utf8');
const version = /^# Version: ([\d.]+)$/m.exec(text)?.[1];
if (!version) throw new Error('Not an emoji-test.txt');

const TONES = /[\u{1F3FB}-\u{1F3FF}]/u;
const LIGHT = '\u{1F3FB}';
const groups = [];
/** The light one of each emoji that comes in skin tones, by its plain name. */
const light = new Map();
for (const line of text.split('\n')) {
  const group = /^# group: (.+)$/.exec(line)?.[1];
  if (group) { groups.push({ name: group, list: [] }); continue; }
  const found = /^([0-9A-F ]+?)\s*; fully-qualified\s*# \S+ E([\d.]+) (.+)$/.exec(line);
  if (!found || Number(found[2]) > Number(newest)) continue;
  const emoji = String.fromCodePoint(...found[1].split(' ').map(code => parseInt(code, 16)));
  const name = found[3].trim();
  if (TONES.test(emoji)) {
    // One tone for everybody in the picture: "waving hand: light skin tone".
    if (!/[\u{1F3FC}-\u{1F3FF}]/u.test(emoji) && /^[^:]+: (?:[^:]+, )?light skin tone$/.test(name)) light.set(name.replace(/(?:: |, )light skin tone$/, ''), emoji);
    continue;
  }
  // Signs of Japanese shops and song sheets: characters of another script.
  if (/^(?:Japanese .+ button|part alternation mark|wavy dash)$/.test(name)) continue;
  groups.at(-1).list.push({ emoji, name });
}

const shown = groups.filter(group => group.list.length > 0);
const lines = group => group.list.map(({ emoji, name }) => `${emoji}${light.has(name) ? `|${light.get(name)}` : ''} ${name}`).join('\n');
const out = `// Made by packages/web/scripts/emoji-list.mjs from Unicode's emoji-test.txt ${version}, up to
// emoji ${newest}: don't change it by hand. Licence: public/emoji/UNICODE-LICENSE.txt.
// A line is the emoji, after "|" its light skin tone where it has tones, and its name.
export const EMOJI_LIST: ReadonlyArray<readonly [group: string, lines: string]> = [
${shown.map(group => `  [${JSON.stringify(group.name)}, \`${lines(group)}\`],`).join('\n')}
];
`;
if (/[`\\]|\$\{/.test(shown.map(lines).join(''))) throw new Error('A name would end the text');
if (![...light.values()].every(emoji => emoji.includes(LIGHT))) throw new Error('A tone is missing');
writeFileSync(fileURLToPath(new URL('../src/components/composer/emoji-list.ts', import.meta.url)), out);
console.log(shown.map(group => `${group.name}: ${group.list.length}`).join('\n'));
console.log(`${shown.reduce((sum, group) => sum + group.list.length, 0)} emoji, ${light.size} with skin tones`);

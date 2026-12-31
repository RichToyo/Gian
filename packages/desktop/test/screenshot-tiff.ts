// Unpacked TIFFs in the layout that Apple's `screencapture` writes, with own
// pixels, and ways to break them. Nothing here captures a screen.
import { inflateSync } from 'node:zlib';
import { pngChunks, type Pixel } from './screenshot-page.js';

type Value = { type: number; data: number[] | Buffer };
export interface TiffOptions {
  profile?: Buffer;
  /** Big end first, as on the disk of every Mac that was looked at. */
  big?: boolean;
  rowsPerStrip?: number;
  /** Replace tags by their number, or leave them out with null. */
  tags?: Record<number, Value | null>;
}

const SHORT = 3;
const LONG = 4;
const BYTES = 7;

/** Opaque RGBA rows from a pixel function. */
export function pixelsOf(width: number, height: number, pixel: (x: number, y: number) => Pixel): Buffer {
  const pixels = Buffer.alloc(width * height * 4, 255);
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) pixels.set(pixel(x, y), i);
  return pixels;
}

export function tiffOf(width: number, height: number, pixels: Buffer, options: TiffOptions = {}): Buffer {
  const { profile = displayProfile(), big = true, rowsPerStrip = Math.min(17, height), tags = {} } = options;
  const start = 68;
  const row = width * 4;
  const strips = Array.from({ length: Math.ceil(height / rowsPerStrip) }, (_, i) => i * rowsPerStrip);
  const all: Record<number, Value | null> = {
    256: { type: SHORT, data: [width] }, 257: { type: SHORT, data: [height] },
    258: { type: SHORT, data: [8, 8, 8, 8] }, 259: { type: SHORT, data: [1] },
    262: { type: SHORT, data: [2] }, 266: { type: SHORT, data: [1] },
    273: { type: LONG, data: strips.map(y => start + y * row) }, 274: { type: SHORT, data: [1] },
    277: { type: SHORT, data: [4] }, 278: { type: SHORT, data: [rowsPerStrip] },
    279: { type: LONG, data: strips.map(y => Math.min(rowsPerStrip, height - y) * row) },
    284: { type: SHORT, data: [1] }, 338: { type: SHORT, data: [1] }, 339: { type: SHORT, data: [1, 1, 1, 1] },
    34675: { type: BYTES, data: profile },
    ...tags,
  };
  const entries = Object.entries(all).filter((entry): entry is [string, Value] => entry[1] !== null);
  const short = (value: number) => { const out = Buffer.alloc(2); big ? out.writeUInt16BE(value) : out.writeUInt16LE(value); return out; };
  const long = (value: number) => { const out = Buffer.alloc(4); big ? out.writeUInt32BE(value) : out.writeUInt32LE(value); return out; };
  const directory = start + pixels.length;
  let at = directory + 2 + entries.length * 12 + 4;
  const lists: Buffer[] = [];
  const table = entries.map(([tag, { type, data }]) => {
    const list = Buffer.isBuffer(data) ? data : Buffer.concat(data.map(type === SHORT ? short : long));
    let place = Buffer.concat([list, Buffer.alloc(4)]).subarray(0, 4);
    if (list.length > 4) {
      place = long(at);
      lists.push(list);
      at += list.length;
    }
    return Buffer.concat([short(Number(tag)), short(type), long(data.length), place]);
  });
  return Buffer.concat([
    Buffer.from(big ? 'MM\0*' : 'II*\0', 'latin1'), long(directory), Buffer.alloc(start - 8),
    pixels, short(entries.length), ...table, long(0), ...lists,
  ]);
}

/** Where the entry of a tag is in a file from `tiffOf`. */
export function tagAt(file: Buffer, tag: number): number {
  const directory = file.readUInt32BE(4);
  for (let i = 0; i < file.readUInt16BE(directory); i++) {
    const entry = directory + 2 + i * 12;
    if (file.readUInt16BE(entry) === tag) return entry;
  }
  throw new Error(`No tag ${tag}`);
}

/** What an unpacked PNG has in it: its pixels as RGBA rows and its profile. */
export function unwrap(png: Uint8Array): { width: number; height: number; pixels: Buffer; profile: Buffer } {
  const chunk = (name: string) => pngChunks(png).find(({ type }) => type === name)!.data;
  const [width, height] = [chunk('IHDR').readUInt32BE(0), chunk('IHDR').readUInt32BE(4)];
  const rows = inflateSync(chunk('IDAT'));
  const row = width * 4;
  const pixels = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    if (rows[y * (row + 1)] !== 0) throw new Error('A filtered row');
    rows.copy(pixels, y * row, y * (row + 1) + 1, (y + 1) * (row + 1));
  }
  const profile = chunk('iCCP');
  return { width, height, pixels, profile: inflateSync(profile.subarray(profile.indexOf(0) + 2)) };
}

/** A small profile like a display's own: primaries near P3 and a gamma. With
 *  `swapped`, red and green change places, so nothing that ignores it can pass. */
export function displayProfile({ swapped = false, table = false, extra }: { swapped?: boolean; table?: boolean; extra?: [string, Buffer] } = {}): Buffer {
  const fixed = (...values: number[]) => { const out = Buffer.alloc(values.length * 4); values.forEach((value, i) => out.writeInt32BE(Math.round(value * 65536), i * 4)); return out; };
  const xyz = (...values: number[]) => Buffer.concat([Buffer.from('XYZ \0\0\0\0', 'latin1'), fixed(...values)]);
  const curve = (gamma: number) => {
    const points = table ? Array.from({ length: 256 }, (_, i) => Math.round(65535 * (i / 255) ** gamma)) : [Math.round(gamma * 256)];
    const out = Buffer.alloc(12 + points.length * 2 + (points.length % 2) * 2);
    out.write('curv', 'latin1');
    out.writeUInt32BE(points.length, 8);
    points.forEach((value, i) => out.writeUInt16BE(value, 12 + i * 2));
    return out;
  };
  const [red, green] = [xyz(0.4861, 0.2267, -0.0008), xyz(0.3239, 0.7103, 0.0432)];
  const tags: [string, Buffer][] = [
    ['wtpt', xyz(0.9642, 1, 0.8249)],
    ['rXYZ', swapped ? green : red], ['gXYZ', swapped ? red : green], ['bXYZ', xyz(0.1542, 0.063, 0.7825)],
    ['rTRC', curve(2.17)], ['gTRC', curve(2.21)], ['bTRC', curve(2.26)],
    ...(extra ? [extra] : []),
  ];
  const index = Buffer.alloc(4 + tags.length * 12);
  index.writeUInt32BE(tags.length);
  let offset = 128 + index.length;
  tags.forEach(([name, data], i) => {
    index.write(name, 4 + i * 12, 'latin1');
    index.writeUInt32BE(offset, 8 + i * 12);
    index.writeUInt32BE(data.length, 12 + i * 12);
    offset += data.length;
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset);
  header.writeUInt32BE(0x02400000, 8);
  header.write('mntrRGB XYZ ', 12, 'latin1');
  header.write('acsp', 36, 'latin1');
  fixed(0.9642, 1, 0.8249).copy(header, 68);
  return Buffer.concat([header, index, ...tags.map(([, data]) => data)]);
}

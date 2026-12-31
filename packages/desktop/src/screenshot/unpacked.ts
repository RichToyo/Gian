import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { crc32, deflate, deflateSync } from 'node:zlib';

/**
 * Apple's `screencapture` spends most of its time on a large display packing the
 * picture into a PNG, which the overlay page unpacks again (v0.8.7). As a TIFF
 * it writes plain pixels. The page can't read that, so they go into a PNG that
 * stores them as they are, with the display's own colour profile: every pixel
 * is the one that the packed PNG would have brought.
 *
 * A file is not trusted. Every place it names is checked against its length, and
 * any layout but the one that the tool writes is refused.
 */

const deflated = promisify(deflate);

/** For these the system's PNG names the colour space by its number as well, and
 *  Chromium goes by that, which gives slightly other colours than the profile. */
const NUMBERED_PROFILES = ['Display P3', 'ITU-709', 'ITU-2020'];

/** TIFF tags, by their numbers in the file. */
const WIDTH = 256;
const HEIGHT = 257;
const BITS = 258;
const COMPRESSION = 259;
const COLOURS = 262;
const STRIP_OFFSETS = 273;
const ORIENTATION = 274;
const SAMPLES = 277;
const ROWS_PER_STRIP = 278;
const STRIP_BYTES = 279;
const PLANES = 284;
const EXTRA_SAMPLES = 338;
const SAMPLE_FORMAT = 339;
const PROFILE = 34675;

/** The pixels, red, green, blue and alpha in rows from the top, and the ICC
 *  profile of an unpacked TIFF. Both are parts of `file`, not copies. */
export function readTiff(file: Buffer, width: number, height: number): { pixels: Buffer; profile: Buffer } {
  const order = file.toString('latin1', 0, 4);
  const big = order === 'MM\0*';
  if (!big && order !== 'II*\0') throw refused('no TIFF');
  // These throw when the offset is beyond the end.
  const short = (at: number) => big ? file.readUInt16BE(at) : file.readUInt16LE(at);
  const long = (at: number) => big ? file.readUInt32BE(at) : file.readUInt32LE(at);
  const part = (at: number, length: number) => {
    if (at + length > file.length) throw refused('cut');
    return file.subarray(at, at + length);
  };

  const directory = long(4);
  const tags = new Map<number, number>();
  for (let i = 0, count = short(directory); i < count; i++) {
    const entry = directory + 2 + i * 12;
    tags.set(short(entry), entry);
  }
  const numbers = (tag: number): number[] => {
    const entry = tags.get(tag);
    if (entry === undefined) return [];
    const [type, count] = [short(entry + 2), long(entry + 4)];
    // No list has more numbers than the picture has rows, or than a pixel has samples.
    if ((type !== 3 && type !== 4) || count > Math.max(height, 4)) throw refused(`tag ${tag}`);
    const size = type === 3 ? 2 : 4;
    const at = count * size > 4 ? long(entry + 8) : entry + 8;
    return Array.from({ length: count }, (_, i) => size === 2 ? short(at + i * 2) : long(at + i * 4));
  };
  const expect = (tag: number, wanted: number[], optional = false) => {
    if (optional && !tags.has(tag)) return;
    if (numbers(tag).join() !== wanted.join()) throw refused(`tag ${tag}`);
  };
  expect(WIDTH, [width]);
  expect(HEIGHT, [height]);
  expect(BITS, [8, 8, 8, 8]);
  expect(COMPRESSION, [1]);
  expect(COLOURS, [2]);
  expect(SAMPLES, [4]);
  expect(ORIENTATION, [1], true);
  expect(PLANES, [1], true);
  expect(SAMPLE_FORMAT, [1, 1, 1, 1], true);
  if (numbers(EXTRA_SAMPLES).length !== 1) throw refused('no alpha');

  // The strips follow each other, so together they are one block of pixels.
  const row = width * 4;
  const [rowsPerStrip = 0] = numbers(ROWS_PER_STRIP);
  const offsets = numbers(STRIP_OFFSETS);
  const lengths = numbers(STRIP_BYTES);
  const strips = Math.ceil(height / rowsPerStrip);
  if (offsets.length !== strips || lengths.length !== strips) throw refused('strips');
  let next = offsets[0]!;
  for (let i = 0; i < strips; i++) {
    const length = Math.min(rowsPerStrip, height - i * rowsPerStrip) * row;
    if (offsets[i] !== next || lengths[i] !== length) throw refused('strips');
    next += length;
  }
  const pixels = part(offsets[0]!, row * height);
  // A TIFF holds colours multiplied by their alpha, a PNG doesn't. A screen is
  // opaque, where both are the same.
  if (!opaque(pixels)) throw refused('transparent');

  // Without a profile nobody knows which colours these are.
  const entry = tags.get(PROFILE);
  if (entry === undefined) throw refused('no profile');
  const profile = part(long(entry + 8), long(entry + 4));
  if (profile.length < 132 || profile.readUInt32BE(0) !== profile.length
    || profile.toString('latin1', 16, 20) !== 'RGB ' || profile.toString('latin1', 36, 40) !== 'acsp') {
    throw refused('profile');
  }
  if (numbered(profile)) throw refused('colour space with a number');
  return { pixels, profile };
}

/** The same picture as a PNG whose pixels are stored, not packed. */
export async function unpackedPng(file: Buffer, width: number, height: number): Promise<Uint8Array> {
  const { pixels, profile } = readTiff(file, width, height);
  const row = width * 4;
  // PNG has a byte in front of each row that names its filter: none.
  const rows = Buffer.allocUnsafeSlow((row + 1) * height);
  for (let y = 0; y < height; y++) {
    rows[y * (row + 1)] = 0;
    pixels.copy(rows, y * (row + 1) + 1, y * row, (y + 1) * row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8); // 8 bits, red, green, blue and alpha.
  // One piece of output. In zlib's usual small ones this takes six times as long.
  const stored = await deflated(rows, { level: 0, chunkSize: rows.length + (rows.length >> 10) + 1024 });
  return pngOf([
    ['IHDR', header],
    ['iCCP', Buffer.concat([Buffer.from('ICC Profile\0\0', 'latin1'), deflateSync(profile)])],
    ['IDAT', stored],
    ['IEND', Buffer.alloc(0)],
  ]);
}

function pngOf(chunks: [type: string, data: Buffer][]): Uint8Array {
  const png = new Uint8Array(chunks.reduce((sum, [, { length }]) => sum + length + 12, 8));
  const out = Buffer.from(png.buffer);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let at = 8;
  for (const [type, data] of chunks) {
    out.writeUInt32BE(data.length, at);
    out.write(type, at + 4, 'latin1');
    data.copy(out, at + 8);
    const end = at + 8 + data.length;
    out.writeUInt32BE(crc32(out.subarray(at + 4, end)), end);
    at = end + 4;
  }
  return png;
}

/** Somebody has given the display one of the system's profiles for a standard
 *  colour space. A display's own profile is never one of them. */
function numbered(profile: Buffer): boolean {
  return profile.includes('cicp') || NUMBERED_PROFILES.some(name => {
    try {
      return readFileSync(`/System/Library/ColorSync/Profiles/${name}.icc`).equals(profile);
    } catch {
      return false;
    }
  });
}

function opaque(pixels: Buffer): boolean {
  const view = new DataView(pixels.buffer, pixels.byteOffset, pixels.length);
  let all = -1;
  for (let at = 0; at < pixels.length; at += 4) all &= view.getInt32(at);
  return (all & 0xff) === 0xff;
}

function refused(what: string): Error {
  return new Error(`Unexpected screen picture (${what})`);
}

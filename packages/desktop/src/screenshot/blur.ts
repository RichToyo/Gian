// Browser module shared by the sandboxed overlay and the desktop tests.

/** Cells along each side of the kernel, on either side of the centre. */
const RADIUS = 2;
const PASSES = 3;

/** Blur strength in image pixels. One cell is averaged to a single colour
 * first, then blurred over its neighbours, for a standard deviation of about
 * 2.5 cells: 20 px in a 2x capture. That is wider than a letter of normal text
 * (13 to 17 pt), so nothing at the scale of a letter survives rounding. */
export function blurCell(scale: number): number {
  return Math.max(1, Math.round(4 * scale));
}

export interface BlurredCells {
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
}

/** Reduce RGBA pixels to one blurred colour per cell. The result has an extra
 * cell on every side, so enlarging it smoothly never samples past its edge.
 *
 * Edges repeat the nearest cell. Treating what lies outside as transparent
 * would darken the border, and reading it would let colours from outside the
 * given pixels into the result. */
export function blurCells(
  pixels: ArrayLike<number>, width: number, height: number, cell: number,
): BlurredCells {
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  let from = new Float32Array(cols * rows * 3);
  let to = new Float32Array(from.length);
  for (let row = 0; row < rows; row++) {
    const bottom = Math.min(height, (row + 1) * cell);
    for (let col = 0; col < cols; col++) {
      const left = col * cell;
      const right = Math.min(width, left + cell);
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = row * cell; y < bottom; y++) {
        for (let i = (y * width + left) * 4, end = i + (right - left) * 4; i < end; i += 4) {
          r += pixels[i]!;
          g += pixels[i + 1]!;
          b += pixels[i + 2]!;
        }
      }
      const count = (right - left) * (bottom - row * cell);
      from.set([r / count, g / count, b / count], (row * cols + col) * 3);
    }
  }

  for (let pass = 0; pass < PASSES * 2; pass++) {
    const horizontal = pass % 2 === 0;
    const length = horizontal ? cols : rows;
    const step = horizontal ? 3 : cols * 3;
    for (let line = 0; line < (horizontal ? rows : cols); line++) {
      const start = line * (horizontal ? cols * 3 : 3);
      for (let i = 0; i < length; i++) {
        for (let channel = 0; channel < 3; channel++) {
          let sum = 0;
          for (let j = i - RADIUS; j <= i + RADIUS; j++) {
            sum += from[start + Math.max(0, Math.min(length - 1, j)) * step + channel]!;
          }
          to[start + i * step + channel] = sum / (RADIUS * 2 + 1);
        }
      }
    }
    [from, to] = [to, from];
  }

  const result = { width: cols + 2, height: rows + 2 };
  const data = new Uint8ClampedArray(result.width * result.height * 4);
  for (let y = 0, i = 0; y < result.height; y++) {
    const row = Math.max(0, Math.min(rows - 1, y - 1));
    for (let x = 0; x < result.width; x++, i += 4) {
      const at = (row * cols + Math.max(0, Math.min(cols - 1, x - 1))) * 3;
      data[i] = from[at]!;
      data[i + 1] = from[at + 1]!;
      data[i + 2] = from[at + 2]!;
      data[i + 3] = 255;
    }
  }
  return { ...result, data };
}

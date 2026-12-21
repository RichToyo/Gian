// 0.8.2 acceptance (WS-0): image composition in an offline page canvas (no
// image dependency): the `mockup | build` sheet, the pixel-diff overlay and a
// contact sheet of thumbnails.
import { readFile, writeFile } from 'node:fs/promises';
import { offlinePage } from './lib.mjs';

const HEADER = 40;
const GAP = 16;

const asDataUrl = async file => `data:image/png;base64,${(await readFile(file)).toString('base64')}`;
const writeDataUrl = (file, dataUrl) => writeFile(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));

async function withCanvasPage(browser, fn) {
  const { context, page } = await offlinePage(browser, () => false, { clock: false });
  try { return await fn(page); } finally { await context.close(); }
}

/** `left | right`, each under a one-line label. */
export async function composeSheet(browser, { left, right, leftLabel, rightLabel, out }) {
  const images = [await asDataUrl(left), await asDataUrl(right)];
  const dataUrl = await withCanvasPage(browser, page => page.evaluate(async ({ images, labels, HEADER, GAP }) => {
    const loaded = await Promise.all(images.map(src => new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = src; })));
    const w = Math.max(...loaded.map(img => img.width));
    const h = Math.max(...loaded.map(img => img.height));
    const canvas = document.createElement('canvas');
    canvas.width = w * 2 + GAP;
    canvas.height = h + HEADER;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#26262a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    loaded.forEach((img, index) => {
      const x = index * (w + GAP);
      ctx.drawImage(img, x, HEADER);
      ctx.fillStyle = '#f3f3f5';
      ctx.font = '600 15px -apple-system, "Helvetica Neue", Arial, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(labels[index], x + 14, HEADER / 2);
    });
    return canvas.toDataURL('image/png');
  }, { images, labels: [leftLabel, rightLabel], HEADER, GAP }));
  await writeDataUrl(out, dataUrl);
}

/**
 * The build in faint grey with every pixel that differs from the mockup by
 * more than `threshold` (max channel delta, 0-255) in magenta. Returns the
 * share of differing pixels.
 */
export async function composeDiff(browser, { mockup, build, out, threshold = 40 }) {
  const images = [await asDataUrl(mockup), await asDataUrl(build)];
  const result = await withCanvasPage(browser, page => page.evaluate(async ({ images, threshold }) => {
    const loaded = await Promise.all(images.map(src => new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = src; })));
    const w = Math.max(...loaded.map(img => img.width));
    const h = Math.max(...loaded.map(img => img.height));
    const pixels = loaded.map(img => {
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, w, h);
    });
    const [a, b] = pixels.map(data => data.data);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const outData = ctx.createImageData(w, h);
    const o = outData.data;
    let changed = 0;
    for (let i = 0; i < a.length; i += 4) {
      const delta = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (delta > threshold) {
        changed += 1;
        o[i] = 230; o[i + 1] = 0; o[i + 2] = 140;
      } else {
        const gray = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
        const faint = 255 - (255 - gray) * 0.4;
        o[i] = faint; o[i + 1] = faint; o[i + 2] = faint;
      }
      o[i + 3] = 255;
    }
    ctx.putImageData(outData, 0, 0);
    return { dataUrl: canvas.toDataURL('image/png'), changed, total: w * h, size: `${w}x${h}`, sameSize: loaded[0].width === loaded[1].width && loaded[0].height === loaded[1].height };
  }, { images, threshold }));
  await writeDataUrl(out, result.dataUrl);
  return { changed: result.changed, total: result.total, ratio: result.changed / result.total, size: result.size, sameSize: result.sameSize };
}

/** Thumbnails in a grid with captions, for a quick look at many shots. */
export async function composeContact(browser, { items, out, columns = 4, width = 480 }) {
  const images = await Promise.all(items.map(async item => ({ src: await asDataUrl(item.file), label: item.label })));
  const dataUrl = await withCanvasPage(browser, page => page.evaluate(async ({ images, columns, width }) => {
    const loaded = await Promise.all(images.map(entry => new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve({ img, label: entry.label }); img.onerror = reject; img.src = entry.src; })));
    const height = Math.round(width * (loaded[0]?.img.height ?? 900) / (loaded[0]?.img.width ?? 1440));
    const caption = 26;
    const pad = 10;
    const rows = Math.ceil(loaded.length / columns);
    const canvas = document.createElement('canvas');
    canvas.width = columns * (width + pad) + pad;
    canvas.height = rows * (height + caption + pad) + pad;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#26262a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    loaded.forEach(({ img, label }, index) => {
      const x = pad + (index % columns) * (width + pad);
      const y = pad + Math.floor(index / columns) * (height + caption + pad);
      ctx.fillStyle = '#f3f3f5';
      ctx.font = '600 13px -apple-system, "Helvetica Neue", Arial, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + 2, y + caption / 2);
      ctx.drawImage(img, x, y + caption, width, height);
    });
    return canvas.toDataURL('image/png');
  }, { images, columns, width }));
  await writeDataUrl(out, dataUrl);
}

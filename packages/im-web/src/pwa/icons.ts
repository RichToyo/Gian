import { deflateSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

function chunk(type: string, data: Buffer) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

export function iconPng(size: number) {
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      const white = (x > size * .25 && x < size * .39 && y > size * .22 && y < size * .78) || (x > size * .32 && x < size * .76 && y > size * .22 && y < size * .36) || (x > size * .32 && x < size * .76 && y > size * .64 && y < size * .78) || (x > size * .62 && x < size * .76 && y > size * .46 && y < size * .72) || (x > size * .5 && x < size * .76 && y > size * .46 && y < size * .59);
      const offset = 1 + x * 4;
      row[offset] = white ? 255 : 82; row[offset + 1] = white ? 255 : 104; row[offset + 2] = white ? 255 : 216; row[offset + 3] = 255;
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const icons = [['icon-192.png', 192], ['icon-512.png', 512], ['icon-maskable-512.png', 512], ['apple-touch-icon-180.png', 180]] as const;

export function iconPlugin(): Plugin {
  return {
    name: 'gian-im-icons',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const name = request.url?.split('/').pop();
        const icon = icons.find(([file]) => file === name);
        if (!icon || !request.url?.startsWith('/im/icons/')) return next();
        response.setHeader('Content-Type', 'image/png');
        response.end(iconPng(icon[1]));
      });
    },
    closeBundle() {
      mkdirSync(join(process.cwd(), 'dist/icons'), { recursive: true });
      for (const [name, size] of icons) writeFileSync(join(process.cwd(), 'dist/icons', name), iconPng(size));
    },
  };
}

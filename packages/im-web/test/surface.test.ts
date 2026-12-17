import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(directory, entry.name)) : /\.(ts|tsx|js|html)$/.test(entry.name) ? [readFileSync(join(directory, entry.name), 'utf8')] : []);
}

describe('locked V1 surface', () => {
  it('does not include forbidden controls or notification permission requests', () => {
    const source = sources(join(process.cwd(), 'src')).join('\n');
    expect(source).not.toContain('Notification.requestPermission');
    expect(source).not.toContain('Passkey');
    expect(source).not.toContain('Forward message');
    expect(source).not.toContain('Delete message');
  });

  it('never caches API traffic in the service worker', () => {
    const worker = readFileSync(join(process.cwd(), 'public/sw.js'), 'utf8');
    expect(worker).toContain("url.pathname.startsWith('/v1/')");
    expect(worker).not.toContain('cache.addAll(SHELL));\nself.addEventListener(\'message\'');
  });
});

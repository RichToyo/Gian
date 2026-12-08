import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { botMemoryDir } from './bot-files.js';

/** Largest memory file the Host reads through its API. */
export const PA_MEMORY_FILE_MAX_BYTES = 512 * 1024;
/** Largest memory file the owner writes through the API (the bot itself
 *  edits its files directly). */
export const PA_MEMORY_WRITE_MAX_BYTES = 100_000;
/** What a new native session of the bot is given, at most. */
const PRIMER_MEMORY_CHARS = 16_000;
const PRIMER_JOURNAL_CHARS = 8_000;
const JOURNAL_LINE_CHARS = 400;

export interface PaMemoryFile {
  /** Relative to the bot's memory directory, with `/` separators. */
  path: string;
  size: number;
  modifiedAt: number;
}

/** Local calendar date (the owner's day), `YYYY-MM-DD`. */
export function localDate(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const localTime = (at: number): string => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const oneLine = (text: string, max = JOURNAL_LINE_CHARS): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
};
const tail = (text: string, max: number): string =>
  text.length > max ? '[earlier part omitted]\n' + text.slice(text.length - max) : text;

/**
 * A bot's memory, as plain files the owner can read and edit
 * (docs/bots-design.md "Memory"):
 *
 *   MEMORY.md               core memory: durable facts and decisions
 *   journal/YYYY-MM-DD.md   what happened, one file per local day
 *   notes/                  topic files the bot creates
 *
 * The bot edits these with its own file tools; Gian appends journal lines
 * from what it records. Paths given to the API are confined to the
 * directory: relative, Markdown only, no escape through `..` or links.
 */
export class PaMemory {
  private writeListeners = new Set<(botId: string, path: string) => void>();
  constructor(private readonly dataDir: string) {}

  /** Writes Gian makes itself (journal lines, owner edits through the API),
   *  so they are not taken for the bot's own edits. */
  onWrite(listener: (botId: string, path: string) => void): () => void {
    this.writeListeners.add(listener);
    return () => this.writeListeners.delete(listener);
  }
  private wrote(botId: string, path: string): void {
    for (const listener of this.writeListeners) listener(botId, path);
  }

  dir(botId: string): string {
    return botMemoryDir(this.dataDir, botId);
  }

  /** Creates the layout; a new MEMORY.md gets a short header. */
  ensure(botId: string, botName: string): string {
    const root = this.dir(botId);
    for (const entry of [root, join(root, 'journal'), join(root, 'notes'), join(root, 'MEMORY.md')]) this.assertInside(botId, entry);
    mkdirSync(join(root, 'journal'), { recursive: true });
    mkdirSync(join(root, 'notes'), { recursive: true });
    const core = join(root, 'MEMORY.md');
    if (!existsSync(core))
      writeFileSync(
        core,
        `# Memory of ${botName}\n\nDurable facts, decisions and preferences. Keep this short; put detail in notes/.\n`,
        { flag: 'wx' },
      );
    return root;
  }

  /** Appends one line to the journal of the local day of `at`. */
  journal(botId: string, botName: string, line: string, at = Date.now()): void {
    const root = this.ensure(botId, botName);
    const day = localDate(at);
    const file = join(root, 'journal', day + '.md');
    if (!existsSync(file)) writeFileSync(file, `# Journal ${day}\n\n`, { flag: 'a' });
    appendFileSync(file, `- ${localTime(at)} ${oneLine(line)}\n`);
    this.wrote(botId, 'journal/' + day + '.md');
  }

  /** What every new native session of the bot starts with: core memory and
   *  today's and yesterday's journal (most recent part when long). */
  primer(botId: string, botName: string, at = Date.now()): string {
    const root = this.ensure(botId, botName);
    const read = (rel: string) => {
      try {
        return readFileSync(join(root, rel), 'utf8');
      } catch {
        return '';
      }
    };
    const today = localDate(at);
    const yesterday = localDate(at - 86_400_000);
    const memory = read('MEMORY.md').trim();
    const journals = [yesterday, today]
      .map((day) => ({ day, text: read(join('journal', day + '.md')).trim() }))
      .filter((j) => j.text);
    return [
      `Your memory directory is ${root} (MEMORY.md, journal/YYYY-MM-DD.md, notes/). Edit it with your own file tools; keep MEMORY.md small and current. Gian adds journal lines for what it records.`,
      'MEMORY.md:',
      memory ? tail(memory, PRIMER_MEMORY_CHARS) : '(empty)',
      ...journals.flatMap((j) => [`Journal ${j.day}:`, tail(j.text, PRIMER_JOURNAL_CHARS)]),
    ].join('\n\n');
  }

  list(botId: string): PaMemoryFile[] {
    const root = this.dir(botId);
    if (!existsSync(root)) return [];
    const files: PaMemoryFile[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 3) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          const stat = statSync(full);
          files.push({
            path: relative(root, full).split(sep).join('/'),
            size: stat.size,
            modifiedAt: Math.round(stat.mtimeMs),
          });
        }
      }
    };
    walk(root, 0);
    return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** Every memory file's state, with its text when small (to name the first
   *  changed line). */
  state(botId: string): Map<string, { modifiedAt: number; size: number; content: string | null }> {
    const root = this.dir(botId);
    const files = new Map<string, { modifiedAt: number; size: number; content: string | null }>();
    for (const file of this.list(botId)) {
      let content: string | null = null;
      if (file.size <= 65_536) {
        try {
          content = readFileSync(join(root, file.path), 'utf8');
        } catch {
          content = null;
        }
      }
      files.set(file.path, { modifiedAt: file.modifiedAt, size: file.size, content });
    }
    return files;
  }

  /** When MEMORY.md last changed, if it exists. */
  coreUpdatedAt(botId: string): number | null {
    try {
      return Math.round(statSync(join(this.dir(botId), 'MEMORY.md')).mtimeMs);
    } catch {
      return null;
    }
  }

  read(botId: string, path: string): { path: string; content: string; modifiedAt: number } {
    const full = this.resolve(botId, path);
    const stat = statSync(full);
    if (!stat.isFile()) throw new PaMemoryError('Invalid memory file');
    if (stat.size > PA_MEMORY_FILE_MAX_BYTES) throw new PaMemoryError('Memory file is too large to read here');
    return { path: this.clean(path), content: readFileSync(full, 'utf8'), modifiedAt: Math.round(stat.mtimeMs) };
  }

  write(botId: string, botName: string, path: string, content: string): PaMemoryFile {
    if (Buffer.byteLength(content, 'utf8') > PA_MEMORY_WRITE_MAX_BYTES) throw new PaMemoryError('Memory file is too large');
    this.ensure(botId, botName);
    const full = this.resolve(botId, path, true);
    mkdirSync(dirname(full), { recursive: true });
    this.assertInside(botId, dirname(full));
    const existing = statSync(full, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new PaMemoryError('Invalid memory file');
    writeFileSync(full, content);
    const stat = statSync(full);
    this.wrote(botId, this.clean(path));
    return { path: this.clean(path), size: stat.size, modifiedAt: Math.round(stat.mtimeMs) };
  }

  private clean(path: string): string {
    return normalize(path).split(sep).join('/');
  }

  private resolve(botId: string, path: string, creating = false): string {
    if (typeof path !== 'string' || !path.trim() || path.length > 300 || isAbsolute(path) || path.includes('\0'))
      throw new PaMemoryError('Invalid memory path');
    const rel = normalize(path);
    if (rel.startsWith('..') || rel.split(sep).some((part) => part === '..' || part.startsWith('.')))
      throw new PaMemoryError('Invalid memory path');
    if (!rel.endsWith('.md')) throw new PaMemoryError('Memory files are Markdown (.md)');
    if (rel.split(sep).length > 4) throw new PaMemoryError('Memory path is too deep');
    const full = join(this.dir(botId), rel);
    this.assertInside(botId, full);
    if (!creating && !existsSync(full)) throw new PaMemoryError('Memory file not found');
    return full;
  }

  /** Links must not lead out of the memory directory. */
  private assertInside(botId: string, full: string): void {
    const root = this.dir(botId);
    const expected = join(realpathSync(this.dataDir), relative(this.dataDir, root));
    // Verify even the first existing ancestor of a new file. A dangling
    // link is an existing directory entry and must fail closed.
    let ancestor = full;
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
    let real: string;
    try { real = realpathSync(ancestor); }
    catch { throw new PaMemoryError('Invalid memory path'); }
    const destination = join(real, relative(ancestor, full));
    if (destination !== expected && !destination.startsWith(expected + sep)) throw new PaMemoryError('Invalid memory path');
  }
}

export class PaMemoryError extends Error {}

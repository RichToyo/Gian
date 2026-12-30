import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

/** What the starting page shows while the Host is not listening yet. */
export interface HostStartupStatus {
  /** One short line, such as "Preparing Claude Code". Null before any news. */
  detail: string | null;
  /** Runtimes prepared so far in this launch (first-run GianDev copy). */
  step: number;
  /** Runtimes this launch will prepare, when the bundle says so. */
  total: number | null;
  elapsedMs: number;
}

const RUNTIME_NAMES: Readonly<Record<string, string>> = {
  'antigravity-acp': 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  'deepseek-harness': 'DeepSeek Harness',
  grok: 'Grok',
  kimi: 'Kimi Code',
  'minimax-code': 'MiniMax Code',
  pi: 'Pi',
  zcode: 'ZCode',
};

const PROVISIONING = /^\[gian\] provisioning (\S+) \S+ into /;
const MIGRATION = /^\[gian\] applied migration /;
const LEGACY_IMPORT = /^\[gian\] legacy-import:\s*(.+)$/;
const LISTENING = /^\[gian\] listening on /;

function formatLegacyImportDetail(rest: string): string {
  const lower = rest.trim().toLowerCase();
  if (lower.startsWith('importing settings')) {
    return 'Migrating your local Gian settings and workspaces...';
  }
  if (lower.startsWith('importing sessions') || lower.startsWith('importing events') || lower.startsWith('importing artifacts')) {
    return 'Migrating your local Gian conversations...';
  }
  if (lower.startsWith('importing bots')) {
    return 'Migrating your local Gian bots and channels...';
  }
  if (lower.startsWith('verifying')) {
    return 'Verifying your migrated Gian data...';
  }
  if (lower.startsWith('copying files')) {
    return 'Migrating your local Gian bot memory and files...';
  }
  if (lower.startsWith('complete')) {
    return 'Finalizing your local Gian upgrade...';
  }
  return 'Migrating your local Gian data...';
}

export function runtimeDisplayName(runtimeId: string): string {
  return RUNTIME_NAMES[runtimeId] ?? runtimeId;
}

/** Count the Runtimes a GianDev bundle carries (its first launch copies each). */
export function bundledRuntimeCount(inventoryPath: string): number | null {
  try {
    if (!existsSync(inventoryPath)) return null;
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8')) as { runtimes?: unknown };
    return Array.isArray(inventory.runtimes) && inventory.runtimes.length > 0
      ? inventory.runtimes.length : null;
  } catch {
    return null;
  }
}

/**
 * Follows the managed Host log from the moment this Desktop started it and
 * reduces the Host's own startup lines to a status. It reads only bytes
 * appended after `start()`, so earlier launches never count.
 */
export class HostStartupProgress {
  private offset = 0;
  private partial = '';
  private startedAt = 0;
  private step = 0;
  private detail: string | null = null;
  private migrating = false;
  private lastMigrationActivityAt: number | null = null;
  private migrationEventCount = 0;
  private listening = false;
  private migrated = false;

  constructor(
    private readonly logFile: string,
    private readonly total: number | null = null,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    this.startedAt = this.now();
    this.step = 0;
    this.detail = null;
    this.partial = '';
    this.migrating = false;
    this.lastMigrationActivityAt = null;
    this.migrationEventCount = 0;
    this.listening = false;
    this.migrated = false;
    try {
      this.offset = existsSync(this.logFile) ? statSync(this.logFile).size : 0;
    } catch {
      this.offset = 0;
    }
  }

  isMigrationActive(): boolean {
    return this.migrating;
  }

  getLastMigrationActivityAt(): number | null {
    return this.lastMigrationActivityAt;
  }

  getMigrationEventCount(): number {
    return this.migrationEventCount;
  }

  /** Whether this launch got as far as answering requests, as of the last poll. */
  hasListened(): boolean {
    return this.listening;
  }

  /** Whether this launch changed data for a new version, as of the last poll. */
  hasMigrated(): boolean {
    return this.migrated;
  }

  poll(): HostStartupStatus {
    for (const line of this.readNewLines()) {
      this.listening ||= LISTENING.test(line);
      this.migrated ||= MIGRATION.test(line) || LEGACY_IMPORT.test(line);
      const runtime = PROVISIONING.exec(line);
      if (runtime) {
        this.step += 1;
        this.migrating = false;
        this.detail = `Preparing ${runtimeDisplayName(runtime[1]!)}`;
      } else {
        const legacyImport = LEGACY_IMPORT.exec(line);
        if (legacyImport) {
          const rest = legacyImport[1]!;
          this.lastMigrationActivityAt = this.now();
          this.migrationEventCount += 1;
          this.migrating = !rest.trim().toLowerCase().startsWith('complete');
          if (this.step === 0) {
            this.detail = formatLegacyImportDetail(rest);
          }
        } else if (MIGRATION.test(line) && this.step === 0) {
          this.migrating = false;
          this.detail = 'Updating your local data';
        }
      }
    }
    return {
      detail: this.detail,
      step: this.step,
      total: this.total,
      elapsedMs: Math.max(0, this.now() - this.startedAt),
    };
  }

  private readNewLines(): string[] {
    let size: number;
    try {
      size = statSync(this.logFile).size;
    } catch {
      return [];
    }
    if (size < this.offset) this.offset = 0; // rotated or truncated
    if (size === this.offset) return [];
    const length = Math.min(size - this.offset, 1024 * 1024);
    const buffer = Buffer.alloc(length);
    let fd: number | null = null;
    try {
      fd = openSync(this.logFile, 'r');
      readSync(fd, buffer, 0, length, this.offset);
    } catch {
      return [];
    } finally {
      if (fd !== null) closeSync(fd);
    }
    this.offset += length;
    const text = this.partial + buffer.toString('utf8');
    const lines = text.split('\n');
    this.partial = lines.pop() ?? '';
    return lines;
  }
}

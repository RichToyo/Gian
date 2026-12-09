import Database from 'better-sqlite3';
import { cpSync, existsSync, lstatSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbPath } from './paths.js';

export const conversationMigration = '116_dm_conversations.sql';

/** At startup, before opening services or applying even an earlier migration.
 * Hold the SQLite writer reservation until the copy has been checked. */
export function snapshotBeforeConversationUpgrade(dataDir: string): void {
  if (!existsSync(dbPath(dataDir))) return;
  for (const suffix of ['', '-wal', '-shm','-journal']) {
    const file = lstatSync(dbPath(dataDir) + suffix,{throwIfNoEntry:false});
    if (file && !file.isFile()) throw new Error('Cannot snapshot a linked or special database file');
  }
  const db = new Database(dbPath(dataDir), { fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='migrations' AND type='table'").get()) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table'").get())
        throw new Error('Database has no migration ledger. Preserve the data directory and recover its matching version before upgrading.');
      return;
    }
    if (db.prepare('SELECT 1 FROM migrations WHERE filename=?').get(conversationMigration)) return;
    db.transaction(() => {
      const source = realpathSync(dataDir);
      const snapshot = mkdtempSync(source + '.pre-116-');
      const copy = join(snapshot, 'data');
      cpSync(source, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      const restored = new Database(dbPath(copy), { readonly: true, fileMustExist: true });
      try {
        if (restored.pragma('integrity_check', { simple: true }) !== 'ok')
          throw new Error('Database integrity check failed for ' + copy);
        const migrations = restored.prepare('SELECT filename FROM migrations ORDER BY filename').pluck().all();
        writeFileSync(join(snapshot, 'recovery.json'), JSON.stringify({
          source, copy, migrations, createdAt: new Date().toISOString(),
          recovery: 'Stop Gian. Move the failed data directory aside. Restore the complete data directory from copy to source and start its matching previous binary.',
        }, null, 2), { mode: 0o600 });
        console.log('[gian] verified pre-upgrade snapshot ' + snapshot);
      } finally {
        restored.close();
      }
    }).immediate();
  } finally {
    db.close();
  }
}

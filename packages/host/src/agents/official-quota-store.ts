import {
  isOfficialQuotaData,
  type OfficialQuotaAccount,
  type OfficialQuotaBalance,
  type OfficialQuotaWindow,
} from '@gian/shared';
import type { Db } from '../storage/db.js';

export interface PersistedQuotaRecord {
  scopeKey: string;
  agentId: string;
  pluginId: string;
  source?: 'cli';
  label: string;
  eligibility: OfficialQuotaAccount['eligibility'];
  status: OfficialQuotaAccount['status'];
  fetchedAt: number | null;
  error: OfficialQuotaAccount['error'];
  excluded: boolean;
  windows: OfficialQuotaWindow[];
  balances: OfficialQuotaBalance[];
  updatedAt: number;
}

export interface OfficialQuotaPersistence {
  loadAll(): PersistedQuotaRecord[];
  upsert(record: PersistedQuotaRecord): void;
  delete(scopeKey: string): void;
  pruneExcept(validScopeKeys: ReadonlySet<string>): void;
}

const VALID_ELIGIBILITY = new Set<string>([
  'eligible', 'unverified', 'auth_required', 'unsupported', 'not_implemented',
]);
const VALID_STATUS = new Set<string>([
  'ready', 'unverified', 'loading', 'stale', 'auth_required', 'unsupported', 'not_implemented', 'error',
]);
const VALID_ERROR = new Set<string>([
  'unavailable', 'auth_required', 'rate_limited', 'timeout', 'invalid_response',
]);

interface QuotaRow {
  scope_key: string;
  agent_id: string;
  plugin_id: string;
  source: string | null;
  label: string;
  eligibility: string;
  status: string;
  fetched_at: number | null;
  error: string | null;
  excluded: number;
  windows_json: string;
  balances_json: string;
  updated_at: number;
}

export class SqliteOfficialQuotaStore implements OfficialQuotaPersistence {
  constructor(private readonly db: Db) {}

  loadAll(): PersistedQuotaRecord[] {
    let rows: QuotaRow[];
    try {
      rows = this.db.prepare(`
        SELECT scope_key, agent_id, plugin_id, source, label, eligibility, status,
               fetched_at, error, excluded, windows_json, balances_json, updated_at
        FROM official_quota_snapshots
      `).all() as QuotaRow[];
    } catch {
      return [];
    }
    const records: PersistedQuotaRecord[] = [];
    for (const row of rows) {
      if (!VALID_ELIGIBILITY.has(row.eligibility) || !VALID_STATUS.has(row.status)) continue;
      if (row.error !== null && !VALID_ERROR.has(row.error)) continue;
      if (row.source !== null && row.source !== 'cli') continue;
      let parsedWindows: unknown;
      let parsedBalances: unknown;
      try {
        parsedWindows = JSON.parse(row.windows_json);
        parsedBalances = JSON.parse(row.balances_json);
      } catch {
        continue;
      }
      if (!isOfficialQuotaData({ windows: parsedWindows, balances: parsedBalances })) continue;
      records.push({
        scopeKey: row.scope_key,
        agentId: row.agent_id,
        pluginId: row.plugin_id,
        ...(row.source === 'cli' ? { source: 'cli' as const } : {}),
        label: row.label,
        eligibility: row.eligibility as OfficialQuotaAccount['eligibility'],
        status: row.status as OfficialQuotaAccount['status'],
        fetchedAt: typeof row.fetched_at === 'number' && Number.isSafeInteger(row.fetched_at) ? row.fetched_at : null,
        error: row.error as OfficialQuotaAccount['error'],
        excluded: row.excluded === 1,
        windows: parsedWindows as OfficialQuotaWindow[],
        balances: parsedBalances as OfficialQuotaBalance[],
        updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
      });
    }
    return records;
  }

  upsert(record: PersistedQuotaRecord): void {
    this.db.prepare(`
      INSERT INTO official_quota_snapshots (
        scope_key, agent_id, plugin_id, source, label, eligibility, status,
        fetched_at, error, excluded, windows_json, balances_json, updated_at
      ) VALUES (
        @scope_key, @agent_id, @plugin_id, @source, @label, @eligibility, @status,
        @fetched_at, @error, @excluded, @windows_json, @balances_json, @updated_at
      )
      ON CONFLICT(scope_key) DO UPDATE SET
        agent_id = excluded.agent_id,
        plugin_id = excluded.plugin_id,
        source = excluded.source,
        label = excluded.label,
        eligibility = excluded.eligibility,
        status = excluded.status,
        fetched_at = excluded.fetched_at,
        error = excluded.error,
        excluded = excluded.excluded,
        windows_json = excluded.windows_json,
        balances_json = excluded.balances_json,
        updated_at = excluded.updated_at
    `).run({
      scope_key: record.scopeKey,
      agent_id: record.agentId,
      plugin_id: record.pluginId,
      source: record.source ?? null,
      label: record.label,
      eligibility: record.eligibility,
      status: record.status,
      fetched_at: record.fetchedAt,
      error: record.error,
      excluded: record.excluded ? 1 : 0,
      windows_json: JSON.stringify(record.windows),
      balances_json: JSON.stringify(record.balances),
      updated_at: record.updatedAt,
    });
  }

  delete(scopeKey: string): void {
    this.db.prepare('DELETE FROM official_quota_snapshots WHERE scope_key = ?').run(scopeKey);
  }

  pruneExcept(validScopeKeys: ReadonlySet<string>): void {
    const existing = this.db.prepare('SELECT scope_key FROM official_quota_snapshots').all() as Array<{ scope_key: string }>;
    if (existing.length === 0) return;
    const del = this.db.prepare('DELETE FROM official_quota_snapshots WHERE scope_key = ?');
    this.db.transaction(() => {
      for (const row of existing) {
        if (!validScopeKeys.has(row.scope_key)) del.run(row.scope_key);
      }
    })();
  }
}

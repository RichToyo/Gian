import { randomUUID } from 'node:crypto';
import { canonicalJson } from '@gian/remote-protocol';
import type { GianToolMethod } from '@gian/shared';
import type { Db } from '../storage/db.js';
import { assertExactRemoteGrants, defaultRemoteDeviceGrants } from './grants.js';

export interface RemoteDeviceRecord {
  accountId?: string | null;
  id: string;
  publicKey: string;
  name: string;
  nameCustomized: boolean;
  platform: string;
  role: 'admin';
  grants: GianToolMethod[];
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  revision: number;
  cryptoConnectionId: string | null;
  allowChannelController: boolean;
}

interface DeviceRow {
  account_id: string | null;
  id: string;
  public_key: string;
  name: string;
  name_customized: number;
  platform: string;
  role: string;
  grants_json: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  revision: number;
  crypto_connection_id: string | null;
  allow_channel_controller?: number;
}

export class RemoteDeviceStore {
  constructor(private readonly db: Db) {}

  list(): RemoteDeviceRecord[] {
    return (this.db.prepare(
      'SELECT * FROM remote_devices ORDER BY created_at ASC',
    ).all() as DeviceRow[]).map(project);
  }

  get(id: string): RemoteDeviceRecord | null {
    const row = this.db.prepare('SELECT * FROM remote_devices WHERE id = ?').get(id) as DeviceRow | undefined;
    return row ? project(row) : null;
  }

  markRevocationSynced(id: string): void {
    this.db.prepare('UPDATE remote_devices SET revoke_synced_at = ? WHERE id = ? AND revoked_at IS NOT NULL')
      .run(new Date().toISOString(), id);
  }

  bindAccount(id: string, accountId: string): void {
    this.db.prepare('UPDATE remote_devices SET account_id = ? WHERE id = ? AND revoked_at IS NULL').run(accountId, id);
  }

  revocationSynced(id: string): boolean {
    return Boolean((this.db.prepare('SELECT revoke_synced_at FROM remote_devices WHERE id = ?')
      .get(id) as { revoke_synced_at: string | null } | undefined)?.revoke_synced_at);
  }

  getActive(id: string): RemoteDeviceRecord | null {
    const device = this.get(id);
    return device && device.revokedAt === null ? device : null;
  }

  /** The active record holding this key, else its most recent revoked one. */
  findByPublicKey(publicKey: string): RemoteDeviceRecord | null {
    const row = this.db.prepare(`SELECT * FROM remote_devices WHERE public_key = ?
      ORDER BY revoked_at IS NULL DESC, created_at DESC, rowid DESC LIMIT 1`)
      .get(publicKey) as DeviceRow | undefined;
    return row ? project(row) : null;
  }

  create(input: {
    publicKey: string;
    name: string;
    platform: string;
    grants?: readonly GianToolMethod[];
    id?: string;
    cryptoConnectionId?: string;
  }): RemoteDeviceRecord {
    this.assertKeyUnpaired(input.publicKey);
    return this.insertDevice(input);
  }

  createGeneration(input: {
    publicKey: string;
    name: string;
    platform: string;
    grants?: readonly GianToolMethod[];
    id?: string;
    cryptoConnectionId?: string;
  }): RemoteDeviceRecord {
    this.assertKeyUnpaired(input.publicKey);
    return this.insertDevice(input);
  }

  /** An owner-confirmed pairing whose key still has an active record (a
   *  re-pair while paired) supersedes that record: it is revoked here and
   *  marked synced, without a Server revoke, because the Server already
   *  replaced its pairing with this one. Then the new generation is stored.
   *  The caller closes the superseded record's connections. */
  replaceGeneration(input: {
    publicKey: string;
    name: string;
    platform: string;
    grants?: readonly GianToolMethod[];
    id: string;
    cryptoConnectionId?: string;
  }): { device: RemoteDeviceRecord; superseded: RemoteDeviceRecord | null } {
    return this.db.transaction(() => {
      const current = this.findByPublicKey(input.publicKey);
      const superseded = current && !current.revokedAt && current.id !== input.id ? this.revoke(current.id) : null;
      if (superseded) this.markRevocationSynced(superseded.id);
      return { device: this.createGeneration(input), superseded };
    })();
  }

  /** Callers reach here only from an owner-confirmed pairing. A removed
   *  device's key may pair again as a new record; the revoked record stays
   *  revoked. One key never has two active records. */
  private assertKeyUnpaired(publicKey: string): void {
    const existing = this.findByPublicKey(publicKey);
    if (existing && !existing.revokedAt) throw new Error('device public key is already paired');
  }

  private insertDevice(input: {
    publicKey: string;
    name: string;
    platform: string;
    grants?: readonly GianToolMethod[];
    id?: string;
    cryptoConnectionId?: string;
  }): RemoteDeviceRecord {
    const grants = assertExactRemoteGrants(input.grants ?? defaultRemoteDeviceGrants());
    const now = new Date().toISOString();
    const id = input.id ?? randomUUID();
    this.db.prepare(
      `INSERT INTO remote_devices
        (id, public_key, name, platform, role, grants_json, created_at, last_seen_at, revoked_at, revision, crypto_connection_id)
       VALUES (?, ?, ?, ?, 'admin', ?, ?, NULL, NULL, 0, ?)`,
    ).run(id, input.publicKey, input.name, input.platform, JSON.stringify(grants), now, input.cryptoConnectionId ?? null);
    return this.get(id)!;
  }

  touch(id: string): void {
    this.db.prepare(
      'UPDATE remote_devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL',
    ).run(new Date().toISOString(), id);
  }

  rename(id: string, name: string): RemoteDeviceRecord {
    const current = this.get(id);
    if (!current) throw new Error('device_not_found');
    this.db.prepare('UPDATE remote_devices SET name = ?, name_customized = 1 WHERE id = ?').run(name, id);
    return this.get(id)!;
  }

  setAllowChannelController(id: string, allow: boolean): RemoteDeviceRecord {
    const current = this.getActive(id);
    if (!current) throw new Error('device_not_found');
    this.db.prepare(
      `UPDATE remote_devices
          SET allow_channel_controller = ?
        WHERE id = ? AND revoked_at IS NULL`,
    ).run(allow ? 1 : 0, id);
    return this.get(id)!;
  }

  revoke(id: string): RemoteDeviceRecord {
    const current = this.get(id);
    if (!current) throw new Error(`remote device not found: ${id}`);
    // The record's push notice key and events (wire.push_v1) go with it;
    // every revoke path (Settings, self-revoke, re-pair, Remote off) ends here.
    this.db.prepare('DELETE FROM remote_device_push WHERE device_id = ?').run(id);
    if (current.revokedAt) return current;
    this.db.prepare(
      `UPDATE remote_devices
          SET revoked_at = ?, revision = revision + 1
        WHERE id = ? AND revoked_at IS NULL`,
    ).run(new Date().toISOString(), id);
    return this.get(id)!;
  }
}

function project(row: DeviceRow): RemoteDeviceRecord {
  return {
    accountId: row.account_id,
    id: row.id,
    publicKey: row.public_key,
    name: row.name,
    nameCustomized: row.name_customized === 1,
    platform: row.platform,
    role: 'admin',
    grants: JSON.parse(row.grants_json) as GianToolMethod[],
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    revision: row.revision,
    cryptoConnectionId: row.crypto_connection_id,
    allowChannelController: row.allow_channel_controller === 1,
  };
}

const NON_HOST_PLATFORMS = new Set(['ios', 'android', 'web', 'mobile', 'browser', 'iphone', 'ipad']);
const DESKTOP_HOST_PLATFORMS = new Set(['darwin', 'linux', 'win32', 'macos', 'windows']);

/** Whether a paired device record has Host-controller identity metadata (as
 *  opposed to a phone or Remote Web browser). Used alongside the explicit
 *  `allow_channel_controller = 1` owner gate — never sufficient by itself. */
export function isHostControllerCandidate(
  device: Pick<RemoteDeviceRecord, 'platform' | 'revokedAt'>,
  pairing?: { platform: string | null; userAgent: string | null } | null,
): boolean {
  if (device.revokedAt !== null) return false;
  const platform = (pairing?.platform ?? device.platform ?? '').trim().toLowerCase();
  if (!platform || NON_HOST_PLATFORMS.has(platform) || !DESKTOP_HOST_PLATFORMS.has(platform)) return false;
  if (pairing && pairing.userAgent !== null) {
    return pairing.userAgent.trim() === 'Gian Desktop';
  }
  return true;
}

export function devicePublicKeyCanonical(jwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string }): string {
  return canonicalJson(jwk);
}

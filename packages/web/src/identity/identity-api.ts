import { hostFetch, updatePaBot } from '../api.js';
import { putBot } from '../bots/bots-store.js';
import { getV08Prefs, updateV08Prefs, type OwnerProfile } from '../settings/prefs-adapter.js';
import { storeBotLook, type IdentityLook } from './looks.js';

export interface IdentityApi {
  readonly hostPersistence: boolean;
  saveOwner(profile: OwnerProfile): Promise<void>;
  saveBotLook(botId: string, look: IdentityLook): Promise<void>;
}

export const localIdentityApi: IdentityApi = {
  hostPersistence: false,
  async saveOwner(profile) { updateV08Prefs(prefs => ({ ...prefs, owner: profile })); },
  async saveBotLook(botId, look) { storeBotLook(botId, look); },
};

type HostProfile = {
  display_name: string;
  look: IdentityLook;
  persisted: boolean;
  sync_state?: 'saved' | 'synced' | 'pending' | 'remote_unsupported';
};

async function profileRequest(method: 'GET' | 'PUT', profile?: OwnerProfile, signal?: AbortSignal): Promise<HostProfile> {
  const response = await hostFetch('/api/profile', {
    method,
    signal,
    ...(profile ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ display_name: profile.name, look: profile.avatar }) } : {}),
  });
  if (!response.ok) throw new Error(`The Host could not save the profile (${response.status}).`);
  return await response.json() as HostProfile;
}

function cacheOwner(profile: OwnerProfile): void {
  updateV08Prefs(prefs => ({ ...prefs, owner: profile }));
}

export const hostIdentityApi: IdentityApi = {
  hostPersistence: true,
  async saveOwner(profile) {
    await profileRequest('PUT', profile);
    cacheOwner(profile);
  },
  async saveBotLook(botId, look) {
    const { bot } = await updatePaBot(botId, { look });
    putBot(bot);
    storeBotLook(botId, look);
  },
};

export async function hydrateHostIdentity(signal?: AbortSignal): Promise<void> {
  const host = await profileRequest('GET', undefined, signal);
  const local = getV08Prefs().owner;
  if (!host.persisted && (local.name || local.avatar.kind === 'image' || local.avatar.color !== 'ember')) {
    await hostIdentityApi.saveOwner(local);
    return;
  }
  cacheOwner({ name: host.display_name, avatar: host.look });
}

export function applyHostProfileUpdated(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const profile = (raw as { profile?: HostProfile }).profile;
  if (!profile || typeof profile.display_name !== 'string' || !profile.look) return;
  cacheOwner({ name: profile.display_name, avatar: profile.look });
}

export function createMockIdentityApi(options: { fail?: boolean } = {}): IdentityApi & {
  saved: Array<{ kind: 'owner'; profile: OwnerProfile } | { kind: 'bot'; botId: string; look: IdentityLook }>;
} {
  const saved: Array<{ kind: 'owner'; profile: OwnerProfile } | { kind: 'bot'; botId: string; look: IdentityLook }> = [];
  return {
    hostPersistence: true,
    saved,
    async saveOwner(profile) {
      if (options.fail) throw new Error('The Host could not save the avatar.');
      saved.push({ kind: 'owner', profile });
      await localIdentityApi.saveOwner(profile);
    },
    async saveBotLook(botId, look) {
      if (options.fail) throw new Error('The Host could not save the avatar.');
      saved.push({ kind: 'bot', botId, look });
      await localIdentityApi.saveBotLook(botId, look);
    },
  };
}

let api: IdentityApi = localIdentityApi;

export function identityApi(): IdentityApi { return api; }

export function configureIdentityApi(next: IdentityApi | null): void { api = next ?? localIdentityApi; }

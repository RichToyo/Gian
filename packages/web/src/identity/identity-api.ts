import { updateV08Prefs, type OwnerProfile } from '../settings/prefs-adapter.js';
import { storeBotLook, type IdentityLook } from './looks.js';

/**
 * Where avatars are kept (M0.H). Today's Host stores neither the owner's
 * avatar nor a bot's Rev 4 look (it keeps the 0.7.6 icon + colour only), so
 * the default adapter keeps them on this device and says so
 * (`hostPersistence: false`); the UI then labels the choice "Saved on this
 * device". When the Host serves avatar read/write, an adapter with
 * `hostPersistence: true` is configured here and nothing else changes. Never
 * reports a Host save it did not make.
 */
export interface IdentityApi {
  /** The Host stores owner and bot avatars (M0.H). */
  readonly hostPersistence: boolean;
  saveOwner(profile: OwnerProfile): Promise<void>;
  saveBotLook(botId: string, look: IdentityLook): Promise<void>;
}

/** This device only: the owner in the 0.8 prefs, bot looks in looks.ts. */
export const localIdentityApi: IdentityApi = {
  hostPersistence: false,
  async saveOwner(profile) { updateV08Prefs(prefs => ({ ...prefs, owner: profile })); },
  async saveBotLook(botId, look) { storeBotLook(botId, look); },
};

/** A stand-in for the future Host routes (tests, harness): applies locally
 *  like the Host's echo would, and records what it was asked to save. */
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

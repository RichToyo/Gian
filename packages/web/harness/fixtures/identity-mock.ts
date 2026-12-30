import { localIdentityApi, type IdentityApi } from '../../src/identity/identity-api.js';
import type { IdentityLook } from '../../src/identity/looks.js';
import type { OwnerProfile } from '../../src/settings/prefs-adapter.js';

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

import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { getV08Prefs } from '../settings/prefs-adapter.js';
import { identityApi } from './identity-api.js';
import type { IdentityLook } from './looks.js';

export function useSavedLookNote(): string | null {
  const t = useT();
  return identityApi().hostPersistence ? null : t('identity.savedLocal');
}

function fail(error: unknown): void {
  toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
}

export async function saveOwnerProfile(): Promise<boolean> {
  try {
    await identityApi().saveOwner(getV08Prefs().owner);
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

/** The owner's avatar, everywhere at once (avatar menu, Settings › Profile, messages). */
export async function saveOwnerAvatar(avatar: IdentityLook): Promise<boolean> {
  try {
    await identityApi().saveOwner({ ...getV08Prefs().owner, avatar });
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

/** A local bot's avatar (creation, Gear, the conversation menu's Avatar…). */
export async function saveBotAvatar(botId: string, look: IdentityLook): Promise<boolean> {
  try {
    await identityApi().saveBotLook(botId, look);
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

import { useT } from '../../i18n/index.js';
import { AvatarPicker } from '../AvatarPicker.js';
import { updateV08Prefs, useV08Prefs } from '../prefs-adapter.js';
import { useSavedLookNote, saveOwnerAvatar, saveOwnerProfile } from '../../identity/save-look.js';
import { identityApi } from '../../identity/identity-api.js';

/** The owner's display name: the saved one, else the default "You". */
export function useOwnerName(): string {
  const t = useT();
  const prefs = useV08Prefs();
  return prefs.owner.name.trim() || t('shell.owner.name');
}

/** Display name + the compact avatar picker for Settings › Profile. */
export function OwnerProfileFields() {
  const t = useT();
  const prefs = useV08Prefs();
  const name = useOwnerName();
  const localNote = useSavedLookNote();
  const note = identityApi().hostPersistence ? t('profileSync.savedHost') : localNote;
  return (
    <div className="owner8">
      <AvatarPicker
        name={name}
        value={prefs.owner.avatar}
        onChange={avatar => { void saveOwnerAvatar(avatar); }}
        note={note}
      />
      <label className="field8">
        <span>{t('settings8.profile.name')}</span>
        <input
          className="input8"
          data-testid="owner-name"
          value={prefs.owner.name}
          placeholder={t('shell.owner.name')}
          maxLength={64}
          onBlur={() => { void saveOwnerProfile(); }}
          onChange={event => {
            const value = event.target.value;
            updateV08Prefs(p => ({ ...p, owner: { ...p.owner, name: value } }));
          }}
        />
      </label>
    </div>
  );
}

/**
 * Settings › Profile (Rev 5 gap fill, mock 7 `--profile`): your avatar in the
 * one-row picker, display name, and the account/sync line from the Avatar
 * popover (PRD §3.4, Q6: Gian has no cloud account).
 */
export function ProfilePage() {
  const t = useT();
  return (
    <div className="set8-stack" data-testid="settings8-profile">
      <section className="card8" aria-labelledby="set8-you">
        <h3 className="cap8" id="set8-you">{t('settings8.profile.you')}</h3>
        <div className="row8"><OwnerProfileFields /></div>
      </section>
      <section className="card8" aria-labelledby="set8-account">
        <h3 className="cap8" id="set8-account">{t('settings8.profile.account')}</h3>
        <div className="row8">
          <div className="row8-text">
            <strong>{t('shell.owner.role')}</strong>
            <span className="status8"><span className="dot8" aria-hidden />{t('shell.owner.local')}</span>
          </div>
        </div>
        <p className="foot8">{t('settings8.profile.account.hint')}</p>
      </section>
    </div>
  );
}

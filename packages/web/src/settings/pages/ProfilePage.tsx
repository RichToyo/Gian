import { useT } from '../../i18n/index.js';
import { desktopBridge } from '../../desktop-bridge.js';
import { showGettingStarted } from '../../getting-started/state.js';
import { AUTH_ENTITY_KEY } from '../../operations/auth.js';
import { useOperationPending } from '../../operations/use-operations.js';
import { Button, Input, Row, Section, Status } from '../../ui/index.js';
import { AvatarPicker } from '../AvatarPicker.js';
import { useSettingsHost } from '../host.js';
import { updateV08Prefs, useV08Prefs } from '../prefs-adapter.js';
import { useSavedLookNote, saveOwnerAvatar, saveOwnerProfile } from '../../identity/save-look.js';
import { identityApi } from '../../identity/identity-api.js';
import type { SettingsPageProps } from '../registry.js';
import type { AppIdentity } from '../../controllers/use-app-auth.js';

/** The owner's display name: the saved one, else the default "You". */
export function useOwnerName(): string {
  const t = useT();
  const prefs = useV08Prefs();
  return prefs.owner.name.trim() || t('shell.owner.name');
}

/** The rows of You: the picture and the name. */
export function OwnerProfileFields() {
  const t = useT();
  const prefs = useV08Prefs();
  const name = useOwnerName();
  const localNote = useSavedLookNote();
  const note = identityApi().hostPersistence ? t('profileSync.savedHost') : localNote;
  return (
    <>
      <Row label={t('settings8.avatar.label')}>
        <AvatarPicker
          name={name}
          value={prefs.owner.avatar}
          onChange={avatar => { void saveOwnerAvatar(avatar); }}
          note={note}
        />
      </Row>
      <Row
        label={t('settings8.profile.name')}
        htmlFor="settings8-owner-name"
        help={t('settings8.profile.name.hint')}
        control={(
          <Input
            id="settings8-owner-name"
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
        )}
      />
    </>
  );
}

/**
 * Where this Gian's owner is signed in, for the sidebar profile row and the
 * Account rows: "Local · this Mac" on the desktop, "Signed in · <user>" in a
 * browser session.
 */
export function ownerWhere(t: ReturnType<typeof useT>, identity: AppIdentity | null | undefined): string {
  if (desktopBridge()) return t('shell.owner.local');
  const user = identity?.provider === 'host' ? identity.username : null;
  return user ? `${t('settings.account.signedIn')} · ${user}` : t('settings.account.signedIn');
}

/**
 * Account: where this Gian runs, Sign out (a browser session) and
 * the getting started guide (desktop). `auth.logout` runs through the App's
 * sign-out, busy state from the run. v0.8.4 removed the optional GitHub
 * sign-in row; on the desktop a row says Agents keep their own sign-in.
 */
function Account() {
  const t = useT();
  const { identity = null, onSignOut } = useSettingsHost();
  const signingOut = useOperationPending(AUTH_ENTITY_KEY, 'auth.logout');
  const desktop = desktopBridge();

  return (
    <Section title={t('settings8.profile.account')} foot={t('settings8.profile.account.hint')}
             id="settings-section-account" data-settings-section="account" data-testid="settings8-account">
      <Row
        label={t('shell.owner.role')}
        help={(
          <Status state="ready">{ownerWhere(t, identity)}</Status>
        )}
      />
      {desktop && (
        <Row label={t('settings8.account.agentSignIn')} help={t('settings.account.localHelp')} />
      )}
      {!desktop && (
        <Row
          label={t('settings.account.signOut')}
          help={t('settings8.account.signOut.hint')}
          control={(
            <Button
              variant="danger-soft"
              size="sm"
              data-testid="settings8-sign-out"
              disabled={signingOut || !onSignOut}
              onClick={() => onSignOut?.()}
            >
              {signingOut ? t('settings.account.signingOut') : t('settings.account.signOut')}
            </Button>
          )}
        />
      )}
      {desktop && (
        <Row
          label={t('settings8.account.guide')}
          help={t('settings8.account.guide.hint')}
          control={(
            <Button size="sm" data-testid="settings8-show-guide" onClick={showGettingStarted}>
              {t('settings8.account.guide.show')}
            </Button>
          )}
        />
      )}
    </Section>
  );
}

/**
 * Settings › Profile & Account (v0.8.2, ia-removal-map.md §2.2 item 0): the
 * 0.8 Profile page and the 0.7.7 General › More › Account page on one page.
 * Gian has no cloud account (PRD §3.4).
 */
export function ProfilePage(_props: SettingsPageProps) {
  const t = useT();
  return (
    <div data-testid="settings8-profile">
      <Section title={t('settings8.profile.you')}>
        <OwnerProfileFields />
      </Section>
      <Account />
    </div>
  );
}

import { useT } from '../../i18n/index.js';
import { desktopBridge } from '../../desktop-bridge.js';
import { GitHubConnect, GitHubMark } from '../../components/GitHubConnect.js';
import { showGettingStarted } from '../../getting-started/state.js';
import { AUTH_ENTITY_KEY } from '../../operations/auth.js';
import { useOperationPending } from '../../operations/use-operations.js';
import { Button, Card, Row, Section, StatusDot } from '../../ui/index.js';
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

/** The You card's rows: the avatar picker and the display name. */
export function OwnerProfileFields() {
  const t = useT();
  const prefs = useV08Prefs();
  const name = useOwnerName();
  const localNote = useSavedLookNote();
  const note = identityApi().hostPersistence ? t('profileSync.savedHost') : localNote;
  return (
    <>
      <Row label={t('settings8.avatar.label')} className="set-avatar-row">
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
          <input
            id="settings8-owner-name"
            className="set-input"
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
 * Account card: "Local · this Mac" on the desktop, "Signed in · <user>" in a
 * browser session.
 */
export function ownerWhere(t: ReturnType<typeof useT>, identity: AppIdentity | null | undefined): string {
  if (desktopBridge()) return t('shell.owner.local');
  const user = identity?.provider === 'host' ? identity.username : null;
  return user ? `${t('settings.account.signedIn')} · ${user}` : t('settings.account.signedIn');
}

/**
 * The Account card: where this Gian runs, the optional GitHub connection
 * (production desktops), Sign out (a browser session) and the getting
 * started guide (desktop). Same operations as the 0.7.7 Account page:
 * `auth.githubLogin` through GitHubConnect, `auth.logout` through the App's
 * sign-out, busy state from the run.
 */
function AccountCard() {
  const t = useT();
  const { identity = null, onSignOut } = useSettingsHost();
  const signingOut = useOperationPending(AUTH_ENTITY_KEY, 'auth.logout');
  const githubUser = identity?.provider === 'github' ? identity.user : null;
  const desktop = desktopBridge();
  const githubAvailable = Boolean(desktop?.githubAuth);

  return (
    <Card id="settings-section-account" data-settings-section="account" data-testid="settings8-account">
      <Row
        label={t('shell.owner.role')}
        help={(
          <span className="set-status">
            <StatusDot tone="success" size="sm" />
            {ownerWhere(t, identity)}
          </span>
        )}
      />
      {(githubAvailable || githubUser) && (
        <Row
          leading={githubUser
            ? <img className="set-account-avatar" src={githubUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
            : <span className="set-account-mark"><GitHubMark /></span>}
          label={githubUser ? (githubUser.name || githubUser.login) : t('settings8.account.github')}
          help={githubUser ? (
            <>
              <a href={githubUser.profileUrl} target="_blank" rel="noreferrer">@{githubUser.login}</a>
              {' · '}{t('settings.account.local')}
            </>
          ) : t('settings.account.githubOptional')}
          control={githubUser ? (
            <Button
              variant="danger-soft"
              size="sm"
              data-testid="settings8-github-disconnect"
              disabled={signingOut || !onSignOut}
              onClick={() => onSignOut?.()}
            >
              {signingOut ? t('settings.account.disconnecting') : t('settings.account.disconnectGitHub')}
            </Button>
          ) : <GitHubConnect compact />}
        />
      )}
      {desktop && !githubAvailable && !githubUser && (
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
    </Card>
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
    <div className="set-stack" data-testid="settings8-profile">
      <Section title={t('settings8.profile.you')}>
        <Card><OwnerProfileFields /></Card>
      </Section>
      <Section title={t('settings8.profile.account')}>
        <AccountCard />
        <p className="set-foot">{t('settings8.profile.account.hint')}</p>
      </Section>
    </div>
  );
}

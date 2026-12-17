import { useState } from 'react';
import { Link } from '../../app/router';
import { ApiError, api, isMock } from '../../api/http';
import { MemberAvatar } from '../../components/MemberAvatar';
import { useSession } from '../../stores/session';

export function ProfilePage() {
  const { session, refresh, logout } = useSession();
  const [name, setName] = useState(session?.member.display_name ?? '');
  const [handle, setHandle] = useState(session?.member.handle ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  if (!session) return null;
  const save = async () => {
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      if (!isMock) {
        const trimmedHandle = handle.trim();
        await api('/members/me', {
          method: 'PATCH',
          body: JSON.stringify({
            display_name: name,
            ...(trimmedHandle !== session.member.handle ? { handle: trimmedHandle } : {}),
            avatar_url: session.member.avatar_url,
          }),
        });
      }
      await refresh();
      setSaved(true);
    } catch (reason) {
      if (reason instanceof ApiError) {
        setError(reason.code === 'HANDLE_TAKEN' ? 'That handle is already taken.' : (reason.detail || reason.message));
      } else {
        setError('Could not save profile. Try again.');
      }
    } finally {
      setSaving(false);
    }
  };
  return <main className="placeholder-page"><Link to="/">Back to IM</Link><h1>Profile & account</h1><div className="profile-card"><MemberAvatar member={session.member} fallbackName={name} size="lg" /><label>Display name<input value={name} onChange={event => setName(event.target.value)} disabled={saving} /></label><label>Handle<input value={handle} onChange={event => setHandle(event.target.value)} disabled={saving} autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label><p>@{session.member.handle} · {session.role === 'owner' ? 'Owner' : 'Member'}</p>{error && <div className="error-banner" role="alert">{error}</div>}{saved && <p className="muted" role="status">Profile saved.</p>}<button className="primary" disabled={saving} onClick={() => void save()}>{saving ? 'Saving...' : 'Save profile'}</button><button className="danger-button" onClick={async () => { if (confirm('Sign out all Web sessions?')) { if (!isMock) await api('/auth/revoke-all', { method: 'POST' }); await logout(); } }}>Sign out all Web sessions</button></div></main>;
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { whoAmI } from '../api.js';
import { desktopBridge } from '../desktop-bridge.js';
import { wireAuthSink, type AuthIdentity } from '../operations/auth.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';

export type AppAuthStatus = 'checking' | 'login' | 'authenticated';
export type AppIdentity = AuthIdentity;

/**
 * Resolve the HTTP login before the realtime client starts. Password-backed
 * deployments otherwise open a socket with an empty token and reconnect
 * forever without ever rendering the login form.
 *
 * The Host session alone decides whether the app opens: the desktop's own
 * Host never asks for a password, so the desktop goes straight to the main
 * page. GitHub is optional there (production uses it only to avoid anonymous
 * GitHub rate limits for downloads); a connected account just replaces the
 * displayed identity, and disconnecting it falls back to the Host identity
 * instead of locking the app.
 *
 * Phase 3b (UI Operation Layer): `signOut` dispatches the `auth.logout`
 * operation (REST for host sessions, the desktop bridge for GitHub sessions
 * — the definition picks per provider); login/logout state transitions
 * arrive through the auth sink, wired here because this hook owns the
 * status/identity state. Takes the dispatcher as a parameter — App creates
 * it before calling this hook.
 */
export function useAppAuth(dispatch: OperationDispatcher['dispatch']) {
  const [status, setStatus] = useState<AppAuthStatus>('checking');
  const [identity, setIdentity] = useState<AppIdentity | null>(null);
  const hostIdentity = useRef<AppIdentity | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const user = await whoAmI();
      if (cancelled) return;
      if (!user) {
        setIdentity(null);
        setStatus('login');
        return;
      }
      const host: AppIdentity = { provider: 'host', username: user.user };
      hostIdentity.current = host;
      const githubAuth = desktopBridge()?.githubAuth;
      const github = githubAuth ? await githubAuth.getState().catch(() => null) : null;
      if (cancelled) return;
      setIdentity(github?.status === 'signed_in' ? { provider: 'github', user: github.user } : host);
      setStatus('authenticated');
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Settled auth operations land here (see operations/auth.ts).
  useEffect(() => {
    wireAuthSink({
      signedIn: next => {
        if (next.provider === 'host') hostIdentity.current = next;
        setIdentity(next);
        setStatus('authenticated');
      },
      signedOut: () => {
        // Disconnecting GitHub on the desktop keeps the Host session.
        if (desktopBridge() && hostIdentity.current) {
          setIdentity(hostIdentity.current);
          return;
        }
        setIdentity(null);
        setStatus('login');
      },
    });
    return () => wireAuthSink(null);
  }, []);

  const signOut = useCallback(() => {
    dispatch('auth.logout', { provider: identity?.provider ?? 'host' });
  }, [dispatch, identity]);

  return { status, identity, signOut };
}

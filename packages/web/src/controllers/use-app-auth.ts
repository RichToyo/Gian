import { useCallback, useEffect, useState } from 'react';
import { whoAmI } from '../api.js';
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
 * page. v0.8.4 removed the optional GitHub sign-in: the Host identity is the
 * only one, and a token an older build saved is no longer read here.
 *
 * Phase 3b (UI Operation Layer): `signOut` dispatches the `auth.logout`
 * operation (REST); login/logout state transitions
 * arrive through the auth sink, wired here because this hook owns the
 * status/identity state. Takes the dispatcher as a parameter — App creates
 * it before calling this hook.
 */
export function useAppAuth(dispatch: OperationDispatcher['dispatch']) {
  const [status, setStatus] = useState<AppAuthStatus>('checking');
  const [identity, setIdentity] = useState<AppIdentity | null>(null);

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
      setIdentity({ provider: 'host', username: user.user });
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
        setIdentity(next);
        setStatus('authenticated');
      },
      signedOut: () => {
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

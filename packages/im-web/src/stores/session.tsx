import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { LoginRequest, SessionResponse } from '../api/contract';
import { api, isMock, onAuthLost, setCsrf } from '../api/http';
import fixture from '../mocks/fixtures/session.json';

type SessionState = {
  session: SessionResponse | null;
  loading: boolean;
  expired: boolean;
  login: (request: LoginRequest) => Promise<SessionResponse>;
  refresh: () => Promise<SessionResponse | null>;
  completeLogin: () => Promise<SessionResponse>;
  logout: () => Promise<void>;
  dismissExpired: () => void;
  markExpired: () => void;
};
const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [expired, setExpired] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const next = isMock ? fixture.session as SessionResponse : await api<SessionResponse>('/session');
      setCsrf(next.csrf_token);
      setSession(previous => {
        if (previous && previous.member.id !== next.member.id) localStorage.removeItem('im.lastSeq');
        return next;
      });
      setExpired(false);
      return next;
    } catch {
      setSession(null);
      return null;
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => onAuthLost(() => setExpired(true)), []);
  const completeLogin = useCallback(async () => {
    const next = await refresh();
    if (!next) throw new Error('Session unavailable');
    return next;
  }, [refresh]);
  const login = useCallback(async (request: LoginRequest) => {
    if (!isMock) await api('/auth/login', { method: 'POST', body: JSON.stringify(request) });
    const next = await completeLogin();
    if (request.company) localStorage.setItem('im.lastCompany', request.company);
    return next;
  }, [completeLogin]);
  const logout = useCallback(async () => {
    if (!isMock) await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setSession(null);
    setExpired(false);
  }, []);
  const value = useMemo(() => ({ session, loading, expired, login, refresh, completeLogin, logout, dismissExpired: () => setExpired(false), markExpired: () => setExpired(true) }), [session, loading, expired, login, refresh, completeLogin, logout]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error('SessionProvider is required');
  return value;
}
export const hasCapability = (session: SessionResponse | null, capability: import('../api/contract').Capability) => Boolean(session?.capabilities.includes(capability));
export function RequireRebind({ children }: { children: ReactNode }) {
  const { session } = useSession();
  if (session?.must_rebind_totp) return <RebindRedirect />;
  return children;
}
function RebindRedirect() {
  const { useRouter } = awaitImport;
  const { navigate } = useRouter();
  useEffect(() => { navigate('/rebind-totp', true); }, [navigate]);
  return null;
}
import * as awaitImport from '../app/router';

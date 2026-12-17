import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Providers } from './app/providers';
import { AppShell } from './app/AppShell';
import { useRouter } from './app/router';
import { useSession } from './stores/session';
import { LoginPage } from './features/auth/LoginPage';
import { SetupPage } from './features/auth/SetupPage';
import { RebindTotpPage } from './features/auth/RebindTotpPage';
import { registerServiceWorker } from './pwa/registerSW';
import { UpdateBanner } from './components/UpdateBanner';
import './styles/tokens.css';
import './styles/app.css';

function App() {
  const { path, navigate } = useRouter();
  const { session, loading } = useSession();
  const [worker, setWorker] = useState<ServiceWorker | null>(null);
  useEffect(() => registerServiceWorker(setWorker), []);
  useEffect(() => {
    if (loading) return;
    if (session?.must_rebind_totp && path !== '/rebind-totp') navigate('/rebind-totp', true);
    else if (!session && !['/login', '/setup', '/join'].includes(path)) navigate('/login', true);
    else if (session && ['/login', '/setup', '/join'].includes(path)) navigate('/', true);
  }, [session, loading, path, navigate]);
  if (loading) return <div className="loading">Connecting to Gian IM...</div>;
  const page = path === '/login' ? <LoginPage /> : path === '/setup' ? <SetupPage /> : path === '/join' ? <SetupPage invite /> : path === '/rebind-totp' ? <RebindTotpPage /> : session ? <AppShell key={session.member.id} /> : null;
  return <>{page}<UpdateBanner worker={worker} /></>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Providers><App /></Providers></StrictMode>);

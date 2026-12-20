import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Providers } from './app/providers';
import { useRouter } from './app/router';
import { useSession } from './stores/session';
import { LoginPage } from './features/auth/LoginPage';
import { SetupPage } from './features/auth/SetupPage';
import { RebindTotpPage } from './features/auth/RebindTotpPage';
import { SessionExpiredModal } from './features/auth/SessionExpiredModal';
import { registerServiceWorker } from './pwa/registerSW';
import { UpdateBanner } from './components/UpdateBanner';
import AdminApp from './admin';
import './admin/styles/console.css';

// The Admin Console is the primary im-web shell: /im lands on /im/admin.
// The standalone Web IM chat code (app/AppShell and features/*) stays in the
// tree but is not routed.
const AUTH_PATHS = ['/login', '/setup', '/join'];

function App() {
  const { path, navigate } = useRouter();
  const { session, loading } = useSession();
  const [worker, setWorker] = useState<ServiceWorker | null>(null);
  useEffect(() => registerServiceWorker(setWorker), []);
  useEffect(() => {
    if (loading) return;
    if (session?.must_rebind_totp) { if (path !== '/rebind-totp') navigate('/rebind-totp', true); }
    else if (!session) { if (!AUTH_PATHS.includes(path)) navigate('/login', true); }
    else if (!path.startsWith('/admin/') || path === '/admin/') navigate('/admin/overview', true);
  }, [session, loading, path, navigate]);
  if (loading) return <div className="boot" role="status">Connecting to Gian-IM…</div>;
  const page = path === '/login' ? <LoginPage /> : path === '/setup' ? <SetupPage /> : path === '/join' ? <SetupPage invite />
    : path === '/rebind-totp' ? <RebindTotpPage /> : session && path.startsWith('/admin/') ? <AdminApp key={session.member.id} session={session} /> : null;
  return <>{page}<SessionExpiredModal /><UpdateBanner worker={worker} /></>;
}

async function boot() {
  // Dev-only mock API (?mock=admin). import.meta.env.DEV is false in
  // production builds, so this branch and the mock module are dropped.
  if (import.meta.env.DEV && new URLSearchParams(location.search).get('mock') === 'admin') {
    const { installMockAdmin } = await import('./admin/mock/install');
    installMockAdmin(new URLSearchParams(location.search));
  }
  createRoot(document.getElementById('root')!).render(<StrictMode><Providers><App /></Providers></StrictMode>);
}
void boot();

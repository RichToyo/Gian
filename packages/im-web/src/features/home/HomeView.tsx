import { Link } from '../../app/router';
import { useSession, hasCapability } from '../../stores/session';

export function HomeView({ threads = false }: { threads?: boolean }) {
  const { session } = useSession();
  if (!hasCapability(session, threads ? 'threads' : 'home')) return <main className="placeholder-page"><h1>Feature unavailable</h1><Link to="/">Back to IM</Link></main>;
  return <main className="placeholder-page"><Link to="/">Back to IM</Link><h1>{threads ? 'Threads' : 'Home'}</h1><p>{threads ? 'Threads you reply to or follow will appear here.' : 'You are all caught up.'}</p></main>;
}

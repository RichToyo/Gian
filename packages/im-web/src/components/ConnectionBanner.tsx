import { useEffect, useState } from 'react';
import type { ConnectionState } from '../realtime/connection';

export function ConnectionBanner({ state }: { state: ConnectionState }) {
  const [visible, setVisible] = useState(false);
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (state === 'reconnecting') { const timer = setTimeout(() => setVisible(true), 2000); return () => clearTimeout(timer); }
    setVisible(state === 'offline');
    if (state === 'restored') { setRestored(true); const timer = setTimeout(() => setRestored(false), 1500); return () => clearTimeout(timer); }
  }, [state]);
  if (!visible && !restored) return null;
  return <div role="status" className={`connection-banner ${restored ? 'restored' : state}`}>{restored ? 'Connection restored' : state === 'offline' ? 'You are offline. Showing loaded messages.' : 'Reconnecting...'}</div>;
}

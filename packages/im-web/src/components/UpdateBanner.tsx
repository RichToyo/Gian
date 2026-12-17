export function UpdateBanner({ worker }: { worker: ServiceWorker | null }) {
  if (!worker) return null;
  return <div className="update-banner">A new version of Gian IM is ready.<button onClick={() => { worker.postMessage({ type: 'SKIP_WAITING' }); navigator.serviceWorker?.addEventListener('controllerchange', () => location.reload(), { once: true }); }}>Refresh</button></div>;
}

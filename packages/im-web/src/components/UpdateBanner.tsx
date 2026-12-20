export function UpdateBanner({ worker }: { worker: ServiceWorker | null }) {
  if (!worker) return null;
  return <div className="toast" role="status">A new version of the Admin Console is ready.<button type="button" className="btn sm" onClick={() => { worker.postMessage({ type: 'SKIP_WAITING' }); navigator.serviceWorker?.addEventListener('controllerchange', () => location.reload(), { once: true }); }}>Refresh</button></div>;
}

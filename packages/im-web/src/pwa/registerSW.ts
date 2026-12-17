export function registerServiceWorker(onUpdate: (worker: ServiceWorker) => void) {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;
  void navigator.serviceWorker.register('/im/sw.js').then(registration => {
    if (registration.waiting) onUpdate(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      worker?.addEventListener('statechange', () => { if (worker.state === 'installed' && navigator.serviceWorker.controller) onUpdate(worker); });
    });
  });
}

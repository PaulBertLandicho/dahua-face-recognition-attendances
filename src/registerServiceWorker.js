export async function clearAppCachesAndReload() {
  try {
    if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
    }
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
    }
  } catch (e) {
    console.warn('Cache cleanup warning:', e);
  }
  if (typeof window !== 'undefined' && window.location) {
    window.location.reload();
  }
}

export default function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const swUrl = '/service-worker.js';
  navigator.serviceWorker.register(swUrl).then((reg) => {
    console.log('Service worker registered:', reg);
    // Actively check for updated service worker (e.g. after new cPanel deploys)
    if (typeof reg.update === 'function') {
      reg.update().catch(() => {});
    }
    // Listen for messages from SW
    navigator.serviceWorker.addEventListener('message', (ev) => {
      try {
        const data = ev.data || {};
        if (data && data.type === 'SYNC_OFFLINE_QUEUE_REQUEST') {
          // request clients to perform sync; clients will handle
          window.dispatchEvent(new CustomEvent('sw:sync-offline-queue', { detail: data }));
        }
      } catch (e) {}
    });
  }).catch((err) => console.warn('Service worker registration failed', err));
}

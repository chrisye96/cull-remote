// Service worker: keeps the app shell and the cached previews usable without a connection.
const SHELL_CACHE = 'lrc-shell';
const PREVIEW_CACHE = 'lrc-previews';
const SHELL_WAIT_MS = 3000;
const PREVIEW_WAIT_MS = 15000;
const SHELL = [
  '/',
  '/style.css',
  '/js/api.js',
  '/js/autocache.js',
  '/js/cachedialog.js',
  '/js/cacheplan.js',
  '/js/cacher.js',
  '/js/data.js',
  '/js/dom.js',
  '/js/grid.js',
  '/js/i18n.js',
  '/js/main.js',
  '/js/markmenu.js',
  '/js/messages.js',
  '/js/prefs.js',
  '/js/quality.js',
  '/js/queue.js',
  '/js/settings.js',
  '/js/sources.js',
  '/js/state.js',
  '/js/store.js',
  '/js/strings.js',
  '/js/sync.js',
  '/js/tree.js',
  '/js/viewer.js',
  '/js/zoom.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// Shell files have plain names, so the network copy wins whenever the computer answers
// in time; the last copy seen is used otherwise.
async function shell(path) {
  const cache = await caches.open(SHELL_CACHE);
  const copy = await cache.match(path, { ignoreSearch: true });
  if (copy && !navigator.onLine) return copy;
  try {
    // Only race the clock when there is a copy to fall back on.
    const res = await fetch(path, copy ? { signal: AbortSignal.timeout(SHELL_WAIT_MS) } : {});
    if (res.ok) await cache.put(path, res.clone());
    return res;
  } catch {
    return copy ?? Response.error();
  }
}

// Previews are stored only when the page caches a folder, so this reads and never writes.
async function preview(request) {
  const url = new URL(request.url);
  url.searchParams.delete('retry');
  const exact = url.searchParams.has('exact'); // No other size will do.
  url.searchParams.delete('exact');
  const wantsStd = url.searchParams.get('size') === 'std';
  const other = new URL(url);
  other.searchParams.set('size', wantsStd ? 'hd' : 'std');
  const cache = await caches.open(PREVIEW_CACHE);
  // A cached high-quality preview also answers a standard-quality request.
  const hit = (await cache.match(url.href)) ?? (wantsStd ? await cache.match(other.href) : undefined);
  if (hit) return hit;
  try {
    return await fetch(request, { signal: AbortSignal.timeout(PREVIEW_WAIT_MS) });
  } catch {
    if (exact) return Response.error();
    // No connection: another cached size of this photo is better than nothing. Thumbnails
    // are never cached themselves, so offline the grid is drawn from these.
    for (const size of ['std', 'hd']) {
      other.searchParams.set('size', size);
      const copy = await cache.match(other.href);
      if (copy) return copy;
    }
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/preview/')) event.respondWith(preview(request));
  else if (!url.pathname.startsWith('/api/')) event.respondWith(shell(url.pathname));
});

const CACHE_NAME = 'image-resizer-v9';

const PRECACHE = [
    './',
    './index.html',
    './styles.css',
    './app.js',
    './manifest.json',
    './fallback.html',
    './vendor/jszip.min.js',
    './icon.svg',
    './apple-touch-icon.png',
    './icon-192.png',
    './icon-512.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        // Add each file on its own. One missing file must not block offline use.
        await Promise.all(PRECACHE.map(async (path) => {
            try {
                const response = await fetch(path, { cache: 'reload' });
                if (response.ok) await cache.put(path, response);
            } catch (error) {
                console.warn('Could not save', path, 'for offline use.', error);
            }
        }));
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(
            keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
        );
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    if (request.mode === 'navigate') {
        event.respondWith((async () => {
            try {
                const fresh = await fetch(request);
                const cache = await caches.open(CACHE_NAME);
                cache.put('./index.html', fresh.clone());
                return fresh;
            } catch (error) {
                return (await caches.match(request))
                    || (await caches.match('./index.html'))
                    || (await caches.match('./fallback.html'));
            }
        })());
        return;
    }

    // New files first, so a new version of the app replaces the old cache.
    event.respondWith((async () => {
        try {
            const response = await fetch(request, { cache: 'no-cache' });
            if (response.ok) {
                const cache = await caches.open(CACHE_NAME);
                cache.put(request, response.clone());
            }
            return response;
        } catch (error) {
            const cached = await caches.match(request);
            if (cached) return cached;
            throw error;
        }
    })());
});

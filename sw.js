'use strict';

// scripts/build.py fills in the release id and file hashes for GitHub Pages.
const RELEASE = null;
const VERSION = `v0.3.3-${RELEASE?.version ?? 'dev'}`;
const SCOPE_URL = new URL(self.registration.scope);
const CACHE_PREFIX = `na-kontroli-beta::${encodeURIComponent(SCOPE_URL.href)}::`;
const CACHE_NAME = `${CACHE_PREFIX}${VERSION}`;
const INDEX_URL = new URL('index.html', SCOPE_URL).href;
const APPLE_ICON_URL = new URL('icons/apple-touch-icon.png', SCOPE_URL).href;
const SCRIPT_TYPES = ['application/javascript', 'text/javascript'];
const FILE_TYPES = {
  'index.html': ['text/html'],
  'styles.css': ['text/css'],
  // Some static servers lack a specific MIME type for .webmanifest.
  'manifest.webmanifest': ['application/manifest+json', 'application/json', 'application/octet-stream'],
  'js/app.js': SCRIPT_TYPES,
  'js/store.js': SCRIPT_TYPES,
  'icons/icon.svg': ['image/svg+xml'],
  'icons/icon-192.png': ['image/png'],
  'icons/icon-512.png': ['image/png'],
  'icons/maskable-512.png': ['image/png'],
  'icons/apple-touch-icon.png': ['image/png'],
};

const ASSETS = new Map(Object.keys(FILE_TYPES).map((path) => [new URL(path, SCOPE_URL).href, path]));

function canonicalURL(value) {
  const url = new URL(value);
  url.search = '';
  url.hash = '';
  return url.href;
}

async function isValidAsset(url, response) {
  const path = ASSETS.get(url);
  if (!path || !response || response.status !== 200 || response.type !== 'basic' ||
      response.redirected || response.url !== url) return false;
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!FILE_TYPES[path].includes(mime)) return false;
  const body = await response.clone().arrayBuffer();
  if (!body.byteLength) return false;
  if (!RELEASE) return true;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  const hex = Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('');
  return hex === RELEASE.checksums[path];
}

async function fetchVerifiedAsset(url) {
  const response = await fetch(url, {
    mode: 'same-origin',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
  });
  if (!await isValidAsset(url, response)) throw new Error(`Invalid release asset: ${ASSETS.get(url)}`);
  return response;
}

async function populateCache() {
  // Download and check the whole release before writing to its own cache.
  const files = await Promise.all([...ASSETS.keys()].map(async (url) => [url, await fetchVerifiedAsset(url)]));
  const cache = await caches.open(CACHE_NAME);
  for (const [url, response] of files) await cache.put(url, response);
}

async function loadAsset(url, requireCache = false) {
  let cache;
  try {
    cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(url);
    if (await isValidAsset(url, cached)) return cached;
  } catch (error) {
    if (requireCache) throw error;
    // A storage error need not prevent online use.
  }
  const fresh = await fetchVerifiedAsset(url);
  if (requireCache) await cache.put(url, fresh.clone());
  else if (cache) await cache.put(url, fresh.clone()).catch(() => {});
  return fresh;
}

self.addEventListener('install', (event) => {
  event.waitUntil(populateCache());
});

self.addEventListener('message', (event) => {
  if (!event.source?.url) return;
  const url = canonicalURL(event.source.url);
  if (url !== SCOPE_URL.href && url !== INDEX_URL) return;
  if (event.data?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  } else if (event.data?.type === 'ENSURE_CACHE') {
    event.waitUntil((async () => {
      const results = await Promise.allSettled([...ASSETS.keys()].map((asset) => loadAsset(asset, true)));
      event.ports?.[0]?.postMessage({ ready: results.every((result) => result.status === 'fulfilled') });
    })());
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
        .map((name) => caches.delete(name)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  let url = canonicalURL(event.request.url);
  if (url === SCOPE_URL.href) url = INDEX_URL;
  if (url === `${SCOPE_URL.href}apple-touch-icon.png` || url === `${SCOPE_URL.href}apple-touch-icon-precomposed.png`) {
    url = APPLE_ICON_URL;
  }
  if (ASSETS.has(url)) {
    event.respondWith(loadAsset(url));
  } else if (url === `${SCOPE_URL.href}favicon.ico`) {
    event.respondWith(Promise.resolve(new Response(null, { status: 204 })));
  }
});

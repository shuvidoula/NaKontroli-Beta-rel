import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'na-kontroli-build-'));
after(() => rmSync(fixture, { recursive: true, force: true }));
for (const file of ['index.html', 'styles.css', 'sw.js', 'manifest.webmanifest', '.nojekyll', 'js', 'icons', 'scripts']) {
  cpSync(join(root, file), join(fixture, file), { recursive: true });
}

function build() {
  execFileSync('python3', ['scripts/build.py'], { cwd: fixture });
  return readFileSync(join(fixture, 'dist/sw.js'), 'utf8');
}

const worker = build();
const files = new Map(readdirSync(join(fixture, 'dist'), { recursive: true, withFileTypes: true })
  .filter((item) => item.isFile() && !['.nojekyll', 'sw.js'].includes(item.name))
  .map((item) => {
    const name = join(item.parentPath, item.name);
    return [name.slice(join(fixture, 'dist').length + 1).replaceAll('\\', '/'), readFileSync(name)];
  }));

function responseFor(url, body, mime, extra = {}) {
  const response = new Response(body, {
    headers: { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff' },
  });
  // Synthetic Node responses lack the browser's network metadata.
  Object.defineProperties(response, {
    type: { value: 'basic' },
    url: { value: extra.url ?? url },
    redirected: { value: extra.redirected ?? false },
    clone: { value: () => responseFor(url, body, mime, extra) },
  });
  return response;
}

function simulate({ scope = 'https://example.test/notes/', script = worker, override = {} } = {}) {
  const handlers = {};
  const cachesByName = new Map();
  const requests = [];
  let online = true;
  const cacheAPI = {
    keys: async () => [...cachesByName.keys()],
    delete: async (name) => cachesByName.delete(name),
    open: async (name) => {
      if (!cachesByName.has(name)) cachesByName.set(name, new Map());
      const cache = cachesByName.get(name);
      return {
        match: async (url) => cache.get(url)?.clone(),
        put: async (url, value) => cache.set(url, value),
      };
    },
  };
  const mimeTypes = {
    js: 'application/javascript; charset=utf-8', css: 'text/css', svg: 'image/svg+xml',
    png: 'image/png', html: 'text/html', webmanifest: 'application/manifest+json',
  };
  const environment = {
    URL, Response, crypto: webcrypto, caches: cacheAPI,
    self: {
      registration: { scope },
      addEventListener: (type, handler) => { handlers[type] = handler; },
      clients: { claim: async () => {} },
      skipWaiting: async () => true,
    },
    fetch: async (url, options) => {
      requests.push(url);
      if (!online) throw new Error('offline');
      assert.equal(options.redirect, 'error');
      assert.equal(options.mode, 'same-origin');
      assert.equal(options.credentials, 'omit');
      assert.ok(url.startsWith(scope));
      const path = url.slice(scope.length);
      const change = override[path] || {};
      return responseFor(url, change.body ?? files.get(path), change.mime ?? mimeTypes[path.split('.').pop()], change);
    },
  };
  runInNewContext(script, environment);
  const dispatch = (name, props = {}) => {
    let task;
    const wait = (promise) => { task = promise; };
    handlers[name]({ ...props, waitUntil: wait, respondWith: wait });
    return task;
  };
  return {
    scope, requests, cachesByName, dispatch,
    offline: () => { online = false; },
    cacheName: runInNewContext('CACHE_NAME', environment),
    get: (path) => dispatch('fetch', { request: new Request(new URL(path, scope)) }),
  };
}

test('release includes only static files and changes cache on worker or asset edits', () => {
  const first = simulate().cacheName;
  assert.match(first, /::v0\.3\.2-[a-f0-9]{24}$/);
  assert.equal(build(), worker);
  appendFileSync(join(fixture, 'sw.js'), '\n// test worker change\n');
  const second = simulate({ script: build() }).cacheName;
  assert.notEqual(first, second);
  appendFileSync(join(fixture, 'js/app.js'), '\n// test asset change\n');
  assert.notEqual(second, simulate({ script: build() }).cacheName);
  assert.equal(files.size, 10);
  assert.ok(!files.has('scripts/build.py'));
});

for (const scope of ['https://example.test/', 'https://example.test/notes/']) {
  test(`offline startup and exact asset routing at ${scope}`, async () => {
    const app = simulate({ scope });
    await app.dispatch('install');
    assert.equal(app.requests.length, files.size);
    app.offline();
    for (const [path, body] of files) {
      const response = await app.get(path);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
    }
    assert.equal(await (await app.get('./?source=icon')).text(), files.get('index.html').toString());
    assert.equal(app.get('unrelated/'), undefined);
    assert.equal(app.get('https://other.test/notes/js/app.js'), undefined);
    assert.equal(app.requests.length, files.size);
  });
}

test('reject redirects, wrong paths, wrong MIME and mixed release content before writing the cache', async () => {
  for (const change of [
    { redirected: true }, { url: 'https://example.test/notes/js/store.js' },
    { mime: 'text/html' }, { mime: 'application/javascript-wrong' }, { body: 'other release' },
  ]) {
    const app = simulate({ override: { 'js/app.js': change } });
    await assert.rejects(app.dispatch('install'), /Invalid release asset/);
    assert.equal(app.cachesByName.size, 0);
  }
});

test('repair a damaged entry from the same release and ignore unrelated caches', async () => {
  const app = simulate({ override: { 'manifest.webmanifest': { mime: 'application/octet-stream' } } });
  await app.dispatch('install');
  const cache = app.cachesByName.get(app.cacheName);
  const url = app.scope + 'js/app.js';
  cache.set(url, responseFor(url, 'wrong bytes', 'text/javascript'));
  await app.dispatch('message', { source: { url: app.scope }, data: { type: 'ENSURE_CACHE' } });
  assert.equal(app.requests.length, files.size + 1);
  assert.equal(await (await app.get(url)).text(), files.get('js/app.js').toString());
  app.cachesByName.set('other-app', new Map(cache));
  const previous = app.cacheName.replace(/::v[^:]+$/, '::v0.1');
  app.cachesByName.set(previous, new Map(cache));
  await app.dispatch('activate');
  assert.ok(!app.cachesByName.has(previous));
  assert.ok(app.cachesByName.has('other-app'));
  cache.delete(url);
  app.offline();
  await assert.rejects(app.get(url), /offline/);
});

test('the offline indicator requires all files even when a worker is already active', async () => {
  const app = simulate();
  await app.dispatch('install');
  app.offline();
  const replies = [];
  const check = () => app.dispatch('message', {
    source: { url: app.scope }, data: { type: 'ENSURE_CACHE' },
    ports: [{ postMessage: (reply) => replies.push(reply.ready) }],
  });
  await check();
  app.cachesByName.get(app.cacheName).delete(app.scope + 'js/store.js');
  await check();
  assert.deepEqual(replies, [true, false]);
});

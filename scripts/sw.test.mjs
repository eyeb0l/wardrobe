import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const SW_SOURCE = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');

function createHarness(initialCaches = {}, fetchImpl = async () => { throw new Error('offline'); }) {
  const store = new Map();
  for (const [name, entries] of Object.entries(initialCaches)) {
    store.set(name, new Map(Object.entries(entries)));
  }
  const cacheApi = (name) => ({
    async addAll(paths) {
      const bucket = store.get(name) || new Map();
      store.set(name, bucket);
      for (const path of paths) bucket.set(new URL(path, 'https://wardrobe.example').href, makeResponse(200, '<html>shell</html>'));
    },
    async put(request, response) {
      if (harness.failPut) throw new Error('QuotaExceededError');
      const bucket = store.get(name) || new Map();
      store.set(name, bucket);
      const key = typeof request === 'string' ? new URL(request, 'https://wardrobe.example').href : request.url;
      bucket.set(key, response);
    },
    async match(request) {
      const bucket = store.get(name);
      if (!bucket) return undefined;
      const key = typeof request === 'string' ? new URL(request, 'https://wardrobe.example').href : request.url;
      return bucket.get(key);
    },
    async keys() {
      const bucket = store.get(name);
      return bucket ? [...bucket.keys()].map((url) => ({ url })) : [];
    },
    async delete(request) {
      const bucket = store.get(name);
      if (!bucket) return false;
      const key = typeof request === 'string' ? request : request.url;
      return bucket.delete(key);
    },
  });

  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      return cacheApi(name);
    },
    async keys() { return [...store.keys()]; },
    async delete(name) { return store.delete(name); },
    async match(request) {
      const key = typeof request === 'string' ? new URL(request, 'https://wardrobe.example').href : request.url;
      for (const bucket of store.values()) {
        if (bucket.has(key)) return bucket.get(key);
      }
      return undefined;
    },
  };

  const listeners = new Map();
  const self = {
    location: new URL('https://wardrobe.example/sw.js'),
    addEventListener(type, fn) { listeners.set(type, fn); },
    skipWaiting() {},
    clients: { claim() {} },
  };

  const harness = {
    store,
    failPut: false,
    async dispatchActivate() {
      const pending = [];
      listeners.get('activate')({ waitUntil: (promise) => pending.push(promise) });
      await Promise.all(pending);
    },
    async dispatchNavigate(url) {
      let responded;
      const pending = [];
      listeners.get('fetch')({
        request: { method: 'GET', mode: 'navigate', url },
        respondWith(promise) { responded = promise; },
        waitUntil(promise) { pending.push(promise); },
      });
      const response = await responded;
      await Promise.all(pending);
      return { response, waitUntilCount: pending.length };
    },
  };

  vm.runInNewContext(SW_SOURCE, {
    self,
    caches,
    URL,
    Set,
    Promise,
    fetch: (request) => fetchImpl(request),
  });

  return harness;
}

function makeResponse(status, body, { contentType = 'text/html; charset=utf-8', redirected = false, type = 'basic' } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    redirected,
    type,
    body,
    headers: { get: (name) => name.toLowerCase() === 'content-type' ? contentType : null },
    clone() { return makeResponse(status, body, { contentType, redirected, type }); },
  };
}

test('22-03: activate deletes only retired Wardrobe caches and preserves unrelated caches', async () => {
  const harness = createHarness({
    'open-wardrobe-shell-v0': { 'https://wardrobe.example/': makeResponse(200, 'old shell') },
    'wardrobe-images-v0': { 'https://wardrobe.example/_ipx/old': makeResponse(200, 'img') },
    'open-wardrobe-shell-v1': { 'https://wardrobe.example/': makeResponse(200, 'current shell') },
    'wardrobe-images-v1': { 'https://wardrobe.example/_ipx/cur': makeResponse(200, 'img') },
    'transformers-cache': { 'https://huggingface.co/model.onnx': makeResponse(200, 'onnx') },
    'other-feature-cache': { 'https://wardrobe.example/other': makeResponse(200, 'data') },
  });

  await harness.dispatchActivate();
  assert.deepEqual(
    [...harness.store.keys()].sort(),
    ['open-wardrobe-shell-v1', 'other-feature-cache', 'transformers-cache', 'wardrobe-images-v1'],
  );
});

test('22-04: navigation caches only OK non-redirected HTML via waitUntil and never overwrites shell with 503 or auth redirects', async () => {
  const url = 'https://wardrobe.example/';
  const replies = [
    () => Promise.resolve(makeResponse(200, '<html>good shell</html>')),
    () => Promise.resolve(makeResponse(503, '<html>service unavailable</html>')),
    () => Promise.reject(new Error('network down')),
    () => Promise.resolve(makeResponse(200, '<html>sso login</html>', { redirected: true })),
    () => Promise.reject(new Error('network down')),
    () => Promise.resolve(makeResponse(200, '{"ok":true}', { contentType: 'application/json' })),
    () => Promise.reject(new Error('network down')),
  ];
  let index = 0;
  const harness = createHarness({}, () => replies[index++]());

  // 1. Online 200 HTML caches the shell through event.waitUntil.
  const first = await harness.dispatchNavigate(url);
  assert.equal(first.response.status, 200);
  assert.equal(first.response.body, '<html>good shell</html>');
  assert.equal(first.waitUntilCount, 1);

  // 2. Online 503 is returned to the page, but does not replace the cached shell.
  const outage = await harness.dispatchNavigate(url);
  assert.equal(outage.response.status, 503);
  assert.equal(outage.waitUntilCount, 0);

  // 3. Subsequent offline navigation falls back to the good cached 200 shell.
  const offlineAfter503 = await harness.dispatchNavigate(url);
  assert.equal(offlineAfter503.response.status, 200);
  assert.equal(offlineAfter503.response.body, '<html>good shell</html>');

  // 4. Authentication redirect is returned online, but does not overwrite the cached shell.
  const authRedirect = await harness.dispatchNavigate(url);
  assert.equal(authRedirect.response.redirected, true);
  assert.equal(authRedirect.waitUntilCount, 0);

  // 5. Offline navigation still serves the good cached shell.
  const offlineAfterRedirect = await harness.dispatchNavigate(url);
  assert.equal(offlineAfterRedirect.response.status, 200);
  assert.equal(offlineAfterRedirect.response.body, '<html>good shell</html>');

  // 6. Non-HTML 200 does not overwrite the cached shell.
  const nonHtml = await harness.dispatchNavigate(url);
  assert.equal(nonHtml.response.status, 200);
  assert.equal(nonHtml.waitUntilCount, 0);

  const offlineAfterJson = await harness.dispatchNavigate(url);
  assert.equal(offlineAfterJson.response.body, '<html>good shell</html>');
});

test('22-04: cache write failure still leaves the online navigation response usable', async () => {
  const url = 'https://wardrobe.example/outfits';
  const harness = createHarness({}, async () => makeResponse(200, '<html>outfits</html>'));
  harness.failPut = true;

  const result = await harness.dispatchNavigate(url);
  assert.equal(result.response.status, 200);
  assert.equal(result.response.body, '<html>outfits</html>');
  assert.equal(result.waitUntilCount, 1);
});

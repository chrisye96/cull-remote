import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';

// A module missing from the list would only fail later, on a device with no connection.
test('the service worker precaches every shell file', async () => {
  const source = await readFile('web/sw.js', 'utf8');
  const listed = [...source.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const scripts = (await readdir('web/js')).filter((name) => name.endsWith('.js')).map((name) => `/js/${name}`);
  assert.deepEqual(listed.sort(), ['/', '/style.css', ...scripts].sort());
});

// Runs web/sw.js with only these previews cached and no connection; returns a fetch function.
async function offlineWorker(cached) {
  const listeners = {};
  const origin = 'http://local';
  const cache = { match: async (url) => (cached.includes(url.replace(origin, '')) ? { from: url.replace(origin, '') } : undefined) };
  const self = { location: { origin }, addEventListener: (type, fn) => { listeners[type] = fn; } };
  const context = { self, URL, AbortSignal, Response, caches: { open: async () => cache }, fetch: async () => { throw new TypeError('offline'); } };
  vm.runInNewContext(await readFile('web/sw.js', 'utf8'), context);
  return (path) => new Promise((resolve) => {
    listeners.fetch({ request: { method: 'GET', url: origin + path }, respondWith: resolve });
  });
}

test('offline another size stands in for a preview, unless the exact one is asked for', async () => {
  const ask = await offlineWorker(['/api/preview/A?size=std', '/api/preview/B?size=hd']);
  assert.equal((await ask('/api/preview/A?size=hd')).from, '/api/preview/A?size=std');
  assert.equal((await ask('/api/preview/A?size=hd&exact=1')).type, 'error');
  assert.equal((await ask('/api/preview/B?size=hd&exact=1')).from, '/api/preview/B?size=hd');
});

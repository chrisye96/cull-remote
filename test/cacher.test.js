import test from 'node:test';
import assert from 'node:assert/strict';
import { cachePhotos } from '../web/js/cacher.js';

// The browser parts cacher.js uses. `statusOf(id)` gives the HTTP status of a photo's preview,
// or null when the request itself fails. Waits between tries end at once.
function fakeBrowser(t, statusOf) {
  const stored = new Set();
  const asked = [];
  const cache = {
    match: async (url) => (stored.has(url) ? {} : undefined),
    put: async (url) => { stored.add(url); },
    delete: async (url) => stored.delete(url),
  };
  const before = { caches: globalThis.caches, document: globalThis.document };
  globalThis.caches = { open: async () => cache };
  globalThis.document = { hidden: false };
  t.after(() => Object.assign(globalThis, before));
  t.mock.method(globalThis, 'setTimeout', (fn) => { setImmediate(fn); });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const id = url.match(/preview\/([^?]+)/)[1];
    asked.push(id);
    const status = statusOf(id);
    if (status === null) throw new TypeError('Failed to fetch');
    // A picture takes longer to arrive than an error does, so errors can follow each other.
    if (status === 200) for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
    return { url: '', ok: status === 200, status };
  });
  return { stored, asked };
}

const folder = (count) => Array.from({ length: count }, (_, i) => ({ id: String(i) }));
const run = (photos) => cachePhotos(photos, 'hd', { signal: new AbortController().signal });

test('photos Lightroom has no preview for are passed over, however many follow each other', async (t) => {
  const broken = new Set(['20', '21', '22', '23', '24', '25']);
  const { stored } = fakeBrowser(t, (id) => (broken.has(id) ? 502 : 200));
  assert.deepEqual(await run(folder(60)), { cached: 54, failed: 6 });
  assert.equal(stored.size, 54);
});

test('a photo the plug-in cannot deliver is asked for twice, not three times', async (t) => {
  const { asked } = fakeBrowser(t, () => 502);
  assert.deepEqual(await run(folder(1)), { cached: 0, failed: 1 });
  assert.equal(asked.length, 2);
});

for (const [name, status] of [['no connection', null], ['Lightroom not running', 503], ['Lightroom not answering', 504]]) {
  test(`a run stops early with ${name}`, async (t) => {
    const { asked } = fakeBrowser(t, () => status);
    await assert.rejects(run(folder(60)), /stalled/);
    assert.ok(new Set(asked).size < 10);
  });
}

test('a broken photo between failed connections does not hide that the computer is gone', async (t) => {
  const { asked } = fakeBrowser(t, (id) => (Number(id) < 3 ? 502 : 503));
  await assert.rejects(run(folder(60)), /stalled/);
  assert.ok(new Set(asked).size < 13);
});

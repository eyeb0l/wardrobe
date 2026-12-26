import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { imageVersion, rememberImageVersions } from '../src/image-versions.mjs';
import { readStored } from '../src/weather.mjs';

test('01-27: non-image fields never evict cached image versions while missing image fields still do', () => {
  const imgA = '/api/import/library/l1-a.png';
  const thumbA = '/api/import/library/l1-a-thumb.png';
  const imgB = '/api/import/library/l1-b.png';
  const lookImg = '/api/outfits/images/l1-look.png';

  rememberImageVersions([
    { image: imgA, thumbnail: thumbA, imageVersions: { image: 'v-a', thumbnail: 'v-thumb' } },
    { image: lookImg, imageVersions: { image: 'v-look' } },
  ]);
  assert.equal(imageVersion(imgA), 'v-a');
  assert.equal(imageVersion(thumbA), 'v-thumb');
  assert.equal(imageVersion(lookImg), 'v-look');

  rememberImageVersions([
    { id: thumbA, name: imgA, reason: lookImg, image: imgB, imageVersions: { image: 'v-b' } },
  ]);
  assert.equal(imageVersion(imgA), 'v-a');
  assert.equal(imageVersion(thumbA), 'v-thumb');
  assert.equal(imageVersion(lookImg), 'v-look');
  assert.equal(imageVersion(imgB), 'v-b');

  // Eviction still works for genuinely missing image-bearing fields.
  rememberImageVersions([{ image: imgA, thumbnail: thumbA, imageVersions: { image: 'v-a2' } }]);
  assert.equal(imageVersion(imgA), 'v-a2');
  assert.equal(imageVersion(thumbA), undefined);
});

test('03-06: readStored discards malformed cached forecast days while keeping a valid location', (t) => {
  const storage = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  t.after(() => {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  });

  const location = { name: 'London', detail: 'England, United Kingdom', latitude: 51.51, longitude: -0.13 };
  const validDay = { date: '2026-10-22', code: 61, high: 13, low: 6, feelsHigh: 12, feelsLow: 5, rainChance: 70, precipitation: 4.2 };

  for (const badDays of [
    [null],
    [{ date: '2026-10-22', code: 3 }],
    [{ ...validDay, high: '13' }],
    [{ ...validDay, date: 'invalid-date' }],
    [{ ...validDay, rainChance: '70%' }],
    [validDay, null],
    [],
  ]) {
    storage.set('wardrobe:weather:v1', JSON.stringify({
      location,
      forecast: { latitude: location.latitude, longitude: location.longitude, fetchedAt: Date.now(), days: badDays },
    }));
    assert.deepEqual(readStored(), { location, forecast: null });
  }

  const goodForecast = { latitude: location.latitude, longitude: location.longitude, fetchedAt: Date.now(), days: [validDay] };
  storage.set('wardrobe:weather:v1', JSON.stringify({ location, forecast: goodForecast }));
  assert.deepEqual(readStored(), { location, forecast: goodForecast });
});

test('04-43: theme.css hides WebKit details markers for nested disclosure summaries', async () => {
  const css = await readFile(new URL('../src/theme.css', import.meta.url), 'utf8');
  const markerLines = css.split('\n').filter((line) => line.includes('::-webkit-details-marker'));
  assert.equal(markerLines.length, 1);
  assert.match(markerLines[0], /\.garment-wear-controls/);
  assert.match(markerLines[0], /\.garment-rediscovery/);
  assert.match(markerLines[0], /\.import-cleanup-adjustments/);
  assert.doesNotMatch(markerLines[0], />\s*summary::-webkit-details-marker/);
  assert.match(markerLines[0], /\)\s+summary::-webkit-details-marker\s*\{\s*display:\s*none;\s*\}/);
});

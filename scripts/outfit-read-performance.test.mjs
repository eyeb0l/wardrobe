import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import { createCloudStore, CLOUD_ROOT } from './cloud-store.mjs';
import { withStorage } from './storage-fs.mjs';
import { wardrobeOutfitApi } from './outfit-api.mjs';
import { wardrobeShoppingApi } from './shopping-api.mjs';

const API = '/api/outfits';
const timestamp = '2026-09-20T00:00:00.000Z';

// Batched lookups pass their paths as one array parameter, so look inside those too.
const queriesMention = (queries, fragments) => queries.some(({ values }) =>
  values.flat(Infinity).some(value => typeof value === 'string' && fragments.some(fragment => value.includes(fragment))));

async function harness(t) {
  const pg = new PGlite();
  const queries = [], reads = [], blobs = new Map();
  const database = {
    async query(text, values = []) { queries.push({ text, values }); return (await pg.query(text, values)).rows; },
    async transaction(statements) { return pg.transaction(async tx => {
      const result = [];
      for (const { text, values = [] } of statements) { queries.push({ text, values }); result.push((await tx.query(text, values)).rows); }
      return result;
    }); },
  };
  const blob = {
    async put(name, bytes, options) {
      assert.equal(options.access, 'private');
      const url = `https://private.invalid/${name}`;
      blobs.set(url, Buffer.from(bytes));
      return { url };
    },
    async get(url) {
      reads.push(url);
      assert.ok(blobs.has(url), 'tests read only the in-memory Blob boundary');
      return { statusCode: 200, stream: new Response(blobs.get(url)).body };
    },
  };
  const store = createCloudStore({ database, blob });
  await store.initialize();
  const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#abcdef' } }).png().toBuffer();
  const manifest = { version: 1, outfits: [{ id: 'saved-look', name: 'Saved look', occasion: ['casual'], garmentIds: ['top-1', 'bottom-1'], status: 'accepted', image: `${API}/images/saved-look.png` }] };
  const records = [
    { id: 'top-1', name: 'Top', part: 'upperbody', image: '/api/import/library/top-1.png' },
    { id: 'bottom-1', name: 'Bottom', part: 'lowerbody', image: '/api/import/library/bottom-1.png' },
    { id: 'bottom-2', name: 'Second bottom', part: 'lowerbody', image: '/api/import/library/bottom-2.png' },
  ];
  await store.withLease(async () => {
    for (const directory of ['outfit-jobs', 'outfit-images', 'imported']) await store.mkdir(`${CLOUD_ROOT}/${directory}`);
    for (const record of records) await store.writeFile(`${CLOUD_ROOT}/imported/${record.id}.png`, png);
    await store.writeFile(`${CLOUD_ROOT}/outfit-images/saved-look.png`, png);
    await store.writeFile(`${CLOUD_ROOT}/model-reference.png`, png);
    await store.writeFile(`${CLOUD_ROOT}/library.json`, JSON.stringify(records));
    await store.writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify(manifest));
  });
  const instances = [];
  const makePlugin = async (targetStore = store, createPlugin = wardrobeOutfitApi) => {
    const plugin = createPlugin({ serverless: true, readOnly: true,
      env: { WARDROBE_DATA_DIR: CLOUD_ROOT, WARDROBE_MODEL_REFERENCE: `${CLOUD_ROOT}/model-reference.png`, OPENAI_API_KEY: 'test-key' },
      fetch: () => assert.fail('read-only routes never call a provider'),
    });
    instances.push(plugin);
    await withStorage(targetStore, () => plugin.configResolved({ root: '/unused' }));
    return plugin;
  };
  const request = async (url, { plugin, headers = {}, targetStore = store } = {}) => withStorage(targetStore, async () => {
    const instance = plugin || await makePlugin(targetStore);
    let route;
    instance.configureServer({ middlewares: { use(handler) { route = handler; } } });
    const req = Object.assign(Readable.from([]), { url, method: 'GET', headers });
    const result = { status: 200, headers: {} };
    const res = { statusCode: 200, setHeader(name, value) { result.headers[name.toLowerCase()] = value; }, end(value) {
      result.status = this.statusCode;
      result.body = typeof value === 'string' ? JSON.parse(value) : value;
    } };
    await route(req, res, () => assert.fail('unhandled route'));
    return result;
  });
  const reset = () => { queries.length = 0; reads.length = 0; };
  const job = (id = randomUUID(), status = 'rejected') => ({ version: 1, id, count: 1, direction: '', modelReferenceId: 'default', createdAt: timestamp, updatedAt: timestamp,
    status: status === 'review' ? 'review' : 'complete', outfits: [{ id: `look-${id}`, name: 'Historical look', occasion: ['casual'], garmentIds: ['top-1', 'bottom-2'], status, attempts: 1, internal: {} }], internal: {} });
  const writeJob = async value => store.withLease(async () => {
    await store.mkdir(`${CLOUD_ROOT}/outfit-jobs/${value.id}`, { recursive: true });
    await store.writeFile(`${CLOUD_ROOT}/outfit-jobs/${value.id}/job.json`, JSON.stringify(value));
  });
  t.after(async () => { for (const instance of instances) await instance.closeBundle(); await pg.close(); });
  return { store, png, manifest, records, queries, reads, blobs, makePlugin, request, reset, job, writeJob, freshStore: () => createCloudStore({ database, blob }) };
}

const jobFile = id => `${CLOUD_ROOT}/outfit-jobs/${id}/job.json`;
async function history(h, targetStore = h.store) {
  h.reset();
  const response = await h.request(`${API}/jobs`, { targetStore });
  assert.equal(response.status, 200);
  const reads = h.queries.filter(q => queriesMention([q], ['/job.json'])).map(q => q.values[0]);
  return { response, reads, queries: h.queries.length };
}

test('hosted read-only history batches six-look jobs, retaining order and isolating a failed chunk', async t => {
  const h = await harness(t);
  for (let i = 0; i < 17; i++) {
    const job = h.job();
    job.count = 6;
    job.internal.planningPrompt = 'private inventory '.repeat(2000);
    job.outfits = Array.from({ length: 6 }, (_, j) => ({ ...job.outfits[0], id: `look-${j}`,
      internal: { history: [{ attempt: 1, at: timestamp, model: 'test', prompt: 'generation '.repeat(300), references: ['top.png'] }] } }));
    await h.writeJob(job);
  }
  const baseline = await history(h, { ...h.store, readTextFiles: undefined });
  const batched = await history(h);
  assert.deepEqual(batched.response, baseline.response);
  assert.equal(batched.response.body.jobs.length, 17);
  assert.equal(baseline.reads.length, 17);
  const paths = batched.response.body.jobs.map(job => jobFile(job.id));
  assert.deepEqual(batched.reads, [paths.slice(0, 8), paths.slice(8, 16), paths[16]]);
  assert.equal(batched.queries, baseline.queries - 14);
  t.diagnostic(`PGlite queries for 17 six-look jobs: ${baseline.queries} individual, ${batched.queries} batched`);

  let calls = 0;
  const failed = await history(h, { ...h.store, async readTextFiles(...args) {
    if (++calls === 1) throw new Error('batch unavailable');
    return h.store.readTextFiles(...args);
  } });
  assert.deepEqual(failed.response, baseline.response);
  assert.deepEqual(failed.reads, [...paths.slice(0, 8), paths.slice(8, 16), paths[16]]);
  h.reset();
  assert.equal((await h.request(`${API}/config`)).status, 200);
  assert.ok(!h.queries.some(q => queriesMention([q], ['/job.json']) && Array.isArray(q.values[0])));
});

test('history preserves per-file warnings and private Blob reads without retrying invalid JSON', async t => {
  const h = await harness(t);
  const ids = Array.from({ length: 6 }, () => randomUUID());
  await h.store.withLease(async () => {
    for (const id of [...ids, 'not-a-uuid']) await h.store.mkdir(`${CLOUD_ROOT}/outfit-jobs/${id}`);
    await h.store.writeFile(jobFile(ids[0]), '{broken');
    await h.store.writeFile(jobFile(ids[1]), JSON.stringify(h.job())); // mismatched ID
    // ids[2] has no job.json.
    await h.store.mkdir(jobFile(ids[3]));
    await h.store.writeFile(jobFile(ids[4]), Buffer.from([255]));
    h.blobs.set([...h.blobs.keys()].at(-1), Buffer.from(JSON.stringify(h.job(ids[4]))));
    await h.store.writeFile(jobFile(ids[5]), JSON.stringify(h.job(ids[5])).padEnd(128 * 1024));
  });
  const batched = await history(h);
  assert.equal(h.reads.length, 1);
  assert.equal(batched.response.body.jobs.length, 2);
  assert.equal(batched.response.body.warnings.length, 4);
  assert.deepEqual(batched.reads[0], ids.map(jobFile).sort());
  assert.deepEqual(batched.reads.slice(1).sort(), [jobFile(ids[3]), jobFile(ids[4])].sort());
  const baseline = await history(h, { ...h.freshStore(), readTextFiles: undefined });
  assert.deepEqual(batched.response, baseline.response);
});

test('all oversized history costs one extra query per non-singleton batch', async t => {
  const h = await harness(t);
  for (let i = 0; i < 10; i++) {
    const job = h.job();
    job.internal.planningPrompt = 'é'.repeat(65536);
    await h.writeJob(job);
  }
  const baseline = await history(h, { ...h.store, readTextFiles: undefined });
  let active = 0, peak = 0;
  const batched = await history(h, { ...h.store, async readFile(...args) {
    peak = Math.max(peak, ++active);
    try { return await h.store.readFile(...args); }
    finally { active--; }
  } });
  assert.equal(peak, 8);
  assert.deepEqual(batched.response, baseline.response);
  assert.equal(batched.response.body.jobs.length, 10);
  assert.deepEqual(batched.reads.filter(Array.isArray).map(paths => paths.length), [8, 2]);
  assert.equal(batched.queries, baseline.queries + 2);
  t.diagnostic(`PGlite queries for 10 oversized jobs: ${baseline.queries} individual, ${batched.queries} batched`);
});

// A route that consistently fails would match its own baseline, so pin statuses too.
async function measure(h, actions, checkQueries = () => {}) {
  const results = [];
  for (const [url, options, status] of actions) {
    h.reset();
    const response = await h.request(url, options);
    assert.equal(response.status, status, url);
    assert.equal(h.reads.length, 0, 'conditional and metadata routes download no image bodies');
    checkQueries();
    results.push({ url, response, queries: h.queries.length });
  }
  return results;
}

test('accepted list, image 304 and accessory checks do not hydrate historical jobs', async t => {
  const h = await harness(t);
  const image = await h.request(`${API}/images/saved-look.png`);
  assert.equal(image.status, 200);
  const actions = [
    [API, {}, 200],
    [`${API}/images/saved-look.png`, { headers: { 'if-none-match': image.headers.etag } }, 304],
    [`${API}/saved-look/accessories`, {}, 200],
  ];
  const baseline = await measure(h, actions);
  for (let index = 0; index < 25; index++) await h.writeJob(h.job());
  assert.deepEqual(await measure(h, actions, () => {
    assert.ok(!queriesMention(h.queries, ['/outfit-jobs']));
  }), baseline);
  t.diagnostic(`Local database calls with 0 or 25 jobs: list=${baseline[0].queries}, original 304=${baseline[1].queries}, accessories=${baseline[2].queries}`);
});

test('the outfit list batches accepted and removed image versions, including on 304', async t => {
  const h = await harness(t);
  const [saved] = h.manifest.outfits;
  const missing = { ...saved, id: 'missing', image: `${API}/images/missing.png` };
  const older = { ...saved, id: 'older', status: 'removed', removedAt: timestamp };
  const newer = { ...older, id: 'newer', removedAt: '2026-09-21T00:00:00.000Z', image: `${API}/images/newer.png` };
  const sharedFile = `${CLOUD_ROOT}/outfit-images/saved-look.png`;
  const newerFile = `${CLOUD_ROOT}/outfit-images/newer.png`;
  await h.store.withLease(() => h.store.writeFile(newerFile, h.png));
  const versions = await h.store.imageVersions([sharedFile, newerFile]);
  assert.equal(versions.size, 2);
  const accepted = [{ ...saved, imageVersions: { image: versions.get(sharedFile) } }, { ...missing, imageVersions: {} }];
  const removed = [{ ...newer, imageVersions: { image: versions.get(newerFile) } }, { ...older, imageVersions: { image: versions.get(sharedFile) } }];
  const counts = {};
  const list = async (label, headers = {}) => {
    h.reset();
    const response = await h.request(API, { headers });
    counts[label] = h.queries.filter(query => queriesMention([query], ['/outfit-images/'])).length;
    assert.equal(h.reads.length, 0);
    assert.equal(response.headers['cache-control'], 'no-store');
    return response;
  };
  for (const [label, records, outfits, removedOutfits] of [
    ['mixed', [{ ...older, image: 'outfit-images/saved-look.png' }, saved, newer, missing], accepted, removed],
    ['accepted', [saved, missing], accepted, []],
    ['removed', [older, newer], [], removed],
    ['empty', [], [], []],
  ]) {
    await h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify({ version: 1, outfits: records })));
    const response = await list(label);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { version: 1, outfits, removedOutfits, plans: [], plansRevision: 'initial', garmentWears: [] });
    if (label === 'mixed') {
      const unchanged = await list('conditional', { 'if-none-match': response.headers.etag });
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.headers.etag, response.headers.etag);
      assert.equal(unchanged.body, undefined);
    }
  }
  t.diagnostic(`Outfit image metadata queries: ${JSON.stringify(counts)}`);
  assert.deepEqual(counts, { mixed: 1, conditional: 1, accepted: 1, removed: 1, empty: 0 });
});

test('accepted image checks revalidate manifest membership and source existence before 304', async t => {
  const h = await harness(t);
  const plugin = await h.makePlugin();
  const image = await h.request(`${API}/images/saved-look.png`, { plugin });
  const headers = { 'if-none-match': image.headers.etag };
  h.reset();
  assert.equal((await h.request(`${API}/images/saved-look.png`, { plugin, headers })).status, 304);
  assert.ok(h.queries.length <= 3, 'manifest, contained metadata and image identity each need at most one query');
  assert.equal(h.reads.length, 0);
  await h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify({ version: 1, outfits: [] })));
  assert.equal((await h.request(`${API}/images/saved-look.png`, { plugin, headers })).status, 404);
  await h.store.withLease(async () => {
    await h.store.writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify(h.manifest));
    await h.store.rm(`${CLOUD_ROOT}/outfit-images/saved-look.png`);
  });
  assert.equal((await h.request(`${API}/images/saved-look.png`, { plugin, headers })).status, 404);
  assert.equal((await h.request(`${API}/images/saved-look.png`, { headers, targetStore: h.freshStore() })).status, 404);
  await h.store.withLease(() => h.store.mkdir(`${CLOUD_ROOT}/outfit-images/saved-look.png`));
  assert.equal((await h.request(`${API}/images/saved-look.png`, { plugin, headers })).status, 404, 'a directory cannot reuse a saved image ETag');
  assert.equal(h.reads.length, 0);
});

test('settings batch garment metadata and refresh changed and deleted paths without image reads', async t => {
  const h = await harness(t);
  const plugin = await h.makePlugin();
  h.reset();
  const before = await h.request(`${API}/config`, { plugin });
  const baselineQueries = h.queries.length;
  assert.equal(before.body.availableCombinations, 1);
  assert.equal(h.reads.length, 0);
  const extra = Array.from({ length: 60 }, (_, index) => ({ id: `extra-${index}`, name: 'Extra top', part: 'upperbody', image: `/api/import/library/extra-${index}.png` }));
  await h.store.withLease(async () => {
    for (const record of extra) await h.store.writeFile(`${CLOUD_ROOT}/imported/${record.id}.png`, h.png);
    await h.store.writeFile(`${CLOUD_ROOT}/library.json`, JSON.stringify([...h.records, ...extra]));
  });
  h.reset();
  const grown = await h.request(`${API}/config`, { plugin });
  assert.equal(grown.body.counts.upperbody, 61);
  assert.equal(h.queries.length, baselineQueries, 'metadata calls do not grow per garment');
  assert.equal(h.reads.length, 0);
  await h.store.withLease(() => h.store.rm(`${CLOUD_ROOT}/imported/top-1.png`));
  const deleted = await h.request(`${API}/config`, { plugin });
  assert.equal(deleted.body.counts.upperbody, 60);
  await h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/library.json`, JSON.stringify(h.records.map(record => ({ ...record, hidden: true })))));
  assert.equal((await h.request(`${API}/config`, { plugin })).body.counts.upperbody, 0);
  t.diagnostic(`Local settings database calls with 3 or 63 garments: ${baselineQueries}`);
});

test('outfit and shopping settings batch numbered references without image reads', async t => {
  const h = await harness(t);
  const routes = [
    [`${API}/config`, await h.makePlugin()],
    ['/api/shopping/config', await h.makePlugin(h.store, wardrobeShoppingApi)],
  ];
  const counts = [];
  const numbers = [];
  for (const additions of [[], [10], [2, 3, 4, 5, 6, 7, 8, 9]]) {
    await h.store.withLease(async () => {
      for (const number of additions) await h.store.writeFile(`${CLOUD_ROOT}/model-reference-${number}.png`, h.png);
    });
    numbers.push(...additions);
    numbers.sort((a, b) => a - b);
    const results = await measure(h, routes.map(([url, plugin]) => [url, { plugin }, 200]));
    for (const { url, response } of results) {
      assert.deepEqual(response.body.modelReferences.map(ref => ref.id), ['default', ...numbers.map(n => `model-reference-${n}`)], url);
    }
    counts.push(results.map(result => result.queries));
    t.diagnostic(`Config database calls with ${numbers.length} extras: outfits=${counts.at(-1)[0]}, shopping=${counts.at(-1)[1]}`);
  }
  assert.deepEqual(counts[1], counts[0].map(count => count + 1), 'one extra metadata query for numbered photos');
  assert.deepEqual(counts[2], counts[1], 'metadata queries do not grow per numbered photo');
});

test('lazy jobs preserve reservations and corruption warnings and refresh reused readers', async t => {
  const h = await harness(t);
  const plugin = await h.makePlugin();
  const reservation = h.job(undefined, 'review');
  await h.writeJob(reservation);
  h.reset();
  assert.equal((await h.request(`${API}/config`, { plugin })).body.availableCombinations, 0);
  const paths = h.queries.map(query => query.values[0]);
  const jobRead = paths.indexOf(`${CLOUD_ROOT}/outfit-jobs/${reservation.id}/job.json`);
  const manifest = `${CLOUD_ROOT}/outfits.json`;
  assert.equal(paths.filter(path => path === manifest).length, 1);
  assert.ok(jobRead >= 0 && paths.indexOf(manifest) > jobRead, 'an approval can close the job after saving the look');
  reservation.outfits[0].status = 'rejected'; reservation.status = 'complete';
  await h.writeJob(reservation);
  assert.equal((await h.request(`${API}/config`, { plugin })).body.availableCombinations, 1);
  const corruptId = randomUUID();
  await h.store.withLease(async () => {
    await h.store.mkdir(`${CLOUD_ROOT}/outfit-jobs/${corruptId}`);
    await h.store.writeFile(`${CLOUD_ROOT}/outfit-jobs/${corruptId}/job.json`, '{broken');
  });
  const jobs = await h.request(`${API}/jobs`, { plugin });
  assert.equal(jobs.body.jobs.length, 1);
  assert.equal(jobs.body.warnings.length, 1);
  assert.match(jobs.body.warnings[0], /Invalid JSON/);
  assert.equal((await h.request(API, { plugin })).status, 200);
  await h.store.withLease(() => h.store.rm(`${CLOUD_ROOT}/outfit-jobs/${reservation.id}`, { recursive: true }));
  assert.equal((await h.request(`${API}/jobs/${reservation.id}`, { plugin })).status, 404);
});

test('individual job polls and candidate 304s read only the fresh requested job', async t => {
  const h = await harness(t);
  const target = h.job(undefined, 'review');
  const candidate = `${API}/jobs/${target.id}/assets/candidate.png`;
  target.outfits[0].image = candidate;
  target.outfits[0].internal.candidateFile = 'candidate.png';
  await h.writeJob(target);
  await h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/outfit-jobs/${target.id}/candidate.png`, h.png));
  const plugin = await h.makePlugin();
  const image = await h.request(candidate, { plugin });
  assert.equal(image.status, 200);
  const actions = [
    [`${API}/jobs/${target.id}`, { plugin }, 200],
    [candidate, { plugin, headers: { 'if-none-match': image.headers.etag } }, 304],
  ];
  const baseline = await measure(h, actions);
  assert.ok(baseline[0].queries <= 3, 'an individual poll reads the manifest, contained metadata and requested job once');
  assert.ok(baseline[1].queries <= 5, 'a candidate 304 adds only its contained metadata and image identity');
  const unrelated = [];
  for (let index = 0; index < 25; index++) { const job = h.job(); unrelated.push(job.id); await h.writeJob(job); }
  assert.deepEqual(await measure(h, actions, () => {
    assert.ok(!queriesMention(h.queries, unrelated));
  }), baseline);
  await h.store.withLease(async () => {
    const file = `${CLOUD_ROOT}/outfit-jobs/${target.id}/candidate.png`;
    await h.store.rm(file);
    await h.store.mkdir(file);
  });
  assert.equal((await h.request(candidate, actions[1][1])).status, 404, 'candidate containment refreshes a file replaced by a directory');
  await h.store.withLease(async () => {
    const file = `${CLOUD_ROOT}/outfit-jobs/${target.id}/candidate.png`;
    await h.store.rm(file, { recursive: true });
    await h.store.writeFile(file, h.png);
  });
  // Warm readers must honor candidate membership changes, even with an ETag.
  delete target.outfits[0].internal.candidateFile;
  await h.writeJob(target);
  assert.equal((await h.request(candidate, actions[1][1])).status, 404);
  await h.store.withLease(() => h.store.rm(`${CLOUD_ROOT}/outfit-jobs/${target.id}/job.json`));
  for (const [url, options] of actions) assert.equal((await h.request(url, options)).status, 404);
  assert.equal((await h.request(`${API}/jobs/${target.id}`, { targetStore: h.freshStore() })).status, 404);
  t.diagnostic(`Local database calls with 0 or 25 unrelated jobs: individual poll=${baseline[0].queries}, candidate 304=${baseline[1].queries}`);
});

test('job routes and pending-task discovery retain the collection corruption guard', async t => {
  const h = await harness(t);
  const target = h.job();
  await h.writeJob(target);
  const plugin = await h.makePlugin();
  await h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/outfits.json`, '{broken'));
  for (const url of [`${API}/jobs`, `${API}/jobs/${target.id}`, `${API}/config`]) {
    const response = await h.request(url, { plugin });
    assert.equal(response.status, 503);
    assert.match(response.body.error, /could not be parsed/);
  }
  await assert.rejects(withStorage(h.store, () => plugin.pendingTasks()), { status: 503 });
});

async function writerHarness(t) {
  const h = await harness(t);
  const scheduled = [];
  const env = { WARDROBE_DATA_DIR: CLOUD_ROOT, WARDROBE_MODEL_REFERENCE: `${CLOUD_ROOT}/model-reference.png`, OPENAI_API_KEY: 'test-key' };
  const writable = () => h.store.withLease(() => withStorage(h.store, async () => {
    const plugin = wardrobeOutfitApi({ serverless: true, env, fetch: () => assert.fail('no provider calls'), scheduleTask: async task => { scheduled.push(task); } });
    await plugin.configResolved({ root: '/unused' });
    t.after(() => plugin.closeBundle());
    return plugin;
  }));
  const call = (plugin, method, url, body) => h.store.withLease(() => withStorage(h.store, async () => {
    let route;
    plugin.configureServer({ middlewares: { use(handler) { route = handler; } } });
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { url, method, headers: body ? { 'content-type': 'application/json' } : {} });
    const result = {};
    const res = { statusCode: 200, setHeader() {}, end(value) { result.status = this.statusCode; result.body = JSON.parse(value); } };
    await route(req, res, () => assert.fail('unhandled route'));
    return result;
  }));
  return { h, scheduled, writable, call };
}

test('job creation checks the selected reference once and validates cutouts before scheduling', async t => {
  const { h, scheduled, writable, call } = await writerHarness(t);
  const plugin = await writable();
  const write = (name, bytes) => h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/${name}.png`, bytes));
  const post = (requiredGarmentId) => {
    h.reset();
    return call(plugin, 'POST', `${API}/jobs`, { count: 1, modelReferenceId: 'model-reference-2', requiredGarmentId });
  };
  const referenceQueries = () => h.queries.filter(query => queriesMention([query], ['/model-reference'])).length;
  assert.equal((await post()).status, 400);
  await write('model-reference-2', Buffer.from('corrupt'));
  assert.equal((await post()).status, 503);
  const validationQueries = referenceQueries(); // Stops immediately after reading the selected reference.
  await write('model-reference-2', h.png);
  assert.equal((await post('constructor')).status, 409);
  assert.match((await post('bottom-1')).body.error, /Only 0 .* with this piece/);
  await write('imported/bottom-2', Buffer.from('corrupt'));
  assert.match((await post()).body.error, /Only 0 distinct/);
  assert.deepEqual(scheduled, []);
  await write('imported/bottom-2', h.png);
  const created = await post('bottom-2');
  assert.equal(created.status, 202);
  assert.deepEqual(scheduled.map(task => task.jobId), [created.body.id]);
  assert.equal(referenceQueries(), validationQueries, 'counting combinations needs no further reference lookups');
});

test('hosted writers and worker steps read only indexed open jobs, independent of completed history', async t => {
  const { h, scheduled, writable, call } = await writerHarness(t);
  const index = async () => JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/outfit-jobs/.open-jobs.json`, 'utf8'));
  const open = h.job(undefined, 'review');
  await h.writeJob(open);
  const history = [];
  const addHistory = async count => { for (let i = 0; i < count; i++) { const job = h.job(); history.push(job.id); await h.writeJob(job); } };
  const measure = async () => {
    await writable(); // Directly written history changes the job count, so this rebuilds once.
    h.reset();
    const plugin = await writable();
    const config = await call(plugin, 'GET', `${API}/config`);
    const queries = h.queries.length;
    assert.ok(!queriesMention(h.queries, history), 'completed jobs are never read');
    return { queries, available: config.body.availableCombinations, plugin };
  };
  await addHistory(3);
  const small = await measure();
  assert.equal(small.available, 0, 'an unresolved review outfit still reserves its pair');
  assert.deepEqual((await index()).open, [open.id]);
  await addHistory(40);
  const large = await measure();
  assert.equal(large.queries, small.queries, 'per-request database calls do not grow with history');
  t.diagnostic(`Hosted writer startup + config database calls with 4 or 44 jobs: ${small.queries}`);

  const outfit = `${API}/jobs/${open.id}/outfits/look-${open.id}`;
  assert.equal((await call(large.plugin, 'POST', `${outfit}/reject`, {})).status, 200);
  assert.deepEqual((await index()).open, [], 'a fully resolved job leaves the index after it is saved');
  assert.equal((await call(await writable(), 'GET', `${API}/config`)).body.availableCombinations, 1);
  // A closed job is loaded on demand, and reopening indexes it before saving.
  const retried = await call(await writable(), 'POST', `${outfit}/retry`, {});
  assert.equal(retried.status, 202, JSON.stringify(retried.body));
  assert.deepEqual((await index()).open, [open.id]);
  const plugin = await writable();
  assert.equal((await call(plugin, 'GET', `${API}/config`)).body.availableCombinations, 0);
  assert.deepEqual(plugin.pendingTasks(), [scheduled.at(-1)]);
  h.reset();
  assert.equal((await call(plugin, 'GET', `${API}/jobs`)).body.jobs.length, 44, 'history still lists every job');
  assert.ok(!h.queries.some(q => queriesMention([q], ['/job.json']) && Array.isArray(q.values[0])), 'writers retain individual reads');

  // Jobs written without the index (restore, an older release) force a rebuild.
  const external = { ...h.job(), status: 'planning', outfits: [], internal: { cloudTaskId: randomUUID() } };
  await h.writeJob(external);
  assert.ok((await writable()).pendingTasks().some(task => task.jobId === external.id));
  assert.ok((await index()).open.includes(external.id));
  await h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/outfit-jobs/.open-jobs.json`, '{broken'));
  assert.equal((await writable()).pendingTasks().length, 2, 'an unreadable index is rebuilt from every job');
});

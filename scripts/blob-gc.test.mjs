import test from 'node:test';
import assert from 'node:assert/strict';
import { createCloudStore, CLOUD_ROOT } from './cloud-store.mjs';
import { managedBlob } from './blob-gc.mjs';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { maintenance } from '../server/maintenance.mjs';
import { withStorage } from './storage-fs.mjs';
import { readLibrary, saveLibraryEdit, publicLibraryItem, deleteLibraryItem } from './wardrobe-library.mjs';
import { testDatabase } from './test-helpers/cloud-fixtures.mjs';

async function fixture(t) {
  const { pg, database } = testDatabase(t);
  const objects = new Map(), removed = [];
  const blob = {
    async put(name, bytes) {
      const pathname = name.replace(/(\.[^.]+)$/, `-${randomUUID()}$1`);
      const url = `https://test.private.blob.vercel-storage.com/${pathname}`;
      objects.set(url, { url, pathname, size: bytes.length, bytes }); return { url };
    },
    async get(url) { const value = objects.get(url); return value ? { statusCode: 200, stream: new Response(value.bytes).body } : null; },
    async list({ prefix }) { return { blobs: [...objects.values()].filter(x => x.pathname.startsWith(prefix)), hasMore: false }; },
    async del(url) { removed.push(url); objects.delete(url); },
  };
  const store = createCloudStore({ database, blob }); await store.initialize();
  const image = await sharp({ create: { width: 64, height: 64, channels: 4, background: 'red' } }).png().toBuffer();
  const file = `${CLOUD_ROOT}/imported/image.png`; // Served as /api/import/library/image.png.
  await store.withLease(async () => {
    await store.mkdir(`${CLOUD_ROOT}/imported`);
    await store.writeFile(file, image);
  });
  const original = [...objects.keys()][0];
  const age = (interval = '8 days') => pg.query('UPDATE wardrobe_blob_gc SET first_unreferenced_at = clock_timestamp() - $1::interval', [interval]);
  return { pg, database, blob, objects, removed, store, file, image, original, age, other: () => createCloudStore({ database, blob }) };
}

test('GC protects live originals, copies and derivatives; only deletes seven-day orphans', async t => {
  const h = await fixture(t);
  await h.store.displayImage(h.file, 320);
  const copy = `${CLOUD_ROOT}/copy.png`;
  await h.store.withLease(async () => { await h.store.copyFile(h.file, copy); await h.store.rm(h.file); });
  const foreign = 'https://test.private.blob.vercel-storage.com/wardrobe/keep.png';
  h.objects.set(foreign, { url: foreign, pathname: 'wardrobe/keep.png', size: 1 });
  const foreignDigestPath = `wardrobe/${'a'.repeat(64)}.png`;
  const foreignDigest = `https://test.private.blob.vercel-storage.com/${foreignDigestPath}`;
  h.objects.set(foreignDigest, { url: foreignDigest, pathname: foreignDigestPath, size: 42 });
  const foreignHex36Path = `wardrobe/${'b'.repeat(36)}.png`;
  const foreignHex36 = `https://test.private.blob.vercel-storage.com/${foreignHex36Path}`;
  h.objects.set(foreignHex36, { url: foreignHex36, pathname: foreignHex36Path, size: 17 });
  const foreignGluedPath = `wardrobe/${randomUUID()}extra.png`;
  const foreignGlued = `https://test.private.blob.vercel-storage.com/${foreignGluedPath}`;
  h.objects.set(foreignGlued, { url: foreignGlued, pathname: foreignGluedPath, size: 19 });
  assert.equal((await h.store.collectGarbage()).pending, 0);
  assert.equal(h.removed.length, 0);
  await h.store.withLease(() => h.store.rm(copy));
  assert.equal((await h.store.collectGarbage({ dryRun: true })).unreferenced, 2);
  assert.equal((await h.pg.query('SELECT * FROM wardrobe_blob_gc')).rows.length, 0, 'dry run does not mark anything');
  const firstApply = await h.store.collectGarbage();
  assert.equal(firstApply.unreferenced, 2);
  assert.equal(firstApply.pending, 2);
  assert.equal(firstApply.deleted, 0);
  assert.equal(JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/.blob-gc-state.json`, 'utf8')).result.unreferenced, 2);
  const secondApply = await h.store.collectGarbage();
  assert.equal(secondApply.unreferenced, 2, 'previously observed orphans stay counted in unreferenced');
  assert.equal(secondApply.pending, 2);
  assert.equal(secondApply.deleted, 0, 'upload age is not enough: seven days start at first orphan observation');
  await h.age('6 days 23 hours');
  assert.equal((await h.store.collectGarbage()).deleted, 0, 'the full seven days must pass');
  await h.age('7 days 1 hour');
  assert.equal((await h.store.collectGarbage()).deleted, 2);
  assert.equal(h.objects.size, 4);
  for (const url of [foreign, foreignDigest, foreignHex36, foreignGlued]) {
    assert.ok(h.objects.has(url), `foreign object must survive: ${url}`);
    assert.equal(h.removed.includes(url), false);
  }
  assert.equal((await h.pg.query('SELECT * FROM wardrobe_image_variants')).rows.length, 0);
});

test('GC rechecks and quarantines previously queued ineligible URLs before deletion and preserves valid upload shapes', async t => {
  const h = await fixture(t);
  const id = randomUUID();
  const digest = 'a'.repeat(64);
  for (const pathname of [
    `wardrobe/${id}`,
    `wardrobe/${id}.png`,
    `wardrobe/${id}-AbCdEf123456.png`,
    `wardrobe/${id}-${randomUUID()}.webp`,
    `wardrobe/display/${digest}.webp`,
    `wardrobe/display/${digest}-AbCd1234.webp`,
  ]) {
    assert.equal(managedBlob({ url: `https://test.private.blob.vercel-storage.com/${pathname}`, pathname, size: 10 }), true, pathname);
  }
  for (const pathname of [
    `wardrobe/${digest}.png`,
    `wardrobe/${'f'.repeat(36)}.png`,
    `wardrobe/${id}suffix.png`,
    `wardrobe/${id}/nested.png`,
    `wardrobe/display/${digest}extra.webp`,
    `wardrobe/keep.png`,
  ]) {
    assert.equal(managedBlob({ url: `https://test.private.blob.vercel-storage.com/${pathname}`, pathname, size: 10 }), false, pathname);
  }
  const queuedPending = `https://test.private.blob.vercel-storage.com/wardrobe/${digest}.png`;
  const queuedDeleting = `https://test.private.blob.vercel-storage.com/wardrobe/${'c'.repeat(40)}.png`;
  h.objects.set(queuedPending, { url: queuedPending, pathname: `wardrobe/${digest}.png`, size: 100 });
  h.objects.set(queuedDeleting, { url: queuedDeleting, pathname: `wardrobe/${'c'.repeat(40)}.png`, size: 200 });
  await h.pg.query(
    `INSERT INTO wardrobe_blob_gc (blob_url, size, first_unreferenced_at, state)
     VALUES ($1, 100, clock_timestamp() - interval '8 days', 'pending'),
            ($2, 200, clock_timestamp() - interval '8 days', 'deleting')`,
    [queuedPending, queuedDeleting],
  );
  await h.store.withLease(() => h.store.rm(h.file));
  await h.store.collectGarbage();
  await h.age();
  const result = await h.store.collectGarbage();
  assert.equal(result.deleted, 1);
  assert.equal(result.pending, 0);
  assert.deepEqual(h.removed, [h.original]);
  assert.ok(h.objects.has(queuedPending));
  assert.ok(h.objects.has(queuedDeleting));
  const remaining = await h.pg.query("SELECT blob_url FROM wardrobe_blob_gc WHERE state <> 'deleted'");
  assert.deepEqual(remaining.rows, []);
});

test('restoring a reference resets the grace period, including its display copies', async t => {
  const h = await fixture(t); await h.store.displayImage(h.file, 320);
  await h.store.withLease(() => h.store.rm(h.file));
  await h.store.collectGarbage(); await h.age();
  await h.pg.query("INSERT INTO wardrobe_files (path,kind,blob_url,size) VALUES ($1,'file',$2,$3)", [h.file,h.original,h.image.length]);
  assert.equal((await h.pg.query('SELECT * FROM wardrobe_blob_gc')).rows.length,0);
  await h.store.withLease(() => h.store.rm(h.file));
  assert.equal((await h.store.collectGarbage()).deleted, 0);
});

test('failed deletion retries and its durable marker blocks republishing after lease loss', async t => {
  const h = await fixture(t);
  await h.store.withLease(() => h.store.rm(h.file)); await h.store.collectGarbage(); await h.age();
  const del = h.blob.del;
  // The collector retries anything del throws, so check these outcomes after it returns.
  const latePublications = [];
  const publish = (...args) => h.pg.query(...args).then(() => latePublications.push('published'), error => latePublications.push(error.message));
  h.blob.del = async () => {
    await h.pg.query("UPDATE wardrobe_storage_lease SET expires_at = clock_timestamp() - interval '1 second'");
    await h.other().withLease(async () => {
      await publish("INSERT INTO wardrobe_files (path,kind,blob_url,size) VALUES ($1,'file',$2,1)", [h.file,h.original]);
      await publish("INSERT INTO wardrobe_image_variants (cache_key,source_blob_url,recipe,width,blob_url,size) VALUES ('late',$1,'v1',320,'https://test/late',1)",[h.original]);
    });
    throw new Error('Temporary Blob failure');
  };
  await assert.rejects(h.store.collectGarbage(), { code: 'ESTALE' });
  assert.equal(latePublications.length, 2);
  for (const outcome of latePublications) assert.match(outcome, /retired Blob/);
  assert.ok(h.objects.has(h.original));
  assert.equal((await h.pg.query('SELECT state FROM wardrobe_blob_gc')).rows[0].state,'deleting');
  h.blob.del = del;
  assert.equal((await h.other().collectGarbage()).deleted,1);
});

test('pagination, unpublished uploads, active writer exclusion and malformed listings', async t => {
  const h = await fixture(t);
  const orphan = await h.blob.put(`wardrobe/${randomUUID()}.png`, h.image);
  const all = [...h.objects.values()];
  h.blob.list = async ({ cursor }) => cursor ? { blobs: [all[1]], hasMore: false } : { blobs: [all[0]], hasMore: true, cursor: 'second' };
  assert.equal((await h.store.collectGarbage()).pending, 1);
  await h.age();
  await h.store.withLease(() => assert.rejects(h.other().collectGarbage(), { code: 'EBUSY' }));
  await h.store.collectGarbage();
  assert.deepEqual(h.removed,[orphan.url]); assert.ok(h.objects.has(h.original));
  h.blob.list = async () => ({ blobs: [], hasMore: true });
  await assert.rejects(h.store.collectGarbage(), /Invalid Blob listing/);
});

test('maintenance requires its separate secret and never collects on unauthorized requests', async () => {
  let calls = 0;
  const request = async (headers = {}, secret = 'test-secret', method = 'GET') => {
    let body; const res = { statusCode:200, setHeader(){}, end(value){body=JSON.parse(value)} };
    await maintenance({method,headers},res,{collectGarbage:async()=>{calls++;return{deleted:0}}},secret);
    return {status:res.statusCode,body};
  };
  assert.equal((await request()).status,401);
  assert.equal((await request({authorization:'Bearer wrong'})).status,401);
  assert.equal((await request({authorization:'Bearer '},'')).status,401);
  assert.equal((await request({authorization:'Bearer test-secret'},undefined,'POST')).status,405);
  assert.equal(calls,0);
  assert.equal((await request({authorization:'Bearer test-secret'})).status,200);assert.equal(calls,1);
});

test('shared edits commit atomically through cloud storage and survive fresh store instances', async t => {
  const h = await fixture(t), file = `${CLOUD_ROOT}/library.json`;
  const original = { id:'cloud-item',name:'Before',part:'upperbody',tags:[],image:'/api/import/library/image.png' };
  await h.store.withLease(() => h.store.writeFile(file,JSON.stringify([original])));
  await h.store.withLease(() => withStorage(h.store, () => saveLibraryEdit(file,original.id,{revision:publicLibraryItem(original).revision,changes:{name:'After'}})));
  const other = h.other();
  const records = await withStorage(other,()=>readLibrary(file));
  assert.equal(records[0].name,'After');assert.equal(records[0].image,original.image);
  await other.withLease(() => withStorage(other,()=>deleteLibraryItem(file,original.id,publicLibraryItem(records[0]).revision)));
  assert.equal((await withStorage(h.store,()=>readLibrary(file)))[0].hidden,true);
  assert.deepEqual(await h.store.readFile(h.file),h.image,'edits and hides do not rewrite original image bytes');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { wardrobeImportApi } from './import-job-api.mjs';
import { migrateBrowserEdits, EDITS_KEY, DELETED_KEY } from '../src/wardrobe-sync.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'wardrobe-sync-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const data = path.join(root,'data'); await mkdir(path.join(data,'imported'),{recursive:true});
  const originals = [
    {id:'outside-1',name:'Original',part:'upperbody',color:'#112233',secondaryColor:null,tags:['cotton'],image:'/api/import/library/item.png',custom:{preserve:true}},
    {id:'outside-2',name:'Second',part:'shoes',color:'#ffffff',tags:[],image:'/api/import/library/shoe.png'},
  ];
  await writeFile(path.join(data,'library.json'),JSON.stringify(originals));
  const connect = async () => {
    const plugin = wardrobeImportApi({serverless:true,readOnly:true,env:{WARDROBE_DATA_DIR:data}});
    await plugin.configResolved({root}); let handler; plugin.configureServer({middlewares:{use(fn){handler=fn}}});
    return async (method='GET',url='/api/import/wardrobe',payload,headers={}) => {
      const req=Readable.from(payload===undefined?[]:[Buffer.from(JSON.stringify(payload))]);
      Object.assign(req,{method,url,headers:{host:'wardrobe.test',origin:'https://wardrobe.test','x-forwarded-proto':'https','sec-fetch-site':'same-origin','content-type':'application/json',...headers}});
      let body;const res={statusCode:200,setHeader(){},end(value){body=JSON.parse(value)}};
      await handler(req,res,()=>assert.fail('Unexpected route'));
      return {status:res.statusCode,body};
    };
  };
  return {connect,data,originals,request:await connect()};
}

test('all editable fields persist across independent clients; stale saves cannot overwrite them',async t=>{
  const h=await fixture(t), a=h.request, b=await h.connect();
  const initial=(await a()).body[0];
  const changes={name:'Edited',part:'dresses',color:'#abcdef',secondaryColor:'#123456',tags:['silk','formal']};
  const saved=await a('PATCH',`/api/import/wardrobe/${initial.id}`,{revision:initial.revision,changes});
  assert.equal(saved.status,200);
  const fresh=(await b()).body[0];
  for(const key of Object.keys(changes)) assert.deepEqual(fresh[key],changes[key]);
  assert.deepEqual(fresh.custom,{preserve:true}); assert.equal(fresh.image,initial.image);
  assert.notEqual(fresh.revision,initial.revision);
  assert.equal((await b('PATCH',`/api/import/wardrobe/${initial.id}`,{revision:initial.revision,changes:{name:'Stale'}})).status,409);
  assert.equal((await b()).body[0].name,'Edited');
  const results=await Promise.all(['One','Two'].map(name=>a('PATCH',`/api/import/wardrobe/${initial.id}`,{revision:fresh.revision,changes:{name}})));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
});

test('hiding an external item syncs; stale deletion, image injection and cross-site writes are rejected',async t=>{
  const h=await fixture(t);const initial=(await h.request()).body[0],url=`/api/import/wardrobe/${initial.id}`;
  assert.equal((await h.request('DELETE',url,{revision:'stale'})).status,409);
  assert.equal((await h.request('PATCH',url,{revision:initial.revision,changes:{image:'https://unsafe.test/image'}})).status,400);
  assert.equal((await h.request('PATCH',url,{revision:initial.revision,changes:{part:'unknown'}})).status,400);
  assert.equal((await h.request('PATCH',url,{revision:initial.revision,changes:{name:'Bad'}},{origin:'https://foreign.test'})).status,403);
  assert.equal((await h.request('DELETE',url,{revision:initial.revision})).status,200);
  assert.equal((await (await h.connect())()).body.length,1);
  const disk=JSON.parse(await readFile(path.join(h.data,'library.json'),'utf8'));
  assert.equal(disk[0].hidden,true);assert.equal(disk[0].image,initial.image);
});

test('legacy migration is idempotent, keeps shared changes, migrates hides, and never resurrects missing items',async t=>{
  const h=await fixture(t);
  const payload={edits:{'outside-1':{name:'Legacy'},missing:{name:'Deleted'}},deleted:['outside-2','missing']};
  const first=await h.request('POST','/api/import/wardrobe/migrate-edits',payload);assert.equal(first.status,200);
  assert.deepEqual(first.body.migrated,['outside-1','outside-2']);
  const item=(await h.request()).body[0];assert.equal(item.name,'Legacy');
  await h.request('PATCH',`/api/import/wardrobe/${item.id}`,{revision:item.revision,changes:{name:'Shared'}});
  const second=await h.request('POST','/api/import/wardrobe/migrate-edits',payload);
  assert.equal(second.body.migrated.length,0);assert.equal(second.body.skipped.length,2);
  const records=(await h.request()).body;assert.equal(records.length,1);assert.equal(records[0].name,'Shared');
});

test('browser migration retains edits after a failed request and only clears an acknowledged snapshot',async()=>{
  const values=new Map([[EDITS_KEY,JSON.stringify({one:{name:'Legacy'}})],[DELETED_KEY,'[]']]);
  const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
  await assert.rejects(migrateBrowserEdits(storage,async()=>{throw new Error('offline')}),/offline/);
  assert.ok(values.has(EDITS_KEY));
  await migrateBrowserEdits(storage,async()=>{values.set(EDITS_KEY,JSON.stringify({one:{name:'New local edit'}}));return{skipped:[]}});
  assert.ok(values.has(EDITS_KEY),'a newer edit made during upload is kept');assert.ok(!values.has(DELETED_KEY));
  await migrateBrowserEdits(storage,async()=>({skipped:['one']}));
  assert.ok(!values.has(EDITS_KEY));assert.ok(values.has('open-wardrobe-legacy-backup-v1'));
});

test('a second browser migration merges into the existing backup instead of erasing skipped edits', async () => {
  const values = new Map([[EDITS_KEY, JSON.stringify({ one: { name: 'Legacy skipped edit' } })], [DELETED_KEY, '[]']]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  // Another old tab changes only DELETED_KEY while the first migration is in flight.
  const firstNotice = await migrateBrowserEdits(storage, async () => {
    values.set(DELETED_KEY, JSON.stringify(['two']));
    return { skipped: ['one'] };
  });
  assert.match(firstNotice, /backup/i);
  assert.equal(values.has(EDITS_KEY), false);
  assert.equal(values.get(DELETED_KEY), JSON.stringify(['two']));
  // Second migration runs for the remaining deletion list; prior skipped edit must survive in backup.
  await migrateBrowserEdits(storage, async () => ({ skipped: [] }));
  assert.equal(values.has(DELETED_KEY), false);
  const backup = JSON.parse(values.get('open-wardrobe-legacy-backup-v1'));
  assert.deepEqual(backup.edits, { one: { name: 'Legacy skipped edit' } });
  assert.deepEqual(backup.deleted, ['two']);
});

test('malformed manifests and legacy edits fail without replacing stored data',async t=>{
  const h=await fixture(t);const file=path.join(h.data,'library.json');
  const before=await readFile(file,'utf8');
  assert.equal((await h.request('POST','/api/import/wardrobe/migrate-edits',{edits:{'outside-1':{tags:['ok',7]}}})).status,400);
  assert.equal(await readFile(file,'utf8'),before);
  await writeFile(file,'{broken');
  assert.ok((await h.request()).status>=400);
  assert.equal(await readFile(file,'utf8'),'{broken');
});

test('category ordering persists across clients and preserves metadata, hidden items and other categories', async t => {
  const h = await fixture(t);
  const file = path.join(h.data, 'library.json');
  const extra = { ...h.originals[0], id: 'outside-3', name: 'Third' };
  const hidden = { ...h.originals[0], id: 'hidden', hidden: true };
  await writeFile(file, JSON.stringify([...h.originals, extra, hidden]));
  const initial = (await h.request()).body;
  const payload = { part: 'upperbody', expectedIds: ['outside-1', 'outside-3'], ids: ['outside-3', 'outside-1'] };
  assert.equal((await h.request('POST', '/api/import/wardrobe/reorder', payload)).status, 200);
  const { compareWardrobeItems } = await import('../shared/wardrobe-order.mjs');
  const fresh = (await (await h.connect())()).body;
  assert.deepEqual([...fresh].sort(compareWardrobeItems).map(item => item.id), ['outside-3', 'outside-1', 'outside-2']);
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(disk[1], h.originals[1]);
  assert.deepEqual(disk[3], hidden);
  assert.deepEqual(disk[0].custom, { preserve: true });
  assert.equal(fresh.find(item => item.id === 'outside-1').revision, initial[0].revision, 'ordering does not invalidate metadata edits');
  const edited = await h.request('PATCH', '/api/import/wardrobe/outside-1', { revision: initial[0].revision, changes: { name: 'Renamed' } });
  assert.equal(edited.body.sortOrder, 1);
  const changed = await h.request('PATCH', '/api/import/wardrobe/outside-1', { revision: edited.body.revision, changes: { part: 'shoes' } });
  assert.equal(changed.body.sortOrder, undefined, 'category changes clear the previous position');
});

test('reorder rejects cross-category, duplicate, missing and stale orders without writing; concurrent moves conflict', async t => {
  const h = await fixture(t);
  const file = path.join(h.data, 'library.json');
  await writeFile(file, JSON.stringify([...h.originals, { ...h.originals[0], id: 'outside-3' }]));
  const payload = { part: 'upperbody', expectedIds: ['outside-1', 'outside-3'], ids: ['outside-3', 'outside-1'] };
  for (const invalid of [
    { ...payload, ids: ['outside-1', 'outside-2'] },
    { ...payload, ids: ['outside-1', 'outside-1'] },
    { ...payload, ids: ['outside-1'], expectedIds: ['outside-1'] },
    { ...payload, ids: ['outside-2', 'outside-1'], expectedIds: ['outside-1', 'outside-2'] },
    { ...payload, part: 'unknown' },
  ]) {
    const before = await readFile(file, 'utf8');
    assert.ok((await h.request('POST', '/api/import/wardrobe/reorder', invalid)).status >= 400);
    assert.equal(await readFile(file, 'utf8'), before);
  }
  assert.equal((await h.request('POST', '/api/import/wardrobe/reorder', payload, { origin: 'https://foreign.test' })).status, 403);
  const results = await Promise.all([h.request('POST', '/api/import/wardrobe/reorder', payload), h.request('POST', '/api/import/wardrobe/reorder', payload)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
});

test('new unranked pieces follow saved positions; moves cannot cross category boundaries', async () => {
  const { compareWardrobeItems, moveWithinCategory } = await import('../shared/wardrobe-order.mjs');
  const items = [{ id: 'dress', part: 'dresses', sortOrder: 0 }, { id: 'new', part: 'upperbody' }, { id: 'top', part: 'upperbody', sortOrder: 0 }];
  assert.deepEqual([...items].sort(compareWardrobeItems).map(item => item.id), ['top', 'new', 'dress']);
  assert.equal(moveWithinCategory(items, 'dress', 'top'), null);
  assert.deepEqual(moveWithinCategory(items, 'new', 'top'), { part: 'upperbody', expectedIds: ['top', 'new'], ids: ['new', 'top'] });
});

test('legacy category migration clears saved positions while same-category edits preserve them', async t => {
  const h = await fixture(t);
  const file = path.join(h.data, 'library.json');
  await writeFile(file, JSON.stringify(h.originals.map(item => ({ ...item, sortOrder: 0 }))));
  const result = await h.request('POST', '/api/import/wardrobe/migrate-edits', { edits: {
    'outside-1': { part: 'shoes' }, 'outside-2': { part: 'shoes', name: 'Renamed shoes' },
  } });
  assert.equal(result.status, 200);
  const records = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(Object.hasOwn(records[0], 'sortOrder'), false);
  assert.equal(records[0].part, 'shoes');
  assert.deepEqual(records[0].custom, h.originals[0].custom);
  assert.equal(records[0].image, h.originals[0].image);
  assert.equal(records[1].sortOrder, 0);
  const { compareWardrobeItems } = await import('../shared/wardrobe-order.mjs');
  assert.deepEqual([...records].sort(compareWardrobeItems).map(item => item.id), ['outside-2', 'outside-1']);
});

test('availability defaults to ready and persists through edits, ordering and restart without changing assets', async t => {
  const h = await fixture(t), first = (await h.request()).body[0];
  assert.equal(first.availability, 'ready');
  const changed = await h.request('PATCH', `/api/import/wardrobe/${first.id}`, { revision: first.revision, changes: { availability: 'laundry' } });
  assert.equal(changed.status, 200);
  const fresh = (await (await h.connect())()).body[0];
  assert.equal(fresh.availability, 'laundry');
  assert.notEqual(fresh.revision, first.revision);
  assert.equal(fresh.image, first.image);
  assert.deepEqual(fresh.custom, first.custom);
  const edit = await h.request('PATCH', `/api/import/wardrobe/${first.id}`, { revision: fresh.revision, changes: { name: 'New name' } });
  assert.equal(edit.body.availability, 'laundry');
  const ready = await h.request('POST', '/api/import/wardrobe/availability', { availability: 'ready', items: [{ id: first.id, revision: edit.body.revision }] });
  assert.equal(ready.status, 200);
  assert.equal((await (await h.connect())()).body[0].availability, 'ready');
});

test('availability batches are atomic, revision checked, serialized and preserve unrelated records', async t => {
  const h = await fixture(t), before = (await h.request()).body;
  const batch = { availability: 'laundry', items: before.map(({ id, revision }) => ({ id, revision })) };
  const stale = structuredClone(batch); stale.items[1].revision = 'stale';
  const file = path.join(h.data, 'library.json'), original = await readFile(file, 'utf8');
  assert.equal((await h.request('POST', '/api/import/wardrobe/availability', stale)).status, 409);
  assert.equal(await readFile(file, 'utf8'), original, 'no partial batch when one revision is stale');
  const results = await Promise.all([h.request('POST', '/api/import/wardrobe/availability', batch), h.request('POST', '/api/import/wardrobe/availability', batch)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const fresh = (await (await h.connect())()).body;
  assert.ok(fresh.every(item => item.availability === 'laundry'));
  const ready = await h.request('POST', '/api/import/wardrobe/availability', { availability: 'ready', items: [{ id: fresh[0].id, revision: fresh[0].revision }] });
  assert.equal(ready.body.length, 1);
  assert.equal((await h.request()).body[1].availability, 'laundry');
  assert.deepEqual((await h.request()).body[0].custom, before[0].custom);
});

test('availability rejects malformed batches, hidden items and cross-origin mutations without writes', async t => {
  const h = await fixture(t), items = (await h.request()).body.map(({ id, revision }) => ({ id, revision }));
  const file = path.join(h.data, 'library.json');
  const before = await readFile(file, 'utf8');
  for (const payload of [null, {}, { availability: 'dirty', items }, { availability: 'ready', items: [] }, { availability: 'ready', items: [items[0], items[0]] }, { availability: 'laundry', items: [{ id: items[0].id }] }]) {
    assert.equal((await h.request('POST', '/api/import/wardrobe/availability', payload)).status, 400);
    assert.equal(await readFile(file, 'utf8'), before);
  }
  assert.equal((await h.request('POST', '/api/import/wardrobe/availability', { availability: 'laundry', items }, { origin: 'https://foreign.test' })).status, 403);
  assert.equal((await h.request('PATCH', `/api/import/wardrobe/${items[0].id}`, { revision: items[0].revision, changes: { availability: true } })).status, 400);
  await h.request('DELETE', `/api/import/wardrobe/${items[1].id}`, { revision: items[1].revision });
  const hidden = await readFile(file, 'utf8');
  assert.equal((await h.request('POST', '/api/import/wardrobe/availability', { availability: 'ready', items })).status, 404);
  assert.equal(await readFile(file, 'utf8'), hidden);
});

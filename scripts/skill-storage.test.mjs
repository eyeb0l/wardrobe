import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import { createCloudStore, CLOUD_ROOT } from './cloud-store.mjs';
import { skillStorage } from './skill-storage.mjs';
import { snapshotForSkill } from './skill-snapshot.mjs';
import { importReviewedClothes } from './import-reviewed-clothes.mjs';
import { saveOutfitCollection } from './save-outfit-collection.mjs';
import { testDatabase } from './test-helpers/cloud-fixtures.mjs';

async function setup(t, onQuery) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'wardrobe-skill-test-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const {pg,database}=testDatabase(t,onQuery);
  const objects=new Map(), reads=[];
  const blob={put:async(name,bytes,opts)=>{assert.equal(opts.access,'private');const url='https://private.test/'+name;objects.set(url,Buffer.from(bytes));return {url};},
    get:async(url,opts)=>{reads.push(url);assert.equal(opts.access,'private');return {statusCode:200,stream:new Response(objects.get(url)).body};}};
  const store=createCloudStore({database,blob});await store.initialize();
  const opaque=await sharp({create:{width:60,height:60,channels:4,background:'red'}}).png().toBuffer();
  const cutout=await sharp({create:{width:80,height:80,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).composite([{input:opaque,left:10,top:10}]).png().toBuffer();
  await store.withLease(async()=>{
    await store.mkdir(CLOUD_ROOT+'/imported');await store.mkdir(CLOUD_ROOT+'/outfit-images');
    await store.writeFile(CLOUD_ROOT+'/imported/old.png',cutout);
    await store.writeFile(CLOUD_ROOT+'/model-reference.png',opaque);
    await store.writeFile(CLOUD_ROOT+'/library.json',JSON.stringify([{id:'owned',name:'Old item',image:'/api/import/library/old.png',custom:'keep'}]));
    await store.writeFile(CLOUD_ROOT+'/outfits.json',JSON.stringify({version:1,custom:'keep',outfits:[]}));
  });
  await fs.mkdir(root+'/items');await fs.mkdir(root+'/modeled');await fs.mkdir(root+'/outfit-images');
  await fs.writeFile(root+'/items/piece.png',cutout);await fs.writeFile(root+'/modeled/piece.png',opaque);
  const manifest=root+'/manifest.json';const item={slug:'piece',file:'piece.png',modeledFile:'piece.png',modelReferenceId:'default',name:'New piece',part:'upperbody',color:'#ff0000',status:'accepted'};
  await fs.writeFile(manifest,JSON.stringify({items:[item]}));
  const selected=await skillStorage({target:'cloud',store});
  return {root,store,objects,reads,pg,cutout,opaque,item,manifest,selected,options:{items:root+'/items',modeled:root+'/modeled',manifest,selected},other:()=>createCloudStore({database,blob})};
}

test('target selection is explicit and never falls back to local without cloud credentials',async t=>{
  await assert.rejects(skillStorage({}),/Select --target/);
  await assert.rejects(skillStorage({target:'cloud',dataDir:'/tmp/data'}),/cannot be combined/);
  const names=['DATABASE_URL','BLOB_READ_WRITE_TOKEN'], previous=names.map(name=>process.env[name]);
  const setEnv=values=>names.forEach((name,index)=>{if(values[index]===undefined)delete process.env[name];else process.env[name]=values[index];});
  t.after(()=>setEnv(previous));
  for(const values of [[],['postgres://unused.invalid/db'],[undefined,'unused-token']]) {
    setEnv(values);
    await assert.rejects(skillStorage({target:'cloud'}),/needs DATABASE_URL and BLOB_READ_WRITE_TOKEN/);
  }
});

test('snapshot reads original bytes and metadata without any cloud mutations, rejects reuse and changing data',async t=>{
  const h=await setup(t);const before=await h.pg.query('SELECT * FROM wardrobe_files ORDER BY path');const count=h.objects.size;
  const out=h.root+'/snapshot';const result=await snapshotForSkill({...h.selected,out});
  assert.equal(result.target,'cloud');assert.equal(result.wardrobeCount,1);assert.equal(result.references[0].id,'default');
  assert.deepEqual(await fs.readFile(out+'/imported/old.png'),h.cutout);
  assert.deepEqual(await fs.readFile(out+'/model-reference.png'),h.opaque);
  assert.equal(h.objects.size,count);assert.deepEqual((await h.pg.query('SELECT * FROM wardrobe_files ORDER BY path')).rows,before.rows);
  assert.equal((await h.pg.query('SELECT token FROM wardrobe_storage_lease')).rows[0].token,null);
  await assert.rejects(snapshotForSkill({...h.selected,out}),{code:'EEXIST'});
  const mutable={...h.store,readFile:async(file,...args)=>{const bytes=await h.store.readFile(file,...args);if(file.endsWith('/old.png'))await h.store.withLease(()=>h.store.writeFile(file,h.opaque));return bytes;}};
  await assert.rejects(snapshotForSkill({...h.selected,store:mutable,out:h.root+'/unstable'}),/changed during snapshot/);
  await assert.rejects(fs.stat(h.root+'/unstable/snapshot.json'),{code:'ENOENT'});
});

test('cloud import dry run is read-only, real saves preserve records and reruns reuse originals',async t=>{
  const h=await setup(t);const before=h.objects.size;
  h.item.modeledSetting='An independently planned brick passage with warm reflected light.';
  await fs.writeFile(h.manifest,JSON.stringify({items:[h.item]}));
  const dry=await importReviewedClothes({...h.options,dryRun:true});assert.equal(dry.total,2);assert.equal(h.objects.size,before);
  assert.equal(JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8')).length,1);
  const saved=await importReviewedClothes(h.options);const records=JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8'));
  assert.equal(records.length,2);assert.equal(records[0].custom,'keep');assert.equal(records[1].modelReferenceId,'default');
  assert.equal(records[1].modeledSetting,h.item.modeledSetting,'skill settings remain available to future app planning');
  assert.deepEqual(await h.store.readFile(CLOUD_ROOT+'/imported/'+saved.items[0].assetName),h.cutout);
  assert.equal(records[1].modeledImage.endsWith(saved.items[0].modeledAssetName),true);
  const objectCount=h.objects.size;await importReviewedClothes(h.options);
  assert.equal(h.objects.size,objectCount,'identical reruns must not upload duplicate images');
  assert.deepEqual(JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8')),records);
  await h.store.withLease(async()=>{
    await assert.rejects(importReviewedClothes({...h.options,selected:{...h.selected,store:h.other()}}),{code:'EBUSY'});
    assert.equal((await importReviewedClothes({...h.options,selected:{...h.selected,store:h.other()},dryRun:true})).total,2);
  });
  await fs.writeFile(h.root+'/modeled/piece.png',Buffer.from('bad'));
  await assert.rejects(importReviewedClothes(h.options));
  assert.equal(JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8')).length,2);
});

test('cloud import checks each model reference once per leased save and each garment in order', async t => {
  const primary = CLOUD_ROOT + '/model-reference.png', second = CLOUD_ROOT + '/model-reference-2.png';
  const checks = [];
  const h = await setup(t, (sql, [file]) => {
    if (sql.includes('FROM wardrobe_files') && typeof file === 'string' && file.startsWith(CLOUD_ROOT + '/model-reference')) checks.push(file);
  });
  const items = [];
  for (let i = 0; i < 10; i++) {
    const slug = 'piece-' + i, file = slug + '.png';
    await sharp(h.cutout).resize(80 + i).png().toFile(path.join(h.options.items, file));
    items.push({ ...h.item, slug, file });
  }
  const stage = () => fs.writeFile(h.manifest, JSON.stringify({ items }));
  await stage();
  await importReviewedClothes({ ...h.options, dryRun: true });
  assert.deepEqual(checks.splice(0), Array(10).fill(primary));
  const saved = await importReviewedClothes(h.options);
  assert.equal(saved.imported, 10);
  assert.deepEqual(checks.splice(0), [primary]);

  for (const i of [2, 4]) items[i].modelReferenceId = 'model-reference-2';
  await stage();
  await assert.rejects(importReviewedClothes(h.options), { code: 'ENOENT', path: second });
  assert.deepEqual(checks.splice(0), [primary, second]);
  await h.store.withLease(() => h.store.writeFile(second, h.opaque));
  await importReviewedClothes(h.options);
  assert.deepEqual(checks.splice(0), [primary, second]);

  const library = CLOUD_ROOT + '/library.json';
  const records = JSON.parse(await h.store.readFile(library, 'utf8'));
  records.find(record => record.id === saved.items[1].id).hidden = true;
  await h.store.withLease(() => h.store.writeFile(library, JSON.stringify(records)));
  items[2].modelReferenceId = 'model-reference-3';
  await stage();
  await assert.rejects(importReviewedClothes(h.options), { status: 409, message: /piece-1:/ });
  assert.deepEqual(checks, [primary]);
  assert.deepEqual(JSON.parse(await h.store.readFile(library, 'utf8')), records);
});

test('skill re-imports refresh images but keep wardrobe edits, category and position',async t=>{
  const h=await setup(t);const first=await importReviewedClothes(h.options);const id=first.items[0].id;
  const edited={name:'My red top',part:'wholebody_up',color:'#aa0000',secondaryColor:'#000000',tags:['mine'],_editVersion:'edit-1',sortOrder:3};
  await h.store.withLease(async()=>{const records=JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8'));
    await h.store.writeFile(CLOUD_ROOT+'/library.json',JSON.stringify(records.map(r=>r.id===id?{...r,...edited}:r)));});
  await fs.writeFile(h.root+'/modeled/piece.png',await sharp({create:{width:60,height:60,channels:4,background:'blue'}}).png().toBuffer());
  const second=await importReviewedClothes(h.options);
  const record=JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8')).find(r=>r.id===id);
  for(const [key,value] of Object.entries(edited))assert.deepEqual(record[key],value,key);
  assert.deepEqual(record.palette,['#aa0000','#000000']);
  assert.notEqual(second.items[0].modeledAssetName,first.items[0].modeledAssetName);
  assert.equal(record.modeledImage,'/api/import/library/'+second.items[0].modeledAssetName,'the new modelled photo is still published');
});

// Outfits need a top and a bottom: make the fixture's item a top and add trousers.
async function addBottom(h){
  await h.store.withLease(async()=>{
    const records=JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8'));
    records[0].part='upperbody';records.push({id:'trousers',name:'Trousers',part:'lowerbody',image:'/api/import/library/trousers.png'});
    await h.store.writeFile(CLOUD_ROOT+'/library.json',JSON.stringify(records));
  });
}

test('import manifests reject misspelt statuses, partial or non-string modelled photo fields and too many tags before any write',async t=>{
  const h=await setup(t);
  const manifest=JSON.parse(await fs.readFile(h.options.manifest,'utf8'));const item=manifest.items[0];
  const beforeObjects=h.objects.size;
  for(const [change,message] of [
    [{status:'acepted'},/status must be one of generate, hold, accepted/],
    [{modelReferenceId:undefined},/modeledFile and modelReferenceId together/],
    [{modeledFile:undefined,modelReferenceId:undefined,modeledSetting:'a park'},/modeledSetting needs a modeledFile/],
    [{modeledFile:true,modelReferenceId:'default'},/modeledFile must be a non-empty string/],
    [{modeledFile:['piece.png'],modelReferenceId:'default'},/modeledFile must be a non-empty string/],
    [{modeledFile:{name:'piece.png'},modelReferenceId:'default'},/modeledFile must be a non-empty string/],
    [{modeledFile:'piece.png',modelReferenceId:['model-reference-2']},/modelReferenceId must be a non-empty string/],
    [{modeledFile:'piece.png',modelReferenceId:true},/modelReferenceId must be a non-empty string/],
    [{modeledFile:'',modelReferenceId:''},/modeledFile must be a non-empty string/],
    [{modeledFile:false,modelReferenceId:false},/modeledFile must be a non-empty string/],
    [{file:true},/file must be a non-empty string/],
    [{modeledFile:'piece.png',modelReferenceId:'model-reference-9007199254740993'},/invalid modelReferenceId/],
    [{tags:Array.from({length:13},(_,i)=>'tag-'+i)},/at most 12 tags/],
  ]){
    await fs.writeFile(h.options.manifest,JSON.stringify({...manifest,items:[{...item,...change}]}));
    await assert.rejects(importReviewedClothes({...h.options,dryRun:true}),message);
    await assert.rejects(importReviewedClothes(h.options),message);
  }
  assert.equal(h.objects.size,beforeObjects,'malformed manifests must not publish assets');
  assert.equal(JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8')).length,1);
  // Genuinely omitted modelled fields remain valid for cutout-only imports.
  const cutoutOnly={...item};
  delete cutoutOnly.modeledFile;delete cutoutOnly.modelReferenceId;delete cutoutOnly.modeledSetting;
  await fs.writeFile(h.options.manifest,JSON.stringify({...manifest,items:[cutoutOnly]}));
  const dryCutout=await importReviewedClothes({...h.options,modeled:undefined,dryRun:true});
  assert.equal(dryCutout.items[0].modeledAssetName,undefined);
  await importReviewedClothes({...h.options,modeled:undefined});
  const saved=JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8'));
  assert.equal(saved.length,2);assert.equal(saved[1].modeledImage,null);
});

test('cloud outfit save is additive, dry-run has no writes, conflicts and stale garments fail',async t=>{
  const h=await setup(t), staged=h.root+'/outfits.json';
  await addBottom(h);
  const outfit={id:'reviewed',name:'Reviewed',occasion:['casual'],garmentIds:['owned','trousers'],reason:'Original garment',status:'accepted',image:'outfit-images/reviewed.png',modelReferenceId:'default'};
  await fs.writeFile(h.root+'/outfit-images/reviewed.png',h.opaque);await fs.writeFile(staged,JSON.stringify({version:1,outfits:[outfit]}));
  const options={dataDir:CLOUD_ROOT,store:h.store,stagedManifestPath:staged};const count=h.objects.size;
  assert.equal((await saveOutfitCollection({...options,dryRun:true})).added,1);assert.equal(h.objects.size,count);
  assert.equal((await saveOutfitCollection(options)).added,1);assert.equal((await saveOutfitCollection(options)).existing,1);
  const saved=JSON.parse(await h.store.readFile(CLOUD_ROOT+'/outfits.json','utf8'));assert.equal(saved.custom,'keep');
  assert.deepEqual(await h.store.readFile(CLOUD_ROOT+'/outfit-images/'+path.basename(saved.outfits[0].image)),h.opaque);
  await fs.writeFile(staged,JSON.stringify({version:1,outfits:[{...outfit,name:'Conflicting'}]}));await assert.rejects(saveOutfitCollection(options),{status:409});
  await fs.writeFile(h.root+'/outfit-images/another.png',h.opaque);
  await fs.writeFile(staged,JSON.stringify({version:1,outfits:[{...outfit,id:'another',image:'outfit-images/another.png',garmentIds:['missing','trousers']}]}));await assert.rejects(saveOutfitCollection(options),/no longer in the live wardrobe/);
  assert.deepEqual(JSON.parse(await h.store.readFile(CLOUD_ROOT+'/outfits.json','utf8')),saved);
});

test('local skill import honors the selected directory and never writes repository data or reads ambient references',async t=>{
  const h=await setup(t);const dataDir=h.root+'/local-data';
  const ambientRef=path.join(h.root,'ambient-reference.png');
  await fs.writeFile(ambientRef,h.cutout);
  const previousRef=process.env.WARDROBE_MODEL_REFERENCE;
  process.env.WARDROBE_MODEL_REFERENCE=ambientRef;
  t.after(()=>{ if(previousRef===undefined) delete process.env.WARDROBE_MODEL_REFERENCE; else process.env.WARDROBE_MODEL_REFERENCE=previousRef; });
  const selected=await skillStorage({target:'local',repo:h.root,dataDir});
  assert.equal(selected.reference,ambientRef,'production WARDROBE_MODEL_REFERENCE override remains intact');
  await importReviewedClothes({...h.options,selected});
  const records=JSON.parse(await fs.readFile(dataDir+'/library.json','utf8'));assert.equal(records.length,1);
  const guardedStore={
    ...selected.store,
    stat:async(file,...args)=>{ assert.notEqual(path.resolve(file),ambientRef,'snapshot must not stat ambient reference'); return selected.store.stat(file,...args); },
    readFile:async(file,...args)=>{ assert.notEqual(path.resolve(file),ambientRef,'snapshot must not read ambient reference'); return selected.store.readFile(file,...args); },
  };
  const isolatedReference=path.join(dataDir,'model-reference.png');
  const snapshot=await snapshotForSkill({...selected,store:guardedStore,reference:isolatedReference,out:h.root+'/local-snapshot'});
  assert.equal(snapshot.wardrobeCount,1);
  assert.deepEqual(snapshot.references,[]);
  await assert.rejects(fs.stat(path.join(h.root,'local-snapshot','model-reference.png')),{code:'ENOENT'});
  await assert.rejects(snapshotForSkill({...selected,store:guardedStore,reference:isolatedReference,out:dataDir+'/snapshot'}),/outside the live data/);
});

test('skill snapshots match app reference enumeration for directories, symlinks, numbered defaults, unsafe integers and numeric order',async t=>{
  const { wardrobeImportApi } = await import('./import-job-api.mjs');
  const { Readable } = await import('node:stream');
  const h=await setup(t);
  const dataDir=path.join(h.root,'ref-data');
  await fs.mkdir(dataDir,{recursive:true});
  await fs.writeFile(path.join(dataDir,'library.json'),'[]');
  const ref2Bytes=await sharp({create:{width:40,height:40,channels:4,background:'blue'}}).png().toBuffer();
  const externalDefault=path.join(h.root,'external-default.png');
  await fs.writeFile(externalDefault,h.opaque);
  await fs.writeFile(path.join(dataDir,'model-reference-10.png'),h.opaque);
  await fs.writeFile(path.join(dataDir,'model-reference-3.png'),h.opaque);
  await fs.writeFile(path.join(dataDir,'model-reference-2.png'),ref2Bytes);
  await fs.writeFile(path.join(dataDir,'model-reference-1.png'),h.opaque);
  await fs.writeFile(path.join(dataDir,'model-reference-9007199254740993.png'),h.opaque);
  await fs.mkdir(path.join(dataDir,'model-reference-4.png'));
  await fs.symlink(externalDefault,path.join(dataDir,'model-reference-5.png'));
  const appReferenceIds=async(modelReferenceEnv)=>{
    const plugin=wardrobeImportApi({env:{WARDROBE_DATA_DIR:dataDir,WARDROBE_MODEL_REFERENCE:modelReferenceEnv}});
    await plugin.configResolved({root:h.root});
    let handler;plugin.configureServer({middlewares:{use(fn){handler=fn;}}});
    const req=Object.assign(Readable.from([]),{method:'GET',url:'/api/import/config',headers:{host:'localhost:5173'}});
    let body;const res={statusCode:200,setHeader(){},end(value){body=JSON.parse(value);}};
    await handler(req,res,()=>{res.statusCode=404;});
    await plugin.closeBundle?.();
    return body.modelReferences.map(ref=>ref.id);
  };
  // External default + numbered PNGs (excluding directory, symlink, 1, unsafe int).
  const expectedExternal=await appReferenceIds(externalDefault);
  assert.deepEqual(expectedExternal,['default','model-reference-2','model-reference-3','model-reference-10']);
  const snapExternal=await snapshotForSkill({target:'local',dataDir,store:fs,reference:externalDefault,out:path.join(h.root,'snap-external')});
  assert.deepEqual(snapExternal.references.map(r=>r.id),expectedExternal);
  assert.deepEqual(await fs.readFile(path.join(h.root,'snap-external','model-reference.png')),h.opaque);
  await assert.rejects(fs.stat(path.join(h.root,'snap-external','model-reference-4.png')),{code:'ENOENT'});
  await assert.rejects(fs.stat(path.join(h.root,'snap-external','model-reference-5.png')),{code:'ENOENT'});
  // Default configured as model-reference-2.png must appear only once as 'default' staged as model-reference.png.
  const numberedDefault=path.join(dataDir,'model-reference-2.png');
  const expectedNumbered=await appReferenceIds(numberedDefault);
  assert.deepEqual(expectedNumbered,['default','model-reference-3','model-reference-10']);
  const snapNumbered=await snapshotForSkill({target:'local',dataDir,store:fs,reference:numberedDefault,out:path.join(h.root,'snap-numbered')});
  assert.deepEqual(snapNumbered.references.map(r=>r.id),expectedNumbered);
  assert.deepEqual(await fs.readFile(path.join(h.root,'snap-numbered','model-reference.png')),ref2Bytes);
  await assert.rejects(fs.stat(path.join(h.root,'snap-numbered','model-reference-2.png')),{code:'ENOENT'});
  // Directory configured as default must not crash with EISDIR.
  const dirDefault=path.join(dataDir,'model-reference-4.png');
  const expectedDir=await appReferenceIds(dirDefault);
  assert.deepEqual(expectedDir,['model-reference-2','model-reference-3','model-reference-10']);
  const snapDir=await snapshotForSkill({target:'local',dataDir,store:fs,reference:dirDefault,out:path.join(h.root,'snap-dir-default')});
  assert.deepEqual(snapDir.references.map(r=>r.id),expectedDir);
  // Cloud store with numbered references, directory entry, and reuse identity checks.
  await h.store.withLease(async()=>{
    await h.store.writeFile(CLOUD_ROOT+'/model-reference-10.png',h.opaque);
    await h.store.writeFile(CLOUD_ROOT+'/model-reference-2.png',ref2Bytes);
    await h.store.writeFile(CLOUD_ROOT+'/model-reference-9007199254740993.png',h.opaque);
    await h.store.mkdir(CLOUD_ROOT+'/model-reference-4.png');
  });
  const cloudSnap1=await snapshotForSkill({...h.selected,out:path.join(h.root,'cloud-refs-1')});
  assert.deepEqual(cloudSnap1.references.map(r=>r.id),['default','model-reference-2','model-reference-10']);
  h.reads.length=0;
  const cloudSnap2=await snapshotForSkill({...h.selected,store:h.other(),out:path.join(h.root,'cloud-refs-2'),reuse:path.join(h.root,'cloud-refs-1')});
  assert.deepEqual(cloudSnap2.references.map(r=>r.id),['default','model-reference-2','model-reference-10']);
  assert.equal(cloudSnap2.reusedImages,4);
  assert.equal(h.reads.length,0);
});

test('skill snapshots allow a brand-new empty local wardrobe, reject orphaned imports and abort on concurrent first save',async t=>{
  const h=await setup(t);
  // Fresh local wardrobe: model-reference.png + empty jobs/ and imported/, no library.json yet.
  const freshDir=path.join(h.root,'fresh-local');
  await fs.mkdir(path.join(freshDir,'imported'),{recursive:true});
  await fs.mkdir(path.join(freshDir,'jobs'),{recursive:true});
  const defaultRef=path.join(freshDir,'model-reference.png');
  await fs.writeFile(defaultRef,h.opaque);
  const freshSnap=await snapshotForSkill({target:'local',dataDir:freshDir,store:fs,reference:defaultRef,out:path.join(h.root,'fresh-snap')});
  assert.equal(freshSnap.wardrobeCount,0);
  assert.deepEqual(freshSnap.references,[{id:'default',file:'model-reference.png'}]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(h.root,'fresh-snap','library.json'),'utf8')),[]);
  assert.deepEqual(await fs.readFile(path.join(h.root,'fresh-snap','model-reference.png')),h.opaque);
  // Concurrent first save mid-snapshot aborts without creating snapshot.json.
  const racingStore={
    ...fs,
    readFile:async(file,...args)=>{
      const result=await fs.readFile(file,...args);
      if(path.resolve(file)===defaultRef){
        await fs.writeFile(path.join(freshDir,'library.json'),JSON.stringify([{id:'first',image:'/api/import/library/first.png'}]));
      }
      return result;
    },
  };
  await assert.rejects(snapshotForSkill({target:'local',dataDir:freshDir,store:racingStore,reference:defaultRef,out:path.join(h.root,'race-snap')}),/changed during snapshot/);
  await assert.rejects(fs.stat(path.join(h.root,'race-snap','snapshot.json')),{code:'ENOENT'});
  // Existing local store with orphaned imports and missing library.json must fail before creating output.
  const orphanedDir=path.join(h.root,'orphaned-local');
  await fs.mkdir(path.join(orphanedDir,'imported'),{recursive:true});
  await fs.writeFile(path.join(orphanedDir,'imported','leftover.png'),h.cutout);
  await assert.rejects(snapshotForSkill({target:'local',dataDir:orphanedDir,store:fs,reference:path.join(orphanedDir,'model-reference.png'),out:path.join(h.root,'orphaned-snap')}),/library manifest is missing/);
  await assert.rejects(fs.stat(path.join(h.root,'orphaned-snap')),{code:'ENOENT'});
  // Corrupted local library.json still fails.
  const corruptDir=path.join(h.root,'corrupt-local');
  await fs.mkdir(corruptDir,{recursive:true});
  await fs.writeFile(path.join(corruptDir,'library.json'),'{not valid json');
  await assert.rejects(snapshotForSkill({target:'local',dataDir:corruptDir,store:fs,reference:path.join(corruptDir,'model-reference.png'),out:path.join(h.root,'corrupt-snap')}));
  // Missing cloud library.json still fails with ENOENT.
  await h.store.withLease(()=>h.store.rm(CLOUD_ROOT+'/library.json'));
  await assert.rejects(snapshotForSkill({...h.selected,out:path.join(h.root,'missing-cloud')}),{code:'ENOENT'});
});

test('skill snapshots omit deleted cutouts and cloud outfit saves reject hidden garments',async t=>{
  const h=await setup(t);
  await h.store.withLease(async()=>{
    const records=JSON.parse(await h.store.readFile(CLOUD_ROOT+'/library.json','utf8'));
    records[0].hidden=true;records[0].part='upperbody';
    await h.store.writeFile(CLOUD_ROOT+'/library.json',JSON.stringify(records));
    await h.store.rm(CLOUD_ROOT+'/imported/old.png');
  });
  const out=h.root+'/hidden-snapshot';
  assert.equal((await snapshotForSkill({...h.selected,out})).wardrobeCount,0);
  assert.deepEqual(JSON.parse(await fs.readFile(out+'/library.json','utf8')),[]);
  const staged=h.root+'/hidden-outfits.json';
  await fs.writeFile(staged,JSON.stringify({version:1,outfits:[{id:'hidden-look',name:'Hidden look',occasion:['casual'],garmentIds:['owned'],reason:'Must not publish',status:'accepted',image:'outfit-images/hidden-look.png',modelReferenceId:'default'}]}));
  await assert.rejects(saveOutfitCollection({dataDir:CLOUD_ROOT,store:h.store,stagedManifestPath:staged}),/no longer in the live wardrobe/);
});

test('fresh skill snapshots reuse only hash-verified originals with a matching live immutable identity', async t => {
  let queries = 0;
  const h = await setup(t, (_, values) => { if (values[0] === CLOUD_ROOT + '/imported/old.png') queries++; });
  const first = h.root + '/first';
  queries = 0;
  await snapshotForSkill({...h.selected, out:first});
  const coldQueries = queries;
  assert.equal(h.reads.length,2);
  h.reads.length=0;
  queries = 0;
  const next=await snapshotForSkill({...h.selected,store:h.other(),out:h.root+'/next',reuse:first});
  assert.deepEqual([coldQueries, queries], [4, 3], 'three fresh metadata checks per cutout plus one read on a cache miss');
  assert.equal(next.reusedImages,2);
  assert.equal(h.reads.length,0,'fresh cloud client reuses verified originals without Blob reads');
  await fs.writeFile(first+'/imported/old.png',Buffer.alloc(h.cutout.length));
  const repaired=await snapshotForSkill({...h.selected,store:h.other(),out:h.root+'/repaired',reuse:first});
  assert.equal(repaired.reusedImages,1);assert.equal(h.reads.length,1);
  assert.deepEqual(await fs.readFile(h.root+'/repaired/imported/old.png'),h.cutout);
  h.reads.length=0;
  await h.store.withLease(()=>h.store.writeFile(CLOUD_ROOT+'/model-reference.png',h.cutout));
  const replaced=await snapshotForSkill({...h.selected,store:h.other(),out:h.root+'/replaced',reuse:h.root+'/next'});
  assert.equal(replaced.reusedImages,1);assert.equal(h.reads.length,1,'changed immutable identity downloads its new original');
  assert.deepEqual(await fs.readFile(h.root+'/replaced/model-reference.png'),h.cutout);
  await h.store.withLease(async()=>{
    await h.store.writeFile(CLOUD_ROOT+'/library.json','[]');
    await h.store.rm(CLOUD_ROOT+'/imported/old.png');
  });
  h.reads.length=0;
  const deleted=await snapshotForSkill({...h.selected,store:h.other(),out:h.root+'/deleted',reuse:h.root+'/replaced'});
  assert.equal(deleted.wardrobeCount,0);assert.equal(h.reads.length,0);
  await assert.rejects(fs.stat(h.root+'/deleted/imported/old.png'),{code:'ENOENT'});
});

test('snapshot reuse rejects escaping cache symlinks and detects replacement even with matching size and timestamp', async t => {
  const h=await setup(t), first=h.root+'/first';
  await snapshotForSkill({...h.selected,out:first});
  await fs.unlink(first+'/imported/old.png');
  await fs.writeFile(h.root+'/outside.png',h.cutout);
  await fs.symlink(h.root+'/outside.png',first+'/imported/old.png');
  h.reads.length=0;
  const safe=await snapshotForSkill({...h.selected,store:h.other(),out:h.root+'/safe',reuse:first});
  assert.equal(safe.reusedImages,1);assert.equal(h.reads.length,1);
  const cold=h.other();let checks=0;
  const unstable={...cold,imageMetadata:undefined,imageIdentity:async(file)=>{
    const identity=await cold.imageIdentity(file);
    if(file.endsWith('/old.png')&&++checks===2)return 'blob-sha256:'+'0'.repeat(64);
    return identity;
  }};
  await assert.rejects(snapshotForSkill({...h.selected,store:unstable,out:h.root+'/unstable',reuse:h.root+'/safe'}),/changed during snapshot/);
  await assert.rejects(fs.stat(h.root+'/unstable/snapshot.json'),{code:'ENOENT'});
});

test('cloud snapshots detect an identity-only replacement at either recheck', async t => {
  const h = await setup(t);
  const source = CLOUD_ROOT + '/imported/old.png';
  for (const check of [2, 3]) {
    const first = h.root + '/first-' + check, out = h.root + '/unstable-' + check;
    await snapshotForSkill({ ...h.selected, out: first });
    let checks = 0;
    const store = { ...h.store, async imageMetadata(file) {
      if (file === source && ++checks === check) {
        // Change the live Blob URL without changing either size or timestamp.
        const url = 'https://private.test/replacement-' + check;
        h.objects.set(url, h.cutout);
        await h.pg.query('UPDATE wardrobe_files SET blob_url = $1 WHERE path = $2', [url, source]);
      }
      return h.store.imageMetadata(file);
    } };
    await assert.rejects(snapshotForSkill({ ...h.selected, store, out, reuse: first }),
      check === 2 ? /Wardrobe changed during snapshot/ : /Wardrobe image changed during snapshot/);
    await assert.rejects(fs.stat(out + '/snapshot.json'), { code: 'ENOENT' });
  }
});

for (const target of ['local', 'cloud']) {
  test(`${target} reviewed reimports clear saved positions only when the category changes`, async t => {
    const h = await setup(t);
    const selected = target === 'cloud' ? h.selected : await skillStorage({ target, repo: h.root, dataDir: h.root + '/ranked-data' });
    const options = { ...h.options, selected };
    const library = path.join(selected.dataDir, 'library.json');
    const readRecords = async () => JSON.parse(await selected.store.readFile(library, 'utf8'));
    const saved = await importReviewedClothes(options);
    const id = saved.items[0].id;
    const records = (await readRecords()).map(item => item.id === id ? { ...item, sortOrder: 0, custom: 'retained' } : item);
    const destination = { id: 'destination', part: 'dresses', sortOrder: 0 };
    records.push(destination);
    const write = () => selected.store.writeFile(library, JSON.stringify(records));
    if (target === 'cloud') await selected.store.withLease(write); else await write();
    const original = records.find(item => item.id === id);
    await importReviewedClothes(options);
    assert.deepEqual((await readRecords()).find(item => item.id === id), original, 'same-category rerun keeps order and unknown metadata');
    await fs.writeFile(h.manifest, JSON.stringify({ items: [{ ...h.item, part: 'dresses' }] }));
    await importReviewedClothes({ ...options, dryRun: true });
    assert.deepEqual(await readRecords(), records, 'dry run never clears the live position');
    await importReviewedClothes(options);
    const updated = await readRecords();
    const item = updated.find(item => item.id === id);
    assert.equal(Object.hasOwn(item, 'sortOrder'), false);
    assert.equal(item.part, 'dresses');
    assert.equal(item.custom, original.custom);
    assert.equal(item.image, original.image);
    assert.equal(item.modeledImage, original.modeledImage);
    assert.deepEqual(updated.find(item => item.id === destination.id), destination);
    const { compareWardrobeItems } = await import('../shared/wardrobe-order.mjs');
    assert.deepEqual(updated.filter(item => item.part === 'dresses').sort(compareWardrobeItems).map(item => item.id), ['destination', id]);
  });
}

test('--plan-only is rejected outside save-outfit-collection before any storage write', async t => {
  const h = await setup(t);
  const { parseSkillArgs } = await import('./skill-storage.mjs');
  const { importClothesMain } = await import('./import-reviewed-clothes.mjs');
  assert.throws(() => parseSkillArgs(['--target', 'local', '--plan-only']), /Unknown argument: --plan-only/);
  assert.deepEqual(parseSkillArgs(['staged.json', '--target', 'local', '--plan-only'], { positional: true, allowPlanOnly: true }).planOnly, true);
  const dataDir = h.root + '/plan-only-data';
  await fs.mkdir(dataDir, { recursive: true });
  await assert.rejects(importClothesMain(['--items', h.options.items, '--manifest', h.manifest, '--target', 'local', '--data-dir', dataDir, '--plan-only']), /Unknown argument: --plan-only/);
  await assert.rejects(fs.stat(path.join(dataDir, 'library.json')), { code: 'ENOENT' });
});

for (const target of ['local', 'cloud']) {
  test(`${target} reviewed reimport refuses a hidden tombstone in dry-run and real save without republishing PNGs`, async t => {
    const h = await setup(t);
    const selected = target === 'cloud' ? h.selected : await skillStorage({ target, repo: h.root, dataDir: h.root + '/tombstone-data' });
    const options = { ...h.options, selected };
    const saved = await importReviewedClothes(options);
    const { id, assetName, modeledAssetName } = saved.items[0];
    const library = path.join(selected.dataDir, 'library.json');
    const importedDir = path.join(selected.dataDir, 'imported');
    // Simulate app deletion: mark hidden tombstone and delete imported PNGs.
    const markDeleted = async () => {
      const records = JSON.parse(await selected.store.readFile(library, 'utf8')).map(item => item.id === id ? { ...item, hidden: true } : item);
      await selected.store.writeFile(library, JSON.stringify(records));
      await selected.store.rm(path.join(importedDir, assetName));
      if (modeledAssetName) await selected.store.rm(path.join(importedDir, modeledAssetName));
    };
    if (target === 'cloud') await selected.store.withLease(markDeleted); else await markDeleted();
    const before = await selected.store.readFile(library, 'utf8');
    await assert.rejects(importReviewedClothes({ ...options, dryRun: true }), { status: 409 });
    await assert.rejects(importReviewedClothes(options), { status: 409 });
    assert.equal(await selected.store.readFile(library, 'utf8'), before);
    await assert.rejects(selected.store.stat(path.join(importedDir, assetName)), { code: 'ENOENT' });
    if (modeledAssetName) await assert.rejects(selected.store.stat(path.join(importedDir, modeledAssetName)), { code: 'ENOENT' });
  });
}

test('cloud migration rejects a local job stuck in cleaning before uploading anything', async t => {
  const { snapshotWardrobe } = await import('./migrate-to-cloud.mjs');
  const h = await setup(t);
  const dataDir = path.join(h.root, 'migrate-cleaning');
  const jobDir = path.join(dataDir, 'jobs', '11111111-1111-4111-8111-111111111111');
  await fs.mkdir(jobDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, 'library.json'), '[]');
  await fs.writeFile(path.join(jobDir, 'job.json'), JSON.stringify({
    id: '11111111-1111-4111-8111-111111111111',
    status: 'active',
    stages: {
      crop: { status: 'approved' },
      garment: { status: 'cleaning' },
      modeled: { status: 'pending' },
    },
  }));
  await assert.rejects(snapshotWardrobe(dataDir), /Generation is active/);
  // Once settled in review, migration accepts it cleanly (preserving downstream pending placeholder).
  await fs.writeFile(path.join(jobDir, 'job.json'), JSON.stringify({
    id: '11111111-1111-4111-8111-111111111111',
    status: 'active',
    stages: {
      crop: { status: 'approved' },
      garment: { status: 'review' },
      modeled: { status: 'pending' },
    },
  }));
  const files = await snapshotWardrobe(dataDir);
  assert.ok(files.some(file => file.name.endsWith('/job.json')));
});

for (const target of ['local', 'cloud']) {
  test(`${target} identical reimport performs zero library.json writes while repairing missing images and publishing real edits`, async t => {
    const h = await setup(t);
    const { destinationFingerprint } = await import('./backup-core.mjs');
    const selected = target === 'cloud' ? h.selected : await skillStorage({ target, repo: h.root, dataDir: path.join(h.root, 'noop-data') });
    const libraryPath = path.join(selected.dataDir, 'library.json');
    const importedDir = path.join(selected.dataDir, 'imported');
    const first = await importReviewedClothes({ ...h.options, selected });

    // Track writes to library.json and snapshot fingerprint/timestamp before identical rerun.
    let libraryWrites = 0;
    const baseStore = selected.store;
    const trackedStore = {
      ...baseStore,
      writeFile: async (file, ...args) => {
        if (path.resolve(String(file)) === path.resolve(libraryPath) || String(file).includes('library.json')) libraryWrites++;
        return baseStore.writeFile(file, ...args);
      },
      rename: async (src, dest) => {
        if (path.resolve(String(dest)) === path.resolve(libraryPath)) libraryWrites++;
        return baseStore.rename(src, dest);
      },
    };
    const trackedSelected = { ...selected, store: trackedStore };
    const cloudRows = async () => (await h.pg.query('SELECT path, kind, text_content, blob_url, size, updated_at FROM wardrobe_files ORDER BY path')).rows;
    const fingerprintBefore = target === 'cloud' ? destinationFingerprint(await cloudRows()) : null;
    const mtimeBefore = target === 'local' ? (await fs.stat(libraryPath)).mtimeMs : null;

    await importReviewedClothes({ ...h.options, selected: trackedSelected });
    assert.equal(libraryWrites, 0, 'identical reimport must not rewrite library.json');
    if (target === 'cloud') {
      assert.equal(destinationFingerprint(await cloudRows()), fingerprintBefore);
    } else {
      assert.equal((await fs.stat(libraryPath)).mtimeMs, mtimeBefore);
    }

    // Missing original image is still repaired on rerun without rewriting unchanged library.json.
    const assetFile = path.join(importedDir, first.items[0].assetName);
    if (target === 'cloud') await h.store.withLease(() => h.store.rm(assetFile));
    else await fs.rm(assetFile);
    await importReviewedClothes({ ...h.options, selected: trackedSelected });
    assert.equal(libraryWrites, 0, 'repairing a missing asset still avoids rewriting identical library.json');
    assert.deepEqual(Buffer.from(await baseStore.readFile(assetFile)), h.cutout);

    // Metadata edit publishes updated library.json.
    await fs.writeFile(h.manifest, JSON.stringify({ items: [{ ...h.item, name: 'Updated name' }] }));
    await importReviewedClothes({ ...h.options, selected: trackedSelected });
    assert.ok(libraryWrites > 0, 'metadata edit writes library.json');
    assert.equal(JSON.parse(await baseStore.readFile(libraryPath, 'utf8')).find(r => r.id === first.items[0].id).name, 'Updated name');

    // Changed modeled asset publishes updated library.json.
    const writesAfterMeta = libraryWrites;
    await fs.writeFile(h.root + '/modeled/piece.png', await sharp({ create: { width: 60, height: 60, channels: 4, background: 'green' } }).png().toBuffer());
    const third = await importReviewedClothes({ ...h.options, selected: trackedSelected });
    assert.ok(libraryWrites > writesAfterMeta, 'changed modeled asset writes library.json');
    assert.notEqual(third.items[0].modeledAssetName, first.items[0].modeledAssetName);
  });
}

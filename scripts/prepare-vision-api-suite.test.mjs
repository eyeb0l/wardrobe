import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {materializeImages} from './vision-eval-api-runner.mjs';
import {browserPreparer,createCaptureHarness,externalizeRequest,loadPlaywright} from './prepare-vision-api-suite.mjs';

async function makeSyntheticSnapshot() {
  const snapshot=await fs.mkdtemp(path.join(os.tmpdir(),'vision-capture-test-'));
  const ids=Array.from({length:4},(_,i)=>`import-00000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`);
  const image=await sharp({create:{width:100,height:160,channels:3,background:'#a98765'}}).png().toBuffer();
  const jpeg=await sharp(image).jpeg().toBuffer();
  await fs.mkdir(path.join(snapshot,'imported'));await fs.mkdir(path.join(snapshot,'outfit-images'));
  const items=ids.map((id,i)=>({id,name:`Test garment ${i}`,part:i<2?'upperbody':'lowerbody',color:'#a98765',secondaryColor:null,tags:['plain'],image:`/api/import/library/${id}-garment.png`}));
  for(const item of items)await fs.writeFile(path.join(snapshot,'imported',`${item.id}-garment.png`),image);
  await fs.writeFile(path.join(snapshot,'library.json'),JSON.stringify(items));
  await fs.writeFile(path.join(snapshot,'model-reference.png'),image);
  await fs.writeFile(path.join(snapshot,'outfit-images','example.png'),image);
  await fs.writeFile(path.join(snapshot,'outfits.json'),JSON.stringify({version:1,outfits:[{id:'example',name:'Example',image:'outfit-images/example.png',status:'accepted',garmentIds:[ids[0],ids[2]],setting:'Plain room',occasion:['casual'],reason:'Example'}]}));
  return {snapshot,ids,image,jpeg,items};
}

test('all five requests are captured through production middleware before generation',async()=>{
  const snapshot=await fs.mkdtemp(path.join(os.tmpdir(),'vision-capture-test-'));
  const ids=Array.from({length:4},(_,i)=>`import-00000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`);
  const image=await sharp({create:{width:100,height:160,channels:3,background:'#a98765'}}).png().toBuffer();
  await fs.mkdir(path.join(snapshot,'imported'));await fs.mkdir(path.join(snapshot,'outfit-images'));
  const items=ids.map((id,i)=>({id,name:`Test garment ${i}`,part:i<2?'upperbody':'lowerbody',color:'#a98765',secondaryColor:null,tags:['plain'],image:`/api/import/library/${id}-garment.png`}));
  for(const item of items)await fs.writeFile(path.join(snapshot,'imported',`${item.id}-garment.png`),image);
  await fs.writeFile(path.join(snapshot,'library.json'),JSON.stringify(items));
  await fs.writeFile(path.join(snapshot,'model-reference.png'),image);
  await fs.writeFile(path.join(snapshot,'outfit-images','example.png'),image);
  await fs.writeFile(path.join(snapshot,'outfits.json'),JSON.stringify({version:1,outfits:[{id:'example',name:'Example',image:'outfit-images/example.png',status:'accepted',garmentIds:[ids[0],ids[2]],setting:'Plain room',occasion:['casual'],reason:'Example'}]}));
  const originalFetch=globalThis.fetch;
  globalThis.fetch=()=>{throw new Error('Network transport escaped interception');};
  let harness;
  try{
    harness=await createCaptureHarness({snapshot});
    const detection=await harness.captureDetection(`data:image/png;base64,${image.toString('base64')}`);
    const curation=await harness.captureCuration('Three distinct looks');
    const shopping=await harness.captureShopping(`data:image/jpeg;base64,${(await sharp(image).jpeg().toBuffer()).toString('base64')}`,'Assess the top',items);
    const scene=await harness.captureScene(items[0],'Different setting');
    const accessories=await harness.captureAccessories('example');
    assert.deepEqual([detection,curation,shopping,scene,accessories].map(x=>x.text.format.name),['wardrobe_items','wardrobe_outfits','wardrobe_shopping_assessment','wardrobe_modeled_setting','outfit_accessories']);
    for(const request of [detection,curation,shopping,scene,accessories]){
      assert.equal(request.model,'gpt-5.6-luna');assert.equal(request.text.format.strict,true);
      const images=request.input.flatMap(x=>x.content).filter(x=>x.type==='input_image');
      assert.ok(images.length>0);assert.ok(images.every(x=>x.image_url.startsWith('data:image/')));
      assert.ok(images.every(x=>x.detail===([detection,scene].includes(request)?undefined:'high')));
    }
    assert.equal(curation.text.format.schema.properties.outfits.minItems,3);
    assert.equal(shopping.store,false);
    assert.match(scene.input[0].content[0].text,/Different setting/);
    assert.equal((JSON.parse(await fs.readFile(path.join(snapshot,'outfits.json'),'utf8'))).outfits.length,1);
  } finally{await harness?.close();globalThis.fetch=originalFetch;await fs.rm(snapshot,{recursive:true,force:true});}
});

test('externalized production images round-trip byte-for-byte and preserve detail',async()=>{
 const out=await fs.mkdtemp(path.join(os.tmpdir(),'vision-externalize-'));
 try{
  const bytes=Buffer.from('image bytes'),url=`data:image/png;base64,${bytes.toString('base64')}`,hashes={};
  const original={input:[{role:'user',content:[{type:'input_text',text:'Unchanged'},{type:'input_image',image_url:url,detail:'high'}]}]};
  const result=await externalizeRequest(original,out,hashes),image=result.input[0].content[1];
  assert.equal(image.detail,'high');assert.equal(image.mime_type,'image/png');assert.equal(image.image_url,undefined);
  assert.deepEqual(await fs.readFile(path.join(out,image.image_path)),bytes);
  assert.equal(hashes[image.image_path],createHash('sha256').update(bytes).digest('hex'));
  assert.equal(original.input[0].content[1].image_url,url);
  assert.deepEqual(await materializeImages(result,out,hashes),original);
 }finally{await fs.rm(out,{recursive:true,force:true});}
});

test('shopping capture pins single-assessment mode even when Decisions overlap flags are exported',async t=>{
  const {snapshot,jpeg,items}=await makeSyntheticSnapshot();
  t.after(()=>fs.rm(snapshot,{recursive:true,force:true}));
  const candidate=`data:image/jpeg;base64,${jpeg.toString('base64')}`;
  const prevDecisions=process.env.WARDROBE_DECISIONS_ENABLED;
  const prevOverlap=process.env.WARDROBE_DECISIONS_SHOPPING_OVERLAP_ENABLED;
  t.after(()=>{
    if(prevDecisions===undefined)delete process.env.WARDROBE_DECISIONS_ENABLED;
    else process.env.WARDROBE_DECISIONS_ENABLED=prevDecisions;
    if(prevOverlap===undefined)delete process.env.WARDROBE_DECISIONS_SHOPPING_OVERLAP_ENABLED;
    else process.env.WARDROBE_DECISIONS_SHOPPING_OVERLAP_ENABLED=prevOverlap;
  });
  for(const flagsEnabled of [false,true]){
    if(flagsEnabled){
      process.env.WARDROBE_DECISIONS_ENABLED='1';
      process.env.WARDROBE_DECISIONS_SHOPPING_OVERLAP_ENABLED='1';
    }else{
      delete process.env.WARDROBE_DECISIONS_ENABLED;
      delete process.env.WARDROBE_DECISIONS_SHOPPING_OVERLAP_ENABLED;
    }
    const harness=await createCaptureHarness({snapshot});
    try{
      for(const notes of ['','Assess the top']){
        const shopping=await harness.captureShopping(candidate,notes,items);
        assert.equal(shopping.text.format.name,'wardrobe_shopping_assessment');
        assert.ok(shopping.text.format.schema.required.includes('watchOuts'));
        assert.ok(shopping.text.format.schema.required.includes('pairings'));
        const images=shopping.input.flatMap(x=>x.content).filter(x=>x.type==='input_image');
        assert.ok(images.length>=3,'expected candidate, person reference, and wardrobe contact sheet');
      }
    }finally{await harness.close();}
  }
});

test('browserPreparer defaults to project Playwright dependency and honors explicit module overrides',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'vision-browser-prep-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const jpgPath=path.join(dir,'sample.jpg');
  const jpgBytes=await sharp({create:{width:120,height:180,channels:3,background:'#446688'}}).jpeg({quality:85}).toBuffer();
  await fs.writeFile(jpgPath,jpgBytes);

  const prevOverride=process.env.VISION_EVAL_PLAYWRIGHT_MODULE;
  delete process.env.VISION_EVAL_PLAYWRIGHT_MODULE;
  t.after(()=>{
    if(prevOverride===undefined)delete process.env.VISION_EVAL_PLAYWRIGHT_MODULE;
    else process.env.VISION_EVAL_PLAYWRIGHT_MODULE=prevOverride;
  });

  // Default resolution loads the real project @playwright/test dependency (no hardcoded user path).
  const projectPw=await loadPlaywright({projectRoot:process.cwd()});
  assert.equal(typeof projectPw?.chromium?.launch,'function');

  // Exercise browserPreparer's default projectRoot resolution without requiring a downloaded Chromium binary.
  const fakeProject=path.join(dir,'project');
  await fs.mkdir(path.join(fakeProject,'src'),{recursive:true});
  await fs.mkdir(path.join(fakeProject,'node_modules','@playwright','test'),{recursive:true});
  await fs.writeFile(path.join(fakeProject,'package.json'),JSON.stringify({name:'fake-project',type:'module'}));
  await fs.writeFile(path.join(fakeProject,'src','image-upload.mjs'),'export async function prepareUploadImage() { return { dataUrl: "data:image/jpeg;base64,AA==" }; }\n');
  await fs.writeFile(path.join(fakeProject,'node_modules','@playwright','test','package.json'),JSON.stringify({name:'@playwright/test',type:'module',main:'index.mjs'}));
  await fs.writeFile(path.join(fakeProject,'node_modules','@playwright','test','index.mjs'),`export const chromium = { async launch({ headless }) { return { version: () => headless ? 'project-pw-headless' : 'headed', async newPage() { return { async route() {}, async evaluate(fn, arg) { return { dataUrl: 'data:image/jpeg;base64,PROJECT==', width: 120, height: 180, shopping: arg.shopping }; } }; }, async close() {} }; } };\n`);

  const preparer=await browserPreparer({projectRoot:fakeProject});
  try{
    assert.equal(preparer.version,'project-pw-headless');
    const prepared=await preparer.prepare(jpgPath,true);
    assert.equal(prepared.dataUrl,'data:image/jpeg;base64,PROJECT==');
    assert.equal(prepared.shopping,true);
    assert.equal(prepared.originalSha256,createHash('sha256').update(jpgBytes).digest('hex'));
  }finally{await preparer.close();}

  // Verify explicit playwrightModule override is honored.
  const mockModule=path.join(dir,'mock-playwright.mjs');
  await fs.writeFile(mockModule,`export const chromium = { async launch() { return { version: () => 'mock-chromium-1', async newPage() { return { async route() {}, async evaluate() { return { dataUrl: 'data:image/jpeg;base64,AA==', width: 1, height: 1 }; } }; }, async close() {} }; } };\n`);
  const custom=await browserPreparer({projectRoot:process.cwd(),playwrightModule:mockModule});
  try{
    assert.equal(custom.version,'mock-chromium-1');
    const out=await custom.prepare(jpgPath,false);
    assert.equal(out.dataUrl,'data:image/jpeg;base64,AA==');
  }finally{await custom.close();}
});

test('failed capture setup cleans up its temporary snapshot copy while preserving the original snapshot',async t=>{
  const {snapshot}=await makeSyntheticSnapshot();
  const tempRoot=await fs.mkdtemp(path.join(os.tmpdir(),'wardrobe-api-capture-parent-'));
  t.after(()=>fs.rm(snapshot,{recursive:true,force:true}));
  t.after(()=>fs.rm(tempRoot,{recursive:true,force:true}));
  await assert.rejects(
    createCaptureHarness({snapshot,tempRoot,accessoryFiles:[{id:'missing',file:'outfit-images/does-not-exist.png'}]}),
    {code:'ENOENT'}
  );
  const remaining=await fs.readdir(tempRoot);
  assert.deepEqual(remaining,[],'no temporary snapshot copy should survive failed setup');
  const library=JSON.parse(await fs.readFile(path.join(snapshot,'library.json'),'utf8'));
  assert.equal(library.length,4,'original snapshot must remain intact');
});

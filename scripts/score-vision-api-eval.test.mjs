import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {detectionMetrics,summary,evaluateAttempt,scoreLedger} from './score-vision-api-eval.mjs';

const exec = promisify(execFile);
const scoreScript = fileURLToPath(new URL('./score-vision-api-eval.mjs', import.meta.url));
const box={x:100,y:100,width:200,height:400};
const gold={items:[{part:'upperbody',box}],clean:false};
const item={part:'upperbody',boundingBox:box};
test('exact box, duplicate and missing item',()=>{
 assert.equal(detectionMetrics({items:[item],isCleanProductShot:false},gold).objectiveAccepted,true);
 assert.equal(detectionMetrics({items:[item,item],isCleanProductShot:false},gold).precision,.5);
 assert.equal(detectionMetrics({items:[],isCleanProductShot:false},gold).recall,0);
});
test('one-to-one matching uses geometry for same-category objects',()=>{
 const a={...box,x:600};const g={...gold,items:[...gold.items,{part:'upperbody',box:a}]};
 assert.equal(detectionMetrics({items:[{...item,boundingBox:a},item],isCleanProductShot:false},g).meanIoU,1);
});
test('small overlap is not a detection; full-person box not acceptable',()=>{
 const tiny=detectionMetrics({items:[{...item,boundingBox:{...box,x:299}}],isCleanProductShot:false},gold);
 assert.equal(tiny.precision,0);assert.equal(tiny.objectiveAccepted,false);
 const whole=detectionMetrics({items:[{...item,boundingBox:{x:0,y:0,width:1000,height:1000}}],isCleanProductShot:false},gold);
 assert.equal(whole.boxScores[0].coverage,1);assert.equal(whole.objectiveAccepted,false);
});
test('coverage catches clipping despite sufficient IoU',()=>{
 const m=detectionMetrics({items:[{...item,boundingBox:{...box,width:160}}],isCleanProductShot:false},gold);
 assert.equal(m.precision,1);assert.equal(m.boxesUsable,false);
});
test('optional label and explicit ambiguities do not require an extra item',()=>{
 const g={items:[{...gold.items[0],acceptableParts:['upperbody','wholebody_up']},{part:'accessories_up',box:{x:0,y:0,width:5,height:5},required:false}],clean:false,acceptableClean:[true,false]};
 assert.equal(detectionMetrics({items:[{...item,part:'wholebody_up'}],isCleanProductShot:true},g).objectiveAccepted,true);
});
test('empty negative succeeds; hallucinated item fails',()=>{
 const g={items:[],clean:false};assert.equal(detectionMetrics({items:[],isCleanProductShot:false},g).objectiveAccepted,true);
 assert.equal(detectionMetrics({items:[item],isCleanProductShot:false},g).objectiveAccepted,false);
});
test('deadline and schema failure cannot receive subjective acceptance',()=>{
 const c={id:'x',task:'scene',timeoutMs:30,request:{text:{format:{schema:{type:'object',required:['setting'],properties:{setting:{type:'string'}}}}}}};
 const a={httpStatus:200,response:{apiStatus:'completed',parsed:{setting:'valid'}},latencyMs:31,reservedNanoUsd:100};
 assert.equal(evaluateAttempt(c,a,{}, {ratings:[4],criticalFlags:[]}).accepted,false);
 a.latencyMs=20;assert.equal(evaluateAttempt(c,a,{},null).accepted,null);
 a.response.parsed={};assert.equal(evaluateAttempt(c,a,{}, {ratings:[4],criticalFlags:[]}).quality,0);
});
test('failed costs stay in acceptable-answer numerator and pending results prevent ranking',()=>{
 const rows=[{config:'x',task:'scene',accepted:true,quality:100,costLowerUsd:.1,costUpperUsd:.2,latencyMs:10},{config:'x',task:'scene',accepted:false,quality:0,costLowerUsd:.1,costUpperUsd:.2,latencyMs:30}];
 assert.equal(summary(rows).x.costPerAcceptableUpperUsd,.4);assert.equal(summary(rows).x.weightedQuality,50);
 rows[1].accepted=null;rows[1].quality=null;assert.equal(summary(rows).x.weightedAcceptance,null);
});

test('a valid threshold match outweighs several larger subthreshold overlaps',()=>{
 const rect=(x,width)=>({x,y:0,width,height:100});
 const g={clean:false,items:[{part:'accessories_up',box:rect(100,100)},{part:'accessories_up',box:rect(0,100)}]};
 const value={isCleanProductShot:false,items:[{part:'accessories_up',boundingBox:rect(0,180)},{part:'accessories_up',boundingBox:rect(0,25)}]};
 const result=detectionMetrics(value,g);
 assert.equal(result.precision,.5);assert.equal(result.recall,.5);
 assert.deepEqual(result.pairs.map(p=>p.slice(0,2)),[[0,1]]);
 assert.equal(result.meanIoU,(100/180)/2,'missing reference object contributes zero to mean IoU');
});

test('required threshold matches take priority over optional threshold matches',()=>{
 const g={clean:false,items:[{part:'upperbody',box:{...box,width:150}},{part:'upperbody',box,required:false}]};
 const result=detectionMetrics({isCleanProductShot:false,items:[item]},g);
 assert.equal(result.recall,1);assert.equal(result.pairs[0][1],0);
});

const attempt=value=>({httpStatus:200,response:{apiStatus:'completed',parsed:value},latencyMs:1,reservedNanoUsd:0});
const fixture=(task,annotations={})=>({id:'runtime',task,timeoutMs:100,annotations,request:{text:{format:{schema:{type:'object'}}}}});
const grade=(n)=>({ratings:Array(n).fill(4),criticalFlags:[]});
const inventory=[{id:'top',part:'upperbody',name:'Blue shirt'},{id:'bottom-1',part:'lowerbody',name:'Black trousers'},{id:'bottom-2',part:'lowerbody',name:'Gray skirt'},{id:'outer',part:'wholebody_up',name:'Beige coat'}];
const outfit=(n)=>({id:`look-${n}`,name:'Look',occasion:['casual'],garmentIds:['top',`bottom-${n}`],reason:'Supported reason',setting:'A quiet room',outerLayerConstruction:'none',outerLayerNote:''});

test('all required criterion ratings must be supplied',()=>{
 const c=fixture('scene');
 assert.throws(()=>evaluateAttempt(c,attempt({setting:'A quiet room'}),{},grade(1)),/Invalid blind grade/);
 assert.equal(evaluateAttempt(c,attempt({setting:'A quiet room'}),{},grade(4)).accepted,true);
});

test('curation rejects invalid or repeated outfit IDs and blank runtime text',()=>{
 const c=fixture('curation',{expectedCount:2,excludedPairs:[]});
 const evaluate=value=>evaluateAttempt(c,attempt(value),{},grade(4),inventory);
 const valid={outfits:[outfit(1),outfit(2)]};assert.equal(evaluate(valid).accepted,true);
 for(const change of [value=>{value.outfits[1].id='look-1';},value=>{value.outfits[0].id='Invalid ID';},value=>{value.outfits[0].reason=' ';},value=>{value.outfits[0].occasion=[' '];},value=>{value.outfits[0].garmentIds.push('outer');value.outfits[0].outerLayerConstruction='full-front-opening';value.outfits[0].outerLayerNote=' ';}]){
  const value=structuredClone(valid);change(value);assert.equal(evaluate(value).accepted,false);
 }
});

test('scene and accessories enforce production trimming, uniqueness and single lines',()=>{
 assert.equal(evaluateAttempt(fixture('scene'),attempt({setting:'   '}),{},grade(4)).accepted,false);
 for(const suggestions of [['Gold hoops',' gold HOOPS '],['Gold hoops',' '],['Gold hoops','Small bag\nfor contrast']])assert.equal(evaluateAttempt(fixture('accessories'),attempt({suggestions}),{},grade(4)).accepted,false);
 assert.equal(evaluateAttempt(fixture('accessories'),attempt({suggestions:[' Gold hoops ','Small bag']}),{},grade(4)).accepted,true);
});

test('shopping accepts production ITEM repair but rejects unknown labels and blank prose',()=>{
 const c=fixture('shopping');c.request.text.format.schema.properties={summary:{type:'string',maxLength:20}};
 const valid={itemName:'Candidate',verdict:'consider',summary:'Use with ITEM 1',personalFit:'Visual harmony',wardrobeFit:'Useful contrast',overlap:'Similar shirt',watchOuts:[],pairings:[{itemIds:['bottom-1'],reason:'Tonal contrast'}]};
 const evaluate=value=>evaluateAttempt(c,attempt(value),{},grade(5),inventory);
 assert.equal(evaluate(valid).accepted,true);
 assert.equal(evaluate({...valid,summary:'Use with ITEM 999'}).accepted,false);
 assert.equal(evaluate({...valid,personalFit:'   '}).accepted,false);
 c.request.text.format.schema.properties.summary.maxLength=16;
 assert.equal(evaluate(valid).accepted,false,'name expansion can exceed production prose limit');
});

test('predeclared full detection alternatives resolve genuinely ambiguous construction',()=>{
 const top={x:100,y:100,width:200,height:200},bottom={x:100,y:300,width:200,height:200};
 const g={variants:[{clean:false,items:[{part:'upperbody',box:top},{part:'lowerbody',box:bottom}]},{clean:false,items:[{part:'dresses',box}]}]};
 const dress=detectionMetrics({isCleanProductShot:false,items:[{part:'dresses',boundingBox:box}]},g);
 assert.equal(dress.objectiveAccepted,true);assert.equal(dress.chosenVariant,1);
 const separates=detectionMetrics({isCleanProductShot:false,items:[{part:'upperbody',boundingBox:top},{part:'lowerbody',boundingBox:bottom}]},g);
 assert.equal(separates.objectiveAccepted,true);assert.equal(separates.chosenVariant,0);
 const neither=detectionMetrics({isCleanProductShot:false,items:[{part:'shoes',boundingBox:box}]},g);
 assert.equal(neither.objectiveAccepted,false);assert.equal(neither.chosenVariant,0,'ties deterministically retain first frozen alternative');
 assert.throws(()=>detectionMetrics({items:[]},{variants:[]}),/nonempty frozen array/);
});

test('a fully usable frozen alternative wins before continuous objective score',()=>{
 const g={variants:[{clean:false,items:[{part:'upperbody',box:{...box,width:250}}]},{clean:false,items:[{part:'upperbody',box:{...box,width:150}}]}]};
 const result=detectionMetrics({isCleanProductShot:false,items:[item]},g);
 assert.equal(result.objectiveAccepted,true);assert.equal(result.chosenVariant,1);
});

test('scorer excludes explicit not_sent reservations while keeping sent uncertain and legacy entries',async t=>{
 const sceneCase={id:'scene-1',task:'scene',family:'scene-1',timeoutMs:30000,request:{text:{format:{schema:{type:'object',additionalProperties:false,required:['setting'],properties:{setting:{type:'string',minLength:1}}}}}}};
 const suite={inventory:[],cases:[sceneCase]};
 const gold={cases:{'scene-1':{}}};
 const ledger={
  version:1,
  attempts:{
   'wave1-done':{id:'wave1-done',caseId:'scene-1',config:'luna-medium',repeat:1,status:'completed',dispatchState:'sending',httpStatus:200,latencyMs:120,reservedNanoUsd:500000,chargedNanoUsd:200000,cost:{lowerNanoUsd:200000,upperNanoUsd:200000},response:{apiStatus:'completed',parsed:{setting:'A quiet stone courtyard.'}}},
   'wave1-uncertain':{id:'wave1-uncertain',caseId:'scene-1',config:'sol-low',repeat:1,status:'reserved',dispatchState:'sending',reservedNanoUsd:900000,chargedNanoUsd:null},
   'wave2-unsent':{id:'wave2-unsent',caseId:'scene-1',config:'sol-low',repeat:2,status:'reserved',dispatchState:'not_sent',reservedNanoUsd:1234000,chargedNanoUsd:null},
   'legacy-reserved':{id:'legacy-reserved',caseId:'scene-1',config:'terra-low',repeat:1,status:'reserved',reservedNanoUsd:750000,chargedNanoUsd:null},
  },
 };
 const grades={'wave1-done':{ratings:[4,4,4,4],criticalFlags:[]}};
 const scored=scoreLedger(suite,ledger,gold,grades);
 assert.deepEqual(scored.rows.map(r=>r.attemptId),['wave1-done','wave1-uncertain','legacy-reserved']);
 assert.equal(scored.summary['luna-medium'].attempts,1);
 assert.equal(scored.summary['luna-medium'].accepted,1);
 assert.equal(scored.summary['sol-low'].attempts,1);
 assert.equal(scored.summary['sol-low'].accepted,0);
 assert.equal(scored.summary['sol-low'].costUpperUsd,0.0009);
 assert.equal(scored.summary['terra-low'].attempts,1);
 assert.equal(scored.summary['terra-low'].accepted,0);
 assert.equal(scored.summary['terra-low'].costUpperUsd,0.00075);
 assert.equal(ledger.attempts['wave2-unsent'].reservedNanoUsd,1234000,'ledger reservation itself is preserved');

 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'score-api-eval-unsent-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const suiteFile=path.join(dir,'suite.json'),ledgerFile=path.join(dir,'ledger.json'),goldFile=path.join(dir,'gold.json'),gradesFile=path.join(dir,'grades.json'),outFile=path.join(dir,'scores.json');
 const originalLedgerText=JSON.stringify(ledger,null,2);
 await Promise.all([
  fs.writeFile(suiteFile,JSON.stringify(suite)),
  fs.writeFile(ledgerFile,originalLedgerText),
  fs.writeFile(goldFile,JSON.stringify(gold)),
  fs.writeFile(gradesFile,JSON.stringify(grades)),
 ]);
 await exec(process.execPath,[scoreScript,suiteFile,ledgerFile,goldFile,gradesFile,outFile]);
 const cliOut=JSON.parse(await fs.readFile(outFile,'utf8'));
 assert.deepEqual(cliOut.rows.map(r=>r.attemptId),['wave1-done','wave1-uncertain','legacy-reserved']);
 assert.equal(cliOut.summary['sol-low'].costUpperUsd,0.0009);
 assert.equal(await fs.readFile(ledgerFile,'utf8'),originalLedgerText);
});

test('API scorer rejects responses carrying inherited Object.prototype property names',()=>{
 const sceneCase={id:'scene-proto',task:'scene',family:'scene-proto',timeoutMs:30000,request:{text:{format:{schema:{type:'object',additionalProperties:false,required:['setting'],properties:{setting:{type:'string',minLength:1}}}}}}};
 const parsed=JSON.parse('{"setting":"A quiet room","constructor":1}');
 const result=evaluateAttempt(sceneCase,attempt(parsed),{},grade(4));
 assert.equal(result.accepted,false);
 assert.equal(result.quality,0);
 assert.ok(result.flags.includes('schema_failure'));
 assert.ok(result.schemaErrors.some(e=>e.includes('constructor')));
});

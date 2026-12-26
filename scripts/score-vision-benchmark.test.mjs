import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { validate, iou, score, aggregate } from './score-vision-benchmark.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./score-vision-benchmark.mjs', import.meta.url));

test('schema checks reject wrong shapes, overflow lengths, unknown keys and invalid unions',()=>{
 const schema={type:'object',required:['items'],additionalProperties:false,properties:{items:{type:'array',minItems:1,maxItems:2,items:{anyOf:[{type:'string',maxLength:3,pattern:'^a'},{type:'null'}]}}}};
 assert.deepEqual(validate(schema,{items:['abc',null]}),[]);
 for(const value of [null,{}, {items:[]},{items:['abcd']},{items:[false]},{items:['abc'],extra:1},{items:[null,null,null]},{items:['b']}]) assert.ok(validate(schema,value).length);
 for(const raw of ['{"items":["abc"],"constructor":1}','{"items":["abc"],"toString":"x"}','{"items":["abc"],"valueOf":0}','{"items":["abc"],"hasOwnProperty":true}','{"items":["abc"],"__proto__":{}}']) {
  const errors=validate(schema,JSON.parse(raw));
  assert.ok(errors.some(e=>e.includes('additional property')),`expected inherited property rejection for ${raw}`);
 }
 const declaredCtorSchema={type:'object',required:['constructor'],additionalProperties:false,properties:{constructor:{type:'string',minLength:1}}};
 assert.deepEqual(validate(declaredCtorSchema,JSON.parse('{"constructor":"tailored"}')),[]);
 assert.ok(validate(declaredCtorSchema,JSON.parse('{"constructor":123}')).length>0);
});
test('IoU is scale-independent and penalizes loose and disjoint boxes',()=>{
 const a={x:10,y:10,width:20,height:20};
 assert.equal(iou(a,a),1);
 assert.equal(iou(a,{x:0,y:0,width:40,height:40}),.25);
 assert.equal(iou(a,{x:60,y:60,width:20,height:20}),0);
});
test('outfit and shopping hard errors are retained independently from JSON shape',()=>{
 const inventory=[{id:'top',part:'upperbody'},{id:'bottom',part:'lowerbody'},{id:'candidate',part:'upperbody'}];
 const suite={inventory,excludedPairs:[['top','bottom']],cases:[{id:'curate',task:'curation',schema:{type:'object'}},{id:'shopping-empty',task:'shopping',schema:{type:'object'}},{id:'shopping-duplicate',task:'shopping',schema:{type:'object'}}]};
 const results={curate:{outfits:[{garmentIds:['top','bottom'],outerLayerConstruction:'none'}]},'shopping-empty':{verdict:'good-addition',pairings:[{itemIds:['fake']}]},'shopping-duplicate':{verdict:'skip',pairings:[{itemIds:['candidate']}]}};
 const out=score(suite,{},results);
 assert.equal(out.schemaPasses,3);
 assert.ok(out.criticalFlags.some(x=>x.includes('excluded/repeated')));
 assert.ok(out.criticalFlags.some(x=>x.includes('wrong outfit count')));
 assert.ok(out.criticalFlags.some(x=>x.includes('must be unclear')));
 assert.ok(out.criticalFlags.some(x=>x.includes('unowned')));
 assert.ok(out.criticalFlags.some(x=>x.includes('identical owned copy')));
});
test('detection score matches categories one-to-one and catches false-clean separately',()=>{
 const box={x:100,y:100,width:800,height:800};
 const suite={inventory:[],cases:[{id:'d',task:'detection',schema:{type:'object'}}]};
 const rubric={detection:{d:{parts:['shoes'],boxes:[box],clean:false}}};
 const good={d:{items:[{part:'shoes',boundingBox:box,tags:['strap']}],isCleanProductShot:false}};
 assert.equal(score(suite,rubric,good).cases.d.detection.objectivePoints,80);
 const bad=structuredClone(good);bad.d.items.push(structuredClone(bad.d.items[0]));bad.d.isCleanProductShot=true;
 const result=score(suite,rubric,bad);
 assert.equal(result.cases.d.detection.categoryF1,2/3);
 assert.ok(result.criticalFlags.some(x=>x.includes('false clean')));
});
test('aggregation averages within tasks and preserves critical failures beside quality',()=>{
 const suite={cases:[{id:'one',task:'scene'},{id:'two',task:'scene'},{id:'three',task:'accessories'}]};
 const rubric={weights:{scene:80,accessories:20},criteria:{scene:['one'],accessories:['one']}};
 const checks={x:{schemaPasses:3,criticalFlags:['mechanical'],cases:{}}};
 const grades={x:{one:{ratings:[4],criticalFlags:[],notes:'a'},two:{ratings:[0],criticalFlags:[],notes:'b'},three:{ratings:[4],criticalFlags:['fabrication'],notes:'c'}}};
 const result=aggregate(suite,rubric,checks,grades).x;
 assert.equal(result.quality,60);
 assert.deepEqual(result.criticalFlags,['mechanical','three: fabrication']);
 assert.equal(result.measuredApiCost,null);
 grades.x.three.ratings=[5];
 assert.throws(()=>aggregate(suite,rubric,checks,grades),/Invalid ratings/);
});

test('malformed pilot answers do not abort scoring or grading for other configurations', async t => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-bench-malformed-'));
 t.after(() => fs.rm(dir, { recursive: true, force: true }));
 await fs.mkdir(path.join(dir, 'results'));
 const box = { x: 100, y: 100, width: 800, height: 800 };
 const suite = {
  inventory: [{ id: 'top', part: 'upperbody' }, { id: 'bottom', part: 'lowerbody' }, { id: 'dup', part: 'upperbody' }],
  excludedPairs: [],
  cases: [
   { id: 'd-missing', task: 'detection', schema: { type: 'object', required: ['items', 'isCleanProductShot'], properties: { items: { type: 'array', items: { type: 'object' } }, isCleanProductShot: { type: 'boolean' } } } },
   { id: 'd-null', task: 'detection', schema: { type: 'object', required: ['items', 'isCleanProductShot'], properties: { items: { type: 'array', items: { type: 'object' } }, isCleanProductShot: { type: 'boolean' } } } },
   { id: 'curate', task: 'curation', schema: { type: 'object', required: ['outfits'], properties: { outfits: { type: 'array', items: { type: 'object' } } } } },
   { id: 'shopping-empty', task: 'shopping', schema: { type: 'object', required: ['verdict', 'pairings'], properties: { verdict: { type: 'string' }, pairings: { type: 'array', items: { type: 'object' } } } } },
   { id: 'shopping-duplicate', task: 'shopping', schema: { type: 'object', required: ['verdict', 'pairings'], properties: { verdict: { type: 'string' }, pairings: { type: 'array', items: { type: 'object' } } } } },
  ],
 };
 const rubric = {
  weights: { detection: 50, curation: 25, shopping: 25 },
  criteria: { curation: ['fit'], shopping: ['fit'] },
  detection: {
   'd-missing': { parts: ['shoes'], boxes: [box], clean: false },
   'd-null': { parts: ['shoes'], boxes: [box], clean: false },
  },
 };
 const invalidAnswers = {
  'd-missing': { isCleanProductShot: false },
  'd-null': { items: [null], isCleanProductShot: false },
  curate: { outfits: [null] },
  'shopping-empty': { verdict: 'unclear', pairings: 42 },
  'shopping-duplicate': { verdict: 'skip', pairings: [null] },
 };
 const validAnswers = {
  'd-missing': { items: [{ part: 'shoes', boundingBox: box, tags: ['strap'] }], isCleanProductShot: false },
  'd-null': { items: [{ part: 'shoes', boundingBox: box, tags: ['strap'] }], isCleanProductShot: false },
  curate: { outfits: [{ garmentIds: ['top', 'bottom'], outerLayerConstruction: 'none' }, { garmentIds: ['dup', 'bottom'], outerLayerConstruction: 'none' }, { garmentIds: ['top', 'bottom'], outerLayerConstruction: 'none' }] },
  'shopping-empty': { verdict: 'unclear', pairings: [] },
  'shopping-duplicate': { verdict: 'skip', pairings: [] },
 };
 const grades = {
  a: {
   'd-missing': { attributeScore: 4, criticalFlags: [], notes: 'bad' },
   'd-null': { attributeScore: 0, criticalFlags: [], notes: 'bad' },
   curate: { ratings: [0], criticalFlags: [], notes: 'bad' },
   'shopping-empty': { ratings: [0], criticalFlags: [], notes: 'bad' },
   'shopping-duplicate': { ratings: [0], criticalFlags: [], notes: 'bad' },
  },
  b: {
   'd-missing': { attributeScore: 4, criticalFlags: [], notes: 'ok' },
   'd-null': { attributeScore: 4, criticalFlags: [], notes: 'ok' },
   curate: { ratings: [4], criticalFlags: [], notes: 'ok' },
   'shopping-empty': { ratings: [4], criticalFlags: [], notes: 'ok' },
   'shopping-duplicate': { ratings: [4], criticalFlags: [], notes: 'ok' },
  },
 };
 await fs.writeFile(path.join(dir, 'suite.json'), JSON.stringify(suite));
 await fs.writeFile(path.join(dir, 'rubric.json'), JSON.stringify(rubric));
 await fs.writeFile(path.join(dir, 'results', 'a.json'), JSON.stringify(invalidAnswers));
 await fs.writeFile(path.join(dir, 'results', 'b.json'), JSON.stringify(validAnswers));
 await fs.writeFile(path.join(dir, 'grading.json'), JSON.stringify(grades));
 await exec(process.execPath, [script, dir]);
 const checks = JSON.parse(await fs.readFile(path.join(dir, 'checks.json'), 'utf8'));
 const scores = JSON.parse(await fs.readFile(path.join(dir, 'scores.json'), 'utf8'));
 assert.equal(checks.a.schemaPasses, 0);
 assert.equal(checks.a.cases['d-missing'].detection.unscorable, true);
 assert.ok(checks.a.criticalFlags.some(f => f.includes('d-missing: malformed detection output')));
 assert.ok(checks.a.criticalFlags.some(f => f.includes('d-null: malformed detection item')));
 assert.ok(checks.a.criticalFlags.some(f => f.includes('curate: malformed outfit')));
 assert.ok(checks.a.criticalFlags.some(f => f.includes('shopping-empty: malformed shopping pairings')));
 assert.ok(checks.a.criticalFlags.some(f => f.includes('shopping-duplicate: malformed shopping pairing')));
 assert.equal(scores.a.cases['d-missing'].quality, 0);
 assert.equal(scores.a.cases['d-missing'].unscorable, true);
 assert.equal(checks.b.schemaPasses, 5);
 assert.equal(scores.b.quality, 100);
});

test('schema-valid detection box overflow and empty tags surface as mechanical diagnostics without contradicting schemaPasses', async t => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-bench-diagnostics-'));
 t.after(() => fs.rm(dir, { recursive: true, force: true }));
 await fs.mkdir(path.join(dir, 'results'));
 const schema = {
  type: 'object',
  required: ['items', 'isCleanProductShot'],
  additionalProperties: false,
  properties: {
   items: {
    type: 'array',
    items: {
     type: 'object',
     required: ['part', 'boundingBox', 'tags'],
     additionalProperties: false,
     properties: {
      part: { type: 'string' },
      boundingBox: {
       type: 'object',
       required: ['x', 'y', 'width', 'height'],
       additionalProperties: false,
       properties: {
        x: { type: 'integer', minimum: 0, maximum: 1000 },
        y: { type: 'integer', minimum: 0, maximum: 1000 },
        width: { type: 'integer', minimum: 1, maximum: 1000 },
        height: { type: 'integer', minimum: 1, maximum: 1000 },
       },
      },
      tags: { type: 'array', items: { type: 'string' } },
     },
    },
   },
   isCleanProductShot: { type: 'boolean' },
  },
 };
 const suite = { inventory: [], excludedPairs: [], cases: [{ id: 'd-diag', task: 'detection', schema }] };
 const rubric = {
  weights: { detection: 100 },
  criteria: {},
  detection: { 'd-diag': { parts: ['shoes'], boxes: [{ x: 990, y: 100, width: 10, height: 100 }], clean: false } },
 };
 const results = { 'd-diag': { items: [{ part: 'shoes', boundingBox: { x: 995, y: 100, width: 10, height: 100 }, tags: [] }], isCleanProductShot: false } };
 const grades = { a: { 'd-diag': { attributeScore: 3, criticalFlags: [], notes: 'overflow and no tags' } } };

 const checked = score(suite, rubric, results);
 assert.equal(checked.schemaPasses, 1);
 assert.deepEqual(checked.cases['d-diag'].schemaErrors, []);
 assert.deepEqual(checked.cases['d-diag'].mechanicalDiagnostics, [
  'items[0]: box overflows image',
  'items[0]: prompt requires at least one tag',
 ]);
 assert.deepEqual(checked.mechanicalDiagnostics, [
  'd-diag: items[0]: box overflows image',
  'd-diag: items[0]: prompt requires at least one tag',
 ]);
 assert.equal(Object.values(checked.cases).filter(row => row.schemaErrors.length === 0).length, checked.schemaPasses);

 const agg = aggregate(suite, rubric, { a: checked }, grades);
 assert.equal(agg.a.schemaPasses, 1);
 assert.deepEqual(agg.a.mechanicalDiagnostics, checked.mechanicalDiagnostics);
 assert.deepEqual(agg.a.cases['d-diag'].mechanicalDiagnostics, checked.cases['d-diag'].mechanicalDiagnostics);

 await fs.writeFile(path.join(dir, 'suite.json'), JSON.stringify(suite));
 await fs.writeFile(path.join(dir, 'rubric.json'), JSON.stringify(rubric));
 await fs.writeFile(path.join(dir, 'results', 'a.json'), JSON.stringify(results));
 await fs.writeFile(path.join(dir, 'grading.json'), JSON.stringify(grades));
 const { stdout } = await exec(process.execPath, [script, dir]);
 const printed = JSON.parse(stdout);
 assert.equal(printed.a.schemaPasses, 1);
 assert.deepEqual(printed.a.mechanicalDiagnostics, checked.mechanicalDiagnostics);
});

// Evaluation tooling. Protocol, results and the decision it informed: https://github.com/eyeb0l/wardrobe/blob/47649bb/docs/vision-benchmark.md
// Local packets contain no candidate model, effort, latency, cost, or usage.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const INLINE_IMAGE=/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/;

function normalizeBlindContentPart(part,suiteDir) {
  if(!part||typeof part!=='object'||part.type!=='input_image')return part;
  if(typeof part.image_path==='string'&&part.image_path.length>0) {
    return {...part,image_path:path.resolve(suiteDir,part.image_path)};
  }
  if(typeof part.image_url==='string'&&INLINE_IMAGE.test(part.image_url)) {
    return {...part};
  }
  throw new Error('Blind review requires local image_path or approved inline data:image URL');
}

export function normalizeBlindInput(input,suiteDir) {
  if(typeof input==='string'||!Array.isArray(input))return input;
  return input.map(m=>{
    if(typeof m==='string'||!m||typeof m!=='object')return m;
    return {role:m.role,content:Array.isArray(m.content)?m.content.map(v=>normalizeBlindContentPart(v,suiteDir)):m.content};
  });
}

export async function prepareBlindReview({suitePath,ledgerPath,goldPath,rubricPath,outDir,split='screen',excludeGradesPath}) {
  const read=async p=>JSON.parse(await fs.readFile(p,'utf8'));
  const [suite,ledger,gold,rubric]=await Promise.all([suitePath,ledgerPath,goldPath,rubricPath].map(read));
  const exclude=excludeGradesPath?await read(excludeGradesPath):{};
  await fs.mkdir(outDir,{recursive:true,mode:0o700});
  let secret;try{secret=await fs.readFile(path.join(outDir,'blinding-seed'),'utf8');}catch{secret=randomBytes(32).toString('hex');await fs.writeFile(path.join(outDir,'blinding-seed'),secret,{mode:0o600,flag:'wx'});}
  const hash=x=>createHash('sha256').update(secret+x).digest('hex');
  const mapping={};const groups={detection:[],curation:[],shopping:[],scene:[],accessories:[]};
  const suiteDir=path.dirname(suitePath);
  for(const c of suite.cases.filter(c=>c.split===split)){
    const input=normalizeBlindInput(c.request.input,suiteDir);
    const answers=Object.values(ledger.attempts).filter(a=>!exclude[a.id]&&a.caseId===c.id&&a.response?.parsed&&a.response.apiStatus==='completed'&&!a.operationalFailure&&a.latencyMs<=c.timeoutMs).map(a=>{const answerId='answer-'+hash(a.id).slice(0,16);mapping[answerId]=a.id;return {answerId,value:a.response.parsed};}).sort((a,b)=>a.answerId.localeCompare(b.answerId));
    groups[c.task].push({caseId:c.id,task:c.task,instructions:c.request.instructions,input,gold:gold.cases[c.id],answers});
  }
  for(const [task,cases]of Object.entries(groups))await fs.writeFile(path.join(outDir,task+'.json'),JSON.stringify({rubric:{...rubric,selectionRule:undefined},inventory:suite.inventory,cases},null,2),{mode:0o600});
  await fs.writeFile(path.join(outDir,'mapping-private.json'),JSON.stringify(mapping,null,2),{mode:0o600});
  return Object.fromEntries(Object.entries(groups).map(([k,cases])=>[k,cases.reduce((s,c)=>s+c.answers.length,0)]));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [suitePath,ledgerPath,goldPath,rubricPath,outDir,split='screen',excludeGradesPath]=process.argv.slice(2);
  if(!outDir)throw Error('SUITE LEDGER GOLD RUBRIC OUTPUT_DIR [screen|confirm]');
  console.log(JSON.stringify(await prepareBlindReview({suitePath,ledgerPath,goldPath,rubricPath,outDir,split,excludeGradesPath})));
}

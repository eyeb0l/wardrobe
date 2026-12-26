import { test as base, expect } from '@playwright/test';
import { sharedWardrobeReply, wardrobeSeed } from './wardrobe-fixtures.mjs';
import { healthOf, writeHealth } from './browser-health.mjs';

const { initial, saved } = wardrobeSeed({ rust: 'laundry', scarf: null, variation: false, history: false });
const test=base.extend({
  wardrobe:async({page,context},use,info)=>{
    const state={items:structuredClone(initial),outfits:structuredClone(saved),failWrite:false,failRead:false,conflict:false,plans:[],plansRevision:"initial",posts:[],failCollection:false,planGate:null};
    const expectedStatus=(status,url)=>[409,503].includes(status)&&['/api/import/wardrobe','/api/import/wardrobe/availability','/api/outfits/plans','/api/outfits'].includes(new URL(url).pathname);
    const health = healthOf(page, {
      allowConsole: m => /409 \(Conflict\)|503 \(Service Unavailable\)/.test(m.text())&&['/api/import/wardrobe','/api/import/wardrobe/availability','/api/outfits/plans','/api/outfits'].includes(new URL(m.location().url||'http://test').pathname),
      allowHttp: r => expectedStatus(r.status(),r.url()),
    });
    await page.clock.setFixedTime(new Date('2026-10-22T12:00:00Z'));
    await context.setExtraHTTPHeaders({'Accept-Language':'en-GB'});
    await context.addInitScript(()=>localStorage.setItem('wardrobe:welcome:v1','complete'));
    await context.route('**/api/**',async route=>{
      const shared=await sharedWardrobeReply(route,state);if(shared)return route.fulfill(shared);
      const p=new URL(route.request().url()).pathname, method=route.request().method();
      if(p.endsWith('/variations')&&method==='POST'){
        const body=route.request().postDataJSON(), source=state.outfits.find(o=>p===`/api/outfits/${o.id}/variations`);
        const saved={...source,id:'variation-new',name:body.name,imageKind:'cutouts',garmentIds:source.garmentIds.map(id=>id===body.replacedGarmentId?body.replacementGarmentId:id)};
        state.outfits.push(saved);return route.fulfill({json:saved});
      }
      if(p.endsWith('/accessories'))return route.fulfill({json:{hasApiKey:false}});
      const wear=p.match(/^\/api\/outfits\/([^/]+)\/wears(?:\/([^/]+)\/remove)?$/);
      if(wear&&method==='POST'){
        const outfit=state.outfits.find(o=>o.id===wear[1]),body=route.request().postDataJSON();
        if(!wear[2]&&(body.planDate!==body.date||body.plansRevision!==state.plansRevision||!state.plans.some(plan=>plan.date===body.date&&plan.outfitId===outfit.id)))return route.fulfill({status:409,json:{error:'Your plan changed. Refresh and try again.'}});
        if(wear[2])outfit.wearHistory=outfit.wearHistory.filter(e=>e.id!==wear[2]);
        else outfit.wearHistory=[...(outfit.wearHistory||[]),{id:crypto.randomUUID(),date:body.date,garmentIds:body.garmentIds||outfit.garmentIds,createdAt:'2026-10-22T12:00:00Z'}];
        return route.fulfill({json:outfit});
      }
      health.errors.push(`Unexpected API ${method} ${p}`);return route.fulfill({status:500,json:{}});
    });
    await page.goto('/outfits');await expect(page).toHaveTitle('Open Wardrobe');
    await expect(page.getByRole('region',{name:'Your plans'})).toBeVisible();
    await use(state);
    await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await writeHealth(info, health);
  },
});

// India has no daylight saving, so plan saves carry a fixed, non-zero offset.
test.use({timezoneId:'Asia/Kolkata'});
const plans=page=>page.getByRole('region',{name:'Your plans'});
const day=(page,tomorrow=false)=>plans(page).getByRole('article',{name:tomorrow?'Tomorrow’s plan':'Today’s plan'});
async function choose(page,id='navy-look',tomorrow=false){
  await day(page,tomorrow).getByRole('button',{name:'Choose look',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:tomorrow?'Plan for tomorrow':'Plan for today',exact:true});
  await dialog.getByRole('combobox',{name:'Saved look'}).selectOption(id);
  await dialog.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(dialog).not.toBeVisible();
}

test('plan from a saved look, persist, move over another plan, confirm wear and undo independently',async({page,wardrobe},info)=>{
  await page.getByRole('button',{name:'View An easy morning',exact:true}).click();
  await page.getByRole('button',{name:'Plan for tomorrow',exact:true}).click();
  const chooser=page.getByRole('dialog',{name:'Plan for tomorrow',exact:true});
  await expect(chooser.getByRole('combobox',{name:'Saved look'})).toHaveValue('navy-look');
  await chooser.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(day(page,true).getByRole('heading',{name:'An easy morning'})).toBeVisible();
  expect(wardrobe.outfits.every(o=>!o.wearHistory)).toBe(true);
  await page.reload();
  await expect(day(page,true).getByText('All pieces are ready.',{exact:true})).toBeVisible();
  await choose(page,'olive-look');
  await plans(page).screenshot({path:info.outputPath('daily-plans.png')});
  // With today planned, What to wear folds to one line until other ideas are asked for.
  const shortlist=page.getByRole('region',{name:'What to wear'});
  await expect(shortlist.getByText('Olive afternoon is planned for today.',{exact:true})).toBeVisible();
  await expect(shortlist.getByRole('combobox',{name:'Shortlist occasion'})).toHaveCount(0);
  await shortlist.getByRole('button',{name:'Other ideas for today',exact:true}).click();
  await expect(shortlist.getByRole('combobox',{name:'Shortlist occasion'})).toBeVisible();
  await shortlist.getByRole('button',{name:'How choices are made',exact:true}).click();
  await expect(shortlist.getByText(/We compare the latest logged wear/)).toBeVisible();
  await shortlist.screenshot({path:info.outputPath('shortlist-other-ideas.png')});
  await shortlist.getByRole('button',{name:'Hide other ideas',exact:true}).click();
  await expect(shortlist.getByRole('combobox',{name:'Shortlist occasion'})).toHaveCount(0);
  await page.evaluate(()=>window.scrollTo(0,0));
  await page.screenshot({path:info.outputPath('plans-first-viewport.png')});
  await day(page,true).getByRole('button',{name:'Move to today',exact:true}).click();
  const moving=page.getByRole('dialog',{name:'Plan for today',exact:true});
  await expect(moving.getByText('Saving will replace Olive afternoon in this day’s plan.',{exact:true})).toBeVisible();
  await moving.getByRole('button',{name:'Move plan',exact:true}).click();
  await expect(day(page,true).getByRole('button',{name:'Choose look',exact:true})).toBeVisible();
  expect(wardrobe.plans).toEqual([{date:'2026-10-22',outfitId:'navy-look'}]);
  expect(wardrobe.posts.at(-1)).toMatchObject({date:'2026-10-22',fromDate:'2026-10-23',timezoneOffset:-330});
  await day(page).getByRole('button',{name:'Wore this',exact:true}).click();
  const details=page.getByRole('dialog',{name:'An easy morning',exact:true});
  await expect(details.getByRole('button',{name:'Undo',exact:true})).toBeVisible();
  await expect(details.getByText('Send pieces to laundry (optional)',{exact:true})).toBeVisible();
  await details.getByRole('button',{name:'Close',exact:true}).click();
  await expect(day(page).getByRole('button',{name:'Wear confirmed',exact:true})).toBeDisabled();
  await day(page).getByRole('button',{name:'View look',exact:true}).click();
  await details.getByRole('button',{name:'Undo',exact:true}).click();
  await details.getByRole('button',{name:'Close',exact:true}).click();
  await expect(day(page).getByRole('button',{name:'Wore this',exact:true})).toBeEnabled();
  await day(page).getByRole('button',{name:'Clear plan',exact:true}).click();
  await expect(day(page).getByRole('button',{name:'Choose look',exact:true})).toBeEnabled();
  await expect(shortlist.getByRole('combobox',{name:'Shortlist occasion'})).toBeVisible();
  expect(wardrobe.plans).toEqual([]);
});

test('availability refresh identifies laundry and missing pieces and recovers from failed reads',async({page,wardrobe},info)=>{
  await choose(page,'navy-look',true);
  wardrobe.items[0].availability='laundry';wardrobe.items[0].revision='new';
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(day(page,true).getByText(/In laundry: Navy blouse/)).toBeVisible();
  await plans(page).screenshot({path:info.outputPath('plan-laundry.png')});
  wardrobe.items=wardrobe.items.filter(i=>i.id!=='navy');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(day(page,true).getByText(/Unavailable: Piece no longer available/)).toBeVisible();
  wardrobe.failRead=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(day(page,true).getByRole('button',{name:'Change look',exact:true})).toBeDisabled();
  wardrobe.failRead=false;
  await plans(page).getByRole('button',{name:'Refresh plans and wardrobe',exact:true}).click();
  await expect(day(page,true).getByRole('button',{name:'Change look',exact:true})).toBeEnabled();
  await day(page,true).getByRole('button',{name:'Change look',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Plan for tomorrow',exact:true});
  await expect(dialog.getByRole('button',{name:'Save plan',exact:true})).toBeDisabled();
  await dialog.getByRole('combobox',{name:'Saved look'}).selectOption('olive-look');
  await dialog.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(day(page,true).getByRole('heading',{name:'Olive afternoon'})).toBeVisible();
});

test('failed saves retain the choice and stale device changes are refreshed before retry',async({page,wardrobe})=>{
  await day(page,true).getByRole('button',{name:'Choose look',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Plan for tomorrow',exact:true});
  await dialog.getByRole('combobox',{name:'Saved look'}).selectOption('navy-look');
  wardrobe.failWrite=true;
  await dialog.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('Could not save your plan');
  await expect(dialog.getByRole('combobox',{name:'Saved look'})).toHaveValue('navy-look');
  wardrobe.failWrite=false;
  wardrobe.plans=[{date:'2026-10-23',outfitId:'olive-look'}];wardrobe.plansRevision='changed';
  await dialog.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('alert')).toContainText('changed on another device');
  await expect(day(page,true).getByRole('heading',{name:'Olive afternoon'})).toBeVisible();
  await day(page,true).getByRole('button',{name:'Change look',exact:true}).click();
  await dialog.getByRole('combobox',{name:'Saved look'}).selectOption('navy-look');
  await dialog.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(day(page,true).getByRole('heading',{name:'An easy morning'})).toBeVisible();
  wardrobe.failCollection=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(day(page,true).getByRole('button',{name:'Clear plan',exact:true})).toBeDisabled();
  wardrobe.failCollection=false;
  await plans(page).getByRole('button',{name:'Refresh plans and wardrobe',exact:true}).click();
  await expect(day(page,true).getByRole('button',{name:'Clear plan',exact:true})).toBeEnabled();
});

test('change one piece saves a separate variation and explicitly updates the plan',async({page,wardrobe},info)=>{
  await choose(page,'navy-look',true);
  await day(page,true).getByRole('button',{name:'Change one piece',exact:true}).click();
  const variation=page.getByRole('dialog',{name:'Change one piece',exact:true});
  await variation.getByRole('radio',{name:'Olive shirt',exact:true}).check();
  await variation.getByRole('textbox',{name:'Variation name'}).fill('An olive morning');
  await variation.getByRole('button',{name:'Save variation',exact:true}).click();
  const chooser=page.getByRole('dialog',{name:'Plan for tomorrow',exact:true});
  await expect(chooser.getByRole('combobox',{name:'Saved look'})).toHaveValue('variation-new');
  expect(wardrobe.plans[0].outfitId).toBe('navy-look');
  await expect(chooser.getByText(/In laundry: Olive shirt/)).toBeVisible();
  await chooser.screenshot({path:info.outputPath('plan-variation.png')});
  await chooser.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(day(page,true).getByRole('heading',{name:'An olive morning'})).toBeVisible();
  await page.getByRole('button',{name:'View An easy morning',exact:true}).click();
  const original=page.getByRole('dialog',{name:'An easy morning',exact:true}).getByRole('region',{name:'Pieces in this outfit'});
  await expect(original.getByRole('img')).toHaveCount(2);
  await expect(original.getByRole('img',{name:'Navy blouse',exact:true})).toBeVisible();
  await expect(original.getByRole('img',{name:'Stone trousers',exact:true})).toBeVisible();
});

test('local day rollover preserves unconfirmed plans without inventing wear history',async({page,wardrobe})=>{
  await choose(page);
  await choose(page,'olive-look',true);
  await page.clock.setFixedTime(new Date('2026-10-23T12:00:00Z'));
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(day(page).getByRole('heading',{name:'Olive afternoon'})).toBeVisible();
  await expect(day(page,true).getByRole('button',{name:'Choose look',exact:true})).toBeVisible();
  await plans(page).getByText('Unconfirmed past plans (1)',{exact:true}).click();
  const past=plans(page).getByRole('article').filter({hasText:'Past plan · No wear confirmed.'});
  await expect(past.getByRole('heading',{name:'An easy morning'})).toBeVisible();
  expect(wardrobe.outfits.every(o=>!o.wearHistory)).toBe(true);
  await past.getByRole('button',{name:'Wore this',exact:true}).click();
  const details=page.getByRole('dialog',{name:'An easy morning',exact:true});
  await expect(details.getByRole('button',{name:'Undo',exact:true})).toBeVisible();
  expect(wardrobe.outfits[0].wearHistory[0].date).toBe('2026-10-22');
  // 03-04: confirming a past plan with no wear today offers laundry for the past wear's pieces.
  await details.getByText('Send pieces to laundry (optional)',{exact:true}).click();
  const laundry=details.getByRole('group',{name:'Pieces for laundry',exact:true});
  await expect(laundry.getByRole('checkbox',{name:'Navy blouse',exact:true})).toBeVisible();
  await expect(laundry.getByRole('checkbox',{name:'Stone trousers',exact:true})).toBeVisible();
  await details.getByRole('button',{name:'Close',exact:true}).click();
});

test('03-04: confirming a past plan with a different partial wear today offers the past plan pieces for laundry, then reverts to today-only on normal reopen',async({page,wardrobe})=>{
  // Set up an unconfirmed past plan for yesterday AND a partial wear today (navy only) on the same look.
  wardrobe.plans=[{date:'2026-10-21',outfitId:'navy-look'}];
  wardrobe.outfits[0].wearHistory=[{id:crypto.randomUUID(),date:'2026-10-22',garmentIds:['navy'],createdAt:'2026-10-22T09:00:00Z'}];
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await plans(page).getByText('Unconfirmed past plans (1)',{exact:true}).click();
  const past=plans(page).getByRole('article').filter({hasText:'Past plan · No wear confirmed.'});
  await past.getByRole('button',{name:'Wore this',exact:true}).click();

  const details=page.getByRole('dialog',{name:'An easy morning',exact:true});
  await details.getByText('Send pieces to laundry (optional)',{exact:true}).click();
  const laundry=details.getByRole('group',{name:'Pieces for laundry',exact:true});
  await expect(laundry.getByRole('checkbox',{name:'Navy blouse',exact:true})).toBeVisible();
  await expect(laundry.getByRole('checkbox',{name:'Stone trousers',exact:true})).toBeVisible();

  // After closing and reopening normally, laundry reverts to today's partial wear (navy only).
  await details.getByRole('button',{name:'Close',exact:true}).click();
  await page.getByRole('button',{name:'View An easy morning',exact:true}).click();
  await details.getByText('Send pieces to laundry (optional)',{exact:true}).click();
  await expect(laundry.getByRole('checkbox',{name:'Navy blouse',exact:true})).toBeVisible();
  await expect(laundry.getByRole('checkbox',{name:'Stone trousers',exact:true})).toHaveCount(0);
});

test('ex03-01: delayed inline Clear plan (200 and 409) does not dismiss a newer Weather dialog, while an unchanged PlanChooser still closes',async({page,wardrobe})=>{
  const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
  await choose(page,'navy-look');
  await choose(page,'olive-look',true);

  // Case 1: delayed 200 inline Clear plan while opening Weather location dialog and typing.
  const clear200Started=deferred(),releaseClear200=deferred();
  wardrobe.planGate={started:clear200Started,release:releaseClear200};
  await day(page).getByRole('button',{name:'Clear plan',exact:true}).click();
  await clear200Started.promise;
  await plans(page).getByRole('button',{name:'Add location',exact:true}).click();
  const weatherDialog=page.getByRole('dialog',{name:'Add weather',exact:true});
  const searchBox=weatherDialog.getByRole('searchbox',{name:'Or search for a place',exact:true});
  await searchBox.fill('Bristol');
  releaseClear200.resolve();
  await expect(day(page).getByRole('button',{name:'Choose look',exact:true})).toBeVisible();
  await expect(weatherDialog).toBeVisible();
  await expect(searchBox).toHaveValue('Bristol');
  await weatherDialog.getByRole('button',{name:'Close',exact:true}).click();

  // Case 2: delayed 409 inline Clear plan while opening Weather location dialog and typing.
  wardrobe.conflict=true;
  const clear409Started=deferred(),releaseClear409=deferred();
  wardrobe.planGate={started:clear409Started,release:releaseClear409};
  await day(page,true).getByRole('button',{name:'Clear plan',exact:true}).click();
  await clear409Started.promise;
  await plans(page).getByRole('button',{name:'Add location',exact:true}).click();
  await searchBox.fill('Edinburgh');
  releaseClear409.resolve();
  await page.waitForTimeout(100);
  await expect(weatherDialog).toBeVisible();
  await expect(searchBox).toHaveValue('Edinburgh');
  await weatherDialog.getByRole('button',{name:'Close',exact:true}).click();

  // Unchanged initiating PlanChooser still closes on 409 conflict and on 200 success.
  await day(page).getByRole('button',{name:'Choose look',exact:true}).click();
  const chooser=page.getByRole('dialog',{name:'Plan for today',exact:true});
  await chooser.getByRole('combobox',{name:'Saved look'}).selectOption('navy-look');
  await chooser.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect(chooser).not.toBeVisible();
  wardrobe.conflict=false;
  await choose(page,'navy-look');
});

test('03-03 / 23-15: unreadable or incomplete 200 on plan save does not crash planning and refreshes state',async({page,wardrobe})=>{
  await choose(page,'navy-look');
  for(const badReply of [
    {status:200,contentType:'text/html',body:'<html>Sign in</html>'},
    {status:200,contentType:'application/json',body:'{"plans":['},
    {status:200,contentType:'application/json',body:'{}'},
  ]){
    await page.route('**/api/outfits/plans',route=>route.fulfill(badReply),{times:1});
    const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/outfits'&&r.request().method()==='GET');
    await day(page).getByRole('button',{name:'Clear plan',exact:true}).click();
    await refreshed;
    await expect(page.getByRole('alert')).toContainText('could not be read');
    await expect(day(page).getByRole('heading',{name:'An easy morning'})).toBeVisible();
  }
});

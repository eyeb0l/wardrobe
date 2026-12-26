import { test as base, expect } from '@playwright/test';
import { sharedWardrobeReply, wardrobeSeed } from './wardrobe-fixtures.mjs';
import { healthOf, writeHealth } from './browser-health.mjs';

const { photos, initial, saved } = wardrobeSeed();
const test=base.extend({
  wardrobe:async({page,context},use,info)=>{
    const state={items:structuredClone(initial),outfits:structuredClone(saved),failRead:false,plans:[],plansRevision:"initial",posts:[],failCollection:false,repaired:new Set()};
    const expectedStatus=(status,url)=>[409,503].includes(status)&&['/api/import/wardrobe','/api/import/wardrobe/availability','/api/outfits/plans','/api/outfits'].includes(new URL(url).pathname);
    const health = healthOf(page, {
      allowConsole: m => /409 \(Conflict\)|503 \(Service Unavailable\)/.test(m.text())&&['/api/import/wardrobe','/api/import/wardrobe/availability','/api/outfits/plans','/api/outfits'].includes(new URL(m.location().url||'http://test').pathname),
      allowHttp: r => expectedStatus(r.status(),r.url()),
    });
    await page.clock.setFixedTime(new Date('2026-10-23T12:00:00Z'));
    await context.setExtraHTTPHeaders({'Accept-Language':'en-GB'});
    await context.addInitScript(()=>localStorage.setItem('wardrobe:welcome:v1','complete'));
    await context.route('**/api/**',async route=>{
      const shared=await sharedWardrobeReply(route,state);if(shared)return route.fulfill(shared);
      const p=new URL(route.request().url()).pathname, method=route.request().method();
      if(p.startsWith('/api/import/library/broken'))return route.fulfill({contentType:'image/png',headers:{'cache-control':'no-store'},body:state.repaired.has(p)?Buffer.from(photos[0].split(',')[1],'base64'):'invalid image'});
      if(p.endsWith('/accessories'))return route.fulfill({json:{hasApiKey:false}});
      const wear=p.match(/^\/api\/outfits\/([^/]+)\/wears(?:\/([^/]+)\/remove)?$/);
      if(wear&&method==='POST'){
        const outfit=state.outfits.find(o=>o.id===wear[1]),body=route.request().postDataJSON();
        if(wear[2])outfit.wearHistory=outfit.wearHistory.filter(e=>e.id!==wear[2]);
        else outfit.wearHistory=[...(outfit.wearHistory||[]),{id:crypto.randomUUID(),date:body.date,garmentIds:body.garmentIds||outfit.garmentIds,createdAt:'2026-10-22T12:00:00Z'}];
        return route.fulfill({json:outfit});
      }
      health.errors.push(`Unexpected API ${method} ${p}`);return route.fulfill({status:500,json:{}});
    });
    await page.goto('/');await expect(page).toHaveTitle('Open Wardrobe');
    await expect(page.getByRole('region',{name:'Wear a piece again'})).toBeVisible();
    await expect(page.locator('.wardrobe-rediscovery details')).not.toHaveAttribute('open');
    await expect(page.getByRole('button',{name:'Wear Navy blouse',exact:true})).toBeHidden();
    await page.locator('.rediscovery-toggle').click();
    await use(state);
    await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(await page.locator('dialog[open]').evaluateAll(nodes=>nodes.every(n=>n.scrollWidth<=n.clientWidth+1))).toBe(true);
    await writeHealth(info, health);
  },
});


test.use({locale:'en-GB'});

const panel=page=>page.getByRole('region',{name:'Wear a piece again'});
const viewer=page=>page.getByRole('dialog',{name:'Selected wardrobe item'});
const history=page=>viewer(page).getByRole('region',{name:'Wear history and ready looks'});
const nav=(page,name)=>page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name,exact:true});
async function openNavy(page){
  if(await panel(page).locator('details').getAttribute('open')===null)await panel(page).locator('summary').click();
  await panel(page).getByRole('button',{name:'Wear Navy blouse',exact:true}).click();
  await expect(history(page).getByText('1 day logged · Last worn 1 Sept 2026',{exact:true})).toBeVisible();
}

test('Ready garments have accurate cross-look history and category filtering; unknown history stays explicit',async({page,wardrobe},info)=>{
  const toggle=panel(page).locator('summary');
  await toggle.focus();
  await toggle.press('Enter');
  await expect(panel(page).getByRole('button',{name:'Wear Navy blouse',exact:true})).toBeHidden();
  const actions=page.getByRole('group',{name:'Wardrobe actions'});
  const rearrange=await actions.getByRole('button',{name:'Rearrange',exact:true}).boundingBox();
  const logWear=await actions.getByRole('button',{name:'Log wear',exact:true}).boundingBox();
  expect(Math.abs(rearrange.y-logWear.y)).toBeLessThan(1);
  expect(logWear.x-(rearrange.x+rearrange.width)).toBeCloseTo(8,0);
  await toggle.evaluate(element=>element.blur());
  await page.screenshot({path:info.outputPath('wardrobe-collapsed.png')});
  await toggle.press('Space');
  await expect(panel(page).getByRole('button',{name:'Wear Navy blouse',exact:true})).toBeVisible();
  await expect(panel(page).locator('strong')).toHaveText(['Navy blouse','Stone trousers','Rust skirt']);
  await expect(panel(page).getByText('1 day logged · Last worn 10 Sept 2026',{exact:true})).toBeVisible();
  await panel(page).screenshot({path:info.outputPath('rediscovery-pieces.png')});
  await page.screenshot({path:info.outputPath('rediscovery-first-viewport.png')});
  await page.getByRole('button',{name:'Tops',exact:true}).click();
  await expect(panel(page).locator('strong')).toHaveText(['Navy blouse']);
  await page.getByRole('button',{name:'Accessories',exact:true}).click();
  await expect(panel(page).getByText('No wears logged',{exact:true})).toBeVisible();
  await panel(page).getByRole('button',{name:'Wear Silk scarf',exact:true}).click();
  await expect(history(page).getByText('No saved looks contain this piece yet.',{exact:false})).toBeVisible();
  await expect(history(page).getByRole('button',{name:'Plan for tomorrow'})).toHaveCount(0);
  expect(wardrobe.posts).toHaveLength(0);
  await viewer(page).getByRole('button',{name:'Close viewer',exact:true}).click();
  await page.reload();
  await expect(panel(page).locator('details')).not.toHaveAttribute('open');
  await expect(panel(page).getByRole('button',{name:'Wear Navy blouse',exact:true})).toBeHidden();
});

test('matching Ready looks filter by occasion and directly open today or tomorrow planning',async({page,wardrobe},info)=>{
  await openNavy(page);
  await history(page).getByText('Logged dates',{exact:true}).click();
  await expect(history(page).getByRole('time')).toHaveText(['1 Sept 2026']);
  await expect(history(page).getByRole('article')).toHaveCount(3);
  await history(page).getByRole('combobox',{name:'Look occasion',exact:true}).selectOption('work');
  const look=history(page).getByRole('article',{name:'Navy for work',exact:true});
  await expect(look.getByRole('button',{name:'Plan for tomorrow',exact:true})).toBeEnabled();
  await history(page).screenshot({path:info.outputPath('rediscovery-ready-looks.png')});
  await look.getByRole('button',{name:'Plan for tomorrow',exact:true}).click();
  const chooser=page.getByRole('dialog',{name:'Plan for tomorrow',exact:true});
  await expect(chooser.getByRole('combobox',{name:'Saved look'})).toHaveValue('navy-variation');
  await chooser.getByRole('button',{name:'Save plan',exact:true}).click();
  await expect.poll(()=>wardrobe.plans).toEqual([{date:'2026-10-24',outfitId:'navy-variation'}]);
  await nav(page,'Wardrobe').click();await openNavy(page);
  await history(page).getByRole('article',{name:'An easy morning',exact:true}).getByRole('button',{name:'Plan for today',exact:true}).click();
  await page.getByRole('dialog',{name:'Plan for today',exact:true}).getByRole('button',{name:'Save plan',exact:true}).click();
  await expect.poll(()=>wardrobe.plans).toHaveLength(2);
  await page.reload();
  await expect(page.getByRole('article',{name:'Today’s plan'}).getByRole('heading',{name:'An easy morning'})).toBeVisible();
});

test('the look occasion filter appears only when it can narrow the looks',async({page,wardrobe})=>{
  const occasionFilter=()=>history(page).getByRole('combobox',{name:'Look occasion',exact:true});
  wardrobe.outfits=[{...saved[0],occasion:['casual']},{...saved[2],occasion:['winter']}];
  await page.reload();
  await openNavy(page);
  await expect(occasionFilter().locator('option')).toHaveText(['All occasions','Casual']);
  await occasionFilter().selectOption({label:'Casual'});
  await expect(history(page).getByRole('article')).toHaveCount(1);
  wardrobe.outfits=[{...saved[0],occasion:['casual']},{...saved[2],occasion:['everyday']}];
  await page.reload();
  await openNavy(page);
  await expect(history(page).getByRole('article')).toHaveCount(2);
  await expect(occasionFilter()).toHaveCount(0);
});

test('logging and undo update garment history immediately; laundry excludes matching looks and can be restored',async({page,wardrobe})=>{
  await openNavy(page);
  await history(page).getByRole('article',{name:'An easy morning',exact:true}).getByRole('button',{name:'View look',exact:true}).click();
  const look=page.getByRole('dialog',{name:'An easy morning',exact:true});
  await look.getByRole('button',{name:'Wore this today',exact:true}).click();
  await expect(look.getByRole('button',{name:'Undo',exact:true})).toBeVisible();
  await look.getByRole('button',{name:'Close',exact:true}).click();await nav(page,'Wardrobe').click();
  await page.getByRole('button',{name:'View Navy blouse',exact:true}).click();
  await expect(history(page).getByText('2 days logged · Last worn 23 Oct 2026',{exact:true})).toBeVisible();
  await history(page).getByRole('article',{name:'An easy morning',exact:true}).getByRole('button',{name:'View look',exact:true}).click();
  await look.getByRole('button',{name:'Undo',exact:true}).click();
  await look.getByRole('button',{name:'Close',exact:true}).click();await nav(page,'Wardrobe').click();await openNavy(page);
  wardrobe.items.find(i=>i.id==='stone').availability='laundry';
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(history(page).getByRole('article')).toHaveCount(1);
  await expect(history(page).getByText(/2 left out for laundry/)).toBeVisible();
  wardrobe.items.find(i=>i.id==='stone').availability='ready';
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(history(page).getByRole('article')).toHaveCount(3);
});

test('collection and wardrobe refresh failures hide stale choices and recover; dirty edits block planning',async({page,wardrobe})=>{
  wardrobe.failCollection=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(panel(page).getByRole('button',{name:/Wear /})).toHaveCount(0);
  await expect(panel(page).getByText(/Wear history and saved looks could not be refreshed/)).toBeVisible();
  wardrobe.failCollection=false;
  await panel(page).getByRole('button',{name:'Refresh rediscovery',exact:true}).click();await openNavy(page);
  await viewer(page).getByRole('textbox',{name:'Name',exact:true}).fill('Edited blouse');
  await expect(history(page).getByRole('button',{name:'Plan for today'}).first()).toBeDisabled();
  await viewer(page).getByRole('button',{name:'Discard changes',exact:true}).click();
  await openNavy(page);
  await expect(history(page).getByRole('button',{name:'Plan for today'}).first()).toBeEnabled();
  wardrobe.failRead=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(history(page).getByRole('article')).toHaveCount(0);
  wardrobe.failRead=false;
  await history(page).getByRole('button',{name:'Refresh rediscovery',exact:true}).click();
  await expect(history(page).getByRole('article')).toHaveCount(3);
});

for(const recovery of ['Retry','a replaced image'])test(`broken cutouts and look previews are excluded, never enabled for planning, and recover through ${recovery}`,async({page,wardrobe})=>{
  const retry=recovery==='Retry',cutout='/api/import/library/broken-cutout.png',preview='/api/import/library/broken-look.png';
  wardrobe.items.find(i=>i.id==='navy').image=cutout;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(panel(page).getByRole('button',{name:'Wear Navy blouse',exact:true})).toHaveCount(0);
  await expect(panel(page).getByRole('button',{name:'Retry cutouts',exact:true})).toBeVisible();
  if(retry){
    wardrobe.repaired.add(cutout);
    await panel(page).getByRole('button',{name:'Retry cutouts',exact:true}).click();
  }else{
    wardrobe.items.find(i=>i.id==='navy').image=photos[0];
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  }
  await openNavy(page);
  wardrobe.outfits.find(o=>o.id==='navy-variation').image=preview;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(history(page).getByRole('article',{name:'Navy for work',exact:true})).toHaveCount(0);
  await expect(history(page).getByRole('button',{name:'Retry look images',exact:true})).toBeVisible();
  if(retry){
    wardrobe.repaired.add(preview);
    await history(page).getByRole('button',{name:'Retry look images',exact:true}).click();
  }else{
    wardrobe.outfits.find(o=>o.id==='navy-variation').image=photos[0];
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  }
  await expect(history(page).getByRole('article',{name:'Navy for work',exact:true}).getByRole('button',{name:'Plan for tomorrow',exact:true})).toBeEnabled();
});

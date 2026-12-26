import { test as base, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import sharp from 'sharp';

const productUrl = 'https://shop.example/products/linen-jacket?colour=blue';
const source = {
  type: 'website',
  url: productUrl,
  imageUrl: 'https://shop.example/images/linen-jacket-blue.jpg',
  name: 'Blue linen jacket',
  brand: 'Example Studio',
  material: '100% linen',
  color: 'Blue',
};
// Synthetic garment artwork keeps screenshots and uploaded fixtures free of
// private wardrobe photos, retailer assets and paid image generation.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="720" viewBox="0 0 600 720">
  <rect width="600" height="720" fill="#eeebe4"/>
  <path d="M204 126 L257 103 L343 103 L396 126 L462 192 L428 370 L380 348 L390 585 Q300 613 210 585 L220 348 L172 370 L138 192 Z" fill="#547286" stroke="#3b5669" stroke-width="4"/>
  <path d="M257 103 L300 180 L262 230 L234 144 M343 103 L300 180 L338 230 L366 144" fill="#718c9e" stroke="#3b5669" stroke-width="3"/>
  <path d="M300 180 V593 M230 390 H278 V438 H230 Z M322 390 H370 V438 H322 Z" fill="none" stroke="#365264" stroke-width="3"/>
  <g fill="#d2c5a5"><circle cx="309" cy="270" r="5"/><circle cx="309" cy="340" r="5"/><circle cx="309" cy="470" r="5"/><circle cx="309" cy="540" r="5"/></g>
</svg>`;
// The product, an uploaded replacement and a try-on result must look different,
// or showing or sending the wrong one would pass.
const artwork = fill => sharp(Buffer.from(svg.replace('fill="#547286"', `fill="${fill}"`)));
const asJpegUrl = bytes => `data:image/jpeg;base64,${bytes.toString('base64')}`;
const png = await artwork('#8a5a44').png().toBuffer();
const jpeg = await artwork('#547286').jpeg({ quality: 90 }).toBuffer();
const imageDataUrl = asJpegUrl(jpeg);
const previewDataUrl = asJpegUrl(await artwork('#5f7350').jpeg({ quality: 90 }).toBuffer());
const reference = { id: 'fixture-reference', label: 'Reference photo', imageUrl: imageDataUrl };
const wardrobe = ['Everyday trousers', 'White shirt', 'Leather trainers'].map((name, index) => ({
  id: `fixture-${index}`, name, part: index === 0 ? 'lowerbody' : index === 1 ? 'upperbody' : 'shoes',
  color: '#eeeeee', tags: [], image: imageDataUrl, thumbnail: imageDataUrl,
}));
const assessment = {
  assessment: {
    verdict: 'consider', itemName: source.name,
    summary: 'A relaxed layer to wear with your everyday pieces.',
    personalFit: 'Check the fit and sleeve length before deciding.',
    wardrobeFit: 'Pairs with the white shirt and everyday trousers.',
    overlap: 'The wardrobe has no similar blue linen jacket.',
    watchOuts: ['Confirm the colour matches the selected shop variant.'],
    pairings: [{ itemIds: ['fixture-0', 'fixture-1'], reason: 'An easy everyday combination.' }],
  },
  context: { wardrobeCount: 3, modelReferenceLabel: reference.label },
};

const test = base.extend({
  shopping: async ({ page }, use, testInfo) => {
    const health = { pageErrors: [], consoleErrors: [], failedRequests: [], httpErrors: [], unexpectedApi: [] };
    const allowedErrors = new Set();
    const state = { imports: [], analyses: [], tryOns: [], gaps: [], wardrobeImports: [], importHandler: null, tryOnHandler: null, analyzeHandler: null, gapsHandler: null, wardrobe: structuredClone(wardrobe) };
    page.on('pageerror', error => health.pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') health.consoleErrors.push(message.text()); });
    page.on('requestfailed', request => {
      const error = request.failure()?.errorText || '';
      if (!error.includes('ERR_ABORTED')) health.failedRequests.push({ url: request.url(), error });
    });
    page.on('response', response => {
      if (response.status() >= 400) health.httpErrors.push(`${new URL(response.url()).pathname}:${response.status()}`);
    });
    await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
    await page.route('**/api/**', async route => {
    if (new URL(route.request().url()).pathname === '/api/outfits' && route.request().method() === 'GET') return route.fulfill({ json: { outfits: [] } });
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/import/wardrobe') return route.fulfill({ json: state.wardrobe });
      if (path === '/api/import/jobs' && route.request().method() === 'GET') return route.fulfill({ json: [] });
      if (path === '/api/import/jobs' && route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        state.wardrobeImports.push(body);
        const now = new Date().toISOString();
        const stage = status => ({ status, decision: null, attempts: 0, assetUrl: null, error: null, prompt: null });
        return route.fulfill({ status: 202, json: { jobs: [{
          id: `00000000-0000-4000-8000-00000000000${state.wardrobeImports.length}`, status: 'active', canUseOriginal: true,
          metadata: { name: body.websiteUrl ? source.name : body.metadata.name, part: 'wholebody_up', color: '#547286', tags: [] },
          ...(body.websiteUrl ? { websiteSource: source } : {}),
          originalAssetUrl: imageDataUrl, createdAt: now, updatedAt: now,
          stages: { crop: { ...stage('review'), assetUrl: imageDataUrl }, garment: stage('pending'), modeled: stage('pending') },
        }] } });
      }
      if (path === '/api/shopping/config' || path === '/api/import/config') return route.fulfill({ json: {
        ready: true, hasApiKey: true, hasModelReference: true, modelReferences: [state.reference || reference],
      } });
      if (path === '/api/shopping/import-website') {
        state.imports.push(route.request().postDataJSON());
        if (state.importHandler) return state.importHandler(route);
        return route.fulfill({ json: { imageDataUrl, name: `${source.name}.jpg`, websiteSource: source } });
      }
      if (path === '/api/shopping/try-on') {
        state.tryOns.push(route.request().postDataJSON());
        if (state.tryOnHandler) return state.tryOnHandler(route);
        return route.fulfill({ json: { imageDataUrl: previewDataUrl } });
      }
      if (path === '/api/shopping/analyze') {
        state.analyses.push(route.request().postDataJSON());
        if (state.analyzeHandler) return state.analyzeHandler(route);
        return route.fulfill({ json: assessment });
      }
      if (path === '/api/shopping/gaps') {
        state.gaps.push(route.request().postDataJSON());
        if (state.gapsHandler) return state.gapsHandler(route);
        return route.fulfill({ json: {
          summary: 'A neutral knit would bridge your trousers and shirt.',
          wardrobeCount: state.wardrobe.length,
          suggestions: [{ name: 'Oatmeal cardigan', reason: 'Adds warmth over the shirt.', styleNotes: 'Wear open with everyday trousers.', itemIds: ['fixture-0', 'fixture-1'] }],
        } });
      }
      health.unexpectedApi.push(path);
      return route.fulfill({ status: 500, json: { error: `Unexpected fixture request: ${path}` } });
    });
    await page.goto('/shopping');
    await expect(page).toHaveTitle('Open Wardrobe');
    await expect(page.getByRole('heading', { name: 'Worth adding?' })).toBeVisible();
    await expect(page.getByText('3 pieces in your wardrobe', { exact: true })).toBeVisible();
    await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    await use({ ...state, state, allowedErrors });
    const healthPath = testInfo.outputPath('browser-health.json');
    await mkdir(dirname(healthPath), { recursive: true });
    await writeFile(healthPath, JSON.stringify(health, null, 2));
    await testInfo.attach('browser-health.json', { path: healthPath, contentType: 'application/json' });
    expect(health.pageErrors).toEqual([]);
    expect(health.unexpectedApi).toEqual([]);
    expect(health.failedRequests).toEqual([]);
    expect(health.httpErrors.filter(error => !allowedErrors.has(error))).toEqual([]);
    const consoleErrors = health.consoleErrors.filter(error => ![...allowedErrors].some(allowed =>
      error === `Failed to load resource: the server responded with a status of ${allowed.split(':').at(-1)} (Unprocessable Entity)`));
    expect(consoleErrors).toEqual([]);
  },
});

async function importProduct(page) {
  await page.getByRole('textbox', { name: 'Product URL', exact: true }).fill(productUrl);
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(page.locator('.shopping-product-source a')).toBeVisible();
  await expect(page.locator('.shopping-upload-preview')).toBeVisible();
}

async function expectReplacementAnalysed(page, { image }) {
  expect(image).toMatch(/^data:image\/jpeg;base64,/);
  expect(image).not.toBe(imageDataUrl);
  await expect(page.locator('.shopping-upload-preview')).toHaveAttribute('src', image);
}

test('imports product details and waits for an explicit assessment', async ({ page, shopping }, testInfo) => {
  await importProduct(page);
  expect(shopping.imports).toEqual([{ websiteUrl: productUrl }]);
  expect(shopping.analyses).toHaveLength(0);
  await expect(page.locator('.shopping-product-source a')).toHaveAttribute('href', productUrl);
  await expect(page.getByText('Example Studio', { exact: true })).toBeVisible();
  await expect(page.getByText('100% linen', { exact: true })).toBeVisible();
  await expect(page.getByText(/Check the photo matches the product and colour/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check this piece', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('shopping-web-import.png'), fullPage: true });
  await page.getByRole('textbox', { name: /What are you looking for/ }).fill('An everyday layer');
  await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();
  expect(shopping.analyses).toHaveLength(1);
  expect(shopping.analyses[0]).toMatchObject({ image: imageDataUrl, websiteSource: source, notes: 'An everyday layer', modelReferenceId: reference.id });
  await page.screenshot({ path: testInfo.outputPath('shopping-web-assessment.png'), fullPage: true });
});

test('shows pending import, recovers from a retailer failure, and retries', async ({ page, shopping }) => {
  let release;
  shopping.state.importHandler = async route => {
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ status: 422, json: { error: 'The shop blocked this request. Upload a product photo or try another link.' } });
  };
  shopping.allowedErrors.add('/api/shopping/import-website:422');
  await page.getByRole('textbox', { name: 'Product URL', exact: true }).fill(productUrl);
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Importing…', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Check this piece', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Cancel import', exact: true })).toBeVisible();
  await expect.poll(() => typeof release).toBe('function');
  release();
  await expect(page.getByRole('alert')).toContainText('The shop blocked this request.');
  await expect(page.getByRole('button', { name: 'Import link', exact: true })).toBeEnabled();
  await expect(page.getByRole('textbox', { name: 'Product URL', exact: true })).toHaveValue(productUrl);
  shopping.state.importHandler = null;
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(page.locator('.shopping-product-source a')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(shopping.analyses).toHaveLength(0);
});

test('replacement upload clears retailer details and invalidates the previous result', async ({ page, shopping }) => {
  await importProduct(page);
  await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();
  await page.getByLabel('Choose a shopping image', { exact: true }).setInputFiles({ name: 'replacement-jacket.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByText('replacement-jacket.png', { exact: true })).toBeVisible();
  await expect(page.locator('.shopping-product-source a')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();
  expect(shopping.analyses).toHaveLength(2);
  expect(shopping.analyses[1].websiteSource).toBeUndefined();
  await expectReplacementAnalysed(page, shopping.analyses[1]);
});

test('remove clears imported candidate and the assessment; ordinary upload still works', async ({ page, shopping }) => {
  await importProduct(page);
  await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Remove shopping image', exact: true }).click();
  await expect(page.locator('.shopping-upload-preview')).toHaveCount(0);
  await expect(page.locator('.shopping-product-source a')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check this piece', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Choose image', exact: true })).toBeFocused();
  await page.getByLabel('Choose a shopping image', { exact: true }).setInputFiles({ name: 'uploaded-jacket.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByText('uploaded-jacket.png', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();
  expect(shopping.analyses[1].websiteSource).toBeUndefined();
});

test('rejects an incomplete import without discarding the previous candidate', async ({ page, shopping }) => {
  await importProduct(page);
  shopping.state.importHandler = route => route.fulfill({ json: {
    imageDataUrl, name: 'Incomplete product', websiteSource: { type: 'website' },
  } });
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('The product import was incomplete.');
  await expect(page.getByRole('heading', { name: source.name, exact: true })).toBeVisible();
  await expect(page.locator('.shopping-upload-preview')).toHaveAttribute('src', imageDataUrl);
  await expect(page.getByRole('button', { name: 'Check this piece', exact: true })).toBeEnabled();
  expect(shopping.analyses).toHaveLength(0);
});

async function startDelayedImport(page, shopping) {
  await importProduct(page);
  let release;
  let finished = false;
  shopping.state.importHandler = async route => {
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ json: { imageDataUrl, name: 'Late response', websiteSource: { ...source, name: 'Late response' } } });
    finished = true;
  };
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect.poll(() => typeof release).toBe('function');
  return async () => {
    release();
    await expect.poll(() => finished).toBe(true);
  };
}

test('cancel ignores a late response and keeps the previous candidate', async ({ page, shopping }) => {
  const finishImport = await startDelayedImport(page, shopping);
  await page.getByRole('button', { name: 'Cancel import', exact: true }).click();
  await finishImport();
  await expect(page.getByRole('heading', { name: source.name, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Late response', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check this piece', exact: true })).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(shopping.analyses).toHaveLength(0);
});

test('replacement during import ignores the late retailer response', async ({ page, shopping }) => {
  const finishImport = await startDelayedImport(page, shopping);
  await page.getByLabel('Choose a shopping image', { exact: true }).setInputFiles({ name: 'replacement-during-import.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByText('replacement-during-import.png', { exact: true })).toBeVisible();
  await finishImport();
  await expect(page.locator('.shopping-product-source')).toHaveCount(0);
  await expect(page.getByText('replacement-during-import.png', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check this piece', exact: true })).toBeEnabled();
  expect(shopping.analyses).toHaveLength(0);
});

test('notes and imported candidate survive navigation between Wardrobe and Shopping', async ({ page, shopping }) => {
  await importProduct(page);
  await page.getByRole('textbox', { name: /What are you looking for/ }).fill('A light summer layer');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Wardrobe', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Shopping', exact: true }).click();
  await expect(page).toHaveURL(/\/shopping$/);
  await expect(page.getByRole('textbox', { name: /What are you looking for/ })).toHaveValue('A light summer layer');
  await expect(page.getByRole('heading', { name: source.name, exact: true })).toBeVisible();
  expect(shopping.analyses).toHaveLength(0);
});

for (const mode of ['paste', 'drop']) {
  test(`${mode} upload replaces imported source before assessment`, async ({ page, shopping }) => {
    await importProduct(page);
    const filename = `${mode}-jacket.png`;
    await page.evaluate(({ encoded, filename, mode }) => {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], filename, { type: 'image/png' }));
      if (mode === 'paste') document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
      else document.querySelector('.shopping-upload').dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, { encoded: png.toString('base64'), filename, mode });
    await expect(page.getByText(filename, { exact: true })).toBeVisible();
    await expect(page.locator('.shopping-product-source')).toHaveCount(0);
    expect(shopping.analyses).toHaveLength(0);
    await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();
    expect(shopping.analyses[0].websiteSource).toBeUndefined();
    await expectReplacementAnalysed(page, shopping.analyses[0]);
  });
}

test('Try it on requests a preview only when asked, labels it and drops it with its photo', async ({ page, shopping }, testInfo) => {
  const tryOnButton = page.getByRole('button', { name: 'Try it on', exact: true });
  await expect(tryOnButton).toHaveCount(0);
  await importProduct(page);
  await expect(tryOnButton).toBeEnabled();
  expect(shopping.tryOns).toEqual([]);

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  shopping.state.tryOnHandler = async route => { await gate; shopping.state.tryOnHandler = null; return route.fulfill({ json: { imageDataUrl: previewDataUrl } }); };
  await tryOnButton.click();
  await expect(page.getByRole('button', { name: 'Creating your preview…', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Check this piece', exact: false })).toBeDisabled();
  await expect(page.getByRole('status').filter({ hasText: 'usually takes a few seconds' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Import link', exact: true })).toBeDisabled();
  // Enter in the URL field must respect the same rule as the disabled button.
  const urlField = page.getByRole('textbox', { name: 'Product URL', exact: true });
  await urlField.fill(productUrl);
  await urlField.press('Enter');
  release();

  const preview = page.getByRole('img', { name: 'AI preview of you wearing this piece', exact: true });
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute('src', previewDataUrl);
  await expect(page.getByText("It can't show size or fit", { exact: false })).toBeVisible();
  expect(shopping.tryOns).toHaveLength(1);
  expect(shopping.tryOns[0]).toEqual({ image: imageDataUrl, modelReferenceId: reference.id, modelReferenceVersion: reference.imageUrl, websiteSource: source });
  expect(shopping.imports).toEqual([{ websiteUrl: productUrl }]);
  expect(shopping.analyses).toEqual([]);
  await preview.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('shopping-try-on.png') });

  // A preview is independent of the assessment.
  await page.getByRole('button', { name: 'Check this piece', exact: false }).click();
  await expect(page.locator('.shopping-assessment')).toBeVisible();
  await expect(preview).toBeVisible();

  await page.getByRole('button', { name: 'Remove shopping image', exact: true }).click();
  await expect(preview).toHaveCount(0);
  await expect(tryOnButton).toHaveCount(0);
});

test('a failed preview shows its reason and can be retried', async ({ page, shopping }) => {
  shopping.allowedErrors.add('/api/shopping/try-on:422');
  await importProduct(page);
  shopping.state.tryOnHandler = route => { shopping.state.tryOnHandler = null; return route.fulfill({ status: 422, json: { error: "The image API returned HTTP 400. The provider's safety checks blocked the generated image. Adjust the direction or upload a photo instead." } }); };
  await page.getByRole('button', { name: 'Try it on', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'safety checks blocked the generated image' })).toBeVisible();
  await page.getByRole('button', { name: 'Try it on', exact: true }).click();
  await expect(page.getByRole('img', { name: 'AI preview of you wearing this piece', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'safety checks' })).toHaveCount(0);
  expect(shopping.tryOns).toHaveLength(2);
});

test('replacing the selected reference photo removes its preview and assessment, and sends the displayed reference version', async ({ page, shopping }) => {
  await importProduct(page);
  await page.getByRole('button', { name: 'Try it on', exact: true }).click();
  const preview = page.getByRole('img', { name: 'AI preview of you wearing this piece', exact: true });
  await expect(preview).toBeVisible();
  await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Worth considering' })).toBeVisible();
  expect(shopping.analyses[0].modelReferenceVersion).toBe(reference.imageUrl);
  // An unchanged refresh retains both preview and assessment with no extra paid requests.
  await page.getByRole('button', { name: 'Refresh photos', exact: true }).click();
  await expect(preview).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Worth considering' })).toBeVisible();
  expect(shopping.analyses).toHaveLength(1);
  expect(shopping.tryOns).toHaveLength(1);
  // A replacement keeps the reference's ID and changes its versioned image URL.
  shopping.state.reference = { ...reference, imageUrl: `${imageDataUrl}#replaced` };
  await page.getByRole('button', { name: 'Refresh photos', exact: true }).click();
  await expect(preview).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Worth considering' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try it on', exact: true })).toBeEnabled();
  expect(shopping.analyses).toHaveLength(1);
  expect(shopping.tryOns).toHaveLength(1);
});

test('02-07: importing a different product with identical photo bytes clears the prior try-on, while failed or cancelled imports keep it', async ({ page, shopping }) => {
  shopping.allowedErrors.add('/api/shopping/import-website:422');
  await importProduct(page);
  await page.getByRole('button', { name: 'Try it on', exact: true }).click();
  const preview = page.getByRole('img', { name: 'AI preview of you wearing this piece', exact: true });
  await expect(preview).toBeVisible();

  // A failed replacement import preserves the existing try-on preview.
  shopping.state.importHandler = route => { shopping.state.importHandler = null; return route.fulfill({ status: 422, json: { error: 'Product page unavailable.' } }); };
  await page.getByRole('textbox', { name: 'Product URL', exact: true }).fill('https://shop.example/products/broken');
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Product page unavailable');
  await expect(preview).toBeVisible();

  // A cancelled replacement import preserves the existing try-on preview.
  let releaseCancel;
  const cancelGate = new Promise(resolve => { releaseCancel = resolve; });
  shopping.state.importHandler = async route => { await cancelGate; shopping.state.importHandler = null; return route.fulfill({ json: { imageDataUrl, name: 'ignored.jpg', websiteSource: { ...source, name: 'Cancelled item' } } }); };
  await page.getByRole('textbox', { name: 'Product URL', exact: true }).fill('https://shop.example/products/cancelled');
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel import', exact: true }).click();
  releaseCancel();
  await expect(preview).toBeVisible();

  // A successful import of a different product sharing the exact same JPEG bytes invalidates the old try-on.
  const trousersSource = { ...source, url: 'https://shop.example/products/linen-trousers', name: 'Blue linen trousers' };
  shopping.state.importHandler = route => { shopping.state.importHandler = null; return route.fulfill({ json: { imageDataUrl, name: 'Blue linen trousers.jpg', websiteSource: trousersSource } }); };
  await page.getByRole('textbox', { name: 'Product URL', exact: true }).fill(trousersSource.url);
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(page.getByRole('heading', { name: trousersSource.name, exact: true })).toBeVisible();
  await expect(preview).toHaveCount(0);
  expect(shopping.tryOns).toHaveLength(1);
});

test('ex21-02: same-address cutout replacement invalidates Shopping suggestions and assessments without paid retries, while unchanged or modelled-only changes preserve them', async ({ page, shopping }) => {
  // Give fixture items distinct cutout URLs and imageVersions.
  shopping.state.wardrobe = shopping.state.wardrobe.map((item, i) => ({
    ...item,
    image: `/api/import/library/piece-${i}.png`,
    thumbnail: `/api/import/library/piece-${i}.png`,
    modeledImage: `/api/import/library/piece-${i}-modeled.png`,
    imageVersions: { image: `cutout-v1-${i}`, modeledImage: `modeled-v1-${i}` },
  }));
  await page.route('**/api/import/library/*.png*', route => route.fulfill({ contentType: 'image/jpeg', body: jpeg }));
  const firstRefresh = page.waitForResponse(r => new URL(r.url()).pathname === '/api/import/wardrobe');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await firstRefresh;

  // Run gap suggestions and an assessment.
  await page.getByText('What’s missing?', { exact: true }).click();
  await page.getByRole('button', { name: 'Find my gaps', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Oatmeal cardigan', exact: true })).toBeVisible();
  await importProduct(page);
  await page.getByRole('button', { name: 'Check this piece', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();
  expect(shopping.gaps).toHaveLength(1);
  expect(shopping.analyses).toHaveLength(1);
  // Request body keeps existing metadata shape (no imageVersions leaked).
  expect(shopping.gaps[0].wardrobeItems[0].imageVersions).toBeUndefined();
  expect(shopping.analyses[0].wardrobeItems[0].imageVersions).toBeUndefined();

  // Unchanged refresh & modelled-photo-only change preserve both results with no extra paid calls.
  shopping.state.wardrobe = shopping.state.wardrobe.map((item, i) => i === 0
    ? { ...item, imageVersions: { ...item.imageVersions, modeledImage: 'modeled-v2-0' } }
    : item);
  const modeledRefresh = page.waitForResponse(r => new URL(r.url()).pathname === '/api/import/wardrobe');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await modeledRefresh;
  await expect(page.getByRole('heading', { name: 'Oatmeal cardigan', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toBeVisible();

  // Same-address cutout replacement with unchanged metadata hides both stale results without retrying.
  shopping.state.wardrobe = shopping.state.wardrobe.map((item, i) => i === 0
    ? { ...item, imageVersions: { ...item.imageVersions, image: 'cutout-v2-0' } }
    : item);
  const cutoutRefresh = page.waitForResponse(r => new URL(r.url()).pathname === '/api/import/wardrobe');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await cutoutRefresh;
  await expect(page.getByRole('heading', { name: 'Oatmeal cardigan', exact: true })).toHaveCount(0);
  await expect(page.getByText('Your wardrobe has changed. Refresh suggestions for an updated shortlist.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Your wardrobe has changed. Check this piece again');
  expect(shopping.gaps).toHaveLength(1);
  expect(shopping.analyses).toHaveLength(1);

  // During a delayed analysis response, a same-address cutout replacement rejects the stale result.
  let releaseAnalyze;
  const analyzeGate = new Promise(resolve => { releaseAnalyze = resolve; });
  let startedAnalyze;
  const analyzeStarted = new Promise(resolve => { startedAnalyze = resolve; });
  shopping.state.analyzeHandler = async route => { startedAnalyze(); await analyzeGate; shopping.state.analyzeHandler = null; return route.fulfill({ json: assessment }); };
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await analyzeStarted;
  shopping.state.wardrobe = shopping.state.wardrobe.map((item, i) => i === 0
    ? { ...item, imageVersions: { ...item.imageVersions, image: 'cutout-v3-0' } }
    : item);
  const midFlightRefresh = page.waitForResponse(r => new URL(r.url()).pathname === '/api/import/wardrobe');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await midFlightRefresh;
  releaseAnalyze();
  await expect(page.getByRole('alert')).toContainText('Your wardrobe has changed. Check this piece again');
  await expect(page.getByRole('heading', { name: 'Worth considering', exact: true })).toHaveCount(0);
});

test('Add to wardrobe hands an imported product link to the wardrobe import once', async ({ page, shopping }, testInfo) => {
  await importProduct(page);
  const add = page.getByRole('button', { name: 'Add to wardrobe', exact: true });
  await expect(add).toBeEnabled();
  await add.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('shopping-add-to-wardrobe.png') });
  await add.click();
  await expect(page).toHaveURL(/\/$/);
  const dialog = page.getByRole('dialog', { name: /ready for review/ });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('link', { name: source.name })).toHaveAttribute('href', productUrl);
  await expect(dialog.getByRole('button', { name: 'Use original image', exact: true })).toBeEnabled();
  expect(shopping.wardrobeImports).toEqual([{ websiteUrl: productUrl }]);
  expect(shopping.analyses).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('shopping-added-review.png') });

  // Revisiting Wardrobe must not import the same purchase again.
  await dialog.getByRole('button', { name: 'Close import progress', exact: true }).click();
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.getByRole('link', { name: 'Shopping', exact: true }).click();
  await expect(page.getByRole('heading', { name: source.name, exact: true })).toBeVisible();
  await nav.getByRole('link', { name: 'Wardrobe', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add clothes', exact: true })).toBeVisible();
  expect(shopping.wardrobeImports).toHaveLength(1);
});

test('Add to wardrobe imports the original uploaded photo, not the Shopping copy', async ({ page, shopping }) => {
  await expect(page.getByRole('button', { name: 'Add to wardrobe', exact: true })).toHaveCount(0);
  await page.getByLabel('Choose a shopping image', { exact: true }).setInputFiles({ name: 'bought-jacket.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByText('bought-jacket.png', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add to wardrobe', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('dialog', { name: /ready for review/ })).toBeVisible();
  expect(shopping.wardrobeImports).toEqual([{ imageDataUrl: `data:image/png;base64,${png.toString('base64')}`, metadata: { name: 'bought-jacket' } }]);
  expect(shopping.analyses).toEqual([]);
  // The import dialog's own link form still sends what was typed into it.
  const field = page.getByRole('textbox', { name: 'Import from a website', exact: true });
  await field.fill(` ${productUrl} `);
  await page.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(field).toHaveValue('');
  expect(shopping.wardrobeImports[1]).toEqual({ websiteUrl: productUrl });
});

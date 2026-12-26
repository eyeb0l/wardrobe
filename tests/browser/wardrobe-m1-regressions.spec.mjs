import { test, expect } from '@playwright/test';
import sharp from 'sharp';

const solidPng = (width, height, color) =>
  sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer();

const twoColorPng = () =>
  sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">'
    + '<rect x="0" y="0" width="500" height="1000" fill="#cc2222"/>'
    + '<rect x="500" y="0" width="500" height="1000" fill="#2244cc"/>'
    + '</svg>',
  )).png().toBuffer();

const smallPngBuf = await solidPng(128, 128, '#547286');
const smallPngUrl = `data:image/png;base64,${smallPngBuf.toString('base64')}`;
const smallJpegBuf = await sharp(smallPngBuf).jpeg({ quality: 90 }).toBuffer();
const cropPhotoBuf = await solidPng(900, 900, '#6a5d7b');
const splitPngBuf = await twoColorPng();
const splitPngUrl = `data:image/png;base64,${splitPngBuf.toString('base64')}`;

const makeStage = (status, extra = {}) => ({
  status, decision: null, attempts: status === 'pending' ? 0 : 1, assetUrl: null, error: null, prompt: null, ...extra,
});

const makeJob = (id, name, stages, extra = {}) => ({
  id,
  status: 'active',
  canUseOriginal: false,
  createdAt: '2026-10-22T10:00:00.000Z',
  updatedAt: '2026-10-22T10:00:00.000Z',
  metadata: { name, part: 'upperbody', color: '#547286', secondaryColor: null, tags: [] },
  modelReferenceId: 'default',
  originalAssetUrl: smallPngUrl,
  stages,
  ...extra,
});

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const readyConfig = {
  ready: true,
  hasApiKey: true,
  hasModelReference: true,
  canSetDefaultReference: true,
  modelReferences: [{ id: 'default', label: 'Default', imageUrl: smallPngUrl, editable: true }],
};

async function dropImageOnWindow(page, filename, buffer) {
  await page.evaluate(({ encoded, name }) => {
    const bytes = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, { type: 'image/png' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, { encoded: buffer.toString('base64'), name: filename });
}

test('01-03: returning to Wardrobe does not replay a modelled-photo request, while a second explicit click does', async ({ page }) => {
  const item = {
    id: 'piece-1', name: 'Linen jacket', part: 'wholebody_up', color: '#547286', tags: [],
    image: smallPngUrl, thumbnail: smallPngUrl, modeledImage: smallPngUrl, revision: 'rev-1',
  };
  let modeledPosts = 0;
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [item] });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/wardrobe/piece-1/modeled' && method === 'POST') {
      modeledPosts += 1;
      return route.fulfill({ json: makeJob(`modeled-job-${modeledPosts}`, item.name, {
        crop: makeStage('approved', { assetUrl: smallPngUrl }),
        garment: makeStage('approved', { assetUrl: smallPngUrl }),
        modeled: makeStage('ready'),
      }, { modeledReplacement: true }) });
    }
    if (p.startsWith('/api/import/jobs/') && method === 'DELETE') return route.fulfill({ json: { deleted: true } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'View Linen jacket', exact: true }).click();
  await page.getByRole('button', { name: 'Update modelled photo', exact: true }).click();
  const importDialog = page.getByRole('dialog', { name: 'Create a modelled photo' });
  await expect(importDialog).toBeVisible();
  expect(modeledPosts).toBe(1);

  // Close the review, visit Outfits, return via nav AND via Back: no replay POST.
  await importDialog.getByRole('button', { name: 'Close import progress', exact: true }).click();
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.getByRole('link', { name: 'Outfits', exact: true }).click();
  await expect(page).toHaveURL(/\/outfits$/);
  await nav.getByRole('link', { name: 'Wardrobe', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(importDialog).toHaveCount(0);
  expect(modeledPosts).toBe(1);

  await nav.getByRole('link', { name: 'Outfits', exact: true }).click();
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await page.waitForTimeout(150);
  await expect(importDialog).toHaveCount(0);
  expect(modeledPosts).toBe(1);

  // An explicit second request for the same piece sends a second POST.
  await page.getByRole('button', { name: 'View Linen jacket', exact: true }).click();
  await page.getByRole('button', { name: 'Update modelled photo', exact: true }).click();
  await expect(importDialog).toBeVisible();
  expect(modeledPosts).toBe(2);
});

test('01-04: freshly approved piece uses approval revision immediately with polling withheld, and fallback disables save until refreshed', async ({ page }) => {
  const jobId = '00000000-0000-4000-8000-000000000041';
  const garmentJob = makeJob(jobId, 'Cream shirt', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('review', { assetUrl: smallPngUrl, source: 'generated' }),
    modeled: makeStage('pending'),
  });
  const patches = [];
  let wardrobeReads = 0;
  let holdWardrobeAfterApproval = false;
  const heldWardrobe = deferred();
  let library = [];

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') {
      wardrobeReads += 1;
      if (holdWardrobeAfterApproval) await heldWardrobe.promise;
      return route.fulfill({ json: library });
    }
    if (p === '/api/import/jobs' && method === 'GET') {
      if (new URL(route.request().url()).searchParams.has('ids')) {
        return route.fulfill({ json: { jobs: [], missing: [] } });
      }
      return route.fulfill({ json: [garmentJob] });
    }
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === `/api/import/jobs/${jobId}/stages/garment/approve` && method === 'POST') {
      holdWardrobeAfterApproval = true;
      const body = route.request().postDataJSON();
      const created = {
        id: `import-${jobId}`, ...body.metadata, image: smallPngUrl, thumbnail: smallPngUrl,
        modeledImage: null, revision: 'approval-rev-1',
      };
      library = [created];
      return route.fulfill({ json: {
        ...garmentJob,
        stages: { ...garmentJob.stages, garment: makeStage('approved', { assetUrl: smallPngUrl }), modeled: makeStage('processing') },
        libraryItem: created,
      } });
    }
    if (p === `/api/import/wardrobe/import-${jobId}` && method === 'PATCH') {
      const body = route.request().postDataJSON();
      patches.push(body);
      if (body.revision !== library[0].revision) return route.fulfill({ status: 409, json: { error: 'Revision mismatch' } });
      library[0] = { ...library[0], ...body.changes, revision: 'patched-rev-2' };
      return route.fulfill({ json: library[0] });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('button', { name: 'Close import progress', exact: true }).click();

  // Immediately open and edit while wardrobe polling is still withheld.
  await page.getByRole('button', { name: 'View Cream shirt', exact: true }).click();
  const viewer = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  await viewer.getByRole('textbox', { name: 'Name', exact: true }).fill('Ivory shirt');
  await viewer.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(viewer.getByText('Changes saved.', { exact: true })).toBeVisible();
  expect(patches).toHaveLength(1);
  expect(patches[0].revision).toBe('approval-rev-1');
  heldWardrobe.resolve();
  expect(wardrobeReads).toBeGreaterThanOrEqual(2);
});

test('01-04 fallback: older approval response without libraryItem disables Save and Delete until refreshed revision arrives', async ({ page }) => {
  const jobId = '00000000-0000-4000-8000-000000000042';
  const garmentJob = makeJob(jobId, 'Legacy shirt', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('review', { assetUrl: smallPngUrl, source: 'generated' }),
    modeled: makeStage('pending'),
  });
  let holdWardrobe = false;
  const heldWardrobe = deferred();
  let library = [];
  const patches = [];

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') {
      if (holdWardrobe) await heldWardrobe.promise;
      return route.fulfill({ json: library });
    }
    if (p === '/api/import/jobs' && method === 'GET') {
      if (new URL(route.request().url()).searchParams.has('ids')) return route.fulfill({ json: { jobs: [], missing: [] } });
      return route.fulfill({ json: [garmentJob] });
    }
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === `/api/import/jobs/${jobId}/stages/garment/approve` && method === 'POST') {
      holdWardrobe = true;
      library = [{
        id: `import-${jobId}`, name: 'Legacy shirt', part: 'upperbody', color: '#547286', tags: [],
        image: smallPngUrl, thumbnail: smallPngUrl, modeledImage: null, revision: 'refreshed-rev-9',
      }];
      // Omit libraryItem to simulate an older server response.
      return route.fulfill({ json: {
        ...garmentJob,
        stages: { ...garmentJob.stages, garment: makeStage('approved', { assetUrl: smallPngUrl }), modeled: makeStage('processing') },
      } });
    }
    if (p === `/api/import/wardrobe/import-${jobId}` && method === 'PATCH') {
      const body = route.request().postDataJSON();
      patches.push(body);
      library[0] = { ...library[0], ...body.changes, revision: 'patched-rev-10' };
      return route.fulfill({ json: library[0] });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('button', { name: 'Close import progress', exact: true }).click();

  await page.getByRole('button', { name: 'View Legacy shirt', exact: true }).click();
  const viewer = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  await expect(viewer.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await expect(viewer.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();

  holdWardrobe = false;
  heldWardrobe.resolve();
  await expect(viewer.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await viewer.getByRole('textbox', { name: 'Name', exact: true }).fill('Refreshed shirt');
  await viewer.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(viewer.getByText('Changes saved.', { exact: true })).toBeVisible();
  expect(patches).toHaveLength(1);
  expect(patches[0].revision).toBe('refreshed-rev-9');
});

test('01-05: delayed pre-approval wardrobe 200 cannot undo a garment or modelled approval, and 304 fast path remains intact', async ({ page }) => {
  const jobId = '00000000-0000-4000-8000-000000000051';
  const existingItem = {
    id: 'existing-1', name: 'Old coat', part: 'wholebody_up', color: '#35495a', tags: [],
    image: smallPngUrl, thumbnail: smallPngUrl, modeledImage: null, revision: 'rev-existing',
  };
  const garmentJob = makeJob(jobId, 'New sweater', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('review', { assetUrl: smallPngUrl, source: 'generated' }),
    modeled: makeStage('pending'),
  });
  let library = [existingItem];
  let etag = '"v1"';
  const staleReadStarted = deferred();
  const releaseStaleRead = deferred();
  let interceptNextGet = false;
  let notModifiedCount = 0;

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') {
      if (interceptNextGet) {
        interceptNextGet = false;
        const staleSnapshot = structuredClone(library);
        const staleEtag = etag;
        staleReadStarted.resolve();
        await releaseStaleRead.promise;
        return route.fulfill({ status: 200, headers: { ETag: staleEtag }, json: staleSnapshot });
      }
      if (route.request().headers()['if-none-match'] === etag) {
        notModifiedCount += 1;
        return route.fulfill({ status: 304 });
      }
      return route.fulfill({ status: 200, headers: { ETag: etag }, json: library });
    }
    if (p === '/api/import/jobs' && method === 'GET') {
      if (new URL(route.request().url()).searchParams.has('ids')) return route.fulfill({ json: { jobs: [], missing: [] } });
      return route.fulfill({ json: [garmentJob] });
    }
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === `/api/import/jobs/${jobId}/stages/garment/approve` && method === 'POST') {
      const created = {
        id: `import-${jobId}`, name: 'New sweater', part: 'upperbody', color: '#547286', tags: [],
        image: smallPngUrl, thumbnail: smallPngUrl, modeledImage: null, revision: 'rev-new-1',
      };
      library = [existingItem, created];
      etag = '"v2"';
      return route.fulfill({ json: {
        ...garmentJob,
        stages: { ...garmentJob.stages, garment: makeStage('approved', { assetUrl: smallPngUrl }), modeled: makeStage('review', { assetUrl: splitPngUrl }) },
        libraryItem: created,
      } });
    }
    if (p === `/api/import/jobs/${jobId}/stages/modeled/approve` && method === 'POST') {
      library = library.map((item) => item.id === `import-${jobId}` ? { ...item, modeledImage: splitPngUrl, revision: 'rev-new-2' } : item);
      etag = '"v3"';
      return route.fulfill({ json: {
        ...garmentJob, status: 'complete',
        stages: { ...garmentJob.stages, garment: makeStage('approved', { assetUrl: smallPngUrl }), modeled: makeStage('approved', { assetUrl: splitPngUrl }) },
        libraryItem: library.find((item) => item.id === `import-${jobId}`),
      } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'View Old coat', exact: true })).toBeVisible();

  // Start a focus GET before approval and hold it open.
  interceptNextGet = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await staleReadStarted.promise;

  // Approve the garment, close progress, and open the new piece with a draft edit.
  await page.getByRole('button', { name: 'Open import progress' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('button', { name: 'Close import progress', exact: true }).click();
  await page.getByRole('button', { name: 'View New sweater', exact: true }).click();
  const viewer = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  await viewer.getByRole('textbox', { name: 'Name', exact: true }).fill('Draft sweater name');

  // Release the stale pre-approval 200 response: the new item and its open draft must survive.
  releaseStaleRead.resolve();
  await page.waitForTimeout(150);
  await expect(viewer).toBeVisible();
  await expect(viewer.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Draft sweater name');
  await viewer.getByRole('button', { name: 'Discard changes', exact: true }).click();

  // Next unchanged focus uses 304 Not Modified.
  const r304 = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/import/wardrobe');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await r304).status()).toBe(304);
  expect(notModifiedCount).toBeGreaterThanOrEqual(1);

  // Now hold a pre-modeled-approval 200, approve modeled photo, release stale 200 -> modeled photo survives.
  const staleModeledStarted = deferred();
  const releaseStaleModeled = deferred();
  await page.route('**/api/import/wardrobe', async (route) => {
    const staleSnapshot = structuredClone(library);
    staleModeledStarted.resolve();
    await releaseStaleModeled.promise;
    return route.fulfill({ status: 200, headers: { ETag: '"v2"' }, json: staleSnapshot });
  }, { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await staleModeledStarted.promise;

  await page.getByRole('button', { name: 'Open import progress' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  releaseStaleModeled.resolve();
  await page.waitForTimeout(150);
  await page.getByRole('button', { name: 'View New sweater', exact: true }).click();
  await expect(page.locator('.modeled-hero-photo')).toBeVisible();
});

test('01-06: rotated modelled cutouts sample exact left and right boundary pixels at positive and negative angles', async ({ page }) => {
  // Hash mod 9 - 4: '...0007' => +4deg, '...0008' => -4deg.
  const items = [
    { id: 'import-00000000-0000-4000-8000-000000000007', name: 'Plus four coat', part: 'wholebody_up', color: '#888888', tags: [], image: splitPngUrl, thumbnail: splitPngUrl, modeledImage: smallPngUrl, revision: 'r1' },
    { id: 'import-00000000-0000-4000-8000-000000000008', name: 'Minus four coat', part: 'wholebody_up', color: '#888888', tags: [], image: splitPngUrl, thumbnail: splitPngUrl, modeledImage: smallPngUrl, revision: 'r2' },
    { id: 'unrotated-piece', name: 'Plain top', part: 'upperbody', color: '#888888', tags: [], image: splitPngUrl, thumbnail: splitPngUrl, modeledImage: null, revision: 'r3' },
  ];
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: items });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  for (const name of ['Plus four coat', 'Minus four coat', 'Plain top']) {
    await page.getByRole('button', { name: `View ${name}`, exact: true }).click();
    const viewer = page.getByRole('dialog', { name: 'Selected wardrobe item' });
    const img = viewer.locator('.viewer-art img');
    await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth)).toBe(1000);

    // Sample left of centre (source x=490, y=200 => red #cc2222) while hovering.
    await viewer.getByRole('button', { name: 'Pick from photo', exact: true }).first().click();
    await img.hover();
    const boxLeft = await img.boundingBox();
    const scale = Math.min(boxLeft.width / 1000, boxLeft.height / 1000);
    const ox = (boxLeft.width - 1000 * scale) / 2;
    const oy = (boxLeft.height - 1000 * scale) / 2;
    await page.mouse.click(boxLeft.x + ox + 490 * scale, boxLeft.y + oy + 200 * scale);
    await expect(viewer.getByLabel('Choose primary colour')).toHaveValue('#cc2222');

    // Sample right of centre (source x=510, y=200 => blue #2244cc) while hovering.
    await viewer.getByRole('button', { name: 'Pick from photo', exact: true }).first().click();
    await img.hover();
    const boxRight = await img.boundingBox();
    const scaleR = Math.min(boxRight.width / 1000, boxRight.height / 1000);
    const oxR = (boxRight.width - 1000 * scaleR) / 2;
    const oyR = (boxRight.height - 1000 * scaleR) / 2;
    await page.mouse.click(boxRight.x + oxR + 510 * scaleR, boxRight.y + oyR + 200 * scaleR);
    await expect(viewer.getByLabel('Choose primary colour')).toHaveValue('#2244cc');

    await viewer.getByRole('button', { name: 'Discard changes', exact: true }).click();
  }
});

test('01-08: opening garments with null or missing colour stays clean, preserves null on rename, and saves explicit colour choices', async ({ page }) => {
  const items = [
    { id: 'null-col', name: 'Uncoloured shirt', part: 'upperbody', color: null, tags: [], image: smallPngUrl, thumbnail: smallPngUrl, revision: 'r1' },
    { id: 'missing-col', name: 'Legacy trousers', part: 'lowerbody', tags: [], image: smallPngUrl, thumbnail: smallPngUrl, revision: 'r2' },
  ];
  const patches = [];
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: items });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    const match = p.match(/^\/api\/import\/wardrobe\/([^/]+)$/);
    if (match && route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON();
      patches.push({ id: match[1], ...body });
      const item = items.find((entry) => entry.id === match[1]);
      Object.assign(item, body.changes, { revision: `${item.revision}-next` });
      return route.fulfill({ json: item });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  for (const name of ['Uncoloured shirt', 'Legacy trousers']) {
    await page.getByRole('button', { name: `View ${name}`, exact: true }).click();
    const viewer = page.getByRole('dialog', { name: 'Selected wardrobe item' });
    await expect(viewer.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
    await expect(viewer.getByRole('button', { name: 'Wore this today', exact: true })).toBeEnabled();
    await viewer.getByRole('button', { name: 'Close viewer', exact: true }).click();
    await expect(viewer).toHaveCount(0);
  }

  // Rename preserves null colour instead of writing #9a9286.
  await page.getByRole('button', { name: 'View Uncoloured shirt', exact: true }).click();
  const viewer = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  await viewer.getByRole('textbox', { name: 'Name', exact: true }).fill('Natural shirt');
  await viewer.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(viewer.getByText('Changes saved.', { exact: true })).toBeVisible();
  expect(patches[0].changes.color).toBeNull();

  // Explicit colour selection marks dirty and saves chosen colour.
  await viewer.getByLabel('Choose primary colour').fill('#224466');
  await expect(viewer.getByRole('button', { name: 'Discard changes', exact: true })).toBeVisible();
  await viewer.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(viewer.getByText('Changes saved.', { exact: true })).toBeVisible();
  expect(patches[1].changes.color).toBe('#224466');
});

test('01-26: dropping a garment after config turns ready sends exactly one import without reopening chooser, while unconfigured stays blocked', async ({ page }) => {
  let configReady = false;
  const postCalls = [];
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/jobs' && method === 'GET') return route.fulfill({ json: [] });
    if (p === '/api/import/config') {
      return route.fulfill({ json: {
        ready: configReady, hasApiKey: true, hasModelReference: configReady, canSetDefaultReference: true,
        modelReferences: configReady ? [{ id: 'default', label: 'Default', imageUrl: smallPngUrl, editable: true }] : [],
      } });
    }
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/jobs' && method === 'POST') {
      postCalls.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { jobs: [makeJob('job-after-ref', 'Dropped coat', {
        crop: makeStage('review', { assetUrl: smallPngUrl }), garment: makeStage('pending'), modeled: makeStage('pending'),
      })] } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  // While genuinely unconfigured, dropping a file opens setup warning and makes no import POST.
  await dropImageOnWindow(page, 'blocked.png', smallPngBuf);
  await expect(page.getByRole('heading', { name: 'Imports aren’t available yet' })).toBeVisible();
  expect(postCalls).toHaveLength(0);
  await page.getByRole('button', { name: 'Close import progress', exact: true }).click();

  // Config becomes ready (e.g. first reference added); dropping one image immediately uploads once.
  configReady = true;
  await dropImageOnWindow(page, 'dropped-coat.png', smallPngBuf);
  await expect(page.getByRole('heading', { name: '1 ready for review' })).toBeVisible();
  expect(postCalls).toHaveLength(1);
});

test('02-03: delayed initial queue GET reconciles with upload success, upload failure, and earlier modelled-photo POST without hiding jobs', async ({ page }) => {
  const existingReview = makeJob('existing-review-1', 'Saved trench', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('review', { assetUrl: smallPngUrl, source: 'generated' }),
    modeled: makeStage('pending'),
  });
  const piece = {
    id: 'coat-1', name: 'Wool coat', part: 'wholebody_up', color: '#35495a', tags: [],
    image: smallPngUrl, thumbnail: smallPngUrl, modeledImage: smallPngUrl, revision: 'r1',
  };
  const initialGetStarted = deferred();
  const releaseInitialGet = deferred();
  let uploadCount = 0;

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [piece] });
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/jobs' && method === 'GET') {
      initialGetStarted.resolve();
      await releaseInitialGet.promise;
      return route.fulfill({ json: [existingReview] });
    }
    if (p === '/api/import/jobs' && method === 'POST') {
      uploadCount += 1;
      if (uploadCount === 1) return route.fulfill({ status: 500, json: { error: 'Upload failed' } });
      return route.fulfill({ status: 202, json: { jobs: [makeJob('uploaded-job-2', 'Uploaded knit', {
        crop: makeStage('review', { assetUrl: smallPngUrl }), garment: makeStage('pending'), modeled: makeStage('pending'),
      })] } });
    }
    if (p === '/api/import/wardrobe/coat-1/modeled' && method === 'POST') {
      return route.fulfill({ json: makeJob('modeled-early-1', 'Wool coat', {
        crop: makeStage('approved', { assetUrl: smallPngUrl }),
        garment: makeStage('approved', { assetUrl: smallPngUrl }),
        modeled: makeStage('ready'),
      }, { modeledReplacement: true }) });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await initialGetStarted.promise;

  // Before the initial GET finishes: trigger an earlier modelled POST, a failed upload, and a successful upload.
  await page.getByRole('button', { name: 'View Wool coat', exact: true }).click();
  await page.getByRole('button', { name: 'Update modelled photo', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Create a modelled photo' })).toBeVisible();

  await dropImageOnWindow(page, 'fail.png', smallPngBuf);
  await expect(page.getByRole('alert')).toContainText('Upload failed');
  await dropImageOnWindow(page, 'ok.png', smallPngBuf);
  await expect(page.getByRole('heading', { name: 'Uploaded knit', exact: true })).toBeVisible();

  // Release the delayed initial GET: all three jobs (existing review, modelled job, uploaded job) remain accessible.
  releaseInitialGet.resolve();
  await expect(page.getByRole('heading', { name: 'Saved trench', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Wool coat', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Uploaded knit', exact: true })).toBeVisible();
});

test('02-04: initial queue GET error is exposed with Retry that loads saved reviews without repeating paid imports', async ({ page }) => {
  let failQueue = true;
  let getAttempts = 0;
  let postAttempts = 0;
  const savedReview = makeJob('saved-review-1', 'Blue cardigan', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('review', { assetUrl: smallPngUrl, source: 'generated' }),
    modeled: makeStage('pending'),
  });

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/jobs' && method === 'GET') {
      getAttempts += 1;
      if (failQueue) return route.fulfill({ status: 500, json: { error: 'Saved queue temporarily unavailable.' } });
      return route.fulfill({ json: [savedReview] });
    }
    if (p === '/api/import/jobs' && method === 'POST') { postAttempts += 1; return route.fulfill({ status: 500, json: {} }); }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress' }).click();
  await expect(page.getByRole('alert')).toContainText('Saved queue temporarily unavailable');
  const attemptsBeforeRetry = getAttempts;
  failQueue = false;
  await page.getByRole('button', { name: 'Retry loading queue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Blue cardigan', exact: true })).toBeVisible();
  expect(getAttempts).toBe(attemptsBeforeRetry + 1);
  expect(postAttempts).toBe(0);
});

test('02-10 & ex02-02: manual crop blocks card Retry while open and preserves crop when upload is refused during concurrent upload', async ({ page }) => {
  const failedJob = makeJob('failed-modeled-1', 'Camel blazer', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('approved', { assetUrl: smallPngUrl }),
    modeled: makeStage('failed', { error: 'Generation failed', generationPrompt: 'prompt text' }),
  });
  let regenerations = 0;
  let modeledUploads = 0;
  const extraUploadStarted = deferred();
  const releaseExtraUpload = deferred();

  await page.addInitScript(() => {
    localStorage.setItem('wardrobe:welcome:v1', 'complete');
    // Allow tests to pause canvas.toBlob during manual crop encoding.
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    window.__delayToBlob = false;
    window.__releaseToBlob = null;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      if (window.__delayToBlob) {
        window.__delayToBlob = false;
        window.__toBlobStarted?.();
        new Promise((r) => { window.__releaseToBlob = r; }).then(() => origToBlob.apply(this, args));
        return;
      }
      return origToBlob.apply(this, args);
    };
  });
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/jobs' && method === 'GET') return route.fulfill({ json: [failedJob] });
    if (p === '/api/import/jobs' && method === 'POST') {
      extraUploadStarted.resolve();
      await releaseExtraUpload.promise;
      return route.fulfill({ status: 202, json: { jobs: [makeJob('extra-job-2', 'Extra piece', {
        crop: makeStage('review', { assetUrl: smallPngUrl }), garment: makeStage('pending'), modeled: makeStage('pending'),
      })] } });
    }
    if (p === `/api/import/jobs/${failedJob.id}/stages/modeled/regenerate` && method === 'POST') {
      regenerations += 1;
      return route.fulfill({ status: 202, json: failedJob });
    }
    if (p === `/api/import/jobs/${failedJob.id}/stages/modeled/upload` && method === 'POST') {
      modeledUploads += 1;
      return route.fulfill({ json: {
        ...failedJob,
        stages: { ...failedJob.stages, modeled: makeStage('review', { assetUrl: smallPngUrl, source: 'uploaded' }) },
      } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress' }).click();
  const dialog = page.getByRole('dialog');

  // ex02-02: choose a manual photo -> BOTH ReviewEditor Try again AND queue card Retry are disabled.
  await dialog.locator('.manual-photo-upload input[type=file]').setInputFiles({ name: 'manual.png', mimeType: 'image/png', buffer: cropPhotoBuf });
  await expect(dialog.getByText('Frame your modelled photo')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Try again', exact: true })).toBeDisabled();
  await expect(dialog.locator('.import-card__retry')).toBeDisabled();
  expect(regenerations).toBe(0);

  // Cancelling crop re-enables both retry buttons.
  await dialog.getByRole('button', { name: 'Cancel crop', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Try again', exact: true })).toBeEnabled();
  await expect(dialog.locator('.import-card__retry')).toBeEnabled();

  // 02-10: prepare crop again, pause encoding, start another upload -> refusal keeps crop open for retry.
  await dialog.locator('.manual-photo-upload input[type=file]').setInputFiles({ name: 'manual.png', mimeType: 'image/png', buffer: cropPhotoBuf });
  await expect(dialog.getByRole('button', { name: 'Upload for review', exact: true })).toBeEnabled();
  await page.evaluate(() => {
    window.__delayToBlob = true;
    window.__toBlobDone = new Promise((r) => { window.__toBlobStarted = r; });
  });
  await dialog.getByRole('button', { name: 'Upload for review', exact: true }).click();
  await page.evaluate(() => window.__toBlobDone);

  // Start another upload while encoding is paused.
  await dropImageOnWindow(page, 'another.png', smallPngBuf);
  await extraUploadStarted.promise;

  // Release crop encoding while the other upload is active: uploadModeled refuses and keeps crop open!
  await page.evaluate(() => window.__releaseToBlob());
  await expect(dialog.getByRole('alert')).toContainText('Another import action is in progress');
  await expect(dialog.getByText('Frame your modelled photo')).toBeVisible();
  expect(modeledUploads).toBe(0);

  // Finish the concurrent upload, select the failed job if needed, and retry Upload for review -> succeeds once.
  releaseExtraUpload.resolve();
  await expect(dialog.getByRole('heading', { name: 'Extra piece', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Upload for review', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Upload for review', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  expect(modeledUploads).toBe(1);
});

test('02-11: batch with two undetected photos keeps per-photo Retry with Sol options and retrying one preserves the other', async ({ page }) => {
  const posts = [];
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/jobs' && method === 'GET') return route.fulfill({ json: [] });
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/jobs' && method === 'POST') {
      const body = route.request().postDataJSON();
      posts.push(body);
      if (body.detectionModel === 'sol') {
        return route.fulfill({ status: 202, json: { jobs: [makeJob('sol-found-1', body.metadata.name, {
          crop: makeStage('review', { assetUrl: smallPngUrl }), garment: makeStage('pending'), modeled: makeStage('pending'),
        })] } });
      }
      return route.fulfill({ status: 200, json: { jobs: [], noClothingDetected: true } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.locator('input[type=file][aria-label="Choose wardrobe images"]').setInputFiles([
    { name: 'first-miss.jpg', mimeType: 'image/jpeg', buffer: smallJpegBuf },
    { name: 'second-miss.jpg', mimeType: 'image/jpeg', buffer: smallJpegBuf },
  ]);

  const dialog = page.getByRole('dialog');
  const firstEntry = dialog.locator('[data-undetected-name="first-miss.jpg"]');
  const secondEntry = dialog.locator('[data-undetected-name="second-miss.jpg"]');
  await expect(firstEntry).toBeVisible();
  await expect(secondEntry).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts.every((p) => !p.detectionModel)).toBe(true);

  // Retry the FIRST undetected photo with Sol -> creates a job and leaves the SECOND undetected entry intact.
  await firstEntry.getByRole('button', { name: 'Retry with Sol', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'first-miss', exact: true })).toBeVisible();
  await expect(firstEntry).toHaveCount(0);
  await expect(secondEntry).toBeVisible();
  expect(posts).toHaveLength(3);
  expect(posts[2].detectionModel).toBe('sol');
  expect(posts[2].metadata.name).toBe('first-miss');

  // Dismissing the second entry removes it without making any paid POST.
  await secondEntry.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(secondEntry).toHaveCount(0);
  expect(posts).toHaveLength(3);
});

test('23-15: unreadable or incomplete 200 on modelled import approval does not remove the job and refreshes instead', async ({ page }) => {
  const jobId = '00000000-0000-4000-8000-000000000099';
  const reviewJob = makeJob(jobId, 'Denim jacket', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('approved', { assetUrl: smallPngUrl }),
    modeled: makeStage('review', { assetUrl: smallPngUrl }),
  });
  let pollRefreshCount = 0;

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/jobs' && url.searchParams.has('ids')) {
      pollRefreshCount += 1;
      return route.fulfill({ json: { jobs: [reviewJob], missing: [] } });
    }
    if (p === '/api/import/jobs') return route.fulfill({ json: [reviewJob] });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress' }).click();
  const dialog = page.getByRole('dialog');

  for (const badReply of [
    { status: 200, contentType: 'text/html', body: '<html>Login</html>' },
    { status: 200, contentType: 'application/json', body: '{"id":' },
    { status: 200, contentType: 'application/json', body: '{}' },
  ]) {
    const beforePolls = pollRefreshCount;
    await page.route(`**/api/import/jobs/${jobId}/stages/modeled/approve`, (route) => route.fulfill(badReply), { times: 1 });
    await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('could not be read');
    await expect(dialog.getByRole('heading', { name: 'Denim jacket', exact: true })).toBeVisible();
    await expect.poll(() => pollRefreshCount).toBeGreaterThan(beforePolls);
  }
});

import { test, expect } from '@playwright/test';
import sharp from 'sharp';

const solidPng = (width, height, color) =>
  sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer();

// 300x300 transparent canvas with a centered 80x80 crimson square so corners are well beyond the 18px sample radius.
const transparentCenterPng = () =>
  sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300">'
    + '<rect x="110" y="110" width="80" height="80" fill="#aa3344"/>'
    + '</svg>',
  )).png().toBuffer();

const smallPngUrl = `data:image/png;base64,${(await solidPng(128, 128, '#547286')).toString('base64')}`;
const refJpegBuf = await sharp({ create: { width: 640, height: 640, channels: 3, background: '#7a5a44' } }).jpeg({ quality: 90 }).toBuffer();
const samplePngUrl = `data:image/png;base64,${(await transparentCenterPng()).toString('base64')}`;

const readyConfig = {
  ready: true,
  hasApiKey: true,
  hasModelReference: true,
  canSetDefaultReference: true,
  modelReferences: [{ id: 'default', label: 'Default', imageUrl: smallPngUrl, editable: true }],
};

const makeStage = (status, extra = {}) => ({
  status, decision: null, attempts: status === 'pending' ? 0 : 1, assetUrl: null, error: null, prompt: null, ...extra,
});

const makeImportJob = (id, name, stages, extra = {}) => ({
  id,
  status: 'active',
  canUseOriginal: false,
  createdAt: '2026-10-22T10:00:00.000Z',
  updatedAt: '2026-10-22T10:00:00.000Z',
  metadata: { name, part: 'upperbody', color: '#547286', secondaryColor: null, tags: ['cotton'] },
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

test('01-07: colour picker shows transparent-click guidance immediately, clears on cancel/Escape, and shows success on valid pick', async ({ page }) => {
  const item = {
    id: 'piece-sample', name: 'Crimson scarf', part: 'accessories_up', color: '#547286', tags: [],
    image: samplePngUrl, thumbnail: samplePngUrl, revision: 'rev-1',
  };
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [item] });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [], garmentWears: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'View Crimson scarf', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  const help = dialog.locator('.color-help');
  const artwork = dialog.locator('.viewer-art img');
  await expect.poll(() => artwork.evaluate((img) => img.complete && img.naturalWidth)).toBe(300);

  const pickPrimary = dialog.locator('.color-slot').first().getByRole('button', { name: 'Pick from photo', exact: true });
  await pickPrimary.click();
  await expect(help).toHaveText('Select a point on the garment photo to pick the primary colour.');
  await expect.poll(() => artwork.evaluate((img) => img.complete && img.currentSrc === img.src)).toBe(true);

  // Transparent corner click immediately shows retry guidance while sampling stays active.
  await artwork.scrollIntoViewIfNeeded();
  const box = await artwork.boundingBox();
  const cornerX = Math.max(8, Math.round((box.width - Math.min(box.width, box.height)) / 2 + 12));
  await artwork.click({ position: { x: cornerX, y: 12 } });
  await expect(help).toHaveText('Choose a point on the garment itself.');
  await expect(dialog.locator('.color-slot').first().getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();

  // Cancelling clears the stale error immediately instead of revealing it after cancel.
  await dialog.locator('.color-slot').first().getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(help).toHaveText('Choose a swatch or pick a colour from the garment photo.');

  // Escape also cancels sampling and clears active error feedback without closing the viewer.
  await pickPrimary.click();
  await artwork.click({ position: { x: cornerX, y: 12 } });
  await expect(help).toHaveText('Choose a point on the garment itself.');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(help).toHaveText('Choose a swatch or pick a colour from the garment photo.');

  // Valid click on the opaque centre updates the colour and shows the success message.
  await pickPrimary.click();
  await artwork.click({ position: { x: Math.round(box.width / 2), y: Math.round(box.height / 2) } });
  await expect(help).toHaveText('Updated the primary colour.');
  await expect(dialog.getByLabel('Choose primary colour')).toHaveValue('#aa3344');
});

test('01-09: garment laundry refresh button stays enabled on wardrobe read failure and re-enables laundry after recovery', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-22T12:00:00Z'));
  const items = [
    { id: 'shirt-1', name: 'Oxford shirt', part: 'upperbody', color: '#547286', tags: [], availability: 'ready', image: smallPngUrl, thumbnail: smallPngUrl, revision: 'rev-1' },
  ];
  let garmentWears = [];
  let failWardrobe = false;
  let availabilityPosts = 0;

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') {
      if (failWardrobe) return route.fulfill({ status: 503, json: { error: 'Wardrobe temporarily unavailable.' } });
      return route.fulfill({ json: items });
    }
    if (p === '/api/import/wardrobe/availability' && method === 'POST') {
      availabilityPosts += 1;
      items[0] = { ...items[0], availability: 'laundry', revision: 'rev-2' };
      return route.fulfill({ json: [items[0]] });
    }
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [], garmentWears } });
    if (p === '/api/outfits/garment-wears' && method === 'POST') {
      const body = route.request().postDataJSON();
      const event = { id: body.requestId, date: body.date, garmentIds: body.garmentIds, createdAt: '2026-10-22T12:00:00Z' };
      garmentWears = [event];
      return route.fulfill({ json: { event, garmentWears } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'View Oxford shirt', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  await dialog.getByRole('button', { name: 'Wore this today', exact: true }).click();

  const laundry = dialog.locator('.worn-laundry');
  await laundry.locator('summary').click();
  await expect(laundry.getByRole('checkbox', { name: 'Oxford shirt' })).toBeEnabled();

  // Trigger a failed wardrobe refresh while the laundry panel is open.
  failWardrobe = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const refreshInLaundry = laundry.getByRole('button', { name: 'Refresh wardrobe', exact: true });
  await expect(refreshInLaundry).toBeVisible();
  await expect(refreshInLaundry).toBeEnabled();
  await expect(laundry.getByRole('checkbox', { name: 'Oxford shirt' })).toBeDisabled();
  await expect(laundry.getByRole('button', { name: 'Send selected to laundry', exact: true })).toBeDisabled();

  // Making the garment dirty keeps writes blocked even after wardrobe refreshes.
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Oxford shirt edited');
  await expect(refreshInLaundry).toBeEnabled();
  failWardrobe = false;
  await refreshInLaundry.click();
  await expect(refreshInLaundry).toHaveCount(0);
  await expect(laundry.getByRole('checkbox', { name: 'Oxford shirt' })).toBeDisabled();

  // Restoring the clean name re-enables laundry controls and permits sending to laundry.
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Oxford shirt');
  await expect(laundry.getByRole('checkbox', { name: 'Oxford shirt' })).toBeEnabled();
  await laundry.getByRole('checkbox', { name: 'Oxford shirt' }).check();
  await laundry.getByRole('button', { name: 'Send selected to laundry', exact: true }).click();
  await expect(laundry.getByRole('status')).toHaveText('1 piece sent to laundry.');
  expect(availabilityPosts).toBe(1);
});

test('02-12: CopyPrompt clears Copied when a subsequent copy fails and reveals the manual fallback', async ({ page }) => {
  const failedJob = makeImportJob('job-copy', 'Wool coat', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('approved', { assetUrl: smallPngUrl }),
    modeled: makeStage('failed', { error: 'Generation failed.', generationPrompt: 'Studio photo of wool coat on model' }),
  });

  await page.addInitScript(() => {
    localStorage.setItem('wardrobe:welcome:v1', 'complete');
    let calls = 0;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          calls += 1;
          if (calls === 1) return;
          throw new DOMException('Denied', 'NotAllowedError');
        },
      },
    });
  });
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/jobs') return route.fulfill({ json: [failedJob] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const copyButton = dialog.locator('.import-card__actions').getByRole('button', { name: 'Copy prompt', exact: true });
  await copyButton.click();
  await expect(dialog.locator('.import-card__actions').getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(dialog.locator('.manual-photo-copy textarea')).toHaveCount(0);

  // Second click fails: must not remain labelled Copied and must show the manual fallback textarea.
  await dialog.locator('.import-card__actions').getByRole('button', { name: 'Copied', exact: true }).click();
  await expect(dialog.locator('.import-card__actions').getByRole('button', { name: 'Copy prompt', exact: true })).toBeVisible();
  await expect(dialog.locator('.import-card__actions').getByRole('button', { name: 'Copied', exact: true })).toHaveCount(0);
  await expect(dialog.locator('.manual-photo-copy textarea')).toHaveValue('Studio photo of wool coat on model');
});

test('04-01: processing import dot and reference photo save spinner stop animating under reduced motion', async ({ page }) => {
  const processingJob = makeImportJob('job-proc', 'Silk shirt', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('processing'),
    modeled: makeStage('pending'),
  });
  const saveStarted = deferred();
  const releaseSave = deferred();

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/jobs') return route.fulfill({ json: [processingJob] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (p === '/api/import/model-references/default' && method === 'PUT') {
      saveStarted.resolve();
      await releaseSave.promise;
      return route.fulfill({ json: readyConfig });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress', exact: true }).click();
  const statusDot = page.locator('.import-card__detail--status[data-tone="processing"]');
  await expect(statusDot).toBeVisible();

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(await statusDot.evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe('import-pulse');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await statusDot.evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe('none');

  await page.getByRole('button', { name: 'Close import progress', exact: true }).click();
  await page.getByRole('button', { name: 'Setup & guide', exact: true }).click();
  const setupDialog = page.getByRole('dialog');
  const chooser = page.waitForEvent('filechooser');
  await setupDialog.getByRole('button', { name: 'Replace Default reference', exact: true }).click();
  await (await chooser).setFiles({ name: 'ref.jpg', mimeType: 'image/jpeg', buffer: refJpegBuf });
  await setupDialog.getByRole('button', { name: 'Replace photo', exact: true }).click();
  await saveStarted.promise;

  const spinner = setupDialog.locator('.reference-photos__spinner');
  await expect(spinner).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(await spinner.evaluate((el) => getComputedStyle(el).animationName)).toBe('reference-photos-spin');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await spinner.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');

  releaseSave.resolve();
  await expect(spinner).toHaveCount(0);
});

test('04-03: opening Outfits does not alter the Wardrobe laundry panel spacing', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-22T12:00:00Z'));
  const items = [
    { id: 'knit-1', name: 'Merino knit', part: 'upperbody', color: '#547286', tags: [], availability: 'ready', image: smallPngUrl, thumbnail: smallPngUrl, revision: 'rev-1' },
    { id: 'knit-2', name: 'Wool trousers', part: 'lowerbody', color: '#333333', tags: [], availability: 'ready', image: smallPngUrl, thumbnail: smallPngUrl, revision: 'rev-2' },
  ];
  const outfit = {
    id: 'look-1', name: 'Everyday knit', status: 'accepted', occasion: ['casual'], reason: 'Easy layers.',
    garmentIds: ['knit-2'], image: smallPngUrl,
    wearHistory: [{ id: 'wear-1', date: '2026-10-22', garmentIds: ['knit-2'], createdAt: '2026-10-22T11:00:00Z' }],
  };
  let garmentWears = [];

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (p === '/api/import/wardrobe') return route.fulfill({ json: items });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [outfit], plans: [], plansRevision: 'p1', garmentWears } });
    if (p.endsWith('/accessories')) return route.fulfill({ json: { hasApiKey: false } });
    if (p === '/api/outfits/garment-wears' && method === 'POST') {
      const body = route.request().postDataJSON();
      const event = { id: body.requestId, date: body.date, garmentIds: body.garmentIds, createdAt: '2026-10-22T12:00:00Z' };
      garmentWears = [event];
      return route.fulfill({ json: { event, garmentWears } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'View Merino knit', exact: true }).click();
  const viewerDialog = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  await viewerDialog.getByRole('button', { name: 'Wore this today', exact: true }).click();
  const wardrobeLaundry = viewerDialog.locator('.garment-wear-controls .worn-laundry');
  await expect(wardrobeLaundry).toBeVisible();
  const before = await wardrobeLaundry.evaluate((el) => {
    const style = getComputedStyle(el);
    return { top: style.marginBlockStart, bottom: style.marginBlockEnd };
  });
  expect(before).toEqual({ top: '12px', bottom: '12px' });

  // Visit Outfits (loads outfit-view.css lazily) and verify its scoped 16px margin works.
  await viewerDialog.getByRole('button', { name: 'Close viewer', exact: true }).click();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Outfits', exact: true }).click();
  await page.getByRole('button', { name: 'View Everyday knit', exact: true }).click();
  const outfitLaundry = page.locator('.outfit-activity .outfit-laundry');
  await expect(outfitLaundry).toBeVisible();
  const outfitMargins = await outfitLaundry.evaluate((el) => {
    const style = getComputedStyle(el);
    return { top: style.marginBlockStart, bottom: style.marginBlockEnd };
  });
  expect(outfitMargins).toEqual({ top: '16px', bottom: '16px' });

  // Return to Wardrobe and log wear on knit-1 again via bulk panel: laundry panel keeps its 12px spacing unchanged.
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Wardrobe', exact: true }).click();
  await page.getByRole('button', { name: 'Log wear', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select all shown for wear logging' }).check();
  await page.getByRole('button', { name: 'Log another date or edit Wardrobe entries', exact: true }).or(page.locator('.garment-wear-controls summary')).first().click();
  await page.getByLabel('Date worn').fill('2026-10-21');
  await page.getByRole('button', { name: 'Log wear', exact: true }).last().click();
  const afterLaundry = page.locator('.garment-wear-controls .worn-laundry');
  await expect(afterLaundry).toBeVisible();
  const after = await afterLaundry.evaluate((el) => {
    const style = getComputedStyle(el);
    return { top: style.marginBlockStart, bottom: style.marginBlockEnd };
  });
  expect(after).toEqual(before);
});

test('04-04 & 04-46: import delete hover shows accent-soft and import fields use 16px from 580px to 700px', async ({ page }) => {
  const garmentJob = makeImportJob('job-review', 'Denim overshirt', {
    crop: makeStage('approved', { assetUrl: smallPngUrl }),
    garment: makeStage('review', { assetUrl: smallPngUrl }),
    modeled: makeStage('pending'),
  });

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/jobs') return route.fulfill({ json: [garmentJob] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress', exact: true }).click();
  const dialog = page.getByRole('dialog');

  // 04-04: pointer hover on .import-card__delete gets var(--accent-soft) (rgb(244, 233, 229)).
  const deleteButton = dialog.locator('.import-card__delete');
  await expect(deleteButton).toBeVisible();
  await deleteButton.hover();
  expect(await deleteButton.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(244, 233, 229)');

  // 04-46: compare URL, Name, Category, Details and Notes font sizes at 580px, 640px and 701px.
  const readSizes = () => dialog.evaluate((root) => {
    const get = (selector) => getComputedStyle(root.querySelector(selector)).fontSize;
    const colorInput = root.querySelector('input[type="color"]');
    return {
      url: get('#import-website-url'),
      name: get('#name-job-review'),
      category: get('#part-job-review'),
      details: get('#tags-job-review'),
      notes: get('#regenerate-job-review-garment'),
      colorWidth: colorInput ? getComputedStyle(colorInput).width : null,
    };
  });

  for (const [width, expectedFontSize] of [[580, '16px'], [640, '16px'], [701, '14px']]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await readSizes()).toEqual({
      url: expectedFontSize,
      name: expectedFontSize,
      category: expectedFontSize,
      details: expectedFontSize,
      notes: expectedFontSize,
      colorWidth: '44px',
    });
  }
});

test('04-10: outfit correction action row keeps its 10px spacing below the notes textarea', async ({ page }) => {
  const items = [
    { id: 'top-1', name: 'Linen shirt', part: 'upperbody', color: '#547286', tags: [], image: smallPngUrl, thumbnail: smallPngUrl, revision: 'r1' },
    { id: 'bottom-1', name: 'Wool trousers', part: 'lowerbody', color: '#333333', tags: [], image: smallPngUrl, thumbnail: smallPngUrl, revision: 'r2' },
  ];
  const job = {
    id: 'outfit-job-1',
    status: 'review',
    count: 2,
    createdAt: '2026-10-22T10:00:00.000Z',
    updatedAt: '2026-10-22T10:00:00.000Z',
    outfits: [
      {
        id: 'o-failed', name: 'Failed look', status: 'failed', error: 'Image failed.',
        occasion: ['casual'], reason: 'Clean lines.', garmentIds: ['top-1', 'bottom-1'],
        generationPrompt: 'Full body look prompt',
      },
      {
        id: 'o-review', name: 'Ready look', status: 'review', image: smallPngUrl,
        occasion: ['casual'], reason: 'Easy palette.', garmentIds: ['top-1', 'bottom-1'],
      },
    ],
  };

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: items });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [job] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [], plans: [], plansRevision: 'p1' } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/outfits');
  await page.getByRole('button', { name: /2 outfit ideas/ }).click();
  const dialog = page.getByRole('dialog');

  for (const label of [/1\. Failed look/, /2\. Ready look/]) {
    await dialog.getByRole('button', { name: label }).click();
    const metrics = await dialog.locator('.outfit-correction').evaluate((el) => {
      const row = el.querySelector(':scope > .outfit-action-row');
      const textarea = el.querySelector('textarea');
      return {
        marginTop: getComputedStyle(row).marginTop,
        gapPx: Math.round(row.getBoundingClientRect().top - textarea.getBoundingClientRect().bottom),
      };
    });
    expect(metrics.marginTop).toBe('10px');
    expect(metrics.gapPx).toBeGreaterThanOrEqual(10);
  }
});

test('04-43: WebKit disclosure marker rule matches nested wear-controls and rediscovery summaries', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-22T12:00:00Z'));
  const items = [
    { id: 'shirt-1', name: 'Oxford shirt', part: 'upperbody', color: '#547286', tags: [], availability: 'ready', image: smallPngUrl, thumbnail: smallPngUrl, revision: 'rev-1' },
  ];
  const outfit = {
    id: 'look-old', name: 'Old favourite', status: 'accepted', occasion: ['casual'], reason: 'Classic.',
    garmentIds: ['shirt-1'], image: smallPngUrl,
    wearHistory: [{ id: 'w1', date: '2026-01-15', garmentIds: ['shirt-1'], createdAt: '2026-01-15T12:00:00Z' }],
  };

  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: items });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/import/config' || p === '/api/outfits/config') return route.fulfill({ json: readyConfig });
    if (p === '/api/outfits/discovery/config') return route.fulfill({ json: { ready: false, enabled: false } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [] } });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [outfit], plans: [], plansRevision: 'p1', garmentWears: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'View Oxford shirt', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Selected wardrobe item' });
  await expect(dialog.locator('.garment-wear-controls > details > summary')).toBeVisible();
  await expect(dialog.locator('.garment-rediscovery > details > summary')).toBeVisible();

  const matched = await dialog.evaluate((root) => {
    const markerSelectors = [];
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules || []) {
        if (rule.selectorText?.includes('::-webkit-details-marker')) {
          markerSelectors.push(rule.selectorText.replace(/::-webkit-details-marker/g, ''));
        }
      }
    }
    const wearSummary = root.querySelector('.garment-wear-controls > details > summary');
    const rediscoverySummary = root.querySelector('.garment-rediscovery > details > summary');
    return {
      ruleCount: markerSelectors.length,
      wearMatches: markerSelectors.some((selector) => wearSummary.matches(selector)),
      rediscoveryMatches: markerSelectors.some((selector) => rediscoverySummary.matches(selector)),
    };
  });

  expect(matched.ruleCount).toBeGreaterThanOrEqual(1);
  expect({ wearMatches: matched.wearMatches, rediscoveryMatches: matched.rediscoveryMatches }).toEqual({
    wearMatches: true,
    rediscoveryMatches: true,
  });
});

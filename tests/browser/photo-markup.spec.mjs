import { test, expect } from '@playwright/test';
import sharp from 'sharp';
import { finish, healthOf } from './browser-health.mjs';
import { importJob, importRoutes, openImportReview, openOutfitReview, stage } from './review-fixtures.mjs';

const svg = (w, h, fill) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#c9c4bb"/><rect x="${w * .35}" y="${h * .2}" width="${w * .3}" height="${h * .6}" fill="${fill}"/></svg>`);
const toUrl = async (w, h, fill) => `data:image/png;base64,${(await sharp(svg(w, h, fill)).png().toBuffer()).toString('base64')}`;
const square = await toUrl(1024, 1024, '#2f5d8a');
const replaced = await toUrl(1024, 1024, '#7a3b2e');
const wide = await toUrl(1536, 1024, '#2f5d8a');
const wideAsset = '/api/import/assets/00000000-0000-4000-8000-000000000001/modeled-1.png';
const pngBytes = url => Buffer.from(url.split(',')[1], 'base64');

const marker = page => page.getByRole('dialog', { name: 'Mark what to change', exact: true });
async function draw(page) {
  const surface = marker(page).locator('canvas');
  await expect(surface).toBeVisible();
  const box = await surface.boundingBox();
  const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
  const path = [[.5, .3], [.6, .4], [.6, .6], [.5, .7], [.4, .6], [.4, .4]];
  if (test.info().project.name === 'mobile') {
    // A real touch sequence, so a browser scroll gesture would cancel the stroke.
    const touch = await page.context().newCDPSession(page);
    const send = (type, points) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })) });
    await send('touchStart', [at(.4, .4)]);
    for (const [x, y] of path) await send('touchMove', [at(x, y)]);
    await send('touchEnd', []);
    await touch.detach();
    return;
  }
  await page.mouse.move(...at(.4, .4));
  await page.mouse.down();
  for (const [x, y] of path) await page.mouse.move(...at(x, y), { steps: 3 });
  await page.mouse.up();
}
async function surfaceFits(page) {
  const surface = await marker(page).locator('canvas').boundingBox();
  const viewport = page.viewportSize();
  const done = await marker(page).getByRole('button', { name: 'Done', exact: true }).boundingBox();
  expect(surface.x).toBeGreaterThanOrEqual(0);
  expect(surface.x + surface.width).toBeLessThanOrEqual(viewport.width);
  expect(surface.y + surface.height).toBeLessThanOrEqual(done.y);
  expect(done.y + done.height).toBeLessThanOrEqual(viewport.height);
}

async function marksMatch(dataUrl, width, height) {
  expect(dataUrl).toMatch(/^data:image\/png;base64,/);
  const bytes = Buffer.from(dataUrl.split(',')[1], 'base64');
  const metadata = await sharp(bytes).metadata();
  expect([metadata.width, metadata.height, metadata.hasAlpha]).toEqual([width, height, true]);
  const { data } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  let visible = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 128) visible++;
  expect(visible).toBeGreaterThan(50);
  expect(data[3]).toBe(0);
}

test('mark an outfit photo, require a description and send the marks with the retry', async ({ page }, info) => {
  const health = healthOf(page);
  const retries = [];
  const dialog = await openOutfitReview(page, health, square, {
    onRetry: (outfit, req) => { retries.push(req.postDataJSON()); Object.assign(outfit, { image: replaced, attempts: 2 }); },
  });
  await expect(dialog.getByRole('button', { name: 'Mark what to change', exact: true })).toHaveCount(1);

  await expect(dialog.getByRole('button', { name: 'Regenerate photo', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Mark what to change', exact: true }).click();
  await expect(marker(page).getByRole('img', { name: /0 marks so far/ })).toBeVisible();
  await expect(marker(page).getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();
  await surfaceFits(page);

  await draw(page);
  await expect(marker(page).getByRole('img', { name: /1 mark so far/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath('outfit-marking.png') });
  await marker(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(marker(page).getByRole('img', { name: /0 marks so far/ })).toBeVisible();
  await draw(page);
  await draw(page);
  await expect(marker(page).getByRole('img', { name: /2 marks so far/ })).toBeVisible();
  await marker(page).getByRole('button', { name: 'Clear marks', exact: true }).click();
  await expect(marker(page).getByRole('img', { name: /0 marks so far/ })).toBeVisible();
  await draw(page);

  // Escape leaves only the marking layer, keeps the marks and keeps the review open.
  await page.keyboard.press('Escape');
  await expect(marker(page)).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Edit marks (1)', exact: true })).toBeVisible();
  await expect(dialog.getByRole('img', { name: 'Your marks on this photo' })).toBeVisible();

  const apply = dialog.getByRole('button', { name: 'Apply marked edit', exact: true });
  await expect(apply).toBeDisabled();
  await dialog.getByRole('button', { name: 'Edit marks (1)', exact: true }).click();
  await expect(marker(page).getByRole('img', { name: /1 mark so far/ })).toBeVisible();
  await marker(page).getByRole('button', { name: 'Done', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'What should change in the marked area?' }).fill('Remove the invented zip.');
  await expect(apply).toBeEnabled();
  await apply.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('outfit-ready.png') });
  await apply.click();

  await expect.poll(() => retries.length).toBe(1);
  expect(retries[0].prompt).toBe('Remove the invented zip.');
  expect(retries[0].baseImage).toBe(square);
  await marksMatch(retries[0].markup, 1024, 1024);
  // The replacement photo starts clean: old marks no longer apply to it.
  await expect(dialog.getByRole('button', { name: 'Regenerate photo', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Mark what to change', exact: true })).toBeVisible();
  await expect(dialog.getByRole('img', { name: 'Your marks on this photo' })).toHaveCount(0);

  await finish(page, info, health);
});

test('mark a modelled photo during import and send the marks with the regeneration', async ({ page }, info) => {
  const health = healthOf(page);
  const job = importJob({ crop: stage('approved', { assetUrl: wide }), garment: stage('approved', { assetUrl: wide, source: 'generated' }), modeled: stage('review', { assetUrl: wideAsset, source: 'generated', setting: 'A quiet courtyard.' }) });
  const regenerations = [];
  await importRoutes(page, health, job, { wide: { path: wideAsset, body: pngBytes(wide) } }, {
    referenceUrl: square,
    regenerate: { stage: 'modeled', handle: req => {
      regenerations.push(req.postDataJSON());
      job.stages.modeled = stage('queued', { assetUrl: wideAsset, source: 'generated' });
    } },
  });
  const mark = await openImportReview(page, 'Mark what to change');
  await expect(mark).toHaveCount(1);
  await mark.click();
  await surfaceFits(page);
  await draw(page);
  await page.screenshot({ path: info.outputPath('import-marking.png') });
  await page.keyboard.press('Escape');
  await expect(marker(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit marks (1)', exact: true })).toBeVisible();
  const apply = page.getByRole('button', { name: 'Apply marked edit', exact: true });
  await expect(apply).toBeDisabled();
  await page.getByRole('textbox', { name: 'What should change in the marked area?' }).fill('Remove the invented zip.');
  await expect(apply).toBeEnabled();
  await page.screenshot({ path: info.outputPath('import-marked.png') });
  await apply.click();
  await expect.poll(() => regenerations.length).toBe(1);
  expect(regenerations[0]).toMatchObject({ prompt: 'Remove the invented zip.', modelReferenceId: 'default', baseImage: wideAsset });
  await marksMatch(regenerations[0].markup, 1536, 1024);

  await finish(page, info, health);
});

import { test, expect } from '@playwright/test';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';

// Exercises the real import API against the isolated fixture data directory
// that playwright.config.mjs gives the dev server. No paid API is configured.
const photo = (width, height, background) => sharp({ create: { width, height, channels: 3, background } }).jpeg({ quality: 90 }).toBuffer();
const file = async (name, width, height, background) => ({ name, mimeType: 'image/jpeg', buffer: await photo(width, height, background) });
const pixel = async (path) => {
  const { data } = await sharp(path).resize(1, 1).raw().toBuffer({ resolveWithObject: true });
  return [...data.subarray(0, 3)];
};
const close = (actual, expected) => actual.every((value, index) => Math.abs(value - expected[index]) <= 6);

test('reference photos can be added, compared, replaced and extended from Setup & guide', async ({ page }, testInfo) => {
  const data = join(testInfo.project.outputDir, 'fixture-data');
  await mkdir(data, { recursive: true });
  for (const name of await readdir(data)) if (name.startsWith('model-reference')) await rm(join(data, name), { force: true });
  const health = { errors: [], failedRequests: [], httpErrors: [] };
  page.on('pageerror', error => health.errors.push(error.message));
  // The stale-photo check below expects exactly one 409 from the replace route.
  page.on('console', message => { if (message.type() === 'error' && !/409 \(Conflict\)/.test(message.text())) health.errors.push(message.text()); });
  page.on('requestfailed', request => { if (!request.failure()?.errorText.includes('ERR_ABORTED')) health.failedRequests.push(request.url()); });
  page.on('response', response => { if (response.status() >= 400) health.httpErrors.push(`${response.status()} ${response.url()}`); });
  const shot = (name) => page.screenshot({ path: testInfo.outputPath(`${name}-${testInfo.project.name}.png`), fullPage: true });
  const choose = async (button, upload) => {
    const chooser = page.waitForEvent('filechooser');
    await button.click();
    await (await chooser).setFiles(upload);
  };

  await page.goto('/');
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Explore first' }).click();
  const section = dialog.getByRole('region', { name: 'One photo before your first import' });
  await expect(section).toBeVisible();

  // A low-detail photo is rejected before anything is uploaded.
  await choose(section.getByRole('button', { name: 'Choose a photo' }), await file('tiny.jpg', 300, 400, '#aa5544'));
  await expect(section.getByRole('alert')).toHaveText(/at least 512 pixels/);

  await choose(section.getByRole('button', { name: 'Choose a photo' }), await file('me.jpg', 900, 1200, '#aa5544'));
  await expect(section.getByText('Use this photo as your default reference?')).toBeVisible();
  await section.getByRole('button', { name: 'Save photo' }).click();
  const references = dialog.getByRole('region', { name: 'Reference photos' });
  await expect(references.getByRole('status')).toHaveText('Default reference added.');
  expect(close(await pixel(join(data, 'model-reference.png')), [0xaa, 0x55, 0x44])).toBe(true);
  const thumbnail = references.getByRole('img', { name: 'Default reference', exact: true });
  await expect.poll(() => thumbnail.evaluate(image => image.complete && image.naturalWidth)).toBeGreaterThan(0);
  const firstSource = await thumbnail.getAttribute('src');

  // Replacing shows the current and new photo side by side; cancelling keeps the original.
  await choose(references.getByRole('button', { name: 'Replace Default reference' }), await file('new.jpg', 1000, 1000, '#3366aa'));
  await expect(references.getByRole('img', { name: 'Current Default reference' })).toBeVisible();
  await expect(references.getByRole('img', { name: 'New reference photo' })).toBeVisible();
  await expect.poll(() => references.getByRole('img', { name: 'New reference photo' }).evaluate(image => image.complete && image.naturalWidth)).toBeGreaterThan(0);
  await shot('reference-replace-confirm');
  await references.getByRole('button', { name: 'Cancel' }).click();
  expect(close(await pixel(join(data, 'model-reference.png')), [0xaa, 0x55, 0x44])).toBe(true);

  await choose(references.getByRole('button', { name: 'Replace Default reference' }), await file('new.jpg', 1000, 1000, '#3366aa'));
  await references.getByRole('button', { name: 'Replace photo' }).click();
  await expect(references.getByRole('status')).toHaveText('Default reference replaced. New imports and outfits will use this photo.');
  expect(close(await pixel(join(data, 'model-reference.png')), [0x33, 0x66, 0xaa])).toBe(true);
  await expect(thumbnail).not.toHaveAttribute('src', firstSource);
  await expect.poll(async () => close(await thumbnail.evaluate(image => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 });
    canvas.getContext('2d').drawImage(image, 0, 0, 1, 1);
    return [...canvas.getContext('2d').getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }), [0x33, 0x66, 0xaa]), { message: 'the open page shows the new photo, not a cached copy' }).toBe(true);

  // Another device replaces the photo while this dialog is open: the save is
  // refused, the current photo is shown, and a fresh confirmation succeeds.
  await writeFile(join(data, 'model-reference.png'), await sharp({ create: { width: 900, height: 900, channels: 3, background: '#996633' } }).png().toBuffer());
  await choose(references.getByRole('button', { name: 'Replace Default reference' }), await file('again.jpg', 1000, 1000, '#222222'));
  await references.getByRole('button', { name: 'Replace photo' }).click();
  const conflictAlert = references.getByRole('alert');
  await expect(conflictAlert).toHaveText(/changed since you opened it/);
  // 04-02: feedback messages keep their error/success colours and 14px size inside .reference-photos.
  expect(await conflictAlert.evaluate((el) => ({ color: getComputedStyle(el).color, fontSize: getComputedStyle(el).fontSize }))).toEqual({
    color: 'rgb(110, 48, 46)',
    fontSize: '14px',
  });
  await expect.poll(async () => close(await thumbnail.evaluate(image => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 });
    canvas.getContext('2d').drawImage(image, 0, 0, 1, 1);
    return [...canvas.getContext('2d').getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }), [0x99, 0x66, 0x33]), { message: 'the conflict shows the photo saved elsewhere' }).toBe(true);
  await choose(references.getByRole('button', { name: 'Replace Default reference' }), await file('again.jpg', 1000, 1000, '#222222'));
  expect(await references.locator('.reference-photos__confirm > p').evaluate((el) => ({ color: getComputedStyle(el).color, fontSize: getComputedStyle(el).fontSize }))).toEqual({
    color: 'rgb(31, 28, 24)',
    fontSize: '13px',
  });
  await references.getByRole('button', { name: 'Replace photo' }).click();
  const replacedStatus = references.getByRole('status');
  await expect(replacedStatus).toHaveText(/Default reference replaced/);
  expect(await replacedStatus.evaluate((el) => ({ color: getComputedStyle(el).color, fontSize: getComputedStyle(el).fontSize }))).toEqual({
    color: 'rgb(63, 90, 58)',
    fontSize: '14px',
  });
  expect(await references.locator('.reference-photos__heading p').evaluate((el) => ({ color: getComputedStyle(el).color, fontSize: getComputedStyle(el).fontSize }))).toEqual({
    color: 'rgb(107, 101, 92)',
    fontSize: '13px',
  });
  expect(close(await pixel(join(data, 'model-reference.png')), [0x22, 0x22, 0x22])).toBe(true);

  await choose(references.getByRole('button', { name: 'Add another photo' }), await file('second.jpg', 768, 1024, '#447744'));
  await references.getByRole('button', { name: 'Save photo' }).click();
  await expect(references.getByRole('status')).toHaveText('Reference 2 added.');
  await expect.poll(() => references.getByRole('img', { name: 'Reference 2 reference' }).evaluate(image => image.complete && image.naturalWidth)).toBeGreaterThan(0);
  expect(close(await pixel(join(data, 'model-reference-2.png')), [0x44, 0x77, 0x44])).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await shot('reference-photos-saved');

  const healthFile = testInfo.outputPath('browser-health.json');
  await mkdir(dirname(healthFile), { recursive: true });
  await writeFile(healthFile, JSON.stringify(health, null, 2));
  expect(health.httpErrors.map(entry => entry.replace(/\?.*$/, '').replace(/^409 https?:\/\/[^/]+/, '409 '))).toEqual(['409 /api/import/model-references/default']);
  expect({ ...health, httpErrors: [] }).toEqual({ errors: [], failedRequests: [], httpErrors: [] });
});

test('23-15: unreadable or incomplete 200 on reference save reports failure, keeps pending preview, and does not wipe config', async ({ page }) => {
  const health = { errors: [], failedRequests: [], httpErrors: [] };
  page.on('pageerror', error => health.errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') health.errors.push(message.text()); });
  page.on('requestfailed', request => { if (!request.failure()?.errorText.includes('ERR_ABORTED')) health.failedRequests.push(request.url()); });
  page.on('response', response => { if (response.status() >= 400) health.httpErrors.push(`${response.status()} ${response.url()}`); });

  const initialImg = `data:image/jpeg;base64,${(await photo(600, 600, '#557799')).toString('base64')}`;
  const config = {
    ready: true, hasApiKey: true, hasModelReference: true, canSetDefaultReference: true,
    modelReferences: [{ id: 'default', label: 'Default', imageUrl: initialImg, editable: true }],
  };
  let configReads = 0;
  await page.route('**/api/**', route => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/import/config') { configReads += 1; return route.fulfill({ json: config }); }
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  const dialog = page.getByRole('dialog');
  const references = dialog.getByRole('region', { name: 'Reference photos' });
  await expect(references).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await references.getByRole('button', { name: 'Replace Default reference' }).click();
  await (await chooser).setFiles(await file('next.jpg', 700, 700, '#994455'));
  await expect(references.getByRole('img', { name: 'New reference photo' })).toBeVisible();

  for (const badReply of [
    { status: 200, contentType: 'text/html', body: '<html>Sign in</html>' },
    { status: 200, contentType: 'application/json', body: '{"modelReferences":' },
    { status: 200, contentType: 'application/json', body: '{}' },
  ]) {
    const beforeReads = configReads;
    await page.route('**/api/import/model-references/default', route => route.fulfill(badReply), { times: 1 });
    await references.getByRole('button', { name: 'Replace photo', exact: true }).click();
    await expect(references.getByRole('alert')).toContainText('couldn’t be read');
    await expect(references.getByRole('img', { name: 'New reference photo' })).toBeVisible();
    await expect(references.getByText(/Default reference replaced/)).toHaveCount(0);
    expect(configReads).toBeGreaterThan(beforeReads);
  }
  await references.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(references.getByRole('img', { name: 'Default reference', exact: true })).toBeVisible();
  expect(health).toEqual({ errors: [], failedRequests: [], httpErrors: [] });
});

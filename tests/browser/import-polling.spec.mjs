import { test, expect } from '@playwright/test';
import sharp from 'sharp';
import { healthOf, writeHealth } from './browser-health.mjs';
import { importRoutes } from './review-fixtures.mjs';

const png = `data:image/png;base64,${(await sharp({ create: { width: 64, height: 64, channels: 4, background: '#567586' } }).png().toBuffer()).toString('base64')}`;
const ids = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
const stage = (status, extra = {}) => ({ status, decision: null, attempts: status === 'pending' ? 0 : 1, assetUrl: null, error: null, prompt: null, ...extra });
const job = (id, name, garment) => ({ id, status: 'active', canUseOriginal: false, createdAt: `2026-10-17T00:00:0${ids.indexOf(id)}.000Z`, updatedAt: new Date().toISOString(),
  metadata: { name, part: 'upperbody', color: '#567586', secondaryColor: null, tags: [] }, modelReferenceId: 'default', originalAssetUrl: png,
  stages: { crop: stage('approved', { assetUrl: png }), garment: garment === 'review' ? stage('review', { assetUrl: png, source: 'generated' }) : stage(garment), modeled: stage('pending') } });

test('import progress polls every active job in one gently paced request', async ({ page }, testInfo) => {
  const health = healthOf(page);
  const jobs = new Map([[ids[0], job(ids[0], 'Blue top', 'processing')], [ids[1], job(ids[1], 'Rose top', 'processing')]]);
  const polls = [], singleReads = [];
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (url.pathname === '/api/import/config') return route.fulfill({ json: { ready: true, hasApiKey: true, hasModelReference: true, modelReferences: [{ id: 'default', label: 'Default', imageUrl: png }] } });
    if (url.pathname === '/api/import/jobs' && url.searchParams.has('ids')) {
      const requested = url.searchParams.get('ids').split(',');
      polls.push({ at: Date.now(), ids: requested });
      // Progress arrives on the third poll; the second item finishes later.
      if (polls.length === 3) jobs.set(ids[0], job(ids[0], 'Blue top', 'review'));
      if (polls.length === 5) jobs.set(ids[1], job(ids[1], 'Rose top', 'review'));
      return route.fulfill({ json: { jobs: requested.filter(id => jobs.has(id)).map(id => jobs.get(id)), missing: requested.filter(id => !jobs.has(id)) } });
    }
    if (url.pathname === '/api/import/jobs') return route.fulfill({ json: [...jobs.values()] });
    if (url.pathname.startsWith('/api/import/jobs/')) { singleReads.push(url.pathname); return route.fulfill({ json: jobs.get(url.pathname.split('/').pop()) }); }
    health.errors.push(`Unexpected API ${url.pathname}`);
    return route.fulfill({ status: 500, json: {} });
  });
  await page.goto('/');
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  await page.getByRole('button', { name: 'Open import progress' }).click();
  await expect(page.getByRole('heading', { name: 'Preparing new pieces' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('import-polling-processing.png'), fullPage: true });

  await expect.poll(() => polls.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
  expect(polls.slice(0, 3).map(poll => poll.ids.sort())).toEqual([ids, ids, ids]);
  // The first item left processing on poll 3, so poll 4 asks only for the other one.
  expect(polls[3].ids).toEqual([ids[1]]);
  await expect(page.getByRole('heading', { name: '1 ready for review' })).toBeVisible();
  const [first, second, third] = [polls[1].at - polls[0].at, polls[2].at - polls[1].at, polls[3].at - polls[2].at];
  expect(first).toBeGreaterThanOrEqual(1300);
  expect(second, 'unchanged progress backs off').toBeGreaterThan(first + 400);
  expect(third, 'a new polling set starts promptly').toBeLessThan(second);

  await expect.poll(() => polls.length, { timeout: 15_000 }).toBe(5);
  await expect(page.getByRole('heading', { name: '2 ready for review' })).toBeVisible();
  await page.waitForTimeout(3500);
  expect(polls, 'polling stops once every item awaits review').toHaveLength(5);
  expect(singleReads, 'no per-job progress reads').toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('import-polling-review.png'), fullPage: true });

  await writeHealth(testInfo, health);
});

test('02-05: confirmed missing jobs are removed from polling while finishing jobs complete and polling stops', async ({ page }, testInfo) => {
  const health = { errors: [], failedRequests: [], httpErrors: [] };
  page.on('pageerror', error => health.errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && !/503 \(Service Unavailable\)/.test(message.text())) health.errors.push(message.text()); });
  page.on('requestfailed', request => { if (!request.failure()?.errorText.includes('ERR_ABORTED')) health.failedRequests.push(request.url()); });
  page.on('response', response => { if (response.status() >= 400 && response.status() !== 503) health.httpErrors.push(response.url()); });
  const jobs = new Map([[ids[0], job(ids[0], 'Blue top', 'processing')], [ids[1], job(ids[1], 'Rose top', 'processing')]]);
  const polls = [];
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (url.pathname === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (url.pathname === '/api/import/config') return route.fulfill({ json: { ready: true, hasApiKey: true, hasModelReference: true, modelReferences: [{ id: 'default', label: 'Default', imageUrl: png }] } });
    if (url.pathname === '/api/import/jobs' && url.searchParams.has('ids')) {
      const requested = url.searchParams.get('ids').split(',');
      polls.push({ at: Date.now(), ids: requested });
      // Poll 1 fails with a transient 503: both existing jobs must be preserved.
      if (polls.length === 1) return route.fulfill({ status: 503, json: { error: 'Temporary error' } });
      // Poll 2 reports ids[0] missing (removed/finished in another tab) while ids[1] still processes.
      if (polls.length === 2) jobs.delete(ids[0]);
      // Poll 3 finishes ids[1] into review.
      if (polls.length === 3) jobs.set(ids[1], job(ids[1], 'Rose top', 'review'));
      return route.fulfill({ json: { jobs: requested.filter(id => jobs.has(id)).map(id => jobs.get(id)), missing: requested.filter(id => !jobs.has(id)) } });
    }
    if (url.pathname === '/api/import/jobs') return route.fulfill({ json: [...jobs.values()] });
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto('/');
  await expect.poll(() => polls.length, { timeout: 15_000 }).toBe(3);
  expect(polls[0].ids.sort()).toEqual(ids);
  expect(polls[1].ids.sort()).toEqual(ids);
  expect(polls[2].ids).toEqual([ids[1]]);

  // Polling stops once the missing job is reconciled and the remaining job reaches review.
  await page.waitForTimeout(3500);
  expect(polls).toHaveLength(3);

  await page.getByRole('button', { name: 'Open import progress' }).click();
  await expect(page.getByRole('heading', { name: '1 ready for review' })).toBeVisible();
  await expect(page.getByText('Rose top')).toBeVisible();
  await expect(page.getByText('Blue top')).toHaveCount(0);

  await writeHealth(testInfo, health);
});

async function setVisibility(page, state) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

const clockStart = new Date('2026-10-19T12:00:00Z');

async function startPolling(page, health, jobs, reply = () => ({ jobs, missing: [] })) {
  await page.clock.install({ time: new Date(clockStart.getTime() - 60_000) });
  await page.clock.pauseAt(clockStart);
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await importRoutes(page, health, jobs[0], {}, { referenceUrl: png });
  const polls = [];
  await page.route('**/api/import/jobs*', route => {
    const requested = new URL(route.request().url()).searchParams.get('ids');
    if (!requested) return route.fulfill({ json: jobs });
    polls.push(requested.split(','));
    return route.fulfill({ json: reply(polls.length) });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Open import progress' })).toBeVisible();
  return polls;
}

test('a hidden closed queue pauses generation reads and catches up on visibility return', async ({ page }, testInfo) => {
  const health = healthOf(page);
  const jobs = [job(ids[0], 'Blue top', 'processing')];
  const polls = await startPolling(page, health, jobs);
  await setVisibility(page, 'hidden');
  await page.clock.runFor(6500);
  expect(polls, 'scheduled progress requests during 6.5 seconds hidden').toHaveLength(0);

  jobs[0] = job(ids[0], 'Blue top', 'review');
  await setVisibility(page, 'visible');
  await expect(page.locator('.import-tray__label')).toHaveText('Ready for review');
  expect(polls).toEqual([[ids[0]]]);
  await writeHealth(testInfo, health);
});

test('hidden mixed batches observe detection before expiry, then pause generation alone', async ({ page }, testInfo) => {
  const health = healthOf(page);
  await page.addInitScript(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }));
  const generation = job(ids[0], 'Blue top', 'processing');
  const detection = job(ids[1], 'Rose top', 'pending');
  detection.stages.crop.status = 'review';
  detection.detectionRetryAttempt = { status: 'started', createdAt: new Date(clockStart.getTime() - 237_000).toISOString() };
  const jobs = [generation, detection];
  const polls = await startPolling(page, health, jobs);
  await expect(page.locator('.import-tray__label')).toHaveText('Checking with Sol…');
  jobs[1] = { ...detection, detectionRetryAttempt: null, detectionRetry: { status: 'review', candidates: [] } };
  await page.clock.runFor(1500);
  await expect(page.locator('.import-tray__label')).toHaveText('New crop ready for review');
  await page.clock.runFor(5000);
  expect(polls).toEqual([ids]);
  await writeHealth(testInfo, health);
});

test('opening the dialog preserves the timer and keeps polling while hidden', async ({ page }, testInfo) => {
  const health = healthOf(page);
  const jobs = [job(ids[0], 'Blue top', 'processing')];
  const polls = await startPolling(page, health, jobs);
  await page.clock.runFor(1000);
  await page.getByRole('button', { name: 'Open import progress' }).click();
  await setVisibility(page, 'hidden');
  jobs[0] = job(ids[0], 'Blue top', 'cleaning');
  await page.clock.runFor(499);
  expect(polls).toHaveLength(0);
  await page.clock.runFor(1);
  await expect(page.locator('.import-tray__label')).toHaveText('Cleaning garment edges…');
  await page.getByRole('button', { name: 'Close import progress' }).click();
  await page.clock.runFor(5000);
  expect(polls).toEqual([[ids[0]]]);
  await writeHealth(testInfo, health);
});

test('a late missing result cannot remove a resumed job or start another timer', async ({ page }, testInfo) => {
  const health = healthOf(page);
  // Hold the decoded response past cancellation, even though fetch itself succeeded.
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.reads = [];
    window.fetch = async (url, options) => {
      const response = await fetch(url, options);
      if (!String(url).startsWith('/api/import/jobs?ids=')) return response;
      const body = await response.json();
      response.json = () => new Promise(resolve => {
        window.reads.push({ signal: options.signal, release: () => resolve(body) });
      });
      return response;
    };
  });
  const jobs = [job(ids[0], 'Blue top', 'processing')];
  const polls = await startPolling(page, health, jobs, count => count === 1
    ? { jobs: [], missing: [ids[0]] }
    : { jobs: [job(ids[0], 'Blue top', 'cleaning')], missing: [] });
  await page.clock.runFor(1500);
  await expect.poll(() => page.evaluate(() => window.reads.length)).toBe(1);
  await setVisibility(page, 'hidden');
  await setVisibility(page, 'visible');
  await setVisibility(page, 'visible');
  await expect.poll(() => page.evaluate(() => window.reads.map(read => read.signal.aborted))).toEqual([true, false]);
  await page.evaluate(() => window.reads[0].release());
  await page.clock.runFor(5000);
  expect(polls).toEqual([[ids[0]], [ids[0]]]);
  await page.evaluate(() => window.reads[1].release());
  await expect(page.locator('.import-tray__label')).toHaveText('Cleaning garment edges…');
  await writeHealth(testInfo, health);
});

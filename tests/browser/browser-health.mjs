import { expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function healthOf(page) {
  const health = { errors: [], failedRequests: [], httpErrors: [] };
  page.on('pageerror', e => health.errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') health.errors.push(m.text()); });
  page.on('requestfailed', r => { if (!r.failure()?.errorText.includes('ERR_ABORTED')) health.failedRequests.push(r.url()); });
  page.on('response', r => { if (r.status() >= 400) health.httpErrors.push(r.url()); });
  return health;
}

export async function writeHealth(info, health) {
  const file = info.outputPath('browser-health.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(health, null, 2));
  expect(health).toEqual({ errors: [], failedRequests: [], httpErrors: [] });
}

export async function finish(page, info, health) {
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await writeHealth(info, health);
}

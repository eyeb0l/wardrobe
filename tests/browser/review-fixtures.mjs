import { expect } from '@playwright/test';

export const stage = (status, extra = {}) => ({ status, decision: null, attempts: 1, assetUrl: null, error: null, prompt: null, ...extra });

export const importJob = (stages, extra = {}) => ({
  id: '00000000-0000-4000-8000-000000000001', status: 'active', canUseOriginal: false,
  metadata: { name: 'Blue shirt', part: 'upperbody', color: '#2f5d8a', tags: [] },
  originalAssetUrl: stages.crop.assetUrl, modelReferenceId: 'default',
  createdAt: '2026-11-05T09:00:00.000Z', updatedAt: '2026-11-05T09:00:00.000Z', stages, ...extra,
});

export function importRoutes(page, health, job, assets, { referenceUrl = Object.values(assets)[0].path, regenerate } = {}) {
  return page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const asset = Object.values(assets).find(item => item.path === p);
    if (asset) return route.fulfill({ contentType: 'image/png', body: asset.body });
    if (p === '/api/import/wardrobe') return route.fulfill({ json: [] });
    if (p === '/api/import/config') return route.fulfill({ json: { ready: true, hasApiKey: true, hasModelReference: true, modelReferences: [{ id: 'default', label: 'Default', imageUrl: referenceUrl }] } });
    if (p === '/api/import/jobs') return route.fulfill({ json: url.searchParams.has('ids') ? { jobs: [job], missing: [] } : [job] });
    if (regenerate && req.method() === 'POST' && p === `/api/import/jobs/${job.id}/stages/${regenerate.stage}/regenerate`) {
      regenerate.handle(req);
      return route.fulfill({ status: 202, json: job });
    }
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (req.method() === 'GET') return route.fulfill({ json: {} });
    health.errors.push(`Unexpected API ${req.method()} ${p}`);
    return route.fulfill({ status: 500, json: {} });
  });
}

export async function openImportReview(page, action) {
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.goto('/');
  await page.getByRole('button', { name: 'Open import progress', exact: true }).click();
  const button = page.getByRole('button', { name: action, exact: true });
  const card = page.locator('.import-card-list').getByText('Blue shirt', { exact: true });
  await expect(button.or(card).first()).toBeVisible();
  if (!await button.isVisible()) await card.click();
  await expect(button).toBeVisible();
  return button;
}

export async function openOutfitReview(page, health, image, { onRetry, allowApprove = false, outfitExtra = {} }) {
  const garments = ['Blue shirt', 'Grey trousers'].map((name, i) => ({ id: `g${i}`, name, part: i ? 'lowerbody' : 'upperbody', image, modeledImage: image, color: '#2f5d8a', tags: [] }));
  const outfit = { id: 'look-one', name: 'Linen lunch', occasion: ['casual'], garmentIds: ['g0', 'g1'], status: 'review', source: 'generated', attempts: 1, image, reason: 'Clean and calm.', setting: 'A quiet courtyard.', ...outfitExtra };
  const job = { id: '00000000-0000-4000-8000-0000000000aa', count: 1, status: 'review', outfits: [outfit], createdAt: '2026-11-05T09:00:00.000Z', updatedAt: '2026-11-05T09:00:00.000Z' };
  const references = { ready: true, hasApiKey: true, hasModelReference: true, modelReferences: [{ id: 'default', label: 'Default', imageUrl: image }] };
  await page.addInitScript(() => localStorage.setItem('wardrobe:welcome:v1', 'complete'));
  await page.route('**/api/**', async route => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (p === '/api/import/wardrobe') return route.fulfill({ json: garments });
    if (p === '/api/import/config') return route.fulfill({ json: references });
    if (p === '/api/import/jobs') return route.fulfill({ json: [] });
    if (p === '/api/outfits/config') return route.fulfill({ json: { ...references, maxCount: 6 } });
    if (p === '/api/outfits/jobs') return route.fulfill({ json: { jobs: [job] } });
    if (p === `/api/outfits/jobs/${job.id}`) return route.fulfill({ json: job });
    if (req.method() === 'POST' && p === `/api/outfits/jobs/${job.id}/outfits/look-one/retry`) {
      onRetry(outfit, req);
      return route.fulfill({ status: 202, json: job });
    }
    if (allowApprove && req.method() === 'POST' && p === `/api/outfits/jobs/${job.id}/outfits/look-one/approve`) {
      Object.assign(outfit, { status: 'accepted' });
      return route.fulfill({ json: job });
    }
    if (p === '/api/outfits') return route.fulfill({ json: { outfits: [] } });
    if (req.method() === 'GET') return route.fulfill({ json: {} });
    health.errors.push(`Unexpected API ${req.method()} ${p}`);
    return route.fulfill({ status: 500, json: {} });
  });
  await page.goto('/outfits');
  const open = page.getByRole('button', { name: /Review outfits/ });
  await expect(open).toBeVisible();
  await open.click();
  const dialog = page.getByRole('dialog', { name: '1 outfit idea', exact: true });
  await expect(dialog.getByRole('heading', { name: 'Linen lunch' })).toBeVisible();
  return dialog;
}

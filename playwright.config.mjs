import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Several agents share this machine. Unless told otherwise, each run takes a
// free port and a fresh artifact directory. Both are chosen once, in the runner,
// and passed to workers through the environment: workers reload this file.
if (!process.env.WARDROBE_BROWSER_PORT) {
  process.env.WARDROBE_BROWSER_PORT = String(await new Promise((done, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  }));
}
if (!process.env.WARDROBE_BROWSER_ARTIFACTS) {
  process.env.WARDROBE_BROWSER_ARTIFACTS = mkdtempSync(join(tmpdir(), 'wardrobe-browser-'));
  console.log(`Browser artifacts (screenshots, browser-health.json, traces): ${process.env.WARDROBE_BROWSER_ARTIFACTS}`);
}
const port = Number(process.env.WARDROBE_BROWSER_PORT);
const artifacts = resolve(process.env.WARDROBE_BROWSER_ARTIFACTS);

export default defineConfig({
  testDir: './tests/browser',
  outputDir: artifacts,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    headless: true,
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    reducedMotion: 'reduce',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1365, height: 1000 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: {
    command: `npm run dev -- --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    env: {
      WARDROBE_DATA_DIR: resolve(artifacts, 'fixture-data'),
      WARDROBE_MODEL_REFERENCE: resolve(artifacts, 'fixture-data/model-reference.png'),
      OPENAI_API_KEY: '',
    },
    reuseExistingServer: false,
    timeout: 60_000,
  },
});

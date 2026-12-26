import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { BENCHMARK_SOURCE_FILES, buildShoppingBenchmarkPrompt } from './prepare-vision-benchmark.mjs';
import { createCaptureHarness } from './prepare-vision-api-suite.mjs';

test('historical benchmark assembles shopping prompts matching offline middleware capture and tracks shopping-policy provenance', async t => {
  assert.ok(BENCHMARK_SOURCE_FILES.includes('scripts/shopping-policy.mjs'));
  const shopSource = await fs.readFile(path.resolve(process.cwd(), 'scripts/shopping-api.mjs'), 'utf8');
  const snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-benchmark-prompt-'));
  t.after(() => fs.rm(snapshot, { recursive: true, force: true }));

  const ids = Array.from({ length: 2 }, (_, i) => `import-00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
  const image = await sharp({ create: { width: 100, height: 160, channels: 3, background: '#a98765' } }).png().toBuffer();
  const jpeg = await sharp(image).jpeg().toBuffer();
  await fs.mkdir(path.join(snapshot, 'imported'));
  await fs.mkdir(path.join(snapshot, 'outfit-images'));
  const library = ids.map((id, i) => ({
    id,
    name: `Synthetic garment ${i + 1}`,
    part: i === 0 ? 'upperbody' : 'lowerbody',
    color: '#a98765',
    secondaryColor: null,
    tags: ['plain'],
    image: `/api/import/library/${id}-garment.png`,
  }));
  for (const item of library) await fs.writeFile(path.join(snapshot, 'imported', `${item.id}-garment.png`), image);
  await fs.writeFile(path.join(snapshot, 'library.json'), JSON.stringify(library));
  await fs.writeFile(path.join(snapshot, 'model-reference.png'), image);
  await fs.writeFile(path.join(snapshot, 'outfits.json'), JSON.stringify({ version: 1, outfits: [] }));

  const inventory = library.map(({ id, name, part, color, secondaryColor, tags }) => ({ id, name, part, color, secondaryColor, tags }));
  const notes = 'Would this striped sweater add anything useful?';
  const benchmarkPrompt = buildShoppingBenchmarkPrompt(shopSource, { notes, inventory });
  assert.ok(benchmarkPrompt.startsWith('Assess whether the candidate garment'));
  assert.ok(benchmarkPrompt.includes('Keep practical visual judgments independent of purchase framing.'));
  assert.ok(benchmarkPrompt.includes('Separate practical wardrobe contribution from the user\'s overall purchase decision.'));

  const harness = await createCaptureHarness({ snapshot });
  try {
    const captured = await harness.captureShopping(`data:image/jpeg;base64,${jpeg.toString('base64')}`, notes, library);
    const capturedPrompt = captured.input[0].content.find(part => part.type === 'input_text').text;
    assert.equal(benchmarkPrompt, capturedPrompt);
  } finally {
    await harness.close();
  }
});

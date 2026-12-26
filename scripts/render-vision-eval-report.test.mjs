import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { renderReport } from './render-vision-eval-report.mjs';
import { detectionMetrics } from './score-vision-api-eval.mjs';

test('gallery merges chosen and default variants onto the base annotation without dropping items or clean flags', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-report-variants-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const png = await sharp({ create: { width: 100, height: 100, channels: 4, background: '#336699' } }).png().toBuffer();
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  const makeCase = id => ({
    id,
    task: 'detection',
    request: { input: [{ role: 'user', content: [{ type: 'input_image', image_url: dataUrl }] }] },
  });
  const baseBox = { x: 100, y: 100, width: 400, height: 600 };
  const altBox = { x: 200, y: 150, width: 500, height: 500 };

  const cleanOnlyGold = {
    items: [{ name: 'Shared trench', part: 'wholebody_up', box: baseBox }],
    variants: [{ clean: false }, { clean: true }],
  };
  const itemsOnlyGold = {
    clean: true,
    variants: [
      { items: [{ name: 'Alt cardigan', part: 'upperbody', box: baseBox }] },
      { items: [{ name: 'Alt jacket', part: 'wholebody_up', box: altBox }] },
    ],
  };

  const cleanPrediction = {
    items: [{ name: 'Shared trench', part: 'wholebody_up', boundingBox: baseBox, tags: ['beige'] }],
    isCleanProductShot: true,
  };
  const itemsPrediction = {
    items: [{ name: 'Alt jacket', part: 'wholebody_up', boundingBox: altBox, tags: ['navy'] }],
    isCleanProductShot: true,
  };

  const cleanMetrics = detectionMetrics(cleanPrediction, cleanOnlyGold);
  const itemsMetrics = detectionMetrics(itemsPrediction, itemsOnlyGold);
  assert.equal(cleanMetrics.chosenVariant, 1);
  assert.equal(cleanMetrics.objectiveAccepted, true);
  assert.equal(itemsMetrics.chosenVariant, 1);
  assert.equal(itemsMetrics.objectiveAccepted, true);

  const suite = { cases: [makeCase('clean-variant'), makeCase('items-variant'), makeCase('unscored-variant')] };
  const gold = { cases: { 'clean-variant': cleanOnlyGold, 'items-variant': itemsOnlyGold, 'unscored-variant': cleanOnlyGold } };
  const ledger = {
    capNanoUsd: 10e9,
    attempts: {
      a1: { caseId: 'clean-variant', config: 'luna-medium', repeat: 1, response: { parsed: cleanPrediction } },
      a2: { caseId: 'items-variant', config: 'luna-medium', repeat: 1, response: { parsed: itemsPrediction } },
      a3: { caseId: 'unscored-variant', config: 'luna-medium', repeat: 1, response: { parsed: null } },
    },
  };
  const scores = {
    rows: [
      { attemptId: 'a1', caseId: 'clean-variant', task: 'detection', config: 'luna-medium', repeat: 1, accepted: true, quality: 100, latencyMs: 500, detection: cleanMetrics },
      { attemptId: 'a2', caseId: 'items-variant', task: 'detection', config: 'luna-medium', repeat: 1, accepted: true, quality: 100, latencyMs: 500, detection: itemsMetrics },
      { attemptId: 'a3', caseId: 'unscored-variant', task: 'detection', config: 'luna-medium', repeat: 1, accepted: false, quality: 0, latencyMs: 500, flags: ['schema_failure'] },
    ],
  };

  const outputPath = path.join(dir, 'report.html');
  await renderReport({ suite, ledger, gold, scores, suitePath: path.join(dir, 'suite.json'), outputPath });
  const html = await fs.readFile(outputPath, 'utf8');
  const articles = html.match(/<article class="example">[\s\S]*?<\/article>/g) || [];
  assert.equal(articles.length, 3);

  const cleanCard = articles.find(article => article.includes('<h3>clean-variant</h3>'));
  assert.ok(cleanCard, 'clean-variant card rendered');
  assert.match(cleanCard, /<g class="reference">/, 'clean-only variant retains base reference box');
  assert.match(cleanCard, /<strong>R1<\/strong> Shared trench · wholebody_up/);
  assert.match(cleanCard, /reference true\. Frozen interpretation 2 of 2\./);

  const itemsCard = articles.find(article => article.includes('<h3>items-variant</h3>'));
  assert.ok(itemsCard, 'items-variant card rendered');
  assert.match(itemsCard, /<g class="reference">/, 'items-only variant renders chosen variant box');
  assert.match(itemsCard, /<strong>R1<\/strong> Alt jacket · wholebody_up/);
  assert.match(itemsCard, /reference true\. Frozen interpretation 2 of 2\./, 'items-only variant retains base clean flag');

  const unscoredCard = articles.find(article => article.includes('<h3>unscored-variant</h3>'));
  assert.ok(unscoredCard, 'unscored-variant card rendered');
  assert.match(unscoredCard, /<g class="reference">/, 'unscored default variant retains base reference box');
  assert.match(unscoredCard, /<strong>R1<\/strong> Shared trench · wholebody_up/);
  assert.match(unscoredCard, /reference false\. Frozen interpretation 1 \(unscored default\) of 2\./);
});

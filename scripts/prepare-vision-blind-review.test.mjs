import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { normalizeBlindInput } from './prepare-vision-blind-review.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./prepare-vision-blind-review.mjs', import.meta.url));

test('blind packet generation handles local images, inline data URLs, and text inputs without leaking config metadata', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-blind-review-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const outDir = path.join(dir, 'blind-out');
  const inlinePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const suite = {
    inventory: [{ id: 'top-1', name: 'White shirt', part: 'upperbody' }],
    cases: [
      {
        id: 'detect-mixed',
        task: 'detection',
        split: 'screen',
        timeoutMs: 30000,
        request: {
          instructions: 'Inspect the image.',
          input: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'Find visible garments.' },
                { type: 'input_image', image_path: 'inputs/local.png', mime_type: 'image/png', detail: 'high' },
                { type: 'input_image', image_url: inlinePng, detail: 'high' },
              ],
            },
            { role: 'developer', content: 'Plain string message content.' },
          ],
        },
      },
      {
        id: 'scene-string-input',
        task: 'scene',
        split: 'screen',
        timeoutMs: 30000,
        request: {
          instructions: 'Describe setting.',
          input: 'Plain string request input.',
        },
      },
    ],
  };
  const ledger = {
    attempts: {
      'secret-attempt-id-1': {
        id: 'secret-attempt-id-1',
        caseId: 'detect-mixed',
        config: 'sol-high-secret-config',
        model: 'gpt-6.1-sol',
        effort: 'high',
        latencyMs: 1234,
        reservedNanoUsd: 999999,
        chargedNanoUsd: 555555,
        usage: { input_tokens: 777, output_tokens: 88 },
        response: { apiStatus: 'completed', parsed: { items: [], isCleanProductShot: false } },
      },
      'secret-attempt-id-2': {
        id: 'secret-attempt-id-2',
        caseId: 'scene-string-input',
        config: 'luna-low-secret-config',
        model: 'gpt-5.6-luna',
        effort: 'low',
        latencyMs: 321,
        reservedNanoUsd: 111111,
        chargedNanoUsd: 22222,
        usage: { input_tokens: 111, output_tokens: 22 },
        response: { apiStatus: 'completed', parsed: { setting: 'A sunlit stone courtyard.' } },
      },
    },
  };
  const gold = { cases: { 'detect-mixed': { clean: false, items: [] }, 'scene-string-input': {} } };
  const rubric = { criteria: { detection: ['tags'], scene: ['fit'] }, selectionRule: 'SECRET_SELECTION_RULE' };

  const suitePath = path.join(dir, 'suite.json');
  const ledgerPath = path.join(dir, 'ledger.json');
  const goldPath = path.join(dir, 'gold.json');
  const rubricPath = path.join(dir, 'rubric.json');
  await Promise.all([
    fs.writeFile(suitePath, JSON.stringify(suite)),
    fs.writeFile(ledgerPath, JSON.stringify(ledger)),
    fs.writeFile(goldPath, JSON.stringify(gold)),
    fs.writeFile(rubricPath, JSON.stringify(rubric)),
  ]);

  await exec(process.execPath, [script, suitePath, ledgerPath, goldPath, rubricPath, outDir, 'screen']);

  const detectionPacketText = await fs.readFile(path.join(outDir, 'detection.json'), 'utf8');
  const scenePacketText = await fs.readFile(path.join(outDir, 'scene.json'), 'utf8');
  const detectionPacket = JSON.parse(detectionPacketText);
  const scenePacket = JSON.parse(scenePacketText);

  const [userMsg, devMsg] = detectionPacket.cases[0].input;
  assert.equal(userMsg.content[1].image_path, path.resolve(dir, 'inputs/local.png'));
  assert.equal(userMsg.content[2].image_url, inlinePng);
  assert.equal(userMsg.content[2].image_path, undefined);
  assert.equal(devMsg.content, 'Plain string message content.');
  assert.equal(scenePacket.cases[0].input, 'Plain string request input.');

  assert.equal(detectionPacket.cases[0].answers.length, 1);
  assert.equal(scenePacket.cases[0].answers.length, 1);

  for (const packetText of [detectionPacketText, scenePacketText]) {
    assert.doesNotMatch(
      packetText,
      /sol-high-secret-config|luna-low-secret-config|gpt-6\.1-sol|gpt-5\.6-luna|secret-attempt-id|reservedNanoUsd|chargedNanoUsd|latencyMs|SECRET_SELECTION_RULE/
    );
  }

  assert.throws(
    () => normalizeBlindInput([{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/remote.png' }] }], dir),
    /local image_path or approved inline/
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { withStorage } from './storage-fs.mjs';
import { CLOUD_ROOT, createCloudStore } from './cloud-store.mjs';
import { testDatabase } from './test-helpers/cloud-fixtures.mjs';
import { apiTelemetry, garmentTelemetry, generationAttempt, manualTelemetry, readTelemetry, summarizeTelemetry } from './generation-telemetry.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wardrobe-telemetry-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const garment = garmentTelemetry({ id: 'body1', part: 'wholebody_up', name: 'Black bodysuit' });
const context = { episodeId: 'episode1', generationType: 'garment_modeled', pipelineAttempt: 1, attemptNumber: 1, garments: [garment] };

test('structured refusal signals distinguish moderation from technical and authentication failures', () => {
  for (const code of ['moderation_blocked', 'content_policy_violation']) assert.equal(apiTelemetry({ status: 400 }, { error: { code } }).refused, true);
  for (const status of [400, 401, 403, 429, 500]) assert.equal(apiTelemetry({ status }, { error: { code: 'invalid_request_error', message: 'PRIVATE PROMPT' } }).refused, false);
  assert.equal(apiTelemetry({ status: 200 }, { data: [{ refusal: 'PRIVATE REFUSAL' }] }).refused, true);
  assert.equal(apiTelemetry({ status: 400 }, { error: { code: 'https://user:secret@private.invalid', type: 'secret text' } }).apiCode, null);
});

test('durable records omit prompts, messages and URL credentials and preserve unknown interruptions', async t => {
  const dir = await fixture(t);
  const attempt = generationAttempt(dir, context);
  await attempt.start({ model: 'test-model', baseUrl: 'https://user:password@provider.invalid/v1?secret=key', prompt: 'PRIVATE PROMPT', images: [Buffer.from('PRIVATE IMAGE')] });
  assert.equal((await readTelemetry(dir))[0].outcome, 'unknown');
  attempt.observe({ status: 400 }, { error: { code: 'moderation_blocked', type: 'image_generation_user_error', message: 'PRIVATE PROMPT' } });
  await attempt.finish(false, new Error('PRIVATE ERROR'));
  const records = await readTelemetry(dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'refused');
  assert.equal(records[0].attemptNumber, 1);
  assert.equal(records[0].provider, 'provider.invalid');
  for (const secret of ['PRIVATE', 'password', '?secret', '/v1']) assert.ok(!JSON.stringify(records).includes(secret));
  assert.equal(records[0].garments[0].subtype, 'bodysuit');
  await manualTelemetry(dir, context, 'upload1', 'uploaded');
  await manualTelemetry(dir, context, 'upload1', 'uploaded');
  assert.equal((await readTelemetry(dir)).length, 2, 'manual delivery is idempotent');
});

test('telemetry storage failures do not change generation results', async t => {
  const dir = await fixture(t);
  t.mock.method(console, 'warn', () => {});
  await withStorage({ ...fs, mkdir: async () => { throw new Error('database credentials'); } }, async () => {
    const attempt = generationAttempt(dir, context);
    await attempt.start({ model: 'test', baseUrl: 'https://provider.invalid', prompt: 'prompt' });
    await attempt.finish(true);
    await manualTelemetry(dir, context, 'upload', 'uploaded');
  });
  assert.deepEqual(await readTelemetry(dir), []);
});

function attempt(episodeId, pipelineAttempt, outcome, extra = {}) {
  return { ...context, id: `${episodeId}-${pipelineAttempt}`, kind: 'attempt', episodeId, pipelineAttempt, attemptNumber: pipelineAttempt,
    outcome, startedAt: `2026-09-21T00:00:0${pipelineAttempt}.000Z`, provider: 'provider', model: 'model', promptHash: 'prompt', referencesHash: 'refs', ...extra };
}

test('cloud reports batch record reads in directory order and fail on missing or invalid records', async t => {
  const queries = [];
  const { database } = testDatabase(t, (_, values) => queries.push(values));
  const store = createCloudStore({ database });
  await store.initialize();
  const dir = path.join(CLOUD_ROOT, 'generation-telemetry');
  const records = Array.from({ length: 100 }, (_, i) => attempt(String(i).padStart(3, '0'), 1, 'succeeded', { version: 1 }));
  const file = record => path.join(dir, record.id + '.json');
  await store.withLease(async () => {
    await store.mkdir(dir);
    for (const record of records.toReversed()) await store.writeFile(file(record), JSON.stringify(record));
  });
  const read = (source = store) => withStorage(source, () => readTelemetry(CLOUD_ROOT));
  queries.length = 0;
  assert.deepEqual(await read(), records);
  const reads = queries.filter(values => values.flat().some(value => value.endsWith('.json')));
  t.diagnostic(`100 telemetry records: ${reads.length} record queries, ${queries.length} total`);
  assert.equal(reads.length, 4);
  assert.deepEqual(await read({ ...store, readdir: async () => [records[0].id + '.json'],
    readTextFiles: () => assert.fail('a single record needs no batch lookup') }), [records[0]]);
  const missing = 'bad.json';
  await assert.rejects(read({ ...store, readdir: async () => [records[0].id + '.json', missing] }),
    { code: 'ENOENT', path: path.join(dir, missing) });
  for (const [text, error] of [['{', SyntaxError], ['null', /Invalid generation telemetry record/],
    [JSON.stringify(records[1]), /Invalid generation telemetry record/],
    [JSON.stringify({ ...records[0], version: 2 }), /Invalid generation telemetry record/]]) {
    await store.withLease(() => store.writeFile(file(records[0]), text));
    await assert.rejects(read(), error);
  }
});

test('recovery denominators exclude untried and unknown retries; category cohorts deduplicate garments', () => {
  const records = [
    attempt('success', 1, 'succeeded'),
    attempt('recovered', 1, 'refused'), attempt('recovered', 2, 'succeeded'),
    attempt('hard', 1, 'refused'), attempt('hard', 2, 'refused'), attempt('hard', 3, 'refused'),
    attempt('untried', 1, 'refused'),
    attempt('unknown', 1, 'refused'), attempt('unknown', 2, 'unknown'),
    attempt('technical', 1, 'technical_failure'),
    { ...context, kind: 'manual', episodeId: 'hard', action: 'uploaded', at: '2026-09-21T01:00:00Z' },
    { ...context, kind: 'manual', episodeId: 'hard', action: 'approved', at: '2026-09-21T01:01:00Z' },
  ];
  const report = summarizeTelemetry(records);
  assert.deepEqual(report.overall.firstAttemptSuccess, { numerator: 1, denominator: 6, rate: 1 / 6 });
  assert.deepEqual(report.overall.eventualRetryRecovery, { numerator: 1, denominator: 2, rate: 0.5 });
  assert.equal(report.overall.secondAttemptRecovery.rate, 0.5);
  assert.equal(report.overall.observedHardRefusal.numerator, 1);
  assert.equal(report.overall.recoveryAmongAllInitiallyRefused.denominator, 4);
  assert.equal(report.overall.unknownAttempts, 1);
  assert.equal(report.overall.refusedWithoutRetry, 1);
  assert.equal(report.overall.manualAfterRefusalEpisodes, 1);
  assert.equal(report.overall.manualApprovedEpisodes, 1);
  assert.equal(report.cohorts.find(c => c.category === 'subtype:bodysuit').episodes, 6);
  const multi = summarizeTelemetry([attempt('multi', 1, 'refused', { garments: [garment, { ...garment, id: 'body2' }] })]);
  assert.equal(multi.cohorts.find(c => c.category === 'subtype:bodysuit').episodes, 1);
  assert.equal(summarizeTelemetry([]).overall.firstAttemptSuccess.rate, null);
});

test('changed models and prompts remain visible without crediting a different model with recovery', () => {
  const report = summarizeTelemetry([attempt('changed', 1, 'refused'), attempt('changed', 2, 'succeeded', { model: 'other', promptHash: 'changed' })]);
  assert.equal(report.overall.eventualRetryRecovery.rate, 1);
  assert.equal(report.overall.sameModelRetryRecovery.rate, 0);
  assert.equal(report.overall.retriesWithChangedInputs, 1);
  assert.equal(report.cohorts[0].model, 'model', 'episode attributed to initial model');
});


test('missing telemetry cannot masquerade as first-attempt success or a second-attempt recovery', () => {
  const report = summarizeTelemetry([attempt('missing-first', 2, 'succeeded'), attempt('missing-second', 1, 'refused'), attempt('missing-second', 3, 'succeeded')]);
  assert.equal(report.overall.incompleteEpisodes, 2);
  assert.equal(report.overall.firstAttemptSuccess.denominator, 1);
  assert.equal(report.overall.firstAttemptSuccess.numerator, 0);
  assert.equal(report.overall.secondAttemptRecovery.denominator, 0);
  assert.equal(report.overall.eventualRetryRecovery.rate, 1);
});

test('attempts record request settings, moderation details and token usage for the report', async t => {
  const dir = await fixture(t);
  const attempt = generationAttempt(dir, context);
  await attempt.start({ model: 'gpt-image-2.6-sunburst', baseUrl: 'https://provider.invalid', prompt: 'prompt', settings: { complexity: 'low', moderation: 'low', markup: true } });
  attempt.observe({ status: 400 }, { error: { code: 'moderation_blocked', moderation_details: { moderation_stage: 'output', categories: ['sexual', 'https://secret.invalid'] } },
    usage: { input_tokens: 330, input_tokens_details: { image_tokens: 300, text_tokens: 30 }, output_tokens: 1000, output_tokens_details: { image_tokens: 900, text_tokens: 100 } } });
  await attempt.finish(false, new Error('PRIVATE ERROR'));
  const [record] = await readTelemetry(dir);
  assert.deepEqual([record.complexity, record.moderation, record.markup, record.moderationStage, record.moderationCategories], ['low', 'low', true, 'output', ['sexual']]);
  assert.deepEqual(record.usage, { inputImageTokens: 300, inputTextTokens: 30, outputImageTokens: 900 });
  const report = summarizeTelemetry([
    record,
    attempt2('episode-a', { complexity: 'high', usage: { inputImageTokens: 100, inputTextTokens: 10, outputImageTokens: 800 } }, 4),
    attempt2('episode-b', { complexity: 'high', usage: { inputImageTokens: 300, inputTextTokens: 30, outputImageTokens: 1000 } }, 8),
    attempt2('episode-c', { complexity: 'low', usage: null }, 2),
  ]);
  assert.deepEqual(report.moderationCategories.map(row => [row.moderationStage, row.category, row.count]), [['output', 'sexual', 1]]);
  assert.equal(report.apiOutcomes.find(row => row.outcome === 'refused').moderationStage, 'output');
  const high = report.imageUsage.find(row => row.complexity === 'high');
  assert.deepEqual([high.candidates, high.medianSeconds, high.meanInputImageTokens, high.meanInputTextTokens, high.meanOutputImageTokens], [2, 6, 200, 20, 900]);
  const low = report.imageUsage.find(row => row.complexity === 'low');
  assert.deepEqual([low.candidates, low.medianSeconds, low.meanOutputImageTokens], [1, 2, null]);
  assert.ok(report.cohorts.some(row => row.complexity === 'high' && row.moderation === null && row.markup === false && row.category === 'all'));
  assert.ok(report.cohorts.some(row => row.complexity === 'low' && row.moderation === 'low' && row.markup === true));
});

test('records from before these settings still load and report as unset', () => {
  const report = summarizeTelemetry([attempt('old', 1, 'succeeded')]);
  assert.deepEqual([report.cohorts[0].complexity, report.cohorts[0].moderation, report.cohorts[0].markup], [null, null, false]);
  assert.equal(report.imageUsage[0].meanOutputImageTokens, null);
});

test('copied or ID-mismatched telemetry files fail visibly instead of biasing rates', async t => {
  const dir = await fixture(t);
  const first = generationAttempt(dir, context);
  await first.start({ model: 'test-model', baseUrl: 'https://provider.invalid', prompt: 'p1' });
  first.observe({ status: 400 }, { error: { code: 'moderation_blocked' } });
  await first.finish(false, new Error('refused'));
  const second = generationAttempt(dir, { ...context, episodeId: 'episode2' });
  await second.start({ model: 'test-model', baseUrl: 'https://provider.invalid', prompt: 'p2' });
  await second.finish(true);
  await manualTelemetry(dir, context, 'upload1', 'uploaded');
  assert.equal((await readTelemetry(dir)).length, 3);

  const telemetryDir = path.join(dir, 'generation-telemetry');
  const [refusal] = (await readTelemetry(dir)).filter(r => r.outcome === 'refused');
  const copyPath = path.join(telemetryDir, `${refusal.id}-1.json`);
  await fs.writeFile(copyPath, JSON.stringify(refusal));
  await assert.rejects(readTelemetry(dir), /Invalid generation telemetry record/);
  await fs.rm(copyPath);

  const mismatchedPath = path.join(telemetryDir, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json');
  await fs.writeFile(mismatchedPath, JSON.stringify({ ...refusal, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }));
  await assert.rejects(readTelemetry(dir), /Invalid generation telemetry record/);
  await fs.rm(mismatchedPath);

  assert.equal((await readTelemetry(dir)).length, 3);
});

function attempt2(episodeId, extra, seconds) {
  return attempt(episodeId, 1, 'succeeded', { ...extra, finishedAt: new Date(Date.parse('2026-09-21T00:00:01.000Z') + seconds * 1000).toISOString() });
}

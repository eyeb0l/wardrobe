import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import sharp from 'sharp';
import { inspectProductBackground, applyProductMask } from './product-cutout.mjs';
import { prepareOriginalCutout } from '../src/background-removal.mjs';
import { wardrobeImportApi } from './import-job-api.mjs';

async function fixture(background = '#fff') {
  const item = await sharp({ create: { width: 50, height: 65, channels: 4, background: '#293d52' } }).png().toBuffer();
  return sharp({ create: { width: 100, height: 120, channels: 4, background } }).composite([{ input: item, left: 25, top: 30 }]).png().toBuffer();
}
const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
const url = bytes => `data:image/png;base64,${bytes.toString('base64')}`;

test('detects meaningful transparency, not just an alpha channel', async () => {
  assert.equal((await inspectProductBackground(await fixture(transparent))).transparent, true);
  assert.equal((await inspectProductBackground(await fixture())).transparent, false);
  for (const background of [transparent, '#ffffff', '#777777']) {
    const blank = await sharp({ create: { width: 100, height: 100, channels: 4, background } }).png().toBuffer();
    assert.deepEqual(await inspectProductBackground(blank), { transparent: false, plain: false });
  }
});
test('product backgrounds include uniform grey, off-white and black', async () => {
  for (const color of ['#eeeeea', '#777777', '#000000']) assert.equal((await inspectProductBackground(await fixture(color))).plain, true);
});
test('mask changes only alpha, preserving original colors and dimensions', async () => {
  const original = await fixture();
  const mask = await sharp(await fixture(transparent)).extractChannel(3).png().toBuffer();
  const out = await applyProductMask(original, url(mask));
  const before = await sharp(original).raw().toBuffer();
  const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 100); assert.equal(info.height, 120);
  for (let i = 0; i < data.length; i += 4) assert.deepEqual(data.subarray(i, i + 3), before.subarray(i, i + 3));
  assert.equal(data[3], 0);
  assert.equal(data[(60 * 100 + 50) * 4 + 3], 255);
});
test('invalid, empty, solid, mismatched and oversized masks fail before saving', async () => {
  const original = await fixture();
  const blank = async (color, width = 100) => sharp({ create: { width, height: 120, channels: 3, background: color } }).png().toBuffer();
  await assert.rejects(applyProductMask(original, url(await blank('#fff', 80))), { status: 400, message: /does not match this image/ });
  await assert.rejects(applyProductMask(original, `data:image/png;base64,${'a'.repeat(3 * 1024 * 1024)}`), { status: 400, message: /smaller than 2 MB/ });
  for (const value of ['no mask', url(Buffer.from('not png')), url(await blank('#000')), url(await blank('#fff'))]) {
    await assert.rejects(applyProductMask(original, value), error => error.status === 400);
  }
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function padPngToBytes(png, targetBytes) {
  const dataLength = targetBytes - png.length - 12;
  assert.ok(dataLength >= 0, `base PNG (${png.length}) exceeds target (${targetBytes})`);
  const typeAndData = Buffer.alloc(4 + dataLength);
  typeAndData.write('waRd', 0, 'ascii');
  const chunk = Buffer.alloc(12 + dataLength);
  chunk.writeUInt32BE(dataLength, 0);
  typeAndData.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(typeAndData), 4 + typeAndData.length);
  return Buffer.concat([png.subarray(0, png.length - 12), chunk, png.subarray(png.length - 12)]);
}

test('wide originals accept the worker rounded mask size and reject genuinely distorted masks', async () => {
  const original = await sharp({ create: { width: 4096, height: 513, channels: 4, background: '#ffffff' } }).png().toBuffer();
  const makeMask = async (width, height) => {
    const item = await sharp({ create: { width: Math.floor(width / 2), height: Math.floor(height / 2), channels: 3, background: '#ffffff' } }).png().toBuffer();
    return sharp({ create: { width, height, channels: 3, background: '#000000' } })
      .composite([{ input: item, left: Math.floor(width / 4), top: Math.floor(height / 4) }])
      .png().toBuffer();
  };
  const out = await applyProductMask(original, url(await makeMask(2048, 257)));
  const meta = await sharp(out).metadata();
  assert.deepEqual([meta.width, meta.height], [4096, 513]);
  for (const [width, height] of [[2048, 300], [2048, 256], [1000, 257]]) {
    await assert.rejects(applyProductMask(original, url(await makeMask(width, height))), error => error.status === 400);
  }
});

test('mask size limit enforces exact 2 MiB decoded bytes, rejecting one byte over', async () => {
  const original = await fixture();
  const baseMask = await sharp(await fixture(transparent)).extractChannel(3).png().toBuffer();
  const limit = 2 * 1024 * 1024;
  const exact = padPngToBytes(baseMask, limit);
  const over = padPngToBytes(baseMask, limit + 1);
  assert.equal(exact.toString('base64').length, over.toString('base64').length);
  const out = await applyProductMask(original, url(exact));
  assert.equal((await sharp(out).metadata()).format, 'png');
  await assert.rejects(applyProductMask(original, url(over)), error => error.status === 400);
});

test('browser prepareOriginalCutout and server use-original agree on borderline full-size and half-size PNGs', async (t) => {
  async function rectPng(width, height, rx, ry, rw, rh, bg = [0, 0, 0, 0]) {
    const raw = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const inside = x >= rx && x < rx + rw && y >= ry && y < ry + rh;
      raw.set(inside ? [80, 100, 120, 255] : bg, (y * width + x) * 4);
    }
    return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
  }
  async function maskPng(width, height, rx, ry, rw, rh) {
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const inside = x >= rx && x < rx + rw && y >= ry && y < ry + rh;
      raw.set(inside ? [255, 255, 255] : [0, 0, 0], (y * width + x) * 3);
    }
    return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  }

  const root = await mkdtemp(path.join(os.tmpdir(), 'wardrobe-bg-align-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'identity.png'), await sharp({ create: { width: 80, height: 100, channels: 3, background: '#aaa' } }).png().toBuffer());

  let imageEdits = 0;
  let currentMask = null;
  let workerRuns = 0;
  const origGlobals = {
    fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    document: globalThis.document,
    Worker: globalThis.Worker,
    FileReader: globalThis.FileReader,
  };
  t.after(() => Object.assign(globalThis, origGlobals));

  const plugin = wardrobeImportApi({
    env: { OPENAI_API_KEY: 'test-key', OPENAI_API_BASE_URL: 'https://bg-align.invalid', WARDROBE_DATA_DIR: path.join(root, 'data'), WARDROBE_MODEL_REFERENCE: 'identity.png' },
  });
  await plugin.configResolved({ root });
  let handler;
  plugin.configureServer({ middlewares: { use(fn) { handler = fn; } } });

  async function call(method, reqUrl, payload) {
    const req = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]);
    Object.assign(req, { method, url: reqUrl, headers: { host: 'localhost:5173', ...(payload === undefined ? {} : { 'content-type': 'application/json' }) } });
    let result;
    const res = { statusCode: 200, setHeader() {}, end(value) { result = Buffer.isBuffer(value) ? value : JSON.parse(value); } };
    await handler(req, res, () => assert.fail('Unexpected fallthrough'));
    return { status: res.statusCode, body: result };
  }

  globalThis.fetch = async (reqUrl) => {
    const target = String(reqUrl);
    if (target.endsWith('/responses')) {
      return Response.json({ output_text: JSON.stringify({ isCleanProductShot: false, items: [{ name: 'Item', part: 'upperbody', color: '#506478', secondaryColor: null, tags: [], boundingBox: { x: 0, y: 0, width: 1000, height: 1000 } }] }) });
    }
    if (target.endsWith('/images/edits')) { imageEdits++; throw new Error('unexpected extraction charge'); }
    const res = await call('GET', target);
    return { ok: res.status === 200, status: res.status, blob: async () => new Blob([res.body], { type: 'image/png' }) };
  };
  globalThis.createImageBitmap = async (blob) => {
    const bytes = Buffer.from(await blob.arrayBuffer());
    const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { width: info.width, height: info.height, data, close() {} };
  };
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      let drawn = null;
      const canvas = {
        width: 0, height: 0,
        getContext() {
          return {
            drawImage(source, _x, _y, w, h) {
              assert.equal(w, source.width, 'browser check must inspect full stored resolution');
              assert.equal(h, source.height, 'browser check must inspect full stored resolution');
              drawn = source.data;
            },
            getImageData() { return { data: drawn }; },
          };
        },
      };
      return canvas;
    },
  };
  globalThis.Worker = class {
    postMessage() {
      workerRuns++;
      queueMicrotask(() => this.onmessage?.({ data: { mask: new Blob([currentMask], { type: 'image/png' }) } }));
    }
    terminate() {}
  };
  globalThis.FileReader = class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = `data:image/png;base64,${Buffer.from(buf).toString('base64')}`;
        this.onload?.();
      });
    }
  };

  const cases = [
    // 02-08 borderline 640x640 (server transparent=false) and its 320x320 half-size copy (transparent=true)
    { name: '02-08 full 640x640', png: await rectPng(640, 640, 0, 204, 480, 232), mask: await maskPng(640, 640, 0, 204, 480, 232), expectMask: true },
    { name: '02-08 half 320x320', png: await rectPng(320, 320, 0, 102, 240, 116), mask: await maskPng(320, 320, 0, 102, 240, 116), expectMask: false },
    // 08-02 borderline 640x432 (server transparent=false) and its 320x216 half-size copy (transparent=true)
    { name: '08-02 full 640x432', png: await rectPng(640, 432, 180, 8, 280, 414), mask: await maskPng(640, 432, 180, 8, 280, 414), expectMask: true },
    { name: '08-02 half 320x216', png: await rectPng(320, 216, 90, 4, 140, 207), mask: await maskPng(320, 216, 90, 4, 140, 207), expectMask: false },
    // Fully opaque photo (must run worker) and unambiguous transparent cutout (must skip worker)
    { name: 'fully opaque', png: await rectPng(400, 400, 100, 100, 200, 200, [240, 240, 240, 255]), mask: await maskPng(400, 400, 100, 100, 200, 200), expectMask: true },
    { name: 'unambiguous transparent', png: await rectPng(400, 400, 100, 100, 200, 200), mask: await maskPng(400, 400, 100, 100, 200, 200), expectMask: false },
  ];

  for (const item of cases) {
    const serverVerdict = await inspectProductBackground(item.png);
    assert.equal(serverVerdict.transparent, !item.expectMask, `${item.name} server verdict`);
    const created = await call('POST', '/api/import/jobs', { imageBase64: item.png.toString('base64') });
    assert.equal(created.status, 202);
    const job = created.body.jobs[0];
    if (item.expectMask) {
      // Server validation still rejects missing mask with HTTP 400.
      const rejected = await call('POST', `/api/import/jobs/${job.id}/stages/crop/use-original`, { confirmOriginal: true });
      assert.equal(rejected.status, 400, `${item.name} server rejects omitted mask`);
    }
    const runsBefore = workerRuns;
    currentMask = item.mask;
    const prepared = await prepareOriginalCutout(job.originalAssetUrl);
    assert.equal(Boolean(prepared.maskDataUrl), item.expectMask, `${item.name} browser mask decision`);
    assert.equal(workerRuns - runsBefore, item.expectMask ? 1 : 0, `${item.name} worker invocations`);
    const completed = await call('POST', `/api/import/jobs/${job.id}/stages/crop/use-original`, { ...prepared, confirmOriginal: true });
    assert.equal(completed.status, 200, `${item.name} completes without 400: ${JSON.stringify(completed.body)}`);
    assert.equal(completed.body.stages.garment.status, 'review');
    assert.equal(completed.body.stages.garment.backgroundRemoved, item.expectMask);
  }
  assert.equal(imageEdits, 0, 'all borderline and manual originals complete without an extraction charge');
});

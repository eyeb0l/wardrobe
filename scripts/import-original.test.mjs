import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import sharp from "sharp";
import { outsideRequestLease } from "../server/request-lease.mjs";
import { CLOUD_ROOT, createCloudStore } from "./cloud-store.mjs";
import { wardrobeImportApi } from "./import-job-api.mjs";
import { withStorage } from "./storage-fs.mjs";
import { testBlob, testDatabase } from "./test-helpers/cloud-fixtures.mjs";

const api = "/api/import/jobs";
const original = job => `${CLOUD_ROOT}/jobs/${job.id}/original.png`;

async function harness(t) {
  const queries = [];
  const { pg, database } = testDatabase(t, (sql, values) => {
    queries.push(sql.includes("wardrobe_fs_mutate") ? values[1] : sql);
  });
  const { blob, blobs } = testBlob();
  const store = createCloudStore({ database, blob });
  await store.initialize();
  const pixels = Buffer.alloc(256 * 128 * 3);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * i + Math.floor(i / 768)) % 251;
  const png = await sharp(pixels, { raw: { width: 256, height: 128, channels: 3 } }).png().toBuffer();
  const reference = `${CLOUD_ROOT}/model-reference.png`;
  await store.withLease(() => store.writeFile(reference, png));
  let items;
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, "https://wardrobe-test.invalid/responses");
    return Response.json({ output_text: JSON.stringify({ items, isCleanProductShot: false }) });
  });
  async function request(method, url, input, status = 200) {
    const plugin = wardrobeImportApi({
      serverless: true, readOnly: method === "GET",
      env: { OPENAI_API_KEY: "test-key", OPENAI_API_BASE_URL: "https://wardrobe-test.invalid",
        WARDROBE_DATA_DIR: CLOUD_ROOT, WARDROBE_MODEL_REFERENCE: reference },
      async outsideLease(callback, validate) {
        const result = await outsideRequestLease(store, url, callback, validate);
        queries.length = 0; // Count only persistence after detection and lease reacquisition.
        return result;
      },
    });
    await plugin.configResolved({ root: CLOUD_ROOT });
    let route, result;
    plugin.configureServer({ middlewares: { use(value) { route = value; } } });
    const req = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []), {
      method, url, headers: { "content-type": "application/json" },
    });
    const res = { setHeader() {}, statusCode: 200, end(value) { result = Buffer.isBuffer(value) ? value : JSON.parse(value); } };
    await route(req, res, () => assert.fail("Unexpected middleware fallthrough"));
    assert.equal(res.statusCode, status, result?.error);
    return result;
  }
  async function upload(count, status = 202) {
    items = Array.from({ length: count }, (_, i) => ({
      name: `Item ${i}`, part: "upperbody", color: "#777777", secondaryColor: null, tags: ["plain"],
      boundingBox: { x: i * 125, y: 0, width: 125, height: 1000 },
    }));
    const start = blobs.size;
    const { jobs } = await request("POST", api, { imageBase64: png.toString("base64") }, status);
    const puts = [...blobs.values()].slice(start);
    return { jobs, puts };
  }
  return { pg, store, png, queries, request, upload, cold: () => createCloudStore({ database, blob }) };
}

test("hosted detection stores one original per photo and a separate crop per item", async t => {
  const { store, png, queries, request, upload } = await harness(t);
  await store.withLease(() => withStorage(store, async () => {
    const identities = new Set();
    for (const count of [0, 1, 2, 8]) {
      const { jobs, puts } = await upload(count);
      assert.equal(jobs.length, count);
      assert.equal(queries.length, count ? 5 * count + 1 : 0);
      assert.equal(queries.filter(operation => operation === "copy").length, Math.max(0, count - 1));
      assert.equal(puts.length, count ? count + 1 : 0);
      if (!count) continue;
      assert.deepEqual(puts[0], png);
      assert.equal(new Set(jobs.map(job => job.id)).size, count);
      const identity = await store.imageIdentity(original(jobs[0]));
      assert.ok(!identities.has(identity));
      identities.add(identity);
      for (const [i, job] of jobs.entries()) {
        assert.equal(job.metadata.name, `Item ${i}`);
        assert.equal(job.originalAssetUrl, `/api/import/assets/${job.id}/original.png`);
        assert.equal(await store.imageIdentity(original(job)), identity);
        assert.deepEqual(await request("GET", job.originalAssetUrl), png);
        const left = Math.max(0, i * 32 - 12);
        const width = Math.min(256, (i + 1) * 32 + 12) - left;
        const expected = await sharp(png).extract({ left, top: 0, width, height: 128 }).png().toBuffer();
        assert.deepEqual(puts[i + 1], expected);
        assert.deepEqual(await request("GET", job.stages.crop.assetUrl), expected);
      }
    }
  }));
});

test("replacing and rejecting the first job leaves the sibling's original readable for retry", async t => {
  const { store, png, upload, request, cold } = await harness(t);
  await store.withLease(() => withStorage(store, async () => {
    const { jobs: [first, sibling] } = await upload(2);
    const { etag } = await store.originalImage(original(first));
    assert.equal((await store.originalImage(original(sibling))).etag, etag);
    await store.writeFile(original(first), await request("GET", first.stages.crop.assetUrl));
    assert.notEqual(await store.imageIdentity(original(first)), await store.imageIdentity(original(sibling)));
    await request("POST", `${api}/${first.id}/stages/crop/reject`, {});
    await assert.rejects(store.stat(original(first)), { code: "ENOENT" });
    assert.deepEqual(await withStorage(cold(), () => request("GET", sibling.originalAssetUrl)), png);
    const retry = await request("POST", `${api}/${sibling.id}/detection/retry`, { requestId: randomUUID() });
    assert.equal(retry.detectionRetry.candidates.length, 2);
  }));
});

test("a lost writer cannot copy an original or publish the second job", async t => {
  const { store, pg, upload, png, queries } = await harness(t);
  const copy = store.copyFile;
  const attempted = t.mock.method(store, "copyFile", async (source, target) => {
    await pg.query("UPDATE wardrobe_storage_lease SET expires_at = '-infinity'");
    await copy(source, target);
  });
  await assert.rejects(store.withLease(() => withStorage(store, async () => {
    const { puts } = await upload(3, 503);
    assert.equal(puts.length, 2);
    assert.equal(queries.at(-1), "copy", "no fallback writes");
  })), { code: "ESTALE" });
  assert.equal(attempted.mock.callCount(), 1);
  const [source, target] = attempted.mock.calls[0].arguments;
  assert.deepEqual(await store.readFile(source), png);
  assert.equal(JSON.parse(await store.readFile(path.join(path.dirname(source), "job.json"), "utf8")).metadata.name, "Item 0");
  assert.deepEqual(await store.readdir(path.dirname(target)), []);
});

test("adapters without immutable image identity or copy support still write every original", async t => {
  const { store, upload, png } = await harness(t);
  for (const missing of ["imageIdentity", "copyFile"]) {
    const { puts } = await store.withLease(() => withStorage({ ...store, [missing]: undefined }, () => upload(2)));
    assert.equal(puts.length, 4);
    assert.deepEqual(puts[0], png);
    assert.deepEqual(puts[2], png);
  }
});

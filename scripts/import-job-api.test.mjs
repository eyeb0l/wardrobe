import { readTelemetry, summarizeTelemetry } from "./generation-telemetry.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as fileSystem from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import sharp from "sharp";
import { buildGarmentPrompt, chooseChromaKey, wardrobeImportApi } from "./import-job-api.mjs";
import { buildModeledMarkupPrompt, buildModeledPhotoPrompt, buildModeledSettingPrompt } from "./modeled-photo-prompts.mjs";
import { withStorage } from "./storage-fs.mjs";
import { decisionsResponse } from "./test-helpers/decisions-response.mjs";

test("chroma selection protects either recorded garment color", () => {
  for (const [primary, secondary, expected] of [
    ["#00ff00", "#ff00ff", "#00ffff"],
    ["#ff00ff", "#00ffff", "#00ff00"],
    ["#00ffff", "#00ff00", "#ff00ff"],
  ]) {
    assert.equal(chooseChromaKey(primary, secondary), expected);
    assert.equal(chooseChromaKey(secondary, primary), expected);
  }
  assert.match(chooseChromaKey("invalid", null), /^#[0-9a-f]{6}$/);
});

async function harness(t, env = {}, beforePaidCall, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-model-test-"));
  // Review can be persisted just before the background task finishes telemetry.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  // Never read .env or allow a real network request in these tests.
  for (const name of [
    "OPENAI_DETECTION_MODEL", "OPENAI_IMAGE_MODEL", "OPENAI_VISION_MODEL", "OPENAI_GARMENT_MODEL", "OPENAI_MODELED_MODEL",
    "OPENAI_IMAGE_QUALITY", "OPENAI_IMAGE_COMPLEXITY", "OPENAI_GARMENT_COMPLEXITY", "OPENAI_MODELED_COMPLEXITY", "OPENAI_MARKUP_COMPLEXITY",
    "OPENAI_DECISIONS_MODEL", "WARDROBE_DECISIONS_ENABLED",
  ]) {
    const previous = process.env[name];
    delete process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const source = await sharp({ create: { width: 96, height: 128, channels: 3, background: "#777777" } }).png().toBuffer();
  const identity = await sharp({ create: { width: 80, height: 100, channels: 3, background: "#aaaaaa" } }).png().toBuffer();
  await writeFile(path.join(root, "identity.png"), identity);
  const requests = [];
  const imageReads = [];
  const libraryReads = [];
  let failCandidateSave = false;
  let jobSavedHook;
  let beforeRename;
  const storage = { ...fileSystem, async readFile(filename, ...args) {
    const bytes = await fileSystem.readFile(filename, ...args);
    if (/\.(?:png|jpe?g|webp)$/i.test(String(filename))) imageReads.push({ file: String(filename), bytes: Buffer.byteLength(bytes) });
    if (path.basename(String(filename)) === "library.json") libraryReads.push(String(filename));
    return bytes;
  }, async rename(source, destination) {
    await beforeRename?.(destination);
    await fileSystem.rename(source, destination);
    if (jobSavedHook && path.basename(destination) === 'job.json') {
      await jobSavedHook(JSON.parse(await fileSystem.readFile(destination, 'utf8')));
    }
  }, async writeFile(filename, data, ...args) {
    // Job saves write a temporary sibling first; fail that write.
    if (failCandidateSave && /job\.json|\.tmp$/.test(String(filename)) && String(data).includes('"detectionRetry":')) {
      failCandidateSave = false;
      throw Object.assign(new Error("Simulated candidate persistence failure"), { code: "EIO" });
    }
    return fileSystem.writeFile(filename, data, ...args);
  } };
  let analysisResult = [{ name: "Grey top", part: "upperbody", color: "#777777", secondaryColor: null, tags: ["short sleeve"], boundingBox: { x: 100, y: 100, width: 800, height: 800 } }];
  let isCleanProductShot = false;
  let decisionResponse;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.startsWith("https://wardrobe-test.invalid/"));
    assert.equal(options.headers.Authorization, "Bearer test-key");
    if (url.endsWith("/decisions")) {
      const request = JSON.parse(options.body);
      requests.push({ type: "decision", request });
      return decisionResponse ? decisionResponse(request, options) : Response.json(decisionsResponse(request));
    }
    if (url.endsWith("/responses")) {
      const request = JSON.parse(options.body);
      if (request.text.format.name === "wardrobe_modeled_setting") {
        requests.push({ type: "setting", request });
        return Response.json({ output_text: JSON.stringify({ setting: `An invented location for photograph ${requests.filter(entry => entry.type === "setting").length}, with natural light and spatial depth.` }) });
      }
      requests.push({ type: "analysis", request });
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ items: analysisResult, isCleanProductShot }) }] }] });
    }
    assert.ok(url.endsWith("/images/edits"));
    const form = options.body;
    const images = await Promise.all(form.getAll("image[]").map(async (image) => ({ name: image.name, data: Buffer.from(await image.arrayBuffer()) })));
    requests.push({ type: "edit", form, images });
    let output = source;
    if (images.length === 1) {
      assert.equal(form.get("background"), "transparent");
      assert.match(form.get("prompt"), /truly transparent background/);
      const pixels = Buffer.alloc(64 * 64 * 4);
      for (let y = 12; y < 52; y++) for (let x = 16; x < 48; x++) {
        const i = (y * 64 + x) * 4;
        pixels.set([119, 119, 119, 253], i);
      }
      output = await sharp(pixels, { raw: { width: 64, height: 64, channels: 4 } }).png().toBuffer();
    }
    return Response.json({ data: [{ b64_json: output.toString("base64") }] });
  });
  const plugin = wardrobeImportApi({ ...options, beforePaidCall, env: {
    OPENAI_API_KEY: "test-key", OPENAI_API_BASE_URL: "https://wardrobe-test.invalid",
    WARDROBE_DATA_DIR: path.join(root, "data"), WARDROBE_MODEL_REFERENCE: "identity.png", ...env,
  } });
  await plugin.configResolved({ root });
  let handler;
  plugin.configureServer({ middlewares: { use(value) { handler = value; } } });
  async function request(method, url, payload, expectedStatus, headers = {}) {
    const req = Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []);
    Object.assign(req, { method, url, headers: { ...(payload ? { 'content-type': 'application/json' } : {}), ...headers } });
    let result;
    const res = { statusCode: 200, setHeader() {}, end(value) { result = Buffer.isBuffer(value) ? value : JSON.parse(value); } };
    await withStorage(storage, () => handler(req, res, () => assert.fail("Unexpected middleware fallthrough")));
    if (Array.isArray(expectedStatus)) assert.ok(expectedStatus.includes(res.statusCode), `${res.statusCode}: ${JSON.stringify(result)}`);
    else if (expectedStatus) assert.equal(res.statusCode, expectedStatus, JSON.stringify(result));
    else assert.ok(res.statusCode < 300, JSON.stringify(result));
    return result;
  }
  async function waitForStage(id, stage) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const job = JSON.parse(await readFile(path.join(root, "data", "jobs", id, "job.json"), "utf8"));
      assert.notEqual(job.stages[stage].status, "failed", job.stages[stage].error);
      if (job.stages[stage].status === "review") return job;
      await delay(25);
    }
    assert.fail(`Timed out waiting for ${stage}`);
  }
  async function regenerateGarment(id, payload) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const result = await request("POST", `/api/import/jobs/${id}/stages/garment/regenerate`, payload, [202, 409]);
      if (!result.error) return result;
      assert.equal(result.error, "Garment generation is already running");
      await delay(25);
    }
    assert.fail("The previous garment generation did not release its lock");
  }
  return { root, source, identity, requests, imageReads, libraryReads, request, waitForStage, regenerateGarment, setJobSavedHook(value) { jobSavedHook = value; }, setBeforeRename(value) { beforeRename = value; }, setDecisions(value) { decisionResponse = value; }, failNextCandidateSave() { failCandidateSave = true; }, setAnalysis(value, clean = false) { analysisResult = value; isCleanProductShot = clean; }, async restart() { await plugin.configResolved({ root }); } };
}

const dress = { name: "Blue dress", part: "dresses", color: "#123456", secondaryColor: null, tags: ["sleeveless"], boundingBox: { x: 250, y: 200, width: 500, height: 600 } };

async function waitForFailure(h, url, stage) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = await h.request("GET", url);
    if (job.stages[stage].status === "failed") return job;
    await delay(10);
  }
  assert.fail(`Expected failed ${stage} stage`);
}

async function approveToModeledReview(h, id, payload) {
  await h.request("POST", `/api/import/jobs/${id}/stages/crop/approve`, payload);
  await h.waitForStage(id, "garment");
  await h.request("POST", `/api/import/jobs/${id}/stages/garment/approve`, payload);
  await h.waitForStage(id, "modeled");
}

test("website imports carry product metadata through crop, cutout and modeled approval", async (t) => {
  const image = await productImage();
  const websiteRequests = [];
  const h = await harness(t, {}, undefined, { fetchWebsiteResource: async (url, { kind }) => {
    websiteRequests.push({ url, kind });
    return { url, bytes: kind === "image" ? image : Buffer.from(`<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "Blue linen dress", brand: { name: "Example" }, material: "Linen", image: "/dress.png" })}</script>`) };
  } });
  h.setAnalysis([{ ...dress, name: "Blue linen dress", tags: ["linen", "sleeveless"] }]);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { websiteUrl: "https://shop.example/dress" });
  assert.deepEqual(websiteRequests, [{ url: "https://shop.example/dress", kind: "page" }, { url: "https://shop.example/dress.png", kind: "image" }]);
  assert.equal(job.stages.crop.status, "review");
  assert.equal(job.websiteSource.material, "Linen");
  assert.equal(job.metadata.part, "dresses");
  const analysisText = h.requests[0].request.input[0].content.filter(c => c.type === "input_text").map(c => c.text).join("\n");
  assert.match(analysisText, /at most ONE item/);
  assert.match(analysisText, /untrusted retailer data/);
  assert.match(analysisText, /Blue linen dress/);
  await h.restart();
  assert.deepEqual((await h.request("GET", `/api/import/jobs/${job.id}`)).websiteSource, job.websiteSource);
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  await h.waitForStage(job.id, "garment");
  await h.request("PATCH", `/api/import/jobs/${job.id}/metadata`, { metadata: { name: "My linen dress" } });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`);
  await h.waitForStage(job.id, "modeled");
  await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/approve`);
  const library = await h.request("GET", "/api/import/wardrobe");
  assert.equal(library[0].name, "My linen dress");
  assert.deepEqual(library[0].websiteSource, job.websiteSource);
  assert.ok(library[0].image);
  assert.ok(library[0].modeledImage);
  assert.deepEqual(h.requests.filter(r => r.type === "edit").map(r => r.images.length), [1, 2]);
});

test("website detection retries reject multiple products without changing the crop or provenance", async t => {
  const image = await productImage();
  const h = await harness(t, {}, undefined, { fetchWebsiteResource: async (url, { kind }) => ({
    url, bytes: kind === "image" ? image : Buffer.from('<meta property="og:title" content="Blue dress"><meta property="og:image" content="/dress.png">'),
  }) });
  h.setAnalysis([dress]);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { websiteUrl: "https://shop.example/dress" });
  const base = `/api/import/jobs/${job.id}`;
  const initialCrop = await h.request("GET", job.stages.crop.assetUrl);
  const requestId = "00000000-0000-4000-8000-000000000030";
  h.setAnalysis([dress, { ...dress, name: "Other garment", part: "accessories_up" }]);
  await h.request("POST", `${base}/detection/retry`, { requestId }, 422);
  await h.restart();
  const failed = await h.request("GET", base);
  assert.equal(failed.detectionRetry, undefined);
  assert.equal(failed.detectionRetryAttempt.status, "failed");
  assert.deepEqual(failed.metadata, job.metadata);
  assert.deepEqual(failed.stages, job.stages);
  assert.deepEqual(failed.websiteSource, job.websiteSource);
  assert.deepEqual(await h.request("GET", job.stages.crop.assetUrl), initialCrop);
  assert.equal((await fileSystem.readdir(path.join(h.root, "data", "jobs", job.id))).some(file => file.startsWith("detection-")), false);
  await h.request("POST", `${base}/detection/accept`, { retryId: requestId, candidateId: "missing" }, 409);
  await h.request("POST", `${base}/detection/retry`, { requestId }, 409);
  assert.equal(h.requests.length, 2, "failed request remains spent across restart");
  h.setAnalysis([dress]);
  const review = await h.request("POST", `${base}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000031" });
  assert.equal(review.detectionRetry.candidates.length, 1, "a fresh single-product retry still succeeds");
  assert.deepEqual(review.websiteSource, job.websiteSource);
});

test("progress polling reads several jobs in one read-only request", async t => {
  const h = await harness(t);
  h.setAnalysis([dress, { ...dress, name: "Other garment", part: "accessories_up" }]);
  const { jobs } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const missing = "00000000-0000-4000-8000-0000000000ff";
  const requests = h.requests.length;
  const result = await h.request("GET", `/api/import/jobs?ids=${jobs[1].id},${missing},${jobs[0].id},${jobs[1].id}`);
  assert.deepEqual(result.jobs.map(job => job.id), [jobs[1].id, jobs[0].id]);
  assert.deepEqual(result.missing, [missing]);
  assert.equal(result.jobs[0].internal, undefined, "internal state stays private");
  assert.deepEqual(result.jobs[1], (await h.request("GET", `/api/import/jobs/${jobs[0].id}`)));
  assert.equal(h.requests.length, requests, "polling never contacts the provider");
  await h.request("GET", "/api/import/jobs?ids=", undefined, 400);
  await h.request("GET", "/api/import/jobs?ids=../jobs", undefined, 400);
  await h.request("GET", `/api/import/jobs?ids=${Array.from({ length: 33 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`).join(",")}`, undefined, 400);
  assert.equal((await h.request("GET", "/api/import/jobs")).length, 2, "the full list read is unchanged");
});

test("photo detection retries still allow multiple candidates", async t => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  h.setAnalysis([dress, { ...dress, name: "Other garment", part: "accessories_up" }]);
  const review = await h.request("POST", `/api/import/jobs/${job.id}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000032" });
  assert.equal(review.detectionRetry.candidates.length, 2);
});

test("website failures and ambiguous input create no jobs and spend no model credits", async (t) => {
  let downloads = 0;
  const h = await harness(t, {}, undefined, { fetchWebsiteResource: async () => { downloads++; throw Object.assign(new Error("Retailer blocked access. Upload a product photo instead."), { status: 422 }); } });
  await h.request("POST", "/api/import/jobs", { websiteUrl: "file:///etc/passwd" }, 400);
  await h.request("POST", "/api/import/jobs", { websiteUrl: "https://shop.example/item", imageBase64: h.source.toString("base64") }, 400);
  assert.equal(downloads, 0);
  const result = await h.request("POST", "/api/import/jobs", { websiteUrl: "https://shop.example/item" }, 422);
  assert.match(result.error, /Upload a product photo/);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(await h.request("GET", "/api/import/jobs"), []);
});

async function productImage(transparent = false) {
  const item = await sharp({ create: { width: 48, height: 72, channels: 4, background: "#123456" } }).png().toBuffer();
  return sharp({ create: { width: 96, height: 128, channels: 4, background: { r: 255, g: 255, b: 255, alpha: transparent ? 0 : 1 } } }).composite([{ input: item, left: 24, top: 28 }]).png().toBuffer();
}

for (const transparent of [false, true]) {
  test(`original ${transparent ? "transparent" : "white"} dress skips extraction and keeps its pixels through review/restart`, async (t) => {
    const h = await harness(t);
    const source = await productImage(transparent);
    h.setAnalysis([dress], true);
    const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: source.toString("base64") });
    assert.equal(job.canUseOriginal, true);
    assert.equal(job.metadata.part, "dresses");
    const schema = h.requests[0].request.text.format.schema;
    assert.ok(schema.required.includes("isCleanProductShot"));
    assert.ok(schema.properties.items.items.properties.part.enum.includes("dresses"));
    const alpha = await sharp(await productImage(true)).extractChannel(3).png().toBuffer();
    if (!transparent) await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/use-original`, {}, 400);
    const selected = await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/use-original`, transparent ? {} : { maskDataUrl: `data:image/png;base64,${alpha.toString("base64")}` });
    assert.equal(selected.stages.garment.backgroundRemoved, !transparent);
    assert.equal(h.requests.length, 1, "no image model called when selecting original");
    assert.equal(selected.stages.garment.status, "review");
    assert.equal(selected.stages.garment.source, "original");
    assert.equal(selected.stages.garment.attempts, 0);
    await h.restart();
    const restored = await h.request("GET", `/api/import/jobs/${job.id}`);
    assert.equal(restored.stages.garment.source, "original");
    assert.equal(h.requests.length, 1, "restart must not trigger extraction or modeled generation before approval");
    await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/use-original`, undefined, 409);
    await h.request("PATCH", `/api/import/jobs/${job.id}/metadata`, { metadata: { name: "Edited dress", part: "dresses" } });
    await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`);
    await h.waitForStage(job.id, "modeled");
    const edits = h.requests.filter((entry) => entry.type === "edit");
    assert.equal(edits.length, 1);
    assert.equal(edits[0].images.length, 2, "only modeled generation is called");
    const originalRaw = await sharp(source).ensureAlpha().raw().toBuffer();
    const mask = await sharp(alpha).greyscale().raw().toBuffer();
    if (!transparent) for (let p = 0; p < mask.length; p++) originalRaw[p * 4 + 3] = mask[p];
    assert.deepEqual(await sharp(edits[0].images[1].data).ensureAlpha().raw().toBuffer(), originalRaw);
    const records = await h.request("GET", "/api/import/wardrobe");
    assert.equal(records[0].part, "dresses");
    assert.equal(records[0].name, "Edited dress");
    const saved = await readFile(path.join(h.root, "data", "imported", `import-${job.id}-garment.png`));
    assert.deepEqual(await sharp(saved).ensureAlpha().raw().toBuffer(), originalRaw, "original dimensions and RGB are preserved; only an opaque background becomes transparent");
  });
}

test("clean product shots can still choose extraction", async (t) => {
  const h = await harness(t);
  h.setAnalysis([dress], true);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await productImage()).toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  const extracted = await h.waitForStage(job.id, "garment");
  assert.equal(extracted.stages.garment.source, "generated");
  assert.equal(h.requests.filter((entry) => entry.type === "edit").length, 1);
  assert.equal(extracted.tidyGarment, false);
  const prompt = h.requests.find(entry => entry.type === "edit").form.get("prompt");
  assert.equal(prompt, buildGarmentPrompt(job.metadata));
  assert.match(prompt, /using the reference's visible viewing angle/);
  assert.doesNotMatch(prompt, /Gentle garment tidying|gentle correction/);
});

test("gentle tidying survives restart and regeneration without bypassing garment review", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const base = `/api/import/jobs/${job.id}`;
  await h.request("POST", `${base}/stages/crop/approve`, { tidyGarment: "true" }, 400);
  assert.equal((await h.request("GET", base)).stages.crop.status, "review");
  assert.equal(h.requests.filter(entry => entry.type === "edit").length, 0);
  await h.request("POST", `${base}/stages/crop/approve`, { tidyGarment: true });
  const tidied = await h.waitForStage(job.id, "garment");
  assert.equal(tidied.tidyGarment, true);
  assert.equal(tidied.stages.modeled.status, "pending");
  assert.deepEqual(await h.request("GET", "/api/import/wardrobe"), []);
  const first = h.requests.find(entry => entry.type === "edit");
  assert.equal(first.form.get("prompt"), buildGarmentPrompt(job.metadata, { tidyGarment: true }));
  assert.equal(first.images.length, 1);
  assert.match(first.form.get("prompt"), /Preserve natural drape, soft folds/);
  assert.match(first.form.get("prompt"), /intentional pleats, gathers, ruching, structured creases/);
  assert.match(first.form.get("prompt"), /unnaturally flat appearance/);
  assert.match(first.form.get("prompt"), /Garment fidelity takes priority/);
  await h.restart();
  assert.equal((await h.request("GET", base)).tidyGarment, true);
  await h.regenerateGarment(job.id, { prompt: "Keep the sleeve seam" });
  await h.waitForStage(job.id, "garment");
  const edits = h.requests.filter(entry => entry.type === "edit");
  assert.equal(edits.length, 2);
  assert.deepEqual(edits[1].images, first.images, "retry uses the source crop, not the previous generated result");
  assert.match(edits[1].form.get("prompt"), /Gentle garment tidying/);
  assert.match(edits[1].form.get("prompt"), /User regeneration direction: Keep the sleeve seam/);
  assert.equal((await h.request("GET", base)).stages.garment.status, "review");
});

// The save gate forces the overlap regardless of machine speed. If this times
// out in a queued stage, fix the handoff: raising the review polling budget only
// hides a retry that reused the finishing task and would stay queued forever.
for (const status of ["review", "failed"]) {
  test(`garment regeneration preserves ${status} while the previous task finishes saving`, { timeout: 10_000 }, async t => {
    const h = await harness(t);
    const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
    const base = `/api/import/jobs/${job.id}`;
    let releaseSave, saved;
    const arrived = new Promise(resolve => { saved = resolve; });
    h.setJobSavedHook(record => {
      if (record.stages.garment.status !== status) return;
      h.setJobSavedHook(undefined);
      return new Promise(resolve => { releaseSave = resolve; saved(); });
    });
    t.after(() => releaseSave?.());
    const workingFetch = globalThis.fetch;
    if (status === "failed") {
      t.mock.method(globalThis, "fetch", async (url, options) => url.endsWith("/images/edits")
        ? Response.json({ error: { code: "moderation_blocked" } }, { status: 400 })
        : workingFetch(url, options));
    }
    await h.request("POST", `${base}/stages/crop/approve`, { tidyGarment: true });
    await arrived;
    await h.restart();
    const before = await h.request("GET", base);
    assert.equal(before.stages.garment.status, status);
    const conflict = await h.request("POST", `${base}/stages/garment/regenerate`, { prompt: "Keep the seam" }, 409);
    assert.equal(conflict.error, "Garment generation is already running");
    assert.deepEqual(await h.request("GET", base), before, "a rejected retry must not strand the stage in queued");
    releaseSave();
    t.mock.method(globalThis, "fetch", workingFetch);
    await h.regenerateGarment(job.id, { prompt: "Keep the seam" });
    const retried = await h.waitForStage(job.id, "garment");
    assert.equal(retried.stages.garment.attempts, 2);
    assert.equal(retried.tidyGarment, true);
    assert.equal(retried.stages.garment.prompt, "Keep the seam");
    assert.equal(retried.stages.modeled.status, "pending");
    assert.equal(h.requests.filter(entry => entry.type === "edit").length, status === "failed" ? 1 : 2);
  });
}

test("modeled generation reads only its garment and reference inputs, without downloading the unused source", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  const extracted = await h.waitForStage(job.id, "garment");
  const garmentName = path.basename(extracted.stages.garment.assetUrl);
  const garment = await readFile(path.join(h.root, "data", "jobs", job.id, garmentName));
  h.imageReads.length = 0;
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`);
  await h.waitForStage(job.id, "modeled");
  assert.equal(h.imageReads.filter(({ file }) => path.basename(file) === extracted.internal.originalFile).length, 0, "modeled attempts do not read original upload bodies");
  assert.deepEqual(h.imageReads.map(({ file }) => path.basename(file)).sort(), [garmentName, "identity.png"].sort());
  const edit = h.requests.filter((entry) => entry.type === "edit").at(-1);
  assert.deepEqual(edit.images, [{ name: "model.png", data: h.identity }, { name: "garment.png", data: garment }], "provider input images and order are unchanged");
});

test("ordinary photos, multiple items and uncertain classification cannot bypass extraction", async (t) => {
  const h = await harness(t);
  for (const scenario of [
    { items: [dress], clean: false, source: await productImage() },
    { items: [dress, { ...dress, name: "Second dress" }], clean: true, source: await productImage() },
    { items: [dress], clean: true, source: h.source },
  ]) {
    h.setAnalysis(scenario.items, scenario.clean);
    const { jobs } = await h.request("POST", "/api/import/jobs", { imageBase64: scenario.source.toString("base64"), canUseOriginal: true });
    assert.equal(jobs.length, scenario.items.length);
    for (const job of jobs) {
      assert.equal(job.canUseOriginal, false);
      await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/use-original`, undefined, 409);
    }
  }
  assert.deepEqual(h.requests.map((entry) => entry.type), ["analysis", "analysis", "analysis"]);
});

test("default models complete the import and review flow with ordered PNG references", async (t) => {
  const h = await harness(t);
  const created = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const id = created.jobs[0].id;
  const analysis = h.requests[0].request;
  assert.equal(analysis.model, "gpt-6.1-terra");
  assert.equal(analysis.text.format.strict, true);
  assert.equal(analysis.text.format.schema.properties.items.maxItems, 8);
  assert.match(analysis.input[0].content[1].image_url, /^data:image\/png;base64,/);
  assert.equal(created.jobs[0].stages.crop.status, "review");
  await approveToModeledReview(h, id);
  const edits = h.requests.filter((entry) => entry.type === "edit");
  assert.equal(edits.length, 2);
  assert.deepEqual(edits.map(({ form }) => form.get("model")), ["gpt-image-2.5-sunburst", "gpt-image-2.6-sunburst"]);
  for (const { form } of edits) {
    assert.equal(form.get("quality"), "high");
    assert.equal(form.get("output_format"), "png");
    assert.equal(form.has("input_fidelity"), false);
  }
  assert.equal(edits[0].form.get("size"), "1024x1024");
  assert.deepEqual(edits[0].images.map((image) => image.name), ["crop.png"]);
  assert.equal(edits[1].form.get("size"), "1536x1024");
  assert.deepEqual(edits[1].images.map((image) => image.name), ["model.png", "garment.png"]);
  const plan = h.requests.find(entry => entry.type === "setting").request;
  assert.equal(plan.model, "gpt-6-luna");
  assert.equal(plan.input[0].content[0].text, buildModeledSettingPrompt({ metadata: created.jobs[0].metadata }));
  const plannedGarment = Buffer.from(plan.input[0].content[1].image_url.split(",")[1], "base64");
  assert.deepEqual(await sharp(plannedGarment).raw().toBuffer(), await sharp(edits[1].images[1].data).raw().toBuffer(), "scene planning inspects the exact reviewed garment");
  assert.deepEqual(await sharp(edits[1].images[0].data).raw().toBuffer(), await sharp(h.identity).raw().toBuffer());
  const garment = await sharp(edits[1].images[1].data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(garment.data[3], 0, "cutout corner is transparent");
  assert.equal(garment.data[((32 * garment.info.width + 32) * 4) + 3], 255, "garment center is opaque");
  await h.request("POST", `/api/import/jobs/${id}/stages/modeled/approve`);
  const library = await h.request("GET", "/api/import/wardrobe");
  assert.equal(library.length, 1);
  assert.ok(library[0].modeledImage);
});

test("explicit per-stage models and quality remain configurable", async (t) => {
  const h = await harness(t, { OPENAI_DETECTION_MODEL: "gpt-6-luna", OPENAI_VISION_MODEL: "gpt-5.4-mini", OPENAI_IMAGE_MODEL: "unused-global-model", OPENAI_GARMENT_MODEL: "gpt-image-2", OPENAI_MODELED_MODEL: "gpt-image-2.5-sunburst-2026-09-08", OPENAI_IMAGE_QUALITY: "medium" });
  const created = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const id = created.jobs[0].id;
  assert.equal(h.requests[0].request.model, "gpt-6-luna");
  await approveToModeledReview(h, id);
  const edits = h.requests.filter((entry) => entry.type === "edit");
  assert.deepEqual(edits.map(({ form }) => form.get("model")), ["gpt-image-2", "gpt-image-2.5-sunburst-2026-09-08"]);
  assert.ok(edits.every(({ form }) => form.get("quality") === "medium"));
  assert.equal(h.requests.find(entry => entry.type === "setting").request.model, "gpt-5.4-mini");
});

test("scene planning receives other items' settings and fails without an image call on invalid output", async (t) => {
  const h = await harness(t);
  h.setAnalysis([dress], true);
  const create = async () => {
    const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await productImage(true)).toString("base64") });
    await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/use-original`);
    return job;
  };
  const first = await create();
  await h.request("POST", `/api/import/jobs/${first.id}/stages/garment/approve`);
  const planned = await h.waitForStage(first.id, "modeled");
  const second = await create();
  const workingFetch = globalThis.fetch;
  let planPrompt;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/responses") && JSON.parse(options.body).text.format.name === "wardrobe_modeled_setting") {
      planPrompt = JSON.parse(options.body).input[0].content[0].text;
      return Response.json({ output_text: JSON.stringify({ setting: "  " }) });
    }
    return workingFetch(url, options);
  });
  const editsBefore = h.requests.filter(entry => entry.type === "edit").length;
  await h.request("POST", `/api/import/jobs/${second.id}/stages/garment/approve`);
  const failed = await waitForFailure(h, `/api/import/jobs/${second.id}`, "modeled");
  assert.equal(failed.stages.modeled.status, "failed");
  assert.match(failed.stages.modeled.error, /Scene planning/);
  assert.equal(failed.stages.modeled.generationPrompt, null);
  assert.equal(h.requests.filter(entry => entry.type === "edit").length, editsBefore, "invalid scene never reaches image generation");
  assert.ok(JSON.parse(planPrompt.split("Context (JSON):\n")[1]).recentSettings.includes(planned.stages.modeled.setting));
});

test("empty vision results create no jobs or image requests", async (t) => {
  const h = await harness(t);
  h.setAnalysis([]);
  const created = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  assert.deepEqual(created, { jobs: [], noClothingDetected: true });
  assert.equal(h.requests.length, 1);
});

test("multi-item detection crops one normalized rotated source for uploads and retries", async t => {
  const h = await harness(t);
  const width = 300, height = 180, pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.set([x % 256, y, (x + y) % 256], (y * width + x) * 3);
  const source = await sharp(pixels, { raw: { width, height, channels: 3 } }).withMetadata({ orientation: 6 }).jpeg({ quality: 100 }).toBuffer();
  const normalized = await sharp(source).rotate().toColorspace("srgb").png().toBuffer();
  const dimensions = await sharp(normalized).metadata();
  assert.deepEqual([dimensions.width, dimensions.height], [180, 300]);
  const areas = [{ left: 0, top: 0, width: 102, height: 162 }, { left: 78, top: 138, width: 102, height: 162 }];
  const expected = await Promise.all(areas.map(area => sharp(normalized).extract(area).raw().toBuffer()));
  h.setAnalysis([
    { ...dress, boundingBox: { x: 0, y: 0, width: 500, height: 500 } },
    { ...dress, name: "Second item", boundingBox: { x: 500, y: 500, width: 500, height: 500 } },
  ]);
  let rotations = 0;
  const rotate = sharp.prototype.rotate;
  t.mock.method(sharp.prototype, "rotate", function (...args) { rotations++; return rotate.apply(this, args); });
  const { jobs } = await h.request("POST", "/api/import/jobs", { imageBase64: source.toString("base64") });
  assert.equal(jobs.length, 2); assert.equal(rotations, 1, "one normalization for the upload, regardless of item count");
  for (const [index, job] of jobs.entries()) {
    assert.equal(job.stages.crop.status, "review");
    assert.deepEqual(await sharp(await h.request("GET", job.stages.crop.assetUrl)).raw().toBuffer(), expected[index]);
    assert.deepEqual(await h.request("GET", job.originalAssetUrl), normalized);
  }
  rotations = 0;
  const retry = await h.request("POST", `/api/import/jobs/${jobs[0].id}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000030" });
  assert.equal(retry.detectionRetry.candidates.length, 2); assert.equal(rotations, 1, "retry candidates reuse one normalized source");
  for (const [index, candidate] of retry.detectionRetry.candidates.entries()) {
    assert.deepEqual(await sharp(await h.request("GET", candidate.assetUrl)).raw().toBuffer(), expected[index]);
  }
  assert.deepEqual(retry.stages, jobs[0].stages, "the current review stays unchanged until acceptance");
});

test("import publication uses one library snapshot and preserves unknown fields", async t => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  await approveToModeledReview(h, job.id);
  const libraryFile = path.join(h.root, "data", "library.json");
  const [existing] = JSON.parse(await readFile(libraryFile, "utf8"));
  await writeFile(libraryFile, JSON.stringify([{ ...existing, futureMetadata: { retained: true }, sourceAttribution: "fixture" }]));
  h.libraryReads.length = 0;
  const approved = await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/approve`);
  assert.equal(h.libraryReads.length, 1, "one read while the library mutation lock is held");
  assert.deepEqual(approved.libraryItem.futureMetadata, { retained: true });
  assert.equal(approved.libraryItem.sourceAttribution, "fixture");
  assert.equal(approved.libraryItem.name, existing.name);
  assert.equal(approved.libraryItem.image, existing.image);
  assert.match(approved.libraryItem.modeledImage, /-modeled\.png$/);
  assert.notEqual(approved.libraryItem.modeledImage, existing.modeledImage);
  const [saved] = JSON.parse(await readFile(libraryFile, "utf8"));
  assert.deepEqual(saved.futureMetadata, { retained: true });
  assert.equal(saved.sourceAttribution, "fixture");
});

test("reference discovery keeps the configured default and finds numbered PNGs in numeric order", async (t) => {
  const h = await harness(t);
  for (const name of ["model-reference-10.png", "model-reference-3.png", "model-reference-2.png", "model-reference-1.png", "unrelated.png"]) {
    await writeFile(path.join(h.root, "data", name), h.identity);
  }
  await mkdir(path.join(h.root, "data", "model-reference-4.png"));
  await symlink(path.join(h.root, "identity.png"), path.join(h.root, "data", "model-reference-5.png"));
  const config = await h.request("GET", "/api/import/config");
  assert.equal(config.ready, true);
  assert.deepEqual(config.modelReferences.map((reference) => reference.id), ["default", "model-reference-2", "model-reference-3", "model-reference-10"]);
  assert.ok(config.modelReferences.every((reference) => !Object.hasOwn(reference, "path")));
  const preview = await h.request("GET", "/api/import/model-references/model-reference-2");
  assert.equal((await sharp(preview).metadata()).format, "png");
  await h.request("GET", "/api/import/model-references/model-reference-99", undefined, 400);
  await writeFile(path.join(h.root, "data", "model-reference-6.png"), h.identity);
  const refreshed = await h.request("GET", "/api/import/config");
  assert.ok(refreshed.modelReferences.some((reference) => reference.id === "model-reference-6"), "new photos appear without a server restart");
});

test("reference discovery keeps path checks for injected stores and nonstandard defaults", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-reference-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const standard = path.join(data, "model-reference.png");
  const numbered = path.join(data, "model-reference-2.png");
  async function config(store, reference = standard, serverless = true) {
    const plugin = wardrobeImportApi({ serverless, readOnly: true, env: {
      WARDROBE_DATA_DIR: data, WARDROBE_MODEL_REFERENCE: reference,
    } });
    await plugin.configResolved({ root });
    return callPluginWithStorage(plugin, store, "GET", "/api/import/config", undefined, 200);
  }
  const store = { ...fileSystem, root: data, hasSymlinks: false };
  assert.deepEqual((await config(store)).modelReferences, [], "missing directory");
  await mkdir(data);
  await writeFile(numbered, "fixture");
  const custom = await config(store, numbered);
  assert.deepEqual(custom.modelReferences.map(({ id, editable }) => [id, editable]), [["default", false]]);

  await writeFile(standard, "default");
  for (const [adapter, serverless] of [[{ ...store, root }, true], [store, false]]) {
    const realpath = t.mock.fn(fileSystem.realpath);
    await config({ ...adapter, realpath }, standard, serverless);
    assert.deepEqual(new Set(realpath.mock.calls.map(call => call.arguments[0])), new Set([standard, data]));
  }

  await rm(standard);
  await symlink(numbered, standard);
  const aliased = await config({ ...fileSystem, root: data });
  assert.deepEqual(aliased.modelReferences.map(({ id }) => id), ["default"], "an undeclared capability cannot bypass alias checks");
});

const referenceUpload = async (width, height, background = "#886655", format = "jpeg") =>
  `data:image/${format};base64,${(await sharp({ create: { width, height, channels: 3, background } }).withMetadata({ exif: { IFD0: { Copyright: "private-camera" } } })[format]().toBuffer()).toString("base64")}`;

test("reference photos can be replaced and added from the app without writing through links", async (t) => {
  const h = await harness(t, { WARDROBE_MODEL_REFERENCE: "data/model-reference.png" });
  const data = path.join(h.root, "data");
  const empty = await h.request("GET", "/api/import/config");
  assert.equal(empty.hasModelReference, false);
  assert.equal(empty.canSetDefaultReference, true);

  // The first default is created without a previous photo to confirm.
  const created = await h.request("PUT", "/api/import/model-references/default", { imageDataUrl: await referenceUpload(600, 800) });
  assert.equal(created.hasModelReference, true);
  assert.equal(created.ready, true);
  assert.deepEqual(created.modelReferences.map(({ id, editable }) => [id, editable]), [["default", true]]);
  const saved = await sharp(await readFile(path.join(data, "model-reference.png"))).metadata();
  assert.deepEqual([saved.format, saved.width, saved.height, saved.exif], ["png", 600, 800, undefined]);

  // Replacing requires the photo the person reviewed to still be current.
  const next = { imageDataUrl: await referenceUpload(700, 700, "#335577", "png") };
  await h.request("PUT", "/api/import/model-references/default", next, 409);
  await h.request("PUT", "/api/import/model-references/default", { ...next, previousImageUrl: "/api/import/model-references/default?v=old-1" }, 409);
  // A symlinked default is replaced by a file; the linked original is untouched.
  const original = path.join(h.root, "my-photo.png");
  await writeFile(original, h.identity);
  await rm(path.join(data, "model-reference.png"));
  await symlink(original, path.join(data, "model-reference.png"));
  const linked = await h.request("GET", "/api/import/config");
  const replaced = await h.request("PUT", "/api/import/model-references/default", { ...next, previousImageUrl: linked.modelReferences[0].imageUrl });
  assert.notEqual(replaced.modelReferences[0].imageUrl, linked.modelReferences[0].imageUrl, "a replaced photo gets a new address");
  assert.deepEqual(await readFile(original), h.identity);
  assert.equal((await sharp(await readFile(path.join(data, "model-reference.png"))).metadata()).width, 700);

  // Two confirmations of the same photo cannot both replace it.
  const reviewed = (await h.request("GET", "/api/import/config")).modelReferences[0].imageUrl;
  // Hold the first publish open so the second request checks while it is pending.
  h.setBeforeRename(async (file) => { if (path.basename(file) === "model-reference.png") { h.setBeforeRename(undefined); await delay(100); } });
  const racer = { imageDataUrl: await referenceUpload(640, 640, "#112233"), previousImageUrl: reviewed };
  const racing = await Promise.all([racer, racer].map((payload) => h.request("PUT", "/api/import/model-references/default", payload, [200, 409])));
  assert.equal(racing.filter((result) => result.error).length, 1, "exactly one concurrent replacement is refused");

  // Additional references take the next free number and can be replaced.
  const added = await h.request("POST", "/api/import/model-references", { imageDataUrl: await referenceUpload(512, 900) }, 201);
  assert.equal(added.createdReferenceId, "model-reference-2");
  await writeFile(path.join(data, "model-reference-6.png"), h.identity);
  assert.equal((await h.request("POST", "/api/import/model-references", { imageDataUrl: await referenceUpload(512, 900) }, 201)).createdReferenceId, "model-reference-7");
  const second = added.modelReferences.find(({ id }) => id === "model-reference-2");
  await h.request("PUT", "/api/import/model-references/model-reference-2", { imageDataUrl: await referenceUpload(640, 640), previousImageUrl: second.imageUrl });
  assert.equal((await sharp(await readFile(path.join(data, "model-reference-2.png"))).metadata()).width, 640);
  await h.request("PUT", "/api/import/model-references/model-reference-9", { imageDataUrl: await referenceUpload(640, 640) }, 404);

  // Invalid or low-detail photos leave every reference unchanged.
  const before = await readFile(path.join(data, "model-reference.png"));
  const current = (await h.request("GET", "/api/import/config")).modelReferences[0].imageUrl;
  await h.request("PUT", "/api/import/model-references/default", { imageDataUrl: await referenceUpload(400, 900), previousImageUrl: current }, 400);
  await h.request("PUT", "/api/import/model-references/default", { imageDataUrl: "data:image/gif;base64,R0lGOD", previousImageUrl: current }, 400);
  await h.request("POST", "/api/import/model-references", { imageDataUrl: "data:image/png;base64,AAAA" }, 400);
  assert.deepEqual(await readFile(path.join(data, "model-reference.png")), before);
  assert.deepEqual((await fileSystem.readdir(data)).filter((name) => name.startsWith("model-reference")).sort(),
    ["model-reference-2.png", "model-reference-6.png", "model-reference-7.png", "model-reference.png"]);
});

test("a local default reference outside the data folder is never overwritten", async (t) => {
  const h = await harness(t);
  const config = await h.request("GET", "/api/import/config");
  assert.equal(config.canSetDefaultReference, false);
  assert.equal(config.modelReferences[0].editable, false);
  await h.request("PUT", "/api/import/model-references/default", { imageDataUrl: await referenceUpload(600, 800), previousImageUrl: config.modelReferences[0].imageUrl }, 409);
  assert.deepEqual(await readFile(path.join(h.root, "identity.png")), h.identity);
});

test("selected reference persists and is used for modeling and regeneration", async (t) => {
  const h = await harness(t);
  const alternate = await sharp({ create: { width: 80, height: 100, channels: 3, background: "#224466" } }).png().toBuffer();
  const alternatePath = path.join(h.root, "data", "model-reference-2.png");
  await writeFile(alternatePath, alternate);
  h.setAnalysis([dress], true);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await productImage(true)).toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/use-original`);
  const approve = `/api/import/jobs/${job.id}/stages/garment/approve`;
  for (const modelReferenceId of ["../../identity.png", "model-reference-99", 2]) {
    await h.request("POST", approve, { modelReferenceId }, 400);
  }
  assert.equal(h.requests.length, 1, "invalid references cannot start image generation");
  await h.request("POST", approve, { modelReferenceId: "model-reference-2" });
  await h.waitForStage(job.id, "modeled");
  let edits = h.requests.filter((entry) => entry.type === "edit");
  const initialScene = (await h.request("GET", `/api/import/jobs/${job.id}`)).stages.modeled.setting;
  assert.equal(initialScene, "An invented location for photograph 1, with natural light and spatial depth.");
  assert.equal(edits[0].form.get("prompt"), buildModeledPhotoPrompt({ setting: initialScene }));
  assert.deepEqual(await sharp(edits[0].images[0].data).raw().toBuffer(), await sharp(alternate).raw().toBuffer());
  await h.restart();
  const restored = await h.request("GET", `/api/import/jobs/${job.id}`);
  assert.equal(restored.modelReferenceId, "model-reference-2");
  assert.equal((await h.request("GET", "/api/import/wardrobe"))[0].modelReferenceId, "model-reference-2");
  // Retry without a new selection retains the chosen photo.
  const regenerate = `/api/import/jobs/${job.id}/stages/modeled/regenerate`;
  await h.request("POST", regenerate, { prompt: "Use neutral daylight" });
  await h.waitForStage(job.id, "modeled");
  edits = h.requests.filter((entry) => entry.type === "edit");
  const regenerated = (await h.request("GET", `/api/import/jobs/${job.id}`)).stages.modeled;
  assert.notEqual(regenerated.assetUrl, regenerated.previousAssetUrl);
  assert.ok(regenerated.previousAssetUrl, "review can compare the replaced photo");
  await h.request("GET", regenerated.previousAssetUrl);
  const retryScene = regenerated.setting;
  assert.notEqual(retryScene, initialScene, "regeneration changes the scene after restart");
  assert.match(edits[1].form.get("prompt"), /User regeneration direction: Use neutral daylight/);
  const retryPlan = h.requests.filter(entry => entry.type === "setting").at(-1).request;
  const planContext = JSON.parse(retryPlan.input[0].content[0].text.split("Context (JSON):\n")[1]);
  assert.equal(planContext.previousSetting, initialScene);
  assert.ok(planContext.recentSettings.includes(initialScene));
  assert.equal(planContext.userDirection, "Use neutral daylight");
  assert.equal(edits[1].form.get("prompt"), buildModeledPhotoPrompt({ setting: retryScene, direction: "Use neutral daylight" }));
  assert.deepEqual(await sharp(edits[1].images[0].data).raw().toBuffer(), await sharp(alternate).raw().toBuffer());
  // Removing it never silently switches the person/reference back to default.
  await rm(alternatePath);
  await h.request("POST", regenerate, {}, 400);
  await h.request("POST", regenerate, { modelReferenceId: "default" });
  await h.waitForStage(job.id, "modeled");
  edits = h.requests.filter((entry) => entry.type === "edit");
  assert.deepEqual(await sharp(edits[2].images[0].data).raw().toBuffer(), await sharp(h.identity).raw().toBuffer());
  assert.equal((await h.request("GET", `/api/import/jobs/${job.id}`)).modelReferenceId, "default");
});

test("saved modeled shots reopen, regenerate and replace only after approval", async (t) => {
  const h = await harness(t);
  h.setAnalysis([dress], true);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await productImage(true)).toString("base64") });
  const jobUrl = `/api/import/jobs/${job.id}`;
  const itemUrl = `/api/import/wardrobe/import-${job.id}/modeled`;
  await h.request("POST", `${jobUrl}/stages/crop/use-original`);
  await h.request("POST", `${jobUrl}/stages/garment/approve`);
  await h.waitForStage(job.id, "modeled");
  await h.request("POST", `${jobUrl}/stages/modeled/approve`);
  await h.request("GET", jobUrl, undefined, 404);
  // Republishing an identical file gives it a new local image version, so the
  // saved record is compared without the versions the list adds.
  const record = ({ imageVersions, ...item }) => item;
  const wardrobe = async () => (await h.request("GET", "/api/import/wardrobe")).map(record);
  const [original] = await wardrobe();
  const garment = await h.request("GET", original.image);
  const previousShot = await h.request("GET", original.modeledImage);
  const callCount = h.requests.length;
  const [opened, repeated] = await Promise.all([h.request("POST", itemUrl), h.request("POST", itemUrl)]);
  assert.equal(opened.generationId, repeated.generationId, "opening twice resumes one replacement job");
  assert.equal(opened.stages.modeled.status, "ready");
  assert.equal(opened.stages.modeled.assetUrl, original.modeledImage);
  assert.equal(opened.stages.modeled.setting, original.modeledSetting);
  await h.restart();
  assert.equal(h.requests.length, callCount, "opening and restarting do not spend a generation");
  await h.request("POST", `${jobUrl}/stages/modeled/approve`, undefined, 409);
  await h.request("POST", `${jobUrl}/stages/garment/regenerate`, {}, 409);
  await writeFile(path.join(h.root, "data", "model-reference-2.png"), h.source);
  await h.request("POST", `${jobUrl}/stages/modeled/regenerate`, { modelReferenceId: "model-reference-2", prompt: "Show the full garment in daylight" });
  await h.waitForStage(job.id, "modeled");
  const lastRequest = h.requests.at(-1);
  const replacementScene = (await h.request("GET", jobUrl)).stages.modeled.setting;
  assert.notEqual(replacementScene, original.modeledSetting, "replacement advances from the approved scene");
  assert.deepEqual(lastRequest.images[0].data, h.source);
  assert.deepEqual(lastRequest.images[1].data, garment);
  assert.match(lastRequest.form.get("prompt"), /Show the full garment in daylight/);
  assert.deepEqual(await wardrobe(), [original], "pending replacement keeps saved item untouched");
  await h.request("POST", `${jobUrl}/stages/modeled/reject`);
  assert.deepEqual(await wardrobe(), [original], "rejecting keeps the original shot");
  await h.request("POST", itemUrl);
  const workingFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Image service unavailable"); });
  await h.request("POST", `${jobUrl}/stages/modeled/regenerate`, { modelReferenceId: "model-reference-2" });
  const failed = await waitForFailure(h, jobUrl, "modeled");
  assert.equal(failed.stages.modeled.status, "failed");
  assert.match(failed.stages.modeled.error, /Image service unavailable/);
  assert.deepEqual(await wardrobe(), [original], "generation failure preserves the original shot");
  t.mock.method(globalThis, "fetch", workingFetch);
  await h.request("POST", `${jobUrl}/stages/modeled/regenerate`, { modelReferenceId: "model-reference-2" });
  await h.waitForStage(job.id, "modeled");
  const approved = await h.request("POST", `${jobUrl}/stages/modeled/approve`);
  const [updated] = await wardrobe();
  assert.notEqual(updated.modeledImage, original.modeledImage, "new URL prevents stale image caches");
  assert.equal(approved.libraryItem.modeledImage, updated.modeledImage);
  assert.match(updated.modeledSetting, /^An invented location/);
  assert.deepEqual({ ...updated, modeledImage: original.modeledImage, modelReferenceId: original.modelReferenceId, modeledSetting: original.modeledSetting }, original);
  assert.deepEqual(await h.request("GET", updated.image), garment);
  assert.deepEqual(await h.request("GET", original.modeledImage), previousShot, "original file is preserved");
  await h.restart();
  assert.deepEqual(await wardrobe(), [updated]);
  assert.deepEqual(await h.request("GET", "/api/import/jobs"), []);
  await h.request("POST", "/api/import/wardrobe/import-00000000-0000-0000-0000-000000000000/modeled", undefined, 404);
  await h.request("DELETE", `/api/import/wardrobe/${updated.id}`, { revision: updated.revision });
  assert.deepEqual(await h.request("GET", "/api/import/wardrobe"), []);
  await h.request("GET", updated.modeledImage, undefined, 404);
  await h.request("GET", original.modeledImage, undefined, 404);
});

test("a refused modeled shot exposes the exact prompt and manual uploads require approval, survive restart and serve WebP", async (t) => {
  const h = await harness(t);
  h.setAnalysis([dress], true);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await productImage(true)).toString("base64") });
  const jobUrl = `/api/import/jobs/${job.id}`;
  const upload = `${jobUrl}/stages/modeled/upload`;
  const photo = await sharp({ create: { width: 900, height: 600, channels: 3, background: "#887766" } }).jpeg().toBuffer();
  const input = { imageDataUrl: `data:image/jpeg;base64,${photo.toString("base64")}` };
  await h.request("POST", upload, input, 409);
  await h.request("POST", `${jobUrl}/stages/crop/use-original`);
  await h.request("POST", `${jobUrl}/stages/garment/approve`);
  await h.waitForStage(job.id, "modeled");
  await h.request("POST", `${jobUrl}/stages/modeled/approve`);
  const [original] = await h.request("GET", "/api/import/wardrobe");
  const originalBytes = await h.request("GET", original.modeledImage);
  await h.request("POST", `/api/import/wardrobe/import-${job.id}/modeled`);
  let sentPrompt;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    if (_url.endsWith("/responses")) return Response.json({ output_text: JSON.stringify({ setting: "A newly imagined riverside location." }) });
    sentPrompt = options.body.get("prompt");
    return Response.json({ error: { code: "moderation_blocked", message: "Image request refused" } }, { status: 400 });
  });
  await h.request("POST", `${jobUrl}/stages/modeled/regenerate`, { prompt: "Keep the complete dress visible" });
  const failed = await waitForFailure(h, jobUrl, "modeled");
  assert.equal(failed.stages.modeled.status, "failed");
  assert.equal(failed.stages.modeled.generationPrompt, sentPrompt);
  assert.match(sentPrompt, /Keep the complete dress visible/);
  t.mock.method(globalThis, "fetch", () => assert.fail("Manual uploads must not call a model"));
  await h.request("POST", upload, { imageDataUrl: `data:image/png;base64,${h.source.toString("base64")}` }, 400);
  assert.equal((await h.request("GET", jobUrl)).stages.modeled.status, "failed");
  const reviewed = await h.request("POST", upload, input);
  assert.equal(reviewed.stages.modeled.status, "review");
  assert.equal(reviewed.stages.modeled.source, "uploaded");
  assert.equal(reviewed.stages.modeled.setting, null, "an uploaded photo does not inherit generated scene metadata");
  assert.deepEqual(await h.request("GET", "/api/import/wardrobe"), [original]);
  const display = await h.request("GET", `${reviewed.stages.modeled.assetUrl}?format=webp&w=640`);
  assert.equal((await sharp(display).metadata()).format, "webp");
  assert.equal((await sharp(display).metadata()).width, 640);
  await h.restart();
  assert.equal((await h.request("GET", jobUrl)).stages.modeled.assetUrl, reviewed.stages.modeled.assetUrl);
  await h.request("POST", `${jobUrl}/stages/modeled/reject`);
  assert.deepEqual(await h.request("GET", "/api/import/wardrobe"), [original]);
  await h.request("POST", `/api/import/wardrobe/import-${job.id}/modeled`);
  await h.request("POST", upload, input);
  const approved = await h.request("POST", `${jobUrl}/stages/modeled/approve`);
  assert.notEqual(approved.libraryItem.modeledImage, original.modeledImage);
  const saved = await h.request("GET", approved.libraryItem.modeledImage);
  assert.equal((await sharp(saved).metadata()).width, 900);
  assert.deepEqual(await h.request("GET", original.modeledImage), originalBytes);
  const records = await readTelemetry(path.join(h.root, "data"));
  const refused = records.find(event => event.outcome === "refused");
  assert.equal(refused.garments[0].id, `import-${job.id}`);
  assert.equal(refused.garments[0].category, "dresses");
  assert.equal(refused.apiCode, "moderation_blocked");
  assert.equal(refused.attemptNumber, 1);
  const stats = summarizeTelemetry(records).overall;
  assert.equal(stats.manualUploadEpisodes, 2);
  assert.equal(stats.manualApprovedEpisodes, 1);
  assert.equal(stats.manualAfterRefusalEpisodes, 1);

  assert.equal((await sharp(await h.request("GET", `${approved.libraryItem.modeledImage}?format=webp&w=640`)).metadata()).format, "webp");
});


test("import analysis and scene planning reserve text separately from each generated image", async t => {
  const reservations = [];
  const h = await harness(t, {}, async kind => reservations.push(kind));
  const created = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const job = created.jobs[0];
  await approveToModeledReview(h, job.id, {});
  assert.deepEqual(reservations, ["text", "image", "text", "image"]);
});

test("Sol retry reviews full-source candidates without replacing the current crop or spending twice", async t => {
  const reservations = [];
  const h = await harness(t, {}, async kind => reservations.push(kind));
  const originalImage = await productImage(true);
  const created = await h.request("POST", "/api/import/jobs", { imageBase64: originalImage.toString("base64") });
  const job = created.jobs[0];
  const initialCrop = await h.request("GET", job.stages.crop.assetUrl);
  h.setAnalysis([dress], true);
  const base = `/api/import/jobs/${job.id}`;
  const requestId = "00000000-0000-4000-8000-000000000001";
  const [review, duplicate] = await Promise.all([
    h.request("POST", `${base}/detection/retry`, { requestId }),
    h.request("POST", `${base}/detection/retry`, { requestId }),
  ]);
  assert.deepEqual(duplicate, review);
  assert.equal(review.detectionRetry.candidates.length, 1);
  assert.equal(review.detectionRetry.candidates[0].metadata.name, dress.name);
  assert.equal(review.detectionRetry.candidates[0].canUseOriginal, true);
  assert.deepEqual(review.metadata, job.metadata);
  assert.deepEqual(review.stages, job.stages);
  assert.deepEqual(await h.request("GET", job.stages.crop.assetUrl), initialCrop);
  assert.equal(h.requests.length, 2);
  assert.deepEqual(reservations, ["text", "text"]);
  const [normal, retry] = h.requests.map(entry => entry.request);
  assert.equal(normal.model, "gpt-6.1-terra");
  assert.equal(normal.reasoning, undefined);
  assert.equal(retry.model, "gpt-6.1-sol");
  assert.deepEqual(retry.reasoning, { effort: "medium" });
  assert.equal(retry.max_output_tokens, 16384);
  assert.deepEqual(retry.input, normal.input, "same full original, prompt and image bytes");
  assert.deepEqual(retry.text, normal.text);
  await h.restart();
  assert.deepEqual((await h.request("GET", base)).detectionRetry, review.detectionRetry);
  assert.equal(h.requests.length, 2, "restart must not repeat detection");
  await h.request("POST", `${base}/stages/crop/approve`, {}, 409);
  await h.request("POST", `${base}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000002" }, 409);
  const selection = { retryId: requestId, candidateId: review.detectionRetry.candidates[0].id };
  await h.request("POST", `${base}/detection/accept`, { ...selection, candidateId: "missing" }, 400);
  const accepted = await h.request("POST", `${base}/detection/accept`, selection);
  assert.equal(accepted.metadata.name, dress.name);
  assert.equal(accepted.canUseOriginal, true);
  assert.equal(accepted.detectionRetry, undefined);
  assert.equal(accepted.stages.crop.status, "review");
  assert.equal(accepted.stages.garment.status, "pending");
  assert.deepEqual(await h.request("POST", `${base}/detection/accept`, selection), accepted);
  assert.equal(h.requests.length, 2, "accepting a candidate never generates an image");
  await h.request("POST", `${base}/stages/crop/use-original`);
  await h.request("POST", `${base}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000003" }, 409);
  assert.equal(h.requests.length, 2);
});

test("keeping the current detection and empty Sol results preserve all existing items", async t => {
  const h = await harness(t);
  h.setAnalysis([dress, { ...dress, name: "Second item", part: "accessories_up" }]);
  const { jobs } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const base = `/api/import/jobs/${jobs[0].id}`;
  h.setAnalysis([]);
  const requestId = "00000000-0000-4000-8000-000000000004";
  const review = await h.request("POST", `${base}/detection/retry`, { requestId });
  assert.deepEqual(review.detectionRetry.candidates, []);
  assert.deepEqual((await h.request("GET", `/api/import/jobs/${jobs[1].id}`)), jobs[1]);
  await h.request("POST", `${base}/detection/accept`, { retryId: requestId, candidateId: "missing" }, 400);
  await h.request("POST", `${base}/detection/discard`, { retryId: "stale" }, 409);
  const kept = await h.request("POST", `${base}/detection/discard`, { retryId: requestId });
  assert.deepEqual(kept.metadata, jobs[0].metadata);
  assert.deepEqual(kept.stages, jobs[0].stages);
  assert.equal(kept.detectionRetry, undefined);
  await h.request("POST", `${base}/detection/retry`, { requestId }, 409);
  assert.equal(h.requests.length, 2, "discarded request cannot be replayed for a second charge");
});

test("malformed Sol responses fail without replacing the crop and never retry automatically", async t => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const base = `/api/import/jobs/${job.id}`;
  const requestId = "00000000-0000-4000-8000-000000000005";
  h.setAnalysis([{ ...dress, boundingBox: { x: 950, y: 0, width: 200, height: 100 } }]);
  await h.request("POST", `${base}/detection/retry`, { requestId }, 502);
  const failed = await h.request("GET", base);
  assert.deepEqual(failed.metadata, job.metadata);
  assert.deepEqual(failed.stages, job.stages);
  assert.equal(failed.detectionRetry, undefined);
  assert.equal(failed.detectionRetryAttempt.status, "failed");
  await h.restart();
  await h.request("POST", `${base}/detection/retry`, { requestId }, 409);
  assert.equal(h.requests.length, 2);
  h.setAnalysis([dress]);
  const retried = await h.request("POST", `${base}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000006" });
  assert.equal(retried.detectionRetry.candidates.length, 1);
});

test("quota denial and invalid retry IDs prevent Sol dispatch", async t => {
  let calls = 0;
  const h = await harness(t, {}, async () => {
    if (++calls > 1) throw Object.assign(new Error("Daily quota reached"), { status: 429 });
  });
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const base = `/api/import/jobs/${job.id}`;
  await h.request("POST", `${base}/detection/retry`, {}, 400);
  await h.request("POST", `${base}/detection/retry`, { requestId: "../bad" }, 400);
  await h.request("POST", `${base}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000007" }, 429);
  assert.equal(h.requests.length, 1);
  assert.deepEqual((await h.request("GET", base)).stages, job.stages);
});

test("empty initial detection can explicitly use fixed Sol medium, while model injection is rejected", async t => {
  // The general vision setting no longer selects the detector.
  const h = await harness(t, { OPENAI_DETECTION_MODEL: "custom-default-model", OPENAI_VISION_MODEL: "custom-vision-model" });
  h.setAnalysis([]);
  const imageBase64 = h.source.toString("base64");
  const empty = await h.request("POST", "/api/import/jobs", { imageBase64 });
  assert.equal(empty.noClothingDetected, true);
  assert.equal(h.requests[0].request.model, "custom-default-model");
  await h.request("POST", "/api/import/jobs", { imageBase64, detectionModel: "gpt-6-astra" }, 400);
  h.setAnalysis([dress]);
  const retry = await h.request("POST", "/api/import/jobs", { imageBase64, detectionModel: "sol" });
  assert.equal(retry.jobs.length, 1);
  assert.equal(retry.jobs[0].detectionModel, "gpt-6.1-sol");
  assert.equal(retry.jobs[0].detectionEffort, "medium");
  assert.equal(h.requests[1].request.model, "gpt-6.1-sol");
  assert.deepEqual(h.requests[1].request.reasoning, { effort: "medium" });
  const legacy = await h.request("POST", "/api/import/jobs", { imageBase64, detectionModel: "terra" });
  assert.equal(legacy.jobs[0].detectionModel, "gpt-6.1-sol");
  assert.equal(h.requests[2].request.model, "gpt-6.1-sol");
});

test("older detection request IDs remain spent after subsequent retries and restart", async t => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const base = `/api/import/jobs/${job.id}`;
  const ids = ["00000000-0000-4000-8000-000000000020", "00000000-0000-4000-8000-000000000021"];
  for (const requestId of ids) {
    await h.request("POST", `${base}/detection/retry`, { requestId });
    await h.request("POST", `${base}/detection/discard`, { retryId: requestId });
  }
  await h.restart();
  for (const requestId of ids) await h.request("POST", `${base}/detection/retry`, { requestId }, 409);
  assert.equal(h.requests.length, 3);
});

test("candidate persistence failure leaves original review recoverable and reserves the retry identity", async t => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const base = `/api/import/jobs/${job.id}`;
  const requestId = "00000000-0000-4000-8000-000000000022";
  h.setAnalysis([dress]);
  h.failNextCandidateSave();
  await h.request("POST", `${base}/detection/retry`, { requestId }, 502);
  await h.restart();
  const after = await h.request("GET", base);
  assert.deepEqual(after.metadata, job.metadata);
  assert.deepEqual(after.stages, job.stages);
  assert.equal(after.detectionRetry, undefined);
  await h.request("POST", `${base}/detection/retry`, { requestId }, 409);
  assert.equal(h.requests.length, 2);
});

test("modeled retry telemetry skips scene-planning failures and keeps image attempt numbers", async t => {
  const h = await harness(t);
  h.setAnalysis([{ ...dress, name: 'Blue bodysuit', part: 'wholebody_up' }], true);
  const { jobs: [job] } = await h.request('POST', '/api/import/jobs', { imageBase64: (await productImage(true)).toString('base64') });
  const url = `/api/import/jobs/${job.id}`;
  await h.request('POST', `${url}/stages/crop/use-original`);
  // Force the persisted-failure/active-task overlap instead of depending on CI
  // filesystem timing. The retry below releases each held save after its 409.
  let releaseSave, handoffs = 0;
  h.setJobSavedHook(saved => {
    if (saved.stages.modeled.status === 'failed') return new Promise(resolve => { releaseSave = resolve; });
  });
  t.after(() => releaseSave?.());
  let images = 0, planningFails = false;
  t.mock.method(globalThis, 'fetch', async endpoint => {
    if (endpoint.endsWith('/responses')) return planningFails
      ? Response.json({ error: { code: 'server_error' } }, { status: 500 })
      : Response.json({ output_text: JSON.stringify({ setting: 'A naturally lit room.' }) });
    images++;
    return images === 1 ? Response.json({ error: { code: 'moderation_blocked' } }, { status: 400 })
      : Response.json({ data: [{ b64_json: h.source.toString('base64') }] });
  });
  async function regenerateAfterFailure() {
    // The failed state is readable after rename, while atomic-save cleanup and
    // the generation lock's finally handler may still be finishing. A 409 in
    // that handoff starts no work; only retry that specific response.
    for (let i = 0; i < 100; i++) {
      const result = await h.request('POST', `${url}/stages/modeled/regenerate`, {}, [202, 409]);
      if (!result.error) return;
      assert.equal(result.error, 'Modeled generation is already running');
      if (releaseSave) { handoffs++; releaseSave(); releaseSave = undefined; }
      await delay(10);
    }
    assert.fail('Expected the previous modeled generation to release its lock');
  }
  await h.request('POST', `${url}/stages/garment/approve`);
  await waitForFailure(h, url, 'modeled');
  planningFails = true;
  await regenerateAfterFailure();
  await waitForFailure(h, url, 'modeled');
  assert.equal((await readTelemetry(path.join(h.root, 'data'))).length, 1);
  planningFails = false;
  await regenerateAfterFailure();
  await h.waitForStage(job.id, 'modeled');
  assert.equal(handoffs, 2, 'both failed attempts exercise the active-task handoff');
  // Stage state is saved before the best-effort telemetry completion.
  let records;
  for (let i = 0; i < 100; i++) {
    records = (await readTelemetry(path.join(h.root, 'data'))).sort((a, b) => a.attemptNumber - b.attemptNumber);
    if (records[1]?.outcome === 'succeeded') break;
    await delay(10);
  }
  assert.deepEqual(records.map(e => e.attemptNumber), [1, 2]);
  assert.deepEqual(records.map(e => e.pipelineAttempt), [1, 3]);
  assert.equal(records[0].episodeId, records[1].episodeId);
  const report = summarizeTelemetry(records);
  assert.equal(report.overall.secondAttemptRecovery.rate, 1);
  assert.equal(report.cohorts.find(c => c.category === 'subtype:bodysuit').eventualRetryRecovery.rate, 1);
});

test('transparent product is suggested even when vision says false; vision sees white and storage retains alpha', async t => {
  const h = await harness(t);
  const source = await productImage(true);
  h.setAnalysis([{ ...dress, name: 'Tote bag', part: 'accessories_up' }], false);
  const { jobs: [job] } = await h.request('POST', '/api/import/jobs', { imageBase64: source.toString('base64') });
  assert.equal(job.canUseOriginal, true);
  const sent = Buffer.from(h.requests[0].request.input[0].content[1].image_url.split(',')[1], 'base64');
  const sample = await sharp(sent).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...sample.subarray(0, 4)], [255, 255, 255, 255]);
  const result = await h.request('POST', `/api/import/jobs/${job.id}/stages/crop/use-original`);
  assert.equal(result.stages.garment.backgroundRemoved, false);
  const stored = await h.request('GET', result.stages.garment.assetUrl);
  assert.deepEqual(await sharp(stored).raw().toBuffer(), await sharp(source).raw().toBuffer());
  assert.equal(h.requests.length, 1);
});

test('manual original override accepts a reviewed browser mask without a paid extraction', async t => {
  const h = await harness(t);
  h.setAnalysis([dress], false);
  const { jobs: [job] } = await h.request('POST', '/api/import/jobs', { imageBase64: (await productImage()).toString('base64') });
  assert.equal(job.canUseOriginal, false);
  const endpoint = `/api/import/jobs/${job.id}/stages/crop/use-original`;
  await h.request('POST', endpoint, { confirmOriginal: true }, 400);
  await h.request('POST', endpoint, { confirmOriginal: true, maskDataUrl: 'invalid' }, 400);
  assert.equal((await h.request('GET', `/api/import/jobs/${job.id}`)).stages.crop.status, 'review');
  const mask = await sharp(await productImage(true)).extractChannel(3).png().toBuffer();
  const result = await h.request('POST', endpoint, { confirmOriginal: true, maskDataUrl: `data:image/png;base64,${mask.toString('base64')}` });
  assert.equal(result.stages.garment.status, 'review');
  assert.equal(result.stages.garment.backgroundRemoved, true);
  assert.equal(h.requests.length, 1);
  await h.restart();
  assert.equal((await h.request('GET', `/api/import/jobs/${job.id}`)).stages.garment.backgroundRemoved, true);
});

test('cleanup acceptance requires the displayed immutable preview and makes no provider call', async (t) => {
  const h = await harness(t);
  const upload = await h.request('POST', '/api/import/jobs', { imageBase64: h.source.toString('base64') });
  const job = upload.jobs[0];
  const dir = path.join(h.root, 'data', 'jobs', job.id);
  const file = path.join(dir, 'job.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  const sourceUrl = `/api/import/assets/${job.id}/failed.png`;
  Object.assign(saved.stages.crop, { status: 'approved', decision: 'approved' });
  Object.assign(saved.stages.garment, { status: 'failed', attempts: 1, failedAssetUrl: sourceUrl, chromaKey: '#ff00ff' });
  await writeFile(path.join(dir, 'failed.png'), h.source);
  await writeFile(file, JSON.stringify(saved));
  const calls = h.requests.length;
  const route = `/api/import/jobs/${job.id}/stages/garment/cleanup-`;
  await h.request('POST', `${route}accept`, { tolerance: 46 }, 409);
  const a = await h.request('POST', `${route}preview`, { tolerance: 46 });
  const firstUrl = a.stages.garment.cleanupPreviewUrl;
  const firstBytes = await readFile(path.join(dir, path.basename(firstUrl)));
  const b = await h.request('POST', `${route}preview`, { tolerance: 46 });
  const secondUrl = b.stages.garment.cleanupPreviewUrl;
  assert.notEqual(firstUrl, secondUrl);
  assert.deepEqual(await readFile(path.join(dir, path.basename(firstUrl))), firstBytes);
  await h.request('POST', `${route}accept`, { tolerance: 46, previewUrl: firstUrl }, 409);
  await h.request('POST', `${route}accept`, { tolerance: 110, previewUrl: secondUrl }, 409);
  const accepted = await h.request('POST', `${route}accept`, { tolerance: 46, previewUrl: secondUrl });
  assert.equal(accepted.stages.garment.status, 'review');
  assert.equal(accepted.stages.garment.assetUrl, secondUrl);
  assert.equal(h.requests.length, calls);
});

test('optional image preflight examines source and crop without modifying or accepting the job', async t => {
  const charges = [];
  const h = await harness(t, { WARDROBE_DECISIONS_ENABLED: '1' }, async kind => charges.push(kind));
  h.setAnalysis([dress]); // its padded crop is smaller than the 96 by 128 source
  const { jobs: [job] } = await h.request('POST', '/api/import/jobs', { imageBase64: h.source.toString('base64') });
  const jobFile = path.join(h.root, 'data', 'jobs', job.id, 'job.json');
  const before = await readFile(jobFile, 'utf8');
  let evidence;
  h.setDecisions(async body => {
    evidence = await Promise.all(body.input[0].content.slice(1).map(async part => {
      if (part.type !== 'input_image') return part.text;
      const { width, height } = await sharp(Buffer.from(part.image_url.split(',')[1], 'base64')).metadata();
      return [width, height];
    }));
    assert.doesNotMatch(JSON.stringify(body), /test-key|identity\.png|model-reference|originalAssetUrl/);
    const result = decisionsResponse(body);
    result.answers[0].choice = 'concern';
    result.answers[0].probabilities = body.questions[0].choices.map(({value}) => ({value, probability: value === 'concern' ? 1 : 0}));
    result.answers[1] = { type: 'refusal', name: body.questions[1].name };
    return Response.json(result);
  });
  const result = await h.request('POST', `/api/import/jobs/${job.id}/preflight`, {});
  assert.deepEqual(evidence, ['Visual evidence source:', [96, 128], 'Visual evidence target:', [72, 102]]);
  assert.equal(result.status, 'needs-review');
  assert.deepEqual(result.checks.map(check => check.state), ['concern', 'unknown', 'clear']);
  assert.equal(await readFile(jobFile, 'utf8'), before);
  assert.deepEqual(charges, ['text', 'text']);
  const repeated = await h.request('POST', `/api/import/jobs/${job.id}/preflight`, {});
  assert.equal(repeated.cached, true); assert.equal(repeated.inputTokens, 0); assert.equal(charges.length, 2);
});

test('preflight rejects disabled features and cross-site requests before inference', async t => {
  const h = await harness(t, { WARDROBE_DECISIONS_ENABLED: '0' });
  const { jobs: [job] } = await h.request('POST', '/api/import/jobs', { imageBase64: h.source.toString('base64') });
  await h.request('POST', `/api/import/jobs/${job.id}/preflight`, {}, 503);
  await h.request('POST', `/api/import/jobs/${job.id}/preflight`, {}, 403, { 'sec-fetch-site': 'cross-site' });
  assert.equal(h.requests.filter(item => item.type === 'decision').length, 0);
});

test('preflight never returns judgments for a crop replaced during inference', async t => {
  const h = await harness(t, { WARDROBE_DECISIONS_ENABLED: '1' });
  const { jobs: [job] } = await h.request('POST', '/api/import/jobs', { imageBase64: h.source.toString('base64') });
  h.setDecisions(async body => {
    await writeFile(path.join(h.root, 'data', 'jobs', job.id, 'crop.png'), h.identity);
    return Response.json(decisionsResponse(body));
  });
  const result = await h.request('POST', `/api/import/jobs/${job.id}/preflight`, {}, 409);
  assert.match(result.error, /changed/);
  assert.equal((await h.request('GET', `/api/import/jobs/${job.id}`)).stages.crop.status, 'review');
});

for (const part of ['upperbody', 'dresses']) {
  test(`import republication handles saved positions when the final category is ${part}`, async t => {
    const h = await harness(t);
    const { jobs: [job] } = await h.request('POST', '/api/import/jobs', { imageBase64: h.source.toString('base64') });
    await approveToModeledReview(h, job.id);
    const library = path.join(h.root, 'data', 'library.json');
    const [existing] = JSON.parse(await readFile(library, 'utf8'));
    await writeFile(library, JSON.stringify([{ ...existing, sortOrder: 0, custom: 'retained' }]));
    await h.request('PATCH', `/api/import/jobs/${job.id}/metadata`, { metadata: { part } });
    const approved = await h.request('POST', `/api/import/jobs/${job.id}/stages/modeled/approve`);
    const [saved] = JSON.parse(await readFile(library, 'utf8'));
    assert.equal(saved.part, part);
    assert.equal(Object.hasOwn(saved, 'sortOrder'), part === existing.part);
    assert.equal(approved.libraryItem.sortOrder, part === existing.part ? 0 : undefined);
    assert.equal(saved.custom, 'retained');
    assert.equal(saved.image, existing.image);
  });
}

test("provider failures give advice without reflecting provider messages", async (t) => {
  const h = await harness(t);
  const workingFetch = globalThis.fetch;
  const secret = "secret sk-private at https://private.invalid/";
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: secret } }, { status: 401 }));
  const detection = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") }, 502);
  assert.match(detection.error, /HTTP 401\. Check the configured API key/);
  assert.doesNotMatch(detection.error, /secret|private/);
  t.mock.method(globalThis, "fetch", workingFetch);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { code: "moderation_blocked", message: secret } }, { status: 400 }));
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  const failed = await waitForFailure(h, `/api/import/jobs/${job.id}`, "garment");
  assert.equal(failed.stages.garment.status, "failed");
  assert.match(failed.stages.garment.error, /Image generation returned HTTP 400\. The request was refused by the provider's safety checks/);
  assert.doesNotMatch(JSON.stringify(failed), /secret|private\.invalid/);
});

test("local restart fails an uncertain processing stage instead of sending it again", async (t) => {
  const h = await harness(t);
  const jobs = [];
  for (let index = 0; index < 3; index += 1) jobs.push((await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") })).jobs[0]);
  const edit = async (id, change) => {
    const file = path.join(h.root, "data", "jobs", id, "job.json");
    const job = JSON.parse(await readFile(file, "utf8"));
    change(job.stages);
    await writeFile(file, JSON.stringify(job));
  };
  await edit(jobs[0].id, (stages) => { stages.crop.status = "approved"; Object.assign(stages.garment, { status: "processing", attempts: 1 }); });
  await edit(jobs[1].id, (stages) => {
    stages.crop.status = "approved";
    Object.assign(stages.garment, { status: "approved", attempts: 1, assetUrl: stages.crop.assetUrl });
    Object.assign(stages.modeled, { status: "processing", attempts: 1 });
  });
  await edit(jobs[2].id, (stages) => { stages.crop.status = "approved"; stages.garment.status = "queued"; });
  const before = h.requests.length;
  await h.restart();
  await h.waitForStage(jobs[2].id, "garment");
  await delay(100);
  assert.deepEqual(h.requests.slice(before).map((entry) => entry.type), ["edit"], "only the queued stage, which never reached the API, starts");
  for (const [job, stage] of [[jobs[0], "garment"], [jobs[1], "modeled"]]) {
    const saved = (await h.request("GET", `/api/import/jobs/${job.id}`)).stages[stage];
    assert.equal(saved.status, "failed");
    assert.equal(saved.attempts, 1);
    assert.match(saved.error, /interrupted by a server restart.*check API usage/);
  }
  await h.restart();
  assert.equal(h.requests.length, before + 1, "a second restart sends nothing");
});

test("a Vite restart in the same process leaves the running generation to finish once", async (t) => {
  const h = await harness(t);
  let edits = 0, entered, release;
  const arrived = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const mocked = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/images/edits")) { edits += 1; entered(); await gate; }
    return mocked(url, options);
  });
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  await arrived;
  const replacement = wardrobeImportApi({ env: { OPENAI_API_KEY: "test-key", OPENAI_API_BASE_URL: "https://wardrobe-test.invalid",
    WARDROBE_DATA_DIR: path.join(h.root, "data"), WARDROBE_MODEL_REFERENCE: "identity.png" } });
  await replacement.configResolved({ root: h.root });
  const during = JSON.parse(await readFile(path.join(h.root, "data", "jobs", job.id, "job.json"), "utf8"));
  assert.equal(during.stages.garment.status, "processing", "the new instance neither fails nor restarts in-flight work");
  release();
  const finished = await h.waitForStage(job.id, "garment");
  assert.equal(finished.stages.garment.attempts, 1);
  await replacement.configResolved({ root: h.root });
  assert.equal(edits, 1, "the paid request is sent exactly once and its result is kept");
});

test("hosted detection reserves quota first, then releases the writer for retailer and provider calls", async t => {
  const image = await productImage();
  const events = [];
  let h;
  h = await harness(t, {}, async kind => { events.push(`reserve:${kind}`); }, {
    outsideLease: async callback => {
      events.push(`detach:${h.requests.length}`);
      const result = await callback();
      events.push(`attach:${h.requests.length}`);
      return result;
    },
    fetchWebsiteResource: async (url, { kind }) => {
      events.push(`website:${kind}`);
      return { url, bytes: kind === "image" ? image : Buffer.from('<meta property="og:title" content="Blue dress"><meta property="og:image" content="/dress.png">') };
    },
  });
  h.setAnalysis([dress]);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { websiteUrl: "https://shop.example/dress" });
  assert.deepEqual(events, ["detach:0", "website:page", "website:image", "attach:0", "reserve:text", "detach:0", "attach:1"]);
  events.length = 0;
  await h.request("POST", `/api/import/jobs/${job.id}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000040" });
  assert.deepEqual(events, ["reserve:text", "detach:1", "attach:2"], "Sol retries run detached after their durable start marker");
});

test("a detection retry cannot start while another detached Sol check is still running", async t => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const file = path.join(h.root, "data", "jobs", job.id, "job.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.detectionRetryAttempt = { id: "00000000-0000-4000-8000-000000000041", status: "started", createdAt: new Date().toISOString() };
  await writeFile(file, JSON.stringify(saved));
  const result = await h.request("POST", `/api/import/jobs/${job.id}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000042" }, 409);
  assert.match(result.error, /still checking/);
  assert.equal(h.requests.length, 1, "no second paid request while the first may still finish");
  saved.detectionRetryAttempt.createdAt = new Date(Date.now() - 10 * 60_000).toISOString();
  await writeFile(file, JSON.stringify(saved));
  await h.request("POST", `/api/import/jobs/${job.id}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000043" });
  assert.equal(h.requests.length, 2, "an interrupted older marker does not block a fresh retry");
});

async function modeledReview(h) {
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await productImage(true)).toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/use-original`);
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`, { modelReferenceId: "default" });
  await h.waitForStage(job.id, "modeled");
  return h.request("GET", `/api/import/jobs/${job.id}`);
}
// The mocked image API returns the harness source, so the marks take its shape.
async function importMarks(h) {
  const { width, height } = await sharp(h.source).metadata();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><circle cx="50%" cy="50%" r="20%" fill="none" stroke="#ff0000" stroke-width="4"/></svg>`;
  return `data:image/png;base64,${(await sharp(Buffer.from(svg)).png().toBuffer()).toString("base64")}`;
}

test("cutouts and modelled photos set moderation and per-stage complexity on 2.6 models", async (t) => {
  const h = await harness(t, { OPENAI_IMAGE_MODEL: "gpt-image-2.6-sunburst", OPENAI_GARMENT_COMPLEXITY: "low", OPENAI_MODELED_COMPLEXITY: "high" });
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await sharp(h.source).toBuffer()).toString("base64") });
  await approveToModeledReview(h, job.id);
  const [garment, modeled] = h.requests.filter((entry) => entry.type === "edit");
  assert.deepEqual([garment.form.get("moderation"), garment.form.get("complexity"), garment.form.get("background")], ["low", "low", "transparent"]);
  assert.deepEqual([modeled.form.get("moderation"), modeled.form.get("complexity")], ["low", "high"]);
});

test("a default cutout on 2.5 gets no complexity, while a default modelled photo on 2.6 does", async (t) => {
  const h = await harness(t, { OPENAI_IMAGE_COMPLEXITY: "low" });
  await modeledReview(h);
  const edits = h.requests.filter((entry) => entry.type === "edit");
  // This source can use its original cutout, so its only image request is the modelled photo.
  assert.deepEqual(edits.map(({ form }) => [form.get("model"), form.get("complexity")]), [["gpt-image-2.6-sunburst", "low"]]);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: (await sharp(h.source).toBuffer()).toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  await h.waitForStage(job.id, "garment");
  const cutout = h.requests.filter((entry) => entry.type === "edit").at(-1);
  assert.deepEqual([cutout.form.get("model"), cutout.form.has("complexity")], ["gpt-image-2.5-sunburst", false]);
});

test("a 2.5 model configured for every stage never receives complexity, which it rejects", async (t) => {
  const h = await harness(t, { OPENAI_IMAGE_MODEL: "gpt-image-2.5-sunburst", OPENAI_IMAGE_COMPLEXITY: "low" });
  const job = await modeledReview(h);
  await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/regenerate`, { prompt: "Remove the zip.", markup: await importMarks(h), baseImage: job.stages.modeled.assetUrl }, 202);
  await h.waitForStage(job.id, "modeled");
  for (const { form } of h.requests.filter((entry) => entry.type === "edit")) {
    assert.equal(form.get("model"), "gpt-image-2.5-sunburst");
    assert.equal(form.has("complexity"), false);
    assert.equal(form.get("moderation"), "low");
  }
});

test("a marked modelled edit keeps the scene, sends the photo first and clears its marks", async (t) => {
  const h = await harness(t, { OPENAI_IMAGE_MODEL: "gpt-image-2.6-sunburst" });
  const job = await modeledReview(h);
  // Review is visible while the local task still holds its lock to finish telemetry.
  const running = globalThis[Symbol.for("wardrobe.import-api.in-flight.v1")].get(path.resolve(h.root, "data", "jobs"));
  assert.ok(running, "the local jobs directory has an in-flight registry");
  const lock = `${job.id}:modeled`;
  await running.get(lock);
  const stage = job.stages.modeled;
  const regenerate = `/api/import/jobs/${job.id}/stages/modeled/regenerate`;
  const body = { prompt: "Remove the invented zip.", markup: await importMarks(h), baseImage: stage.assetUrl };
  const stale = await h.request("POST", regenerate, { ...body, baseImage: "/api/import/assets/other/old.png" }, 409);
  assert.equal(stale.error, "The photo changed. Review the latest image before marking it.");
  await h.request("POST", regenerate, { ...body, prompt: " " }, 400);
  await h.request("POST", regenerate, { ...body, markup: "not-an-image" }, 400);
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/regenerate`, body, [400, 409]);
  const plans = h.requests.filter((entry) => entry.type === "setting").length;
  const editsBefore = h.requests.filter((entry) => entry.type === "edit").length;

  await h.request("POST", regenerate, body, 202);
  const saved = await h.waitForStage(job.id, "modeled");
  await running.get(lock);
  assert.equal(saved.internal.modeledMarkup, undefined, "success clears the stored marks");
  assert.equal(h.requests.filter((entry) => entry.type === "setting").length, plans, "no scene is replanned");
  const edits = h.requests.filter((entry) => entry.type === "edit");
  assert.equal(edits.length, editsBefore + 1);
  const edit = edits.at(-1);
  assert.deepEqual(edit.images.map((image) => image.name), ["marked-photo.png", "model.png", "garment.png"]);
  assert.equal(edit.form.get("complexity"), "low");
  assert.equal(edit.form.get("size"), "1536x1024");
  assert.equal(edit.form.get("prompt"), buildModeledMarkupPrompt({ direction: "Remove the invented zip." }));
  const photo = await sharp(edit.images[0].data).metadata();
  const sent = await sharp(Buffer.from(await edit.form.get("markup").arrayBuffer())).metadata();
  assert.deepEqual([sent.format, sent.width, sent.height], ["png", photo.width, photo.height]);
  const after = await h.request("GET", `/api/import/jobs/${job.id}`);
  assert.equal(after.stages.modeled.setting, stage.setting);
  assert.notEqual(after.stages.modeled.assetUrl, stage.assetUrl);
  assert.equal(after.internal, undefined);

  // A later plain regeneration replans and sends no marks.
  await h.request("POST", regenerate, { prompt: "Use morning light" }, 202);
  await h.waitForStage(job.id, "modeled");
  await running.get(lock);
  const plain = h.requests.filter((entry) => entry.type === "edit").at(-1);
  assert.equal(plain.form.has("markup"), false);
  assert.deepEqual(plain.images.map((image) => image.name), ["model.png", "garment.png"]);
  assert.equal(h.requests.filter((entry) => entry.type === "setting").length, plans + 1);
});

test("regeneration rejects unapproved crops and already-approved garments without dispatching paid work", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const editsBefore = h.requests.filter((entry) => entry.type === "edit").length;
  // Crop still in review: neither garment nor modeled may regenerate.
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/regenerate`, {}, 409);
  await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/regenerate`, {}, 409);
  assert.equal(h.requests.filter((entry) => entry.type === "edit").length, editsBefore);
  // Advance to modeled review, then attempt a stale garment regenerate from a second tab.
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  await h.waitForStage(job.id, "garment");
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`);
  await h.waitForStage(job.id, "modeled");
  const editsAtModeled = h.requests.filter((entry) => entry.type === "edit").length;
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/regenerate`, {}, 409);
  assert.equal(h.requests.filter((entry) => entry.type === "edit").length, editsAtModeled);
  const fresh = await h.request("GET", `/api/import/jobs/${job.id}`);
  assert.equal(fresh.stages.garment.status, "approved");
  assert.equal(fresh.stages.modeled.status, "review");
});

test("stale garment approval cannot commit metadata and stale modeled decisions cannot act on a replacement", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  const atGarment = await h.waitForStage(job.id, "garment");
  // Stale garment approval with mismatched previewUrl must not apply metadata.
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`, {
    previewUrl: "/api/import/assets/wrong/old.png",
    metadata: { name: "Stale tab name" },
  }, 409);
  assert.notEqual((await h.request("GET", `/api/import/jobs/${job.id}`)).metadata.name, "Stale tab name");
  // Valid atomic approval applies metadata and advances to modeled review.
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`, {
    previewUrl: atGarment.stages.garment.assetUrl,
    metadata: { name: "Fresh approved name" },
  }, 200);
  const atModeled = await h.waitForStage(job.id, "modeled");
  const staleModeledUrl = atModeled.stages.modeled.assetUrl;
  // Another tab uploads a replacement photo while tab A still shows staleModeledUrl.
  const upload = await sharp({ create: { width: 768, height: 512, channels: 3, background: "#335577" } }).jpeg().toBuffer();
  const replaced = await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/upload`, { imageDataUrl: `data:image/jpeg;base64,${upload.toString("base64")}` }, 200);
  assert.notEqual(replaced.stages.modeled.assetUrl, staleModeledUrl);
  // Stale approve and stale reject both return 409 and preserve the job and replacement photo.
  await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/approve`, { previewUrl: staleModeledUrl }, 409);
  await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/reject`, { previewUrl: staleModeledUrl }, 409);
  assert.equal((await h.request("GET", `/api/import/jobs/${job.id}`)).stages.modeled.assetUrl, replaced.stages.modeled.assetUrl);
  // Approving with the current previewUrl succeeds and keeps Fresh approved name.
  const done = await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/approve`, { previewUrl: replaced.stages.modeled.assetUrl }, 200);
  assert.equal(done.libraryItem.name, "Fresh approved name");
});

test("malformed modeled provider bytes fail validation instead of entering review", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  await h.waitForStage(job.id, "garment");
  const baseFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).endsWith("/images/edits")) {
      return Response.json({ data: [{ b64_json: Buffer.from("not a png").toString("base64") }] });
    }
    return baseFetch(url, options);
  });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`);
  let failed;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    failed = await h.request("GET", `/api/import/jobs/${job.id}`);
    if (failed.stages.modeled.status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(failed.stages.modeled.status, "failed");
  assert.match(failed.stages.modeled.error, /unusable modeled PNG/i);
  assert.equal(failed.stages.modeled.assetUrl, null);
});

async function callPluginWithStorage(plugin, store, method, url, payload, expectedStatus) {
  let handler;
  plugin.configureServer({ middlewares: { use(fn) { handler = fn; } } });
  const req = Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []);
  Object.assign(req, { method, url, headers: { ...(payload ? { "content-type": "application/json" } : {}) } });
  let result;
  const res = { statusCode: 200, setHeader() {}, end(value) { result = Buffer.isBuffer(value) ? value : JSON.parse(value); } };
  await withStorage(store, () => handler(req, res, () => assert.fail("Unexpected middleware fallthrough")));
  assert.equal(res.statusCode, expectedStatus, JSON.stringify(result));
  return result;
}

test("job enumeration preserves ENOENT fallback but surfaces storage failures on list and startup", async (t) => {
  const h = await harness(t);
  const jobsDir = path.join(h.root, "data", "jobs");
  const makePlugin = () => wardrobeImportApi({
    env: { OPENAI_API_KEY: "test-key", WARDROBE_DATA_DIR: path.join(h.root, "data"), WARDROBE_MODEL_REFERENCE: "identity.png" },
  });
  const plugin = makePlugin();
  await plugin.configResolved({ root: h.root });

  const enoentStore = {
    ...fileSystem,
    async readdir(dir, ...args) {
      if (path.resolve(String(dir)) === path.resolve(jobsDir)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return fileSystem.readdir(dir, ...args);
    },
  };
  assert.deepEqual(await callPluginWithStorage(plugin, enoentStore, "GET", "/api/import/jobs", undefined, 200), []);

  for (const code of ["EIO", "EACCES"]) {
    const failingStore = {
      ...fileSystem,
      async readdir(dir, ...args) {
        if (path.resolve(String(dir)) === path.resolve(jobsDir)) throw Object.assign(new Error(`simulated ${code}`), { code });
        return fileSystem.readdir(dir, ...args);
      },
    };
    await callPluginWithStorage(plugin, failingStore, "GET", "/api/import/jobs", undefined, 500);
    await assert.rejects(withStorage(failingStore, () => makePlugin().configResolved({ root: h.root })), { code });
  }
});

test("failed imported image cleanup remains idempotently retryable without restoring the deleted item", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  await h.waitForStage(job.id, "garment");
  await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`);
  await h.waitForStage(job.id, "modeled");
  await h.request("POST", `/api/import/jobs/${job.id}/stages/modeled/approve`);
  const [item] = await h.request("GET", "/api/import/wardrobe");
  const importedDir = path.join(h.root, "data", "imported");

  const plugin = wardrobeImportApi({
    env: { OPENAI_API_KEY: "test-key", WARDROBE_DATA_DIR: path.join(h.root, "data"), WARDROBE_MODEL_REFERENCE: "identity.png" },
  });
  await plugin.configResolved({ root: h.root });

  // 1. EIO on readdir(importedDir) leaves tombstone committed and assets intact, returns 500.
  const failReaddir = {
    ...fileSystem,
    async readdir(dir, ...args) {
      if (path.resolve(String(dir)) === path.resolve(importedDir)) throw Object.assign(new Error("io error"), { code: "EIO" });
      return fileSystem.readdir(dir, ...args);
    },
  };
  await callPluginWithStorage(plugin, failReaddir, "DELETE", `/api/import/wardrobe/${item.id}`, { revision: item.revision }, 500);
  assert.deepEqual(await h.request("GET", "/api/import/wardrobe"), [], "tombstone hides deleted item immediately");
  assert.equal((await h.request("GET", item.image)).length > 0, true, "garment image still present before retry");

  // 2. Partial rm failure removes one file and fails the other, still retryable.
  let failedOnce = false;
  const failOneRm = {
    ...fileSystem,
    async rm(target, ...args) {
      if (!failedOnce && String(target).endsWith("-modeled.png")) {
        failedOnce = true;
        throw Object.assign(new Error("partial rm error"), { code: "EIO" });
      }
      return fileSystem.rm(target, ...args);
    },
  };
  await callPluginWithStorage(plugin, failOneRm, "DELETE", `/api/import/wardrobe/${item.id}`, { revision: item.revision }, 500);
  await h.request("GET", item.image, undefined, 404);
  assert.equal((await h.request("GET", item.modeledImage)).length > 0, true);

  // 3. Wrong revision cannot trigger cleanup; matching revision completes cleanup and clears pending flag.
  await h.request("DELETE", `/api/import/wardrobe/${item.id}`, { revision: "wrong-revision" }, 404);
  await h.request("DELETE", `/api/import/wardrobe/${item.id}`, { revision: item.revision }, 200);
  await h.request("GET", item.modeledImage, undefined, 404);
  assert.deepEqual(await h.request("GET", "/api/import/wardrobe"), [], "item remains hidden");
  const stored = JSON.parse(await readFile(path.join(h.root, "data", "library.json"), "utf8"));
  assert.equal(stored.find((entry) => entry.id === item.id).hidden, true);
  assert.equal(stored.find((entry) => entry.id === item.id)._pendingAssetCleanup, undefined);
  await h.request("DELETE", `/api/import/wardrobe/${item.id}`, { revision: item.revision }, 404);
});

test("equal-size preserved-mtime reference replacement changes its version token and fails closed on stat error", async (t) => {
  const h = await harness(t, { WARDROBE_MODEL_REFERENCE: "data/model-reference.png" });
  const data = path.join(h.root, "data");
  await mkdir(data, { recursive: true });
  const target = path.join(data, "model-reference.png");

  // Produce two distinct equal-length 512x512 PNGs.
  const first = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#224466" } }).png({ compressionLevel: 0 }).toBuffer();
  const second = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#664422" } }).png({ compressionLevel: 0 }).toBuffer();
  assert.equal(first.length, second.length);
  await writeFile(target, first);
  const initialStat = await fileSystem.stat(target);

  const beforeConfig = await h.request("GET", "/api/import/config");
  const staleUrl = beforeConfig.modelReferences[0].imageUrl;
  assert.match(staleUrl, /^\/api\/import\/model-references\/default\?v=[a-f0-9]{20}$/);

  // Replace atomically via rename (new inode) while preserving exact mtime and size.
  const tmp = path.join(data, "model-reference.next.png");
  await writeFile(tmp, second);
  await fileSystem.utimes(tmp, initialStat.atime, initialStat.mtime);
  await fileSystem.rename(tmp, target);

  const afterConfig = await h.request("GET", "/api/import/config");
  assert.notEqual(afterConfig.modelReferences[0].imageUrl, staleUrl, "thumbnail URL changes despite equal size and mtime");

  // Stale confirmation must fail with 409 and preserve the second image.
  const thirdUpload = `data:image/jpeg;base64,${(await sharp({ create: { width: 600, height: 600, channels: 3, background: "#337755" } }).jpeg().toBuffer()).toString("base64")}`;
  await h.request("PUT", "/api/import/model-references/default", { imageDataUrl: thirdUpload, previousImageUrl: staleUrl }, 409);
  assert.deepEqual(await readFile(target), second);

  // If version cannot be established (stat error during replacement check), replacement fails closed with 409.
  const plugin = wardrobeImportApi({
    env: { OPENAI_API_KEY: "test-key", WARDROBE_DATA_DIR: data, WARDROBE_MODEL_REFERENCE: "data/model-reference.png" },
  });
  await plugin.configResolved({ root: h.root });
  let statCalls = 0;
  let injectedStatError = false;
  const flakyStat = {
    ...fileSystem,
    async stat(file, ...args) {
      if (path.resolve(String(file)) === path.resolve(target) && ++statCalls === 3) {
        injectedStatError = true;
        throw Object.assign(new Error("stat failed"), { code: "EIO" });
      }
      return fileSystem.stat(file, ...args);
    },
  };
  await callPluginWithStorage(plugin, flakyStat, "PUT", "/api/import/model-references/default", { imageDataUrl: thirdUpload, previousImageUrl: "/api/import/model-references/default" }, 409);
  assert.equal(injectedStatError, true, "stat failure actually occurred during version check");
  assert.deepEqual(await readFile(target), second);
});

test("local invalid opaque cutout records failed telemetry instead of a successful candidate", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const opaque = await sharp({ create: { width: 64, height: 64, channels: 3, background: "white" } }).png().toBuffer();
  const baseFetch = globalThis.fetch;
  let editDispatches = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).endsWith("/images/edits")) {
      editDispatches++;
      return Response.json({ data: [{ b64_json: opaque.toString("base64") }] });
    }
    return baseFetch(url, options);
  });
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  let settled;
  for (let i = 0; i < 200; i++) {
    settled = await h.request("GET", `/api/import/jobs/${job.id}`);
    if (settled.stages.garment.status === "failed") break;
    await delay(10);
  }
  assert.equal(settled.stages.garment.status, "failed");
  assert.equal(editDispatches, 1);
  const records = await readTelemetry(path.join(h.root, "data"));
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, "technical_failure");
  const report = summarizeTelemetry(records);
  assert.equal(report.overall.firstAttemptSuccess.numerator, 0);
  assert.equal(report.overall.firstAttemptSuccess.denominator, 1);
  assert.deepEqual(report.imageUsage, []);
});

test("detection acceptance and discard reject empty, missing and stale retry IDs with 4xx and no writes", async (t) => {
  const h = await harness(t);
  const { jobs: [job] } = await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") });
  const base = `/api/import/jobs/${job.id}`;
  const jobFile = path.join(h.root, "data", "jobs", job.id, "job.json");
  const before = await readFile(jobFile, "utf8");

  // Missing body, empty object, empty retryId, missing candidateId, and stale retryId all return 4xx (never 500).
  await h.request("POST", `${base}/detection/accept`, undefined, 400);
  await h.request("POST", `${base}/detection/accept`, {}, 400);
  await h.request("POST", `${base}/detection/accept`, { retryId: "", candidateId: "" }, 400);
  await h.request("POST", `${base}/detection/accept`, { retryId: "00000000-0000-4000-8000-000000000099" }, 400);
  await h.request("POST", `${base}/detection/accept`, { retryId: "00000000-0000-4000-8000-000000000099", candidateId: "cand-1" }, 409);
  await h.request("POST", `${base}/detection/discard`, undefined, 400);
  await h.request("POST", `${base}/detection/discard`, {}, 400);
  await h.request("POST", `${base}/detection/discard`, { retryId: "  " }, 400);
  await h.request("POST", `${base}/detection/discard`, { retryId: "stale-retry" }, 409);
  assert.equal(await readFile(jobFile, "utf8"), before, "rejected detection requests write nothing");
});

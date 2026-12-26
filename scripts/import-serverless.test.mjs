import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as fileSystem from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import sharp from "sharp";
import { wardrobeImportApi } from "./import-job-api.mjs";
import { withStorage } from "./storage-fs.mjs";
import { readTelemetry, summarizeTelemetry } from "./generation-telemetry.mjs";

async function harness(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-serverless-import-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await sharp({ create: { width: 64, height: 80, channels: 3, background: "#777777" } }).png().toBuffer();
  await writeFile(path.join(root, "identity.png"), source);
  const requests = [];
  const tasks = [];
  let blockedEndpoint;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.startsWith("https://serverless-import-test.invalid/"), "tests never contact a paid API");
    assert.equal(options.headers.Authorization, "Bearer test-key");
    assert.ok(options.signal instanceof AbortSignal, "cloud provider calls have a timeout signal");
    requests.push(url);
    if (url.endsWith(blockedEndpoint || "-not-blocked")) {
      options.signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
      });
    }
    if (url.endsWith("/responses")) {
      if (JSON.parse(options.body).text.format.name === "wardrobe_modeled_setting") {
        return Response.json({ output_text: JSON.stringify({ setting: "A newly planned setting with soft natural light." }) });
      }
      return Response.json({ output_text: JSON.stringify({ isCleanProductShot: false, items: [{ name: "Grey top", part: "upperbody", color: "#777777", secondaryColor: null, tags: [], boundingBox: { x: 0, y: 0, width: 1000, height: 1000 } }] }) });
    }
    assert.ok(url.endsWith("/images/edits"));
    let output = source;
    if (options.body.getAll("image[]").length === 1) {
      assert.equal(options.body.get("background"), "transparent");
      assert.match(options.body.get("prompt"), /truly transparent background/);
      const pixels = Buffer.alloc(64 * 64 * 4);
      for (let y = 12; y < 52; y++) for (let x = 16; x < 48; x++) {
        const i = (y * 64 + x) * 4;
        pixels.set([119, 119, 119, 253], i);
      }
      output = await sharp(pixels, { raw: { width: 64, height: 64, channels: 4 } }).png().toBuffer();
      if (overrides.garmentOutput) output = overrides.garmentOutput;
    }
    return Response.json({ data: [{ b64_json: output.toString("base64") }] });
  });
  const options = {
    serverless: true,
    env: { OPENAI_API_KEY: "test-key", OPENAI_API_BASE_URL: "https://serverless-import-test.invalid", WARDROBE_DATA_DIR: path.join(root, "data"), WARDROBE_MODEL_REFERENCE: "identity.png" },
    scheduleTask: async (task) => { tasks.push(structuredClone(task)); },
    ...overrides,
  };
  let plugin;
  let handler;
  async function restart(extra = {}) {
    plugin = wardrobeImportApi({ ...options, ...extra });
    await plugin.configResolved({ root });
    plugin.configureServer({ middlewares: { use(value) { handler = value; } } });
  }
  await restart();
  async function request(method, url, payload, extraHeaders = {}, onEnd) {
    const req = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]);
    Object.assign(req, { method, url, headers: { host: "wardrobe.example", "x-forwarded-proto": "https", origin: "https://wardrobe.example", "sec-fetch-site": "same-origin", ...(payload === undefined ? {} : { "content-type": "application/json" }), ...extraHeaders } });
    let result;
    const headers = {};
    const res = { statusCode: 200, setHeader(key, value) { headers[key.toLowerCase()] = value; }, end(value) { result = Buffer.isBuffer(value) ? value : JSON.parse(value); onEnd?.(); } };
    await handler(req, res, () => assert.fail("Unexpected middleware fallthrough"));
    return { status: res.statusCode, body: result, headers };
  }
  async function createJob() {
    const response = await request("POST", "/api/import/jobs", { imageBase64: source.toString("base64") });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    return response.body.jobs[0];
  }
  const jobPath = (id) => path.join(root, "data", "jobs", id, "job.json");
  return {
    root, source, requests, tasks, request, restart, createJob,
    jobPath, loadJob: async (id) => JSON.parse(await readFile(jobPath(id), "utf8")),
    get plugin() { return plugin; },
    blockEndpoint(endpoint) { blockedEndpoint = endpoint; },
  };
}

test("cloud approvals enqueue durable tasks and startup never starts paid image work", async (t) => {
  const h = await harness(t);
  const job = await h.createJob();
  const approved = await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`, { tidyGarment: true });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.stages.garment.status, "queued");
  assert.equal(h.tasks.length, 1);
  assert.equal(h.tasks[0].attempt, 1);
  assert.equal(h.tasks[0].taskId, approved.body.stages.garment.taskId);
  await h.restart();
  assert.equal(h.requests.length, 1, "fresh invocations do not restart queued tasks");
  assert.equal((await h.loadJob(job.id)).stages.garment.status, "queued");
  assert.equal((await h.loadJob(job.id)).tidyGarment, true);
  assert.deepEqual(await h.plugin.runTask({ ...h.tasks[0], taskId: "old-task" }), { skipped: true });
  assert.deepEqual(await h.plugin.runTask({ ...h.tasks[0], attempt: 2 }), { skipped: true });
  assert.deepEqual(await h.plugin.runTask({ ...h.tasks[0], generationId: "old-generation" }), { skipped: true });
  const first = await h.plugin.runTask(h.tasks[0]);
  assert.equal(first.job.stages.garment.status, "cleaning");
  assert.match(first.job.stages.garment.generationPrompt, /Gentle garment tidying/);
  assert.match(first.job.stages.garment.cleanupMode, /^native-transparent-/);
  await h.restart();
  const corrected = (await h.plugin.runTask(h.tasks[0])).job.stages.garment;
  assert.equal(corrected.status, "review");
  assert.equal(corrected.cleanupPreviewUrl, null);
  assert.ok(corrected.nativeTransparencyDiagnostics.correctedPixels > 0);
  const savedSource = await sharp(await readFile(path.join(h.root, "data", "jobs", job.id, path.basename(corrected.cleanupSourceUrl)))).raw().toBuffer();
  const savedCutout = await sharp(await readFile(path.join(h.root, "data", "jobs", job.id, path.basename(corrected.assetUrl)))).raw().toBuffer();
  assert.equal(savedSource[(32 * 64 + 32) * 4 + 3], 253);
  assert.equal(savedCutout[(32 * 64 + 32) * 4 + 3], 255);
  assert.equal((await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/cleanup-preview`, { tolerance: 110 })).status, 409);
  assert.equal(first.job.stages.garment.attempts, 1);
  assert.equal(first.job.stages.modeled.status, "pending");
  assert.deepEqual(await h.plugin.runTask(h.tasks[0]), { skipped: true });
  assert.equal(h.requests.length, 2, "a delivered task calls the image API exactly once");
  const garmentApproved = await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`);
  assert.equal(garmentApproved.status, 200);
  assert.equal(h.tasks.length, 2);
  assert.equal(h.tasks[1].stageName, "modeled");
  assert.equal(h.requests.length, 2, "approving garment schedules modeling without starting it inline");
  assert.equal((await h.plugin.runTask(h.tasks[1])).job.stages.modeled.status, "review");
  assert.deepEqual(await h.plugin.runTask(h.tasks[1]), { skipped: true });
  assert.equal(h.requests.length, 4, "one scene plan and one image request; replay repeats neither");
  const image = await h.request("GET", garmentApproved.body.libraryItem.image);
  assert.equal(image.headers["cache-control"], "private, no-store");
});

test("an opaque API result fails from saved bytes without another model call", async (t) => {
  const opaque = await sharp({ create: { width: 64, height: 64, channels: 3, background: "white" } }).png().toBuffer();
  const h = await harness(t, { garmentOutput: opaque });
  const job = await h.createJob();
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  const first = await h.plugin.runTask(h.tasks[0]);
  assert.equal(first.job.stages.garment.status, "cleaning");
  const midTelemetry = await readTelemetry(path.join(h.root, "data"));
  assert.equal(midTelemetry.length, 1);
  assert.equal(midTelemetry[0].outcome, "unknown", "telemetry stays unknown until cleanup finishes");
  const second = await h.plugin.runTask(h.tasks[0]);
  assert.equal(second.job.stages.garment.status, "failed");
  assert.match(second.job.stages.garment.error, /no transparent PNG background/);
  assert.ok(second.job.stages.garment.failedAssetUrl);
  assert.deepEqual(await h.plugin.runTask(h.tasks[0]), { skipped: true });
  assert.equal(h.requests.length, 2);
  const finalTelemetry = await readTelemetry(path.join(h.root, "data"));
  assert.equal(finalTelemetry.length, 1);
  assert.equal(finalTelemetry[0].id, midTelemetry[0].id, "finishes the same attempt record");
  assert.equal(finalTelemetry[0].outcome, "technical_failure");
  const report = summarizeTelemetry(finalTelemetry);
  assert.equal(report.overall.firstAttemptSuccess.numerator, 0);
  assert.equal(report.overall.firstAttemptSuccess.denominator, 1);
  assert.deepEqual(report.imageUsage, []);
});

test("HTTP success waits for durable scheduling and failed scheduling remains manually retryable", async (t) => {
  let markScheduled;
  const scheduled = new Promise((resolve) => { markScheduled = resolve; });
  let release;
  const durableWrite = new Promise((resolve) => { release = resolve; });
  const events = [];
  const h = await harness(t, { scheduleTask: async () => { markScheduled(); await durableWrite; events.push("scheduled"); } });
  const job = await h.createJob();
  const pending = h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`, undefined, {}, () => events.push("responded"));
  await scheduled;
  assert.deepEqual(events, [], "success cannot precede durable task storage");
  assert.equal((await h.loadJob(job.id)).stages.garment.status, "queued");
  release();
  assert.equal((await pending).status, 200);
  assert.deepEqual(events, ["scheduled", "responded"]);

  let failedTask;
  await h.restart({ scheduleTask: async (task) => { failedTask = structuredClone(task); throw new Error("queue unavailable"); } });
  const second = await h.createJob();
  assert.equal((await h.request("POST", `/api/import/jobs/${second.id}/stages/crop/approve`)).status, 503);
  assert.equal((await h.loadJob(second.id)).stages.garment.status, "failed");
  assert.deepEqual(await h.plugin.runTask(failedTask), { skipped: true }, "uncertain delivery cannot start a failed scheduling attempt");
  await h.restart({ scheduleTask: async (task) => { h.tasks.push(task); } });
  const retry = await h.request("POST", `/api/import/jobs/${second.id}/stages/garment/regenerate`, {});
  assert.equal(retry.status, 202);
  assert.notEqual(h.tasks[0].taskId, failedTask.taskId);
  assert.deepEqual(await h.plugin.runTask(failedTask), { skipped: true });
  assert.equal((await h.plugin.runTask(h.tasks[0])).job.stages.garment.status, "cleaning");
  assert.equal((await h.plugin.runTask(h.tasks[0])).job.stages.garment.status, "review");
});

test("crash recovery fails only the matching attempt and permits a new explicit task", async (t) => {
  const h = await harness(t);
  const job = await h.createJob();
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  const current = await h.loadJob(job.id);
  current.stages.garment.status = "processing";
  current.stages.garment.attempts = 1;
  await writeFile(h.jobPath(job.id), JSON.stringify(current));
  await h.restart();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(await h.plugin.runTask(h.tasks[0]), { skipped: true });
  assert.deepEqual(await h.plugin.failTask({ ...h.tasks[0], taskId: "obsolete" }), { skipped: true });
  assert.equal((await h.plugin.failTask(h.tasks[0])).job.stages.garment.status, "failed");
  assert.equal((await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/regenerate`, {})).status, 202);
  assert.equal(h.tasks[1].attempt, 2);
  assert.equal((await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/regenerate`, {})).status, 409);
  assert.deepEqual(await h.plugin.failTask(h.tasks[0]), { skipped: true }, "old failures cannot overwrite a new task");
  assert.deepEqual(await h.plugin.runTask(h.tasks[0]), { skipped: true });
  assert.equal((await h.plugin.runTask(h.tasks[1])).job.stages.garment.status, "cleaning");
  assert.equal((await h.plugin.runTask(h.tasks[1])).job.stages.garment.status, "review");
  assert.equal(h.requests.length, 2);
});

test("cloud mutation checks preserve empty fetches and reject cross-origin or non-JSON submissions", async (t) => {
  const h = await harness(t);
  const payload = { imageBase64: h.source.toString("base64") };
  for (const headers of [
    { origin: "https://attacker.example" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ]) {
    assert.equal((await h.request("POST", "/api/import/jobs", payload, headers)).status, 403);
  }
  for (const headers of [{ "content-type": "text/plain" }, { "content-type": undefined }]) {
    assert.equal((await h.request("POST", "/api/import/jobs", payload, headers)).status, 415);
  }
  assert.equal(h.requests.length, 0);
  const job = await h.createJob();
  assert.equal((await h.request("DELETE", `/api/import/jobs/${job.id}`, undefined, { origin: undefined, "sec-fetch-site": undefined })).status, 200);
});

test("provider deadlines abort analysis and image calls without retrying", async (t) => {
  const h = await harness(t, { requestTimeoutMs: 25 });
  // AbortSignal.timeout uses an unref timer; this timer only keeps the test's
  // process alive until the mocked network requests receive their aborts.
  const keepAlive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(keepAlive));
  const job = await h.createJob();
  await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
  h.blockEndpoint("/images/edits");
  const result = await h.plugin.runTask(h.tasks[0]);
  assert.equal(result.job.stages.garment.status, "failed");
  assert.match(result.job.stages.garment.error, /timeout/i);
  assert.deepEqual(await h.plugin.runTask(h.tasks[0]), { skipped: true });
  h.blockEndpoint("/responses");
  assert.equal((await h.request("POST", "/api/import/jobs", { imageBase64: h.source.toString("base64") })).status, 500);
  assert.equal(h.requests.length, 3, "neither timeout automatically repeats the paid call");
});

test("cloud reads neither initialize storage nor clean up hidden jobs", async (t) => {
  const h = await harness(t, { readOnly: true });
  assert.deepEqual((await h.request("GET", "/api/import/jobs")).body, []);
  await assert.rejects(access(path.join(h.root, "data")), { code: "ENOENT" });
  await h.restart({ readOnly: false });
  const job = await h.createJob();
  job.stages.crop.status = "rejected";
  await writeFile(h.jobPath(job.id), JSON.stringify(job));
  await h.restart({ readOnly: true });
  assert.deepEqual((await h.request("GET", "/api/import/jobs")).body, []);
  await access(h.jobPath(job.id));
});

test("hosted manual uploads reject active work and invalidate old task delivery without paid calls", async (t) => {
  const h = await harness(t);
  const job = await h.createJob();
  const base = `/api/import/jobs/${job.id}/stages`;
  await h.request("POST", `${base}/crop/approve`);
  await h.plugin.runTask(h.tasks[0]);
  await h.plugin.runTask(h.tasks[0]);
  await h.request("POST", `${base}/garment/approve`);
  const oldTask = h.tasks[1];
  const bytes = await sharp({ create: { width: 900, height: 600, channels: 3, background: "#888888" } }).png().toBuffer();
  const input = { imageDataUrl: `data:image/png;base64,${bytes.toString("base64")}` };
  assert.equal((await h.request("POST", `${base}/modeled/upload`, input)).status, 409);
  await h.plugin.failTask(oldTask, "Refused");
  const calls = h.requests.length;
  assert.equal((await h.request("POST", `${base}/modeled/upload`, input, { origin: "https://evil.invalid" })).status, 403);
  const uploaded = await h.request("POST", `${base}/modeled/upload`, input);
  assert.equal(uploaded.status, 200);
  assert.equal(uploaded.body.stages.modeled.status, "review");
  assert.deepEqual(await h.plugin.runTask(oldTask), { skipped: true });
  await h.restart();
  assert.equal((await h.loadJob(job.id)).stages.modeled.source, "uploaded");
  assert.equal((await h.request("POST", `${base}/modeled/approve`)).status, 200);
  assert.equal(h.requests.length, calls);
  assert.equal(h.tasks.length, 2, "uploading never queues generation");
});

test("hosted Terra timeouts keep the crop, consume one attempt, and never replay after restart", async t => {
  const h = await harness(t, { requestTimeoutMs: 25 });
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const job = await h.createJob();
  const base = `/api/import/jobs/${job.id}`;
  const requestId = "00000000-0000-4000-8000-000000000010";
  h.blockEndpoint("/responses");
  const failed = await h.request("POST", `${base}/detection/retry`, { requestId });
  assert.equal(failed.status, 502);
  const after = await h.loadJob(job.id);
  assert.deepEqual(after.metadata, job.metadata);
  assert.deepEqual(after.stages, job.stages);
  assert.equal(after.detectionRetryAttempt.status, "failed");
  await h.restart();
  assert.equal((await h.request("POST", `${base}/detection/retry`, { requestId })).status, 409);
  assert.equal(h.requests.length, 2);
  assert.equal(h.tasks.length, 0, "retry does not enqueue image generation");
});

test("hosted Terra retry enforces origin checks and recovers an interrupted attempt without auto-spending", async t => {
  const h = await harness(t);
  const job = await h.createJob();
  const base = `/api/import/jobs/${job.id}`;
  const requestId = "00000000-0000-4000-8000-000000000011";
  assert.equal((await h.request("POST", `${base}/detection/retry`, { requestId }, { origin: "https://other.example" })).status, 403);
  const stored = await h.loadJob(job.id);
  stored.detectionRetryAttempt = { id: requestId, status: "started", createdAt: "2020-01-01T00:00:00.000Z" };
  await writeFile(h.jobPath(job.id), JSON.stringify(stored));
  await h.restart();
  await h.request("GET", "/api/import/jobs");
  assert.equal(h.requests.length, 1);
  assert.equal((await h.request("POST", `${base}/detection/retry`, { requestId })).status, 409);
  const response = await h.request("POST", `${base}/detection/retry`, { requestId: "00000000-0000-4000-8000-000000000012" });
  assert.equal(response.status, 200);
  assert.equal(response.body.detectionRetry.candidates.length, 1);
  assert.equal(h.requests.length, 2);
});

test("hosted original override saves a browser mask without scheduling generation", async t => {
  const h = await harness(t);
  const job = await h.createJob();
  const mask = await sharp({ create: { width: 64, height: 80, channels: 3, background: '#000000' } })
    .composite([{ input: await sharp({ create: { width: 32, height: 48, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 16, top: 16 }]).png().toBuffer();
  const endpoint = `/api/import/jobs/${job.id}/stages/crop/use-original`;
  const bad = await h.request('POST', endpoint, { confirmOriginal: true, maskDataUrl: 'invalid' });
  assert.equal(bad.status, 400);
  const result = await h.request('POST', endpoint, { confirmOriginal: true, maskDataUrl: `data:image/png;base64,${mask.toString('base64')}` });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.stages.garment.backgroundRemoved, true);
  assert.equal(result.body.stages.garment.status, 'review');
  assert.equal(h.tasks.length, 0);
  assert.equal(h.requests.length, 1);
  await h.restart();
  const restored = await h.request('GET', `/api/import/jobs/${job.id}`);
  assert.equal(restored.body.stages.garment.backgroundRemoved, true);
});

test("modeled approval publishes before completing, and a stale complete job is finished rather than returned", async (t) => {
  const h = await harness(t);
  const toModeledReview = async () => {
    const job = await h.createJob();
    const before = h.tasks.length;
    await h.request("POST", `/api/import/jobs/${job.id}/stages/crop/approve`);
    await h.plugin.runTask(h.tasks[before]);
    assert.equal((await h.plugin.runTask(h.tasks[before])).job.stages.garment.status, "review");
    assert.equal((await h.request("POST", `/api/import/jobs/${job.id}/stages/garment/approve`)).status, 200);
    assert.equal((await h.plugin.runTask(h.tasks[before + 1])).job.stages.modeled.status, "review");
    return job;
  };
  const library = async () => (await h.request("GET", "/api/import/wardrobe")).body;
  const first = await toModeledReview();
  // The job write after publication fails, as with a lost lease or a timeout.
  const failing = { ...fileSystem, async writeFile(file, data, ...args) {
    if (/job\.json|\.tmp$/.test(String(file)) && String(data).includes('"status": "complete"')) throw Object.assign(new Error("Simulated lost write"), { code: "EIO" });
    return fileSystem.writeFile(file, data, ...args);
  } };
  assert.equal((await withStorage(failing, () => h.request("POST", `/api/import/jobs/${first.id}/stages/modeled/approve`))).status, 500);
  assert.ok((await library()).find((item) => item.id === `import-${first.id}`).modeledImage, "the item was published first");
  const pending = await h.loadJob(first.id);
  assert.equal(pending.status, "active");
  assert.equal(pending.stages.modeled.status, "review", "the job stays reviewable rather than hidden");
  assert.equal((await h.request("POST", `/api/import/jobs/${first.id}/stages/modeled/approve`)).status, 200, "re-approval is idempotent");
  await assert.rejects(access(h.jobPath(first.id)), { code: "ENOENT" });

  // A complete job saved by an older release before its library write.
  const second = await toModeledReview();
  const stale = await h.loadJob(second.id);
  Object.assign(stale.stages.modeled, { status: "approved", decision: "approved" });
  stale.status = "complete";
  await writeFile(h.jobPath(second.id), JSON.stringify(stale));
  assert.equal((await library()).find((item) => item.id === `import-${second.id}`).modeledImage, null);
  const requests = h.requests.length;
  const replacement = await h.request("POST", `/api/import/wardrobe/import-${second.id}/modeled`);
  assert.equal(replacement.status, 200, JSON.stringify(replacement.body));
  assert.equal(replacement.body.modeledReplacement, true, "a new replacement job, not the stale complete one");
  assert.equal(replacement.body.status, "active");
  const item = (await library()).find((entry) => entry.id === `import-${second.id}`);
  assert.ok(item.modeledImage, "the interrupted publication was finished");
  assert.equal(replacement.body.stages.modeled.assetUrl, item.modeledImage);
  assert.equal(h.requests.length, requests, "finishing publication makes no paid request");
});

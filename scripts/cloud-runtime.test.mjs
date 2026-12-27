import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CLOUD_ROOT, createCloudStore } from "./cloud-store.mjs";
import { currentStorage, mkdir, readFile, withStorage, writeFile } from "./storage-fs.mjs";
import { createPlugin } from "../server/plugins.mjs";
import { executeCloudTask, INTERRUPTED } from "../server/task-runner.mjs";
import { createTask, readTask, saveTask, reservePaidCall } from "../server/task-store.mjs";
import sharp from "sharp";
import { outsideRequestLease, independentDecisionLeases, leaseFreeRequests } from "../server/request-lease.mjs";
import { decide } from "./decisions.mjs";
import { decisionsResponse } from "./test-helpers/decisions-response.mjs";
import { testBlob, testDatabase } from "./test-helpers/cloud-fixtures.mjs";

async function harness(t, onQuery) {
  // All persistence is an embedded test database and private in-memory blobs.
  // Any accidental live provider/network call must fail immediately.
  t.mock.method(globalThis, "fetch", async () => assert.fail("Cloud runtime tests must never make network or paid API calls"));
  const { pg, database } = testDatabase(t, onQuery);
  const { blob, blobs, reads: blobReads } = testBlob((options) => {
    assert.equal(options.access, "private");
    assert.equal(options.useCache, true);
  });
  const store = createCloudStore({ database, blob });
  await store.initialize();
  const write = (operation) => store.withLease(() => withStorage(store, operation));
  const read = (operation) => withStorage(store, operation);
  return {
    pg, database, store, blobs, blobReads, write, read,
    otherStore: () => createCloudStore({ database, blob }),
    task: (payload) => write(() => createTask(payload)),
    storedTask: (id) => read(() => readTask(id)),
  };
}

function useTestProvider(t) {
  for (const [name, value] of [["OPENAI_API_KEY", "test-key"], ["OPENAI_API_BASE_URL", "https://wardrobe-test.invalid"]]) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
}

function fakeRuntime(h, behavior = {}) {
  const calls = { factory: [], reserve: 0, run: [], fail: [], close: 0 };
  return {
    calls,
    options: {
      store: h.store,
      enabled: () => true,
      async reserve() {
        calls.reserve += 1;
        assert.equal(currentStorage(), h.store);
        if (behavior.reserve) return behavior.reserve();
        await writeFile(`${CLOUD_ROOT}/reserved.json`, JSON.stringify({ count: calls.reserve }));
      },
      async pluginFactory(kind, { beforePaidCall }) {
        calls.factory.push(kind);
        return {
          async runTask(payload) {
            await beforePaidCall("image");
            calls.run.push(structuredClone(payload));
            return behavior.run ? behavior.run(payload, calls.run.length) : undefined;
          },
          async failTask(payload, message) {
            calls.fail.push({ payload: structuredClone(payload), message });
            await writeFile(`${CLOUD_ROOT}/failure.json`, JSON.stringify({ payload, message }));
          },
          async closeBundle() { calls.close += 1; },
        };
      },
    },
  };
}

test("durable task completion exposes persisted bytes and duplicate delivery makes no second paid call", async (t) => {
  const h = await harness(t);
  const task = await h.task({ kind: "import", jobId: "import-one", stageName: "garment", taskId: randomUUID() });
  const bytes = Buffer.from([137, 80, 78, 71, 0, 255, 9]);
  const runtime = fakeRuntime(h, { run: async () => {
    await mkdir(`${CLOUD_ROOT}/results`, { recursive: true });
    await writeFile(`${CLOUD_ROOT}/results/image.png`, bytes);
    await writeFile(`${CLOUD_ROOT}/results/result.json`, JSON.stringify({ image: "image.png", accepted: false }));
    return { skipped: false, job: { stages: { garment: { status: "review" } } } };
  } });
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: false });
  const stored = await h.storedTask(task.id);
  assert.equal(stored.state, "done");
  assert.equal(stored.step, 1);
  const freshStore = h.otherStore();
  assert.deepEqual(await freshStore.readFile(`${CLOUD_ROOT}/results/image.png`), bytes);
  assert.deepEqual(JSON.parse(await freshStore.readFile(`${CLOUD_ROOT}/results/result.json`, "utf8")), { image: "image.png", accepted: false });
  for (const step of [0, 1, 0]) assert.deepEqual(await executeCloudTask(task.id, step, runtime.options), { more: false });
  assert.equal(runtime.calls.reserve, 1);
  assert.equal(runtime.calls.run.length, 1);
  assert.equal(runtime.calls.close, 1);
  assert.deepEqual(runtime.calls.factory, ["import"]);
  assert.equal(runtime.calls.fail.length, 0, "settled import does not reload the job for redundant reconciliation");
  assert.equal(h.blobs.size, 1);
  assert.equal(h.blobReads.length, 1);
});

test("outfit continuations advance one durable step and old deliveries cannot repeat it", async (t) => {
  const h = await harness(t);
  const task = await h.task({ kind: "outfit", jobId: "outfit-one", taskId: randomUUID() });
  const runtime = fakeRuntime(h, { run: async (payload, count) => {
    await writeFile(`${CLOUD_ROOT}/progress.json`, JSON.stringify({ count }));
    return count === 1;
  } });
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: true });
  assert.equal((await h.storedTask(task.id)).state, "pending");
  assert.equal((await h.storedTask(task.id)).step, 1);
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: true });
  assert.equal(runtime.calls.run.length, 1);
  await assert.rejects(executeCloudTask(task.id, 2, runtime.options), /out of order/);
  assert.equal((await h.storedTask(task.id)).step, 1);
  assert.deepEqual(await executeCloudTask(task.id, 1, runtime.options), { more: false });
  assert.equal((await h.storedTask(task.id)).state, "done");
  assert.equal((await h.storedTask(task.id)).step, 2);
  assert.deepEqual(await executeCloudTask(task.id, 1, runtime.options), { more: false });
  assert.equal(runtime.calls.run.length, 2);
  assert.equal(runtime.calls.reserve, 2);
  assert.equal(runtime.calls.close, 2);
  assert.equal(JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/progress.json`, "utf8")).count, 2);
});

test("an interrupted running task fails visibly without reserving or repeating paid work", async (t) => {
  const h = await harness(t);
  const task = await h.task({ kind: "import", jobId: "interrupted", taskId: randomUUID() });
  await h.write(() => saveTask({ ...task, state: "running", startedAt: new Date().toISOString() }));
  const runtime = fakeRuntime(h);
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: false });
  assert.equal(runtime.calls.reserve, 0);
  assert.equal(runtime.calls.run.length, 0);
  assert.deepEqual(runtime.calls.fail, [{ payload: task.payload, message: INTERRUPTED }]);
  const stored = await h.storedTask(task.id);
  assert.equal(stored.state, "failed");
  assert.equal(stored.error, INTERRUPTED);
  assert.equal(JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/failure.json`, "utf8")).message, INTERRUPTED);
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: false });
  assert.equal(runtime.calls.fail.length, 1);
  assert.equal(runtime.calls.close, 1);
});

test("failure after provider dispatch is recorded and never retried by task redelivery", async (t) => {
  const h = await harness(t);
  const task = await h.task({ kind: "import", jobId: "failed", taskId: randomUUID() });
  const runtime = fakeRuntime(h, { run: async () => {
    await writeFile(`${CLOUD_ROOT}/provider-started.json`, "true");
    throw new Error("provider connection lost after dispatch");
  } });
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: false });
  assert.equal((await h.storedTask(task.id)).state, "failed");
  assert.equal((await h.storedTask(task.id)).error, INTERRUPTED);
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/provider-started.json`, "utf8"), "true");
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: false });
  assert.equal(runtime.calls.reserve, 1);
  assert.equal(runtime.calls.run.length, 1);
  assert.equal(runtime.calls.fail.length, 1);
  assert.equal(runtime.calls.close, 1);
});

test("the mutation lease excludes a competing worker throughout paid generation", async (t) => {
  const h = await harness(t);
  const task = await h.task({ kind: "import", jobId: "held", taskId: randomUUID() });
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  let release;
  const waitForRelease = new Promise((resolve) => { release = resolve; });
  const runtime = fakeRuntime(h, { run: async () => { signalStarted(); await waitForRelease; } });
  const running = executeCloudTask(task.id, 0, runtime.options);
  await started;
  try {
    const competing = h.otherStore();
    await assert.rejects(executeCloudTask(task.id, 0, { ...runtime.options, store: competing }), { code: "EBUSY" });
    assert.equal(runtime.calls.reserve, 1);
    assert.equal(runtime.calls.run.length, 1);
    assert.equal((await h.storedTask(task.id)).state, "running");
  } finally { release(); }
  assert.deepEqual(await running, { more: false });
  assert.equal((await h.storedTask(task.id)).state, "done");
});

test("a spending limit failure records an actionable error before any paid dispatch", async (t) => {
  const h = await harness(t);
  const task = await h.task({ kind: "outfit", jobId: "limited", taskId: randomUUID() });
  const message = "The daily limit has been reached. Try again tomorrow.";
  const runtime = fakeRuntime(h, { reserve: async () => { throw Object.assign(new Error(message), { status: 429 }); } });
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: false });
  assert.equal(runtime.calls.run.length, 0);
  assert.equal(runtime.calls.reserve, 1);
  assert.equal((await h.storedTask(task.id)).state, "failed");
  assert.equal((await h.storedTask(task.id)).error, message);
  assert.deepEqual(runtime.calls.fail, [{ payload: task.payload, message }]);
});

test("disabled hosted generation fails the task before reserving or dispatching paid work", async (t) => {
  const h = await harness(t);
  const task = await h.task({ kind: "import", jobId: "disabled", taskId: randomUUID() });
  const runtime = fakeRuntime(h);
  assert.deepEqual(await executeCloudTask(task.id, 0, { ...runtime.options, enabled: () => false }), { more: false });
  assert.equal(runtime.calls.run.length, 0);
  assert.equal(runtime.calls.reserve, 0);
  assert.deepEqual(runtime.calls.fail, [{ payload: task.payload, message: "Hosted generation is disabled." }]);
  assert.equal((await h.storedTask(task.id)).state, "failed");
  assert.equal((await h.storedTask(task.id)).error, "Hosted generation is disabled.");
  assert.equal(runtime.calls.close, 1);
  assert.deepEqual(await executeCloudTask(task.id, 0, runtime.options), { more: false });
  assert.equal(runtime.calls.run.length, 0, "reenabling generation does not replay an explicitly failed task");
});

test("real plugin pending tasks reconstruct missing outbox entries with the original durable identity", async (t) => {
  const h = await harness(t);
  const imported = { jobId: randomUUID(), taskId: randomUUID() };
  const outfit = { jobId: randomUUID(), taskId: randomUUID() };
  const date = new Date().toISOString();
  await h.write(async () => {
    await mkdir(`${CLOUD_ROOT}/jobs/${imported.jobId}`, { recursive: true });
    await mkdir(`${CLOUD_ROOT}/outfit-jobs/${outfit.jobId}`, { recursive: true });
    for (const directory of ["imported", "outfit-images"]) await mkdir(`${CLOUD_ROOT}/${directory}`);
    await writeFile(`${CLOUD_ROOT}/library.json`, "[]");
    await writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify({ version: 1, outfits: [] }));
    await writeFile(`${CLOUD_ROOT}/jobs/${imported.jobId}/job.json`, JSON.stringify({
      id: imported.jobId, status: "active", createdAt: date, updatedAt: date,
      stages: { crop: { status: "approved" }, garment: { status: "queued", attempts: 0, taskId: imported.taskId }, modeled: { status: "pending", attempts: 0 } },
    }));
    await writeFile(`${CLOUD_ROOT}/outfit-jobs/${outfit.jobId}/job.json`, JSON.stringify({
      version: 1, id: outfit.jobId, count: 1, direction: "", modelReferenceId: "default", status: "planning",
      createdAt: date, updatedAt: date, error: null, outfits: [], internal: { cloudTaskId: outfit.taskId },
    }));
  });
  const expected = [
    { kind: "import", jobId: imported.jobId, stageName: "garment", taskId: imported.taskId, attempt: 1, generationId: null },
    { kind: "outfit", jobId: outfit.jobId, taskId: outfit.taskId },
  ];
  const discovered = [];
  await h.read(async () => {
    for (const kind of ["import", "outfit"]) {
      const plugin = await createPlugin(kind, { readOnly: true });
      try { discovered.push(...await plugin.pendingTasks()); }
      finally { await plugin.closeBundle?.(); }
    }
  });
  assert.deepEqual(discovered, expected);
  for (const payload of discovered) {
    await assert.rejects(h.storedTask(payload.taskId), { code: "ENOENT" });
    const reconstructed = await h.task(payload);
    assert.equal(reconstructed.id, payload.taskId, "job state and outbox share a stable task identity");
    assert.equal(reconstructed.state, "pending");
    assert.deepEqual((await h.storedTask(payload.taskId)).payload, payload);
    await assert.rejects(h.task(payload), { code: "EEXIST" }, "recovery cannot create a second outbox record for the same paid attempt");
  }
  assert.equal(h.blobs.size, 0);
});

test("hosted import starts reuse the validated read and retain provider revision checks", async t => {
  const h = await harness(t);
  const jobId = randomUUID(), dir = `${CLOUD_ROOT}/jobs/${jobId}`, file = `${dir}/job.json`;
  const png = await sharp({ create: { width: 64, height: 80, channels: 3, background: "#777777" } }).png().toBuffer();
  await h.write(async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(`${dir}/garment-1.png`, png);
    await writeFile(`${CLOUD_ROOT}/model-reference.png`, png);
    await writeFile(`${CLOUD_ROOT}/library.json`, "[]");
  });
  useTestProvider(t);
  const events = [];
  t.mock.method(globalThis, "fetch", async url => {
    events.push(new URL(url).pathname);
    if (url.endsWith("/responses")) return Response.json({ output_text: JSON.stringify({ setting: "A sunny garden." }) });
    return Response.json({ data: [{ b64_json: png.toString("base64") }] });
  });

  async function run(stageName, { stale = false, expire = false } = {}) {
    const taskId = randomUUID();
    const stages = { crop: { status: "approved" }, garment: { status: "approved", attempts: 1 }, modeled: { status: "pending", attempts: 0 } };
    stages[stageName] = { status: "queued", attempts: 0, taskId };
    const job = { id: jobId, status: "active", stages, internal: { cropFile: "garment-1.png" } };
    await h.write(() => writeFile(file, JSON.stringify(job)));
    const task = await h.task({ kind: "import", jobId, stageName, taskId, attempt: 1, generationId: stale ? randomUUID() : null });
    events.length = 0;
    let firstSave = true;
    const store = {
      ...h.store,
      readFile(path, options) {
        if (path === file) events.push("read");
        return h.store.readFile(path, options);
      },
      async writeFile(path, bytes, options) {
        if (path === file && firstSave) {
          firstSave = false;
          if (expire) await h.pg.query("UPDATE wardrobe_storage_lease SET expires_at = clock_timestamp() - interval '1 second' WHERE id = 1");
          await h.store.writeFile(path, bytes, options);
          events.push(JSON.parse(bytes).stages[stageName].status);
          return;
        }
        return h.store.writeFile(path, bytes, options);
      },
    };
    const result = await executeCloudTask(task.id, 0, {
      store, enabled: () => true, reserve: kind => { events.push(`reserve ${kind}`); },
    });
    const more = !expire && !stale && stageName === "garment";
    assert.deepEqual(result, expire ? { busy: true } : { more });
    assert.equal((await h.storedTask(task.id)).state, expire ? "running" : more ? "pending" : "done");
    return JSON.parse(await h.store.readFile(file, "utf8")).stages[stageName];
  }

  const image = ["reserve image", "read", "/images/edits", "read"];
  assert.equal((await run("garment")).status, "cleaning");
  assert.deepEqual(events, ["read", "processing", ...image]);
  assert.equal((await run("modeled")).status, "review");
  assert.deepEqual(events, ["read", "processing", "reserve text", "read", "/responses", "read", ...image, "read"]);
  assert.equal((await run("garment", { stale: true })).status, "queued");
  assert.deepEqual(events, ["read", "read"], "skipped delivery still reconciles");
  assert.equal((await run("garment", { expire: true })).status, "queued");
  assert.deepEqual(events, ["read"], "a fenced processing save must succeed before reservation or dispatch");
});

test("import generation reloads on adapters without leases and on mismatched job paths", async t => {
  const h = await harness(t);
  const jobId = randomUUID(), taskId = randomUUID();
  const task = { kind: "import", jobId, stageName: "garment", taskId, attempt: 1, generationId: null };
  const file = id => `${CLOUD_ROOT}/jobs/${id}/job.json`;
  await h.write(async () => {
    const plugin = await createPlugin("import");
    for (const [store, id] of [[{}, jobId], [h.store, randomUUID()]]) {
      const reads = [];
      const storage = {
        ...store,
        async readFile(path) {
          reads.push(path);
          if (reads.length === 2) throw Object.assign(new Error("Reload failed"), { code: "EIO" });
          return JSON.stringify({ id, stages: { garment: { status: "queued", attempts: 0, taskId } } });
        },
      };
      await assert.rejects(withStorage(storage, () => plugin.runTask(task)), { code: "EIO" });
      assert.deepEqual(reads, [file(jobId), file(id)]);
    }
  });
});

test("actual import reconciliation fails orphaned processing and preserves completed review or approval", async (t) => {
  const h = await harness(t);
  const date = new Date().toISOString();
  const cases = [];
  await h.write(async () => {
    for (const status of ["processing", "review", "approved"]) {
      const id = randomUUID();
      const taskId = randomUUID();
      const file = `${CLOUD_ROOT}/jobs/${id}/job.json`;
      const job = {
        id, status: "active", createdAt: date, updatedAt: date,
        stages: {
          crop: { status: "approved" },
          garment: { status, attempts: 1, taskId, error: null, assetUrl: status === "processing" ? null : `/api/import/assets/${id}/garment-1.png` },
          modeled: { status: "pending", attempts: 0 },
        },
      };
      await mkdir(`${CLOUD_ROOT}/jobs/${id}`, { recursive: true });
      const original = JSON.stringify(job);
      await writeFile(file, original);
      // An absent outbox is reconstructed pending even though the job's
      // processing state proves the original attempt may have reached OpenAI.
      const task = await createTask({ kind: "import", jobId: id, stageName: "garment", taskId, attempt: 1, generationId: null });
      cases.push({ task, file, status, original });
    }
  });
  let reservations = 0;
  const options = { store: h.store, enabled: () => true, reserve: async () => { reservations += 1; } };
  for (const fixture of cases) {
    assert.deepEqual(await executeCloudTask(fixture.task.id, 0, options), { more: false });
    const written = await h.store.readFile(fixture.file, "utf8");
    const job = JSON.parse(written);
    if (fixture.status === "processing") {
      assert.equal(job.stages.garment.status, "failed");
      assert.equal(job.stages.garment.error, INTERRUPTED);
      assert.equal(job.stages.garment.attempts, 1, "recovery never starts a new paid attempt");
    } else {
      assert.equal(written, fixture.original, "settled stage state and output remain unchanged");
    }
    assert.equal((await h.storedTask(fixture.task.id)).state, "done");
    assert.deepEqual(await executeCloudTask(fixture.task.id, 0, options), { more: false });
  }
  assert.equal(reservations, 0, "skipped work and redelivery consume no reservations");
  assert.equal(h.blobs.size, 0);
});

test("actual outfit reconciliation fails only orphaned generating items and preserves settled output", async (t) => {
  const h = await harness(t);
  const date = new Date().toISOString();
  const cases = [];
  const accepted = [];
  await h.write(async () => {
    await mkdir(`${CLOUD_ROOT}/outfit-jobs`, { recursive: true });
    await writeFile(`${CLOUD_ROOT}/library.json`, "[]");
    for (const orphan of [true, false]) {
      const id = randomUUID();
      const taskId = randomUUID();
      const file = `${CLOUD_ROOT}/outfit-jobs/${id}/job.json`;
      const prefix = orphan ? "orphan" : "settled";
      const makeOutfit = (status, suffix) => ({
        id: `${prefix}-${suffix}`, name: `${status} outfit`, garmentIds: [`top-${prefix}-${suffix}`, `bottom-${prefix}-${suffix}`],
        occasion: ["casual"], reason: "A balanced outfit.", setting: "A quiet courtyard", status,
        image: status === "accepted" ? `/api/outfits/images/${prefix}-${suffix}.png`
          : status === "review" ? `/api/outfits/jobs/${id}/assets/${prefix}-${suffix}.png` : null,
        attempts: 1, prompt: null, error: null, internal: { history: [] },
      });
      const outfits = [...(orphan ? [makeOutfit("generating", "uncertain")] : []), makeOutfit("review", "review"), makeOutfit("accepted", "accepted")];
      accepted.push(structuredClone(outfits.at(-1)));
      const job = { version: 1, id, count: outfits.length, direction: "", modelReferenceId: "default", status: orphan ? "generating" : "review", createdAt: date, updatedAt: date, error: null, outfits, internal: { cloudTaskId: taskId } };
      await mkdir(`${CLOUD_ROOT}/outfit-jobs/${id}`);
      const original = JSON.stringify(job);
      await writeFile(file, original);
      const task = await createTask({ kind: "outfit", jobId: id, taskId });
      cases.push({ orphan, file, task, original, outfits });
    }
    await writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify({ version: 1, outfits: accepted }));
  });
  const manifestBefore = await h.store.readFile(`${CLOUD_ROOT}/outfits.json`, "utf8");
  let reservations = 0;
  const options = { store: h.store, enabled: () => true, reserve: async () => { reservations += 1; } };
  for (const fixture of cases) {
    assert.deepEqual(await executeCloudTask(fixture.task.id, 0, options), { more: false });
    const written = await h.store.readFile(fixture.file, "utf8");
    const job = JSON.parse(written);
    if (fixture.orphan) {
      assert.equal(job.outfits[0].status, "failed");
      assert.equal(job.outfits[0].error, INTERRUPTED);
      assert.equal(job.outfits[0].attempts, 1, "the uncertain image request was not repeated");
      assert.deepEqual(job.outfits.slice(1), fixture.outfits.slice(1), "review and accepted outfits survive recovery exactly");
    } else {
      assert.equal(written, fixture.original, "settled jobs are not rewritten or marked failed");
    }
    assert.equal((await h.storedTask(fixture.task.id)).state, "done");
    assert.deepEqual(await executeCloudTask(fixture.task.id, 0, options), { more: false });
  }
  assert.equal(reservations, 0, "reconciliation dispatches no provider requests");
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/outfits.json`, "utf8"), manifestBefore);
  assert.equal(h.blobs.size, 0);
});

test("real cloud import and outfit plugins can initialize and serve reads without a write lease", async (t) => {
  const h = await harness(t);
  await h.write(async () => {
    for (const directory of ["jobs", "imported", "outfit-jobs", "outfit-images"]) await mkdir(`${CLOUD_ROOT}/${directory}`);
    await writeFile(`${CLOUD_ROOT}/library.json`, "[]");
    await writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify({ version: 1, outfits: [] }));
  });
  const before = (await h.pg.query("SELECT path, kind, text_content, blob_url, size, updated_at FROM wardrobe_files ORDER BY path")).rows;
  async function get(plugin, url) {
    let handler;
    plugin.configureServer({ middlewares: { use(value) { handler = value; } } });
    const req = Object.assign(Readable.from([]), { method: "GET", url, headers: {} });
    let result;
    const res = { statusCode: 200, setHeader() {}, end(value) { result = JSON.parse(value); } };
    await handler(req, res, () => assert.fail("Unexpected middleware fallthrough"));
    assert.equal(res.statusCode, 200, JSON.stringify(result));
    return result;
  }
  await h.read(async () => {
    const imports = await createPlugin("import", { readOnly: true });
    try {
      assert.deepEqual(await get(imports, "/api/import/wardrobe"), []);
      assert.deepEqual(await get(imports, "/api/import/jobs"), []);
      assert.equal((await get(imports, "/api/import/config")).hasModelReference, false);
    } finally { await imports.closeBundle?.(); }
    const outfits = await createPlugin("outfit", { readOnly: true });
    try {
      assert.deepEqual(await get(outfits, "/api/outfits"), { version: 1, outfits: [], removedOutfits: [], plans: [], plansRevision: "initial", garmentWears: [] });
      assert.deepEqual(await get(outfits, "/api/outfits/jobs"), { jobs: [], warnings: [] });
    } finally { await outfits.closeBundle?.(); }
  });
  const after = (await h.pg.query("SELECT path, kind, text_content, blob_url, size, updated_at FROM wardrobe_files ORDER BY path")).rows;
  assert.deepEqual(after, before, "read-only initialization cannot recover, publish, or update files");
  assert.equal(h.blobs.size, 0);
});

test("hosted reference photos can be added and replaced in cloud storage from the app", async (t) => {
  const h = await harness(t);
  const photo = async (width, height, background) => `data:image/jpeg;base64,${(await sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer()).toString("base64")}`;
  async function call(method, url, payload) {
    const plugin = await createPlugin("import", { readOnly: method === "GET" });
    try {
      let handler;
      plugin.configureServer({ middlewares: { use(value) { handler = value; } } });
      const req = Object.assign(Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]), { method, url,
        headers: { host: "wardrobe.example", "x-forwarded-proto": "https", origin: "https://wardrobe.example", "sec-fetch-site": "same-origin", ...(payload === undefined ? {} : { "content-type": "application/json" }) } });
      let result;
      const res = { statusCode: 200, setHeader() {}, end(value) { result = Buffer.isBuffer(value) ? value : JSON.parse(value); } };
      await handler(req, res, () => assert.fail("Unexpected middleware fallthrough"));
      return { status: res.statusCode, body: result };
    } finally { await plugin.closeBundle?.(); }
  }
  const write = (...args) => h.write(() => call(...args));
  const read = (...args) => h.read(() => call(...args));

  const query = t.mock.method(h.database, "query");
  const transaction = t.mock.method(h.database, "transaction");
  async function config(scenario) {
    query.mock.resetCalls();
    transaction.mock.resetCalls();
    const reads = h.blobReads.length;
    const { status, body } = await read("GET", "/api/import/config");
    assert.equal(status, 200);
    assert.equal(h.blobReads.length, reads, "config never downloads reference images");
    assert.equal(transaction.mock.callCount(), 0);
    // One directory listing, plus one batched version lookup for any photos.
    assert.ok(query.mock.callCount() <= (body.modelReferences.length ? 2 : 1), scenario);
    t.diagnostic(`Hosted import config (${scenario}): ${query.mock.callCount()} queries`);
    return body;
  }

  const empty = await config("empty");
  assert.equal(empty.hasModelReference, false);
  assert.deepEqual(empty.modelReferences, []);
  assert.equal(empty.canSetDefaultReference, true, "the hosted default lives in cloud storage and can be set from the app");
  const created = await write("PUT", "/api/import/model-references/default", { imageDataUrl: await photo(600, 800, "#886655") });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.hasModelReference, true);
  const initial = await config("default");
  assert.deepEqual(initial.modelReferences, created.body.modelReferences);
  assert.match(initial.modelReferences[0].imageUrl, /\?v=[a-f0-9]{20}$/);
  const firstBlob = (await h.pg.query("SELECT blob_url FROM wardrobe_files WHERE path = $1", [`${CLOUD_ROOT}/model-reference.png`])).rows[0].blob_url;
  assert.ok(h.blobs.has(firstBlob));

  // A stale confirmation cannot replace a photo changed elsewhere.
  assert.equal((await write("PUT", "/api/import/model-references/default", { imageDataUrl: await photo(700, 700, "#335577"), previousImageUrl: "/api/import/model-references/default?v=0-0" })).status, 409);
  const current = created.body.modelReferences[0].imageUrl;
  const replaced = await write("PUT", "/api/import/model-references/default", { imageDataUrl: await photo(700, 700, "#335577"), previousImageUrl: current });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.notEqual(replaced.body.modelReferences[0].imageUrl, current);
  assert.deepEqual((await config("replaced")).modelReferences, replaced.body.modelReferences);
  assert.equal((await write("PUT", "/api/import/model-references/default", { imageDataUrl: await photo(600, 800, "#886655"), previousImageUrl: current })).status, 409);
  const secondBlob = (await h.pg.query("SELECT blob_url FROM wardrobe_files WHERE path = $1", [`${CLOUD_ROOT}/model-reference.png`])).rows[0].blob_url;
  assert.notEqual(secondBlob, firstBlob, "replacement writes a new private blob; cleanup retires the old one after its grace period");
  assert.equal((await sharp(h.blobs.get(secondBlob)).metadata()).width, 700);
  const preview = await read("GET", `${replaced.body.modelReferences[0].imageUrl}&format=webp&w=320`);
  assert.equal((await sharp(preview.body).metadata()).format, "webp");

  const added = await write("POST", "/api/import/model-references", { imageDataUrl: await photo(512, 768, "#557733") });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.createdReferenceId, "model-reference-2");
  const numbered = await config("default and numbered");
  assert.deepEqual(numbered.modelReferences.map(({ id, editable }) => [id, editable]), [["default", true], ["model-reference-2", true]]);
  assert.match(numbered.modelReferences[1].imageUrl, /\?v=[a-f0-9]{20}$/);
  await h.write(async () => {
    await h.store.rm(`${CLOUD_ROOT}/model-reference.png`);
    await mkdir(`${CLOUD_ROOT}/model-reference.png`);
    await mkdir(`${CLOUD_ROOT}/model-reference-3.png`);
  });
  const numberedOnly = await config("numbered only");
  assert.equal(numberedOnly.hasModelReference, false);
  assert.deepEqual(numberedOnly.modelReferences, numbered.modelReferences.slice(1));
});

test('detached generation permits other saves, makes duplicate delivery wait, and reserves once', async t => {
  const h = await harness(t), jobId=randomUUID();
  const file=`${CLOUD_ROOT}/jobs/${jobId}/job.json`;
  await h.write(async()=>{await mkdir(`${CLOUD_ROOT}/jobs/${jobId}`,{recursive:true});await writeFile(file,JSON.stringify({stages:{garment:{status:'processing'}}}));});
  const task=await h.task({kind:'import',jobId,stageName:'garment',taskId:randomUUID()});
  let release,started; const gate=new Promise(r=>release=r), entered=new Promise(r=>started=r); let reservations=0,dispatches=0;
  const options={store:h.store,enabled:()=>true,reserve:async()=>{reservations++;},pluginFactory:async(kind,{beforePaidCall,outsideLease})=>({
    async runTask(){await beforePaidCall('image');await outsideLease(async()=>{dispatches++;started();await gate;await assert.rejects(writeFile(file,'unsafe'),{code:'ESTALE'});});return {skipped:false,job:{stages:{garment:{status:'review'}}}};},
    async failTask(){assert.fail('Live task must not fail');}
  })};
  const running=executeCloudTask(task.id,0,options);await entered;
  try {
    const other=h.otherStore();
    await other.withLease(()=>other.writeFile(`${CLOUD_ROOT}/other-item.json`,'saved'));
    const duplicate=await executeCloudTask(task.id,0,{...options,store:other});
    assert.equal(duplicate.busy,true);
    assert.equal(Date.parse(duplicate.retryAt),Date.parse((await h.storedTask(task.id)).activeUntil)+1000,'a duplicate sleeps until the live claim ends instead of polling');
    assert.equal(dispatches,1);assert.equal(reservations,1);
  }finally{release();}
  assert.deepEqual(await running,{more:false});assert.equal((await h.storedTask(task.id)).state,'done');
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/other-item.json`,'utf8'),'saved');
});

test('source changes during detached work fence all stale result and error writes', async t => {
  const h=await harness(t),jobId=randomUUID(),file=`${CLOUD_ROOT}/outfit-jobs/${jobId}/job.json`;
  await h.write(async()=>{await mkdir(`${CLOUD_ROOT}/outfit-jobs/${jobId}`,{recursive:true});await writeFile(file,'original');});
  const task=await h.task({kind:'outfit',jobId,taskId:randomUUID()});
  let failures=0;
  assert.deepEqual(await executeCloudTask(task.id,0,{store:h.store,enabled:()=>true,pluginFactory:async(kind,{outsideLease})=>({
    async runTask(){await outsideLease(async()=>{const other=h.otherStore();await other.withLease(()=>other.writeFile(file,'new revision'));});await writeFile(file,'stale');},
    async failTask(){failures++;await writeFile(file,'stale failure');}
  })}),{busy:true});
  assert.equal(failures,0);assert.equal(await h.store.readFile(file,'utf8'),'new revision');
  const settled=await h.storedTask(task.id);
  assert.equal(settled.state,'running');
  assert.ok(Date.parse(settled.activeUntil)<=Date.now(),'the lost owner expires its own claim so redelivery settles without polling');
});

// The worker needs a test-sized claim: a blocking request holds the shared
// writer through the detached provider call and beyond, as a long backup could.
function detachedWorker(h, { hold, run = () => "PAID IMAGE" }) {
  const jobId = randomUUID(), file = `${CLOUD_ROOT}/jobs/${jobId}/job.json`, calls = { reserve: 0, dispatch: 0, fail: [] };
  let holding;
  const options = { store: h.store, enabled: () => true, reserve: async () => { calls.reserve++; }, pluginFactory: async (kind, { beforePaidCall, outsideLease }) => ({
    async runTask() {
      await beforePaidCall("image");
      const result = await outsideLease(async () => {
        calls.dispatch++;
        const other = h.otherStore();
        holding = other.withLease(() => delay(hold));
        await delay(50);
        return run();
      });
      await writeFile(`${CLOUD_ROOT}/jobs/${jobId}/result.json`, JSON.stringify({ result }));
      return { skipped: false, job: { stages: { garment: { status: "review" } } } };
    },
    async failTask(payload, message) { await writeFile(file, JSON.stringify({ failed: message })); calls.fail.push(message); },
  }) };
  return { jobId, file, calls, options, held: () => holding,
    setup: async () => { await h.write(async () => { await mkdir(`${CLOUD_ROOT}/jobs/${jobId}`, { recursive: true }); await writeFile(file, "{}"); }); return h.task({ kind: "import", jobId, stageName: "garment", taskId: randomUUID() }); } };
}

test("a finished paid result waits out a busy writer for its whole remaining claim", async t => {
  const h = await harness(t), worker = detachedWorker(h, { hold: 1_500 });
  const task = await worker.setup();
  const budgets = [];
  const store = { ...h.store, withoutLease: (callback, validate, options) => { budgets.push(options.reacquireBy - Date.now()); return h.store.withoutLease(callback, validate, options); } };
  assert.deepEqual(await executeCloudTask(task.id, 0, { ...worker.options, store }), { more: false });
  await worker.held();
  assert.ok(budgets[0] > 200_000, `default reacquire budget follows the 260 s claim, not a fixed 30 s (${budgets[0]} ms)`);
  assert.deepEqual(JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/jobs/${worker.jobId}/result.json`, "utf8")), { result: "PAID IMAGE" });
  assert.equal((await h.storedTask(task.id)).state, "done");
  assert.deepEqual([worker.calls.reserve, worker.calls.dispatch, worker.calls.fail.length], [1, 1, 0]);
});

test("a worker that cannot reacquire in time expires its claim and redelivery settles without a second paid call", async t => {
  const h = await harness(t), worker = detachedWorker(h, { hold: 2_000 });
  const task = await worker.setup();
  const started = Date.now();
  assert.deepEqual(await executeCloudTask(task.id, 0, { ...worker.options, detachedMs: 3_000, settleWaitMs: 4_000 }), { busy: true });
  await worker.held();
  assert.ok(Date.now() - started < 4_500, "no waiting for the 3 s claim to expire on its own");
  await assert.rejects(h.store.readFile(`${CLOUD_ROOT}/jobs/${worker.jobId}/result.json`), { code: "ENOENT" }, "the stale result is never published");
  assert.ok(Date.parse((await h.storedTask(task.id)).activeUntil) <= Date.now());
  assert.deepEqual(await executeCloudTask(task.id, 0, worker.options), { more: false });
  assert.deepEqual(worker.calls.fail, [INTERRUPTED]);
  assert.equal((await h.storedTask(task.id)).state, "failed");
  assert.deepEqual([worker.calls.reserve, worker.calls.dispatch], [1, 1]);
});

test("a lost worker that cannot even settle asks the workflow to sleep until its claim ends", async t => {
  const h = await harness(t), worker = detachedWorker(h, { hold: 2_500 });
  const task = await worker.setup();
  const result = await executeCloudTask(task.id, 0, { ...worker.options, detachedMs: 9_000, stepMs: 100, settleWaitMs: 300 });
  await worker.held();
  assert.equal(result.busy, true);
  assert.equal(Date.parse(result.retryAt), Date.parse((await h.storedTask(task.id)).activeUntil) + 1_000);
  assert.equal(worker.calls.dispatch, 1);
});

test("shopping requests take only short leases, while job and outfit routes keep a request writer", () => {
  for (const pathname of ["/api/shopping/analyze", "/api/shopping/gaps", "/api/shopping/import-website", "/api/shopping/try-on", "/api/outfits/discovery/rank"]) assert.equal(leaseFreeRequests(pathname), true, pathname);
  for (const pathname of ["/api/import/jobs", "/api/outfits/look-1/accessories", "/api/outfits/weather/estimate", "/api/outfits/jobs", "/api/shopping/config"]) assert.equal(leaseFreeRequests(pathname), false, pathname);
});

async function assertLeaseReleaseAndReacquire(h, pathname, unsafeFile) {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const running = h.write(async () => {
    const result = await outsideRequestLease(h.store, pathname, async () => {
      started();
      await gate;
      await assert.rejects(writeFile(unsafeFile, "unsafe"), { code: "ESTALE" });
      return "detached";
    });
    await writeFile(`${CLOUD_ROOT}/result.json`, result);
  });
  await entered;
  try {
    const other = h.otherStore();
    await other.withLease(() => other.writeFile(`${CLOUD_ROOT}/other-item.json`, "saved"));
  } finally { release(); await running; }
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/result.json`, "utf8"), "detached");
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/other-item.json`, "utf8"), "saved");
}

for (const pathname of ["/api/import/jobs", "/api/outfits/look-1/accessories", "/api/outfits/weather/estimate"]) {
  test(`${pathname} releases the request writer during provider work and reacquires before saving`, async t => {
    const h = await harness(t);
    await assertLeaseReleaseAndReacquire(h, pathname, `${CLOUD_ROOT}/unsafe.json`);
  });
}

test("hosted clothing detection reserves under the request writer, then lets other saves run during the provider call", async t => {
  const h = await harness(t);
  const png = await sharp({ create: { width: 96, height: 128, channels: 3, background: "#777777" } }).png().toBuffer();
  await h.write(async () => {
    for (const directory of ["jobs", "imported"]) await mkdir(`${CLOUD_ROOT}/${directory}`);
    await writeFile(`${CLOUD_ROOT}/library.json`, "[]");
    await writeFile(`${CLOUD_ROOT}/model-reference.png`, png);
  });
  useTestProvider(t);
  let usageAtDispatch;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "https://wardrobe-test.invalid/responses");
    usageAtDispatch = JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/.api-usage.json`, "utf8"));
    const other = h.otherStore();
    await other.withLease(() => other.writeFile(`${CLOUD_ROOT}/other-item.json`, "saved during detection"));
    const items = [{ name: "Grey top", part: "upperbody", color: "#777777", secondaryColor: null, tags: ["plain"], boundingBox: { x: 100, y: 100, width: 800, height: 800 } }];
    return Response.json({ output_text: JSON.stringify({ items, isCleanProductShot: false }) });
  });
  const pathname = "/api/import/jobs";
  let result;
  const res = { statusCode: 200, setHeader() {}, end(value) { result = JSON.parse(value); } };
  await h.write(async () => {
    const plugin = await createPlugin("import", { beforePaidCall: reservePaidCall, outsideLease: (callback, validate) => outsideRequestLease(h.store, pathname, callback, validate) });
    let route;
    plugin.configureServer({ middlewares: { use(value) { route = value; } } });
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ imageBase64: png.toString("base64") }))]), { method: "POST", url: pathname, headers: { "content-type": "application/json" } });
    await route(req, res, () => assert.fail("Unexpected middleware fallthrough"));
  });
  assert.equal(res.statusCode, 202, JSON.stringify(result));
  assert.equal(usageAtDispatch.textCalls, 1, "quota is reserved before dispatch");
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/other-item.json`, "utf8"), "saved during detection");
  const saved = JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/jobs/${result.jobs[0].id}/job.json`, "utf8"));
  assert.equal(saved.stages.crop.status, "review");
});

for (const kind of ["crop", "outfit", "cleanup", "retry"]) {
  const route = id => kind === "outfit" ? `/api/outfits/jobs/${id}/outfits/look-1/check`
    : `/api/import/jobs/${id}/${kind === "crop" ? "preflight" : kind === "retry" ? "detection/retry" : "stages/garment/cleanup-preview"}`;
  const jobFile = id => `${CLOUD_ROOT}/${kind === "outfit" ? "outfit-jobs" : "jobs"}/${id}/job.json`;

  test(`${kind} checks release the hosted lease for unrelated saves and reacquire before writing`, async t => {
    const h = await harness(t), id = randomUUID(), file = jobFile(id);
    await h.write(async () => {
      await mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
      await writeFile(file, "original");
    });
    await assertLeaseReleaseAndReacquire(h, route(id), file);
    assert.equal(await h.store.readFile(file, "utf8"), "original");
  });

  test(`${kind} checks discard stale results after manual changes or deletion`, async t => {
    const h = await harness(t);
    for (const action of ["accepted", "rejected", "deleted"]) {
      const id = randomUUID(), file = jobFile(id);
      await h.write(async () => {
        await mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
        await writeFile(file, "review");
      });
      await assert.rejects(h.write(async () => {
        try {
          await outsideRequestLease(h.store, route(id), async () => {
            const other = h.otherStore();
            await other.withLease(() => action === "deleted" ? other.rm(file) : other.writeFile(file, action));
            return "late result";
          });
          assert.fail("A stale check must not return its result");
        } catch (error) {
          await assert.rejects(writeFile(file, "stale error write"), { code: "ESTALE" });
          throw error;
        }
      }), { code: "ESTALE", status: 409 });
      if (action === "deleted") await assert.rejects(h.store.readFile(file), { code: "ENOENT" });
      else assert.equal(await h.store.readFile(file, "utf8"), action);
    }
  });
}

test("duplicate hosted image checks release both leases and share one paid request", async t => {
  const h = await harness(t), id = randomUUID();
  const pathname = `/api/outfits/jobs/${id}/outfits/look-1/check`;
  await h.write(async () => {
    await mkdir(`${CLOUD_ROOT}/outfit-jobs/${id}`, { recursive: true });
    await writeFile(`${CLOUD_ROOT}/outfit-jobs/${id}/job.json`, "review");
  });
  let release, started, sharedStarted, calls = 0, reservations = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const sharedEntered = new Promise(resolve => { sharedStarted = resolve; });
  const logged = []; // decide() swallows logging errors, so record only what was logged under a lease.
  const run = (store, onDetached = () => {}) => store.withLease(() => withStorage(store, () => decide({
    namespace: id, env: { WARDROBE_DECISIONS_ENABLED: "1", OPENAI_API_KEY: "test-key" },
    input: "fixture", questions: [{ type: "predicate", name: "clear" }],
    beforePaidCall: async () => { await store.assertLease(); reservations++; },
    usageLog: async record => { await store.assertLease(); logged.push(record.source); },
    outsideLease: callback => outsideRequestLease(store, pathname, () => { onDetached(); return callback(); }),
    fetch: async (_, init) => {
      calls++; started(); await gate;
      return Response.json(decisionsResponse(JSON.parse(init.body)));
    },
  })));
  const first = run(h.store);
  await entered;
  const duplicate = run(h.otherStore(), sharedStarted);
  let results;
  try {
    await sharedEntered;
    const other = h.otherStore();
    await other.withLease(() => other.writeFile(`${CLOUD_ROOT}/other-item.json`, "saved"));
  } finally { release(); results = await Promise.all([first, duplicate]); }
  assert.equal(results[0].cached, false);
  assert.equal(results[1].cached, true);
  assert.equal(calls, 1);
  assert.equal(reservations, 1);
  assert.deepEqual(logged.sort(), ["provider", "provider", "shared"]);
});

for (const pathname of ["/api/outfits/discovery/rank", "/api/outfits/discovery/swaps", "/api/shopping/analyze"]) {
  test(`${pathname} can queue parallel decisions behind image checks without holding their writer lease`, async t => {
    const h = await harness(t), id = randomUUID();
    await h.write(async () => {
      await mkdir(`${CLOUD_ROOT}/outfit-jobs/${id}`, { recursive: true });
      await writeFile(`${CLOUD_ROOT}/outfit-jobs/${id}/job.json`, "review");
      await writeFile(`${CLOUD_ROOT}/library.json`, "original");
    });
    let release, started, queued, active = 0, peak = 0, calls = 0, reservations = 0, validations = 0, queueCount = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { started = resolve; });
    const waiting = new Promise(resolve => { queued = resolve; });
    const logErrors = [];
    const request = (route, index, blocked = false) => withStorage(h.store, () => decide({
      namespace: [id, index], env: { WARDROBE_DECISIONS_ENABLED: "1", OPENAI_API_KEY: "test-key" },
      input: "fixture", questions: [{ type: "predicate", name: "clear" }], timeoutMs: 5000,
      withDecisionLease: callback => h.store.withLease(callback, { waitMs: 5000 }),
      beforePaidCall: async () => { await h.store.assertLease(); reservations++; },
      usageLog: async () => { try { await h.store.assertLease(); } catch (error) { logErrors.push(error); } },
      outsideLease: callback => outsideRequestLease(h.store, route, async () => {
        if (!blocked && ++queueCount === 2) queued();
        return callback();
      }, async () => {
        await h.store.assertLease();
        assert.equal(await readFile(`${CLOUD_ROOT}/library.json`, "utf8"), "original");
        validations++;
      }),
      fetch: async (_, init) => {
        calls++; active++; peak = Math.max(peak, active);
        if (blocked && active === 2) started();
        if (blocked) await gate;
        active--;
        return Response.json(decisionsResponse(JSON.parse(init.body)));
      },
    }));
    assert.equal(independentDecisionLeases(pathname), true);
    const blockers = [0, 1].map(index => request(`/api/outfits/jobs/${id}/outfits/look-${index}/check`, index, true));
    await entered;
    // Both calls share the same warm store and request storage context, as the
    // two candidate workers in one hosted discovery request do.
    const followers = [2, 3].map(index => request(pathname, index));
    try {
      await waiting;
    } finally { release(); await Promise.all([...blockers, ...followers]); }
    assert.equal(calls, 4);
    assert.equal(reservations, 4);
    assert.equal(peak, 2);
    assert.ok(validations >= 4, "queued work and provider results must each validate after reacquisition");
    assert.deepEqual(logErrors, []);
  });

  test(`${pathname} rejects changed evidence after reacquiring its independent lease`, async t => {
    const h = await harness(t), file = `${CLOUD_ROOT}/library.json`;
    await h.write(() => writeFile(file, "original"));
    await assert.rejects(h.write(() => outsideRequestLease(h.store, pathname, async () => {
      const other = h.otherStore();
      await other.withLease(() => other.writeFile(file, "edited"));
    }, async () => {
      if (await readFile(file, "utf8") !== "original") throw Object.assign(new Error("Evidence changed"), { status: 409 });
    })), { status: 409 });
    assert.equal(await h.store.readFile(file, "utf8"), "edited");
  });
}

test('expired cleanup resumes for free while an expired paid step is never replayed', async t => {
  const h=await harness(t),jobId=randomUUID(),file=`${CLOUD_ROOT}/jobs/${jobId}/job.json`;
  await h.write(async()=>{await mkdir(`${CLOUD_ROOT}/jobs/${jobId}`,{recursive:true});await writeFile(file,JSON.stringify({stages:{garment:{status:'cleaning'}}}));});
  const task=await h.task({kind:'import',jobId,stageName:'garment',taskId:randomUUID()});
  await h.write(()=>saveTask({...task,state:'running',owner:randomUUID(),activeUntil:'2020-01-01T00:00:00Z'}));
  let cleanups=0;
  const options={store:h.store,enabled:()=>true,reserve:()=>assert.fail('Cleanup must not reserve paid calls'),pluginFactory:async()=>({async runTask(){cleanups++;return {skipped:false,job:{stages:{garment:{status:'review'}}}};},async failTask(){assert.fail('Cleanup can resume');}})};
  assert.deepEqual(await executeCloudTask(task.id,0,options),{more:false});
  assert.deepEqual(await executeCloudTask(task.id,0,options),{more:false});assert.equal(cleanups,1);
});

async function hostedImportJob(t) {
  const { createHandler } = await import("../server/handler.mjs");
  const id = randomUUID(), dir = `${CLOUD_ROOT}/jobs/${id}`, file = `${dir}/job.json`;
  let reads = 0;
  const h = await harness(t, (sql, values) => {
    if (values[0] === file && /FROM wardrobe_files/.test(sql)) reads++;
  });
  const handler = createHandler({
    store: h.store, enabled: () => true,
    dispatch: async () => { throw new Error("Simulated dispatch failure"); },
  });
  const job = {
    id, status: "active", internal: {}, detectionRetry: { id: randomUUID(), status: "review" },
    stages: { crop: { status: "review" }, garment: { status: "pending", attempts: 0 }, modeled: { status: "pending" } },
  };
  await h.write(() => mkdir(dir, { recursive: true }));
  const save = value => h.write(() => writeFile(file, JSON.stringify(value)));
  async function call(action, { method = "POST", origin = "https://wardrobe.example", input = {} } = {}) {
    const req = Object.assign(Readable.from(method === "POST" ? [JSON.stringify(input)] : []), {
      method, url: `/api/import/jobs/${id}${action}`,
      headers: { host: "wardrobe.example", "x-forwarded-proto": "https", origin, "content-type": "application/json" },
    });
    let body;
    const res = { once() {}, off() {}, setHeader() {}, end(value) { this.writableEnded = true; body = JSON.parse(value); } };
    reads = 0;
    await handler(req, res);
    return { status: res.statusCode, body, reads };
  }
  return { h, job, file, dir, save, call };
}

test("hosted import POST reuses only the current request's matching job after task and origin checks", async t => {
  const { h, job, save, call } = await hostedImportJob(t);
  const discard = origin => call("/detection/discard", { origin, input: { retryId: job.detectionRetry.id } });
  const missing = await discard();
  assert.deepEqual([missing.status, missing.reads], [404, 2]);
  await save({ ...job, id: randomUUID(), detectionRetry: null });
  const mismatch = await discard();
  assert.deepEqual([mismatch.status, mismatch.reads], [409, 2]);

  const task = await h.task({ kind: "import", jobId: job.id, stageName: "garment", taskId: randomUUID() });
  await h.write(() => saveTask({ ...task, state: "running", activeUntil: new Date(Date.now() + 60_000).toISOString() }));
  await save({ ...job, stages: { ...job.stages, garment: { ...job.stages.garment, taskId: task.id } } });
  const active = await discard();
  assert.deepEqual([active.status, active.reads], [409, 1]);
  assert.match(active.body.error, /still being prepared/);
  await save(job);
  const denied = await discard("https://elsewhere.example");
  assert.deepEqual([denied.status, denied.reads], [403, 1]);
  const first = await discard();
  assert.deepEqual([first.status, first.reads], [200, 1]);
  assert.equal(first.body.detectionRetry, undefined);
  const repeat = await discard();
  assert.deepEqual([repeat.status, repeat.reads], [409, 1]);
  assert.match(repeat.body.error, /no longer available/);
  const get = await call("", { method: "GET" });
  assert.deepEqual([get.status, get.reads], [200, 1]);
  const remove = await call("", { method: "DELETE" });
  assert.deepEqual([remove.status, remove.reads], [200, 2]);
});

test("hosted import POST reloads the queued job on dispatch failure", async t => {
  const { h, job, file, save, call } = await hostedImportJob(t);
  await save({ ...job, detectionRetry: null });
  const result = await call("/stages/crop/approve");
  assert.deepEqual([result.status, result.reads], [503, 2]);
  const saved = JSON.parse(await h.store.readFile(file, "utf8"));
  assert.equal(saved.stages.garment.status, "failed");
  assert.equal((await h.storedTask(saved.stages.garment.taskId)).state, "failed");
});

test("hosted import POST checks the fresh revision after detached cleanup", async t => {
  const { h, job, file, dir, save, call } = await hostedImportJob(t);
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#00ff00" } }).png().toBuffer();
  await h.write(() => writeFile(`${dir}/source.png`, png));
  delete job.detectionRetry;
  job.stages.crop.status = "approved";
  job.stages.garment = { status: "failed", attempts: 1, failedAssetUrl: "/source.png" };
  await save(job);
  const edited = JSON.stringify({ ...job, updatedAt: "edited" });
  const detach = h.store.withoutLease.bind(h.store);
  t.mock.method(h.store, "withoutLease", (work, validate) => detach(async () => {
    const other = h.otherStore();
    await other.withLease(() => other.writeFile(file, edited));
    return work();
  }, validate));
  const result = await call("/stages/garment/cleanup-preview");
  assert.deepEqual([result.status, result.reads], [409, 3]);
  assert.match(result.body.error, /item changed/);
  assert.equal(await h.store.readFile(file, "utf8"), edited);
});

test("hosted import assets use one fresh source lookup and check missing paths before display options", async t => {
  let queries = 0;
  const h = await harness(t, () => queries++);
  const id = randomUUID(), directory = `${CLOUD_ROOT}/jobs/${id}`, file = `${directory}/original.png`;
  const png = color => sharp({ create: { width: 64, height: 64, channels: 4, background: color } }).png().toBuffer();
  const original = await png("#336699");
  await h.write(async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(file, original);
    await writeFile(`${directory}/job.json`, "{}");
    await mkdir(`${directory}/nested`);
  });
  const plugin = await h.read(() => createPlugin("import", { readOnly: true }));
  let route;
  plugin.configureServer({ middlewares: { use(value) { route = value; } } });
  const get = async (name, etag) => {
    const req = { method: "GET", url: `/api/import/assets/${id}/${name}`, headers: { "if-none-match": etag } };
    const headers = {};
    const res = { statusCode: 200, setHeader(key, value) { headers[key] = value; }, end(value) { this.body = value; } };
    queries = 0;
    await h.read(() => route(req, res, () => assert.fail("Unexpected fallthrough")));
    return { status: res.statusCode, headers, body: res.body, queries };
  };
  const name = "original.png", webp = `${name}?format=webp&w=320`, invalid = `${name}?format=bad`;
  const first = await get(name);
  assert.equal(first.status, 200);
  assert.equal(first.headers["Content-Type"], "image/png");
  assert.deepEqual(first.body, original);
  const display = await get(webp);
  assert.equal(display.status, 200);
  assert.equal(display.headers["Content-Type"], "image/webp");
  const warm = await get(webp);
  assert.deepEqual(warm.body, display.body);
  const reads = h.blobReads.length;
  const counts = [first.queries, warm.queries];
  for (const [url, response] of [[name, first], [webp, display]]) {
    const confirmed = await get(url, response.headers.ETag);
    assert.equal(confirmed.status, 304);
    assert.equal(confirmed.body, undefined);
    counts.push(confirmed.queries);
  }
  assert.equal(h.blobReads.length, reads);
  assert.equal((await get(invalid)).status, 400);
  for (const path of ["job.json", "nested"]) assert.equal((await get(path)).status, 404);
  const replacement = await png("#996633");
  await h.write(() => writeFile(file, replacement));
  assert.deepEqual((await get(name, first.headers.ETag)).body, replacement);
  await h.write(() => h.store.rm(file));
  for (const url of [name, webp, invalid]) assert.equal((await get(url, display.headers.ETag)).status, 404);
  assert.deepEqual(counts, [1, 1, 1, 1], "original, warm WebP, original 304, WebP 304");
});

test("hosted library shortcut returns 404 for missing originals and variants, 400 for malformed options and 503 for store failures", async (t) => {
  const { createHandler } = await import("../server/handler.mjs");
  const h = await harness(t);
  const image = await sharp({ create: { width: 64, height: 64, channels: 4, background: "#336699" } }).png().toBuffer();
  await h.write(async () => {
    await mkdir(`${CLOUD_ROOT}/imported`, { recursive: true });
    await writeFile(`${CLOUD_ROOT}/imported/item.png`, image);
  });
  const handler = createHandler({ store: h.store, enabled: () => true, recover: async () => {}, schedule: () => {} });
  const call = async (url, targetHandler = handler) => {
    const req = Object.assign(Readable.from([]), { method: "GET", url, headers: { host: "wardrobe.example" } });
    const headers = {};
    let body;
    const res = {
      statusCode: 200, writableEnded: false,
      once() {}, off() {},
      setHeader(k, v) { headers[k] = v; },
      removeHeader(k) { delete headers[k]; },
      end(value) { this.writableEnded = true; body = value; },
    };
    await targetHandler(req, res);
    return { status: res.statusCode, headers, body };
  };

  assert.equal((await call("/api/import/library/item.png")).status, 200);
  await h.write(() => h.store.rm(`${CLOUD_ROOT}/imported/item.png`));

  for (const url of ["/api/import/library/item.png", "/api/import/library/item.png?format=webp&w=320", "/api/import/library/missing.png"]) {
    const res = await call(url);
    assert.equal(res.status, 404, url);
    assert.deepEqual(JSON.parse(res.body), { error: "Not found" });
  }
  const malformed = await call("/api/import/library/missing.png?format=webp&w=9999");
  assert.equal(malformed.status, 400);

  const brokenStore = { ...h.store, originalImage: async () => { throw new Error("database down"); }, displayImage: async () => { throw new Error("database down"); } };
  const brokenHandler = createHandler({ store: brokenStore, enabled: () => true, recover: async () => {}, schedule: () => {} });
  const outage = await call("/api/import/library/missing.png", brokenHandler);
  assert.equal(outage.status, 503);
  assert.match(JSON.parse(outage.body).error, /temporarily unavailable/);
});

test("outbox recovery runs only for exact job list paths and 404 suffix paths neither trigger nor throttle it", async (t) => {
  const { createHandler } = await import("../server/handler.mjs");
  const h = await harness(t);
  await h.write(async () => {
    for (const directory of ["jobs", "imported", "outfit-jobs", "outfit-images"]) await mkdir(`${CLOUD_ROOT}/${directory}`);
    await writeFile(`${CLOUD_ROOT}/library.json`, "[]");
    await writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify({ version: 1, outfits: [] }));
  });
  let clock = 100_000;
  let recoveries = 0;
  const scheduled = [];
  const handler = createHandler({
    store: h.store,
    enabled: () => true,
    now: () => clock,
    recover: async () => { recoveries += 1; },
    schedule: (promise) => { scheduled.push(promise); },
  });
  const call = async (url) => {
    const req = Object.assign(Readable.from([]), { method: "GET", url, headers: { host: "wardrobe.example" } });
    let body;
    const res = {
      statusCode: 200, writableEnded: false,
      once() {}, off() {},
      setHeader() {}, removeHeader() {},
      end(value) { this.writableEnded = true; body = value; },
    };
    await handler(req, res);
    return { status: res.statusCode, body: JSON.parse(body) };
  };

  for (const invalid of ["/api/outfits/discovery/jobs", "/api/shopping/jobs"]) {
    const res = await call(invalid);
    assert.equal(res.status, 404, invalid);
  }
  await Promise.all(scheduled);
  assert.equal(recoveries, 0, "unrelated 404 /jobs routes must never trigger recovery");

  // Progress polls (?ids=) also skip recovery without advancing throttle.
  await call("/api/import/jobs?ids=00000000-0000-4000-8000-000000000001");
  await Promise.all(scheduled);
  assert.equal(recoveries, 0);

  // Immediately following valid list read triggers recovery once (not throttled by earlier 404s).
  assert.equal((await call("/api/import/jobs")).status, 200);
  await Promise.all(scheduled);
  assert.equal(recoveries, 1);

  // A second valid list read within 30s is throttled; after 30s it runs again.
  assert.equal((await call("/api/outfits/jobs")).status, 200);
  await Promise.all(scheduled);
  assert.equal(recoveries, 1);
  clock += 31_000;
  assert.equal((await call("/api/outfits/jobs")).status, 200);
  await Promise.all(scheduled);
  assert.equal(recoveries, 2);
});

test("hosted outfit creation verifies cutouts in bounded batches under one writer lease", async (t) => {
  const { createHandler } = await import("../server/handler.mjs");
  const key = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";
  t.after(() => { if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key; });
  const dir = `${CLOUD_ROOT}/imported`, batches = [];
  let queries = 0, releases = 0, failBatch = false, dispatched = 0;
  const h = await harness(t, (sql, [arg]) => {
    if (sql.includes("SET token = NULL")) releases++;
    if (!sql.includes("FROM wardrobe_files") || ![arg].flat().some(file => typeof file === "string" && file.startsWith(`${dir}/`))) return;
    queries++;
    if (Array.isArray(arg) && sql.includes("blob_url")) {
      batches.push(arg.length);
      if (failBatch) throw new Error("Batch unavailable");
    }
  });
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: "#333" } }).png().toBuffer();
  const records = Array.from({ length: 130 }, (_, index) => ({
    id: `piece-${index}`, part: index ? "upperbody" : "lowerbody", image: `/api/import/library/${index}.png`,
  }));
  const library = (items) => writeFile(`${CLOUD_ROOT}/library.json`, JSON.stringify(items));
  await h.write(async () => {
    await mkdir(dir);
    await writeFile(`${CLOUD_ROOT}/model-reference.png`, png);
    for (const index of records.keys()) await writeFile(`${dir}/${index}.png`, png);
    await library(records);
  });
  const handler = createHandler({ store: h.store, enabled: () => true, dispatch: async () => { dispatched++; } });
  const post = async (status, expectedQueries, expectedBatches) => {
    queries = releases = batches.length = h.blobReads.length = 0;
    const before = dispatched;
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ count: 1, requiredGarmentId: "piece-0" }))]),
      { method: "POST", url: "/api/outfits/jobs", headers: { host: "localhost", "content-type": "application/json" } });
    const res = { once() {}, off() {}, setHeader() {}, end(value) { this.writableEnded = true; this.body = value; } };
    await handler(req, res);
    assert.equal(res.statusCode, status, res.body);
    assert.equal(releases, 1, "the writer only releases at the end of the request");
    assert.equal(dispatched - before, status === 202 ? 1 : 0);
    assert.doesNotMatch(res.body, /private\.test/);
    assert.equal(queries, expectedQueries, "cutout SQL attempts including containment");
    assert.deepEqual(batches, expectedBatches);
  };
  await post(202, 3, [128, 2]);
  assert.equal(h.blobReads.length, 131);
  failBatch = true;
  await post(202, 132, [128]); // One failed batch, then all 130 isolated reads.
  failBatch = false;

  await h.write(() => writeFile(`${dir}/0.png`, "corrupt"));
  await post(409, 3, [128, 2]);
  assert.equal(h.blobReads.length, 1, "the replacement must be decoded even on a warm request");
  await h.write(async () => {
    await writeFile(`${dir}/inline.png`, "{}");
    await writeFile(`${dir}/skipped.png`, png);
    await library([{ ...records[0], image: "/api/import/library/missing.png" }, records[0],
      { ...records[0], image: "/api/import/library/inline.png" }, { ...records[0], image: records[2].image },
      { ...records[0], image: "/api/import/library/skipped.png" }, records[1]]);
  });
  await post(202, 3, [5]); // Missing, corrupt and inline candidates precede the first valid duplicate.
  assert.equal(h.blobReads.length, 0, "duplicates after the valid cutout are skipped");
  await h.write(() => library([records[1]]));
  await post(409, 2, []);

  await h.write(async () => {
    await writeFile(`${dir}/0.png`, png);
    await library(records.slice(0, 2));
  });
  await post(202, 2, [2]);
  const jobs = await h.store.readdir(`${CLOUD_ROOT}/outfit-jobs`);
  const contained = h.store.containedFiles;
  h.store.containedFiles = async (...args) => {
    const files = await contained(...args);
    if (args[0] === dir) await h.pg.query("UPDATE wardrobe_storage_lease SET expires_at = '-infinity'");
    return files;
  };
  await post(503, 2, [2]);
  assert.deepEqual(await h.store.readdir(`${CLOUD_ROOT}/outfit-jobs`), jobs, "the expired owner cannot publish");
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

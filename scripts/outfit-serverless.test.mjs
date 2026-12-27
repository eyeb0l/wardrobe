import assert from "node:assert/strict";
import * as localFs from "node:fs/promises";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { wardrobeOutfitApi } from "./outfit-api.mjs";
import { withStorage } from "./storage-fs.mjs";
import { publicLibraryItem } from "./wardrobe-library.mjs";
import { API, harness, plan } from "./test-helpers/outfit-harness.mjs";

async function hostedHarness(t, options = {}) {
  const local = await harness(t);
  await local.close();
  const scheduled = [];
  const requests = [];
  const instances = [];
  const env = { OPENAI_API_KEY: "outfit-test-key", OPENAI_API_BASE_URL: "https://outfit-test.invalid/v1", WARDROBE_DATA_DIR: "custom-data", WARDROBE_MODEL_REFERENCE: "identity.png" };
  const fetchMock = async (url, init) => {
    assert.ok(url.startsWith("https://outfit-test.invalid/v1/"), "tests never call a real provider");
    const kind = url.endsWith("/responses") ? "planning" : "image";
    requests.push(kind);
    if (options.fetch) return options.fetch(kind, init);
    return kind === "planning"
      ? Response.json({ output_text: JSON.stringify({ outfits: options.plan || [plan(1), plan(2)] }) })
      : Response.json({ data: [{ b64_json: local.output.toString("base64") }] });
  };
  const makePlugin = async (overrides = {}) => {
    const instance = wardrobeOutfitApi({ serverless: true, env, fetch: fetchMock,
      scheduleTask: async (task) => { scheduled.push(task); await options.scheduleTask?.(task); }, ...overrides });
    instances.push(instance);
    await instance.configResolved({ root: local.root });
    return instance;
  };
  t.after(async () => { for (const instance of instances) await instance.closeBundle(); });
  const request = (instance, ...args) => local.requestPlugin(instance, ...args);
  const create = (instance, count = 2) => request(instance, "POST", `${API}/jobs`, { count, modelReferenceId: "default" }, 202);
  return { ...local, requests, scheduled, makePlugin, request, create };
}

async function expectIndexReads(expected, action) {
  let reads = 0;
  const result = await withStorage({ ...localFs, readFile(file, ...args) {
    if (path.basename(file) === ".open-jobs.json") reads++;
    return readFile(file, ...args);
  } }, action);
  assert.equal(reads, expected, "open index reads after writer setup");
  return result;
}

test("hosted activity persists across fresh writers and read-only instances without scheduling work", async (t) => {
  const h = await hostedHarness(t);
  const writer = await h.makePlugin();
  await h.request(writer, "POST", `${API}/original-1/favourite`, { favourite: true });
  await writer.closeBundle();
  const nextWriter = await h.makePlugin();
  const saved = await h.request(nextWriter, "POST", `${API}/original-1/wears`, { date: "2026-01-04" });
  assert.equal(saved.favourite, true);
  await nextWriter.closeBundle();
  const reader = await h.makePlugin({ readOnly: true });
  const result = (await h.request(reader, "GET", API)).outfits.find(outfit => outfit.id === "original-1");
  assert.equal(result.favourite, true);
  assert.deepEqual(result.wearHistory.map(({ date, garmentIds }) => ({ date, garmentIds })), [{ date: "2026-01-04", garmentIds: h.originals[0].garmentIds }]);
  assert.deepEqual(result.wearHistory, saved.wearHistory);
  await h.request(reader, "POST", `${API}/original-1/favourite`, { favourite: false }, 409);
  assert.deepEqual(h.scheduled, []);
  assert.deepEqual(h.requests, []);
});

test("hosted worn-look saves reuse only the current request's validated library", async (t) => {
  const h = await hostedHarness(t);
  const writer = await h.makePlugin();
  const garmentIds = ["top-3", "bottom-1"];
  const { event } = await h.request(writer, "POST", `${API}/garment-wears`, {
    requestId: randomUUID(), date: "2026-01-04", timezoneOffset: 0, garmentIds,
  });
  const library = await localFs.realpath(path.join(h.dataDir, "library.json"));
  const manifest = path.join(h.dataDir, "outfits.json");
  const before = await readFile(manifest, "utf8");
  const revisions = records => garmentIds.map(id => ({ id, revision: publicLibraryItem(records.find(item => item.id === id)).revision }));
  const body = { requestId: randomUUID(), name: "Weekend", occasion: "Casual", garmentIds, expectedPieces: revisions(h.items) };
  const counts = {};
  async function save(label, payload, status, plugin = writer) {
    counts[label] = 0;
    const storage = { ...localFs, readFile(file, ...args) {
      if (file === library) counts[label]++;
      return readFile(file, ...args);
    } };
    return withStorage(storage, () => h.request(plugin, "POST", `${API}/garment-wears/${event.id}/look`, payload, status));
  }

  const stale = body.expectedPieces.map(piece => ({ ...piece, revision: "stale" }));
  assert.match((await save("stale", { ...body, expectedPieces: stale }, 409)).error, /selected piece changed/);
  for (const [label, extra] of [["malformed", null], ["duplicate", h.items[0]]]) {
    await writeFile(library, JSON.stringify([...h.items, extra]));
    assert.match((await save(label, body, 503)).error, /wardrobe library is invalid/);
  }
  const hidden = h.items.map(item => item.id === "top-3" ? { ...item, hidden: true } : item);
  await writeFile(library, JSON.stringify(hidden));
  assert.match((await save("hidden", { ...body, expectedPieces: revisions(hidden) }, 409)).error, /no longer available/);
  await writeFile(library, JSON.stringify(h.items));
  const image = path.join(h.dataDir, "imported", "top-3.png");
  await writeFile(image, "corrupt");
  assert.match((await save("corrupt", body, 409)).error, /no longer available/);
  assert.equal(await readFile(manifest, "utf8"), before);
  await writeFile(image, h.bytesById.get("top-3"));

  const saved = await save("created", body, 200);
  assert.equal(saved.created, true);
  assert.deepEqual(await save("replay", body, 200), saved);
  assert.match((await save("conflict", { ...body, name: "Different" }, 409)).error, /already used/);
  const another = { ...body, requestId: randomUUID() };
  assert.deepEqual(await save("matching", another, 200), { ...saved, created: false });
  await writer.closeBundle();
  const local = await h.makePlugin({ serverless: false });
  assert.deepEqual(await save("local", another, 200, local), { ...saved, created: false });
  assert.deepEqual(counts, {
    stale: 1, malformed: 1, duplicate: 1, hidden: 1, corrupt: 1,
    created: 1, replay: 0, conflict: 0, matching: 1, local: 2,
  });
});

test("hosted scheduling finishes before acceptance and never starts background generation", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reached;
  const scheduling = new Promise((resolve) => { reached = resolve; });
  const h = await hostedHarness(t, { scheduleTask: async () => { reached(); await gate; } });
  const plugin = await h.makePlugin();
  const pending = expectIndexReads(1, () => h.create(plugin));
  await scheduling;
  // A full event-loop turn gives an early response time to arrive.
  const waiting = new Promise((resolve) => setImmediate(resolve, "waiting"));
  assert.equal(await Promise.race([pending, waiting]), "waiting", "the response waits for durable task scheduling");
  assert.deepEqual(h.requests, []);
  release();
  const job = await pending;
  assert.equal(job.status, "planning");
  assert.equal(h.scheduled.length, 1);
  assert.deepEqual(h.scheduled[0], { kind: "outfit", jobId: job.id, taskId: h.scheduled[0].taskId });
  assert.match(h.scheduled[0].taskId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(plugin.pendingTasks(), [h.scheduled[0]]);
  assert.deepEqual(h.requests, []);
  await assert.rejects(stat(path.join(h.dataDir, ".outfit-store.lock")), { code: "ENOENT" });
});

test("creation retries an invalid open index at save and a fresh writer rebuilds it", async (t) => {
  const h = await hostedHarness(t);
  const plugin = await h.makePlugin();
  const file = path.join(h.dataDir, "outfit-jobs", ".open-jobs.json");
  await writeFile(file, "{broken");
  const job = await expectIndexReads(2, () => h.create(plugin));
  assert.deepEqual((await h.makePlugin()).pendingTasks(), h.scheduled);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, jobCount: 1, open: [job.id] });
});

test("each hosted task runs one provider operation and survives fresh instances", async (t) => {
  const h = await hostedHarness(t);
  let plugin = await h.makePlugin();
  const job = await h.create(plugin);
  const task = h.scheduled[0];
  const file = path.join(h.dataDir, "outfit-jobs", job.id, "job.json");
  const original = await readFile(file, "utf8");
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  assert.equal(await readFile(file, "utf8"), original, "cold startup preserves queued planning");
  assert.equal(await plugin.runTask(task), true);
  assert.deepEqual(h.requests, ["planning"]);
  let persisted = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(persisted.outfits.map((outfit) => outfit.status), ["planned", "planned"]);
  const plannedBytes = await readFile(file, "utf8");
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  assert.equal(await readFile(file, "utf8"), plannedBytes, "cold startup preserves planned images");
  assert.equal(await plugin.runTask(task), true);
  assert.deepEqual(h.requests, ["planning", "image"]);
  persisted = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(persisted.outfits.map((outfit) => outfit.status), ["review", "planned"]);
  assert.deepEqual(persisted.outfits.map((outfit) => outfit.attempts), [1, 0]);
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  assert.equal(await plugin.runTask(task), false);
  assert.deepEqual(h.requests, ["planning", "image", "image"]);
  const reviewed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  assert.equal(reviewed.status, "review");
  assert.deepEqual(plugin.pendingTasks(), []);
  assert.equal(await plugin.runTask(task), false, "a completed job is safe to redeliver");
  assert.equal(h.requests.length, 3);
  assert.equal(h.scheduled.length, 1, "the external runner owns continuation scheduling");
});

async function plannedSingle(t) {
  const h = await hostedHarness(t, { plan: [plan()] });
  const plugin = await h.makePlugin();
  const job = await h.create(plugin, 1);
  assert.equal(await plugin.runTask(h.scheduled[0]), true);
  return { h, plugin, job };
}

test("hosted startup preserves in-flight work and does not dispose another instance", async (t) => {
  const { h, plugin: first, job } = await plannedSingle(t);
  const file = path.join(h.dataDir, "outfit-jobs", job.id, "job.json");
  const persisted = JSON.parse(await readFile(file, "utf8"));
  persisted.outfits[0].status = "generating";
  persisted.outfits[0].attempts = 1;
  await writeFile(file, JSON.stringify(persisted));
  const before = await readFile(file, "utf8");
  const second = await h.makePlugin();
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(second.pendingTasks(), [h.scheduled[0]]);
  assert.equal((await h.request(second, "GET", `${API}/jobs/${job.id}`)).outfits[0].status, "generating");
  assert.equal(await second.runTask(h.scheduled[0]), false, "an in-flight image is not automatically repeated");
  await second.closeBundle();
  assert.equal((await h.request(first, "GET", `${API}/config`)).ready, true);
  assert.deepEqual(h.requests, ["planning"]);
});

test("both hosted retry routes schedule saved work without executing it", async (t) => {
  let failImage = true;
  const h = await hostedHarness(t, { fetch: (kind) => kind === "planning"
    ? Response.json({ output_text: JSON.stringify({ outfits: [plan()] }) })
    : failImage ? Response.json({}, { status: 503 }) : Response.json({ data: [{ b64_json: h.output.toString("base64") }] }) });
  const plugin = await h.makePlugin();
  const job = await h.create(plugin, 1);
  const task = h.scheduled[0];
  assert.equal(await plugin.runTask(task), true);
  assert.equal(await plugin.runTask(task), false);
  assert.equal((await h.request(plugin, "GET", `${API}/jobs/${job.id}`)).status, "failed");
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/retry`, {}, 202);
  assert.equal(h.scheduled.length, 2);
  assert.deepEqual(h.requests, ["planning", "image"]);
  failImage = false;
  assert.equal(await plugin.runTask(h.scheduled.at(-1)), false);
  const reviewed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  const outfit = reviewed.outfits[0];
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/retry`, { prompt: "Keep the complete shoes visible." }, 202);
  assert.equal(h.scheduled.length, 3);
  assert.deepEqual(h.requests, ["planning", "image", "image"]);
  const saved = JSON.parse(await readFile(path.join(h.dataDir, "outfit-jobs", job.id, "job.json"), "utf8"));
  assert.equal(saved.outfits[0].status, "planned");
  assert.equal(saved.outfits[0].prompt, "Keep the complete shoes visible.");
  assert.ok(saved.outfits[0].internal.previousImage);
});

test("hosted scheduling failure is not reported as accepted and task validation avoids paid calls", async (t) => {
  const h = await hostedHarness(t, { scheduleTask: async () => { throw Object.assign(new Error("Task storage unavailable"), { status: 503 }); } });
  const plugin = await h.makePlugin();
  const failed = await h.request(plugin, "POST", `${API}/jobs`, { count: 1, modelReferenceId: "default" }, 503);
  assert.match(failed.error, /Task storage unavailable/);
  assert.deepEqual((await h.makePlugin()).pendingTasks(), h.scheduled, "a fresh writer can recover the unscheduled job");
  await assert.rejects(plugin.runTask({ kind: "import", jobId: h.scheduled[0].jobId }), { status: 400 });
  await assert.rejects(plugin.runTask({ kind: "outfit", jobId: "11111111-1111-4111-8111-111111111111" }), { status: 404 });
  assert.deepEqual(h.requests, []);
});

test("explicit task failure preserves review images and makes uncertain and queued work manually retryable", async (t) => {
  const h = await hostedHarness(t, { plan: [plan(1), plan(2), plan(3)] });
  let plugin = await h.makePlugin();
  const job = await h.create(plugin, 3);
  const task = h.scheduled[0];
  await plugin.runTask(task);
  await plugin.runTask(task);
  const file = path.join(h.dataDir, "outfit-jobs", job.id, "job.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  const reviewImage = saved.outfits[0].image;
  saved.outfits[1].status = "generating";
  saved.outfits[1].attempts = 1;
  await writeFile(file, JSON.stringify(saved));
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  await plugin.failTask(task, "The execution expired. Check API usage before retrying.");
  const failed = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(failed.outfits.map((outfit) => outfit.status), ["review", "failed", "failed"]);
  assert.equal(failed.outfits[0].image, reviewImage);
  assert.match(failed.outfits[1].error, /Check API usage/);
  assert.equal(await plugin.runTask(task), false);
  assert.deepEqual(h.requests, ["planning", "image"]);
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/retry`, {}, 202);
  assert.equal(h.scheduled.length, 2);
  const retry = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  assert.deepEqual(retry.outfits.map((outfit) => outfit.status), ["review", "planned", "planned"]);
});

test("explicit task failure stops uncertain planning without calling the provider", async (t) => {
  const h = await hostedHarness(t);
  const plugin = await h.makePlugin();
  const job = await h.create(plugin);
  const task = h.scheduled[0];
  await plugin.failTask(task);
  const failed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  assert.equal(failed.status, "failed");
  assert.deepEqual(plugin.pendingTasks(), []);
  assert.match(failed.error, /unknown/);
  assert.equal(await plugin.runTask(task), false);
  assert.deepEqual(h.requests, []);
});

test("read-only instances never establish files and reject all mutation hooks", async (t) => {
  const h = await hostedHarness(t);
  await rm(path.join(h.dataDir, "outfits.json"));
  await rm(path.join(h.dataDir, "outfit-images"), { recursive: true });
  await rm(path.join(h.dataDir, "outfit-jobs"), { recursive: true });
  const plugin = await h.makePlugin({ readOnly: true });
  assert.deepEqual(await h.request(plugin, "GET", API), { version: 1, outfits: [], removedOutfits: [], plans: [], plansRevision: "initial", garmentWears: [] });
  assert.deepEqual(await h.request(plugin, "GET", `${API}/jobs`), { jobs: [], warnings: [] });
  assert.equal((await h.request(plugin, "GET", `${API}/config`)).ready, true);
  await h.request(plugin, "POST", `${API}/jobs`, { count: 1, modelReferenceId: "default" }, 409);
  await assert.rejects(plugin.runTask({ kind: "outfit", jobId: "11111111-1111-4111-8111-111111111111" }), { status: 409 });
  await assert.rejects(plugin.failTask({ kind: "outfit", jobId: "11111111-1111-4111-8111-111111111111" }), { status: 409 });
  for (const name of ["outfits.json", "outfit-images", "outfit-jobs", ".outfit-store.lock"]) {
    await assert.rejects(stat(path.join(h.dataDir, name)), { code: "ENOENT" });
  }
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.scheduled, []);
});

test("old hosted deliveries cannot generate or fail a newer explicit retry", async (t) => {
  const h = await hostedHarness(t, { plan: [plan()] });
  let plugin = await h.makePlugin();
  const job = await h.create(plugin, 1);
  const oldTask = h.scheduled[0];
  await plugin.runTask(oldTask);
  await plugin.failTask(oldTask, "Earlier execution was interrupted.");
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/retry`, {}, 202);
  const retryTask = h.scheduled[1];
  assert.notEqual(retryTask.taskId, oldTask.taskId);
  const file = path.join(h.dataDir, "outfit-jobs", job.id, "job.json");
  const before = await readFile(file, "utf8");
  const saved = JSON.parse(before);
  assert.equal(saved.internal.cloudTaskId, retryTask.taskId);
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  assert.equal(await plugin.runTask(oldTask), false);
  await plugin.failTask(oldTask, "Delayed failure from the old task.");
  assert.equal(await plugin.runTask({ kind: "outfit", jobId: job.id }), false);
  await plugin.failTask({ kind: "outfit", jobId: job.id });
  assert.equal(await readFile(file, "utf8"), before, "stale and unbound tasks do not change retry state");
  assert.deepEqual(h.requests, ["planning"]);
  assert.equal(await plugin.runTask(retryTask), false);
  assert.deepEqual(h.requests, ["planning", "image"]);
  assert.equal((await h.request(plugin, "GET", `${API}/jobs/${job.id}`)).outfits[0].status, "review");
});

test("create and retry atomically persist task identity with the authorized job state", async (t) => {
  const h = await hostedHarness(t, { plan: [plan()] });
  const plugin = await h.makePlugin();
  const snapshots = [];
  const observedStorage = { ...localFs, async rename(source, destination) {
    await localFs.rename(source, destination);
    if (destination.endsWith(`${path.sep}job.json`)) snapshots.push(JSON.parse(await localFs.readFile(destination, "utf8")));
  } };
  const job = await withStorage(observedStorage, () => h.create(plugin, 1));
  assert.equal(snapshots.length, 1, "new work and identity commit in one job write");
  assert.equal(snapshots[0].status, "planning");
  assert.equal(snapshots[0].internal.cloudTaskId, h.scheduled[0].taskId);
  assert.match(snapshots[0].internal.cloudTaskId, /^[a-f0-9-]{36}$/);

  await plugin.failTask(h.scheduled[0]);
  snapshots.length = 0;
  await withStorage(observedStorage, () => h.request(plugin, "POST", `${API}/jobs/${job.id}/retry`, {}, 202));
  assert.equal(snapshots.length, 1, "planning retry and new identity commit together");
  assert.equal(snapshots[0].status, "planning");
  assert.equal(snapshots[0].internal.cloudTaskId, h.scheduled[1].taskId);
  assert.notEqual(snapshots[0].internal.cloudTaskId, h.scheduled[0].taskId);

  await plugin.runTask(h.scheduled[1]);
  await plugin.runTask(h.scheduled[1]);
  const reviewed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  snapshots.length = 0;
  await withStorage(observedStorage, () => h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${reviewed.outfits[0].id}/retry`, {}, 202));
  assert.equal(snapshots.length, 1, "image retry and new identity commit together");
  assert.equal(snapshots[0].outfits[0].status, "planned");
  assert.equal(snapshots[0].internal.cloudTaskId, h.scheduled[2].taskId);
  assert.notEqual(snapshots[0].internal.cloudTaskId, h.scheduled[1].taskId);
});

test("hosted outfit uploads reject queued generation and survive fresh invocations without scheduling", async (t) => {
  let { h, plugin, job } = await plannedSingle(t);
  const planned = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  const upload = `${API}/jobs/${job.id}/outfits/${planned.outfits[0].id}/upload`;
  const input = { imageDataUrl: `data:image/png;base64,${(await h.image("#888888", 1024, 1024)).toString("base64")}` };
  await h.request(plugin, "POST", upload, input, 409);
  await plugin.failTask(h.scheduled[0], "Refused");
  const calls = h.requests.length;
  await h.request(plugin, "POST", upload, input, 403, { origin: "https://evil.invalid" });
  const uploaded = await h.request(plugin, "POST", upload, input);
  assert.equal(uploaded.outfits[0].status, "review");
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  const restored = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  assert.equal(restored.outfits[0].image, uploaded.outfits[0].image);
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${planned.outfits[0].id}/approve`);
  assert.equal(h.requests.length, calls);
  assert.equal(h.scheduled.length, 1);
});

test("hosted approval reads one fresh manifest per transition, including conflicts and replays", async (t) => {
  const { h, plugin, job } = await plannedSingle(t);
  const [outfit] = (await h.request(plugin, "GET", `${API}/jobs/${job.id}`)).outfits;
  const url = `${API}/jobs/${job.id}/outfits/${outfit.id}/approve`;
  const manifest = path.join(await localFs.realpath(h.dataDir), "outfits.json");
  const reads = {};
  const approve = (stage, input, status) => {
    reads[stage] = 0;
    return withStorage({ ...localFs, readFile(file, ...args) {
      if (file === manifest) reads[stage]++;
      return localFs.readFile(file, ...args);
    } }, () => h.request(plugin, "POST", url, input, status));
  };
  await approve("planned", {}, 409);
  await plugin.runTask(h.scheduled[0]);
  await approve("stale", { expectedImage: "old" }, 409);
  const saved = await readFile(manifest, "utf8");
  const occupied = { ...h.originals[0], id: "same-pair", garmentIds: outfit.garmentIds };
  await writeFile(manifest, JSON.stringify({ version: 1, outfits: [...h.originals, occupied] }));
  assert.match((await approve("collision", {}, 409)).error, /already saved/);
  await writeFile(manifest, saved);
  assert.equal((await approve("valid", {}, 200)).outfits[0].status, "accepted");
  assert.equal((await approve("replay", {}, 200)).outfits[0].status, "accepted");
  assert.deepEqual(reads, { planned: 1, stale: 1, collision: 1, valid: 1, replay: 1 });
});

test("per-outfit rendering, approval and retry never download unrelated garment originals", async (t) => {
  const { h, plugin, job } = await plannedSingle(t);
  const unrelated = new Set(h.items.filter(item => !["top-3", "bottom-1"].includes(item.id)).map(item => `${item.id}.png`));
  let unrelatedReads = 0, selectedReads = 0;
  const storage = { ...localFs, async readFile(file, ...args) {
    if (unrelated.has(path.basename(String(file)))) unrelatedReads++;
    if (["top-3.png", "bottom-1.png"].includes(path.basename(String(file)))) selectedReads++;
    return localFs.readFile(file, ...args);
  } };
  await withStorage(storage, () => plugin.runTask(h.scheduled[0]));
  const reviewed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  assert.equal(reviewed.outfits[0].status, "review");
  const outfit = reviewed.outfits[0];
  await withStorage(storage, () => h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/retry`, {}, 202));
  await withStorage(storage, () => plugin.runTask(h.scheduled.at(-1)));
  await withStorage(storage, () => h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/approve`));
  assert.ok(selectedReads >= 8, "instrumentation observes required selected inputs");
  assert.equal(unrelatedReads, 0, "per-outfit actions must not read unrelated originals");
  assert.deepEqual(h.requests, ["planning", "image", "image"]);
});

test("selected garment changes are still decoded before a paid call or approval", async (t) => {
  const { h, plugin, job } = await plannedSingle(t);
  const selected = path.join(h.dataDir, "imported", "top-3.png");
  const original = await readFile(selected);
  await writeFile(selected, "corrupt image");
  await plugin.runTask(h.scheduled[0]);
  assert.deepEqual(h.requests, ["planning"], "corrupt selected originals cannot reach the provider");
  await writeFile(selected, original);
  const failed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  const endpoint = `${API}/jobs/${job.id}/outfits/${failed.outfits[0].id}`;
  await h.request(plugin, "POST", `${endpoint}/retry`, {}, 202);
  await plugin.runTask(h.scheduled.at(-1));
  await writeFile(selected, "corrupt again");
  await h.request(plugin, "POST", `${endpoint}/approve`, {}, 409);
  await writeFile(selected, original);
  await h.request(plugin, "POST", `${endpoint}/approve`);
});

test("batched inventory keeps later valid duplicate IDs after missing or corrupt first records", async (t) => {
  const { h, plugin, job } = await plannedSingle(t);
  const top = h.items.find(item => item.id === "top-3");
  const bottom = h.items.find(item => item.id === "bottom-1");
  await writeFile(path.join(h.dataDir, "imported", "corrupt.png"), "not an image");
  await writeFile(path.join(h.dataDir, "library.json"), JSON.stringify([
    { ...top, image: "/api/import/library/corrupt.png" },
    { ...bottom, image: "/api/import/library/missing.png" },
    ...h.items,
  ]));
  await plugin.runTask(h.scheduled[0]);
  const reviewed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  assert.equal(reviewed.outfits[0].status, "review");
  assert.deepEqual(h.requests, ["planning", "image"], "valid fallback references still reach the mocked provider");
});


test("hosted variation and optional exact-piece photo persist through fresh instances and durable task review", async t => {
  const h = await hostedHarness(t);
  let plugin = await h.makePlugin();
  const source = h.originals[0];
  const saved = await h.request(plugin, "POST", `${API}/${source.id}/variations`, {
    requestId: randomUUID(), name: "Hosted variation", expectedGarmentIds: source.garmentIds,
    expectedImage: source.image, replacedGarmentId: "top-1", replacementGarmentId: "top-2",
  });
  assert.equal(saved.imageKind, "cutouts");
  assert.deepEqual(h.requests, []); assert.deepEqual(h.scheduled, []);
  await plugin.closeBundle(); plugin = await h.makePlugin();
  const request = { requestId: randomUUID(), modelReferenceId: "default" };
  const job = await expectIndexReads(1, () => h.request(plugin, "POST", `${API}/${saved.id}/photo`, request, 202));
  assert.deepEqual(h.requests, []); assert.equal(h.scheduled.length, 1);
  await plugin.closeBundle(); plugin = await h.makePlugin();
  await h.request(plugin, "POST", `${API}/${saved.id}/photo`, { ...request, requestId: randomUUID() }, 409);
  await plugin.runTask(h.scheduled[0]);
  assert.deepEqual(h.requests, ["image"]);
  await plugin.closeBundle(); plugin = await h.makePlugin();
  const review = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  assert.equal(review.outfits[0].status, "review");
  assert.deepEqual(review.outfits[0].garmentIds, saved.garmentIds);
  const replayed = await expectIndexReads(0, () => h.request(plugin, "POST", `${API}/${saved.id}/photo`, request, 202));
  assert.equal(replayed.id, job.id);
  assert.equal(h.scheduled.length, 1, "a replay after review schedules nothing");
  assert.deepEqual(h.requests, ["image"]);
  await h.request(plugin, "POST", `${API}/${saved.id}/favourite`, { favourite: true });
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${review.outfits[0].id}/approve`, {});
  await plugin.closeBundle(); plugin = await h.makePlugin({ readOnly: true });
  const collection = (await h.request(plugin, "GET", API)).outfits;
  assert.equal(collection.length, 7);
  const updated = collection.find(o => o.id === saved.id);
  assert.equal(updated.imageKind, "modelled"); assert.equal(updated.favourite, true);
  assert.equal(collection[0].image, `${API}/images/original-1.png`);
});

test("a hosted marked edit persists its marks across instances and uses them in the durable task", async (t) => {
  const forms = [];
  const h = await hostedHarness(t, { fetch: async (kind, init) => {
    if (kind === "planning") return Response.json({ output_text: JSON.stringify({ outfits: [plan(1)] }) });
    forms.push(init.body);
    return Response.json({ data: [{ b64_json: h.output.toString("base64") }] });
  } });
  let plugin = await h.makePlugin();
  const job = await h.create(plugin, 1);
  const firstTask = h.scheduled[0];
  assert.equal(await plugin.runTask(firstTask), true);
  await plugin.runTask(firstTask);
  const reviewed = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  const outfit = reviewed.outfits[0];
  const markup = `data:image/png;base64,${(await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="16" fill="none" stroke="#ff0000" stroke-width="4"/></svg>')).png().toBuffer()).toString("base64")}`;
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/retry`, { prompt: "Remove the zip.", markup, baseImage: outfit.image }, 202);
  assert.equal(forms.length, 1, "the request only queues the paid work");
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  await plugin.runTask(h.scheduled.at(-1));
  assert.equal(forms.length, 2);
  assert.equal(forms[1].getAll("image[]")[0].name, "marked-photo.png");
  assert.ok(forms[1].has("markup"));
  assert.match(forms[1].get("prompt"), /Remove the zip\./);
});

test("overlapping hosted planners refuse duplicate base pairs before spending on a second image", async (t) => {
  let markFirstEntered, releaseFirstPlan;
  const firstEntered = new Promise(resolve => { markFirstEntered = resolve; });
  const firstPlanReady = new Promise(resolve => { releaseFirstPlan = resolve; });
  let planCalls = 0;
  const h = await hostedHarness(t, {
    plan: [plan(1)],
    fetch: async (kind) => {
      if (kind === "planning") {
        planCalls += 1;
        if (planCalls === 1) {
          markFirstEntered();
          await firstPlanReady;
        }
        return Response.json({ output_text: JSON.stringify({ outfits: [plan(1)] }) });
      }
      return Response.json({ data: [{ b64_json: h.output.toString("base64") }] });
    },
  });
  const pluginA = await h.makePlugin();
  const pluginB = await h.makePlugin();
  const jobA = await h.create(pluginA, 1);
  const taskA = h.scheduled[0];
  const jobB = await h.create(pluginB, 1);
  const taskB = h.scheduled[1];
  // Start A's planning and wait until A is inside fetch (outsideLease), then let B commit the same pair.
  const runA = pluginA.runTask(taskA);
  await firstEntered;
  const moreB = await pluginB.runTask(taskB);
  assert.equal(moreB, true);
  releaseFirstPlan();
  const moreA = await runA;
  assert.equal(moreA, false, "A fails plan commitment rather than scheduling a duplicate image");
  const stateA = await h.request(pluginA, "GET", `${API}/jobs/${jobA.id}`);
  assert.equal(stateA.status, "failed");
  assert.match(stateA.error, /saved or queued while planning/i);
  assert.equal(h.requests.filter(r => r === "image").length, 0);
  // Only B proceeds to generate the image.
  await pluginB.runTask(taskB);
  assert.equal(h.requests.filter(r => r === "image").length, 1);
});

test("a failed hosted planner preserves another job retried into .open-jobs.json while it ran", async (t) => {
  let markPlanAEntered, failPlanA;
  const planAEntered = new Promise(resolve => { markPlanAEntered = resolve; });
  const planAGate = new Promise((_, reject) => { failPlanA = reject; });
  let calls = 0;
  const h = await hostedHarness(t, {
    plan: [plan(1)],
    fetch: async (kind) => {
      if (kind === "planning") {
        calls += 1;
        if (calls === 1) return Response.json({ error: { message: "boom" } }, { status: 500 });
        if (calls === 2) {
          markPlanAEntered();
          await planAGate;
        }
        return Response.json({ output_text: JSON.stringify({ outfits: [plan(1)] }) });
      }
      return Response.json({ data: [{ b64_json: h.output.toString("base64") }] });
    },
  });
  const pluginSetup = await h.makePlugin();
  const jobB = await h.create(pluginSetup, 1);
  await pluginSetup.runTask(h.scheduled[0]); // fails B -> B is now closed
  const jobA = await h.create(pluginSetup, 1);
  const taskA = h.scheduled[1];
  await pluginSetup.closeBundle();

  const workerA = await h.makePlugin();
  const workerB = await h.makePlugin();
  const runA = workerA.runTask(taskA); // A loads openIndex=[A], enters outsideLease
  await planAEntered;
  // While A is awaiting provider, B is retried via another writer (jobCount unchanged = 2, open = [A, B]).
  await h.request(workerB, "POST", `${API}/jobs/${jobB.id}/retry`, {}, 202);
  failPlanA(new Error("network down"));
  await runA;

  // Fresh instance must still discover B as open and pending.
  const fresh = await h.makePlugin();
  assert.deepEqual(fresh.pendingTasks().map(item => item.jobId), [jobB.id]);
});

test("stale outfit candidate approve/reject is rejected with 409 after an upload replaces the photo", async (t) => {
  const h = await hostedHarness(t, { plan: [plan(1)] });
  const plugin = await h.makePlugin();
  const job = await h.create(plugin, 1);
  const task = h.scheduled[0];
  await plugin.runTask(task);
  await plugin.runTask(task);
  const initial = await h.request(plugin, "GET", `${API}/jobs/${job.id}`);
  const outfit = initial.outfits[0];
  const staleImage = outfit.image;
  const uploadBytes = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#446688" } }).jpeg().toBuffer();
  const uploaded = await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/upload`, {
    imageDataUrl: `data:image/jpeg;base64,${uploadBytes.toString("base64")}`,
  }, 200);
  const freshImage = uploaded.outfits[0].image;
  assert.notEqual(freshImage, staleImage);
  // Stale approval and stale rejection both return 409.
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/approve`, { expectedImage: staleImage }, 409);
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/reject`, { expectedImage: staleImage }, 409);
  // Fresh approval succeeds, and an idempotent retry of the already-accepted look still succeeds.
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/approve`, { expectedImage: freshImage }, 200);
  await h.request(plugin, "POST", `${API}/jobs/${job.id}/outfits/${outfit.id}/approve`, { expectedImage: freshImage }, 200);
});

test("replaying a pending or generating variation photo returns the existing job without recreating its exclusive task", async (t) => {
  const tasksDir = path.join(os.tmpdir(), `wardrobe-var-replay-${randomUUID()}`);
  t.after(() => rm(tasksDir, { recursive: true, force: true }));
  await localFs.mkdir(tasksDir, { recursive: true });
  let createdTasks = 0;
  const h = await hostedHarness(t, {
    scheduleTask: async (payload) => {
      createdTasks++;
      // Simulate real server/task-store.mjs createTask exclusive write (flag: "wx").
      await writeFile(path.join(tasksDir, `${payload.taskId}.json`), JSON.stringify(payload), { flag: "wx" });
    },
  });
  let plugin = await h.makePlugin();
  const source = h.originals[0];
  const saved = await h.request(plugin, "POST", `${API}/${source.id}/variations`, {
    requestId: randomUUID(), name: "Replay variation", expectedGarmentIds: source.garmentIds,
    expectedImage: source.image, replacedGarmentId: "top-1", replacementGarmentId: "top-2",
  });
  const request = { requestId: randomUUID(), modelReferenceId: "default" };
  const first = await h.request(plugin, "POST", `${API}/${saved.id}/photo`, request, 202);
  assert.equal(first.status, "generating");
  assert.equal(createdTasks, 1);

  // Replay before dispatch completion through a fresh hosted plugin instance.
  await plugin.closeBundle();
  plugin = await h.makePlugin();
  const replayBeforeRun = await h.request(plugin, "POST", `${API}/${saved.id}/photo`, request, 202);
  assert.equal(replayBeforeRun.id, first.id);
  assert.equal(replayBeforeRun.status, "generating");
  assert.equal(createdTasks, 1, "replay must not invoke exclusive createTask again");

  // Outbox recovery still discovers a saved generating job whose task was never created.
  await rm(path.join(tasksDir, `${h.scheduled[0].taskId}.json`));
  const pending = await plugin.pendingTasks();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].jobId, first.id);
  assert.equal(pending[0].taskId, h.scheduled[0].taskId);
});

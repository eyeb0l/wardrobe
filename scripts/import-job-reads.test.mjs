import assert from "node:assert/strict";
import test from "node:test";
import { CLOUD_ROOT, createCloudStore } from "./cloud-store.mjs";
import { wardrobeImportApi } from "./import-job-api.mjs";
import { withStorage } from "./storage-fs.mjs";
import { testBlob, testDatabase } from "./test-helpers/cloud-fixtures.mjs";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const file = (name) => `${CLOUD_ROOT}/jobs/${name}/job.json`;
const job = (n) => ({
  id: id(n), createdAt: new Date(100000 - n).toISOString(), status: "active",
  stages: { garment: { status: "review" }, modeled: { status: "pending" } },
});

async function harness(t) {
  const queries = [];
  const { pg, database } = testDatabase(t, (text, values) => queries.push({ text, values }));
  const { blob, blobs, reads } = testBlob();
  const store = createCloudStore({ database, blob });
  await store.initialize();
  const plugin = wardrobeImportApi({ serverless: true, readOnly: true, env: { WARDROBE_DATA_DIR: CLOUD_ROOT } });
  await plugin.configResolved({ root: "/unused" });
  let route;
  plugin.configureServer({ middlewares: { use(handler) { route = handler; } } });

  async function write(name, text) {
    await store.mkdir(`${CLOUD_ROOT}/jobs/${name}`, { recursive: true });
    if (text !== undefined) await store.writeFile(file(name), text);
  }
  async function get(ids, status = 200) {
    const url = "/api/import/jobs" + (ids ? `?ids=${ids.join(",")}` : "");
    let body;
    const res = { setHeader() {}, end(value) { body = JSON.parse(value); } };
    queries.length = 0;
    await withStorage(store, () => route({ url, method: "GET", headers: {} }, res, () => assert.fail("unhandled route")));
    assert.equal(res.statusCode, status, url);
    return body;
  }
  async function recover(storage = store) {
    queries.length = 0;
    return withStorage(storage, () => plugin.pendingTasks());
  }
  return { pg, store, blobs, reads, queries, write, get, recover };
}

// Show each job batch size or individual path independently of directory reads.
const recoveryReads = queries => queries
  .filter(q => q.values.flat().some(value => typeof value === "string" && value.endsWith("/job.json")))
  .map(({ values: [target] }) => Array.isArray(target) ? target.length : target);

test("hosted import recovery batches only eligible directories and preserves task order and attempts", async (t) => {
  const { store, queries, write, recover, blobs, reads } = await harness(t);
  const serial = { ...store, readTextFiles: undefined };
  const queued = (n, status = "queued") => ({
    ...job(n), stages: { garment: { status, attempts: 2, taskId: id(n + 100) } },
  });
  await store.withLease(async () => {
    await write("a".repeat(36), "{broken");
    await store.writeFile(`${CLOUD_ROOT}/jobs/${id(99)}`, "{}");
    await write(id(0), JSON.stringify(queued(0)));
  });
  assert.equal((await recover()).length, 1);
  assert.deepEqual(recoveryReads(queries), [file(id(0))], "one ordinary read");
  await store.withLease(async () => {
    for (let n = 64; n > 0; n--) await write(id(n), JSON.stringify(queued(n)));
  });
  const expected = await recover(serial);
  const before = queries.length;
  assert.deepEqual(await recover(), expected);
  t.diagnostic(`65 recovery jobs: ${before} individual queries, ${queries.length} batched`);
  assert.equal(before - queries.length, 65 - 3);
  assert.deepEqual(recoveryReads(queries), [32, 32, file(id(64))]);

  await store.withLease(async () => {
    await write(id(1), "{broken");
    await store.rm(file(id(2)));
    await write(id(3), JSON.stringify(queued(3, "processing")).padEnd(32769));
    await write(id(4), Buffer.from([255]));
    await write(id(5), JSON.stringify(queued(6)));
    await write(id(32), "{broken".padEnd(32769));
    await write(id(33), JSON.stringify(job(33)));
  });
  blobs.set([...blobs.keys()][0], Buffer.from(JSON.stringify(queued(4, "cleaning"))));
  const mixed = await recover(serial);
  const mixedBefore = queries.length;
  assert.deepEqual(await recover(), mixed);
  t.diagnostic(`mixed recovery: ${mixedBefore} individual queries, ${queries.length} batched`);
  assert.equal(mixedBefore - queries.length, 65 - 6);
  assert.deepEqual(mixed.slice(0, 4).map(task => [task.jobId, task.attempt]), [
    [id(0), 3], [id(3), 2], [id(4), 2], [id(6), 3],
  ]);
  assert.equal(mixed.length, 60);
  assert.equal(reads.length, 1, "the same immutable Blob is cached");
  assert.deepEqual(recoveryReads(queries), [32, file(id(3)), file(id(4)), 32, file(id(32)), file(id(64))]);
});

test("hosted import recovery aborts on later batch or ordered fallback failures", async (t) => {
  const { store, queries, write, recover } = await harness(t);
  await store.withLease(async () => {
    for (let n = 0; n < 32; n++) {
      const value = job(n);
      value.stages.garment = { status: "queued", attempts: 0, taskId: id(n + 100) };
      await write(id(n), JSON.stringify(value).padEnd(32769));
    }
  });
  const serial = { ...store, readTextFiles: undefined };
  const expected = await recover(serial);
  const before = queries.length;
  assert.equal(expected.length, 32);
  assert.deepEqual(await recover(), expected);
  t.diagnostic(`32 oversized recovery jobs: ${before} individual queries, ${queries.length} batched`);
  assert.equal(queries.length, before + 1);
  await store.withLease(async () => {
    for (const n of [32, 33]) await store.mkdir(file(id(n)), { recursive: true });
  });
  const failure = new SyntaxError("query failed");
  await assert.rejects(recover({ ...store, async readTextFiles(files, options) {
    if (files.includes(file(id(32)))) throw failure;
    return store.readTextFiles(files, options);
  } }), error => error === failure);
  assert.equal(queries.length, before + 1, "finish the first group before querying the next");
  await assert.rejects(recover(serial), { code: "EISDIR" });
  const ordered = recoveryReads(queries);
  await assert.rejects(recover(), { code: "EISDIR" });
  assert.deepEqual(recoveryReads(queries), [32, ...ordered.slice(0, 32), 2, file(id(32))],
    "stop at the first failing fallback without starting the next one");
});

test("hosted import list and polls bound fresh job reads and preserve response order", async (t) => {
  const { store, queries, write, get } = await harness(t);
  const jobs = Array.from({ length: 65 }, (_, n) => job(n));
  await store.withLease(async () => {
    for (const value of jobs) await write(value.id, JSON.stringify({ ...value, internal: { private: true } }));
  });
  assert.deepEqual(await get(), jobs.toReversed());
  const list = queries.slice();
  const poll = jobs.slice(0, 32).reverse();
  assert.deepEqual(await get([...poll.map(value => value.id), poll[0].id]), { jobs: poll, missing: [] });
  const batch = queries.slice();
  assert.deepEqual(await get([id(0)]), { jobs: [jobs[0]], missing: [] });
  t.diagnostic(`PGlite queries: list (65) = ${list.length}, poll (32 unique) = ${batch.length}, poll (1) = ${queries.length}`);
  assert.equal(queries.length, 1);
  const jobReads = list.filter(query => query.values.flat().some(value => value.endsWith("/job.json")));
  assert.deepEqual(jobReads.map(query => query.values[0].length), [32, 32, 1], "three bounded job batches");
  assert.ok(list.length <= 5, "at most two directory queries plus the job batches");
  assert.equal(batch.length, 1);
  assert.deepEqual(batch[0].values[0], poll.map(value => file(value.id)));

  jobs[0].stages.garment.status = "approved";
  await store.withLease(() => write(id(0), JSON.stringify(jobs[0])));
  assert.deepEqual(await get([id(1), id(0)]), { jobs: [jobs[1], jobs[0]], missing: [] });
  assert.deepEqual(await get(), jobs.toReversed());
});

test("hosted lists include legacy names and polls preserve hidden jobs and missing IDs", async (t) => {
  const { store, queries, write, get } = await harness(t);
  const legacy = { ...job(1), id: "A".repeat(36) };
  const complete = { ...job(2), status: "complete" };
  const rejected = job(3);
  rejected.stages.garment.status = "rejected";
  await store.withLease(async () => {
    for (const value of [legacy, complete, rejected]) await write(value.id, JSON.stringify(value));
    await write(id(4), "null");
    await write(id(5));
    await write("not-a-job", "{broken");
  });
  assert.deepEqual(await get(), [legacy]);
  assert.ok(!queries.some(q => q.values.flat().includes(file("not-a-job"))));
  assert.deepEqual(await get([id(5), id(3), id(4), id(3), id(2), id(6)]), {
    jobs: [rejected, complete], missing: [id(5), id(4), id(6)],
  });
  assert.equal(queries.length, 1, "absent rows need no individual retry");
  await get([legacy.id, id(2)], 400);
  assert.equal(queries.length, 0);
});

test("oversized UTF-8 and private Blob jobs fall back to individual reads without losing data", async (t) => {
  const { pg, store, blobs, reads, queries, write, get } = await harness(t);
  const large = { ...job(1), notes: "é".repeat(17000) };
  const normal = { ...job(2), notes: "\u0000" };
  const fromBlob = job(3);
  await store.withLease(async () => {
    await write(large.id, JSON.stringify(large));
    await write(normal.id, JSON.stringify(normal).padEnd(32768));
    await write(fromBlob.id, Buffer.from([255]));
  });
  // Simulate a legacy Blob-backed JSON file and inaccurate size metadata.
  blobs.set([...blobs.keys()][0], Buffer.from(JSON.stringify(fromBlob)));
  await pg.query("UPDATE wardrobe_files SET size = 1 WHERE path = $1", [file(large.id)]);
  assert.deepEqual(await get([normal.id, large.id, fromBlob.id]), { jobs: [normal, large, fromBlob], missing: [] });
  assert.equal(reads.length, 1);
  assert.deepEqual(queries.slice(1).map(q => q.values[0]).sort(), [file(large.id), file(fromBlob.id)]);
  const [{ text, values }] = queries;
  const { rows } = await pg.query(text, values);
  assert.deepEqual(rows.find(row => row.path === file(large.id)), { path: file(large.id), content: null });
  assert.deepEqual(await get(), [fromBlob, normal, large]);
  assert.deepEqual(await get([large.id]), { jobs: [large], missing: [] });
  assert.equal(queries.length, 1, "a single large job needs no preliminary query");
  assert.deepEqual(await get([large.id, fromBlob.id]), { jobs: [large, fromBlob], missing: [] });
  assert.equal(queries.length, 3, "a batch of only fallback files costs one extra lookup");
  await store.withLease(() => write(fromBlob.id, Buffer.from([254])));
  blobs.clear();
  assert.deepEqual(await get([fromBlob.id, normal.id]), { jobs: [normal], missing: [fromBlob.id] });
});

test("invalid JSON and job.json directories still fail hosted lists and polls", async (t) => {
  const { store, write, get } = await harness(t);
  await store.withLease(async () => {
    await write(id(1), JSON.stringify(job(1)));
    await write(id(2), "{broken");
  });
  for (const ids of [undefined, [id(1), id(2)]]) await get(ids, 500);
  await store.withLease(async () => {
    await write(id(2), JSON.stringify(job(2)));
    await store.mkdir(file(id(3)), { recursive: true });
  });
  for (const ids of [undefined, [id(1), id(3)]]) await get(ids, 500);
  await assert.rejects(store.readTextFiles([file(id(1)), file(id(3))]), { code: "EISDIR" });
  await assert.rejects(store.readTextFiles([file(id(1)), "/elsewhere/job.json"]), { code: "EACCES" });
});

import { generationAttempt, readTelemetry } from "./generation-telemetry.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm as localRm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createCloudStore, CLOUD_ROOT } from "./cloud-store.mjs";
import { withStorage, currentStorage, mkdir, readFile, writeFile, containedFiles } from "./storage-fs.mjs";
import { publishCandidateImage, publishImage } from "./outfit-storage.mjs";
import { testBlob, testDatabase } from "./test-helpers/cloud-fixtures.mjs";

async function harness(t) {
  const { pg, database } = testDatabase(t);
  const { blob, blobs, reads } = testBlob();
  const store = createCloudStore({ database, blob });
  await store.initialize();
  return { pg, database, blob, blobs, reads, store, other: () => createCloudStore({ database, blob }) };
}

test("storage context stays isolated between concurrent requests and defaults to local disk", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-fs-"));
  t.after(() => localRm(root, { recursive: true, force: true }));
  const file = path.join(root, "local.json");
  await writeFile(file, "local");
  const a = { readFile: async () => { await new Promise((resolve) => setImmediate(resolve)); return "a"; } };
  const b = { readFile: async () => "b" };
  const result = await Promise.all([
    withStorage(a, async () => { await new Promise((resolve) => setImmediate(resolve)); return readFile(file); }),
    withStorage(b, () => readFile(file)),
    readFile(file, "utf8"),
  ]);
  assert.deepEqual(result, ["a", "b", "local"]);
  assert.equal(currentStorage(), undefined);
});

test("cloud contained files batch fresh minimal metadata and reject unsafe or nonfile candidates", async (t) => {
  const h = await harness(t);
  const directory = `${CLOUD_ROOT}/images`;
  const names = Array.from({ length: 40 }, (_, index) => `image-${index}.png`);
  await h.store.withLease(async () => {
    await h.store.mkdir(directory);
    await h.store.mkdir(`${directory}/nested`);
    await h.store.writeFile(`${directory}/nested/one.png`, Buffer.from([0, 1, 2]));
    for (const name of names) await h.store.writeFile(`${directory}/${name}`, Buffer.from([0, 1, 2]));
    await h.store.writeFile(`${directory}/state.json`, '{"private":"metadata content"}');
  });
  const queries = [], query = h.database.query;
  h.database.query = async (sql, values) => { queries.push({ sql, values }); return query(sql, values); };
  const candidates = [...names, "state.json", "nested", "missing.png", "../escape.png", "/etc/passwd", "nested/one.png",
    "", ".", "..", "a\\b.png", "a\0b.png", null, 7, names[0]];
  const found = await withStorage(h.store, () => containedFiles(directory, candidates));
  assert.deepEqual([...found], [...names, "state.json"].map((name) => [name, `${directory}/${name}`]));
  assert.equal(queries.length, 1, "all candidate checks share one fresh query");
  assert.match(queries[0].sql, /^SELECT path, kind FROM wardrobe_files /);
  assert.equal(h.reads.length, 0, "metadata checks do not read Blob bodies");
  assert.deepEqual(new Set(queries[0].values[0]), new Set([directory, ...[...names, "state.json", "nested", "missing.png"].map((name) => `${directory}/${name}`)]));
  await h.store.withLease(async () => {
    await h.store.rm(`${directory}/${names[0]}`);
    await h.store.rm(`${directory}/${names[1]}`);
    await h.store.mkdir(`${directory}/${names[1]}`);
    await h.store.rename(`${directory}/${names[2]}`, `${directory}/renamed.png`);
  });
  queries.length = 0;
  const fresh = await h.store.containedFiles(directory, [...candidates, "renamed.png"]);
  assert.equal(queries.length, 1);
  for (const name of names.slice(0, 3)) assert.equal(fresh.has(name), false, "deletion, retyping and rename remain fresh");
  assert.equal(fresh.has("nested/one.png"), false, "the store itself refuses nested names");
  assert.equal(fresh.get("renamed.png"), `${directory}/renamed.png`);
  assert.equal((await h.store.containedFiles(`${directory}/missing`, names)).size, 0);
  assert.equal((await h.store.containedFiles(`${directory}/state.json`, names)).size, 0);
  assert.equal((await h.store.containedFiles(directory, ["../escape", "bad\\name", "bad\0name"])).size, 0);
  await assert.rejects(h.store.containedFiles(`${CLOUD_ROOT}/../outside`, names), { code: "EACCES" });
});

test("cloud readdir checks the parent and lists immediate children in one metadata query", async (t) => {
  const h = await harness(t);
  const directory = `${CLOUD_ROOT}/jobs`;
  const empty = `${directory}/dir`, file = `${directory}/file`, missing = `${directory}/missing`;
  await h.store.withLease(async () => {
    await h.store.mkdir(empty, { recursive: true });
    await h.store.writeFile(file, "{}");
  });
  // Even stray descendants must not turn a missing path or a file into a directory.
  await h.pg.query("INSERT INTO wardrobe_files (path, kind) VALUES ($1, 'dir'), ($2, 'dir')",
    [`${file}/stray`, `${missing}/stray`]);
  const responses = [], query = h.database.query;
  h.database.query = async (...args) => {
    const rows = await query(...args);
    responses.push(rows);
    return rows;
  };
  const list = async (target, withFileTypes) => {
    responses.length = 0;
    try { return await h.store.readdir(target, { withFileTypes }); }
    finally { assert.equal(responses.length, 1, `one query for ${target}`); }
  };
  for (const withFileTypes of [false, true]) {
    const entries = await list(directory, withFileTypes);
    assert.deepEqual(withFileTypes ? entries.map(entry => entry.name) : entries, ["dir", "file"]);
    const columns = withFileTypes ? ["kind", "path", "size", "updated_at"] : ["path"];
    for (const row of responses[0]) assert.deepEqual(Object.keys(row).sort(), columns);
    assert.deepEqual(await list(empty, withFileTypes), []);
    await assert.rejects(list(file, withFileTypes), { code: "ENOTDIR", path: file });
    await assert.rejects(list(missing, withFileTypes), { code: "ENOENT", path: missing });
  }
});

test("cloud file metadata excludes stored contents and stays fresh after replacement and deletion", async (t) => {
  const h = await harness(t);
  const directory = `${CLOUD_ROOT}/metadata`, file = `${directory}/state.json`;
  const text = JSON.stringify({ private: "x".repeat(100_000) });
  await h.store.withLease(async () => {
    await h.store.mkdir(`${directory}/nested`, { recursive: true });
    await h.store.writeFile(file, text);
    await h.store.writeFile(`${directory}/image.png`, Buffer.from([0, 1, 2]));
  });
  const responses = [], query = h.database.query;
  h.database.query = async (...args) => {
    const rows = await query(...args);
    responses.push(rows);
    return rows;
  };
  const details = await h.store.stat(file);
  assert.equal(details.size, Buffer.byteLength(text));
  assert.equal(details.isFile(), true);
  assert.ok(Number.isFinite(details.mtimeMs));
  assert.equal(await h.store.realpath(file), file);
  assert.deepEqual(await h.store.readdir(directory), ["image.png", "nested", "state.json"]);
  const entries = await h.store.readdir(directory, { withFileTypes: true });
  assert.deepEqual(entries.map(entry => [entry.name, entry.isFile(), entry.isDirectory()]),
    [["image.png", true, false], ["nested", false, true], ["state.json", true, false]]);
  assert.equal(entries.find(entry => entry.name === "state.json").size, details.size);
  await h.store.imageIdentity(`${directory}/image.png`);
  assert.ok(responses.flat().every(row => !Object.hasOwn(row, "text_content")), "metadata requests do not transfer JSON bodies");
  assert.ok(JSON.stringify(responses).length < 2048, "response size does not scale with the stored JSON body");
  assert.equal(h.reads.length, 0);
  responses.length = 0;
  assert.equal(await h.store.readFile(file, "utf8"), text, "content readers still receive complete file bytes");
  assert.deepEqual(await h.store.readFile(`${directory}/image.png`), Buffer.from([0, 1, 2]));
  assert.deepEqual(responses.map(([row]) => Object.keys(row).sort()),
    Array(2).fill(["blob_url", "kind", "text_content"]), "each content read fetches only file kind and content sources");
  await h.store.withLease(async () => {
    await h.store.rm(file);
    await h.store.mkdir(file);
  });
  assert.equal((await h.store.stat(file)).isDirectory(), true);
  assert.equal((await h.store.readdir(directory, { withFileTypes: true })).find(entry => entry.name === "state.json").isDirectory(), true);
  await h.store.withLease(() => h.store.rm(file, { recursive: true }));
  await assert.rejects(h.store.stat(file), { code: "ENOENT" });
  await assert.rejects(h.store.realpath(file), { code: "ENOENT" });
  await assert.rejects(h.store.readdir(file), { code: "ENOENT" });
  await assert.rejects(h.store.readdir(`${directory}/image.png`), { code: "ENOTDIR" });
});

test("original image bytes and identity use the same row during a concurrent path replacement", async t => {
  const h = await harness(t);
  const file = `${CLOUD_ROOT}/snapshot.png`, bytes = Buffer.from([0, 1, 2]), replacement = Buffer.from([0, 3, 4]);
  await h.store.withLease(() => h.store.writeFile(file, bytes));
  const identity = await h.store.imageIdentity(file);
  const queries = [], query = h.database.query;
  h.database.query = async (sql, values) => { queries.push({ sql, values }); return query(sql, values); };
  const get = h.blob.get;
  let replaced = false;
  h.blob.get = async (...args) => {
    if (!replaced) { replaced = true; await h.store.withLease(() => h.store.writeFile(file, replacement)); }
    return get(...args);
  };
  const cold = h.other();
  const captured = await cold.originalImage(file);
  assert.equal(captured.identity, identity); assert.deepEqual(captured.bytes, bytes);
  assert.equal(queries.filter(({ sql, values }) => /^SELECT .* FROM wardrobe_files WHERE path = \$1$/.test(sql) && values[0] === file).length, 1,
    "the identity and bytes share one metadata lookup");
  const current = await cold.originalImage(file);
  assert.equal(current.identity, await h.store.imageIdentity(file));
  assert.notEqual(current.identity, captured.identity); assert.notEqual(current.etag, captured.etag);
  assert.deepEqual(current.bytes, replacement);
  const downloads = h.reads.length;
  assert.deepEqual(await cold.originalImage(file, current.etag), { identity: current.identity, etag: current.etag, notModified: true });
  assert.equal(h.reads.length, downloads, "revalidation retains the identity without reading Blob bytes");
});

test("cloud directories, exact bytes, atomic publication and immutable links", async (t) => {
  const h = await harness(t);
  const { store } = h;
  await store.withLease(() => withStorage(store, async () => {
    await mkdir(`${CLOUD_ROOT}/jobs/nested`, { recursive: true });
    const bytes = Buffer.from([137, 80, 78, 71, 0, 255, 1]);
    await writeFile(`${CLOUD_ROOT}/jobs/image.png.tmp`, bytes, { flag: "wx" });
    await store.link(`${CLOUD_ROOT}/jobs/image.png.tmp`, `${CLOUD_ROOT}/jobs/image.png`);
    await store.rm(`${CLOUD_ROOT}/jobs/image.png.tmp`);
    assert.deepEqual(await readFile(`${CLOUD_ROOT}/jobs/image.png`), bytes);
    assert.equal(h.blobs.size, 1, "links share immutable Blob contents");
    await writeFile(`${CLOUD_ROOT}/jobs/state.json.abc.tmp`, '{"count":1}\n', { flag: "wx" });
    await store.rename(`${CLOUD_ROOT}/jobs/state.json.abc.tmp`, `${CLOUD_ROOT}/jobs/state.json`);
    assert.equal(await readFile(`${CLOUD_ROOT}/jobs/state.json`, "utf8"), '{"count":1}\n');
    assert.equal(h.blobs.size, 1, "JSON publication uses database only");
    await assert.rejects(store.stat(`${CLOUD_ROOT}/jobs/state.json.abc.tmp`), { code: "ENOENT" });
    await store.copyFile(`${CLOUD_ROOT}/jobs/image.png`, `${CLOUD_ROOT}/jobs/nested/image.png`);
    await store.rename(`${CLOUD_ROOT}/jobs/nested`, `${CLOUD_ROOT}/renamed`);
    assert.deepEqual(await store.readFile(`${CLOUD_ROOT}/renamed/image.png`), bytes);
    const entries = await store.readdir(CLOUD_ROOT, { withFileTypes: true });
    assert.deepEqual(entries.map((entry) => [entry.name, entry.isDirectory()]), [["jobs", true], ["renamed", true]]);
    await store.rm(`${CLOUD_ROOT}/jobs`, { recursive: true });
    assert.deepEqual(await store.readFile(`${CLOUD_ROOT}/renamed/image.png`), bytes);
    assert.equal(h.blobs.size, 1, "unlink does not race with surviving links or readers");
  }));
  assert.equal((await store.stat(`${CLOUD_ROOT}/renamed/image.png`)).size, 7);
  assert.ok(h.reads.every(({ options }) => options.access === "private" && options.useCache === true));
});

async function png(background) {
  const sharp = (await import("sharp")).default;
  return sharp({ create: { width: 8, height: 8, channels: 4, background } }).png().toBuffer();
}

test("hosted PNG publication writes only the exclusive destination and preserves it on replay or conflict", async (t) => {
  const h = await harness(t);
  const file = `${CLOUD_ROOT}/new.png`, bytes = await png("red");
  const queries = [], query = h.database.query;
  h.database.query = async (sql, values) => {
    const operation = sql.includes("wardrobe_fs_mutate") ? values[1] : "read";
    queries.push({ operation, values });
    return query(sql, values);
  };
  await assert.rejects(withStorage(h.store, () => publishImage(file, bytes)), { code: "ESTALE" });
  assert.equal(h.blobs.size, 0);
  await h.store.withLease(() => withStorage(h.store, async () => {
    queries.length = 0;
    await publishImage(file, bytes);
    assert.deepEqual(queries.map(q => q.operation), ["assert", "write"]);
    const write = JSON.parse(queries[1].values[2]);
    assert.equal(write.path, file);
    assert.equal(write.exclusive, true);
    assert.equal(h.blobs.size, 1);
    assert.deepEqual(h.blobs.get(write.blob), bytes);
    const identity = await h.store.imageIdentity(file);
    queries.length = 0;
    await publishImage(file, bytes);
    assert.deepEqual(queries.map(q => q.operation), ["assert", "write", "read", "read", "assert"]);
    await assert.rejects(publishImage(file, await png("blue")), { status: 409 });
    assert.equal(await h.store.imageIdentity(file), identity);
    assert.deepEqual(await h.store.readFile(file), bytes);
    assert.equal(h.blobs.size, 3, "unpublished uploads remain for normal collection");
    await assert.rejects(publishImage(`${CLOUD_ROOT}/missing/new.png`, bytes), { code: "ENOENT" });
    await assert.rejects(publishImage(`${file}/new.png`, bytes), { code: "ENOTDIR" });
    await h.store.mkdir(`${CLOUD_ROOT}/dir.png`);
    await assert.rejects(publishImage(`${CLOUD_ROOT}/dir.png`, bytes), { status: 409 });
    assert.deepEqual((await h.store.readdir(CLOUD_ROOT)).sort(), ["dir.png", "new.png"]);
    queries.length = 0;
    await publishImage(`${CLOUD_ROOT}/text.png`, Buffer.from("text fixture"));
    assert.deepEqual(queries.map(q => q.operation), ["write", "link", "rm"]);
    queries.length = 0;
    await withStorage({ ...h.store, createImageExclusive: undefined }, () => publishImage(file, bytes));
    assert.deepEqual(queries.map(q => q.operation), ["assert", "write", "link", "read", "read", "rm"]);
  }));
});

test("hosted PNG publication distinguishes upload failures from destination collisions and fences slow reads", async (t) => {
  const h = await harness(t);
  const file = `${CLOUD_ROOT}/saved.png`, bytes = await png("red");
  const expire = () => h.pg.query("UPDATE wardrobe_storage_lease SET expires_at = '-infinity' WHERE id = 1");
  const publish = (name = file) => withStorage(h.store, () => publishImage(name, bytes));
  const { put, get } = h.blob;
  await h.store.withLease(async () => {
    await publish();
    const collision = Object.assign(new Error("upload collision"), { code: "EEXIST" });
    h.blob.put = async () => { throw collision; };
    await assert.rejects(publish(), failure => failure === collision);
    assert.equal(h.reads.length, 0);
    h.blob.put = put;
    h.blob.get = async () => { throw new Error("unavailable image"); };
    await assert.rejects(publish(), /unavailable image/);
  });
  h.blob.get = async (...args) => { const result = await get(...args); await expire(); return result; };
  await assert.rejects(h.store.withLease(async () => {
    await assert.rejects(publish(), { code: "ESTALE" });
  }), { code: "ESTALE" });
  h.blob.put = async (...args) => { const result = await put(...args); await expire(); return result; };
  const stale = `${CLOUD_ROOT}/stale.png`;
  await assert.rejects(h.store.withLease(() => publish(stale)), { code: "ESTALE" });
  h.blob.put = async (...args) => {
    const result = await put(...args);
    await h.store.withoutLease(async () => {}, async () => {});
    return result;
  };
  await h.store.withLease(() => assert.rejects(publish(stale), { code: "ESTALE" }));
  await assert.rejects(h.store.stat(stale), { code: "ENOENT" });
});

test("accepted candidates share immutable originals and display variants with no upload", async (t) => {
  const h = await harness(t);
  const sharp = (await import('sharp')).default;
  const bytes = await sharp({ create: { width: 80, height: 80, channels: 4, background: 'red' } }).png().toBuffer();
  const candidate = `${CLOUD_ROOT}/outfit-jobs/candidate.png`, accepted = `${CLOUD_ROOT}/outfit-images/accepted.png`;
  await h.store.withLease(async () => {
    await h.store.mkdir(`${CLOUD_ROOT}/outfit-jobs`);
    await h.store.mkdir(`${CLOUD_ROOT}/outfit-images`);
    await h.store.writeFile(candidate, bytes);
  });
  const identity = await h.store.imageIdentity(candidate);
  assert.match(identity, /^blob-sha256:[a-f0-9]{64}$/);
  assert.equal(h.reads.length, 0, 'fresh identity lookup does not download a body');
  const variant = await h.store.displayImage(candidate, 320);
  const uploads = h.blobs.size;
  await assert.rejects(withStorage(h.store, () => publishCandidateImage(candidate, accepted, bytes)), { code: 'ESTALE' });
  await h.store.withLease(() => withStorage(h.store, async () => {
    await publishCandidateImage(candidate, accepted, bytes);
    await publishCandidateImage(candidate, accepted, bytes);
    assert.equal(h.blobs.size, uploads, 'first publication and recovery upload nothing');
    assert.equal(await h.store.imageIdentity(accepted), identity);
    await assert.rejects(publishCandidateImage(candidate, accepted, Buffer.from('conflicting bytes')), { status: 409 });
    await h.store.rm(candidate);
  }));
  const cold = h.other(), reads = h.reads.length;
  const saved = await cold.displayImage(accepted, 320);
  assert.equal(saved.etag, variant.etag);
  assert.deepEqual(saved.bytes, variant.bytes);
  assert.equal(h.reads.length - reads, 1, 'cold accepted display downloads only existing derivative');
  assert.equal(h.blobs.size, uploads, 'accepted display creates no duplicate variant');
  await assert.rejects(cold.imageIdentity(candidate), { code: 'ENOENT' });
  await h.store.withLease(() => h.store.writeFile(accepted, Buffer.from('replacement')));
  assert.notEqual(await cold.imageIdentity(accepted), identity, 'replacement is observed without a warm identity cache');
});

test("cloud fs rejects path escape, missing parents, type collisions, and exclusive overwrites", async (t) => {
  const { store } = await harness(t);
  for (const value of ["relative.json", "/etc/passwd", "/wardrobe-data-other/a", `${CLOUD_ROOT}/../secret`, `${CLOUD_ROOT}/a/../../wardrobe-data/x`, `${CLOUD_ROOT}/a\0b`]) {
    await assert.rejects(store.readFile(value), { code: "EACCES" });
  }
  await assert.rejects(store.writeFile(`${CLOUD_ROOT}/no-lease.json`, "{}"), { code: "ESTALE" });
  await store.withLease(async () => {
    await assert.rejects(store.writeFile(`${CLOUD_ROOT}/missing/child.json`, "{}"), { code: "ENOENT" });
    await store.mkdir(`${CLOUD_ROOT}/a`);
    await assert.rejects(store.mkdir(`${CLOUD_ROOT}/a`), { code: "EEXIST" });
    await store.writeFile(`${CLOUD_ROOT}/a/state.json`, "{}");
    await assert.rejects(store.writeFile(`${CLOUD_ROOT}/a/state.json`, "changed", { flag: "wx" }), { code: "EEXIST" });
    assert.equal(await store.readFile(`${CLOUD_ROOT}/a/state.json`, "utf8"), "{}");
    await assert.rejects(store.link(`${CLOUD_ROOT}/a/state.json`, `${CLOUD_ROOT}/a/state.json`), { code: "EEXIST" });
    await assert.rejects(store.copyFile(`${CLOUD_ROOT}/a/state.json`, `${CLOUD_ROOT}/a/state.json`, 1), { code: "EEXIST" });
    await assert.rejects(store.mkdir(`${CLOUD_ROOT}/a/state.json/child`, { recursive: true }), { code: "ENOTDIR" });
    await assert.rejects(store.rm(`${CLOUD_ROOT}/a`), { code: "EISDIR" });
    await assert.rejects(store.rename(`${CLOUD_ROOT}/a`, `${CLOUD_ROOT}/a/nested`), { code: "EINVAL" });
    await assert.rejects(store.rename(`${CLOUD_ROOT}/a/state.json`, "/escape"), { code: "EACCES" });
    await assert.rejects(store.rm(CLOUD_ROOT, { recursive: true }), { code: "EPERM" });
    await store.rm(`${CLOUD_ROOT}/missing`, { force: true });
    await assert.rejects(store.readFile(`${CLOUD_ROOT}/a`), { code: "EISDIR" });
  });
});

test("the database lease excludes other stores and expired owners cannot overwrite a new owner", async (t) => {
  const h = await harness(t);
  const second = h.other();
  await assert.rejects(h.store.withLease(async () => {
    await h.store.writeFile(`${CLOUD_ROOT}/state.json`, '"first"');
    await assert.rejects(second.withLease(() => second.writeFile(`${CLOUD_ROOT}/state.json`, '"competing"')), { code: "EBUSY" });
    await h.pg.query("UPDATE wardrobe_storage_lease SET expires_at = clock_timestamp() - interval '1 second' WHERE id = 1");
    await second.withLease(async () => {
      await second.writeFile(`${CLOUD_ROOT}/state.json`, '"second"');
      // The old owner's continuation carries its own AsyncLocalStorage lease.
      await assert.rejects(h.store.writeFile(`${CLOUD_ROOT}/state.json`, '"stale"'), { code: "ESTALE" });
    });
    await assert.rejects(h.store.writeFile(`${CLOUD_ROOT}/state.json`, '"stale"'), { code: "ESTALE" });
  }), { code: "ESTALE" });
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/state.json`, "utf8"), '"second"');
  await second.withLease(() => second.writeFile(`${CLOUD_ROOT}/after.json`, "{}"));
});

test("an expired lease during Blob upload cannot publish stale image metadata", async (t) => {
  const h = await harness(t);
  const second = h.other();
  const originalPut = h.blob.put;
  h.blob.put = async (...args) => {
    const uploaded = await originalPut(...args);
    await h.pg.query("UPDATE wardrobe_storage_lease SET expires_at = clock_timestamp() - interval '1 second' WHERE id = 1");
    await second.withLease(() => second.writeFile(`${CLOUD_ROOT}/result.json`, '"winner"'));
    return uploaded;
  };
  await assert.rejects(h.store.withLease(() => h.store.writeFile(`${CLOUD_ROOT}/stale.png`, Buffer.from([0, 255, 137]))), { code: "ESTALE" });
  await assert.rejects(h.store.stat(`${CLOUD_ROOT}/stale.png`), { code: "ENOENT" });
  assert.equal(await second.readFile(`${CLOUD_ROOT}/result.json`, "utf8"), '"winner"');
  assert.equal(h.blobs.size, 1, "unpublished upload is retained for later safe garbage collection");
});

test("concurrent exclusive publications produce one winner and preserve its bytes", async (t) => {
  const { store } = await harness(t);
  await store.withLease(async () => {
    const results = await Promise.allSettled([
      store.writeFile(`${CLOUD_ROOT}/unique.json`, '"one"', { flag: "wx" }),
      store.writeFile(`${CLOUD_ROOT}/unique.json`, '"two"', { flag: "wx" }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.find((result) => result.status === "rejected").reason.code, "EEXIST");
    const winner = results.findIndex((result) => result.status === "fulfilled");
    assert.equal(await store.readFile(`${CLOUD_ROOT}/unique.json`, "utf8"), ['"one"', '"two"'][winner]);
  });
});


test("literal prefix paths and dot directories cannot delete neighboring data", async (t) => {
  const { store } = await harness(t);
  await store.withLease(async () => {
    await store.mkdir(`${CLOUD_ROOT}/.tasks`);
    await store.writeFile(`${CLOUD_ROOT}/.tasks/queued.json`, "{}");
    await store.mkdir(`${CLOUD_ROOT}/a_%`);
    await store.mkdir(`${CLOUD_ROOT}/a_%-sibling`);
    await store.writeFile(`${CLOUD_ROOT}/a_%/state.json`, "{}");
    await store.writeFile(`${CLOUD_ROOT}/a_%-sibling/keep.json`, "{}");
    assert.deepEqual(await store.readdir(`${CLOUD_ROOT}/a_%`), ["state.json"]);
    await store.rm(`${CLOUD_ROOT}/a_%`, { recursive: true });
    assert.equal(await store.readFile(`${CLOUD_ROOT}/a_%-sibling/keep.json`, "utf8"), "{}");
    assert.ok((await store.readdir(CLOUD_ROOT)).includes(".tasks"));
    const original = Buffer.from([239, 187, 191, 123, 125]);
    await store.writeFile(`${CLOUD_ROOT}/bom.json`, original);
    assert.deepEqual(await store.readFile(`${CLOUD_ROOT}/bom.json`), original, "binary storage preserves a UTF8 BOM exactly");
  });
});

test("failed directory rename leaves both trees intact", async (t) => {
  const { store } = await harness(t);
  await store.withLease(async () => {
    for (const dir of ["source", "destination"]) {
      await store.mkdir(`${CLOUD_ROOT}/${dir}`);
      await store.writeFile(`${CLOUD_ROOT}/${dir}/state.json`, JSON.stringify(dir));
    }
    await assert.rejects(store.rename(`${CLOUD_ROOT}/source`, `${CLOUD_ROOT}/destination`), { code: "ENOTEMPTY" });
    assert.equal(await store.readFile(`${CLOUD_ROOT}/source/state.json`, "utf8"), '"source"');
    assert.equal(await store.readFile(`${CLOUD_ROOT}/destination/state.json`, "utf8"), '"destination"');
  });
});

test("interactive acquisition waits for finalization and runs its mutation exactly once", async (t) => {
  const h = await harness(t);
  let published, release;
  const visible = new Promise((resolve) => { published = resolve; });
  const finalize = new Promise((resolve) => { release = resolve; });
  const worker = h.store.withLease(async () => {
    await h.store.writeFile(`${CLOUD_ROOT}/stage.json`, '"review"');
    published();
    await finalize;
  });
  await visible;
  const next = h.other();
  let callbacks = 0;
  const action = next.withLease(async () => {
    callbacks++;
    assert.equal(await next.readFile(`${CLOUD_ROOT}/stage.json`, "utf8"), '"review"');
    await next.writeFile(`${CLOUD_ROOT}/stage.json`, '"modeled-queued"');
  }, { waitMs: 2_000 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(callbacks, 0, "visible result does not bypass the finishing worker's lease");
  } finally { release(); }
  await Promise.all([worker, action]);
  assert.equal(callbacks, 1);
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/stage.json`, "utf8"), '"modeled-queued"');
});

test("busy acquisition has a bounded wait and never starts the action", async (t) => {
  const h = await harness(t);
  await h.store.withLease(async () => {
    let callbacks = 0;
    const start = performance.now();
    await assert.rejects(h.other().withLease(() => { callbacks++; }, { waitMs: 40 }), { code: "EBUSY", status: 409 });
    assert.ok(performance.now() - start < 1_000);
    assert.equal(callbacks, 0);
    await h.store.assertLease();
  });
});

test("abandoned waiting actions are cancelled without modifying or stealing ownership", async (t) => {
  const h = await harness(t);
  let callbacks = 0;
  const controller = new AbortController();
  await h.store.withLease(async () => {
    const waiting = h.other().withLease(() => { callbacks++; }, { waitMs: 2_000, signal: controller.signal });
    const rejected = assert.rejects(waiting, { name: "AbortError" });
    controller.abort();
    await rejected;
    await h.store.assertLease();
  });
  assert.equal(callbacks, 0);
  await assert.rejects(h.other().withLease(() => { callbacks++; }, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(callbacks, 0);
});

test("cancellation during acquisition releases the newly acquired lease before any action", async (t) => {
  const h = await harness(t);
  const controller = new AbortController();
  const store = createCloudStore({ blob: h.blob, database: { ...h.database,
    async query(sql, values) {
      const rows = await h.database.query(sql, values);
      if (sql.includes("RETURNING token") && rows.length) controller.abort();
      return rows;
    },
  } });
  await assert.rejects(store.withLease(() => assert.fail("An abandoned action must not run"), { waitMs: 2_000, signal: controller.signal }), { name: "AbortError" });
  await h.other().withLease(async () => {});
});

test("a callback failure after acquiring ownership never replays the action", async (t) => {
  const h = await harness(t);
  let callbacks = 0;
  await assert.rejects(h.store.withLease(async () => {
    callbacks++;
    await h.store.writeFile(`${CLOUD_ROOT}/committed.json`, "true");
    throw Object.assign(new Error("failure after side effect"), { code: "EBUSY" });
  }, { waitMs: 2_000 }), /failure after side effect/);
  assert.equal(callbacks, 1);
  assert.equal(await h.store.readFile(`${CLOUD_ROOT}/committed.json`, "utf8"), "true");
  await h.other().withLease(async () => {});
});

test("warm original reads deduplicate by immutable URL while replacement, deletion and backup verification stay fresh", async t => {
  const h = await harness(t), file = `${CLOUD_ROOT}/image.png`, alias = `${CLOUD_ROOT}/alias.png`;
  const original = Buffer.from([0,1,2,3]);
  await h.store.withLease(async()=>{await h.store.writeFile(file,original);await h.store.link(file,alias)});
  const [a,b] = await Promise.all([h.store.readFile(file),h.store.readFile(alias)]);
  assert.equal(h.reads.length,1);assert.equal(h.reads[0].options.useCache,true);
  a.fill(9);assert.deepEqual(b,original);assert.deepEqual(await h.store.readFile(file),original);
  const url = h.reads[0].url;
  await h.store.withLease(()=>h.store.readBackupBlob(url));
  assert.equal(h.reads.length,2);assert.equal(h.reads[1].options.useCache,false,'verification must bypass all caches');
  const replacement=Buffer.from([0,5,6,7]);
  await h.store.withLease(()=>h.store.writeFile(file,replacement));
  assert.deepEqual(await h.store.readFile(file),replacement);
  assert.deepEqual(await h.store.readFile(alias),original,'a surviving link retains its own immutable identity');
  await h.store.withLease(()=>h.store.rm(file));await assert.rejects(h.store.readFile(file),{code:'ENOENT'});
});


test("generation telemetry survives cloud store instances and stays in metadata storage", async t => {
  const h = await harness(t);
  await h.store.withLease(() => withStorage(h.store, async () => {
    const attempt = generationAttempt(CLOUD_ROOT, { episodeId: "test", generationType: "garment_modeled", attemptNumber: 1, pipelineAttempt: 1, garments: [] });
    await attempt.start({ model: "test-model", baseUrl: "https://provider.invalid", prompt: "Private prompt" });
    attempt.observe({ status: 400 }, { error: { code: "moderation_blocked" } });
    await attempt.finish(false);
  }));
  const records = await withStorage(h.other(), () => readTelemetry(CLOUD_ROOT));
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, "refused");
  assert.equal(h.blobs.size, 0);
});

test('garment availability batches persist through the cloud store and conflict across clients', async t => {
  const h = await harness(t);
  const { readLibrary, publicLibraryItem, setLibraryAvailability } = await import('./wardrobe-library.mjs');
  const file = `${CLOUD_ROOT}/library.json`;
  await h.store.withLease(() => h.store.writeFile(file, JSON.stringify([{ id: 'top', name: 'Top', part: 'upperbody', image: '/top.png', custom: { keep: true } }, { id: 'bottom', name: 'Bottom', part: 'lowerbody', image: '/bottom.png' }])));
  const original = await withStorage(h.store, async () => (await readLibrary(file)).map(publicLibraryItem));
  const payload = { availability: 'laundry', items: original.map(({ id, revision }) => ({ id, revision })) };
  await h.store.withLease(() => withStorage(h.store, () => setLibraryAvailability(file, payload)));
  const other = h.other();
  const fresh = await withStorage(other, async () => (await readLibrary(file)).map(publicLibraryItem));
  assert.deepEqual(fresh.map(item => [item.id, item.availability]), [['top', 'laundry'], ['bottom', 'laundry']]);
  assert.deepEqual(fresh[0].custom, { keep: true });
  await assert.rejects(other.withLease(() => withStorage(other, () => setLibraryAvailability(file, payload))), error => error.status === 409);
  await other.withLease(() => withStorage(other, () => setLibraryAvailability(file, { availability: 'ready', items: fresh.map(({ id, revision }) => ({ id, revision })) })));
  const returned = await withStorage(h.store, () => readLibrary(file));
  assert.deepEqual(returned.map(item => [item.id, item.availability]), [['top', 'ready'], ['bottom', 'ready']]);
});

test('plans, outfit confirmation, direct wear and worn-look saves persist across independent hosted clients under writer leases', async t => {
  const h = await harness(t);
  const { wardrobeOutfitApi } = await import('./outfit-api.mjs');
  const { Readable } = await import('node:stream');
  const { planningDays } = await import('../shared/outfit-plans.mjs');
  const [today, tomorrow] = planningDays();
  await h.store.withLease(async () => {
    await h.store.writeFile(`${CLOUD_ROOT}/library.json`, JSON.stringify([{ id: 'top', name: 'Top', part: 'upperbody', image: '/api/import/library/top.png' }, { id: 'bottom', name: 'Bottom', part: 'lowerbody', image: '/api/import/library/bottom.png' }]));
    await h.store.writeFile(`${CLOUD_ROOT}/outfits.json`, JSON.stringify({ version: 1, custom: 'keep', outfits: [{ id: 'look', name: 'Look', occasion: ['casual'], garmentIds: ['top'], status: 'accepted', image: 'outfit-images/look.png' }] }));
  });
  const sharp = (await import('sharp')).default;
  const cutout = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#668899' } }).png().toBuffer();
  await h.store.withLease(async () => {
    await h.store.mkdir(`${CLOUD_ROOT}/imported`, { recursive: true });
    await h.store.writeFile(`${CLOUD_ROOT}/imported/top.png`, cutout);
    await h.store.writeFile(`${CLOUD_ROOT}/imported/bottom.png`, cutout);
  });
  const call = async (store, method, url, body, status = 200) => {
    const serve = () => withStorage(store, async () => {
      const plugin = wardrobeOutfitApi({ serverless: true, readOnly: method === 'GET', env: { WARDROBE_DATA_DIR: CLOUD_ROOT }, fetch: () => { throw new Error('No provider calls expected'); } });
      try {
        await plugin.configResolved({ root: '/tmp' });
        let handler;
        plugin.configureServer({ middlewares: { use(value) { handler = value; } } });
        const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
        Object.assign(req, { method, url, headers: { host: 'localhost:5173' } });
        let result;
        const res = { statusCode: 200, setHeader() {}, end(value) { result = JSON.parse(value); } };
        await handler(req, res, () => assert.fail('Unexpected route'));
        assert.equal(res.statusCode, status, JSON.stringify(result));
        return result;
      } finally { await plugin.closeBundle(); }
    });
    return method === 'GET' ? serve() : store.withLease(serve);
  };
  const payload = { date: tomorrow, outfitId: 'look', revision: 'initial', timezoneOffset: new Date().getTimezoneOffset() };
  const saved = await call(h.store, 'POST', '/api/outfits/plans', payload);
  const other = h.other();
  assert.deepEqual((await call(other, 'GET', '/api/outfits')).plans, saved.plans);
  await call(other, 'POST', '/api/outfits/plans', payload, 409);
  const moved = await call(other, 'POST', '/api/outfits/plans', { ...payload, date: today, fromDate: tomorrow, revision: saved.plansRevision });
  await call(h.store, 'POST', '/api/outfits/look/wears', { date: today, planDate: today, plansRevision: moved.plansRevision });
  const result = await call(other, 'GET', '/api/outfits');
  assert.deepEqual(result.plans, [{ date: today, outfitId: 'look' }]);
  assert.equal(result.outfits[0].wearHistory.length, 1);
  assert.equal(JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/outfits.json`, 'utf8')).custom, 'keep');
  // Direct garment entries share the same metadata, without confirming plans or
  // adding another outfit wear. Exercise new serverless instances for every call.
  const direct = { requestId: crypto.randomUUID(), date: today, garmentIds: ['top', 'bottom'], timezoneOffset: new Date().getTimezoneOffset() };
  const logged = await call(other, 'POST', '/api/outfits/garment-wears', direct);
  assert.deepEqual((await call(h.store, 'GET', '/api/outfits')).garmentWears, logged.garmentWears);
  assert.deepEqual(await call(h.store, 'POST', '/api/outfits/garment-wears', direct), logged);
  const { publicLibraryItem } = await import('./wardrobe-library.mjs');
  const library = JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/library.json`, 'utf8'));
  const save = { requestId: crypto.randomUUID(), name: 'Worn together', occasion: 'work', garmentIds: direct.garmentIds,
    expectedPieces: library.map(item => ({ id: item.id, revision: publicLibraryItem(item).revision })) };
  const savedLook = await call(other, 'POST', `/api/outfits/garment-wears/${direct.requestId}/look`, save);
  assert.equal(savedLook.created, true);
  assert.deepEqual(await call(h.store, 'POST', `/api/outfits/garment-wears/${direct.requestId}/look`, save), savedLook);
  const bytes = await h.other().readFile(`${CLOUD_ROOT}/outfit-images/${savedLook.outfit.image.split('/').at(-1)}`);
  assert.equal((await sharp(bytes).metadata()).width, 1024);
  await call(other, 'POST', `/api/outfits/garment-wears/${direct.requestId}/remove`, {});
  await call(h.store, 'POST', '/api/outfits/garment-wears', direct, 409);
  const undone = await call(other, 'GET', '/api/outfits');
  assert.deepEqual(undone.garmentWears, []);
  const { imageVersions, ...listed } = undone.outfits.find(outfit => outfit.id === savedLook.outfit.id);
  assert.deepEqual(listed, savedLook.outfit);
  assert.match(imageVersions.image, /^[a-f0-9]{20}$/, 'the list names the saved look\'s current image version');
  assert.deepEqual(await call(h.store, 'POST', `/api/outfits/garment-wears/${direct.requestId}/look`, save), savedLook);
  assert.deepEqual(undone.plans, result.plans);
  assert.deepEqual(undone.outfits[0].wearHistory, result.outfits[0].wearHistory);
  assert.equal(JSON.parse(await h.store.readFile(`${CLOUD_ROOT}/outfits.json`, 'utf8')).custom, 'keep');
});

test("a pending Blob upload started under an old lease token cannot publish after withoutLease reacquires a new token", async (t) => {
  const h = await harness(t);
  const target = `${CLOUD_ROOT}/fenced.png`;
  const oldBytes = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
  const otherBytes = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6]);
  let putStarted, releasePut;
  const started = new Promise((resolve) => { putStarted = resolve; });
  const gate = new Promise((resolve) => { releasePut = resolve; });
  const originalPut = h.blob.put;
  let pausedOnce = false;
  h.blob.put = async (...args) => {
    const uploaded = await originalPut(...args);
    if (!pausedOnce) {
      pausedOnce = true;
      putStarted();
      await gate;
    }
    return uploaded;
  };
  await h.store.withLease(async () => {
    const staleUpload = h.store.writeFile(target, oldBytes);
    await started;
    await h.store.withoutLease(async () => {
      const other = h.other();
      await other.withLease(() => other.writeFile(target, otherBytes));
    }, async () => {});
    releasePut();
    await assert.rejects(staleUpload, { code: "ESTALE" });
  });
  assert.deepEqual(await h.store.readFile(target), otherBytes, "intervening owner's file is preserved");
});

test("withoutLease preserves falsy rejection reasons, undefined success and validator failures", async (t) => {
  const h = await harness(t);
  for (const reason of [null, false, 0, "", undefined]) {
    await h.store.withLease(async () => {
      let caught = Symbol("not-thrown");
      try {
        await h.store.withoutLease(() => Promise.reject(reason), async () => {});
      } catch (error) {
        caught = error;
      }
      assert.equal(Object.is(caught, reason), true, `expected exact rejection ${String(reason)}`);
    });
  }
  await h.store.withLease(async () => {
    const result = await h.store.withoutLease(async () => undefined, async () => {});
    assert.equal(result, undefined);
  });
  await assert.rejects(h.store.withLease(async () => {
    await assert.rejects(
      h.store.withoutLease(async () => "ok", async () => { throw Object.assign(new Error("stale revision"), { status: 409 }); }),
      { status: 409 },
    );
    await assert.rejects(h.store.writeFile(`${CLOUD_ROOT}/after-invalid.json`, "{}"), { code: "ESTALE" });
  }), { code: "ESTALE" });
});

import assert from "node:assert/strict";
import test from "node:test";
import { CLOUD_ROOT, createCloudStore } from "./cloud-store.mjs";
import { wardrobeOutfitApi } from "./outfit-api.mjs";
import { withStorage } from "./storage-fs.mjs";
import { testBlob, testDatabase } from "./test-helpers/cloud-fixtures.mjs";

const file = `${CLOUD_ROOT}/outfits.json`;
const empty = { version: 1, outfits: [] };

async function harness(t) {
  let queries = 0, lookups = 0;
  const { database } = testDatabase(t, (_, values) => {
    queries++;
    if (values.includes(file)) lookups++;
  });
  const { blob, blobs, reads } = testBlob();
  const store = createCloudStore({ database, blob });
  await store.initialize();

  async function start(label, readOnly = false) {
    const plugin = wardrobeOutfitApi({ serverless: true, readOnly, env: { WARDROBE_DATA_DIR: CLOUD_ROOT },
      fetch: () => assert.fail("startup must not contact a provider") });
    const configure = async () => {
      queries = lookups = 0;
      try { await withStorage(store, () => plugin.configResolved({ root: "/unused" })); }
      finally { t.diagnostic(`${label}: startup queries=${queries}, manifest lookups=${lookups}`); }
      return lookups;
    };
    try { return await (readOnly ? configure() : store.withLease(configure)); }
    finally { await plugin.closeBundle(); }
  }
  return { store, blobs, reads, start, write: bytes => store.withLease(() => store.writeFile(file, bytes)) };
}

test("hosted startup checks for a missing manifest but reads an existing collection only once", async t => {
  const { store, start, write } = await harness(t);
  assert.equal(await start("creation"), 2);
  assert.deepEqual(JSON.parse(await store.readFile(file, "utf8")), empty);
  const second = await start("existing empty");
  const saved = JSON.stringify({ version: 1, outfits: [{ id: "look", name: "Look", garmentIds: ["top"],
    occasion: [], status: "accepted", image: "outfit-images/look.png" }], custom: "preserve" });
  await write(saved);
  const populated = await start("populated");
  assert.equal(await start("read-only", true), 0);
  assert.equal(await store.readFile(file, "utf8"), saved);
  assert.equal(second, 1);
  assert.equal(populated, 1);
});

test("a missing Blob cannot cause hosted startup to overwrite a present manifest row", async t => {
  const { store, start, write, blobs, reads } = await harness(t);
  // Non-UTF8 bytes force Blob storage even for a .json path.
  await write(Buffer.from([0xff]));
  const [[url, original]] = blobs;
  blobs.clear();
  assert.equal(await start("missing Blob"), 2);
  assert.equal(reads[0].url, url);
  blobs.set(url, original);
  assert.deepEqual(await store.readFile(file), original);
});

test("hosted startup rejects orphaned data and invalid manifests without replacing them", async t => {
  const { store, start, write } = await harness(t);
  await store.withLease(() => store.mkdir(`${CLOUD_ROOT}/outfit-jobs/orphan`, { recursive: true }));
  await assert.rejects(start("orphan"), { status: 503, message: /manifest is missing/ });
  await assert.rejects(store.readFile(file), { code: "ENOENT" });
  for (const [label, contents, message] of [
    ["corrupt", "{broken", /could not be parsed/],
    ["future schema", JSON.stringify({ version: 2, outfits: [] }), /Unsupported collection version/],
    ["invalid outfit", JSON.stringify({ version: 1, outfits: [null] }), /outfits\[0\]/],
  ]) {
    await write(contents);
    await assert.rejects(start(label), { status: 503, message });
    assert.equal(await store.readFile(file, "utf8"), contents);
  }
});

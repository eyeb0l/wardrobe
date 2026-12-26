import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import sharp from "sharp";
import { saveOutfitCollection } from "./save-outfit-collection.mjs";
import { acquireOutfitStoreLock } from "./outfit-store-lock.mjs";

const execFileAsync = promisify(execFile);
// Each look gets its own top-and-bottom pair unless a test asks for a clash.
const bottoms = { "old-look": "bottom-1", "new-look": "bottom-2" };
const outfit = (id, garmentIds = ["top-1", bottoms[id] || "bottom-3"]) => ({ id, name: `Look ${id}`, occasion: ["casual"], garmentIds, reason: "Balanced colors", setting: "Stone courtyard", status: "accepted", image: `outfit-images/${id}.png`, modelReferenceId: "default" });
const library = [["top-1", "upperbody"], ["top-2", "upperbody"], ["dress-1", "dresses"], ["bottom-1", "lowerbody"], ["bottom-2", "lowerbody"], ["bottom-3", "lowerbody"], ["jacket-1", "wholebody_up"], ["hidden-top", "upperbody", { hidden: true }], ["deleted-top", "upperbody", { deleted: true }]]
  .map(([id, part, flags]) => ({ id, name: id, part, image: `/api/import/library/${id}.png`, ...(flags || {}) }));
async function fixture(t, { existing = true } = {}) {
  const root = await fs.realpath(await mkdtemp(path.join(os.tmpdir(), "wardrobe-save-collection-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const stage = path.join(root, "stage");
  await mkdir(path.join(dataDir, "outfit-images"), { recursive: true });
  await mkdir(path.join(stage, "outfit-images"), { recursive: true });
  const image = (color = "#aa9988") => sharp({ create: { width: 40, height: 40, channels: 4, background: color } }).png().toBuffer();
  const bytes = await image();
  const first = { ...outfit("old-look"), futureMetadata: { rating: 3 } };
  const manifest = { version: 1, futureCollectionField: { keep: true }, outfits: existing ? [first] : [] };
  await writeFile(path.join(dataDir, "outfits.json"), JSON.stringify(manifest));
  await writeFile(path.join(dataDir, "library.json"), JSON.stringify(library));
  if (existing) await writeFile(path.join(dataDir, first.image), bytes);
  const stagedManifestPath = path.join(stage, "outfits.json");
  async function staging(items = [outfit("new-look")], content = bytes) {
    for (const item of items) await writeFile(path.join(stage, item.image), content);
    await writeFile(stagedManifestPath, JSON.stringify({ version: 1, outfits: items }));
  }
  await staging();
  return { root, dataDir, stage, stagedManifestPath, manifest, first, bytes, image, staging,
    save: (options = {}) => saveOutfitCollection({ dataDir, stagedManifestPath, ...options }),
    read: async () => JSON.parse(await readFile(path.join(dataDir, "outfits.json"), "utf8")),
  };
}

test("staged saves append, preserve unknown fields, and are idempotent", async (t) => {
  const h = await fixture(t);
  const result = await h.save();
  assert.equal(result.added, 1);
  assert.equal(result.total, 2);
  const saved = await h.read();
  assert.deepEqual(saved.outfits[0], h.first);
  assert.deepEqual(saved.futureCollectionField, { keep: true });
  assert.match(saved.outfits[1].image, /^\/api\/outfits\/images\/new-look-[a-f0-9]{64}\.png$/);
  const originalManifest = await readFile(path.join(h.dataDir, "outfits.json"), "utf8");
  const rerun = await h.save();
  assert.equal(rerun.added, 0);
  assert.equal(rerun.existing, 1);
  assert.equal(await readFile(path.join(h.dataDir, "outfits.json"), "utf8"), originalManifest);
  assert.equal((await readdir(path.join(h.dataDir, "outfit-images"))).length, 2);
});

test("conflicting IDs fail before writing any candidate images", async (t) => {
  const h = await fixture(t);
  await h.staging([outfit("new-look"), { ...outfit("old-look"), name: "Changed" }]);
  await assert.rejects(h.save(), { status: 409 });
  assert.deepEqual(await h.read(), h.manifest);
  assert.deepEqual(await readdir(path.join(h.dataDir, "outfit-images")), ["old-look.png"]);
  await h.staging([outfit("old-look")], await h.image("red"));
  await assert.rejects(h.save(), { status: 409 });
  assert.deepEqual(await readFile(path.join(h.dataDir, h.first.image)), h.bytes);
});

test("an existing identical legacy record retains its metadata and filename", async (t) => {
  const h = await fixture(t);
  await h.staging([outfit("old-look")]);
  const result = await h.save();
  assert.equal(result.existing, 1);
  assert.deepEqual(await h.read(), h.manifest);
});

test("immutable filename collisions never replace stored images", async (t) => {
  const h = await fixture(t);
  const filename = `new-look-${createHash("sha256").update(h.bytes).digest("hex")}.png`;
  const other = await h.image("red");
  await writeFile(path.join(h.dataDir, "outfit-images", filename), other);
  await assert.rejects(h.save(), { status: 409 });
  assert.deepEqual(await readFile(path.join(h.dataDir, "outfit-images", filename)), other);
  assert.deepEqual(await h.read(), h.manifest);
});

test("failed manifest save can be retried with a regenerated image", async (t) => {
  const h = await fixture(t);
  const rename = fs.rename;
  fs.rename = async (source, destination) => {
    if (destination === path.join(h.dataDir, "outfits.json")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return rename(source, destination);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(h.save(), /disk full/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.deepEqual(await h.read(), h.manifest);
  await h.staging([outfit("new-look")], await h.image("red"));
  assert.equal((await h.save()).added, 1);
  assert.equal((await h.read()).outfits.length, 2);
});

test("brand-new stores retain a retryable manifest after a partial commit", async (t) => {
  const h = await fixture(t, { existing: false });
  await rm(path.join(h.dataDir, "outfits.json"));
  const rename = fs.rename;
  let writes = 0;
  fs.rename = async (source, destination) => {
    if (destination === path.join(h.dataDir, "outfits.json") && ++writes === 2) throw new Error("interrupted final save");
    return rename(source, destination);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(h.save(), /interrupted final save/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.deepEqual(await h.read(), { version: 1, outfits: [] });
  assert.equal((await h.save()).added, 1);
});

test("staging symlink escapes and live writer ownership are rejected", async (t) => {
  const h = await fixture(t);
  const release = await acquireOutfitStoreLock(h.dataDir);
  await assert.rejects(h.save(), { status: 503 });
  await release();
  const source = path.join(h.stage, "outfit-images", "new-look.png");
  await rm(source);
  await symlink(path.join(h.dataDir, h.first.image), source);
  await assert.rejects(h.save(), /outside its staging directory/);
  assert.deepEqual(await h.read(), h.manifest);
});

test("CLI honors WARDROBE_DATA_DIR without touching repository data", async (t) => {
  const h = await fixture(t);
  const script = new URL("./save-outfit-collection.mjs", import.meta.url);
  const env = { ...process.env, WARDROBE_DATA_DIR: h.dataDir };
  await assert.rejects(execFileAsync(process.execPath, [script.pathname, h.stagedManifestPath], { env }), /Select --target cloud or --target local explicitly/);
  const { stdout } = await execFileAsync(process.execPath, [script.pathname, h.stagedManifestPath, "--target", "local"], { env });
  assert.equal(JSON.parse(stdout).added, 1);
  assert.equal((await h.read()).outfits.length, 2);
});

test("outfits need one top and one bottom from visible wardrobe pieces", async (t) => {
  const h = await fixture(t);
  for (const [garmentIds, message] of [
    [["top-1", "top-2"], /exactly one top and bottom/],
    [["top-1"], /distinct local garment IDs/],
    [["top-1", "bottom-2", "jacket-1", "jacket-1"], /Invalid outfits\[0\]\.garmentIds/],
    [["hidden-top", "bottom-2"], /is hidden/],
    [["top-1", "missing"], /no longer in the live wardrobe/],
    [["top-1", "bottom-2", "dress-1"], /cannot be used in outfits \(such as a dress\)/],
  ]) {
    await h.staging([outfit("new-look", garmentIds)]);
    await assert.rejects(h.save(), message);
  }
  assert.deepEqual(await h.read(), h.manifest);
});

test("a new look needs a top-and-bottom pair no accepted look or earlier staged look uses", async (t) => {
  const h = await fixture(t);
  await h.staging([outfit("new-look", ["top-1", "bottom-1", "jacket-1"])]);
  await assert.rejects(h.save(), /repeats a top-and-bottom pair/);
  await h.staging([outfit("new-look"), outfit("third-look", ["bottom-2", "top-1"])]);
  await assert.rejects(h.save(), /repeats a top-and-bottom pair/);
  assert.deepEqual(await h.read(), h.manifest);
  // A removed look frees its pair, but its ID stays reserved.
  const removed = { ...h.manifest, outfits: [{ ...h.first, status: "removed", removedAt: new Date().toISOString() }] };
  await writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify(removed));
  await h.staging([outfit("new-look", ["top-1", "bottom-1"])]);
  assert.equal((await h.save()).added, 1);
  await h.staging([outfit("old-look", ["top-2", "bottom-3"])]);
  await assert.rejects(h.save({ planOnly: true }), /already used in the collection \(including removed looks\): old-look/);
});

test("staged IDs, image names and references follow the collection's conventions", async (t) => {
  const h = await fixture(t);
  for (const [record, message] of [
    [{ ...outfit("new-look"), id: "New_Look", image: "outfit-images/New_Look.png" }, /Invalid outfits\[0\]\.id/],
    [{ ...outfit("new-look"), id: "new--look", image: "outfit-images/new--look.png" }, /lowercase words joined by single hyphens/],
    [{ ...outfit("new-look"), image: "outfit-images/other.png" }, /image path outfit-images\/new-look\.png/],
    [{ ...outfit("new-look"), modelReferenceId: undefined }, /modelReferenceId/],
    [{ ...outfit("new-look"), modelReferenceId: "reference-2" }, /modelReferenceId/],
  ]) {
    await writeFile(path.join(h.stage, record.image), h.bytes);
    await writeFile(h.stagedManifestPath, JSON.stringify({ version: 1, outfits: [record] }));
    await assert.rejects(h.save(), message);
  }
});

test("a required piece must appear in every look of the batch", async (t) => {
  const h = await fixture(t);
  await h.staging([outfit("new-look", ["top-2", "bottom-2"]), outfit("third-look", ["top-1", "bottom-3"])]);
  await assert.rejects(h.save({ requiredGarmentId: "top-2" }), /third-look must include the required garment top-2/);
  await assert.rejects(h.save({ requiredGarmentId: "hidden-top" }), /required garment hidden-top is hidden/);
  await h.staging([outfit("new-look", ["top-2", "bottom-2"]), outfit("third-look", ["top-2", "bottom-3", "jacket-1"])]);
  assert.equal((await h.save({ requiredGarmentId: "top-2" })).added, 2);
});

test("a planned batch is checked before any image exists and nothing is written", async (t) => {
  const h = await fixture(t);
  const planned = [{ ...outfit("new-look"), status: "planned" }, { ...outfit("third-look"), status: "planned" }];
  await writeFile(h.stagedManifestPath, JSON.stringify({ version: 1, outfits: planned }));
  await rm(path.join(h.stage, "outfit-images"), { recursive: true });
  const before = await readFile(path.join(h.dataDir, "outfits.json"), "utf8");
  assert.deepEqual(await h.save({ planOnly: true }), {
    planOnly: true,
    valid: 2,
    outfits: planned.map(({ id, garmentIds }) => ({ id, garmentIds })),
    note: "Plan check only: this command wrote nothing to the wardrobe and generates no images.",
  });
  await assert.rejects(h.save(), /accepted outfits only/);
  await writeFile(h.stagedManifestPath, JSON.stringify({ version: 1, outfits: [{ ...planned[0], garmentIds: ["top-1", "bottom-1"] }] }));
  await assert.rejects(h.save({ planOnly: true }), /repeats a top-and-bottom pair/);
  assert.equal(await readFile(path.join(h.dataDir, "outfits.json"), "utf8"), before);
});

test("staged root activity and plans are never imported over live collection state", async (t) => {
  const h = await fixture(t);
  const wearId = "11111111-1111-4111-8111-111111111111";
  const live = {
    ...h.manifest,
    garmentWears: [{ id: wearId, date: "2026-01-10", garmentIds: ["top-1", "bottom-1"], createdAt: "2026-01-10T10:00:00.000Z" }],
  };
  await writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify(live));
  // Staged manifest is valid in isolation, but carries a conflicting tombstone and stale plans.
  await writeFile(path.join(h.stage, "outfit-images/new-look.png"), h.bytes);
  await writeFile(h.stagedManifestPath, JSON.stringify({
    version: 1,
    outfits: [outfit("new-look")],
    removedGarmentWearIds: [wearId],
    outfitPlans: [{ date: "2026-01-12", outfitId: "new-look", updatedAt: "2026-01-11T00:00:00.000Z" }],
  }));
  const dry = await h.save({ dryRun: true });
  assert.equal(dry.added, 1);
  const result = await h.save();
  assert.equal(result.added, 1);
  const saved = await h.read();
  assert.equal(saved.removedGarmentWearIds, undefined);
  assert.equal(saved.outfitPlans, undefined);
  assert.deepEqual(saved.garmentWears, live.garmentWears);
  assert.deepEqual(saved.futureCollectionField, { keep: true });
  // Must remain readable by outfit-storage validation.
  const { readManifest } = await import("./outfit-storage.mjs");
  const reloaded = await readManifest(h.dataDir);
  assert.equal(reloaded.outfits.length, 2);
});

test("deleted garments without hidden flag are rejected across plan-only, required-piece, dry-run and save modes with no writes", async (t) => {
  const h = await fixture(t);
  const manifestBefore = await readFile(path.join(h.dataDir, "outfits.json"), "utf8");
  const imagesBefore = await readdir(path.join(h.dataDir, "outfit-images"));

  for (const unavailableId of ["hidden-top", "deleted-top"]) {
    await h.staging([outfit("new-look", [unavailableId, "bottom-2"])]);
    await assert.rejects(h.save({ planOnly: true }), /is hidden, deleted/);
    await assert.rejects(h.save({ dryRun: true }), /is hidden, deleted/);
    await assert.rejects(h.save(), /is hidden, deleted/);
    await h.staging([outfit("new-look", ["top-2", "bottom-2"])]);
    await assert.rejects(h.save({ requiredGarmentId: unavailableId, planOnly: true }), /is hidden, deleted/);
    await assert.rejects(h.save({ requiredGarmentId: unavailableId, dryRun: true }), /is hidden, deleted/);
    await assert.rejects(h.save({ requiredGarmentId: unavailableId }), /is hidden, deleted/);
  }
  assert.equal(await readFile(path.join(h.dataDir, "outfits.json"), "utf8"), manifestBefore);
  assert.deepEqual(await readdir(path.join(h.dataDir, "outfit-images")), imagesBefore);
});

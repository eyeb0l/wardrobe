import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { wardrobeOutfitApi, outfitContactSheets } from "./outfit-api.mjs";
import { withStorage } from "./storage-fs.mjs";
import { API, harness, plan } from "./test-helpers/outfit-harness.mjs";

async function planningHarness(t, duringPlanning = () => {}) {
  const h = await harness(t);
  await h.close();
  const calls = [];
  const tasks = [];
  const plugin = wardrobeOutfitApi({ serverless: true,
    env: { OPENAI_API_KEY: "outfit-test-key", OPENAI_API_BASE_URL: "https://outfit-test.invalid/v1", WARDROBE_DATA_DIR: "custom-data", WARDROBE_MODEL_REFERENCE: "identity.png" },
    scheduleTask: async (task) => tasks.push(task),
    fetch: async (url, init) => {
      assert.equal(url, "https://outfit-test.invalid/v1/responses", "planning must never submit an image or real provider request");
      calls.push(JSON.parse(init.body));
      await duringPlanning(h);
      return Response.json({ output_text: JSON.stringify({ outfits: [plan()] }) });
    },
  });
  await plugin.configResolved({ root: h.root });
  t.after(() => plugin.closeBundle());
  const request = (...args) => h.requestPlugin(plugin, ...args);
  const job = await request("POST", `${API}/jobs`, { count: 1, modelReferenceId: "default" }, 202);
  return { ...h, calls, request, job, run: () => plugin.runTask(tasks[0]) };
}

const isImportedCutout = (file, api = path) => api.basename(api.dirname(String(file))) === "imported";

// Digests keep a mismatch readable; diffing whole image buffers takes minutes.
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sentSheets = (h) => h.calls[0].input[0].content.filter((item) => item.type === "input_image").map((item) => digest(Buffer.from(item.image_url.split(",")[1], "base64")));
const expectedSheets = async (h, items) => (await outfitContactSheets(items.map((item) => ({ ...item, file: path.join(h.dataDir, "imported", `${item.id}.png`) })))).map(digest);

async function runCountingManifestReads(h) {
  const manifestFile = path.join(await fs.realpath(h.dataDir), "outfits.json");
  const reads = { beforeFetch: 0, afterFetch: 0 };
  const storage = { ...fs, readFile(file, ...args) {
    if (file === manifestFile) reads[h.calls.length ? "afterFetch" : "beforeFetch"]++;
    return fs.readFile(file, ...args);
  } };
  const more = await withStorage(storage, h.run);
  return { more, ...reads };
}

for (const restore of [false, true]) test(`hosted planning counts removed looks without reserving them (restore during planning: ${restore})`, async (t) => {
  const h = await planningHarness(t, async () => {
    if (restore) await save("accepted");
  });
  const save = (status) => fs.writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({
    version: 1, outfits: [h.originals[0], { ...h.originals[1], garmentIds: plan().garmentIds, status }],
  }));
  await save("removed");
  const result = await runCountingManifestReads(h);
  assert.equal(h.calls.length, 1);
  const prompt = h.calls[0].input[0].content[0].text;
  assert.deepEqual(JSON.parse(prompt.match(/^Excluded top-and-bottom pairs: (.+)$/m)[1]), [["bottom-1", "top-1"]]);
  const inventory = JSON.parse(prompt.match(/^Inventory: (.+)$/m)[1]);
  const usage = Object.fromEntries(inventory.map(({ id, previousUsage }) => [id, previousUsage]));
  assert.deepEqual([usage["top-1"], usage["top-3"], usage["bottom-1"], usage["bottom-2"]], [1, 1, 2, 0]);
  const state = await h.request("GET", `${API}/jobs/${h.job.id}`);
  if (restore) {
    assert.deepEqual([state.status, state.outfits.length], ["failed", 0]);
    assert.match(state.error, /saved or queued while planning/);
  } else assert.equal(state.outfits[0].status, "planned");
  // The transition and pair check each read fresh data. Recording a conflict adds another transition.
  assert.deepEqual(result, { more: !restore, beforeFetch: 1, afterFetch: restore ? 3 : 2 });
});

test("hosted planning skips usage counting when the model reference disappears", async (t) => {
  const h = await planningHarness(t);
  await fs.rm(path.join(h.root, "identity.png"));
  // One read for pair exclusions and one to reconcile the failure transition.
  assert.deepEqual(await runCountingManifestReads(h), { more: false, beforeFetch: 2, afterFetch: 0 });
  assert.equal(h.calls.length, 0);
  const state = await h.request("GET", `${API}/jobs/${h.job.id}`);
  assert.match(state.error, /Selected model reference is unavailable/);
});

test("planning reads each cutout once for contact sheets and rechecks only selected inputs before commitment", async (t) => {
  assert.equal(isImportedCutout("C:\\Users\\alice\\custom-data\\imported\\top-1.png", path.win32), true);
  assert.equal(isImportedCutout("C:\\Users\\alice\\custom-data\\outfit-images\\original-1.png", path.win32), false);
  assert.equal(isImportedCutout("/tmp/custom-data/imported/top-1.png", path.posix), true);
  assert.equal(isImportedCutout("/tmp/custom-data/not-imported/top-1.png", path.posix), false);
  const h = await planningHarness(t);
  const reads = [];
  const storage = { ...fs, async readFile(file, ...args) {
    const bytes = await fs.readFile(file, ...args);
    if (isImportedCutout(file)) reads.push({ file: path.basename(String(file)), bytes: bytes.length });
    return bytes;
  } };
  assert.equal(await withStorage(storage, h.run), true);
  const eligible = h.items.filter((item) => item.part !== "dresses");
  const selected = new Set(["top-3", "bottom-1"]);
  assert.equal(reads.length, eligible.length + selected.size);
  assert.equal(reads.reduce((sum, read) => sum + read.bytes, 0), eligible.reduce((sum, item) => sum + h.bytesById.get(item.id).length * (selected.has(item.id) ? 2 : 1), 0));
  for (const item of eligible) assert.equal(reads.filter((read) => read.file === `${item.id}.png`).length, selected.has(item.id) ? 2 : 1, item.id);
  assert.deepEqual(sentSheets(h), await expectedSheets(h, eligible), "the same original images and contact sheet encoding reach the provider");
  const state = await h.request("GET", `${API}/jobs/${h.job.id}`);
  assert.equal(state.outfits[0].status, "planned");
});

for (const mutation of ["replacement", "corrupt", "deleted", "hidden", "category"]) test(`planning cannot commit a selected garment changed during curation: ${mutation}`, async (t) => {
  const h = await planningHarness(t, async (local) => {
    const file = path.join(local.dataDir, "imported", "top-3.png");
    if (mutation === "replacement") await fs.writeFile(file, await local.image("#123456"));
    else if (mutation === "corrupt") await fs.writeFile(file, "invalid png");
    else if (mutation === "deleted") await fs.rm(file);
    else {
      const library = path.join(local.dataDir, "library.json");
      const records = JSON.parse(await fs.readFile(library, "utf8"));
      const item = records.find((record) => record.id === "top-3");
      if (mutation === "hidden") item.hidden = true;
      else item.part = "shoes";
      await fs.writeFile(library, JSON.stringify(records));
    }
  });
  assert.equal(await h.run(), false);
  const state = await h.request("GET", `${API}/jobs/${h.job.id}`);
  assert.deepEqual([state.status, state.outfits.length], ["failed", 0]);
  assert.match(state.error, mutation === "category" ? /exactly one top and bottom/ : /missing or its local image is unavailable/);
  assert.equal(h.calls.length, 1, "only the mocked planning request ran");
});

test("planning excludes corrupt unused cutouts from both visual sheets and permitted IDs", async (t) => {
  const h = await planningHarness(t);
  await fs.writeFile(path.join(h.dataDir, "imported", "top-6.png"), "invalid png");
  assert.equal(await h.run(), true);
  const ids = h.calls[0].text.format.schema.properties.outfits.items.properties.garmentIds.items.enum;
  const valid = h.items.filter((item) => item.part !== "dresses" && item.id !== "top-6");
  assert.deepEqual(ids, valid.map((item) => item.id));
  const sheets = sentSheets(h);
  assert.equal(sheets.length, 1, "twelve remaining garments fill exactly one sheet");
  assert.deepEqual(sheets, await expectedSheets(h, valid));
});

import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { CLOUD_ROOT, createCloudStore } from "./cloud-store.mjs";
import { wardrobeImportApi } from "./import-job-api.mjs";
import { buildModeledSettingPrompt } from "./modeled-photo-prompts.mjs";
import { withStorage } from "./storage-fs.mjs";
import { testBlob, testDatabase } from "./test-helpers/cloud-fixtures.mjs";

const jobs = `${CLOUD_ROOT}/jobs`;
const file = id => `${jobs}/${id}/job.json`;
const current = "0".repeat(36);
const task = { kind: "import", jobId: current, stageName: "modeled", taskId: "queued", attempt: 2, generationId: "generation" };

test("hosted modeled tasks read ordered history before reserving and skip it for marked edits", async t => {
  const events = [], reads = [];
  let failRead = false;
  const { database } = testDatabase(t, (_, values) => {
    const batch = Array.isArray(values[0]);
    const paths = batch ? values[0] : values;
    if (paths.includes(`${CLOUD_ROOT}/library.json`)) events.push("library");
    if (paths.some(p => p.endsWith("/job.json") && p !== file(current))) {
      if (batch) assert.deepEqual(values.slice(1), [32 * 1024], "import history keeps the 32 KiB inline limit");
      assert.ok(!events.includes("library"), "history must be read before the library");
      reads.push(paths);
      if (failRead) throw new Error("history unavailable");
    }
  });
  const store = createCloudStore({ database, blob: testBlob().blob });
  await store.initialize();
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#777" } }).png().toBuffer();
  const loadStage = async () => JSON.parse(await store.readFile(file(current), "utf8")).stages.modeled;
  const plugin = wardrobeImportApi({
    serverless: true,
    env: { WARDROBE_DATA_DIR: CLOUD_ROOT, WARDROBE_MODEL_REFERENCE: `${CLOUD_ROOT}/model-reference.png`,
      OPENAI_API_KEY: "test", OPENAI_API_BASE_URL: "https://provider.invalid" },
    async beforePaidCall(kind) {
      const stage = await loadStage();
      assert.equal(stage.status, "processing");
      assert.equal(stage.attempts, task.attempt);
      events.push([kind, stage.settingPrompt, stage.generationPrompt]);
    },
    outsideLease: fn => store.withoutLease(fn, async () => events.push("validate")),
  });
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    if (url === "https://provider.invalid/responses") {
      events.push(JSON.parse(body).input[0].content[0].text);
      return Response.json({ output_text: JSON.stringify({ setting: "New scene" }) });
    }
    assert.equal(url, "https://provider.invalid/images/edits");
    events.push(body.get("prompt"));
    return Response.json({ data: [{ b64_json: png.toString("base64") }] });
  });

  await withStorage(store, () => store.withLease(async () => {
    await plugin.configResolved({ root: "/unused" });
    const peers = ["1", "2", "3", "4", "5", "6", "A"].map(c => c.repeat(36));
    for (const name of [current, ...peers, "invalid"]) await store.mkdir(`${jobs}/${name}`);
    await store.writeFile(file("invalid"), "{broken");
    await store.writeFile(`${CLOUD_ROOT}/model-reference.png`, png);
    for (const name of ["garment-1.png", "base.png", "marks.png"]) await store.writeFile(`${jobs}/${current}/${name}`, png);
    await store.writeFile(`${CLOUD_ROOT}/library.json`, JSON.stringify([
      { id: "visible", modeledSetting: "Garden" }, { id: "hidden", hidden: true, modeledSetting: "Hidden" },
    ]));
    const modeled = { status: "queued", taskId: task.taskId, attempts: 1, setting: "Previous", settingHistory: ["Hall"], prompt: "At dusk" };
    async function run(marked = false) {
      await store.writeFile(file(current), JSON.stringify({ id: current, generationId: task.generationId,
        stages: { garment: { attempts: 1 }, modeled }, internal: marked ? { modeledMarkup: { base: "base.png", file: "marks.png" } } : {} }));
      events.length = reads.length = 0;
      assert.deepEqual(await plugin.runTask({ ...task, generationId: "stale" }), { skipped: true });
      const { job } = await plugin.runTask(task);
      assert.deepEqual(await plugin.runTask(task), { skipped: true });
      assert.deepEqual(job.stages.modeled, await loadStage());
      return job.stages.modeled;
    }

    // Equal timestamps keep directory order, then the newest peer and this job's own history.
    const prompt = buildModeledSettingPrompt({ previousSetting: "Previous", direction: "At dusk",
      recentSettings: ["Garden", "2", "3", "4", "5", "6", "A", "1", "Hall"] });
    for (const oversized of [0, 2, 7]) {
      for (const [i, id] of peers.entries()) {
        const peer = { id, updatedAt: i ? "2026-01-01" : "2026-01-02", stages: { modeled: { setting: id[0] } } };
        await store.writeFile(file(id), JSON.stringify(peer).padEnd(i < oversized ? 32769 : 0));
      }
      const stage = await run();
      assert.equal(stage.status, "review", stage.error);
      assert.deepEqual(events, ["library", ["text", prompt, null], prompt, "validate",
        ["image", prompt, stage.generationPrompt], stage.generationPrompt, "validate"]);
      t.diagnostic(`7 peers, ${oversized} oversized, job queries = ${reads.length}`);
      assert.deepEqual(reads[0], peers.map(file));
      assert.deepEqual(reads.slice(1).flat().sort(), peers.slice(0, oversized).map(file));
      assert.equal(reads.length, 1 + oversized);
    }

    await store.mkdir(`${jobs}/${"7".repeat(36)}`);
    await store.mkdir(`${jobs}/${"8".repeat(36)}`);
    await store.writeFile(file("8".repeat(36)), "null");
    assert.equal((await run()).settingPrompt, prompt, "missing and null peers are ignored");

    async function expectFailure(message) {
      const stage = await run();
      assert.equal(stage.status, "failed");
      assert.match(stage.error, message);
      assert.deepEqual(events, [], "no library read, reservation or provider call");
    }
    failRead = true;
    await expectFailure(/history unavailable/);
    failRead = false;
    await store.writeFile(file(peers[0]), "{broken");
    await expectFailure(/JSON/);
    await store.writeFile(file(peers[0]), "null");
    await store.mkdir(file("7".repeat(36)));
    await expectFailure(/EISDIR/);

    const marked = await run(true);
    assert.equal(marked.status, "review", marked.error);
    assert.deepEqual(reads, []);
    assert.deepEqual(events, [["image", undefined, marked.generationPrompt], marked.generationPrompt, "validate"]);
  }));
});

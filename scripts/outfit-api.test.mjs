import { readTelemetry, summarizeTelemetry } from "./generation-telemetry.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import sharp from "sharp";
import { buildOutfitPrompt } from "./outfit-api.mjs";

import { API, accessoryIdeas, plan, harness, untilDispatched } from "./test-helpers/outfit-harness.mjs";

test("configuration uses current model precedence, custom data root and numbered identity references", async (t) => {
  const h = await harness(t);
  const config = await h.request("GET", `${API}/config`);
  assert.equal(config.ready, true);
  assert.deepEqual(config.models, { vision: "gpt-6-luna", image: "gpt-image-2.6-sunburst" });
  assert.deepEqual(config.counts, { upperbody: 6, lowerbody: 4, wholebody_up: 1, shoes: 1, accessories_up: 1 });
  assert.equal(config.availableCombinations, 18);
  assert.equal(config.maxCount, 12);
  assert.deepEqual(config.modelReferences.map((item) => item.id), ["default", "model-reference-2"]);
  assert.match(config.modelReferences[1].imageUrl, /^\/api\/import\/model-references\/model-reference-2\?v=[a-f0-9]{20}$/);
  assert.ok(!JSON.stringify(config).includes("outfit-test-key"));
  await rm(path.join(h.root, "identity.png"));
  const secondOnly = await h.request("GET", `${API}/config`);
  assert.equal(secondOnly.hasModelReference, true);
  assert.deepEqual(secondOnly.modelReferences.map((item) => item.id), ["model-reference-2"]);
  await h.request("POST", `${API}/jobs`, { count: 1, modelReferenceId: "default" }, 400);
  const created = await h.create(1, { modelReferenceId: "model-reference-2" });
  assert.equal((await h.settled(created.id)).status, "review");
  // With both available, the chosen reference is sent rather than the first one.
  await writeFile(path.join(h.root, "identity.png"), h.identity);
  h.setAnalysis([plan(2)]);
  const chosen = await h.create(1, { modelReferenceId: "model-reference-2" });
  assert.equal((await h.settled(chosen.id)).status, "review");
  const sent = h.requests.filter((item) => item.kind === "edit").at(-1).images[0];
  assert.ok((await sharp(sent.bytes).raw().toBuffer()).equals(await sharp(h.numberedIdentity).raw().toBuffer()), "the numbered reference is the picture sent");
});

for (const [overrides, imageModel] of [
  [{ OPENAI_IMAGE_MODEL: "global-image" }, "global-image"],
  [{ OPENAI_IMAGE_MODEL: "global-image", OPENAI_MODELED_MODEL: "modeled-image", OPENAI_VISION_MODEL: "vision-override" }, "modeled-image"],
]) test(`configured image model ${imageModel} is used by actual requests`, async (t) => {
  const h = await harness(t, { env: overrides });
  const job = await h.create();
  assert.equal((await h.settled(job.id)).status, "review");
  const edit = h.requests.find((entry) => entry.kind === "edit");
  assert.equal(edit.form.get("model"), imageModel);
  assert.equal(edit.form.get("quality"), "high");
  assert.equal(h.requests[0].request.model, overrides.OPENAI_VISION_MODEL || "gpt-6-luna");
});

test("curation receives labeled visual sheets and selected references are sent in exact order", async (t) => {
  const selected = ["accessory-1", "bottom-1", "shoe-1", "top-3", "outer-1"];
  const h = await harness(t, { analysis: [plan(1, selected)] });
  const created = await h.create(1, { direction: "Quiet smart-casual looks" });
  const job = await h.settled(created.id);
  assert.equal(job.status, "review", job.error);
  assert.equal(job.outfits[0].status, "review");
  assert.equal((await h.request("GET", API)).outfits.length, 6, "unreviewed output stays out of the gallery");
  const request = h.requests[0].request;
  assert.equal(request.text.format.strict, true);
  assert.equal(request.text.format.schema.properties.outfits.maxItems, 1);
  assert.ok(!request.text.format.schema.properties.outfits.items.properties.garmentIds.items.enum.includes("dress-1"));
  const content = request.input[0].content;
  assert.match(content[0].text, /ITEM 13/);
  assert.match(content[0].text, /Quiet smart-casual looks/);
  assert.match(content[0].text, /top-1/);
  assert.equal(content.filter((item) => item.type === "input_image").length, 2, "each sheet has at most 12 garments");
  for (const item of content.filter((value) => value.type === "input_image")) {
    const metadata = await sharp(Buffer.from(item.image_url.split(",")[1], "base64")).metadata();
    assert.equal(metadata.width, 1024);
    assert.ok(metadata.height <= 900);
  }
  const edit = h.requests.find((entry) => entry.kind === "edit");
  assert.deepEqual(edit.images.map((item) => item.name), ["identity.png", "upperbody-top-3.png", "lowerbody-bottom-1.png", "wholebody_up-outer-1.png", "shoes-shoe-1.png", "accessories_up-accessory-1.png"]);
  assert.deepEqual(await sharp(edit.images[0].bytes).raw().toBuffer(), await sharp(h.identity).raw().toBuffer());
  for (const [index, id] of ["top-3", "bottom-1", "outer-1", "shoe-1", "accessory-1"].entries()) assert.deepEqual(await sharp(edit.images[index + 1].bytes).raw().toBuffer(), await sharp(h.bytesById.get(id)).raw().toBuffer());
  assert.equal(edit.form.get("size"), "1024x1024");
  assert.equal(edit.form.get("output_format"), "png");
  assert.match(edit.form.get("prompt"), /simple unpatterned black or brown tights/);
  assert.match(edit.form.get("prompt"), /actual closure/);
  assert.equal((await sharp(await h.request("GET", job.outfits[0].image)).metadata()).width, 64);
  const saved = JSON.parse(await readFile(path.join(h.dataDir, "outfit-jobs", job.id, "job.json"), "utf8"));
  assert.equal(saved.outfits[0].internal.history[0].prompt, edit.form.get("prompt"));
  assert.ok(!("internal" in job));
  assert.ok(!("internal" in job.outfits[0]));
});

test("concurrent approvals preserve the original six and are idempotent", async (t) => {
  const h = await harness(t, { analysis: [plan(1), plan(2)] });
  const created = await h.create(2);
  const job = await h.settled(created.id);
  assert.equal(job.status, "review");
  await Promise.all(job.outfits.map((outfit) => h.action(job, outfit, "approve")));
  await h.action(job, job.outfits[0], "approve");
  const saved = JSON.parse(await readFile(path.join(h.dataDir, "outfits.json"), "utf8"));
  assert.equal(saved.outfits.length, 8);
  assert.deepEqual(saved.outfits.slice(0, 6), h.originals);
  assert.equal(new Set(saved.outfits.map((item) => item.id)).size, 8);
  const gallery = await h.request("GET", API);
  assert.equal(gallery.outfits.length, 8);
  for (const outfit of gallery.outfits) assert.ok(Buffer.isBuffer(await h.request("GET", outfit.image)));
  assert.equal((await h.request("GET", `${API}/jobs/${job.id}`)).status, "complete");
  await h.restart();
  assert.equal(h.requests.length, 3, "restart makes no extra API calls");
  assert.equal((await h.request("GET", API)).outfits.length, 8);
});

test("counts, malformed bodies, unknown references and cross-site mutations fail before paid requests", async (t) => {
  const h = await harness(t);
  for (const count of [undefined, 0, -1, 1.5, "2", 13, null]) await h.request("POST", `${API}/jobs`, { count }, 400);
  await h.request("POST", `${API}/jobs`, { count: 1, direction: "x".repeat(2001) }, 400);
  await h.request("POST", `${API}/jobs`, { count: 1, modelReferenceId: "../identity.png" }, 400);
  await h.request("POST", `${API}/jobs`, "{broken", 400);
  await h.request("POST", `${API}/jobs`, "x".repeat(17 * 1024), 413);
  await h.request("POST", `${API}/jobs`, { count: 1 }, 403, { origin: "https://attacker.invalid" });
  await h.request("POST", `${API}/jobs`, { count: 1 }, 403, { "sec-fetch-site": "cross-site" });
  await h.request("POST", `${API}/jobs`, { count: 1 }, 415, { "content-type": "text/plain" });
  assert.equal(h.requests.length, 0);
  const items = h.items.filter((item) => item.part !== "lowerbody" || item.id === "bottom-1");
  await writeFile(path.join(h.dataDir, "library.json"), JSON.stringify(items));
  await h.request("POST", `${API}/jobs`, { count: 5 }, 409);
  assert.equal(h.requests.length, 0);
});

for (const [description, invalid, count, reason] of [
  ["unknown garment", [plan(1, ["top-3", "missing-id"])], 1, /missing or its local image is unavailable/],
  ["two tops", [plan(1, ["top-3", "top-4", "bottom-1"])], 1, /exactly one top and bottom/],
  ["duplicate garment", [plan(1, ["top-3", "bottom-1", "top-3"])], 1, /distinct local garment IDs/],
  ["existing pair despite different shoes", [plan(1, ["top-1", "bottom-1", "shoe-1"])], 1, /repeated a top-and-bottom combination/],
  ["duplicate new pairs despite accessories", [plan(1), plan(2, ["top-3", "bottom-1", "accessory-1"])], 2, /repeated a top-and-bottom combination/],
  ["duplicate outfit IDs", [plan(1), { ...plan(2), id: "look-1" }], 2, /invalid or duplicate outfit IDs/],
  ["wrong result count", [], 1, /wrong outfit count/],
  ["unsafe generated ID", [{ ...plan(), id: "../escape" }], 1, /invalid or duplicate outfit IDs/],
  ["missing outer construction", [{ ...plan(1, ["top-3", "bottom-1", "outer-1"]), outerLayerConstruction: "none" }], 1, /outer layer's construction/],
]) test(`invalid curation (${description}) never reaches the image API`, async (t) => {
  const h = await harness(t, { analysis: invalid });
  const created = await h.create(count);
  const job = await h.settled(created.id);
  assert.equal(job.status, "failed");
  assert.match(job.error, reason);
  assert.deepEqual(h.requests.map((item) => item.kind), ["analysis"]);
  assert.equal((await h.request("GET", API)).outfits.length, 6);
});

test("active review candidates reserve their pair and failed planning can be retried", async (t) => {
  const h = await harness(t);
  const first = await h.settled((await h.create()).id);
  assert.equal(first.status, "review");
  const second = await h.settled((await h.create()).id);
  assert.equal(second.status, "failed");
  assert.match(second.error, /repeated/);
  h.setAnalysis([plan(2)]);
  await h.request("POST", `${API}/jobs/${second.id}/retry`, {}, 202);
  assert.equal((await h.settled(second.id)).status, "review");
  assert.equal(h.requests.filter((item) => item.kind === "analysis").length, 3);
  assert.equal(h.requests.filter((item) => item.kind === "edit").length, 2);
});

test("failed images stay out of the gallery; collection retry runs only failed items", async (t) => {
  let call = 0;
  const h = await harness(t, { analysis: [plan(1), plan(2)], edit: async () => {
    call += 1;
    if (call === 1) return Response.json({ error: { message: "secret outfit-test-key should not be exposed" } }, { status: 401 });
    return Response.json({ data: [{ b64_json: h.output.toString("base64") }] });
  } });
  const job = await h.settled((await h.create(2)).id);
  assert.deepEqual(job.outfits.map((item) => item.status), ["failed", "review"]);
  assert.match(job.outfits[0].error, /HTTP 401/);
  assert.ok(!JSON.stringify(job).includes("outfit-test-key"));
  await h.request("POST", `${API}/jobs/${job.id}/retry`, {}, 202);
  const retried = await h.settled(job.id);
  assert.deepEqual(retried.outfits.map((item) => item.attempts), [2, 1]);
  assert.equal(call, 3);
  assert.equal(h.requests.filter((item) => item.kind === "analysis").length, 1);
  await h.action(retried, retried.outfits[0], "reject");
  assert.equal((await h.request("GET", API)).outfits.length, 6);
  await h.action(retried, retried.outfits[0], "approve", {}, 409);
});

test("corrective retry attaches the failed candidate after exact references and records direction", async (t) => {
  const h = await harness(t);
  const job = await h.settled((await h.create()).id);
  await h.action(job, job.outfits[0], "reject");
  await h.action(job, job.outfits[0], "retry", { prompt: "Show both complete shoes and preserve the face." });
  const retried = await h.settled(job.id);
  assert.equal(retried.outfits[0].status, "review");
  assert.equal(retried.outfits[0].attempts, 2);
  assert.notEqual(retried.outfits[0].image, job.outfits[0].image);
  assert.equal(job.outfits[0].previousImage, null, "a first attempt has nothing to compare");
  assert.equal(retried.outfits[0].previousImage, job.outfits[0].image, "review can compare the replaced photo");
  assert.equal((await sharp(await h.request("GET", retried.outfits[0].previousImage)).metadata()).width, 64);
  const edit = h.requests.filter((item) => item.kind === "edit").at(-1);
  assert.equal(edit.images.length, 4);
  assert.equal(edit.images[0].name, "identity.png");
  assert.equal(edit.images.at(-1).name, "previous-attempt.png");
  assert.match(edit.form.get("prompt"), /Show both complete shoes/);
  assert.match(edit.form.get("prompt"), /Image 4: previous generated attempt/);
  assert.equal((await h.request("GET", API)).outfits.length, 6);
});

test("non-square and undecodable image responses cannot reach review", async (t) => {
  const h = await harness(t);
  const rectangle = await h.image("#555555", 64, 96);
  for (const output of [rectangle, Buffer.from("not an image")]) {
    h.setEdit(async () => Response.json({ data: [{ b64_json: output.toString("base64") }] }));
    const job = await h.settled((await h.create()).id);
    assert.equal(job.status, "failed");
    assert.match(job.outfits[0].error, /invalid or non-square PNG/);
    await h.action(job, job.outfits[0], "reject");
  }
  assert.equal((await h.request("GET", API)).outfits.length, 6);
});

test("restart preserves review and marks interrupted work retryable without new requests", async (t) => {
  const h = await harness(t);
  const reviewed = await h.settled((await h.create()).id);
  const id = "11111111-1111-4111-8111-111111111111";
  await mkdir(path.join(h.dataDir, "outfit-jobs", id));
  await writeFile(path.join(h.dataDir, "outfit-jobs", id, "job.json"), JSON.stringify({ id, count: 1, direction: "", modelReferenceId: "default", status: "planning", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), error: null, outfits: [], internal: {} }));
  const interrupted = structuredClone(JSON.parse(await readFile(path.join(h.dataDir, "outfit-jobs", reviewed.id, "job.json"), "utf8")));
  const secondId = "22222222-2222-4222-8222-222222222222";
  interrupted.id = secondId;
  interrupted.status = "generating";
  interrupted.outfits[0].status = "generating";
  interrupted.outfits[0].id = "interrupted-look";
  interrupted.outfits[0].garmentIds = ["top-4", "bottom-1"];
  await mkdir(path.join(h.dataDir, "outfit-jobs", secondId));
  await writeFile(path.join(h.dataDir, "outfit-jobs", secondId, "job.json"), JSON.stringify(interrupted));
  await h.restart();
  assert.equal(h.requests.length, 2);
  assert.equal((await h.request("GET", `${API}/jobs/${reviewed.id}`)).status, "review");
  const planning = await h.request("GET", `${API}/jobs/${id}`);
  assert.equal(planning.status, "failed");
  assert.match(planning.error, /no API request was restarted automatically/);
  const generating = await h.request("GET", `${API}/jobs/${secondId}`);
  assert.equal(generating.outfits[0].status, "failed");
  assert.match(generating.outfits[0].error, /Check API usage/);
});

test("asset routes are allowlisted and reject traversal, unrelated files and symlink escapes", async (t) => {
  const h = await harness(t);
  await writeFile(path.join(h.dataDir, "outfit-images", "unlisted.png"), h.output);
  await h.request("GET", `${API}/images/unlisted.png`, undefined, 404);
  await h.request("GET", `${API}/images/%2e%2e%2fidentity.png`, undefined, 404);
  await h.request("GET", `${API}/images/..%5cidentity.png`, undefined, 404);
  const job = await h.settled((await h.create()).id);
  await h.request("GET", `${API}/jobs/${job.id}/assets/job.json`, undefined, 404);
  await h.request("GET", `${API}/jobs/${job.id}/assets/%2e%2e%2fidentity.png`, undefined, 404);
  await rm(path.join(h.dataDir, "outfit-images", "original-1.png"));
  await symlink(path.join(h.root, "identity.png"), path.join(h.dataDir, "outfit-images", "original-1.png"));
  await h.request("GET", `${API}/images/original-1.png`, undefined, 404);
  await rm(path.join(h.dataDir, "imported", "top-6.png"));
  await symlink(path.join(h.root, "identity.png"), path.join(h.dataDir, "imported", "top-6.png"));
  await rm(path.join(h.dataDir, "imported", "top-5.png"));
  const config = await h.request("GET", `${API}/config`);
  assert.equal(config.counts.upperbody, 4, "missing and escaped source images are excluded");
});

test("timeouts report unknown paid result without automatic retries", async (t) => {
  const h = await harness(t, { timeoutMs: 15, analysis: async (_, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }) });
  const job = await h.settled((await h.create()).id);
  assert.equal(job.status, "failed");
  assert.match(job.error, /timed out/);
  assert.match(job.error, /result is unknown/);
  assert.equal(h.requests.length, 1);
  await h.restart();
  assert.equal(h.requests.length, 1);
});

test("pullover layering never offers invented openings", () => {
  const outfit = { name: "Knit layers", setting: "a courtyard", internal: { outerLayerConstruction: "pullover", outerLayerNote: "A closed crew neck pullover." } };
  const prompt = buildOutfitPrompt(outfit, [{ name: "Tee", part: "upperbody" }, { name: "Trousers", part: "lowerbody" }, { name: "Pullover", part: "wholebody_up" }]);
  assert.match(prompt, /Keep the outer garment closed exactly as designed/);
  assert.ok(!prompt.includes("may be naturally open"));
});

test("omitting the default reference replays variation photo requests cleanly and conflicts on a changed reference", async (t) => {
  const { randomUUID } = await import("node:crypto");
  const h = await harness(t);
  const source = h.originals[0];
  const variation = await h.request("POST", `${API}/original-1/variations`, {
    requestId: randomUUID(), name: "Replay variation",
    expectedGarmentIds: source.garmentIds, expectedImage: source.image,
    replacedGarmentId: "top-1", replacementGarmentId: "top-2",
  });
  const requestId = randomUUID();
  const created = await h.request("POST", `${API}/${variation.id}/photo`, { requestId }, 202);
  assert.equal(created.modelReferenceId, "default");
  const review = await h.settled(created.id);
  assert.equal(review.status, "review");

  // Replaying with omitted modelReferenceId or explicit "default" succeeds idempotently.
  const replayedOmitted = await h.request("POST", `${API}/${variation.id}/photo`, { requestId }, 202);
  assert.equal(replayedOmitted.id, created.id);
  assert.equal(replayedOmitted.modelReferenceId, "default");
  const replayedExplicit = await h.request("POST", `${API}/${variation.id}/photo`, { requestId, modelReferenceId: "default" }, 202);
  assert.equal(replayedExplicit.id, created.id);
  // Changing the reference with the same requestId still conflicts.
  await h.request("POST", `${API}/${variation.id}/photo`, { requestId, modelReferenceId: "model-reference-2" }, 409);
  assert.equal(h.requests.length, 1);
});

test("first variation photo direction avoids nonexistent prior attempts, and retries reference prior image only when attached", async (t) => {
  const { randomUUID } = await import("node:crypto");
  const h = await harness(t);
  const source = h.originals[0];
  const variation = await h.request("POST", `${API}/original-1/variations`, {
    requestId: randomUUID(), name: "Directed variation",
    expectedGarmentIds: source.garmentIds, expectedImage: source.image,
    replacedGarmentId: "top-1", replacementGarmentId: "top-2",
  });
  const created = await h.request("POST", `${API}/${variation.id}/photo`, { requestId: randomUUID(), direction: "Warm and casual" }, 202);
  let review = await h.settled(created.id);
  assert.equal(review.status, "review");
  const firstPrompt = h.requests[0].form.get("prompt");
  assert.match(firstPrompt, /Styling direction: Warm and casual/);
  assert.doesNotMatch(firstPrompt, /Corrective direction for this attempt/);
  assert.doesNotMatch(firstPrompt, /previous attempt|previous generated attempt/i);

  // Retry WITH prior candidate image attached preserves the prior-attempt clause.
  await h.action(review, review.outfits[0], "retry", { prompt: "Show the shoes clearly" });
  review = await h.settled(created.id);
  const retryWithImagePrompt = h.requests[1].form.get("prompt");
  assert.match(retryWithImagePrompt, /previous generated attempt/);
  assert.match(retryWithImagePrompt, /Corrective direction for this attempt: Show the shoes clearly/);
  assert.match(retryWithImagePrompt, /from the previous attempt/);

  // Remove the candidate photo so previousCandidate falls back to null, then retry with a note.
  const jobFile = path.join(h.dataDir, "outfit-jobs", created.id, "job.json");
  const stored = JSON.parse(await readFile(jobFile, "utf8"));
  await rm(path.join(h.dataDir, "outfit-jobs", created.id, stored.outfits[0].internal.candidateFile));
  await h.action(review, review.outfits[0], "retry", { prompt: "Keep natural daylight" });
  review = await h.settled(created.id);
  const retryWithoutImagePrompt = h.requests[2].form.get("prompt");
  assert.match(retryWithoutImagePrompt, /Corrective direction for this attempt: Keep natural daylight/);
  assert.doesNotMatch(retryWithoutImagePrompt, /previous attempt|previous generated attempt/i);
});

async function suspendedEdit(t) {
  let release, signal;
  const h = await harness(t, { edit: async (_, options) => {
    signal = options.signal;
    // Simulate an adapter that ignores abort and reports its result late.
    return new Promise((resolve) => { release = resolve; });
  } });
  const job = await h.create();
  for (let index = 0; index < 200 && !release; index += 1) await delay(10);
  assert.ok(release, "first image request started");
  return { h, job, signal, release };
}

test("Vite-order module reload takes ownership before recovery and ignores late old-generation output", async (t) => {
  const { h, job, signal, release } = await suspendedEdit(t);
  await symlink(h.dataDir, path.join(h.root, "alias-data"));
  // Vite creates/configures its replacement before closing the old instance.
  // A fresh module and symlinked root must still find the same process owner.
  await h.restart({ viteOrder: true, freshModule: true, dataDirectory: "alias-data" });
  assert.equal(signal.aborted, true);
  const interrupted = await h.request("GET", `${API}/jobs/${job.id}`);
  assert.equal(interrupted.outfits[0].status, "failed");
  assert.equal(interrupted.outfits[0].attempts, 1);
  h.setEdit(null);
  await h.request("POST", `${API}/jobs/${job.id}/retry`, {}, 202);
  const retried = await h.settled(job.id);
  assert.equal(retried.outfits[0].status, "review");
  assert.equal(retried.outfits[0].attempts, 2);
  const persistedBefore = await readFile(path.join(h.dataDir, "outfit-jobs", job.id, "job.json"), "utf8");
  release(Response.json({ data: [{ b64_json: h.output.toString("base64") }] }));
  await delay(30);
  assert.equal(await readFile(path.join(h.dataDir, "outfit-jobs", job.id, "job.json"), "utf8"), persistedBefore, "old plugin cannot overwrite the new retry");
  assert.equal((await h.request("GET", API)).outfits.length, 6);
});

test("new-before-old-close startup waits for an outstanding approval's atomic manifest write", async (t) => {
  const h = await harness(t, { analysis: [plan(1), plan(2)] });
  const job = await h.settled((await h.create(2)).id);
  const originalRename = fs.rename;
  const destination = path.join(await fs.realpath(h.dataDir), "outfits.json");
  let release;
  let entered;
  let blocked = false;
  const waitingForWrite = new Promise((resolve) => { entered = resolve; });
  const pausedWrite = new Promise((resolve) => { release = resolve; });
  fs.rename = async (from, to) => {
    if (to === destination && !blocked) {
      blocked = true;
      entered();
      await pausedWrite;
    }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => { release(); fs.rename = originalRename; syncBuiltinESMExports(); });
  const approving = h.action(job, job.outfits[0], "approve", undefined, 503);
  await waitingForWrite;
  let replacementReady = false;
  const restarting = h.restart({ viteOrder: true, freshModule: true }).then(() => { replacementReady = true; });
  let oldStatus = 200;
  for (let index = 0; index < 200 && oldStatus !== 503; index += 1) {
    oldStatus = (await h.request("GET", `${API}/config`, undefined, null)).status;
    if (oldStatus !== 503) await delay(5);
  }
  assert.equal(oldStatus, 503, "replacement has reached ownership handoff and retired the old instance");
  assert.equal(replacementReady, false, "new startup must wait until the old manifest transaction settles");
  release();
  await Promise.all([approving, restarting]);
  fs.rename = originalRename;
  syncBuiltinESMExports();
  const restored = await h.request("GET", `${API}/jobs/${job.id}`);
  assert.deepEqual(restored.outfits.map((item) => item.status), ["accepted", "review"], "recovery reads the just-committed manifest before restoring job state");
  await h.action(restored, restored.outfits[1], "approve");
  const saved = JSON.parse(await readFile(destination, "utf8"));
  assert.equal(saved.outfits.length, 8);
  assert.deepEqual(saved.outfits.slice(0, 6), h.originals);
  assert.equal((await h.request("GET", `${API}/jobs/${job.id}`)).status, "complete");
});

test("concurrent ownership handoffs serialize and old close cannot unregister the active owner", async (t) => {
  const { h, signal } = await suspendedEdit(t);
  const [second, third] = await Promise.all([h.makePlugin({ freshModule: true }), h.makePlugin({ freshModule: true })]);
  await Promise.all([second.configResolved({ root: h.root }), third.configResolved({ root: h.root })]);
  assert.equal(signal.aborted, true);
  const results = await Promise.all([second, third].map((instance) => h.requestPlugin(instance, "GET", `${API}/config`, undefined, null)));
  assert.deepEqual(results.map((item) => item.status).sort(), [200, 503], "only one owner can serve the data directory");
  const active = results[0].status === 200 ? second : third;
  const retired = active === second ? third : second;
  await retired.closeBundle();
  const fourth = await h.makePlugin({ freshModule: true });
  await fourth.configResolved({ root: h.root });
  await h.requestPlugin(active, "GET", `${API}/config`, undefined, 503);
  assert.equal((await h.requestPlugin(fourth, "GET", `${API}/config`)).hasApiKey, true);
  await Promise.all([second.closeBundle(), third.closeBundle(), fourth.closeBundle()]);
});

test("ownership and disposal remain independent for different data directories", async (t) => {
  const { h: first, signal } = await suspendedEdit(t);
  const second = await harness(t);
  assert.equal(signal.aborted, false);
  await second.restart({ viteOrder: true, freshModule: true });
  await second.close();
  assert.equal(signal.aborted, false, "closing another data root cannot cancel this generation");
  await first.close();
  assert.equal(signal.aborted, true);
});

test("plan commitment rechecks combinations reserved by a retry during vision work", async (t) => {
  const h = await harness(t);
  const first = await h.settled((await h.create()).id);
  await h.action(first, first.outfits[0], "reject");
  let release;
  h.setAnalysis(async () => new Promise((resolve) => { release = resolve; }));
  const second = await h.create();
  for (let index = 0; index < 200 && !release; index += 1) await delay(10);
  assert.ok(release);
  await h.action(first, first.outfits[0], "retry", { prompt: "Preserve the real sleeve shape." });
  release(Response.json({ output_text: JSON.stringify({ outfits: [plan()] }) }));
  const conflicted = await h.settled(second.id);
  assert.equal(conflicted.status, "failed");
  assert.match(conflicted.error, /while planning/);
  assert.equal(conflicted.outfits.length, 0);
  assert.equal((await h.settled(first.id)).outfits[0].status, "review");
  assert.equal(h.requests.filter((item) => item.kind === "edit").length, 2, "only the original and its explicit retry were generated");
});

test("accessory suggestions use the configured vision model and outfit photo, persist, and never edit originals", async (t) => {
  const h = await harness(t, { env: { OPENAI_VISION_MODEL: 'custom-vision' }, analysis: () => Response.json({ output_text: JSON.stringify({ suggestions: accessoryIdeas }) }) });
  const endpoint = `${API}/original-1/accessories`;
  const manifestBefore = await readFile(path.join(h.dataDir, 'outfits.json'));
  const initial = await h.request('GET', endpoint);
  assert.equal(initial.suggestions, null);
  assert.equal(h.requests.length, 0, 'opening a look must not trigger a paid request');
  const result = await h.request('POST', endpoint, {});
  assert.deepEqual(result.suggestions, accessoryIdeas);
  assert.equal(result.generating, false);
  assert.equal(h.requests.length, 1);
  const request = h.requests[0].request;
  assert.equal(request.model, 'custom-vision');
  assert.equal(request.text.format.name, 'outfit_accessories');
  const inputs = request.input[0].content.filter(item => item.type === 'input_image');
  assert.equal(inputs.length, 1, 'only the existing modeled outfit photo is sent');
  const photo = Buffer.from(inputs[0].image_url.split(',')[1], 'base64');
  assert.deepEqual(await sharp(photo).raw().toBuffer(), await sharp(h.output).raw().toBuffer());
  assert.match(request.input[0].content[0].text, /not claims that the person owns/);
  assert.deepEqual(await readFile(path.join(h.dataDir, 'outfits.json')), manifestBefore);
  assert.deepEqual(await readFile(path.join(h.dataDir, 'outfit-images/original-1.png')), h.output);
  assert.ok(h.requests.every(item => item.kind === 'analysis'));
  await h.restart({ viteOrder: true });
  assert.deepEqual((await h.request('GET', endpoint)).suggestions, accessoryIdeas);
  assert.deepEqual((await h.request('POST', endpoint, {})).suggestions, accessoryIdeas);
  assert.equal(h.requests.length, 1, 'reopening/reposting reuses saved text');
});

test("simultaneous accessory requests share a paid call and separate outfits retain their lists", async (t) => {
  const otherIdeas = ["A slate wool scarf for contrast.", "Tan leather gloves to warm the palette."];
  const h = await harness(t, { analysis: async (request) => {
    await delay(30);
    const suggestions = request.input[0].content[0].text.includes("Original 2") ? otherIdeas : accessoryIdeas;
    return Response.json({ output_text: JSON.stringify({ suggestions }) });
  } });
  const a = `${API}/original-1/accessories`, b = `${API}/original-2/accessories`;
  const results = await Promise.all([h.request('POST', a, {}), h.request('POST', a, {}), h.request('POST', b, {})]);
  assert.deepEqual(results.map(r => r.suggestions), [accessoryIdeas, accessoryIdeas, otherIdeas]);
  assert.equal(h.requests.length, 2);
  const cache = JSON.parse(await readFile(path.join(h.dataDir, 'outfit-accessories.json'), 'utf8'));
  assert.deepEqual(Object.keys(cache.outfits).sort(), ['original-1', 'original-2']);
  assert.deepEqual(cache.outfits['original-1'].suggestions, accessoryIdeas);
  assert.deepEqual(cache.outfits['original-2'].suggestions, otherIdeas);
});

test("accessory suggestions invalidate on photo or model change", async (t) => {
  const h = await harness(t, { analysis: () => Response.json({ output_text: JSON.stringify({ suggestions: accessoryIdeas }) }) });
  const endpoint = `${API}/original-1/accessories`;
  await h.request('POST', endpoint, {});
  const changedPhoto = await h.image('#123456');
  await writeFile(path.join(h.dataDir, 'outfit-images/original-1.png'), changedPhoto);
  assert.equal((await h.request('GET', endpoint)).suggestions, null);
  await h.request('POST', endpoint, {});
  const cacheFile = path.join(h.dataDir, 'outfit-accessories.json');
  const cache = JSON.parse(await readFile(cacheFile, 'utf8'));cache.outfits['original-1'].model = 'old-vision';await writeFile(cacheFile, JSON.stringify(cache));
  assert.equal((await h.request('GET', endpoint)).suggestions, null);
  await h.request('POST', endpoint, {});
  assert.equal(h.requests.length, 3);
  assert.deepEqual(await readFile(path.join(h.dataDir, 'outfit-images/original-1.png')), changedPhoto);
});

test("invalid, missing and cross-site accessory requests cannot call the provider", async (t) => {
  const h = await harness(t, { env: { OPENAI_API_KEY: '' } });
  await h.request('POST', `${API}/unknown/accessories`, {}, 404);
  await h.request('POST', `${API}/original-1/accessories`, {}, 403, { origin: 'https://other.invalid' });
  await h.request('POST', `${API}/original-1/accessories`, {}, 503);
  assert.equal(h.requests.length, 0);
});

test("accessory provider failures and malformed output are retryable without changing photos", async (t) => {
  const h = await harness(t, { analysis: () => Response.json({ error: { message: 'private provider message' } }, { status: 503 }) });
  const endpoint = `${API}/original-1/accessories`;
  const failed = await h.request('POST', endpoint, {}, 502);
  assert.ok(!failed.error.includes('private provider message'));
  for (const suggestions of [[], ['one'], ['same', 'same'], ['one', 2], ['one\ntwo', 'three']]) {
    h.setAnalysis(() => Response.json({ output_text: JSON.stringify({ suggestions }) }));
    await h.request('POST', endpoint, {}, 502);
    const state = await h.request('GET', endpoint);
    assert.equal(state.suggestions, null);assert.equal(state.generating, false);
  }
  h.setAnalysis(() => Response.json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify({ suggestions: accessoryIdeas }) }] }] }));
  assert.deepEqual((await h.request('POST', endpoint, {})).suggestions, accessoryIdeas);
  assert.deepEqual(await readFile(path.join(h.dataDir, 'outfit-images/original-1.png')), h.output);
});

test("accessory response cannot be saved across an outfit photo change or restart", async (t) => {
  let release;
  const h = await harness(t, { analysis: () => new Promise(resolve => { release = () => resolve(Response.json({ output_text: JSON.stringify({ suggestions: accessoryIdeas }) })); }) });
  const endpoint = `${API}/original-1/accessories`;
  const changed = h.request('POST', endpoint, {}, 409);
  await untilDispatched(changed, () => release);
  assert.equal((await h.request('GET', endpoint)).generating, true);
  await writeFile(path.join(h.dataDir, 'outfit-images/original-1.png'), await h.image('#445566'));
  release();await changed;
  release = null;
  const interrupted = h.request('POST', endpoint, {}, null);
  await untilDispatched(interrupted, () => release);
  await h.restart({ viteOrder: true, freshModule: true });
  assert.equal((await interrupted).status, 503);
  release();await delay(10);
  const state = await h.request('GET', endpoint);
  assert.equal(state.suggestions, null);assert.equal(state.generating, false);
});

test("refused outfit photos expose the sent prompt and accept a manual photo through review without more model calls", async (t) => {
  const h = await harness(t, { edit: () => Response.json({ error: { code: "moderation_blocked", message: "Refused" } }, { status: 400 }) });
  const job = await h.settled((await h.create()).id);
  const outfit = job.outfits[0];
  assert.equal(outfit.status, "failed");
  assert.equal(outfit.generationPrompt, h.requests.find((entry) => entry.kind === "edit").form.get("prompt"));
  const calls = h.requests.length;
  const invalid = { imageDataUrl: `data:image/png;base64,${(await h.image("#887766", 900, 600)).toString("base64")}` };
  await h.action(job, outfit, "upload", invalid, 400);
  assert.equal((await h.request("GET", `${API}/jobs/${job.id}`)).outfits[0].status, "failed");
  const input = { imageDataUrl: `data:image/png;base64,${(await h.image("#887766", 1024, 1024)).toString("base64")}` };
  const uploaded = await h.action(job, outfit, "upload", input);
  assert.equal(uploaded.outfits[0].status, "review");
  assert.equal(uploaded.outfits[0].source, "uploaded");
  assert.equal(uploaded.outfits[0].previousImage, null, "an upload is not a regeneration to compare");
  assert.equal((await h.request("GET", API)).outfits.length, h.originals.length);
  const variant = await h.request("GET", `${uploaded.outfits[0].image}?format=webp&w=640`, undefined, null);
  assert.equal(variant.headers["content-type"], "image/webp");
  assert.equal((await sharp(variant.result).metadata()).width, 640);
  await h.restart();
  const restored = await h.request("GET", `${API}/jobs/${job.id}`);
  assert.equal(restored.outfits[0].image, uploaded.outfits[0].image);
  await h.action(job, outfit, "reject");
  assert.equal((await h.request("GET", API)).outfits.length, h.originals.length);
  const replacement = await h.action(job, outfit, "upload", input);
  assert.notEqual(replacement.outfits[0].image, uploaded.outfits[0].image);
  const approved = await h.action(job, outfit, "approve");
  assert.equal(approved.outfits[0].status, "accepted");
  const collection = await h.request("GET", API);
  assert.equal(collection.outfits.length, h.originals.length + 1);
  assert.equal(h.requests.length, calls);
  await h.action(job, outfit, "upload", input, 409);
  assert.equal((await sharp(await h.request("GET", `${approved.outfits[0].image}?format=webp&w=640`)).metadata()).format, "webp");
  const telemetry = await readTelemetry(h.dataDir);
  assert.equal(telemetry.filter(event => event.kind === "attempt").length, 1);
  assert.equal(telemetry.find(event => event.kind === "attempt").outcome, "refused");
  assert.equal(telemetry.filter(event => event.action === "uploaded").length, 2);
  assert.equal(summarizeTelemetry(telemetry).overall.manualAfterRefusalEpisodes, 1);
  assert.equal(summarizeTelemetry(telemetry).overall.manualApprovedEpisodes, 1);

});

test("reading outfit settings transfers no image bytes and real generation still validates images",async t=>{
  const {withStorage}=await import('./storage-fs.mjs');
  const h=await harness(t);const imageReads=[];
  const tracking={...fs,readFile:async(file,...args)=>{if(/\.(png|jpe?g|webp)$/i.test(file))imageReads.push(file);return fs.readFile(file,...args)}};
  const config=await withStorage(tracking,()=>h.request('GET',`${API}/config`));
  assert.equal(config.counts.upperbody,6);assert.equal(config.availableCombinations,18);
  assert.deepEqual(imageReads,[],'a settings request must not download full-resolution wardrobe/reference images');
  assert.equal(h.requests.length,0,'reading settings must not call a paid provider');
  await writeFile(path.join(h.dataDir,'imported','top-6.png'),'damaged image');
  await writeFile(path.join(h.dataDir,'library.json'),JSON.stringify(h.items.map(item=>item.id==='top-5'?{...item,hidden:true}:item)));
  const refreshed=await withStorage(tracking,()=>h.request('GET',`${API}/config`));
  assert.equal(refreshed.counts.upperbody,5,'metadata updates and hidden records are resolved on every request');
  assert.deepEqual(imageReads,[],'refreshed settings still download no images');
  const created=await withStorage(tracking,()=>h.create());await h.settled(created.id);
  assert.ok(imageReads.some(file=>path.basename(file)==='top-3.png'),'generation retains image validation');
  const prompt=h.requests.find(r=>r.kind==='analysis').request.input[0].content[0].text;
  assert.ok(!prompt.includes('top-6'),'damaged images are excluded before paid curation');
  assert.ok(!prompt.includes('top-5'),'hidden images are excluded before paid curation');
});

test('empty accessory suggestions validate the saved image path without downloading it',async t=>{
  const {withStorage}=await import('./storage-fs.mjs');const h=await harness(t);let images=0;
  const tracking={...fs,readFile:async(file,...args)=>{if(/\.png$/i.test(file))images++;return fs.readFile(file,...args)}};
  const status=await withStorage(tracking,()=>h.request('GET',`${API}/original-1/accessories`));
  assert.equal(status.suggestions,null);assert.equal(images,0);
  await withStorage(tracking,()=>h.request('GET',`${API}/missing/accessories`,undefined,404));
  await rm(path.join(h.dataDir,'outfit-images','original-1.png'));
  await withStorage(tracking,()=>h.request('GET',`${API}/original-1/accessories`,undefined,404));assert.equal(images,0);
});


test("outfit planning and cached accessories use text while photographs use images", async t => {
  const reservations = [];
  const h = await harness(t, { beforePaidCall: async kind => reservations.push(kind) });
  const job = await h.create();
  assert.equal((await h.settled(job.id)).status, "review");
  assert.deepEqual(reservations, ["text", "image"]);
  h.setAnalysis(() => Response.json({ output_text: JSON.stringify({ suggestions: accessoryIdeas }) }));
  await h.request("POST", `${API}/original-1/accessories`, {});
  await h.request("POST", `${API}/original-1/accessories`, {});
  assert.deepEqual(reservations, ["text", "image", "text"], "cache hit consumes no allowance");
});

test("an exhausted image allowance stops the image dispatch after text planning", async t => {
  const h = await harness(t, { beforePaidCall: async kind => {
    if (kind === "image") throw Object.assign(new Error("Image allowance reached"), { status: 429 });
  } });
  const job = await h.settled((await h.create()).id);
  assert.equal(job.outfits[0].status, "failed");
  assert.equal(job.outfits[0].error, "Image allowance reached");
  assert.equal(h.requests.length, 1);
  assert.deepEqual(await readTelemetry(h.dataDir), []);
});


test("telemetry links image retries across restarts and starts a new episode after success", async t => {
  const h = await harness(t, { edit: () => Response.json({ error: { code: "content_policy_violation" } }, { status: 400 }) });
  const job = await h.settled((await h.create()).id);
  await h.restart();
  await h.action(job, job.outfits[0], "reject");
  h.setEdit(null);
  await h.action(job, job.outfits[0], "retry");
  const recovered = await h.settled(job.id);
  const records = await readTelemetry(h.dataDir);
  assert.deepEqual(records.sort((a, b) => a.attemptNumber - b.attemptNumber).map(e => e.outcome), ["refused", "succeeded"]);
  assert.deepEqual(records.map(e => e.attemptNumber), [1, 2]);
  assert.equal(records[0].episodeId, records[1].episodeId);
  assert.equal(summarizeTelemetry(records).overall.eventualRetryRecovery.rate, 1);
  await h.action(recovered, recovered.outfits[0], "retry", { prompt: "Different scene" });
  await h.settled(job.id);
  const revised = await readTelemetry(h.dataDir);
  assert.equal(summarizeTelemetry(revised).overall.imageEpisodes, 2);
  assert.equal(revised.filter(e => e.attemptNumber === 1).length, 2);
});

test("approving an uploaded candidate from before telemetry creates a valid approval-only event", async t => {
  const h = await harness(t, { edit: () => Response.json({ error: { code: 'moderation_blocked' } }, { status: 400 }) });
  const job = await h.settled((await h.create()).id);
  const outfit = job.outfits[0];
  await h.action(job, outfit, 'upload', { imageDataUrl: `data:image/png;base64,${(await h.image('#887766', 512, 512)).toString('base64')}` });
  const file = path.join(h.dataDir, 'outfit-jobs', job.id, 'job.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  for (const key of Object.keys(saved.outfits[0].internal).filter(key => key.startsWith('telemetry'))) delete saved.outfits[0].internal[key];
  await writeFile(file, JSON.stringify(saved));
  await rm(path.join(h.dataDir, 'generation-telemetry'), { recursive: true });
  await h.restart();
  await h.action(job, outfit, 'approve');
  const records = await readTelemetry(h.dataDir);
  assert.equal(records.length, 1);
  assert.equal(records[0].action, 'approved');
  assert.equal(records[0].garments.length, outfit.garmentIds.length);
  assert.equal(summarizeTelemetry(records).overall.imageEpisodes, 0);
});

const outfitMarks = async () => `data:image/png;base64,${(await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="16" fill="none" stroke="#ff0000" stroke-width="4"/></svg>')).png().toBuffer()).toString("base64")}`;

test("every outfit image request sets low moderation and leaves complexity to the model unless configured", async (t) => {
  const h = await harness(t);
  await h.settled((await h.create()).id);
  const edit = h.requests.find((item) => item.kind === "edit");
  assert.equal(edit.form.get("model"), "gpt-image-2.6-sunburst");
  assert.match(edit.form.get("prompt"), /natural, unposed stance/);
  assert.doesNotMatch(edit.form.get("prompt"), /mostly front-facing/);
  assert.equal(edit.form.get("moderation"), "low");
  assert.equal(edit.form.has("complexity"), false);
  assert.equal(edit.form.has("markup"), false);
});

test("outfit complexity applies to 2.6 models but never reaches a model that rejects it", async (t) => {
  for (const [model, expected] of [["gpt-image-2.6-sunburst", "medium"], ["gpt-image-2.5-sunburst", null]]) {
    const h = await harness(t, { env: { OPENAI_MODELED_MODEL: model, OPENAI_MODELED_COMPLEXITY: "medium" } });
    await h.settled((await h.create()).id);
    assert.equal(h.requests.find((item) => item.kind === "edit").form.get("complexity"), expected);
    await h.close();
  }
});

test("a marked outfit edit sends the photo first with its marks, then clears them after success", async (t) => {
  const h = await harness(t, { env: { OPENAI_MODELED_MODEL: "gpt-image-2.6-sunburst" } });
  const job = await h.settled((await h.create()).id);
  const outfit = job.outfits[0];
  const photo = await readFile(path.join(h.dataDir, "outfit-jobs", job.id, path.basename(outfit.image)));
  const body = { prompt: "Remove the invented zip.", markup: await outfitMarks(), baseImage: outfit.image };

  await h.action(job, outfit, "retry", { ...body, baseImage: "/api/outfits/jobs/other/assets/other.png" }, 409);
  await h.action(job, outfit, "retry", { ...body, prompt: "   " }, 400);
  await h.action(job, outfit, "retry", { ...body, markup: "data:image/jpeg;base64,AAAA" }, 400);
  const editsBefore = h.requests.filter((item) => item.kind === "edit").length;
  assert.equal((await h.request("GET", `${API}/jobs/${job.id}`)).outfits[0].status, "review", "rejected marks leave the review untouched");

  await h.action(job, outfit, "retry", body);
  const edited = await h.settled(job.id);
  const edits = h.requests.filter((item) => item.kind === "edit");
  assert.equal(edits.length, editsBefore + 1);
  const edit = edits.at(-1);
  assert.deepEqual(edit.images.map((image) => image.name).slice(0, 2), ["marked-photo.png", "identity.png"]);
  assert.ok(!edit.images.some((image) => image.name === "previous-attempt.png"));
  assert.deepEqual(await sharp(edit.images[0].bytes).raw().toBuffer(), await sharp(photo).raw().toBuffer());
  const markup = edit.form.get("markup");
  const sent = await sharp(Buffer.from(await markup.arrayBuffer())).metadata();
  const base = await sharp(photo).metadata();
  assert.deepEqual([sent.format, sent.width, sent.height, sent.hasAlpha], ["png", base.width, base.height, true]);
  assert.equal(edit.form.get("complexity"), "low");
  assert.equal(edit.form.get("moderation"), "low");
  assert.match(edit.form.get("prompt"), /^Edit Image 1,/);
  assert.match(edit.form.get("prompt"), /Requested change in the marked area: Remove the invented zip\./);
  assert.match(edit.form.get("prompt"), /Image 2: identity reference/);
  assert.match(edit.form.get("prompt"), /Image 3: exact top garment reference/);
  assert.equal(edited.outfits[0].status, "review");
  assert.ok(!JSON.stringify(edited).includes("markup-"), "the marks file is not exposed to the client");

  const persisted = JSON.parse(await readFile(path.join(h.dataDir, "outfit-jobs", job.id, "job.json"), "utf8"));
  assert.equal(persisted.outfits[0].internal.markup, undefined);
  await h.action(edited, edited.outfits[0], "retry", { prompt: "Try a different pose" });
  await h.settled(job.id);
  const plain = h.requests.filter((item) => item.kind === "edit").at(-1);
  assert.equal(plain.form.has("markup"), false, "a later plain retry does not reuse old marks");
  assert.equal(plain.images[0].name, "identity.png");
  assert.equal(plain.images.at(-1).name, "previous-attempt.png");
});

for (const [route, keepsMarks] of [["collection retry keeps", true], ["plain explicit retry drops", false]]) test(`a ${route} the marks of a failed marked edit`, async (t) => {
  const h = await harness(t);
  const job = await h.settled((await h.create()).id);
  const outfit = job.outfits[0];
  h.setEdit(() => Response.json({ error: { code: "moderation_blocked", moderation_details: { moderation_stage: "output", categories: ["sexual"] } } }, { status: 400 }));
  await h.action(job, outfit, "retry", { prompt: "Remove the zip.", markup: await outfitMarks(), baseImage: outfit.image });
  const failed = await h.settled(job.id);
  assert.equal(failed.outfits[0].status, "failed");
  assert.match(failed.outfits[0].error, /safety checks blocked the generated image/);
  assert.doesNotMatch(failed.outfits[0].error, /sexual/);
  h.setEdit(undefined);
  if (keepsMarks) await h.request("POST", `${API}/jobs/${job.id}/retry`, {}, 202);
  else await h.action(job, outfit, "retry", {});
  assert.equal((await h.settled(job.id)).outfits[0].status, "review");
  const edits = h.requests.filter((item) => item.kind === "edit");
  assert.equal(edits.length, 3, "the first photo, the failed marked edit and this retry");
  assert.equal(edits[2].form.has("markup"), keepsMarks);
  assert.equal(edits[2].images[0].name, keepsMarks ? "marked-photo.png" : "identity.png");
});

for (const [missing, label] of [["base", "photo"], ["file", "markup"]]) test(`collection retry stops before dispatch when the marked edit's ${label} is missing`, async (t) => {
  const h = await harness(t);
  const job = await h.settled((await h.create()).id);
  const outfit = job.outfits[0];
  h.setEdit(() => Response.json({ error: { code: "server_error" } }, { status: 500 }));
  await h.action(job, outfit, "retry", { prompt: "Fix the collar.", markup: await outfitMarks(), baseImage: outfit.image });
  assert.equal((await h.settled(job.id)).outfits[0].status, "failed");
  const dir = path.join(h.dataDir, "outfit-jobs", job.id);
  const saved = JSON.parse(await readFile(path.join(dir, "job.json"), "utf8"));
  await rm(path.join(dir, saved.outfits[0].internal.markup[missing]));
  const before = h.requests.length;
  h.setEdit(undefined);
  await h.request("POST", `${API}/jobs/${job.id}/retry`, {}, 202);
  const retried = (await h.settled(job.id)).outfits[0];
  assert.equal(retried.status, "failed");
  assert.equal(retried.error, "The marked photo is no longer available. Mark it again or regenerate this photo.");
  assert.equal(h.requests.length, before);
});

test("an uploaded photo can be marked, but uploading discards marks for the photo it replaces", async (t) => {
  const h = await harness(t);
  const job = await h.settled((await h.create()).id);
  h.setEdit(() => Response.json({ error: { code: "server_error" } }, { status: 500 }));
  const outfit = job.outfits[0];
  await h.action(job, outfit, "retry", { prompt: "Fix the collar.", markup: await outfitMarks(), baseImage: outfit.image });
  const failed = await h.settled(job.id);
  const savedMarks = async () => JSON.parse(await readFile(path.join(h.dataDir, "outfit-jobs", job.id, "job.json"), "utf8")).outfits[0].internal.markup;
  assert.ok(await savedMarks(), "the failed edit keeps its marks");
  const uploaded = await h.action(failed, failed.outfits[0], "upload", { imageDataUrl: `data:image/png;base64,${(await h.image("#887766", 1024, 1024)).toString("base64")}` });
  assert.equal(await savedMarks(), undefined, "the upload discards marks drawn on the old photo");
  const current = uploaded.outfits[0];
  h.setEdit(undefined);
  await h.request("POST", `${API}/jobs/${job.id}/outfits/${current.id}/retry`, { prompt: "Fix the collar.", markup: await outfitMarks(), baseImage: current.image }, 202);
  await h.settled(job.id);
  const edit = h.requests.filter((item) => item.kind === "edit").at(-1);
  assert.equal(edit.images[0].name, "marked-photo.png");
  const sent = await sharp(Buffer.from(await edit.form.get("markup").arrayBuffer())).metadata();
  assert.deepEqual([sent.width, sent.height], [1024, 1024], "marks are scaled to the uploaded photo");
});

test("collection retry enforces pair reservations just like individual retry while keeping eligible looks retryable", async (t) => {
  let editCalls = 0;
  const h = await harness(t, {
    analysis: [plan(1, ["top-3", "bottom-1"]), plan(2, ["top-4", "bottom-2"])],
    edit: () => {
      editCalls++;
      return Response.json({ error: { message: "Temporary error" } }, { status: 503 });
    },
  });
  const job = await h.settled((await h.create(2)).id);
  assert.equal(job.status, "failed");
  assert.equal(editCalls, 2);

  // Save a deliberate variation claiming top-3 + bottom-1 while outfit 1 is failed.
  await h.request("POST", `${API}/original-1/variations`, {
    requestId: "11111111-1111-4111-8111-111111111111",
    name: "Variation claiming top-3 + bottom-1",
    expectedGarmentIds: h.originals[0].garmentIds,
    expectedImage: h.originals[0].image,
    replacedGarmentId: "top-1",
    replacementGarmentId: "top-3",
  });

  h.setEdit(undefined);
  const callsBefore = h.requests.filter((item) => item.kind === "edit").length;
  // Both individual retry and batch collection retry must reject with 409 without spending.
  await h.action(job, job.outfits[0], "retry", {}, 409);
  await h.request("POST", `${API}/jobs/${job.id}/retry`, {}, 409);
  assert.equal(h.requests.filter((item) => item.kind === "edit").length, callsBefore);
  assert.equal((await h.request("GET", `${API}/jobs/${job.id}`)).outfits[0].status, "failed");

  // The still-eligible failed look remains individually retryable.
  await h.action(job, job.outfits[1], "retry", {}, 202);
  const settled = await h.settled(job.id);
  assert.equal(settled.outfits[1].status, "review");
  assert.equal(settled.outfits[0].status, "failed");
});

test("manual upload after rejecting a generated success starts a separate episode, unlike upload after refusal", async (t) => {
  const h = await harness(t, { analysis: [plan(1, ["top-3", "bottom-1"]), plan(2, ["top-4", "bottom-2"])] });
  const uploadData = `data:image/png;base64,${(await h.image("#776655", 1024, 1024)).toString("base64")}`;

  // First outfit succeeds -> reject -> restart -> upload -> approve.
  let callIndex = 0;
  h.setEdit(() => {
    callIndex++;
    if (callIndex === 2) return Response.json({ error: { code: "moderation_blocked", message: "Refused" } }, { status: 400 });
    return Response.json({ data: [{ b64_json: h.output.toString("base64") }] });
  });
  const job = await h.settled((await h.create(2)).id);
  const [succeeded, refused] = job.outfits;
  assert.equal(succeeded.status, "review");
  assert.equal(refused.status, "failed");

  await h.action(job, succeeded, "reject");
  await h.action(job, refused, "reject");
  await h.restart();

  const refreshed = await h.request("GET", `${API}/jobs/${job.id}`);
  await h.action(refreshed, refreshed.outfits[0], "upload", { imageDataUrl: uploadData });
  await h.action(refreshed, refreshed.outfits[0], "approve");
  await h.action(refreshed, refreshed.outfits[1], "upload", { imageDataUrl: uploadData });
  await h.action(refreshed, refreshed.outfits[1], "approve");

  const records = await readTelemetry(h.dataDir);
  const attempts = records.filter((r) => r.kind === "attempt");
  const manuals = records.filter((r) => r.kind === "manual");
  const successAttempt = attempts.find((r) => r.outfitId === succeeded.id);
  const refusalAttempt = attempts.find((r) => r.outfitId === refused.id);
  const successManuals = manuals.filter((r) => r.outfitId === succeeded.id);
  const refusalManuals = manuals.filter((r) => r.outfitId === refused.id);

  assert.equal(successManuals.length, 2);
  assert.ok(successManuals.every((r) => r.episodeId !== successAttempt.episodeId), "upload after rejected success uses a new manual episode");
  assert.equal(new Set(successManuals.map((r) => r.episodeId)).size, 1);

  assert.equal(refusalManuals.length, 2);
  assert.ok(refusalManuals.every((r) => r.episodeId === refusalAttempt.episodeId), "upload after rejected refusal stays in the refusal episode");

  const summary = summarizeTelemetry(records);
  assert.equal(summary.overall.manualAfterRefusalEpisodes, 1);
  assert.equal(summary.overall.manualFallbackUsage.numerator, 1);
  assert.equal(summary.overall.manualFallbackUsage.denominator, 1);
});

test("symlinked data root with a numbered default excludes the duplicate across import, outfits and shopping", async (t) => {
  const { wardrobeImportApi } = await import("./import-job-api.mjs");
  const { wardrobeOutfitApi } = await import("./outfit-api.mjs");
  const { wardrobeShoppingApi } = await import("./shopping-api.mjs");
  const { Readable } = await import("node:stream");

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wardrobe-symlink-refs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const realData = path.join(root, "real-data");
  const aliasData = path.join(root, "alias-data");
  await mkdir(path.join(realData, "imported"), { recursive: true });
  const png = await sharp({ create: { width: 80, height: 100, channels: 3, background: "#8899aa" } }).png().toBuffer();
  await writeFile(path.join(realData, "model-reference-2.png"), png);
  await writeFile(path.join(realData, "model-reference-3.png"), png);
  await writeFile(path.join(realData, "library.json"), "[]");
  await symlink(realData, aliasData);

  const env = {
    OPENAI_API_KEY: "test-key",
    WARDROBE_DATA_DIR: "alias-data",
    WARDROBE_MODEL_REFERENCE: "alias-data/model-reference-2.png",
  };
  const callPlugin = async (plugin, method, url, expectedStatus = 200) => {
    let handler;
    plugin.configureServer({ middlewares: { use(fn) { handler = fn; } } });
    const req = Readable.from([]);
    Object.assign(req, { method, url, headers: { host: "localhost:5173" } });
    let body;
    const res = { statusCode: 200, setHeader() {}, end(value) { body = Buffer.isBuffer(value) ? value : JSON.parse(value); } };
    await handler(req, res, () => assert.fail("Unexpected fallthrough"));
    assert.equal(res.statusCode, expectedStatus, `${method} ${url}: ${JSON.stringify(body)}`);
    return body;
  };

  const importPlugin = wardrobeImportApi({ env });
  const outfitPlugin = wardrobeOutfitApi({ env });
  const shoppingPlugin = wardrobeShoppingApi({ env });
  await Promise.all([importPlugin, outfitPlugin, shoppingPlugin].map((p) => p.configResolved({ root })));
  t.after(() => Promise.all([outfitPlugin.closeBundle?.(), shoppingPlugin.closeBundle?.()]));

  const [importCfg, outfitCfg, shoppingCfg] = await Promise.all([
    callPlugin(importPlugin, "GET", "/api/import/config"),
    callPlugin(outfitPlugin, "GET", "/api/outfits/config"),
    callPlugin(shoppingPlugin, "GET", "/api/shopping/config"),
  ]);
  for (const cfg of [importCfg, outfitCfg, shoppingCfg]) {
    assert.deepEqual(cfg.modelReferences.map((r) => r.id), ["default", "model-reference-3"]);
  }
  await callPlugin(importPlugin, "GET", "/api/import/model-references/default", 200);
  await callPlugin(importPlugin, "GET", "/api/import/model-references/model-reference-3", 200);
  await callPlugin(importPlugin, "GET", "/api/import/model-references/model-reference-2", 400);

  // External default outside dataDir keeps all numbered references.
  const externalPath = path.join(root, "external-default.png");
  await writeFile(externalPath, png);
  const extEnv = { ...env, WARDROBE_MODEL_REFERENCE: "external-default.png" };
  const extImport = wardrobeImportApi({ env: extEnv });
  const extOutfit = wardrobeOutfitApi({ env: extEnv });
  const extShopping = wardrobeShoppingApi({ env: extEnv });
  await Promise.all([extImport, extOutfit, extShopping].map((p) => p.configResolved({ root })));
  t.after(() => Promise.all([extOutfit.closeBundle?.(), extShopping.closeBundle?.()]));
  for (const [plugin, url] of [[extImport, "/api/import/config"], [extOutfit, "/api/outfits/config"], [extShopping, "/api/shopping/config"]]) {
    const cfg = await callPlugin(plugin, "GET", url);
    assert.deepEqual(cfg.modelReferences.map((r) => r.id), ["default", "model-reference-2", "model-reference-3"]);
  }
});

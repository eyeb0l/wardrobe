import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import * as fs from "node:fs/promises";
import { wardrobeDiscoveryApi } from "./outfit-discovery-api.mjs";
import { harness } from "./test-helpers/outfit-harness.mjs";
import { decisionsResponse, decisionMetadata } from "./test-helpers/decisions-response.mjs";
import { withStorage } from "./storage-fs.mjs";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const API = "/api/outfits/discovery";
const TEST_BASE_URL = "https://discovery-test.invalid/v1";
async function setup(t, options = {}) {
  const h = await harness(t);
  await h.close();
  const calls = [], charges = [];
  const env = { WARDROBE_DATA_DIR: h.dataDir, WARDROBE_DECISIONS_ENABLED: "1", OPENAI_API_KEY: "fake-test-key", OPENAI_API_BASE_URL: TEST_BASE_URL, ...options.env };
  const expectedUrl = `${env.OPENAI_API_BASE_URL.replace(/\/$/, "")}/decisions`;
  const make = () => wardrobeDiscoveryApi({ env, timeoutMs: options.timeoutMs, beforePaidCall: async (kind) => { charges.push(kind); }, fetch: async (url, init) => {
    assert.equal(url, expectedUrl);
    const body = JSON.parse(init.body); calls.push(body);
    if (options.fetch) return options.fetch(body);
    return Response.json(decisionsResponse(body));
  } });
  let plugin = make();
  await plugin.configResolved({ root: h.root });
  const request = (route = "rank", payload = { brief: "Dinner" }, status = 200, headers = {}) => h.requestPlugin(plugin, "POST", `${API}/${route}`, payload, status, { "content-type": "application/json", ...headers });
  return { ...h, calls, charges, request, get plugin() { return plugin; }, config: () => h.requestPlugin(plugin, "GET", `${API}/config`), restart: async () => { plugin = make(); await plugin.configResolved({ root: h.root }); } };
}

const sentImages = (body) => body.input[0].content.filter((item) => item.type === "input_image").map((item) => item.image_url);

test("image-aware discovery survives hosted instances, counts dispatches and invalidates edits", async (t) => {
  const h = await setup(t);
  const reads = [];
  const store = { ...fs, readFile: async (file, ...args) => { reads.push(file); return fs.readFile(file, ...args); } };
  const before = await fs.readFile(path.join(h.dataDir, "outfits.json"), "utf8");
  assert.deepEqual(await h.config(), { enabled: true, ready: true });
  const result = await withStorage(store, () => h.request());
  assert.equal(result.candidateCount, 6); assert.equal(result.rankedIds.length, 6);
  assert.equal(result.inputTokens, 6 * 123);
  assert.equal(result.scoringMethod, "absolute");
  assert.deepEqual(h.charges, Array(6).fill("text"));
  const sent = JSON.stringify(h.calls[0]);
  assert.match(sent, /data:image\/jpeg;base64/);
  assert.doesNotMatch(sent, /\/api\/import|model-reference|fake-test-key/);
  assert.equal(decisionMetadata(h.calls[0]).candidates[0].garments[0].category, "top");
  for (const file of ["outfit-images/original-1.png", "imported/top-1.png"]) assert.ok(reads.some((read) => String(read).endsWith(path.normalize(file))), file);
  for (const call of h.calls) assert.deepEqual([sentImages(call).length, new Set(sentImages(call)).size], [3, 3], "the saved photo, top and bottom are each sent once");
  await h.restart();
  assert.equal((await h.request()).cached, true);
  assert.equal(h.calls.length, 6);
  const changed = structuredClone(h.items);
  changed[0].name = "Renamed blouse"; changed[0].revision = 2;
  await fs.writeFile(path.join(h.dataDir, "library.json"), JSON.stringify(changed));
  await h.request(); assert.equal(h.calls.length, 12);
  changed[0].hidden = true;
  await fs.writeFile(path.join(h.dataDir, "library.json"), JSON.stringify(changed));
  const filtered = await h.request();
  assert.equal(filtered.candidateCount, 2);
  assert.deepEqual([...filtered.rankedIds].sort(), ["original-5", "original-6"]);
  assert.equal(await fs.readFile(path.join(h.dataDir, "outfits.json"), "utf8"), before);
});

test("swaps only propose owned alternatives in the chosen category and keep the rest fixed", async (t) => {
  const h = await setup(t);
  const result = await h.request("swaps", { brief: "Less formal", outfitId: "original-1", garmentId: "top-1" });
  assert.equal(result.candidateCount, 5);
  assert.deepEqual([...result.rankedIds].sort(), ["top-2", "top-3", "top-4", "top-5", "top-6"]);
  assert.deepEqual(decisionMetadata(h.calls[0]).context.fixedPieces.map(({ id }) => id), ["bottom-1"]);
  assert.equal(decisionMetadata(h.calls[0]).context.original.id, "top-1");
  await h.request("swaps", { brief: "Dinner", outfitId: "not-saved", garmentId: "top-1" }, 409);
  await h.request("swaps", { brief: "Dinner", outfitId: "original-1", garmentId: "top-6" }, 400);
  assert.equal(h.calls.length, 5);
});

test("deletions during an in-flight search never publish stale recommendations", async (t) => {
  let reached, release;
  const started = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const h = await setup(t, { fetch: async (body) => { reached(); await gate; return Response.json(decisionsResponse(body)); } });
  const pending = h.request("rank", { brief: "Dinner" }, 409);
  await started;
  await fs.unlink(path.join(h.dataDir, "imported", "top-1.png"));
  release();
  const failed = await pending;
  assert.match(failed.error, /changed|unavailable/); assert.equal(failed.rankings, undefined);
  const fresh = await h.request();
  assert.equal(fresh.candidateCount, 2);
});

test("empty inventory and unknown evidence have explicit empty results", async (t) => {
  const h = await setup(t, { fetch: async (body) => {
    const value = decisionsResponse(body);
    for (const answer of value.answers) {
      if (answer.name.startsWith("evidence")) answer.choice = "unknown";
    }
    return Response.json(value);
  } });
  const result = await h.request();
  assert.deepEqual(result.rankedIds, []); assert.equal(result.unknownCount, 6);
  await fs.writeFile(path.join(h.dataDir, "library.json"), "[]");
  assert.equal((await h.request()).candidateCount, 0);
  assert.equal(h.calls.length, 6);
});

test("feature gates, origins, methods and input limits are enforced before paid work", async (t) => {
  const h = await setup(t);
  await h.request("rank", { brief: "Dinner" }, 403, { origin: "https://attacker.invalid" });
  await h.request("rank", { brief: "Dinner" }, 403, { "sec-fetch-site": "cross-site" });
  await h.request("rank", { brief: "Dinner" }, 415, { "content-type": "text/plain" });
  for (const body of [[], null, "not json", { brief: "" }, { brief: "x".repeat(501) }]) await h.request("rank", body, 400);
  await h.request("rank", { brief: "x".repeat(5000) }, 413);
  await h.requestPlugin(h.plugin, "GET", `${API}/rank`, undefined, 405);
  assert.deepEqual([h.calls.length, h.charges.length], [0, 0]);
  const disabled = await setup(t, { env: { WARDROBE_DECISIONS_ENABLED: "0" } });
  assert.deepEqual(await disabled.config(), { enabled: false, ready: false });
  await disabled.request("rank", { brief: "Dinner" }, 503);
  assert.equal(disabled.calls.length, 0);
});

test("large collections judge every candidate independently and reuse cached judgments", async (t) => {
  const h = await setup(t);
  const outfits = Array.from({ length: 30 }, (_, index) => ({ ...h.originals[index % 6], id: `many-${index}`, name: `Look ${index}` }));
  await fs.writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits }));
  const result = await h.request();
  assert.equal(result.candidateCount, 30); assert.equal(result.rankings.length, 30);
  assert.equal(h.calls.length, 30);
  assert.ok(h.calls.every(call => decisionMetadata(call).candidates.length === 1 && decisionMetadata(call).context.comparisonStage === "absolute"));
  assert.equal(h.calls.at(-1).input[0].content[0].type, "input_text");
  assert.equal(h.charges.length, 30);
  const repeated = await h.request();
  assert.equal(repeated.cached, true); assert.equal(repeated.inputTokens, 0);
  assert.equal(h.charges.length, 30);
});

test("two independent judgments overlap and merge canonically despite reversed completion", async t => {
  const started = Array.from({ length: 4 }, () => Promise.withResolvers());
  const gates = started.map(() => Promise.withResolvers());
  let active = 0, peak = 0;
  const h = await setup(t, { fetch: async body => {
    const metadata = decisionMetadata(body);
    assert.equal(metadata.candidates.length, 1); assert.equal(metadata.context.comparisonStage, "absolute");
    const index = Number(metadata.candidates[0].id.split("-")[1]);
    peak = Math.max(peak, ++active); started[index].resolve();
    try { await gates[index].promise; return Response.json(decisionsResponse(body)); }
    finally { active--; }
  } });
  const outfits = Array.from({ length: 4 }, (_, index) => ({ ...h.originals[index], id: `parallel-${index}` }));
  await fs.writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits: outfits.reverse() }));
  const pending = h.request();
  await Promise.all(started.slice(0, 2).map(item => item.promise));
  assert.equal(h.calls.length, 2);
  gates[1].resolve(); await started[2].promise;
  gates[2].resolve(); await started[3].promise;
  gates[3].resolve(); gates[0].resolve();
  const result = await pending;
  assert.equal(peak, 2);
  assert.deepEqual(result.rankings.map(row => row.id), ["parallel-0", "parallel-1", "parallel-2", "parallel-3"]);
  assert.deepEqual(result.rankedIds, result.rankings.map(row => row.id));
  assert.equal(result.inputTokens, 4 * 123); assert.equal(h.charges.length, 4);
  assert.equal((await h.request()).cached, true); assert.equal(h.charges.length, 4);
});

test("one shared discovery deadline stops remaining candidates without returning partial rankings", async t => {
  let calls = 0, currentTime = Date.now();
  t.mock.method(Date, "now", () => currentTime);
  const gate = Promise.withResolvers();
  const h = await setup(t, { timeoutMs: 2_000, fetch: async body => {
    if (++calls === 2) { currentTime += 2_001; gate.resolve(); }
    await gate.promise;
    return Response.json(decisionsResponse(body));
  } });
  const outfits = Array.from({ length: 48 }, (_, index) => ({ ...h.originals[index % 6], id: `timeout-${index}` }));
  await fs.writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits }));
  const result = await h.request("rank", { brief: "Dinner" }, 504);
  assert.equal(calls, 2); assert.equal(h.charges.length, 2);
  assert.equal(result.rankings, undefined);
});

test("a failed candidate stops later dispatches and returns no partial recommendations", async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0;
  const h = await setup(t, { fetch: async body => {
    if (++calls === 2) { started.resolve(); return new Response("unavailable", { status: 503 }); }
    await gate.promise;
    return Response.json(decisionsResponse(body));
  } });
  const outfits = Array.from({ length: 48 }, (_, index) => ({ ...h.originals[index % 6], id: `failure-${index}` }));
  await fs.writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits }));
  const pending = h.request("rank", { brief: "Dinner" }, 502);
  await started.promise;
  // Let the rejected judgment propagate before its still-running peer finishes.
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const result = await pending;
  assert.equal(calls, 2); assert.equal(h.charges.length, 2);
  assert.equal(result.rankings, undefined);
});

async function awaitStartOrEarlyExit(started, request, timeoutMs = 5_000) {
  const timer = new AbortController();
  try {
    const outcome = await Promise.race([
      started.then(() => ({ kind: "started" })),
      request.then(
        (response) => ({ kind: "settled", status: response.status }),
        (error) => ({ kind: "rejected", error }),
      ),
      delay(timeoutMs, { kind: "timeout" }, { signal: timer.signal }),
    ]);
    if (outcome.kind !== "started") {
      const detail = outcome.kind === "settled" ? `HTTP ${outcome.status}`
        : outcome.kind === "rejected" ? outcome.error?.message || "request rejected"
        : "timed out waiting for candidate dispatch";
      throw new Error(`Discovery request ended before second candidate started: ${detail}`);
    }
  } finally {
    timer.abort();
  }
}

test("a disconnected browser never dispatches the remaining candidates", { timeout: 10_000 }, async (t) => {
  let reached, release, finished, disconnected;
  const started = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const done = new Promise((resolve) => { finished = resolve; });
  const closed = new Promise((resolve) => { disconnected = resolve; });
  let calls = 0;
  const h = await setup(t, { fetch: async (body) => { if (++calls === 2) reached(); await gate; return Response.json(decisionsResponse(body)); } });
  const outfits = Array.from({ length: 30 }, (_, index) => ({ ...h.originals[index % 6], id: `many-${index}` }));
  await fs.writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits }));
  let handler;
  h.plugin.configureServer({ middlewares: { use(value) { handler = value; } } });
  const server = createServer(async (req, res) => { res.once("close", disconnected); try { await handler(req, res, () => res.end()); } finally { finished(); } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { release(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${server.address().port}${API}/rank`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ brief: "Dinner" }), signal: controller.signal });
  await awaitStartOrEarlyExit(started, request);
  controller.abort();
  await request.catch(() => null); await closed;
  release(); await done;
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.charges, ["text", "text"]);
});

test("disconnect wait fails fast on an early 502 and closes its server without hanging", { timeout: 10_000 }, async (t) => {
  const originalBaseUrl = process.env.OPENAI_API_BASE_URL;
  process.env.OPENAI_API_BASE_URL = "https://fixture.invalid/v1";
  t.after(() => { if (originalBaseUrl === undefined) delete process.env.OPENAI_API_BASE_URL; else process.env.OPENAI_API_BASE_URL = originalBaseUrl; });
  const started = new Promise(() => {});
  const h = await setup(t, { fetch: async () => new Response("upstream failure", { status: 503 }) });
  let handler;
  h.plugin.configureServer({ middlewares: { use(value) { handler = value; } } });
  const server = createServer(async (req, res) => { await handler(req, res, () => res.end()); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const request = fetch(`http://127.0.0.1:${server.address().port}${API}/rank`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ brief: "Dinner" }) });
  await assert.rejects(awaitStartOrEarlyExit(started, request), /HTTP 502/);
});

test("outfit harness isolates and restores ambient API key, base URL and complexity settings across multiple harnesses", async (t) => {
  const ambient = {
    OPENAI_API_KEY: "ambient-key",
    OPENAI_API_BASE_URL: "https://ambient.invalid/v1",
    OPENAI_IMAGE_COMPLEXITY: "medium",
    OPENAI_MODELED_COMPLEXITY: "high",
    OPENAI_MARKUP_COMPLEXITY: "high",
  };
  const saved = Object.fromEntries(Object.keys(ambient).map((key) => [key, process.env[key]]));
  Object.assign(process.env, ambient);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await t.test("two harnesses in one test isolate ambient values", async (st) => {
    const first = await harness(st, { env: { OPENAI_API_KEY: "" } });
    const second = await harness(st);
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.OPENAI_IMAGE_COMPLEXITY, undefined);
    assert.equal(process.env.OPENAI_MODELED_COMPLEXITY, undefined);
    assert.equal(process.env.OPENAI_MARKUP_COMPLEXITY, undefined);
    await first.request("POST", "/api/outfits/original-1/accessories", {}, 503);
    assert.equal(first.requests.length, 0);
    await second.settled((await second.create()).id);
    assert.equal(second.requests.find((item) => item.kind === "edit").form.has("complexity"), false);
  });
  for (const [key, value] of Object.entries(ambient)) {
    assert.equal(process.env[key], value, `${key} must be restored after multiple harnesses in one test`);
  }
});


test("cutout variations stay out of photograph comparisons until a modelled photo is approved", async t => {
  const h = await setup(t);
  const file = path.join(h.dataDir, "outfits.json");
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  saved.outfits[0].imageKind = "cutouts";
  await fs.writeFile(file, JSON.stringify(saved));
  const result = await h.request();
  assert.equal(result.candidateCount, 5);
  assert.ok(!result.rankedIds.includes("original-1"));
  await h.request("swaps", { brief: "Less formal", outfitId: "original-1", garmentId: "top-1" }, 409);
  assert.equal(h.calls.length, 5);
});

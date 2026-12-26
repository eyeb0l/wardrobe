import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import sharp from "sharp";
import { harness } from "./test-helpers/outfit-harness.mjs";
import { decisionsResponse, decisionMetadata } from "./test-helpers/decisions-response.mjs";
import { COMPARISON_PROTOCOL, MAX_COMPARISON_CALLS, initializeDiscoveryComparison, validateComparisonManifest, rankComparisonApproach, scoreHumanAgreement } from "./discovery-comparison.mjs";
import { runApproachComparison, summarizeComparison, parseComparisonArgs } from "./discovery-comparison-runner.mjs";
import { createComparisonReview } from "./discovery-comparison-review.mjs";

const row = (id, match = .9) => ({ id, match, evidence: "sufficient", statement: .5 });
async function setup(t, reviewed = false) {
  const h = await harness(t); await h.close();
  const outfits = Array.from({ length: 24 }, (_, index) => ({ ...h.originals[index % 6], id: `compare-${index}` }));
  await writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits }));
  const manifestPath = path.join(h.root, "comparison", "human-labels.json");
  await initializeDiscoveryComparison({ dataDir: h.dataDir, manifestPath, briefs: ["A relaxed everyday outfit"] });
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (reviewed) {
    manifest.cases[0].candidates.forEach(item => { item.relevance = item.id === "compare-23" ? 3 : 0; item.preferred = item.id === "compare-23"; });
    manifest.cases[0].review = { humanReviewed: true, reviewedAt: new Date().toISOString() };
    await writeFile(manifestPath, JSON.stringify(manifest));
  }
  return { ...h, manifestPath, manifest, outfits };
}

test("human agreement penalizes stable wrong rankings and rewards preferred relevant results", () => {
  const item = { candidates: [{ id: "wrong", relevance: 0, preferred: false }, { id: "right", relevance: 3, preferred: true }, { id: "partial", relevance: 1, preferred: false }, { id: "unknown", relevance: "unknown", preferred: false }], noneSuitable: false };
  const wrong = scoreHumanAgreement([row("wrong")], item), right = scoreHumanAgreement([row("right", .99), row("partial", .8)], item);
  assert.equal(wrong.ndcgAtThree, 0); assert.equal(wrong.winnerPreferred, false);
  assert.equal(right.ndcgAtThree, 1); assert.equal(right.winnerPreferred, true);
  assert.equal(scoreHumanAgreement([], item).ndcgAtThree, 0);
  assert.throws(() => scoreHumanAgreement([], { candidates: [{ id: "ungraded", relevance: null }] }), /Complete human labels/);
  const summary = summarizeComparison([0, 1].map(repeat => ({ status: "succeeded", method: "absolute", caseId: "case-1", variant: "one", repeat,
    rankings: [row("wrong")], agreement: wrong, elapsedMs: 10, providerCalls: 1 })));
  assert.equal(summary.methods[0].caseWeightedAgreement.ndcgAtThree.mean, 0);
  assert.equal(summary.methods[0].cases[0].stability[0].winnerAgrees, true);
});

test("absolute judging sees one candidate, current flow uses shared finalists, consensus aggregates ranks rather than raw cohort scores", async () => {
  const candidates = Array.from({ length: 24 }, (_, id) => ({ id: `item-${id}` }));
  for (const method of COMPARISON_PROTOCOL.methods) {
    const calls = [];
    const result = await rankComparisonApproach({ candidates, method, seeds: [1, 2, 3], scoreBatch: async (batch, { phase }) => {
      calls.push({ size: batch.length, phase });
      return { rankings: batch.map(item => row(item.id)), inputTokens: 1, cached: false };
    } });
    assert.ok(result.rankings.length > 0);
    if (method === "absolute") { assert.equal(calls.length, 24); assert.ok(calls.every(call => call.size === 1 && call.phase === "absolute")); }
    else { assert.equal(calls.at(-1).phase, "final"); assert.ok(calls.at(-1).size <= 12); }
    if (method === "shuffled-consensus") {
      assert.equal(calls.length, 7); assert.ok(result.consensusSupport.every(item => item.votes <= 3));
      // Every score ties at .9, so item-0 leads all three of its cohorts by ID: rank support 3, where raw scores would add up to 2.7.
      assert.deepEqual(result.consensusSupport.find(item => item.id === "item-0"), { id: "item-0", votes: 3, rankSupport: 3 });
    }
  }
});

test("unreviewed labels or changed protocol block paid work; planning remains offline", async t => {
  const h = await setup(t); let calls = 0;
  const plan = await runApproachComparison({ manifestPath: h.manifestPath });
  assert.equal(plan.maximumProviderCalls, 94); assert.equal(plan.reviewedCases, 0);
  assert.equal(plan.providerCalls, 0);
  await assert.rejects(runApproachComparison({ manifestPath: h.manifestPath, run: true, fetch: async () => { calls++; } }), /human review/);
  assert.equal(calls, 0);
  const tampered = structuredClone(h.manifest); tampered.protocol.shortlistLimit = 5;
  assert.throws(() => validateComparisonManifest(tampered), /altered/);
});

test("all approaches share visual evidence and never send human labels; dispatch caps and fresh ledgers hold", async t => {
  const h = await setup(t, true), outDir = path.join(h.root, "comparison-run");
  const calls = [], env = { WARDROBE_DECISIONS_ENABLED: "1", OPENAI_API_KEY: "comparison-fake-key" };
  const fetch = async (_, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    assert.doesNotMatch(init.body, /humanReviewed|reviewedAt|relevance|preferred|noneSuitable/);
    assert.match(init.body, /data:image\/jpeg;base64/);
    return Response.json(decisionsResponse(body));
  };
  const result = await runApproachComparison({ manifestPath: h.manifestPath, outDir, run: true, maxCalls: 94, env, fetch });
  assert.equal(result.succeededTrials, 12); assert.equal(result.usage.providerCalls, 94); assert.equal(calls.length, 94);
  assert.equal(result.usage.cacheHits, 0);
  assert.equal(result.methods.find(item => item.method === "absolute").usage.providerCalls, 48);
  assert.equal(result.methods.find(item => item.method === "shuffled-consensus").usage.providerCalls, 28);
  assert.equal(result.methods.reduce((sum, method) => sum + method.usage.providerCalls, 0), result.usage.providerCalls);
  assert.ok(result.methods.every(method => typeof method.cases[0].abstainedTrials === "number"));
  const absolute = calls.map(decisionMetadata).filter(metadata => metadata.context.comparisonStage === "absolute");
  assert.equal(absolute.length, 48);
  assert.ok(absolute.every(metadata => metadata.candidates.length === 1));
  await assert.rejects(runApproachComparison({ manifestPath: h.manifestPath, outDir, run: true, maxCalls: 94, env, fetch }), { code: "EEXIST" });
  assert.equal(calls.length, 94);
});

test("review page hides model results, restricts image paths and rejects foreign/missing-token writes", async t => {
  const h = await setup(t), review = await createComparisonReview(h.manifestPath);
  t.after(async () => { review.server.closeAllConnections(); await new Promise(resolve => review.server.close(resolve)); });
  const state = await (await fetch(`${review.url}/state`)).json();
  assert.equal(state.cases[0].candidates[0].relevance, null);
  assert.doesNotMatch(JSON.stringify(state), /rankings|confidence|matchScore/);
  // Encoded separators keep the second path under /image/; plain ones would be resolved before sending.
  for (const key of ["0-0-missing", "..%2F..%2F.env"]) {
    const missing = await fetch(`${review.url}/image/${key}`);
    assert.equal(missing.status, 404); assert.deepEqual(await missing.json(), { error: "Image unavailable." });
  }
  assert.equal((await fetch(`${review.url}/image/0-0-photo`)).headers.get("content-type"), "image/jpeg");
  const cases = state.cases.map(item => ({ id: item.id, noneSuitable: false, candidates: item.candidates.map(({ id, relevance, preferred }) => ({ id, relevance, preferred })) }));
  const headers = { "Content-Type": "application/json", Origin: review.url, "X-Review-Token": state.token };
  const save = (body, sent = headers) => fetch(`${review.url}/labels`, { method: "POST", headers: sent, body: JSON.stringify({ revision: state.revision, complete: true, cases, ...body }) });
  const { "X-Review-Token": _token, ...withoutToken } = headers;
  for (const sent of [{ ...headers, Origin: "https://foreign.invalid" }, withoutToken, { ...headers, "X-Review-Token": "guess" }]) assert.equal((await save({}, sent)).status, 403);
  assert.equal(JSON.parse(await readFile(h.manifestPath, "utf8")).cases[0].review.humanReviewed, false);
  assert.equal((await save()).status, 400);
  cases[0].candidates.forEach((item, index) => { item.relevance = index === 0 ? 3 : 0; item.preferred = index === 0; });
  const saved = await save({ complete: false });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.equal(JSON.parse(await readFile(h.manifestPath, "utf8")).cases[0].review.humanReviewed, false);
  const finished = await save({ revision: savedBody.revision });
  assert.equal(finished.status, 200);
  const reviewed = JSON.parse(await readFile(h.manifestPath, "utf8"));
  assert.equal(reviewed.cases[0].review.humanReviewed, true);
  assert.equal(reviewed.cases[0].candidates[0].relevance, 3);
  assert.doesNotThrow(() => validateComparisonManifest(reviewed, { reviewed: true }));
});

for (const failurePhase of ["screening", "final"]) {
  test(`fresh continuation skips completed and failed trials after a ${failurePhase} failure and keeps the combined call cap`, { timeout: 15_000 }, async t => {
    const h = await setup(t, true), firstDir = path.join(h.root, "first-run"), nextDir = path.join(h.root, "remaining-run");
    const env = { WARDROBE_DECISIONS_ENABLED: "1", OPENAI_API_KEY: "comparison-fake-key" };
    let calls = 0, screeningCalls = 0, failOnce = true, screeningDispatched;
    const bothScreeningDispatched = new Promise(resolve => { screeningDispatched = resolve; });
    const fetch = async (_, init) => {
      const body = JSON.parse(init.body); calls++;
      const phase = decisionMetadata(body).context.comparisonStage;
      if (phase === "screening" && ++screeningCalls === 2) screeningDispatched();
      if (phase === failurePhase && failOnce) {
        failOnce = false;
        // Screening is concurrent: an immediate failure may legitimately stop
        // its sibling before reservation (49 calls). Require both dispatches
        // before failing so the exact 50-call assertion tests a known schedule.
        if (phase === "screening") await bothScreeningDispatched;
        return new Response("", { status: 504 });
      }
      return Response.json(decisionsResponse(body));
    };
    const first = await runApproachComparison({ manifestPath: h.manifestPath, outDir: firstDir, run: true, maxCalls: 94, env, fetch });
    const firstCalls = failurePhase === "screening" ? 50 : 51;
    assert.equal(first.succeededTrials, 2); assert.equal(first.failedTrials, 1); assert.equal(first.reservedCalls, firstCalls);
    assert.equal(calls, firstCalls); assert.equal(first.usage.providerCalls, firstCalls);
    const previousRunPath = path.join(firstDir, "run.json"), originalLedger = await readFile(previousRunPath, "utf8");
    const plan = await runApproachComparison({ manifestPath: h.manifestPath, previousRunPath, env });
    assert.equal(plan.remainingTrials, 9); assert.equal(plan.previousReservedCalls, firstCalls);
    const result = await runApproachComparison({ manifestPath: h.manifestPath, previousRunPath, outDir: nextDir, run: true, maxCalls: 94, env, fetch });
    assert.equal(result.succeededTrials, 11); assert.equal(result.failedTrials, 1); assert.equal(result.unattemptedTrials, 0);
    assert.equal(result.reservedCalls, firstCalls + 43); assert.equal(result.newProviderReservations, 43); assert.equal(calls, firstCalls + 43);
    assert.equal(await readFile(previousRunPath, "utf8"), originalLedger);
    const continuedLedger = JSON.parse(await readFile(path.join(nextDir, "run.json"), "utf8"));
    assert.deepEqual(continuedLedger.trials.slice(0, 3), JSON.parse(originalLedger).trials, "continuation preserves every previously attempted trial");
    assert.equal(result.methods.find(method => method.method === "absolute").usage.providerCalls, 48);
    await assert.rejects(runApproachComparison({ manifestPath: h.manifestPath, previousRunPath, outDir: path.join(h.root, "mismatched-run"),
      run: true, maxCalls: 94, env: { ...env, OPENAI_DECISIONS_MODEL: "different-model" }, fetch }), /identical frozen/);
    assert.equal(calls, firstCalls + 43);
  });
}

test("CLI defaults to offline and disallows initialization with paid options", () => {
  assert.equal(parseComparisonArgs(["--manifest", "private.json"]).run, undefined);
  assert.throws(() => parseComparisonArgs(["--init", "private.json", "--run"]), /Initialization/);
});

test("replacing an outfit photo or cutout in place invalidates review, runs, and continuations before any next model call", async t => {
  const h = await setup(t, true);
  const replacementPng = await sharp({ create: { width: 120, height: 120, channels: 3, background: "#11aa44" } }).png().toBuffer();

  // 1. Live review server detects in-place replacement on both image fetch and label save.
  const review = await createComparisonReview(h.manifestPath);
  t.after(async () => { review.server.closeAllConnections(); await new Promise(resolve => review.server.close(resolve)); });
  const state = await (await fetch(`${review.url}/state`)).json();
  const firstCandidateOutfit = h.outfits.find(item => item.id === state.cases[0].candidates[0].id);
  const outfitFile = path.join(h.dataDir, firstCandidateOutfit.image);
  const originalOutfitBytes = await readFile(outfitFile);
  await writeFile(outfitFile, replacementPng);
  const imgResp = await fetch(`${review.url}/image/0-0-photo`);
  assert.equal(imgResp.status, 409);
  const cases = state.cases.map(item => ({ id: item.id, noneSuitable: item.noneSuitable, candidates: item.candidates.map(({ id, relevance, preferred }) => ({ id, relevance, preferred })) }));
  const saveResp = await fetch(`${review.url}/labels`, { method: "POST", headers: { "Content-Type": "application/json", Origin: review.url, "X-Review-Token": state.token }, body: JSON.stringify({ revision: state.revision, complete: true, cases }) });
  assert.equal(saveResp.status, 400);

  // 2. Runner rejects in-place image replacement after review with zero model calls.
  const env = { WARDROBE_DECISIONS_ENABLED: "1", OPENAI_API_KEY: "comparison-fake-key" };
  let calls = 0;
  await assert.rejects(
    runApproachComparison({ manifestPath: h.manifestPath, outDir: path.join(h.root, "run-tampered-1"), run: true, maxCalls: 94, env, fetch: async () => { calls++; } }),
    /images changed/
  );
  assert.equal(calls, 0);

  // 3. Restore original bytes, run until first trial fails, then replace a garment cutout before resuming.
  await writeFile(outfitFile, originalOutfitBytes);
  const firstDir = path.join(h.root, "run-before-cutout-swap");
  let failOnce = true;
  const first = await runApproachComparison({
    manifestPath: h.manifestPath,
    outDir: firstDir,
    run: true,
    maxCalls: 94,
    env,
    fetch: async (_, init) => {
      calls++;
      if (calls === 25 && failOnce) { failOnce = false; return new Response("", { status: 504 }); }
      return Response.json(decisionsResponse(JSON.parse(init.body)));
    },
  });
  assert.equal(first.succeededTrials, 1);
  assert.equal(first.failedTrials, 1);
  const callsBeforeSwap = calls;
  const library = JSON.parse(await readFile(path.join(h.dataDir, "library.json"), "utf8"));
  const cutoutName = path.basename(library[0].image);
  const cutoutFile = path.join(h.dataDir, "imported", cutoutName);
  const originalCutoutBytes = await readFile(cutoutFile);
  await writeFile(cutoutFile, replacementPng);
  await assert.rejects(
    runApproachComparison({ manifestPath: h.manifestPath, previousRunPath: path.join(firstDir, "run.json"), outDir: path.join(h.root, "run-resumed-after-swap"), run: true, maxCalls: 94, env, fetch: async () => { calls++; } }),
    /images changed/
  );
  assert.equal(calls, callsBeforeSwap, "no model call may be dispatched after cutout replacement");

  // 4. Replacing image bytes mid-trial rejects before later model calls are dispatched,
  //    and replacing bytes during the final call is caught by the end-of-trial check.
  await writeFile(cutoutFile, originalCutoutBytes);
  let midRunCalls = 0;
  const midRun = await runApproachComparison({
    manifestPath: h.manifestPath,
    outDir: path.join(h.root, "run-mid-swap"),
    run: true,
    maxCalls: 94,
    env,
    fetch: async (_, init) => {
      midRunCalls++;
      if (midRunCalls === 1) await writeFile(cutoutFile, replacementPng);
      return Response.json(decisionsResponse(JSON.parse(init.body)));
    },
  });
  assert.equal(midRun.succeededTrials, 0);
  assert.equal(midRun.failedTrials, 1);
  assert.ok(midRunCalls <= 2, `expected pre-dispatch rejection before remaining calls, got ${midRunCalls}`);

  await writeFile(cutoutFile, originalCutoutBytes);
  let endTrialCalls = 0;
  const endTrial = await runApproachComparison({
    manifestPath: h.manifestPath,
    outDir: path.join(h.root, "run-end-swap"),
    run: true,
    maxCalls: 94,
    env,
    fetch: async (_, init) => {
      endTrialCalls++;
      const res = Response.json(decisionsResponse(JSON.parse(init.body)));
      if (endTrialCalls === 24) await writeFile(cutoutFile, replacementPng);
      return res;
    },
  });
  assert.equal(endTrial.succeededTrials, 0);
  assert.equal(endTrial.failedTrials, 1);
  assert.equal(endTrialCalls, 24, "end-of-trial check must reject replacement made during final call");
});

test("stale second review tab or second review server cannot overwrite a completed review", async t => {
  const h = await setup(t);
  const reviewA = await createComparisonReview(h.manifestPath);
  const reviewB = await createComparisonReview(h.manifestPath);
  t.after(async () => {
    for (const r of [reviewA, reviewB]) { r.server.closeAllConnections(); await new Promise(resolve => r.server.close(resolve)); }
  });

  // Both tabs load initial state at the same revision.
  const tab1 = await (await fetch(`${reviewA.url}/state`)).json();
  const tab2 = await (await fetch(`${reviewA.url}/state`)).json();
  const serverBState = await (await fetch(`${reviewB.url}/state`)).json();
  assert.equal(tab1.revision, tab2.revision);
  assert.equal(tab1.revision, serverBState.revision);

  const completedCases = tab1.cases.map(item => ({
    id: item.id,
    noneSuitable: false,
    candidates: item.candidates.map(({ id }, index) => ({ id, relevance: index === 0 ? 3 : 1, preferred: index === 0 })),
  }));
  const finish = await fetch(`${reviewA.url}/labels`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: reviewA.url, "X-Review-Token": tab1.token },
    body: JSON.stringify({ revision: tab1.revision, complete: true, cases: completedCases }),
  });
  assert.equal(finish.status, 200);
  const finishedBody = await finish.json();
  assert.notEqual(finishedBody.revision, tab1.revision);

  // Stale tab 2 clicks Save progress with old grades and stale revision.
  const staleCases = tab2.cases.map(item => ({
    id: item.id,
    noneSuitable: false,
    candidates: item.candidates.map(({ id }) => ({ id, relevance: null, preferred: false })),
  }));
  const staleTabWrite = await fetch(`${reviewA.url}/labels`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: reviewA.url, "X-Review-Token": tab2.token },
    body: JSON.stringify({ revision: tab2.revision, complete: false, cases: staleCases }),
  });
  assert.equal(staleTabWrite.status, 409);
  assert.match((await staleTabWrite.json()).error, /Reload/i);

  // Independent second server process with stale revision is also rejected.
  const staleServerWrite = await fetch(`${reviewB.url}/labels`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: reviewB.url, "X-Review-Token": serverBState.token },
    body: JSON.stringify({ revision: serverBState.revision, complete: false, cases: staleCases }),
  });
  assert.equal(staleServerWrite.status, 409);

  // Completed labels and reviewed status remain intact on disk.
  const persisted = JSON.parse(await readFile(h.manifestPath, "utf8"));
  assert.equal(persisted.cases[0].review.humanReviewed, true);
  assert.ok(persisted.cases[0].review.reviewedAt);
  assert.equal(persisted.cases[0].candidates[0].relevance, 3);
  assert.equal(persisted.cases[0].candidates[0].preferred, true);

  // Reloading /state on server B reflects the latest persisted labels and revision.
  const reloadedB = await (await fetch(`${reviewB.url}/state`)).json();
  assert.equal(reloadedB.revision, finishedBody.revision);
  assert.equal(reloadedB.cases[0].candidates[0].relevance, 3);
});

test("comparison setup enforces paid-cap feasibility (3x20 allowed; 5x50 and 10x100 rejected) and review accepts feasible long-ID submissions", async t => {
  const h = await harness(t); await h.close();
  const makeOutfits = (count, prefix = "look") => Array.from({ length: count }, (_, index) => ({ ...h.originals[index % 6], id: `${prefix}-${index}` }));
  const makeBriefs = count => Array.from({ length: count }, (_, index) => `Brief ${index + 1} for everyday styling`);

  // 3 x 20 (documented case): feasible and reviewable.
  await writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits: makeOutfits(20) }));
  const okPath = path.join(h.root, "feasible-3x20.json");
  const ok = await initializeDiscoveryComparison({ dataDir: h.dataDir, manifestPath: okPath, briefs: makeBriefs(3) });
  assert.equal(ok.cases, 3);
  assert.equal(ok.judgments, 60);
  assert.ok(ok.maximumProviderCalls <= MAX_COMPARISON_CALLS);

  // 5 x 50: exceeds 1,000-call cap (1,150 calls); rejected with actionable max briefs (4).
  await writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits: makeOutfits(50) }));
  await assert.rejects(
    initializeDiscoveryComparison({ dataDir: h.dataDir, manifestPath: path.join(h.root, "infeasible-5x50.json"), briefs: makeBriefs(5) }),
    /exceeding the 1000-call cap.*at most 4 briefs/
  );

  // 10 x 100: exceeds 1,000-call cap (4,320 calls); rejected with actionable max briefs (2).
  await writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits: makeOutfits(100) }));
  await assert.rejects(
    initializeDiscoveryComparison({ dataDir: h.dataDir, manifestPath: path.join(h.root, "infeasible-10x100.json"), briefs: makeBriefs(10) }),
    /exceeding the 1000-call cap.*at most 2 briefs/
  );

  // A feasible 2 x 100 comparison with long 120-character IDs can still be saved via /labels.
  const longPrefix = "long-saved-outfit-identifier-".repeat(4);
  await writeFile(path.join(h.dataDir, "outfits.json"), JSON.stringify({ version: 1, outfits: makeOutfits(100, longPrefix) }));
  const longPath = path.join(h.root, "feasible-2x100.json");
  const feasibleLarge = await initializeDiscoveryComparison({ dataDir: h.dataDir, manifestPath: longPath, briefs: makeBriefs(2) });
  assert.ok(feasibleLarge.maximumProviderCalls <= MAX_COMPARISON_CALLS);
  const review = await createComparisonReview(longPath);
  t.after(async () => { review.server.closeAllConnections(); await new Promise(resolve => review.server.close(resolve)); });
  const state = await (await fetch(`${review.url}/state`)).json();
  const cases = state.cases.map(item => ({
    id: item.id,
    noneSuitable: false,
    candidates: item.candidates.map(({ id }, index) => ({ id, relevance: index === 0 ? 3 : "unknown", preferred: index === 0 })),
  }));
  const saveResp = await fetch(`${review.url}/labels`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: review.url, "X-Review-Token": state.token },
    body: JSON.stringify({ revision: state.revision, complete: true, cases }),
  });
  assert.equal(saveResp.status, 200);
});

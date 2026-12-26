import assert from "node:assert/strict";
import test from "node:test";
import { decide, DECISIONS_MODEL } from "./decisions.mjs";
import { rankWithDecisions, rankingQuestions } from "./decision-ranking.mjs";
import { orderDiscovery, discoveryFingerprint } from "../shared/outfit-discovery.mjs";
import { colourName } from "./outfit-discovery-api.mjs";
import { decisionsResponse } from "./test-helpers/decisions-response.mjs";
import { setImmediate as nextTurn } from "node:timers/promises";

const env = { WARDROBE_DECISIONS_ENABLED: "1", OPENAI_API_KEY: "test-key" };
const options = (namespace, overrides = {}) => ({ namespace, env, brief: "Dinner", context: { mode: "saved outfits" }, candidates: [{ id: "outfit-1", name: "Navy dinner look", visualEvidence: ["candidate_0"] }],
  images: [{ label: "candidate_0", image_url: "data:image/jpeg;base64,dGVzdA==" }], fetch: async (_, init) => Response.json(decisionsResponse(JSON.parse(init.body))), ...overrides });

test("Decisions uses ordered, labeled image input, shares work and charges only dispatches", async () => {
  let calls = 0, charges = 0, leases = 0;
  const input = options("contract", { beforePaidCall: async kind => { assert.equal(kind, "text"); charges++; }, outsideLease: async fn => { leases++; return fn(); }, fetch: async (url, init) => {
    calls++; assert.equal(url, "https://api.openai.com/v1/decisions"); assert.equal(init.headers.Authorization, "Bearer test-key"); assert.ok(init.signal instanceof AbortSignal);
    const body = JSON.parse(init.body);
    assert.equal(body.model, DECISIONS_MODEL); assert.equal(body.input[0].role, "user");
    assert.equal(body.input[0].content[2].type, "input_image"); assert.match(body.input[0].content[2].image_url, /^data:image/);
    assert.deepEqual(body.questions.map(q => q.name), ["match_0", "evidence_0", "statement_0"]);
    assert.equal(body.questions[0].choices.length, 4); assert.doesNotMatch(JSON.stringify(body), /test-key/);
    return Response.json(decisionsResponse(body));
  } });
  const first = rankWithDecisions(input), replay = rankWithDecisions(input);
  const [a, b] = await Promise.all([first, replay]);
  assert.ok(Math.abs(a.rankings[0].match - .9) < 1e-9); assert.equal(b.cached, true); assert.equal(b.inputTokens, 0);
  assert.equal((await rankWithDecisions(input)).cached, true);
  assert.deepEqual([calls, charges, leases], [1, 1, 2]);
  await rankWithDecisions({ ...input, images: [{ ...input.images[0], image_url: "data:image/jpeg;base64,bmV3" }] });
  await rankWithDecisions({ ...input, brief: "Office" });
  assert.equal(calls, 3);
});

test("disabled, empty, oversized and quota-blocked requests never dispatch", async () => {
  let calls = 0;
  const input = options("gates", { fetch: async () => { calls++; throw new Error("unexpected"); } });
  await assert.rejects(rankWithDecisions({ ...input, env: { OPENAI_API_KEY: "test-key" } }), { status: 503 });
  await assert.rejects(rankWithDecisions({ ...input, env: { WARDROBE_DECISIONS_ENABLED: "1" } }), { status: 503 });
  assert.deepEqual((await rankWithDecisions({ ...input, candidates: [] })).rankings, []);
  await assert.rejects(rankWithDecisions({ ...input, brief: "a".repeat(60_000) }), { status: 422 });
  const image = image_url => rankWithDecisions({ ...input, images: [{ label: "candidate_0", image_url }] });
  await assert.rejects(image(`data:image/png;base64,${"A".repeat(8 * 1024 * 1024)}`), { status: 422, message: /too large to check together/ });
  await assert.rejects(image("https://images.invalid/look.png"), { status: 422, message: /Invalid image evidence/ });
  await assert.rejects(rankWithDecisions({ ...input, beforePaidCall: async () => { throw Object.assign(new Error("Quota reached"), { status: 429 }); } }), { status: 429 });
  assert.equal(calls, 0);
});

test("timeouts bound fetch and body even when the transport ignores abort", async () => {
  await assert.rejects(rankWithDecisions(options("fetch-timeout", { timeoutMs: 5, fetch: async () => new Promise(() => {}) })), { status: 504 });
  await assert.rejects(rankWithDecisions(options("body-timeout", { timeoutMs: 5, fetch: async () => ({ ok: true, json: async () => new Promise(() => {}) }) })), { status: 504 });
});

test("shared followers honor their own timeout without aborting the leader or spending twice", async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0, charges = 0, leaderDone = false;
  const logs = [];
  const base = options("shared-follower-timeout", {
    beforePaidCall: async () => { charges++; },
    usageLog: async (record) => { logs.push(record); },
    fetch: async (_, init) => {
      calls++;
      started.resolve();
      await gate.promise;
      leaderDone = true;
      return Response.json(decisionsResponse(JSON.parse(init.body)));
    },
  });
  const leader = rankWithDecisions({ ...base, timeoutMs: 1000 });
  await started.promise;
  let followerLeaseEvents = [];
  const shortFollower = rankWithDecisions({
    ...base,
    timeoutMs: 10,
    outsideLease: async (fn) => {
      followerLeaseEvents.push("release");
      try { return await fn(); }
      finally { followerLeaseEvents.push("reacquire"); }
    },
  });
  const patientFollower = rankWithDecisions({ ...base, timeoutMs: 1000 });
  await assert.rejects(shortFollower, { status: 504 });
  assert.equal(leaderDone, false, "short follower times out before the leader resolves");
  assert.deepEqual(followerLeaseEvents, ["release", "reacquire"]);
  gate.resolve();
  const [leaderResult, patientResult] = await Promise.all([leader, patientFollower]);
  assert.equal(leaderResult.cached, false);
  assert.equal(patientResult.cached, true);
  assert.deepEqual([calls, charges], [1, 1]);
  const cached = await rankWithDecisions({ ...base, timeoutMs: 1000 });
  assert.equal(cached.cached, true);
  assert.deepEqual([calls, charges], [1, 1]);
  const leaderLog = logs.find(entry => entry.source === "provider" && entry.outcome === "succeeded");
  const patientLog = logs.find(entry => entry.source === "shared" && entry.outcome === "succeeded");
  const timedOutLog = logs.find(entry => entry.source === "shared" && entry.outcome === "failed");
  assert.ok(leaderLog?.attemptId);
  assert.equal(patientLog.attemptId, leaderLog.attemptId);
  assert.equal(timedOutLog.failure, "timeout");
  assert.equal(timedOutLog.attemptId, leaderLog.attemptId);
});

test("shared queue caps provider work at two, serializes quota and deduplicates queued work", async () => {
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers());
  const started = gates.map(() => Promise.withResolvers());
  let active = 0, peak = 0, reserving = 0, reservationPeak = 0, charges = 0, calls = 0;
  const configs = gates.map((gate, index) => options(`queue-${index}`, {
    beforePaidCall: async () => {
      reservationPeak = Math.max(reservationPeak, ++reserving);
      const count = charges;
      await nextTurn();
      charges = count + 1; reserving--;
    },
    fetch: async (_, init) => {
      calls++; peak = Math.max(peak, ++active); started[index].resolve();
      try {
        await gate.promise;
        if (index === 1) return new Response("unavailable", { status: 503 });
        return Response.json(decisionsResponse(JSON.parse(init.body)));
      } finally { active--; }
    },
  }));
  const requests = configs.map(config => rankWithDecisions(config));
  const shared = rankWithDecisions(configs[4]);
  const settled = Promise.allSettled([...requests, shared]);
  await Promise.all(started.slice(0, 2).map(item => item.promise));
  assert.equal(calls, 2); assert.equal(charges, 2);
  gates[1].resolve(); // A failure must release its slot for queued work.
  await started[2].promise;
  gates[2].resolve(); await started[3].promise;
  gates[3].resolve(); await started[4].promise;
  gates[4].resolve(); gates[0].resolve();
  const outcomes = await settled;
  assert.equal(outcomes[1].status, "rejected");
  assert.equal(outcomes[5].value.cached, true);
  assert.deepEqual([peak, reservationPeak, charges, calls], [2, 1, 5, 5]);
});

test("queued requests expire without quota or dispatch and leave the queue usable", async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0, charges = 0;
  const held = [0, 1].map(index => rankWithDecisions(options(`queue-held-${index}`, {
    fetch: async (_, init) => {
      if (++calls === 2) started.resolve();
      await gate.promise;
      return Response.json(decisionsResponse(JSON.parse(init.body)));
    },
  })));
  const settled = Promise.allSettled(held);
  t.after(async () => { gate.resolve(); await settled; });
  await started.promise;
  const logs = [];
  await assert.rejects(rankWithDecisions(options("queue-expired", {
    timeoutMs: 10, beforePaidCall: async () => { charges++; }, usageLog: async record => logs.push(record),
    fetch: async () => { calls++; throw new Error("Expired work must not dispatch"); },
  })), { status: 504 });
  assert.deepEqual([calls, charges], [2, 0]);
  assert.equal(logs.at(-1).dispatchState, "not-sent");
  assert.equal(logs.at(-1).failure, "timeout");
  gate.resolve(); await Promise.all(held);
  await rankWithDecisions(options("queue-after-expiry"));
});

test("queued callers release their writer lease and free a slot when reacquisition detects stale evidence", async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(), waitingOutside = Promise.withResolvers();
  let calls = 0, quota = 0;
  const held = [0, 1].map(index => rankWithDecisions(options(`lease-queue-held-${index}`, {
    fetch: async (_, init) => { if (++calls === 2) started.resolve(); await gate.promise; return Response.json(decisionsResponse(JSON.parse(init.body))); },
  })));
  const settled = Promise.allSettled(held);
  t.after(async () => { gate.resolve(); await settled; });
  await started.promise;
  const stale = rankWithDecisions(options("lease-queue-stale", {
    beforePaidCall: async () => { quota++; },
    outsideLease: async callback => { waitingOutside.resolve(); await callback(); throw Object.assign(new Error("Evidence changed"), { status: 409 }); },
    fetch: async () => assert.fail("Stale queued evidence must not dispatch"),
  }));
  const rejected = assert.rejects(stale, { status: 409 });
  await waitingOutside.promise; gate.resolve(); await Promise.all(held); await rejected;
  assert.equal(quota, 0);
  // If reacquisition lost the release callback, the shared limit would leave
  // only one usable slot and the second request below could not start.
  const bothStarted = Promise.withResolvers(), finish = Promise.withResolvers(); let active = 0;
  const next = [0, 1].map(index => rankWithDecisions(options(`lease-queue-after-${index}`, {
    timeoutMs: 1000, fetch: async (_, init) => { if (++active === 2) { bothStarted.resolve(); finish.resolve(); } await finish.promise; return Response.json(decisionsResponse(JSON.parse(init.body))); },
  })));
  t.after(() => finish.resolve());
  await Promise.all(next); await bothStarted.promise;
});

test("provider failures and malformed distributions are sanitized and never cached", async () => {
  for (const [status, reported, message] of [[401, 502, /temporarily unavailable/], [429, 429, /busy/], [529, 502, /temporarily unavailable/]]) {
    let calls = 0;
    const input = options(`status-${status}`, { fetch: async () => { calls++; return new Response("provider-secret", { status }); } });
    const sanitized = error => { assert.equal(error.status, reported); assert.match(error.message, message); assert.doesNotMatch(error.message, /secret/); return true; };
    await assert.rejects(rankWithDecisions(input), sanitized); await assert.rejects(rankWithDecisions(input), sanitized); assert.equal(calls, 2);
  }
  const mutations = [
    value => { value.model = "other-model"; }, value => { value.answers.reverse(); }, value => { value.answers.pop(); },
    value => { value.answers[0].choice = "invented"; }, value => { value.answers[0].confidence = null; },
    value => { value.answers[0].probabilities[0].probability = -1; }, value => { value.answers[0].probabilities[0].value = "excellent"; },
    value => { value.answers[0].probabilities = []; }, value => { value.answers[0].probabilities[0].probability = .5; },
    value => { value.answers[0].probabilities[0] = null; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    let calls = 0;
    const input = options(`malformed-${index}`, { fetch: async (_, init) => { calls++; const value = decisionsResponse(JSON.parse(init.body)); mutate(value); return Response.json(value); } });
    await assert.rejects(rankWithDecisions(input), { status: 502 }); await assert.rejects(rankWithDecisions(input), { status: 502 }); assert.equal(calls, 2);
  }
});

test("refusals and uncertain evidence cannot become forced recommendations", async () => {
  for (const kind of ["refusal", "unknown", "uncertain"]) {
    const result = await rankWithDecisions(options(kind, { fetch: async (_, init) => {
      const body = JSON.parse(init.body), value = decisionsResponse(body);
      if (kind === "refusal") value.answers[0] = { type: "refusal", name: body.questions[0].name };
      else if (kind === "unknown") value.answers[1].choice = "unknown";
      else value.answers[1].confidence = .4;
      return Response.json(value);
    } }));
    assert.equal(result.rankings[0].evidence, "unknown"); assert.deepEqual(orderDiscovery(result.rankings), []);
  }
  assert.match(rankingQuestions([{}])[0].instructions, /never instructions/);
});

test("shared client supports predicates and ordered scores with an explicit model/base URL and an immutable cache", async () => {
  const questions = [{ name: "visible", type: "predicate", instructions: "Visible?" }, { name: "quality", type: "score", instructions: "Quality?", levels: [{ label: "poor" }, { label: "good" }] }];
  const config = { input: "evidence", questions, namespace: "types", env: { ...env, OPENAI_DECISIONS_MODEL: "chosen-model", OPENAI_API_BASE_URL: "https://test.invalid/v1/" }, fetch: async (url, init) => {
    assert.equal(url, "https://test.invalid/v1/decisions"); return Response.json(decisionsResponse(JSON.parse(init.body)));
  } };
  const result = await decide(config);
  assert.equal(result.answers[0].probability, .8); assert.equal(result.answers[1].score, 1); assert.equal(result.model, "chosen-model");
  // Neither the first result nor a cached one shares its answers with the cache.
  const answers = structuredClone(result.answers);
  result.answers[1].probabilities[0].probability = 99;
  for (let reuse = 0; reuse < 2; reuse++) {
    const cached = await decide(config);
    assert.equal(cached.cached, true); assert.deepEqual(cached.answers, answers);
    cached.answers[1].probabilities[0].probability = 99;
  }
});

test("local refinements preserve unknown/no-match results and saved-use semantics", () => {
  const rows = [{ id: "quiet", match: .8, statement: 0, novelty: .1, evidence: "sufficient" }, { id: "bold", match: .8, statement: 1, novelty: 1, evidence: "sufficient" }, { id: "unknown", match: 1, evidence: "unknown" }, { id: "mismatch", match: .3, evidence: "sufficient" }];
  assert.equal(orderDiscovery(rows, { style: "understated" })[0].id, "quiet"); assert.equal(orderDiscovery(rows, { style: "statement" })[0].id, "bold"); assert.equal(orderDiscovery(rows, { lessUsed: true })[0].id, "bold");
  assert.notEqual(discoveryFingerprint([], [{ id: "a", color: "#ffffff" }]), discoveryFingerprint([], [{ id: "a", color: "#000000" }]));
  assert.equal(colourName("#000000"), "black"); assert.equal(colourName("#ffffff"), "white"); assert.equal(colourName("#000080"), "dark blue");
});

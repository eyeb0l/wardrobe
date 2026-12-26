import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { API, harness } from "./test-helpers/outfit-harness.mjs";

test("shared outfit harness passes bodyless 304 responses through alongside JSON and image Buffers", async (t) => {
  const h = await harness(t);
  const initial = await h.request("GET", API, undefined, null);
  assert.equal(initial.status, 200);
  assert.ok(initial.headers.etag, "collection response includes an ETag");
  assert.equal(initial.result.outfits.length, 6);

  const cached = await h.request("GET", API, undefined, null, { "if-none-match": initial.headers.etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.result, undefined);

  const image = await h.request("GET", initial.result.outfits[0].image);
  assert.ok(Buffer.isBuffer(image));
  assert.ok(image.length > 0);
});

test("shared outfit harness removes its temporary root even when early fixture setup fails", async (t) => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), "outfit-harness-cleanup-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  t.mock.method(os, "tmpdir", () => sandbox);
  t.mock.method(sharp.prototype, "png", () => { throw new Error("Injected early fixture write failure"); });

  const afterHooks = [];
  const mockT = { after(fn) { afterHooks.push(fn); } };
  await assert.rejects(() => harness(mockT), /Injected early fixture write failure/);
  assert.equal((await readdir(sandbox)).length, 1);

  for (const hook of afterHooks.reverse()) await hook();
  assert.deepEqual(await readdir(sandbox), []);

  // Restore mocks and verify the normal close and cleanup path also removes the temp root.
  t.mock.restoreAll();
  t.mock.method(os, "tmpdir", () => sandbox);
  const normalHooks = [];
  const h = await harness({ after(fn) { normalHooks.push(fn); } });
  assert.equal((await readdir(sandbox)).length, 1);
  assert.ok(h.root.startsWith(sandbox));
  for (const hook of normalHooks.reverse()) await hook();
  assert.deepEqual(await readdir(sandbox), []);
});

test("explicit empty OPENAI_API_KEY in harness stays offline even when process.env.OPENAI_API_KEY is set", async (t) => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "ambient-dummy-key";
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });

  const h = await harness(t, { env: { OPENAI_API_KEY: "" } });
  // Re-assert ambient key after harness creation to prove empty override does not rely on process-wide clearing.
  process.env.OPENAI_API_KEY = "ambient-dummy-key";

  const weather = await h.request("POST", `${API}/weather/estimate`, { outfitIds: ["original-1"] }, null);
  assert.equal(weather.status, 503);

  const accessories = await h.request("POST", `${API}/original-1/accessories`, {}, null);
  assert.equal(accessories.status, 503);

  const saved = await h.request("POST", `${API}/original-1/variations`, {
    requestId: randomUUID(), name: "Offline variation",
    expectedGarmentIds: h.originals[0].garmentIds, expectedImage: h.originals[0].image,
    replacedGarmentId: "top-1", replacementGarmentId: "top-2",
  });
  const photo = await h.request("POST", `${API}/${saved.id}/photo`, { requestId: randomUUID(), modelReferenceId: "default" }, null);
  assert.equal(photo.status, 503);
  assert.deepEqual(h.requests, []);
});

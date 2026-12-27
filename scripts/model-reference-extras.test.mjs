import assert from "node:assert/strict";
import test from "node:test";
import { modelReferenceExtras } from "./model-reference-extras.mjs";
import { withStorage } from "./storage-fs.mjs";

const entry = (name, regular = true) => ({ name, isFile: () => regular });
const photo = (n) => entry(`model-reference-${n}.png`);

test("numbered references batch only eligible files and skip missing and duplicate paths", async () => {
  const calls = [];
  const store = {
    async containedFiles(directory, names) {
      calls.push({ directory, names });
      // Photo 4 disappeared after readdir. Photo 5 resolves to the default.
      return new Map([
        ["model-reference-10.png", "/data/model-reference-10.png"],
        ["model-reference-5.png", "/data/default.png"],
        ["model-reference-2.png", "/data/model-reference-2.png"],
      ]);
    },
  };
  const resolve = (entries) => withStorage(store, () =>
    modelReferenceExtras("/data", entries, "/data/model-reference-3.png", "/data/default.png"));
  const ignored = [photo(0), photo(1), photo("02"), photo(3), photo("9007199254740992"),
    entry("model-reference-6.png", false), entry("model-reference-7.PNG"), entry("model-reference-8.png.bak")];
  assert.deepEqual(await resolve(ignored), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await resolve([...ignored, photo(10), photo(4), photo(5), photo(2)]), [
    { id: "model-reference-2", label: "Reference 2", number: 2, file: "/data/model-reference-2.png" },
    { id: "model-reference-10", label: "Reference 10", number: 10, file: "/data/model-reference-10.png" },
  ]);
  assert.deepEqual(calls, [{ directory: "/data", names: [10, 4, 5, 2].map(n => photo(n).name) }]);
});

test("numbered references ignore only missing lookups and propagate other storage errors", async () => {
  const resolve = (failure) => withStorage({
    async containedFiles() { throw Object.assign(new Error("lookup failed"), failure); },
  }, () => modelReferenceExtras("/data", [photo(2)], "/data/default.png", null));
  assert.deepEqual(await resolve({ code: "ENOENT" }), []);
  assert.deepEqual(await resolve({ status: 404 }), []);
  await assert.rejects(resolve({ code: "EIO" }), { code: "EIO" });
  await assert.rejects(resolve({ status: 503 }), { status: 503 });
  const remaining = await withStorage({
    async containedFiles(directory, names) {
      if (names.includes(photo(2).name)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return new Map(names.map(name => [name, `${directory}/${name}`]));
    },
  }, () => modelReferenceExtras("/data", [photo(2), photo(3)], "/data/default.png", null));
  assert.deepEqual(remaining.map(reference => reference.id), ["model-reference-3"]);
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildOutfitPrompt } from "./outfit-api.mjs";
import { renderOutfitPrompt } from "./outfit-prompt.mjs";
import { validateSelection } from "../shared/outfit-selection.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("./outfit-prompt.mjs", import.meta.url));
const top = { id: "top", name: "Navy blouse", part: "upperbody" };
const bottom = { id: "bottom", name: "Stone trousers", part: "lowerbody" };
const coat = { id: "coat", name: "Camel coat", part: "wholebody_up" };
const shoes = { id: "shoes", name: "Loafers", part: "shoes" };

test("the skill renders exactly the app's prompt, with references in the app's order", () => {
  const input = { name: "Navy & Camel", setting: "a stone courtyard", garments: [shoes, coat, bottom, top], outerLayerConstruction: "full-front-opening", outerLayerNote: "Six horn buttons" };
  const { prompt, references } = renderOutfitPrompt(input);
  assert.deepEqual(references, ["top", "bottom", "coat", "shoes"]);
  assert.equal(prompt, buildOutfitPrompt({ name: input.name, setting: input.setting, internal: { outerLayerConstruction: "full-front-opening", outerLayerNote: "Six horn buttons" } }, [top, bottom, coat, shoes]));
  assert.match(prompt, /Image 4: exact outer-layer garment reference \(Camel coat\)\./);
  assert.match(prompt, /Observed outer construction: Six horn buttons/);
  const retry = renderOutfitPrompt({ ...input, correction: "Show the shoes", previousImage: true }).prompt;
  assert.match(retry, /Image 6: previous generated attempt/);
  assert.match(retry, /Corrective direction for this attempt: Show the shoes/);
});

test("the outer layer's closure must be stated, and composition follows the app's rules", () => {
  assert.throws(() => renderOutfitPrompt({ name: "A", setting: "B", garments: [top, bottom, coat] }), /after inspecting the outer layer/);
  assert.throws(() => renderOutfitPrompt({ name: "A", setting: "B", garments: [top, bottom], outerLayerConstruction: "pullover" }), /"none" without an outer layer/);
  assert.throws(() => renderOutfitPrompt({ name: "A", setting: "B", garments: [top, { ...top, id: "top-2" }] }), /exactly one top and bottom/);
  assert.match(renderOutfitPrompt({ name: "A", setting: "B", garments: [top, bottom] }).prompt, /Plain understated shoes are allowed/);

  const dress = { id: "dress-1", name: "Linen dress", part: "dresses" };
  const typo = { id: "typo-1", name: "Blouse", part: "upper_body" };
  assert.throws(() => renderOutfitPrompt({ name: "A", setting: "B", garments: [top, bottom, dress] }), /part/);
  assert.throws(() => renderOutfitPrompt({ name: "A", setting: "B", garments: [top, bottom, typo] }), /part/);
  assert.throws(() => validateSelection(["top", "bottom", "dress-1"], new Map([top, bottom, dress].map(item => [item.id, item]))), /supported outfit garment categories/);
  assert.throws(() => validateSelection(["top", "bottom", "typo-1"], new Map([top, bottom, typo].map(item => [item.id, item]))), /supported outfit garment categories/);
  assert.throws(() => renderOutfitPrompt({ name: "A", setting: "B", garments: [{ name: "Navy blouse", part: "upperbody" }, bottom] }), /"garments" must list/);
  assert.throws(() => renderOutfitPrompt({ name: "A", setting: "B", garments: [{ id: "  ", name: "Navy blouse", part: "upperbody" }, bottom] }), /"garments" must list/);
});

test("the CLI prints the prompt and the reference order", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wardrobe-outfit-prompt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "outfit.json");
  await writeFile(file, JSON.stringify({ name: "Weekend", setting: "a park", garments: [bottom, top] }));
  const { stdout, stderr } = await run(process.execPath, [cli, file]);
  assert.match(stdout, /^Use case: identity-preserve/);
  assert.match(stderr, /identity image: top, bottom/);
  await assert.rejects(run(process.execPath, [cli]), /Usage: node scripts\/outfit-prompt\.mjs/);
});

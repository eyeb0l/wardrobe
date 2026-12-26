import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { buildModeledMarkupPrompt, buildModeledPhotoPrompt, buildModeledSettingPrompt } from "./modeled-photo-prompts.mjs";

const run = promisify(execFile);
const cli = new URL("./modeled-photo-prompt.mjs", import.meta.url);

test("the skill CLI renders exactly the same planning and image prompts as the app", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-prompt-parity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "context.json");
  const context = { metadata: { name: "Blue wool cardigan", part: "upperbody", color: "#224466", tags: ["cable knit"] }, previousSetting: "A riverside footpath", recentSettings: ["A riverside footpath"], setting: "A brick passage with weathered doors and soft reflected light.", direction: "Keep the neckline visible" };
  const bytes = JSON.stringify(context);
  await writeFile(file, bytes);
  for (const [mode, builder] of [["plan", buildModeledSettingPrompt], ["image", buildModeledPhotoPrompt]]) {
    const { stdout, stderr } = await run(process.execPath, [cli.pathname, mode, file]);
    assert.equal(stdout, builder(context));
    assert.equal(stderr, "");
  }
  assert.equal(await readFile(file, "utf8"), bytes, "rendering does not alter the supplied context");
  await writeFile(file, JSON.stringify({ setting: " " }));
  await assert.rejects(run(process.execPath, [cli.pathname, "image", file]), /Scene planning/);
});

test("arbitrary invented settings are accepted and scene history is bounded without presets", () => {
  for (const setting of ["A quiet ferry terminal with blue tiles.", "A timber atrium under diffuse winter daylight."]) {
    assert.ok(buildModeledPhotoPrompt({ setting }).includes(`Scene/backdrop: ${setting}`));
  }
  for (const setting of [null, 3, "", " ", "x".repeat(601)]) assert.throws(() => buildModeledPhotoPrompt({ setting }), /Scene planning/);
  const recentSettings = Array.from({ length: 50 }, (_, index) => `Previously planned place ${index}`);
  const prompt = buildModeledSettingPrompt({ recentSettings: [...recentSettings, null, ""] });
  assert.deepEqual(JSON.parse(prompt.split("Context (JSON):\n")[1]).recentSettings, recentSettings.slice(-24));

  const middle = Array.from({ length: 24 }, (_, index) => `Distinct place ${index}`);
  const repeated = buildModeledSettingPrompt({
    previousSetting: "Latest scene B",
    recentSettings: ["Repeated scene A", ...middle, "  Repeated scene A  ", "Latest scene B"],
  });
  const parsed = JSON.parse(repeated.split("Context (JSON):\n")[1]).recentSettings;
  assert.equal(parsed.length, 24);
  assert.deepEqual(parsed, [...middle.slice(2), "Repeated scene A", "Latest scene B"]);
});

test("marked edits keep the photo first and hold the framing", () => {
  const prompt = buildModeledMarkupPrompt({ direction: "  Remove the invented zip. " });
  assert.match(prompt, /^Edit Image 1,/);
  assert.match(prompt, /Image 2 supplies only the person's identity/);
  assert.match(prompt, /Image 3 supplies the exact featured garment/);
  assert.match(prompt, /Requested change in the marked area: Remove the invented zip\.\n/);
  assert.match(prompt, /Do not reframe, crop, zoom or recompose/);
  assert.match(prompt, /Remove every annotation mark/);
  for (const direction of [undefined, "", "  "]) assert.throws(() => buildModeledMarkupPrompt({ direction }), /description of the change/);
});

test("modelled photos ask for a natural pose and don't carry over the reference's clothes", () => {
  const prompt = buildModeledPhotoPrompt({ setting: "A quiet ferry terminal." });
  assert.match(prompt, /natural, unposed stance: weight shifted onto one leg/);
  assert.match(prompt, /Keep hands relaxed and off the clothing/);
  assert.doesNotMatch(prompt, /mostly front-facing/);
  assert.match(prompt, /Replace everything the person wears in Image 1; do not copy any of its clothes/);
});

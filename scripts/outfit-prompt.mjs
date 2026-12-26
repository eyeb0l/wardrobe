import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildOutfitPrompt } from "./outfit-api.mjs";
import { OUTFIT_PARTS, validateSelection } from "../shared/outfit-selection.mjs";

const OUTER = ["none", "full-front-opening", "pullover", "closed-uncertain"];
const USAGE = `Usage: node scripts/outfit-prompt.mjs <outfit.json>

outfit.json: {
  "name": "Navy & Camel Classic",
  "setting": "a quiet warm-stone courtyard",
  "garments": [{ "id": "import-…", "name": "Navy blouse", "part": "upperbody" }, …],
  "outerLayerConstruction": "none | full-front-opening | pullover | closed-uncertain",
  "outerLayerNote": "optional: what you saw on the outer layer",
  "correction": "optional: what to fix on a retry",
  "previousImage": false
}
Prints the same prompt the app sends, with references ordered identity, top, bottom, outer layer, shoes, accessory.`;

/** The app's outfit prompt for an outfit the skill composed itself. */
export function renderOutfitPrompt(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("The outfit must be a JSON object.");
  for (const key of ["name", "setting"]) if (typeof input[key] !== "string" || !input[key].trim()) throw new Error(`"${key}" is required.`);
  if (!Array.isArray(input.garments) || input.garments.some(item => !item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim() || typeof item.name !== "string" || !item.name.trim() || typeof item.part !== "string")) throw new Error('"garments" must list { id, name, part } for every selected piece.');
  if (input.garments.some(item => !OUTFIT_PARTS.includes(item.part))) throw new Error(`Every garment "part" must be one of: ${OUTFIT_PARTS.join(", ")}.`);
  const garments = input.garments.map(item => ({ ...item }));
  const ordered = validateSelection(garments.map(item => item.id), new Map(garments.map(item => [item.id, item])));
  const outer = ordered.some(item => item.part === "wholebody_up");
  const construction = input.outerLayerConstruction ?? (outer ? undefined : "none");
  // The closure decides the layering clause, so it must come from inspecting the reference.
  if (!OUTER.includes(construction) || outer === (construction === "none")) throw new Error(`"outerLayerConstruction" must be ${outer ? "full-front-opening, pullover or closed-uncertain after inspecting the outer layer" : '"none" without an outer layer'}.`);
  const outfit = { name: input.name, setting: input.setting, internal: { outerLayerConstruction: construction, outerLayerNote: input.outerLayerNote || "" } };
  return { prompt: buildOutfitPrompt(outfit, ordered, input.correction || "", Boolean(input.previousImage)), references: ordered.map(item => item.id) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [input, ...extra] = process.argv.slice(2);
    if (!input || extra.length || input === "--help") throw new Error(USAGE);
    const { prompt, references } = renderOutfitPrompt(JSON.parse(await readFile(input, "utf8")));
    process.stderr.write(`Reference order after the identity image: ${references.join(", ")}\n`);
    process.stdout.write(prompt);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

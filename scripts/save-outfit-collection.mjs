import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import sharp from "sharp";
import { acquireOutfitStoreLock } from "./outfit-store-lock.mjs";
import { acceptedFilename, atomicJson, publishImage, readManifest, validateManifest } from "./outfit-storage.mjs";
import * as storage from "./storage-fs.mjs";
import { skillStorage, parseSkillArgs } from "./skill-storage.mjs";
import { OUTFIT_PARTS, pairKey, savedPairs, STAGED_OUTFIT_ID, validateSelection } from "../shared/outfit-selection.mjs";

const within = (directory, file) => file === directory || file.startsWith(`${directory}${path.sep}`);
const REFERENCE_ID = /^(?:default|model-reference-[1-9]\d*)$/;
const PLAN_STATUSES = ["planned", "generated", "accepted"];
const conflict = (id) => Object.assign(new Error(`Outfit ID ${id} already exists with different metadata or image contents. Choose a new outfit ID; existing outfits were preserved.`), { status: 409 });

/** Check one staged outfit against the live wardrobe; throws with the outfit named. */
function checkOutfit(outfit, inventory, requiredGarmentId) {
  if (!STAGED_OUTFIT_ID.test(outfit.id) || outfit.id.length > 120) throw new Error(`Outfit ID ${outfit.id} must be lowercase words joined by single hyphens (at most 120 characters).`);
  if (outfit.image !== `outfit-images/${outfit.id}.png`) throw new Error(`Staged outfit ${outfit.id} must use the image path outfit-images/${outfit.id}.png.`);
  if (typeof outfit.modelReferenceId !== "string" || !REFERENCE_ID.test(outfit.modelReferenceId)) throw new Error(`Outfit ${outfit.id} needs the modelReferenceId of the selected reference ("default" or "model-reference-N").`);
  if (outfit.garmentIds.some((id) => !inventory.has(id))) throw new Error(`Outfit ${outfit.id} refers to a garment that is hidden, deleted, cannot be used in outfits (such as a dress) or is no longer in the live wardrobe. Refresh the snapshot before saving.`);
  try { validateSelection(outfit.garmentIds, inventory); }
  catch (error) { throw new Error(`Outfit ${outfit.id}: ${error.message}`); }
  if (requiredGarmentId && !outfit.garmentIds.includes(requiredGarmentId)) throw new Error(`Outfit ${outfit.id} must include the required garment ${requiredGarmentId}.`);
}

/**
 * Add a reviewed, staged collection without overwriting existing records.
 * With `planOnly`, check a planned batch against the live wardrobe before any
 * images exist; nothing is written.
 */
export async function saveOutfitCollection({ dataDir, stagedManifestPath, store, dryRun = false, planOnly = false, requiredGarmentId }) {
  const stagedFile = await realpath(stagedManifestPath);
  const stageDir = path.dirname(stagedFile);
  const staged = validateManifest(JSON.parse(await readFile(stagedFile, "utf8")), stagedFile);
  const allowed = planOnly ? PLAN_STATUSES : ["accepted"];
  if (!staged.outfits.length || staged.outfits.some((outfit) => !allowed.includes(outfit.status))) throw new Error(planOnly ? `A planned batch may only use the statuses ${PLAN_STATUSES.join(", ")}.` : "The staged collection must contain reviewed, accepted outfits only.");
  const save = async () => {
    const directory = await storage.realpath(dataDir);
    if (within(directory, stageDir)) throw new Error("Keep the staged manifest and images outside the configured data directory.");
    const manifestPath = path.join(directory, "outfits.json");
    const manifest = await readManifest(directory);
    const imageDir = path.join(directory, "outfit-images");
    const existing = new Map(manifest.outfits.map((outfit) => [outfit.id, outfit]));
    let library;
    try { library = JSON.parse(await storage.readFile(path.join(directory, "library.json"), "utf8")); }
    catch (error) { if (error.code === "ENOENT") throw new Error("This store has no wardrobe library.json; outfits need imported garments."); throw error; }
    // Like the app's planner, outfits use only the five outfit parts: dresses are not offered.
    const inventory = new Map(library.filter((item) => !item.hidden && !item.deleted && OUTFIT_PARTS.includes(item.part)).map((item) => [item.id, item]));
    if (requiredGarmentId && !inventory.has(requiredGarmentId)) throw new Error(`The required garment ${requiredGarmentId} is hidden, deleted, cannot be used in outfits or is not in the live wardrobe.`);
    // A new look needs a top-and-bottom pair no accepted look or earlier staged look uses.
    const taken = savedPairs(manifest.outfits, inventory);
    for (const outfit of staged.outfits) {
      checkOutfit(outfit, inventory, requiredGarmentId);
      if (existing.has(outfit.id)) continue;
      const pair = pairKey(outfit.garmentIds, inventory);
      if (taken.has(pair)) throw new Error(`Outfit ${outfit.id} repeats a top-and-bottom pair already saved or earlier in this batch. Changing the outer layer, shoes or accessory does not make a new pair.`);
      taken.add(pair);
    }
    if (planOnly) {
      const reused = staged.outfits.filter((outfit) => existing.has(outfit.id)).map((outfit) => outfit.id);
      if (reused.length) throw new Error(`Outfit IDs already used in the collection (including removed looks): ${reused.join(", ")}. Choose new IDs.`);
      return {
        planOnly,
        valid: staged.outfits.length,
        outfits: staged.outfits.map(({ id, garmentIds }) => ({ id, garmentIds })),
        note: "Plan check only: this command wrote nothing to the wardrobe and generates no images.",
      };
    }
    const additions = [];
    const saved = [];
    // Validate the whole batch and every ID before publishing any images.
    for (const outfit of staged.outfits) {
      const source = await realpath(path.join(stageDir, outfit.image));
      if (!within(stageDir, source) || within(directory, source) || !(await lstat(source)).isFile()) throw new Error(`Staged image for ${outfit.id} is outside its staging directory or unavailable.`);
      const bytes = await readFile(source);
      const input = sharp(bytes, { limitInputPixels: 64e6 });
      if ((await input.metadata()).format !== "png") throw new Error(`Staged image for ${outfit.id} must be a PNG.`);
      await input.stats(); // Decode the complete image before it can be accepted.
      const previous = existing.get(outfit.id);
      if (previous) {
        if (Object.entries(outfit).some(([key, value]) => key !== "image" && !isDeepStrictEqual(previous[key], value))) throw conflict(outfit.id);
        const filename = acceptedFilename(previous.image);
        const previousFile = filename && path.join(imageDir, filename);
        if (!previousFile || !(await storage.lstat(previousFile)).isFile() || !bytes.equals(await storage.readFile(previousFile))) throw conflict(outfit.id);
        saved.push(previous);
      } else {
        const filename = `${outfit.id}-${createHash("sha256").update(bytes).digest("hex")}.png`;
        const record = { ...outfit, image: `/api/outfits/images/${filename}` };
        additions.push({ record, bytes, filename });
        saved.push(record);
      }
    }
    // Keep collection-level activity, plans, and unknown metadata owned by the
    // live manifest, and validate the actual merged manifest before publishing
    // any images (including during dry runs).
    const nextManifest = { ...manifest, outfits: [...manifest.outfits, ...additions.map(({ record }) => record)] };
    validateManifest(nextManifest, manifestPath);
    if (additions.length && !dryRun) {
      // On a brand-new store, establish the empty manifest first. If a later
      // save fails, its immutable image orphan cannot masquerade as a lost
      // manifest and prevent a safe retry.
      try { await storage.lstat(manifestPath); }
      catch (error) { if (error.code !== "ENOENT") throw error; await atomicJson(manifestPath, manifest); }
      await storage.mkdir(imageDir, { recursive: true });
      for (const { filename, bytes } of additions) await publishImage(path.join(imageDir, filename), bytes);
      await atomicJson(manifestPath, nextManifest);
    }
    return { dryRun, added: additions.length, existing: saved.length - additions.length, total: manifest.outfits.length + additions.length, manifestPath, outfits: saved };
  };
  if (store) return storage.withStorage(store, () => dryRun || planOnly ? save() : store.withLease(save));
  if (dryRun || planOnly) return save();
  const release = await acquireOutfitStoreLock(dataDir);
  try { return await save(); } finally { await release(); }
}

async function main() {
  const options = parseSkillArgs(process.argv.slice(2), { positional: true, allowPlanOnly: true });
  if (!options.stagedManifestPath) throw new Error('Usage: node scripts/save-outfit-collection.mjs STAGED_MANIFEST --target cloud|local [--data-dir PATH] [--require GARMENT_ID] [--plan-only | --dry-run]');
  const selected = await skillStorage(options);
  const result = await saveOutfitCollection({ ...options, requiredGarmentId: options.require, dataDir: selected.dataDir, store: selected.target === 'cloud' ? selected.store : undefined });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}

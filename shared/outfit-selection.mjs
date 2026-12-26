// The garment rules every saved outfit follows, shared by the app's generation
// API and the reviewed save helper used by the generate-outfits skill.

export const OUTFIT_PARTS = ["upperbody", "lowerbody", "wholebody_up", "shoes", "accessories_up"];
const BASE_PARTS = ["upperbody", "lowerbody"];
// IDs the skill writes itself: lowercase words joined by single hyphens.
export const STAGED_OUTFIT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** The outfit's top-and-bottom pair; outer layers, shoes and accessories do not make a new pair. */
export const pairKey = (ids, inventory) => ids.filter((id) => BASE_PARTS.includes(inventory.get(id)?.part)).sort().join("|");

/**
 * Exactly one top and one bottom, at most one item of each optional part, and
 * every garment present in `inventory` (a Map of id → item). Returns the items
 * in reference order: top, bottom, outer layer, shoes, accessory.
 */
export function validateSelection(ids, inventory) {
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 5 || ids.some((id) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length) throw fail("Outfits must use distinct local garment IDs.");
  const selected = ids.map((id) => inventory.get(id));
  if (selected.some((item) => !item)) throw fail("A selected wardrobe garment is missing or its local image is unavailable. Restore it before retrying.", 409);
  if (selected.some((item) => !OUTFIT_PARTS.includes(item.part))) throw fail("Each outfit may only use supported outfit garment categories.");
  for (const part of OUTFIT_PARTS) {
    const count = selected.filter((item) => item.part === part).length;
    if (count > 1 || (BASE_PARTS.includes(part) && count !== 1)) throw fail("Each outfit requires exactly one top and bottom, and at most one item of each optional category.");
  }
  return selected.sort((a, b) => OUTFIT_PARTS.indexOf(a.part) - OUTFIT_PARTS.indexOf(b.part));
}

/** Pairs already taken by saved looks. Removed looks free their pair. */
export const savedPairs = (outfits, inventory) => new Set(outfits.filter((outfit) => outfit.status === "accepted").map((outfit) => pairKey(outfit.garmentIds || [], inventory)));

import { createHash } from "node:crypto";
import sharp from "sharp";
import { currentStorage, readFile, stat, imageIdentity, originalImage } from "./storage-fs.mjs";

const prepared = new Map();
const pending = new Map();
let cacheBytes = 0;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const fail = () => Object.assign(new Error("An image is unavailable for checking. Refresh and review it again."), { status: 409 });
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const hostedIdentity = identity => `hosted:${JSON.stringify(identity)}`;

export async function prepareDecisionBytes(bytes) {
  if (bytes.length > 30 * 1024 * 1024) throw fail();
  const image = await sharp(bytes, { limitInputPixels: 50_000_000, animated: false }).rotate()
    .resize({ width: 768, height: 768, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).jpeg({ quality: 85 }).toBuffer();
  return { image_url: `data:image/jpeg;base64,${image.toString("base64")}` };
}

async function readDecisionSource(file) {
  const immutable = await imageIdentity(file);
  if (immutable) return { identity: hostedIdentity(immutable) };
  if ((await stat(file)).size > 30 * 1024 * 1024) throw fail();
  const bytes = await readFile(file);
  return { identity: `bytes:${digest(bytes)}`, bytes };
}

export const decisionImageIdentity = async (file) => (await readDecisionSource(file)).identity;

export async function prepareDecisionImage(file) {
  try {
    let { identity, bytes } = await readDecisionSource(file);
    const key = JSON.stringify([file, identity]);
    if (prepared.has(key)) return { ...prepared.get(key), file };
    let work = pending.get(key);
    if (!work) {
      // Batches can share a garment. Coalesce its download and decode only
      // after every caller has resolved the current immutable/content identity.
      work = (async () => {
        if (!bytes) {
          const snapshot = await originalImage(file);
          if (snapshot) {
            // Never cache replacement pixels under the earlier identity. A
            // later restoration of the original must not expose the replacement.
            if (hostedIdentity(snapshot.identity) !== identity) throw fail();
            bytes = snapshot.bytes;
          } else bytes = await readFile(file);
        }
        // White preserves holes in transparent cutouts without sending alpha or
        // display transforms. Rotate before sizing and strip EXIF metadata.
        const image = await prepareDecisionBytes(bytes);
        const value = { identity, ...image };
        const size = Buffer.byteLength(value.image_url);
        while (prepared.size && (prepared.size >= 64 || cacheBytes + size > MAX_CACHE_BYTES)) {
          const oldest = prepared.keys().next().value;
          cacheBytes -= Buffer.byteLength(prepared.get(oldest).image_url); prepared.delete(oldest);
        }
        if (size <= MAX_CACHE_BYTES) { prepared.set(key, value); cacheBytes += size; }
        return value;
      })().finally(() => pending.delete(key));
      pending.set(key, work);
    }
    return { ...await work, file };
  } catch { throw fail(); }
}

export async function prepareEvidence(entries) {
  const images = [];
  // Decode sequentially to bound peak memory. Identical files are reused while
  // every label still gets an explicit association with its image.
  for (const { label, file } of entries) images.push({ label, ...await prepareDecisionImage(file) });
  return images;
}

export const imageInput = images => images.flatMap(({ label, image_url }) => [
  { type: "input_text", text: `Visual evidence ${label}:` },
  { type: "input_image", image_url, detail: "high" },
]);

export async function evidenceUnchanged(images) {
  const store = currentStorage();
  if (store?.imageIdentities && images.length > 1) {
    try {
      const identities = await store.imageIdentities(Array.from(images, image => image.file));
      return images.every((image, i) => identities[i] && hostedIdentity(identities[i]) === image.identity);
    } catch { return false; }
  }
  for (const image of images) {
    try { if (await decisionImageIdentity(image.file) !== image.identity) return false; }
    catch { return false; }
  }
  return true;
}

import path from "node:path";
import { containedFiles } from "./storage-fs.mjs";

// Each API resolves its own default. Only look up metadata for numbered photos,
// since the selected image is read and validated separately.
export async function modelReferenceExtras(dataDir, entries, defaultPath, defaultReal) {
  const candidates = [];
  for (const entry of entries) {
    const number = Number(entry.name.match(/^model-reference-([1-9]\d*)\.png$/)?.[1]);
    if (!entry.isFile() || !Number.isSafeInteger(number) || number < 2 || path.join(dataDir, entry.name) === defaultPath) continue;
    candidates.push({ filename: entry.name, number });
  }
  if (!candidates.length) return [];

  let files;
  try {
    files = await containedFiles(dataDir, candidates.map(({ filename }) => filename));
  } catch (error) {
    if (error.code !== "ENOENT" && error.status !== 404) throw error;
    // Some adapters report a missing candidate by throwing instead of
    // returning a partial map. Keep the other photos available in that case.
    if (candidates.length === 1) return [];
    files = new Map();
    for (const { filename } of candidates) {
      try { files.set(filename, (await containedFiles(dataDir, [filename])).get(filename)); }
      catch (failure) { if (failure.code !== "ENOENT" && failure.status !== 404) throw failure; }
    }
  }
  const extras = [];
  for (const { filename, number } of candidates) {
    const file = files.get(filename);
    if (!file || file === defaultReal) continue;
    extras.push({ id: `model-reference-${number}`, label: `Reference ${number}`, number, file });
  }
  return extras.sort((a, b) => a.number - b.number);
}

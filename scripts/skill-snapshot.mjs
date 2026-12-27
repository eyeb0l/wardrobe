import * as local from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { skillStorage, parseSkillArgs } from './skill-storage.mjs';
import { withStorage } from './storage-fs.mjs';
import { readManifest } from './outfit-storage.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function hasEntries(store, directory) {
  try { return (await store.readdir(directory)).length > 0; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function readLibraryState(store, libraryPath, dataDir, target) {
  try {
    const bytes = Buffer.from(await store.readFile(libraryPath));
    const records = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(records)) throw new Error('The saved library must be an array.');
    return { missing: false, bytes, records };
  } catch (error) {
    if (error.code === 'ENOENT' && target === 'local') {
      if (await hasEntries(store, path.join(dataDir, 'imported'))) {
        throw new Error('The wardrobe library manifest is missing, but imported files still exist.');
      }
      return { missing: true, bytes: null, records: [] };
    }
    throw error;
  }
}

// A task snapshot, not a backup: owned cutouts, reference originals and saved
// outfit metadata only. Jobs, credentials and generated display copies stay out.
export async function snapshotForSkill({ target, dataDir, store, reference, out, reuse }) {
  if (!out) throw new Error('--out must name a new directory outside the live data directory.');
  const output = path.resolve(out);
  const parent = await local.realpath(path.dirname(output));
  const resolvedOutput = path.join(parent, path.basename(output));
  const resolvedDataDir = target === 'local' ? path.resolve(dataDir) : dataDir;
  const sourceRoot = target === 'local' ? await local.realpath(resolvedDataDir) : dataDir;
  if (resolvedOutput === sourceRoot || resolvedOutput.startsWith(sourceRoot + path.sep)) throw new Error('Keep task snapshots outside the live data directory.');
  let reuseRoot;
  const reusable = new Map();
  if (reuse) {
    reuseRoot = await local.realpath(path.resolve(reuse));
    const previous = JSON.parse(await local.readFile(path.join(reuseRoot, 'snapshot.json'), 'utf8'));
    if (!Array.isArray(previous.files) || previous.target !== target) throw new Error('--reuse must name a completed snapshot of the same target.');
    for (const file of previous.files) {
      if (typeof file.name === 'string' && /^(?:imported\/[\w.-]+\.(?:png|jpe?g|webp)|model-reference(?:-[1-9]\d*)?\.png)$/i.test(file.name)
        && /^[a-f0-9]{64}$/.test(file.sha256) && /^blob-sha256:[a-f0-9]{64}$/.test(file.identity)) reusable.set(file.name, file);
    }
  }
  // Read and validate the authoritative metadata before creating the output.
  const libraryPath = path.join(resolvedDataDir, 'library.json');
  const initialLibrary = await readLibraryState(store, libraryPath, resolvedDataDir, target);
  const library = initialLibrary.records.filter(item => !item.hidden);
  const outfits = await withStorage(store, () => readManifest(resolvedDataDir));
  if (initialLibrary.missing && outfits.outfits.length > 0) {
    throw new Error('The wardrobe library manifest is missing, but saved outfits still exist.');
  }
  const files = new Map();
  for (const item of library) {
    const filename = typeof item.image === 'string' && item.image.match(/^\/api\/import\/library\/([\w.-]+\.(?:png|jpe?g|webp))$/i)?.[1];
    if (!filename) throw new Error(`Unsupported image path for wardrobe item ${item.id}; inspect the live record instead of guessing a local path.`);
    files.set(`imported/${filename}`, path.join(resolvedDataDir, 'imported', filename));
  }
  const references = [];
  const defaultReference = reference
    ? (target === 'local' ? path.resolve(reference) : reference)
    : path.join(resolvedDataDir, 'model-reference.png');
  try {
    if ((await store.stat(defaultReference)).isFile()) {
      references.push({ id: 'default', file: 'model-reference.png', source: defaultReference });
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const entries = await store.readdir(resolvedDataDir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const extras = entries.flatMap(entry => {
    const match = entry.name.match(/^model-reference-([1-9]\d*)\.png$/);
    const number = Number(match?.[1]);
    const file = path.join(resolvedDataDir, entry.name);
    if (!entry.isFile() || !Number.isSafeInteger(number) || number < 2 || file === defaultReference) return [];
    return [{ id: `model-reference-${number}`, file: entry.name, source: file, number }];
  }).sort((a, b) => a.number - b.number);
  references.push(...extras);
  for (const ref of references) files.set(ref.file, ref.source);
  await local.mkdir(resolvedOutput, { mode: 0o700 }); // Existing output is never overwritten.
  await local.mkdir(path.join(resolvedOutput, 'imported'), { mode: 0o700 });
  const fingerprints = [];
  // Each cloud check captures the stat and immutable identity together. Keep
  // the separate identity check for older adapters and files without a Blob.
  const imageStat = file => store.imageMetadata?.(file) ?? store.stat(file);
  const imageIdentity = (file, stat) => stat.identity ?? store.imageIdentity?.(file);
  let reusedImages = 0;
  for (const [name, source] of files) {
    if (target === 'local' && (name.startsWith('imported/') || /^model-reference-[1-9]\d*\.png$/.test(name))) {
      const real = await local.realpath(source);
      if (!real.startsWith(sourceRoot + path.sep)) throw new Error(`Wardrobe image escapes its data directory: ${name}`);
      if (/^model-reference-[1-9]\d*\.png$/.test(name) && !(await local.lstat(source)).isFile()) {
        throw new Error(`Wardrobe image must be a regular file: ${name}`);
      }
    }
    const before = await imageStat(source);
    if (!before.isFile()) throw new Error(`Wardrobe image must be a regular file: ${name}`);
    const identity = await imageIdentity(source, before);
    let bytes;
    const previous = reusable.get(name);
    if (identity && previous?.identity === identity) {
      // Reuse only a verified original with the same live immutable identity.
      // Read into an independent buffer: no symlinks/hardlinks to older tasks.
      try {
        const cachedFile = path.join(reuseRoot, name);
        const real = await local.realpath(cachedFile);
        if (real.startsWith(reuseRoot + path.sep) && (await local.lstat(cachedFile)).isFile()) {
          const cached = await local.readFile(cachedFile);
          if (cached.length === before.size && hash(cached) === previous.sha256) bytes = cached;
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (bytes) reusedImages++;
    else bytes = await store.readFile(source);
    const after = await imageStat(source);
    if (!after.isFile() || before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes.length !== after.size
      || identity !== await imageIdentity(source, after)) throw new Error('Wardrobe changed during snapshot; retry into a fresh directory.');
    await local.writeFile(path.join(resolvedOutput, name), bytes, { flag: 'wx', mode: 0o600 });
    fingerprints.push({ name, source, size: after.size, mtimeMs: after.mtimeMs, sha256: hash(bytes), identity });
  }
  // Recheck metadata and versions without taking or modifying the writer lease.
  let currentLibrary;
  try { currentLibrary = await readLibraryState(store, libraryPath, resolvedDataDir, target); }
  catch (error) {
    if (initialLibrary.missing) throw new Error('Wardrobe metadata changed during snapshot; retry into a fresh directory.');
    throw error;
  }
  const libraryUnchanged = initialLibrary.missing
    ? currentLibrary.missing
    : !currentLibrary.missing && initialLibrary.bytes.equals(currentLibrary.bytes);
  if (!libraryUnchanged || JSON.stringify(outfits) !== JSON.stringify(await withStorage(store, () => readManifest(resolvedDataDir)))) throw new Error('Wardrobe metadata changed during snapshot; retry into a fresh directory.');
  for (const file of fingerprints) {
    const current = await imageStat(file.source);
    if (!current.isFile() || current.size !== file.size || current.mtimeMs !== file.mtimeMs || file.identity !== await imageIdentity(file.source, current)) throw new Error('Wardrobe image changed during snapshot; retry into a fresh directory.');
  }
  await local.writeFile(path.join(resolvedOutput, 'library.json'), JSON.stringify(library, null, 2), { flag: 'wx', mode: 0o600 });
  await local.writeFile(path.join(resolvedOutput, 'outfits.json'), JSON.stringify(outfits, null, 2), { flag: 'wx', mode: 0o600 });
  const result = { target, capturedAt: new Date().toISOString(), directory: resolvedOutput, wardrobeCount: library.length, reusedImages,
    outfitCount: outfits.outfits.length, references: references.map(({ id, file }) => ({ id, file })),
    files: fingerprints.map(({ name, sha256, identity }) => ({ name, sha256, ...(identity ? { identity } : {}) })) };
  // Written last: its presence identifies a completed, verified task snapshot.
  await local.writeFile(path.join(resolvedOutput, 'snapshot.json'), JSON.stringify(result, null, 2), { flag: 'wx', mode: 0o600 });
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseSkillArgs(process.argv.slice(2));
    const selected = await skillStorage(options);
    const result = await snapshotForSkill({ ...selected, out: options.out, reuse: options.reuse });
    console.log(JSON.stringify({ ...result, files: result.files.length }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

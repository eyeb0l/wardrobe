import { createHash, randomUUID } from 'node:crypto';
import { readFile } from './storage-fs.mjs';
import { atomicJson } from './outfit-storage.mjs';
import { compareWardrobeItems, resetOrderOnCategoryChange } from '../shared/wardrobe-order.mjs';
import { garmentAvailability } from '../shared/garment-availability.mjs';
import { normalizeCare } from '../shared/garment-care.mjs';

const locks = new Map();
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const parts = new Set(['upperbody', 'dresses', 'wholebody_up', 'lowerbody', 'accessories_up', 'shoes']);
export const editableFields = ['name', 'part', 'color', 'secondaryColor', 'tags', 'availability', 'care'];
const object = value => value && typeof value === 'object' && !Array.isArray(value);

export async function readLibrary(file) {
  let records;
  try { records = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!Array.isArray(records) || records.some(item => !object(item) || typeof item.id !== 'string')
    || new Set(records.map(item => item.id)).size !== records.length) throw fail('The wardrobe library is invalid. Restore it before editing.', 503);
  return records;
}

// Cloud callers also hold the fenced storage lease. This queue prevents local
// import approvals and edits from replacing one another's library snapshots.
export async function withLibraryLock(file, callback) {
  const prior = locks.get(file) || Promise.resolve();
  const work = prior.catch(() => {}).then(callback);
  locks.set(file, work);
  try { return await work; } finally { if (locks.get(file) === work) locks.delete(file); }
}

export function publicLibraryItem(item) {
  const { _editVersion, _pendingAssetCleanup, hidden, ...record } = item;
  record.availability = garmentAvailability(item);
  // Care joins the revision only once recorded, so adding the field leaves
  // every existing item's revision (and any open editor) unchanged.
  const state = editableFields.filter(field => field !== 'care' || item.care).map(field => item[field] ?? null);
  record.revision = createHash('sha256').update(JSON.stringify([_editVersion ?? null, hidden === true, ...state])).digest('hex');
  return record;
}

export function validateEdit(input) {
  if (!object(input) || Object.keys(input).some(key => !editableFields.includes(key))) throw fail('Invalid wardrobe edit.');
  const edit = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'name') { if (typeof value !== 'string' || value.length > 200) throw fail('Name must be at most 200 characters.'); edit.name = value.trim(); }
    else if (key === 'part') { if (!parts.has(value)) throw fail('Unknown wardrobe category.'); edit.part = value; }
    else if (key === 'availability') {
      if (!['ready', 'laundry'].includes(value)) throw fail('Availability must be Ready or In laundry.');
      edit.availability = value;
    }
    else if (key === 'care') edit.care = normalizeCare(value);
    else if (key === 'tags') {
      if (!Array.isArray(value) || value.length > 40 || value.some(tag => typeof tag !== 'string' || tag.length > 100)) throw fail('Invalid detail tags.');
      edit.tags = [...new Set(value.map(tag => tag.trim()).filter(Boolean))];
    } else {
      if (value !== null && (typeof value !== 'string' || !/^#[a-f0-9]{6}$/i.test(value))) throw fail('Colours must be six-digit hex values.');
      edit[key] = value;
    }
  }
  return edit;
}

function checkedItem(records, id, revision) {
  const item = records.find(item => item.id === id && !item.hidden);
  if (!item) throw fail('Wardrobe item no longer exists.', 404);
  if (typeof revision !== 'string' || revision !== publicLibraryItem(item).revision) throw fail('This item changed on another device. Close and reopen it before saving again.', 409);
  return item;
}

export function saveLibraryEdit(file, id, payload) {
  if (!object(payload)) throw fail('Invalid wardrobe edit.');
  const { revision, changes } = payload;
  const edit = validateEdit(changes);
  return withLibraryLock(file, async () => {
    const records = await readLibrary(file);
    const item = checkedItem(records, id, revision);
    const next = { ...item, ...edit, _editVersion: randomUUID() };
    if (next.care === null) delete next.care;
    const updated = resetOrderOnCategoryChange(item, next);
    await atomicJson(file, records.map(value => value === item ? updated : value));
    return publicLibraryItem(updated);
  });
}

export function setLibraryAvailability(file, payload) {
  if (!object(payload) || !['ready', 'laundry'].includes(payload.availability)
    || !Array.isArray(payload.items) || !payload.items.length || payload.items.length > 2000
    || payload.items.some(item => !object(item) || typeof item.id !== 'string' || typeof item.revision !== 'string')
    || new Set(payload.items.map(item => item.id)).size !== payload.items.length) throw fail('Invalid availability update.');
  return withLibraryLock(file, async () => {
    const records = await readLibrary(file);
    // Validate the whole batch before writing anything. A stale selection must
    // never partially mark a load ready or overwrite another device's edits.
    const selected = new Set(payload.items.map(({ id, revision }) => checkedItem(records, id, revision).id));
    const next = records.map(item => selected.has(item.id)
      ? { ...item, availability: payload.availability, _editVersion: randomUUID() } : item);
    await atomicJson(file, next);
    return next.filter(item => selected.has(item.id)).map(publicLibraryItem);
  });
}

export function reorderLibrary(file, payload) {
  const validIds = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 10000
    && ids.every(id => typeof id === 'string') && new Set(ids).size === ids.length;
  if (!object(payload) || !parts.has(payload.part) || !validIds(payload.ids) || !validIds(payload.expectedIds)
    || payload.ids.length !== payload.expectedIds.length) throw fail('Invalid wardrobe order.');
  const expected = new Set(payload.expectedIds);
  if (payload.ids.some(id => !expected.has(id))) throw fail('Invalid wardrobe order.');
  return withLibraryLock(file, async () => {
    const records = await readLibrary(file);
    const current = records.filter(item => !item.hidden && item.part === payload.part).sort(compareWardrobeItems);
    if (current.length !== payload.expectedIds.length || current.some((item, index) => item.id !== payload.expectedIds[index])) {
      throw fail('This category changed on another device. Refresh the wardrobe and try again.', 409);
    }
    const positions = new Map(payload.ids.map((id, index) => [id, index]));
    const next = records.map(item => positions.has(item.id) ? { ...item, sortOrder: positions.get(item.id) } : item);
    await atomicJson(file, next);
    return next.filter(item => !item.hidden).map(publicLibraryItem);
  });
}

export function deleteLibraryItem(file, id, revision) {
  return withLibraryLock(file, async () => {
    const records = await readLibrary(file);
    // Items managed outside the importer remain in the manifest, but their
    // hidden state now follows the user across devices and generation inputs.
    const imported = /^import-[a-f0-9-]{36}$/i.test(id);
    const pending = imported ? records.find(value => value.id === id && value.hidden === true && typeof value._pendingAssetCleanup === 'string') : null;
    if (pending) {
      if (typeof revision !== 'string' || revision !== pending._pendingAssetCleanup) throw fail('Wardrobe item no longer exists.', 404);
      return { deleted: true, id, imported: true };
    }
    const item = checkedItem(records, id, revision);
    // Keep a tombstone even for imports, so a delayed approval or an old
    // browser migration cannot recreate an item the user deleted.
    const next = records.map(value => value === item
      ? { ...item, hidden: true, _editVersion: randomUUID(), ...(imported ? { _pendingAssetCleanup: revision } : {}) }
      : value);
    await atomicJson(file, next);
    return { deleted: true, id, imported };
  });
}

export function completeDeletedImportCleanup(file, id) {
  return withLibraryLock(file, async () => {
    const records = await readLibrary(file);
    const item = records.find(value => value.id === id && value.hidden === true && value._pendingAssetCleanup !== undefined);
    if (!item) return;
    const { _pendingAssetCleanup, ...cleaned } = item;
    await atomicJson(file, records.map(value => value === item ? cleaned : value));
  });
}

export function migrateLibraryEdits(file, payload) {
  if (!object(payload)) throw fail('Invalid browser edits.');
  const { edits = {}, deleted = [] } = payload;
  if (!object(edits) || Object.keys(edits).length > 2000 || !Array.isArray(deleted) || deleted.length > 2000 || deleted.some(id => typeof id !== 'string')) throw fail('Invalid browser edits.');
  const validated = new Map(Object.entries(edits).map(([id, value]) => [id, validateEdit(value)]));
  const hidden = new Set(deleted);
  return withLibraryLock(file, async () => {
    const records = await readLibrary(file);
    const migrated = [], skipped = [];
    const next = records.map(item => {
      if (!validated.has(item.id) && !hidden.has(item.id)) return item;
      // Server edits always win over stale edits from another browser. Missing
      // records are never recreated, making migration safe to retry.
      if (item._editVersion) { skipped.push(item.id); return item; }
      migrated.push(item.id);
      return resetOrderOnCategoryChange(item, { ...item, ...(validated.get(item.id) || {}), hidden: hidden.has(item.id) || item.hidden === true, _editVersion: randomUUID() });
    });
    if (migrated.length) await atomicJson(file, next);
    return { migrated, skipped };
  });
}

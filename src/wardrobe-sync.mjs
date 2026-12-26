export const EDITS_KEY = 'open-wardrobe-edits-v1';
export const DELETED_KEY = 'open-wardrobe-deleted-v1';
const BACKUP_KEY = 'open-wardrobe-legacy-backup-v1';

export async function wardrobeRequest(url, options) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  let value;
  try { value = await response.json(); } catch { throw new Error('Could not reach the wardrobe. Check your connection and sign-in.'); }
  if (!response.ok) throw Object.assign(new Error(value.error || 'Could not update the wardrobe.'), { status: response.status });
  return value;
}

// Polled lists send back the validator from the copy on screen. An unchanged
// list answers 304 with no body, and the caller keeps what it already shows.
export async function wardrobeRead(url, etag, options) {
  const response = await fetch(url, { cache: 'no-store', ...options, headers: etag ? { 'If-None-Match': etag } : undefined });
  if (etag && response.status === 304) return { notModified: true };
  let value;
  try { value = await response.json(); } catch { throw new Error('Could not reach the wardrobe. Check your connection and sign-in.'); }
  if (!response.ok) throw Object.assign(new Error(value.error || 'Could not update the wardrobe.'), { status: response.status });
  return { value, etag: response.headers.get('ETag') };
}

export async function migrateBrowserEdits(storage, request = wardrobeRequest) {
  let editsRaw, deletedRaw;
  try { editsRaw = storage.getItem(EDITS_KEY); deletedRaw = storage.getItem(DELETED_KEY); }
  catch { return ''; } // Browsers may disable storage; shared edits still work.
  if (!editsRaw && !deletedRaw) return '';
  let edits, deleted;
  try { edits = JSON.parse(editsRaw || '{}'); deleted = JSON.parse(deletedRaw || '[]'); }
  catch { throw new Error('Older browser edits could not be read. They have been kept in this browser.'); }
  const result = await request('/api/import/wardrobe/migrate-edits', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ edits, deleted }),
  });
  // Clear only the exact snapshot acknowledged by the server. Merge into any
  // existing local backup so a later migration cannot discard prior skipped edits.
  try {
    let prior = null;
    try { prior = JSON.parse(storage.getItem(BACKUP_KEY) || 'null'); } catch { prior = null; }
    const priorEdits = prior && typeof prior.edits === 'object' && !Array.isArray(prior.edits) ? prior.edits : {};
    const priorDeleted = Array.isArray(prior?.deleted) ? prior.deleted : [];
    const mergedEdits = { ...priorEdits, ...(edits && typeof edits === 'object' && !Array.isArray(edits) ? edits : {}) };
    const mergedDeleted = [...new Set([...priorDeleted, ...(Array.isArray(deleted) ? deleted : [])])];
    storage.setItem(BACKUP_KEY, JSON.stringify({ edits: mergedEdits, deleted: mergedDeleted }));
    if (storage.getItem(EDITS_KEY) === editsRaw) storage.removeItem(EDITS_KEY);
    if (storage.getItem(DELETED_KEY) === deletedRaw) storage.removeItem(DELETED_KEY);
  } catch { /* Retrying is safe: migrated records cannot overwrite server edits. */ }
  return result.skipped?.length ? 'Older edits from this browser were kept as a backup. Newer shared edits were retained.' : '';
}

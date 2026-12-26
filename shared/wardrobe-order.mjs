export const WARDROBE_CATEGORIES = [
  { id: 'upperbody', label: 'Tops', singular: 'Top' },
  { id: 'dresses', label: 'Dresses', singular: 'Dress' },
  { id: 'wholebody_up', label: 'Jackets', singular: 'Jacket' },
  { id: 'lowerbody', label: 'Bottoms', singular: 'Bottom' },
  { id: 'accessories_up', label: 'Accessories', singular: 'Accessory' },
  { id: 'shoes', label: 'Shoes', singular: 'Shoes' },
];
export const WARDROBE_PARTS = WARDROBE_CATEGORIES.map(category => category.id);

// Saved positions belong to a category. Apply this after resolving all metadata
// overrides so unchanged categories retain their order across every writer.
export function resetOrderOnCategoryChange(previous, next) {
  if (!previous || previous.part === next.part) return next;
  const { sortOrder, ...record } = next;
  return record;
}

export function compareWardrobeItems(a, b) {
  const category = part => WARDROBE_PARTS.includes(part) ? WARDROBE_PARTS.indexOf(part) : WARDROBE_PARTS.length;
  const group = category(a.part) - category(b.part) || (a.part === b.part ? 0 : String(a.part).localeCompare(String(b.part)));
  if (group) return group;
  const rank = item => Number.isSafeInteger(item.sortOrder) && item.sortOrder >= 0 ? item.sortOrder : Number.MAX_SAFE_INTEGER;
  return rank(a) - rank(b) || a.id.localeCompare(b.id);
}

export function moveWithinCategory(items, id, targetId) {
  const item = items.find(item => item.id === id);
  const target = items.find(item => item.id === targetId);
  if (!item || !target || item.part !== target.part || id === targetId) return null;
  const expectedIds = items.filter(value => value.part === item.part).sort(compareWardrobeItems).map(value => value.id);
  const ids = [...expectedIds];
  const destination = ids.indexOf(targetId);
  ids.splice(ids.indexOf(id), 1);
  ids.splice(destination, 0, id);
  return { part: item.part, ids, expectedIds };
}

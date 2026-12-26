import { displayVersions } from "./display-image.mjs";

// Reference photos can be replaced in place. Versioning the URL with the
// display-image version (local inode, size, mtime and ctime; hosted immutable
// Blob identity) ensures open pages reload replaced photos and distinguishes
// equal-size replacements even with a preserved mtime.
export async function modelReferenceImageUrl(id, file, { requireVersion = false } = {}) {
  const base = `/api/import/model-references/${id}`;
  const version = file ? (await displayVersions([file])).get(file) : null;
  if (version) return `${base}?v=${version}`;
  if (requireVersion) return null;
  return base;
}

export async function publicModelReferences(references, editable = () => undefined) {
  const files = references.map((reference) => reference.file ?? reference.path).filter(Boolean);
  const versions = await displayVersions(files);
  return references.map((reference) => {
    const file = reference.file ?? reference.path;
    const base = `/api/import/model-references/${reference.id}`;
    const version = file ? versions.get(file) : null;
    const value = { id: reference.id, label: reference.label, imageUrl: version ? `${base}?v=${version}` : base };
    const canReplace = editable(reference);
    return canReplace === undefined ? value : { ...value, editable: canReplace };
  });
}

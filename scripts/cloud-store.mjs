import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DISPLAY_WIDTHS, DISPLAY_RECIPE } from "../shared/image-variants.mjs";
import { displayKey, displayKeyPrefix, displayETag, encodeDisplayImage, hostedDisplayVersion, matchesETag } from "./display-image.mjs";
import { GC_SCHEMA_SQL, collectBlobs } from "./blob-gc.mjs";
import { immutableByteCache } from "./immutable-byte-cache.mjs";
import { mapLimit } from "./map-limit.mjs";

export const CLOUD_ROOT = "/wardrobe-data";
const LEASE_SECONDS = 270;
const blobDigest = url => createHash("sha256").update(url).digest("hex");
const leaseContext = new AsyncLocalStorage();
const error = (code, file, message = code) => Object.assign(new Error(`${message}: ${file}`), { code, path: file, status: code === "EBUSY" ? 409 : code === "ESTALE" ? 503 : undefined });
const canonical = (value) => {
  if (typeof value !== "string" || !path.posix.isAbsolute(value) || value.includes("\0") || value.includes("\\") || value.split("/").includes("..")) throw error("EACCES", String(value), "Cloud path is outside the wardrobe store");
  const normalized = path.posix.normalize(value).replace(/\/$/, "");
  if (normalized !== CLOUD_ROOT && !normalized.startsWith(`${CLOUD_ROOT}/`)) throw error("EACCES", value, "Cloud path is outside the wardrobe store");
  return normalized;
};

export const DISPLAY_CACHE_SCHEMA = `CREATE TABLE IF NOT EXISTS wardrobe_image_variants (
  cache_key text PRIMARY KEY,
  source_blob_url text NOT NULL,
  recipe text NOT NULL,
  width integer NOT NULL CHECK (width IN (320, 640, 1280)),
  blob_url text NOT NULL,
  size bigint NOT NULL CHECK (size > 0)
)`;

// Small contact-sheet tiles live in the database itself, so they need no Blob
// objects or publication guards. Rows are keyed by an immutable source URL and
// carry its content hash; the daily collector prunes rows for unreferenced sources.
export const CONTACT_TILE_SCHEMA = `CREATE TABLE IF NOT EXISTS wardrobe_contact_tiles (
  cache_key text PRIMARY KEY,
  source_blob_url text NOT NULL,
  recipe text NOT NULL,
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  tile_base64 text NOT NULL CHECK (length(tile_base64) BETWEEN 4 AND 2000000)
)`;

// This schema is applied by the explicit migration command, never by a request.
// Every mutation locks and checks the lease row inside the same database
// transaction as the metadata change. An expired worker cannot publish writes.
export const CLOUD_SCHEMA_SQL = [
  DISPLAY_CACHE_SCHEMA,
  CONTACT_TILE_SCHEMA,
  `CREATE TABLE IF NOT EXISTS wardrobe_files (
    path text PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('file', 'dir')),
    text_content text,
    blob_url text,
    size bigint NOT NULL DEFAULT 0 CHECK (size >= 0),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (path = '/wardrobe-data' OR left(path, 15) = '/wardrobe-data/'),
    CHECK ((kind = 'dir' AND text_content IS NULL AND blob_url IS NULL) OR
           (kind = 'file' AND ((text_content IS NULL) <> (blob_url IS NULL))))
  )`,
  // Byte-ordered prefix lookups for readdir/rm/rename. A default-collation
  // primary key cannot serve descendant ranges, and LIKE with a parameter
  // cannot use an index in a generic plpgsql plan.
  `CREATE INDEX IF NOT EXISTS wardrobe_files_path_c ON wardrobe_files ((path COLLATE "C"))`,
  `CREATE TABLE IF NOT EXISTS wardrobe_storage_lease (
    id integer PRIMARY KEY CHECK (id = 1),
    token uuid,
    expires_at timestamptz NOT NULL DEFAULT '-infinity'
  )`,
  `INSERT INTO wardrobe_storage_lease (id) VALUES (1) ON CONFLICT DO NOTHING`,
  `INSERT INTO wardrobe_files (path, kind) VALUES ('/wardrobe-data', 'dir') ON CONFLICT DO NOTHING`,
  `CREATE OR REPLACE FUNCTION wardrobe_fs_mutate(owner uuid, operation text, args jsonb)
  RETURNS void LANGUAGE plpgsql AS $$
  DECLARE
    lease wardrobe_storage_lease%ROWTYPE;
    source wardrobe_files%ROWTYPE;
    destination wardrobe_files%ROWTYPE;
    target text := args->>'path';
    dest text := args->>'dest';
    parent text;
    component text;
    existing text;
  BEGIN
    SELECT * INTO lease FROM wardrobe_storage_lease WHERE id = 1 FOR UPDATE;
    IF lease.token IS DISTINCT FROM owner OR owner IS NULL OR lease.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'ESTALE' USING ERRCODE = 'P0001';
    END IF;
    IF operation = 'assert' THEN RETURN; END IF;
    IF target IS NULL OR (target <> '/wardrobe-data' AND left(target, 15) <> '/wardrobe-data/') OR target ~ '(^|/)\\.\\.(/|$)' THEN
      RAISE EXCEPTION 'EACCES' USING ERRCODE = 'P0001';
    END IF;
    IF dest IS NOT NULL AND (left(dest, 15) <> '/wardrobe-data/' OR dest ~ '(^|/)\\.\\.(/|$)') THEN
      RAISE EXCEPTION 'EACCES' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO source FROM wardrobe_files WHERE path = target;
    IF operation = 'mkdir' THEN
      IF source.path IS NOT NULL AND (source.kind <> 'dir' OR NOT (args->>'recursive')::boolean) THEN
        RAISE EXCEPTION 'EEXIST' USING ERRCODE = 'P0001';
      END IF;
      FOR component IN SELECT jsonb_array_elements_text(args->'ancestors') LOOP
        SELECT kind INTO existing FROM wardrobe_files WHERE path = component;
        IF existing = 'file' THEN RAISE EXCEPTION 'ENOTDIR' USING ERRCODE = 'P0001'; END IF;
        IF existing IS NULL THEN
          IF component <> target AND NOT (args->>'recursive')::boolean THEN RAISE EXCEPTION 'ENOENT' USING ERRCODE = 'P0001'; END IF;
          INSERT INTO wardrobe_files (path, kind) VALUES (component, 'dir');
        END IF;
      END LOOP;
      RETURN;
    END IF;
    IF target = '/wardrobe-data' THEN RAISE EXCEPTION 'EPERM' USING ERRCODE = 'P0001'; END IF;
    IF operation = 'write' THEN
      parent := regexp_replace(target, '/[^/]+$', '');
      SELECT kind INTO existing FROM wardrobe_files WHERE path = parent;
      IF existing IS NULL THEN RAISE EXCEPTION 'ENOENT' USING ERRCODE = 'P0001'; END IF;
      IF existing <> 'dir' THEN RAISE EXCEPTION 'ENOTDIR' USING ERRCODE = 'P0001'; END IF;
      IF source.path IS NOT NULL AND (args->>'exclusive')::boolean THEN RAISE EXCEPTION 'EEXIST' USING ERRCODE = 'P0001'; END IF;
      IF source.kind = 'dir' THEN RAISE EXCEPTION 'EISDIR' USING ERRCODE = 'P0001'; END IF;
      INSERT INTO wardrobe_files (path, kind, text_content, blob_url, size)
        VALUES (target, 'file', args->>'text', args->>'blob', (args->>'size')::bigint)
      ON CONFLICT (path) DO UPDATE SET text_content = EXCLUDED.text_content,
        blob_url = EXCLUDED.blob_url, size = EXCLUDED.size, updated_at = clock_timestamp();
      RETURN;
    END IF;
    IF source.path IS NULL THEN
      IF operation = 'rm' AND (args->>'force')::boolean THEN RETURN; END IF;
      RAISE EXCEPTION 'ENOENT' USING ERRCODE = 'P0001';
    END IF;
    IF operation = 'rm' THEN
      IF source.kind = 'dir' AND NOT (args->>'recursive')::boolean THEN RAISE EXCEPTION 'EISDIR' USING ERRCODE = 'P0001'; END IF;
      DELETE FROM wardrobe_files WHERE path = target OR (path COLLATE "C" >= target || '/' AND path COLLATE "C" < target || '0');
      RETURN;
    END IF;
    IF operation NOT IN ('rename', 'copy', 'link') THEN RAISE EXCEPTION 'EINVAL' USING ERRCODE = 'P0001'; END IF;
    IF target = dest THEN
      IF operation = 'link' OR (args->>'exclusive')::boolean THEN RAISE EXCEPTION 'EEXIST' USING ERRCODE = 'P0001'; END IF;
      RETURN;
    END IF;
    parent := regexp_replace(dest, '/[^/]+$', '');
    SELECT kind INTO existing FROM wardrobe_files WHERE path = parent;
    IF existing IS NULL THEN RAISE EXCEPTION 'ENOENT' USING ERRCODE = 'P0001'; END IF;
    IF existing <> 'dir' THEN RAISE EXCEPTION 'ENOTDIR' USING ERRCODE = 'P0001'; END IF;
    SELECT * INTO destination FROM wardrobe_files WHERE path = dest;
    IF operation IN ('link', 'copy') THEN
      IF source.kind <> 'file' THEN RAISE EXCEPTION 'EPERM' USING ERRCODE = 'P0001'; END IF;
      IF destination.path IS NOT NULL AND (operation = 'link' OR (args->>'exclusive')::boolean) THEN RAISE EXCEPTION 'EEXIST' USING ERRCODE = 'P0001'; END IF;
      IF destination.kind = 'dir' THEN RAISE EXCEPTION 'EISDIR' USING ERRCODE = 'P0001'; END IF;
      INSERT INTO wardrobe_files (path, kind, text_content, blob_url, size)
        VALUES (dest, source.kind, source.text_content, source.blob_url, source.size)
      ON CONFLICT (path) DO UPDATE SET text_content = EXCLUDED.text_content,
        blob_url = EXCLUDED.blob_url, size = EXCLUDED.size, updated_at = clock_timestamp();
      RETURN;
    END IF;
    IF source.kind = 'dir' AND left(dest, length(target) + 1) = target || '/' THEN RAISE EXCEPTION 'EINVAL' USING ERRCODE = 'P0001'; END IF;
    IF source.kind = 'dir' AND destination.kind = 'file' THEN RAISE EXCEPTION 'ENOTDIR' USING ERRCODE = 'P0001'; END IF;
    IF source.kind = 'file' AND destination.kind = 'dir' THEN RAISE EXCEPTION 'EISDIR' USING ERRCODE = 'P0001'; END IF;
    IF destination.kind = 'dir' AND EXISTS (SELECT 1 FROM wardrobe_files WHERE path COLLATE "C" >= dest || '/' AND path COLLATE "C" < dest || '0') THEN RAISE EXCEPTION 'ENOTEMPTY' USING ERRCODE = 'P0001'; END IF;
    DELETE FROM wardrobe_files WHERE path = dest;
    UPDATE wardrobe_files SET path = dest || substring(path FROM length(target) + 1), updated_at = clock_timestamp()
      WHERE path = target OR (path COLLATE "C" >= target || '/' AND path COLLATE "C" < target || '0');
  END $$`,
  ...GC_SCHEMA_SQL,
];

function neonDatabase(databaseUrl) {
  let client;
  const get = async () => {
    if (!client) {
      if (!databaseUrl) throw new Error("DATABASE_URL is required for hosted wardrobe storage.");
      const { neon } = await import("@neondatabase/serverless");
      client = neon(databaseUrl);
    }
    return client;
  };
  return {
    async query(text, values = []) { return (await get()).query(text, values); },
    async transaction(statements) {
      const sql = await get();
      return sql.transaction(statements.map(({ text, values = [] }) => sql.query(text, values)));
    },
  };
}

// Keep byte classification identical for ordinary writes and full restore. A
// UTF-8 BOM and non-JSON text outside the existing text suffixes stay in Blob.
function storedText(target, bytes) {
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!decoded.includes("\0") && !decoded.startsWith("\uFEFF")) {
      if (/\.json(?:\.|$)|\.tmp$/.test(target)) return decoded;
      JSON.parse(decoded);
      return decoded;
    }
  } catch { /* Binary content is stored in private Blob. */ }
  return null;
}

function fileStat(row) {
  return {
    size: Number(row.size), mtime: new Date(row.updated_at), mtimeMs: new Date(row.updated_at).getTime(),
    isFile: () => row.kind === "file", isDirectory: () => row.kind === "dir", isSymbolicLink: () => false,
  };
}

export function createCloudStore({ database, databaseUrl = process.env.DATABASE_URL, blob, heartbeatMs = 60_000 } = {}) {
  const db = database ?? neonDatabase(databaseUrl);
  const getBlob = async () => blob ?? import("@vercel/blob");
  let store;
  const acquireLease = async (waitMs, signal) => {
    const token = randomUUID(), deadline = performance.now() + waitMs;
    // Long waits back off so a detached worker does not poll Neon five times a second.
    for (let pause = 200; ; pause = Math.min(pause * 1.5, 1_000)) {
      signal?.throwIfAborted();
      const acquired = await db.query(`UPDATE wardrobe_storage_lease SET token = $1::uuid,
        expires_at = clock_timestamp() + interval '${LEASE_SECONDS} seconds'
        WHERE id = 1 AND expires_at <= clock_timestamp() RETURNING token`, [token]);
      if (acquired.length) return token;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error("EBUSY", CLOUD_ROOT, "Another wardrobe operation is still running");
      await delay(Math.min(pause, remaining), undefined, { signal });
    }
  };
  const owned = () => {
    const owner = leaseContext.getStore();
    if (owner?.store !== store || owner.closed || owner.lost || owner.suspended) throw error("ESTALE", CLOUD_ROOT, "An active cloud storage lease is required");
    return owner;
  };
  const mutate = async (operation, args, expectedToken) => {
    const owner = owned();
    if (expectedToken && owner.token !== expectedToken) throw error("ESTALE", args.path ?? CLOUD_ROOT);
    try { await db.query("SELECT wardrobe_fs_mutate($1::uuid, $2::text, $3::jsonb)", [owner.token, operation, JSON.stringify(args)]); }
    catch (failure) {
      if (/^(EACCES|EEXIST|ENOENT|ENOTDIR|EISDIR|EPERM|EINVAL|ENOTEMPTY|ESTALE)$/.test(failure.message)) throw error(failure.message, args.path ?? CLOUD_ROOT);
      throw failure;
    }
  };
  const uploadBlob = async (target, bytes, token) => {
    await mutate("assert", {}, token);
    const uploaded = await (await getBlob()).put(`wardrobe/${randomUUID()}${path.posix.extname(target)}`, bytes, { access: "private", addRandomSuffix: true, allowOverwrite: false });
    return uploaded.url;
  };
  const fencedTransaction = async (statements, expectedToken) => {
    const owner = owned();
    if (expectedToken && owner.token !== expectedToken) throw error("ESTALE", CLOUD_ROOT);
    const assertion = { text: "SELECT wardrobe_fs_mutate($1::uuid, 'assert', '{}'::jsonb)", values: [owner.token] };
    try {
      // The assertion locks the lease row until commit, so another owner and
      // garbage collection cannot cross this publication boundary.
      const results = await db.transaction([assertion, ...statements, assertion]);
      return results.slice(1, -1);
    } catch (failure) {
      if (failure.message === "ESTALE") throw error("ESTALE", CLOUD_ROOT);
      throw failure;
    }
  };
  // Mutable path lookups remain fresh. Metadata readers select only the fields
  // they need so a stat or directory listing never downloads JSON file bodies.
  const rowFor = async (file, columns) => {
    const target = canonical(file);
    const rows = await db.query(`SELECT ${columns} FROM wardrobe_files WHERE path = $1`, [target]);
    if (!rows[0]) throw error("ENOENT", target);
    return rows[0];
  };
  const cachedBlob = immutableByteCache();
  const readBlob = async (url, file, useCache = true) => {
    const download = async () => {
      const result = await (await getBlob()).get(url, { access: "private", useCache });
      if (!result || result.statusCode !== 200 || !result.stream) throw error("ENOENT", file, "Stored image is unavailable");
      return Buffer.from(await new Response(result.stream).arrayBuffer());
    };
    // All uploads have unique immutable URLs. Database path lookups remain fresh,
    // so caching bytes cannot hide replacement/deletion. Integrity checks for
    // backups and restore explicitly bypass both this cache and Blob's CDN.
    return useCache ? cachedBlob(url, download) : download();
  };
  const requireImage = row => {
    if (row.kind !== "file" || !row.blob_url) throw Object.assign(new Error("Image not found"), { status: 404 });
    return row;
  };
  const imageRow = async file => requireImage(await rowFor(file, "path, kind, blob_url, size"));
  const displayRow = async (file, width, condition) => {
    if (width !== undefined && !DISPLAY_WIDTHS.includes(width)) throw Object.assign(new Error("Unsupported display image size"), { status: 400 });
    if (condition || width === undefined) return imageRow(file);
    const target = canonical(file);
    // Probe the variant primary key for this exact immutable source. No
    // secondary index or extension is needed, even on older installations.
    const [row] = await db.query(`SELECT f.kind, f.blob_url, v.cache_key, v.blob_url AS variant_url
      FROM wardrobe_files f LEFT JOIN wardrobe_image_variants v
      ON v.cache_key = encode(sha256(convert_to($2::text || f.blob_url, 'UTF8')), 'hex')
      WHERE f.path = $1`, [target, displayKeyPrefix(width)]).catch(async failure => {
      // Before the display table exists, still report missing paths first.
      if (failure.code === "42P01") await imageRow(file);
      throw failure;
    });
    if (!row) throw error("ENOENT", target);
    return requireImage({ path: target, ...row });
  };
  const pendingVariants = new Map();
  const variantFor = async (source, width, readSource = () => readBlob(source.blob_url, source.path)) => {
    const key = displayKey(source.blob_url, width);
    if (pendingVariants.has(key)) return pendingVariants.get(key);
    if (source.cache_key === key) return { blob_url: source.variant_url };
    const work = (async () => {
      // Another request may have finished publication since a joined miss.
      const lookup = () => db.query("SELECT blob_url, size FROM wardrobe_image_variants WHERE cache_key = $1", [key]);
      const [cached] = await lookup();
      if (cached) return cached;
      // The source URL is immutable. Never re-resolve its path after the lookup:
      // a simultaneous replacement must not cache new bytes under the old key.
      const bytes = await encodeDisplayImage(await readSource(), width);
      const uploaded = await (await getBlob()).put(`wardrobe/display/${key}.webp`, bytes,
        { access: "private", contentType: "image/webp", addRandomSuffix: true, allowOverwrite: false });
      const inserted = await db.query(`INSERT INTO wardrobe_image_variants (cache_key, source_blob_url, recipe, width, blob_url, size)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (cache_key) DO NOTHING RETURNING blob_url, size`,
        [key, source.blob_url, DISPLAY_RECIPE, width, uploaded.url, bytes.length]);
      // On conflict, a fresh statement can see the concurrent winner even
      // when the INSERT's snapshot could not. Only pair our URL with our bytes.
      const [saved] = inserted.length ? inserted : await lookup();
      // The existing bounded immutable cache also makes warmup useful without
      // downloading the WebP we have just encoded and uploaded.
      if (saved?.blob_url === uploaded.url) return { ...saved, bytes: await cachedBlob(uploaded.url, () => bytes) };
      return saved;
    })();
    pendingVariants.set(key, work);
    try { return await work; } finally { pendingVariants.delete(key); }
  };
  store = {
    root: CLOUD_ROOT,
    // wardrobe_files only represents regular files and directories.
    hasSymlinks: false,
    // Each writeFile replaces its row in one fenced statement.
    atomicWrites: true,
    async imageIdentity(file) {
      const row = await imageRow(file);
      return `blob-sha256:${blobDigest(row.blob_url)}`;
    },
    // Like imageIdentity, resolve fresh paths and return full identities only.
    // Preserve input order and duplicates. Missing paths yield undefined,
    // existing non-images yield null so callers can distinguish the two.
    async imageIdentities(files) {
      const paths = files.map(canonical);
      const unique = [...new Set(paths)];
      const identities = new Map();
      for (let offset = 0; offset < unique.length; offset += 512) {
        const rows = await db.query("SELECT path, kind, blob_url FROM wardrobe_files WHERE path = ANY($1::text[])",
          [unique.slice(offset, offset + 512)]);
        for (const row of rows) {
          identities.set(row.path, row.kind === "file" && row.blob_url ? `blob-sha256:${blobDigest(row.blob_url)}` : null);
        }
      }
      return paths.map(file => identities.get(file));
    },
    async imageMetadata(file) {
      const row = await rowFor(file, "kind, size, updated_at, blob_url");
      return { ...fileStat(row), identity: row.blob_url ? `blob-sha256:${blobDigest(row.blob_url)}` : undefined };
    },
    async initializeGarbageCollection() { await db.transaction(GC_SCHEMA_SQL.map(text => ({ text }))); },
    async collectGarbage(options = {}) {
      return store.withLease(async () => {
        const result = await collectBlobs({ ...options, store, db, blob: await getBlob(), ownerToken: () => owned().token });
        if (!options.dryRun) {
          try {
            result.contactTilesPruned = (await db.query(`DELETE FROM wardrobe_contact_tiles t WHERE NOT EXISTS
              (SELECT 1 FROM wardrobe_files f WHERE f.blob_url = t.source_blob_url) RETURNING cache_key`)).length;
          } catch (failure) { if (failure.code !== "42P01") throw failure; }
        }
        return result;
      });
    },
    // Derivatives are immutable, independently reproducible cache entries. Their
    // insert-only writes do not take the wardrobe writer lease or change originals.
    async initializeDisplayImages() { await db.query(DISPLAY_CACHE_SCHEMA); },
    async initializeContactTiles() { await db.query(CONTACT_TILE_SCHEMA); },
    // Resolve every path in one fresh query and every cached tile in a few, then
    // download and encode only misses. A tile is stored under the exact immutable
    // URL whose bytes produced it. Like display variants, these insert-only cache
    // writes need no writer lease; a missing table only disables persistence.
    async contactTiles(files, { recipe, make, ensureActive = () => {}, concurrency = 6 }) {
      const targets = files.map((file) => { try { return canonical(file); } catch { return null; } });
      const unique = [...new Set(targets.filter(Boolean))];
      const rows = unique.length ? await db.query("SELECT path, kind, blob_url FROM wardrobe_files WHERE path = ANY($1::text[])", [unique]) : [];
      const sources = new Map(rows.filter((row) => row.kind === "file" && row.blob_url).map((row) => [row.path, row.blob_url]));
      const keyFor = (url) => createHash("sha256").update(`${recipe}:${url}`).digest("hex");
      const keys = [...new Set([...sources.values()].map(keyFor))];
      const cached = new Map();
      let persist = true;
      try {
        // Bounded responses: a tile is typically tens of kilobytes.
        for (let offset = 0; offset < keys.length; offset += 40) {
          for (const row of await db.query("SELECT cache_key, source_blob_url, source_sha256, tile_base64 FROM wardrobe_contact_tiles WHERE cache_key = ANY($1::text[]) AND recipe = $2",
            [keys.slice(offset, offset + 40), recipe])) cached.set(row.cache_key, row);
        }
      } catch (failure) { if (failure.code !== "42P01") throw failure; persist = false; }
      return mapLimit(targets, concurrency, async (target) => {
        ensureActive();
        const url = target && sources.get(target);
        if (!url) return null;
        const identity = `blob-sha256:${blobDigest(url)}`, key = keyFor(url), hit = cached.get(key);
        if (hit?.source_blob_url === url) return { identity, hash: hit.source_sha256, tile: Buffer.from(hit.tile_base64, "base64") };
        let tile, hash;
        try {
          const bytes = await readBlob(url, target);
          hash = createHash("sha256").update(bytes).digest("hex");
          tile = await make(bytes);
        } catch { return null; }
        if (persist) {
          await db.query(`INSERT INTO wardrobe_contact_tiles (cache_key, source_blob_url, recipe, source_sha256, tile_base64)
            VALUES ($1, $2, $3, $4, $5) ON CONFLICT (cache_key) DO NOTHING`, [key, url, recipe, hash, tile.toString("base64")]).catch(() => {});
        }
        return { identity, hash, tile };
      });
    },
    // One sequential inventory pass under the same writer lease. Keep only the
    // current batch of private URLs and download bytes only for verified items.
    cutoutReader(files) {
      const token = owned().token;
      // Limit each lookup to 256 KiB of paths and 512 KiB of URL data.
      // Oversized entries and inline files still use the ordinary read path.
      const paths = [...new Set(Array.from(files, canonical))].filter(file => Buffer.byteLength(file) <= 2048);
      const positions = new Map(paths.map((file, index) => [file, index]));
      const sources = new Map();
      let next = 0;
      return async (file) => {
        if (owned().token !== token) throw error("ESTALE", file);
        const index = positions.get(file);
        if (index !== undefined && index >= next) {
          const batch = paths.slice(index, index + 128);
          next = index + batch.length;
          sources.clear();
          if (batch.length > 1) {
            try {
              const rows = await db.query(`SELECT path, blob_url FROM wardrobe_files
                WHERE path = ANY($1::text[]) AND kind = 'file' AND octet_length(blob_url) <= 4096`, [batch]);
              for (const row of rows) sources.set(row.path, row.blob_url);
            } catch { next = paths.length; } // Stop batching and isolate failures per file.
          }
        }
        return sources.has(file) ? readBlob(sources.get(file), file) : store.readFile(file);
      };
    },
    async originalImage(file, condition) {
      const source = await imageRow(file);
      const hash = blobDigest(source.blob_url);
      const identity = `blob-sha256:${hash}`, etag = `"original-${hash}"`;
      // Identity and bytes refer to this captured immutable URL even if the
      // mutable path is replaced while its Blob download is in flight.
      if (matchesETag(condition, etag)) return { identity, etag, notModified: true };
      return { identity, etag, bytes: await readBlob(source.blob_url, file) };
    },
    async displayImage(file, width, condition) {
      const source = await displayRow(file, width, condition);
      const etag = displayETag(displayKey(source.blob_url, width));
      // The version names this captured immutable URL, like the bytes below.
      const version = hostedDisplayVersion(source.blob_url);
      if (matchesETag(condition, etag)) return { etag, version, notModified: true };
      const variant = await variantFor(source, width);
      return { etag, version, bytes: variant.bytes ? Buffer.from(variant.bytes) : await readBlob(variant.blob_url, file) };
    },
    // One fresh metadata query names the current image at every path, so a
    // list can hand out addresses the browser may keep without asking again.
    async imageVersions(files) {
      const targets = new Map();
      for (const file of new Set(files)) { try { targets.set(canonical(file), file); } catch { /* Outside the store: no version. */ } }
      const versions = new Map();
      if (!targets.size) return versions;
      const rows = await db.query("SELECT path, blob_url FROM wardrobe_files WHERE path = ANY($1::text[]) AND kind = 'file' AND blob_url IS NOT NULL", [[...targets.keys()]]);
      for (const row of rows) versions.set(targets.get(row.path), hostedDisplayVersion(row.blob_url));
      return versions;
    },
    async listDisplayImageSources() {
      return db.query("SELECT path, size FROM wardrobe_files WHERE kind = 'file' AND blob_url IS NOT NULL AND path ~* $1 ORDER BY path", ["\\.(png|jpe?g|webp)$"]);
    },
    async warmDisplayImages(file) {
      const source = await imageRow(file);
      let original;
      const readSource = () => original ??= readBlob(source.blob_url, file);
      const variants = [];
      for (const width of DISPLAY_WIDTHS) {
        const variant = await variantFor(source, width, readSource);
        variants.push({ width, bytes: Number(variant.size) });
      }
      return { path: file, originalBytes: Number(source.size), variants };
    },
    // These internal backup primitives intentionally require a caller-owned
    // lease. The backup CLI supplies destination checks and recovery safeguards.
    async backupInventory() {
      const [rows] = await fencedTransaction([{
        text: "SELECT path, kind, text_content, blob_url, size, updated_at FROM wardrobe_files ORDER BY path",
      }]);
      return rows;
    },
    async readBackupBlob(url) {
      const [rows] = await fencedTransaction([{
        text: "SELECT path FROM wardrobe_files WHERE kind = 'file' AND blob_url = $1 ORDER BY path LIMIT 1",
        values: [url],
      }]);
      if (!rows.length) throw error("EACCES", CLOUD_ROOT, "Backup images must be referenced by the cloud store");
      const bytes = await readBlob(url, rows[0].path, false);
      await store.assertLease();
      return bytes;
    },
    async replaceFromBackup(files) {
      const token = owned().token;
      if (!Array.isArray(files)) throw error("EINVAL", CLOUD_ROOT, "Restore files must be an array");
      const paths = new Set();
      const directories = new Set();
      const staged = files.map((file) => {
        if (!file || typeof file !== "object") throw error("EINVAL", CLOUD_ROOT, "Invalid restore file");
        const target = canonical(file.path);
        if (target !== file.path || target === CLOUD_ROOT || paths.has(target)) throw error("EINVAL", target, "Restore paths must be unique canonical file paths");
        if (!(file.bytes instanceof Uint8Array)) throw error("EINVAL", target, "Restore file bytes are required");
        paths.add(target);
        for (let parent = path.posix.dirname(target); parent !== CLOUD_ROOT; parent = path.posix.dirname(parent)) directories.add(parent);
        // Own the bytes before any await so callers cannot change a staged file.
        const bytes = Buffer.from(file.bytes);
        return { path: target, bytes, text: storedText(target, bytes) };
      });
      for (const directory of directories) {
        if (paths.has(directory)) throw error("ENOTDIR", directory, "A restore file is also a parent directory");
      }
      await mutate("assert", {}, token);
      const rows = [...directories].sort().map((directory) => ({ path: directory, kind: "dir", text_content: null, blob_url: null, size: 0 }));
      let uploadedBlobs = 0;
      for (const file of staged) {
        let blobUrl = null;
        if (file.text === null) {
          await mutate("assert", {}, token);
          const uploaded = await (await getBlob()).put(`wardrobe/${randomUUID()}${path.posix.extname(file.path)}`, file.bytes,
            { access: "private", addRandomSuffix: true, allowOverwrite: false });
          blobUrl = uploaded.url;
          await mutate("assert", {}, token);
          const verified = await readBlob(blobUrl, file.path, false);
          if (!verified.equals(file.bytes)) throw error("EIO", file.path, "Restored image verification failed");
          await mutate("assert", {}, token);
          uploadedBlobs += 1;
        }
        rows.push({ path: file.path, kind: "file", text_content: file.text, blob_url: blobUrl, size: file.bytes.length });
      }
      // Upload failures and transaction rollbacks leave existing metadata intact.
      // Unpublished immutable objects are eligible for the normal GC grace period.
      await fencedTransaction([
        { text: "DELETE FROM wardrobe_files WHERE path <> $1", values: [CLOUD_ROOT] },
        {
          text: `INSERT INTO wardrobe_files (path, kind, text_content, blob_url, size)
            SELECT path, kind, text_content, blob_url, size FROM jsonb_to_recordset($1::jsonb)
              AS restored(path text, kind text, text_content text, blob_url text, size bigint)`,
          values: [JSON.stringify(rows)],
        },
      ], token);
      return { files: staged.length, directories: directories.size, uploadedBlobs };
    },
    async initialize() { await db.transaction(CLOUD_SCHEMA_SQL.map((text) => ({ text }))); },
    async assertLease() { await mutate("assert", {}); },
    // Callers may wait longer than the default to republish a paid result, up to
    // `reacquireBy` (epoch ms). Ownership is still fenced by a fresh token.
    async withoutLease(callback, validate, { reacquireBy } = {}) {
      const owner = owned();
      if (typeof validate !== "function") throw new Error("Detached work requires a revision validator");
      await store.assertLease();
      owner.suspended = true;
      await owner.stopHeartbeat();
      const released = await db.query("UPDATE wardrobe_storage_lease SET token = NULL, expires_at = '-infinity' WHERE id = 1 AND token = $1::uuid AND expires_at > clock_timestamp() RETURNING id", [owner.token]);
      if (owner.lost || !released.length) { owner.lost = true; throw error("ESTALE", CLOUD_ROOT); }
      let result, failed = false, failure;
      try { result = await callback(); } catch (error) { failed = true; failure = error; }
      try {
        // A new token fences any asynchronous operation from the old lease.
        owner.token = await acquireLease(reacquireBy === undefined ? 30_000 : Math.max(1_000, reacquireBy - Date.now()));
        owner.suspended = false;
        owner.startHeartbeat();
        await validate();
        await store.assertLease();
      } catch (error) {
        owner.lost = true;
        throw error;
      }
      if (failed) throw failure;
      return result;
    },
    async withLease(callback, { waitMs = 0, signal } = {}) {
      signal?.throwIfAborted();
      const inherited = leaseContext.getStore();
      if (inherited?.store === store) { await store.assertLease(); return callback(); }
      const owner = { store, token: await acquireLease(waitMs, signal), lost: false, closed: false, suspended: false };
      let heartbeat, renewing;
      const renew = () => {
        if (renewing || owner.closed || owner.suspended) return;
        renewing = db.query(`UPDATE wardrobe_storage_lease SET expires_at = clock_timestamp() + interval '${LEASE_SECONDS} seconds'
          WHERE id = 1 AND token = $1::uuid AND expires_at > clock_timestamp() RETURNING token`, [owner.token])
          .then(rows => { if (!rows.length) owner.lost = true; })
          .catch(() => { owner.lost = true; })
          .finally(() => { renewing = undefined; });
      };
      owner.startHeartbeat = () => { heartbeat = setInterval(renew, heartbeatMs); heartbeat.unref?.(); };
      owner.stopHeartbeat = async () => { clearInterval(heartbeat); if (renewing) await renewing; };
      try {
        signal?.throwIfAborted();
        owner.startHeartbeat();
        return await leaseContext.run(owner, async () => {
          const result = await callback();
          await store.assertLease();
          return result;
        });
      } finally {
        owner.closed = true;
        await owner.stopHeartbeat();
        await db.query("UPDATE wardrobe_storage_lease SET token = NULL, expires_at = '-infinity' WHERE id = 1 AND token = $1::uuid", [owner.token]);
      }
    },
    async readTextFiles(files, { inlineOnly = false } = {}) {
      // Bound each batch to 1 MiB of file text (6 MiB after worst-case JSON
      // escaping). The stored size field may differ from the actual UTF-8 bytes.
      const result = [];
      const batchSize = 32;
      for (let offset = 0; offset < files.length; offset += batchSize) {
        const paths = files.slice(offset, offset + batchSize).map(canonical);
        const limit = inlineOnly ? Math.min(128 * 1024, Math.floor(1024 * 1024 / paths.length)) : 32 * 1024;
        const rows = await db.query(`SELECT path,
          CASE WHEN octet_length(text_content) <= $2 THEN text_content END AS content
          FROM wardrobe_files WHERE path = ANY($1::text[])`, [paths, limit]);
        const contents = new Map(rows.map(row => [row.path, row.content]));
        const batch = await mapLimit(paths, 4, async (target) => {
          if (!contents.has(target)) return null;
          const text = contents.get(target);
          if (text !== null) return text;
          // Let callers with per-file error handling do their own fallback.
          // undefined means present but not inline; null still means missing.
          if (inlineOnly) return undefined;
          // Present but not inline: preserve large files, Blob reads and EISDIR.
          try { return await store.readFile(target, "utf8"); }
          catch (failure) { if (failure.code === "ENOENT") return null; throw failure; }
        });
        result.push(...batch);
      }
      return result;
    },
    async readFile(file, options) {
      const row = await rowFor(file, "kind, text_content, blob_url");
      if (row.kind !== "file") throw error("EISDIR", file);
      let bytes;
      if (row.text_content !== null) bytes = Buffer.from(row.text_content, "utf8");
      else {
        // Only persisted SDK-returned URLs are ever read. No caller-supplied URL
        // is fetched, and every Blob operation explicitly requires private access.
        bytes = await readBlob(row.blob_url, file);
      }
      const encoding = typeof options === "string" ? options : options?.encoding;
      return encoding ? bytes.toString(encoding) : bytes;
    },
    async writeFile(file, contents, options = {}) {
      const target = canonical(file);
      const settings = typeof options === "string" ? { encoding: options } : options;
      const flag = settings.flag ?? "w";
      if (flag !== "w" && flag !== "wx") throw error("ENOTSUP", target, "Only w and wx writes are supported");
      const bytes = typeof contents === "string" ? Buffer.from(contents, settings.encoding ?? "utf8") : Buffer.from(contents);
      const text = storedText(target, bytes);
      const token = owned().token;
      const blob = text === null ? await uploadBlob(target, bytes, token) : null;
      await mutate("write", { path: target, text, blob, size: bytes.length, exclusive: flag === "wx" }, token);
    },
    // Only a collision at the fenced destination returns false. An upload
    // failure (even EEXIST) must never be treated as a publication replay.
    async createImageExclusive(file, contents) {
      const target = canonical(file), bytes = Buffer.from(contents), token = owned().token;
      const blob = await uploadBlob(target, bytes, token);
      try { await mutate("write", { path: target, text: null, blob, size: bytes.length, exclusive: true }, token); }
      catch (failure) { if (failure.code === "EEXIST") return false; throw failure; }
      return true;
    },
    async mkdir(file, options = {}) {
      const target = canonical(file);
      const ancestors = [];
      let current = CLOUD_ROOT;
      for (const part of target.slice(CLOUD_ROOT.length + 1).split("/").filter(Boolean)) { current += `/${part}`; ancestors.push(current); }
      await mutate("mkdir", { path: target, ancestors, recursive: Boolean(options.recursive) });
    },
    async readdir(file, options = {}) {
      const target = canonical(file);
      const metadata = options.withFileTypes ? ", child.kind, child.size, child.updated_at" : "";
      // With no matching child the join returns the parent kind in place of the
      // path. Real paths are absolute, so neither "dir" nor "file" can collide.
      const rows = await db.query(`SELECT COALESCE(child.path, parent.kind) AS path${metadata}
        FROM wardrobe_files AS parent
        LEFT JOIN wardrobe_files AS child ON parent.kind = 'dir'
          AND child.path COLLATE "C" >= $1 || '/' AND child.path COLLATE "C" < $1 || '0'
          AND strpos(substring(child.path FROM length($1) + 2), '/') = 0
        WHERE parent.path = $1 ORDER BY child.path`, [target]);
      if (!rows.length) throw error("ENOENT", target);
      if (rows[0].path === "file") throw error("ENOTDIR", target);
      if (rows[0].path === "dir") return [];
      return rows.map((row) => options.withFileTypes ? { name: path.posix.basename(row.path), ...fileStat(row) } : path.posix.basename(row.path));
    },
    async containedFiles(directory, filenames) {
      const base = canonical(directory);
      const names = [...new Set(filenames)].filter((name) => typeof name === "string" && name.length > 0 &&
        name === path.posix.basename(name) && ![".", ".."].includes(name) && !/[\\\0]/.test(name));
      if (!names.length) return new Map();
      const candidates = new Map(names.map((name) => [name, `${base}/${name}`]));
      // Fresh metadata only: never load JSON text or persist mutable path state.
      const rows = await db.query("SELECT path, kind FROM wardrobe_files WHERE path = ANY($1::text[])",
        [[base, ...candidates.values()]]);
      const kinds = new Map(rows.map((row) => [row.path, row.kind]));
      if (kinds.get(base) !== "dir") return new Map();
      return new Map([...candidates].filter(([, file]) => kinds.get(file) === "file"));
    },
    async stat(file) { return fileStat(await rowFor(file, "kind, size, updated_at")); },
    async lstat(file) { return store.stat(file); },
    async realpath(file) { await rowFor(file, "path"); return canonical(file); },
    async rename(source, destination) { await mutate("rename", { path: canonical(source), dest: canonical(destination) }); },
    async link(source, destination) { await mutate("link", { path: canonical(source), dest: canonical(destination), exclusive: true }); },
    async copyFile(source, destination, flags = 0) {
      if (flags !== 0 && flags !== 1) throw error("ENOTSUP", source);
      await mutate("copy", { path: canonical(source), dest: canonical(destination), exclusive: flags === 1 });
    },
    async rm(file, options = {}) { await mutate("rm", { path: canonical(file), recursive: Boolean(options.recursive), force: Boolean(options.force) }); },
  };
  // Unlink/overwrite only removes file references. The daily collector checks
  // every remaining reference and observes a seven-day grace period before deletion.
  return store;
}

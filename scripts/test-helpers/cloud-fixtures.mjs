import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";

// An embedded database behind the interface createCloudStore expects. Fenced
// publication needs each statement's rows, so transactions must return them.
// `onQuery` sees direct queries only, not the statements inside a transaction.
export function testDatabase(t, onQuery = () => {}) {
  const pg = new PGlite();
  t.after(() => pg.close());
  const database = {
    async query(text, values = []) { onQuery(text, values); return (await pg.query(text, values)).rows; },
    async transaction(statements) { return pg.transaction(async (tx) => {
      const results = [];
      for (const { text, values = [] } of statements) results.push((await tx.query(text, values)).rows);
      return results;
    }); },
  };
  return { pg, database };
}

// In-memory private Blob storage that refuses public, unsuffixed or overwriting
// uploads. Tests may replace its methods to inject faults.
export function testBlob(onGet = () => {}) {
  const blobs = new Map(), reads = [];
  const blob = {
    async put(name, bytes, options) {
      assert.equal(options.access, "private");
      assert.equal(options.addRandomSuffix, true);
      assert.equal(options.allowOverwrite, false);
      const url = `https://private.test/${name}`;
      assert.ok(!blobs.has(url));
      blobs.set(url, Buffer.from(bytes));
      return { url };
    },
    async get(url, options) {
      reads.push({ url, options });
      onGet(options);
      const bytes = blobs.get(url);
      return bytes ? { statusCode: 200, stream: new Response(bytes).body } : null;
    },
  };
  return { blob, blobs, reads };
}

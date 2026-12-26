import test from "node:test";
import assert from "node:assert/strict";
import { hostedEnabled } from "../server/hosted-enabled.mjs";

test("hosted API requires an explicit environment gate", () => {
  assert.equal(hostedEnabled({ VERCEL_ENV: "production" }), false);
  assert.equal(hostedEnabled({ VERCEL_ENV: "production", WARDROBE_HOSTED_ENABLED: "1" }), true);
  const preview = {
    VERCEL_ENV: "preview", WARDROBE_HOSTED_ENABLED: "1", WARDROBE_PREVIEW_ENABLED: "1",
    NEON_PROJECT_ID: "preview-db", WARDROBE_PREVIEW_NEON_PROJECT_ID: "preview-db",
    BLOB_STORE_ID: "preview-blob", WARDROBE_PREVIEW_BLOB_STORE_ID: "preview-blob",
  };
  assert.equal(hostedEnabled(preview), true);
  // Each case breaks one condition of the working preview above. Two empty
  // resource IDs match each other but still name no preview resource.
  for (const change of [
    { WARDROBE_HOSTED_ENABLED: undefined }, { VERCEL_ENV: "development" }, { WARDROBE_PREVIEW_ENABLED: undefined },
    { NEON_PROJECT_ID: "production-db" }, { BLOB_STORE_ID: "production-blob" },
    { NEON_PROJECT_ID: "", WARDROBE_PREVIEW_NEON_PROJECT_ID: "" }, { BLOB_STORE_ID: "", WARDROBE_PREVIEW_BLOB_STORE_ID: "" },
  ]) assert.equal(hostedEnabled({ ...preview, ...change }), false, JSON.stringify(change));
});

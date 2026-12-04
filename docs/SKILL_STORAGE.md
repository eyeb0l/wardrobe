# Storage for Wardrobe project skills

The [hosted wardrobe](https://wardrobe.iriss.dev/) is the default target. Local `data/` is an independent copy, not a production mirror: use `--target local` only when the user asks for it, and never switch to it because cloud access failed.

## Read the current wardrobe

Snapshot the original cutouts, identity references and saved outfits into a new task directory, from the repository root:

```sh
WORK="$(mktemp -d "${TMPDIR:-/tmp}/wardrobe-skill.XXXXXX")"
node --env-file=.env.cloud scripts/skill-snapshot.mjs --target cloud --out "$WORK/snapshot"
```

The ignored `.env.cloud` holds the production `DATABASE_URL` and `BLOB_READ_WRITE_TOKEN`. Never print their values, put them in commands or commit the file. If they are missing, ask for access or use the signed-in app; do not create another database, weaken Vercel protection or copy a stale library into production. `--reuse PREVIOUS_SNAPSHOT` avoids downloading unchanged originals again.

The snapshot holds `library.json` (visible pieces only), `imported/` originals, `outfits.json`, and `model-reference.png` (ID `default`) plus any `model-reference-N.png` (ID `model-reference-N`). Removed looks in `outfits.json` keep their IDs reserved but free their top-and-bottom pair. Use the user's chosen reference, otherwise `default`, and say which you used; if it is missing, ask rather than substituting another person. Hidden pieces are left out on purpose: do not bring them back because their files still exist.

## Images and privacy

Generate and save from original PNGs, never the WebP display copies, and never make a Blob URL public. Keep snapshots, references, personal photos, generated results and credentials outside the repository. Generation sends the selected references to the image provider; it is not local-only processing.

## Save reviewed results

Use the save command in the relevant skill, with `--dry-run` first. Generate and review outside the save: the real save holds the app's writer lease only while it re-reads and appends. If the store is busy, keep the staged results and retry later; never delete a lease or lock. Before retrying an uncertain save, check the live records: identical saves are no-ops and conflicting IDs are refused.

During a skill task, do not run SQL, replace `library.json` or `outfits.json` from a snapshot, garbage-collect images, or use `scripts/migrate-to-cloud.mjs` (a one-time initial copy). After saving, refresh the signed-in app and check the returned IDs and counts.

## The app's own generation

App generation (the signed-in UI) and native Imagegen are separate. Hosted jobs are durable: after a disconnect, reopen the same job rather than submitting again; a timeout does not prove a paid request failed. The app's daily API limits do not cover native Imagegen calls. Routes sit behind Vercel Authentication; prefer the signed-in browser, and revoke any temporary automation credential you created.

## Explicit local mode

Pass `--target local` and omit `--env-file=.env.cloud`. Set both `--data-dir` (or `WARDROBE_DATA_DIR`) and `WARDROBE_MODEL_REFERENCE` to isolate a task: the reference is resolved separately from the data directory. Stop the local Wardrobe server before saving so the helper can take its writer lock. Local results do not update the live site; say so.

[HOSTING.md](HOSTING.md) covers infrastructure, migration and releases, which are outside an ordinary skill task.

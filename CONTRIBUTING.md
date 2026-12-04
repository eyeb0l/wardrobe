# Contributing

Use Node.js 22.x. Open a focused pull request that describes the resulting behaviour and how you validated it.

```bash
npm ci
npm test               # Node tests, plus the repository rules in scripts/repo-hygiene.test.mjs
npm run check          # Vite frontend build
npm run build:vercel   # hosted build: run it for server, routing, dependency or packaging changes
npm run test:browser   # desktop and mobile Chromium
```

CI runs all of these; see [Testing](docs/TESTING.md) for browser artifacts and what the checks can't decide.

## Code and storage boundaries

- `src/`: React UI and browser image preparation. `shared/`: logic used by both browser and server.
- `scripts/*-api.mjs`: the import, outfit, discovery and Shopping APIs, served by Vite locally and by `server/` when hosted. They reach wardrobe data only through `scripts/storage-fs.mjs`, which is the local filesystem or the cloud store.
- `.agents/skills/`: Codex workflows that read and write the live wardrobe through reviewed helpers; see [SKILL_STORAGE.md](docs/SKILL_STORAGE.md).

Ask before replacing a saved photo. Keep unknown record fields and existing locks and leases intact. Tests use synthetic fixtures: personal photos, `data/` and credentials never belong in the repository. Local development does not sync with production; follow [Hosting](docs/HOSTING.md) for releases, [Backups](docs/BACKUPS.md) for cloud recovery, and [Local storage](docs/LOCAL_STORAGE.md) for local recovery.

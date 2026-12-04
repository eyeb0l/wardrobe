# Testing

CI runs three jobs on every pull request: `build` (`npm test` and `npm run check`), `hosted` (`npm run build:vercel`) and `browser` (`npm run test:browser`, desktop and mobile Chromium). `npm test` includes the repository rules in `scripts/repo-hygiene.test.mjs`. Every one of these commands refuses the wrong Node major and prints how to switch.

Browser tests start their own Vite server on a free port, with an isolated data directory and no API key, and print the directory that holds screenshots, `browser-health.json` and failure traces. Run one file or viewport with `npm run test:browser -- tests/browser/NAME.spec.mjs --project=desktop`. The full suite takes about 9 minutes; if your runner stops long commands, run `--project=desktop` and `--project=mobile` separately.

What the checks can't decide:

- Before saying a UI change works, open the desktop and mobile screenshots of the views you changed. Commit screenshots only when a PR asks for them.
- Every model provider is mocked, so tests prove request shape and recovery, not image quality. Prompt or model changes also need the visual comparison in [model-migration.md](model-migration.md), within an approved budget.
- In a restricted Codex sandbox, `listen EPERM 127.0.0.1:PORT` means the browser run needs localhost permission, not a GUI.

Branch protection on `main` requires `build`, `browser` and `hosted`, with the branch up to date, for administrators too. It is configured in GitHub, not in `.github/workflows/ci.yml`, so renaming a job also needs a settings change.

// Repository rules that used to live as prose in agent and contributor guides.
// Each check names the rule it enforces; change the rule here, not in a doc.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let tracked = null;
try { tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean); }
catch (error) {
  // A deployment bundle has no Git data and nothing to check. In a checkout, a
  // failed listing must not quietly skip these rules.
  if (existsSync(path.join(root, ".git"))) throw error;
}
const read = (file) => readFileSync(path.join(root, file), "utf8");
const files = (pattern) => (tracked || []).filter((file) => pattern.test(file) && existsSync(path.join(root, file)));
const source = files(/^(scripts|server|shared|src)\/[^/]+\.(mjs|jsx|js)$|^[^/]+\.config\.mjs$/).filter((file) => !/\.test\.mjs$/.test(file));
const markdown = files(/\.md$/);
const skip = { skip: tracked ? false : "not a Git checkout" };

test("credentials, wardrobe data and personal photos are never committed", skip, () => {
  const forbidden = tracked.filter((file) => (/(^|\/)\.env(\..+)?$/.test(file) && file !== ".env.example")
    || /^data\//.test(file) || /(^|\/)model-reference[^/]*\.(png|jpe?g|webp|heic)$/i.test(file)
    || /\.(key|pem|p12)$/i.test(file) || /(^|\/)\.vercel\//.test(file));
  assert.deepEqual(forbidden, [], "Use synthetic fixtures; keep secrets and private data out of Git.");
});

test("tracked text has no trailing whitespace or conflict markers", skip, () => {
  const problems = [];
  for (const file of files(/\.(mjs|jsx|js|css|html|md|json|yml|yaml|toml|txt|svg|webmanifest)$|^\.[a-z]+ignore$|^\.npmrc$|^\.env\.example$/)) {
    if (file === "package-lock.json") continue;
    read(file).split("\n").forEach((line, index) => {
      if (/[ \t]+\r?$/.test(line) || /^(<{7}|>{7}|={7})( |$)/.test(line)) problems.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(problems, []);
});

test("relative links in Markdown resolve", skip, () => {
  const broken = [];
  for (const file of markdown) {
    for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const resolved = path.join(path.dirname(file), decodeURIComponent(target.split("#")[0]));
      if (!existsSync(path.join(root, resolved))) broken.push(`${file} → ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("repository paths and npm scripts named in Markdown exist", skip, () => {
  const scripts = JSON.parse(read("package.json")).scripts;
  const missing = [];
  for (const file of markdown) {
    const text = read(file);
    for (const [, name] of text.matchAll(/`(?:[^`]*\s)?((?:\.\/)?(?:scripts|server|shared|src|tests|docs|\.agents)\/[\w./-]+\.(?:mjs|jsx|js|json|md|css|yaml))\b/g)) {
      const candidate = name.replace(/^\.\//, "");
      if (/(^|[/.-])(NAME|FILENAME|FILE|SLUG|ID)([/.-]|$)/.test(candidate)) continue; // a placeholder, not a path
      if (!existsSync(path.join(root, candidate)) && !existsSync(path.join(root, path.dirname(file), candidate))) missing.push(`${file} → ${candidate}`);
    }
    for (const [, name] of text.matchAll(/npm run ([\w:-]+)/g)) if (!scripts[name]) missing.push(`${file} → npm run ${name}`);
  }
  assert.deepEqual(missing, []);
});

test("environment variables named in docs and .env.example are read by code", skip, () => {
  const code = source.map(read).join("\n");
  const named = new Set();
  for (const file of [...markdown, ".env.example"]) for (const [name] of read(file).matchAll(/\b(?:WARDROBE|OPENAI)_[A-Z0-9_]*[A-Z0-9]\b/g)) named.add(name);
  const read_ = (name) => new RegExp(`\\b${name}\\b`).test(code);
  assert.deepEqual([...named].filter((name) => !read_(name)).sort(), []);
});

test("API and hosted server modules reach wardrobe data only through the storage adapter", skip, () => {
  // storage-fs.mjs switches between the local filesystem and the cloud store per request.
  const direct = files(/^scripts\/[^/]+-api\.mjs$|^server\/[^/]+\.mjs$/)
    .filter((file) => /from\s+["'](?:node:)?fs(?:\/promises)?["']|require\(["'](?:node:)?fs/.test(read(file)));
  assert.deepEqual(direct, []);
});

test("only reviewed modules write the live library.json or outfits.json", skip, () => {
  // Add a module here only after it uses the writer lock/lease and preserves unknown fields.
  const reviewed = [
    "scripts/backup-core.mjs", // restore, under the backup lock
    "scripts/import-job-api.mjs", // app approvals
    "scripts/import-reviewed-clothes.mjs", // import-clothes skill
    "scripts/migrate-to-cloud.mjs", // one-time copy; never overwrites a differing file
    "scripts/outfit-api.mjs", // app outfit writes
    "scripts/outfit-storage.mjs", // the atomic writer itself
    "scripts/prepare-vision-api-suite.mjs", // writes a private evaluation copy, not a live store
    "scripts/save-outfit-collection.mjs", // generate-outfits skill
    "scripts/skill-snapshot.mjs", // writes a task snapshot, not a live store
    "scripts/wardrobe-library.mjs", // app library edits, under the library lock
  ];
  const writers = source.filter((file) => {
    const text = read(file);
    const namesLiveFile = /\b(atomicJson|writeFile|rename)\(/.test(text) && /["'](library|outfits)\.json["']/.test(text);
    // A helper can be handed the live path and never name it.
    return namesLiveFile || /\batomicJson\(file,/.test(text);
  });
  assert.ok(writers.includes("scripts/wardrobe-library.mjs"), "The search must find writers that take the path as an argument.");
  assert.deepEqual(writers.filter((file) => !reviewed.includes(file)), []);
});

test("CI keeps the job names that branch protection requires", () => {
  // Branch protection on main requires these checks; it lives in GitHub settings, not in this file,
  // so renaming or removing a job also needs a settings change or every pull request stays blocked.
  const jobs = [...read(".github/workflows/ci.yml").matchAll(/^ {2}([\w-]+):\s*$/gm)].map((match) => match[1]);
  for (const job of ["build", "hosted", "browser"]) assert.ok(jobs.includes(job), `ci.yml must keep the "${job}" job required by branch protection on main.`);
});

test("test commands are documented once, in CONTRIBUTING.md", skip, () => {
  // Agents told to "document the test commands" otherwise add a new testing doc on each task.
  const commands = /\bnpm (?:run )?test\b|npx playwright install/;
  const elsewhere = markdown.filter((file) => file !== "CONTRIBUTING.md" && commands.test(read(file)));
  assert.deepEqual(elsewhere, [], "Update the commands in CONTRIBUTING.md instead of repeating them in another document.");
});

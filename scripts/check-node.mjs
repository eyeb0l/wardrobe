#!/usr/bin/env node
// Runs before install, tests and builds: CI and Vercel use the Node major in
// package.json "engines", so local results on another major are not evidence.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const wanted = Number(engines.node.match(/^(\d+)/)[1]);
const current = Number(process.versions.node.split(".")[0]);

if (current !== wanted && process.env.WARDROBE_ALLOW_ANY_NODE !== "1") {
  const home = os.homedir();
  // Common places a second Node install lives, so the fix can be printed exactly.
  const roots = [path.join(home, `.local/opt/dev-tools/node${wanted}`), path.join(home, ".nvm/versions/node"), path.join(home, ".local/share/fnm/node-versions"), path.join(home, ".volta/tools/image/node")];
  const found = roots.flatMap(root => {
    try { return readdirSync(root).map(name => path.join(root, name)); } catch { return []; }
  }).flatMap(dir => [path.join(dir, "bin"), path.join(dir, "installation/bin")])
    .filter(bin => existsSync(path.join(bin, "node")) && new RegExp(`(^|[^0-9])v?${wanted}\\.`).test(bin));
  console.error(`Node ${engines.node} is required (CI and Vercel use it); this is Node ${process.versions.node}.`);
  console.error(found.length ? `Use: export PATH=${found[0]}:$PATH` : `Install Node ${wanted} and put it first on PATH.`);
  console.error("Set WARDROBE_ALLOW_ANY_NODE=1 to run anyway.");
  process.exit(1);
}

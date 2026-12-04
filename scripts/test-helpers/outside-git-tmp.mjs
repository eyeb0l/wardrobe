import { existsSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function insideGit(dir) {
  for (let current = realpathSync(dir); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, ".git"))) return true;
    if (path.dirname(current) === current) return false;
  }
}

/**
 * A new temporary directory outside every Git checkout. Backups refuse to live
 * inside one (backup-core.mjs), and TMPDIR can point into a home directory that
 * is itself a checkout, so fall back to other system temp roots.
 */
export async function outsideGitTmp(prefix) {
  const base = [os.tmpdir(), "/dev/shm", "/tmp", "/var/tmp"].find(dir => existsSync(dir) && !insideGit(dir));
  if (!base) throw new Error(`Every temp root is inside a Git checkout; set TMPDIR to a directory outside one (tried ${os.tmpdir()}).`);
  return mkdtemp(path.join(base, prefix));
}

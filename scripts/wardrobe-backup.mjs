import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCloudStore } from './cloud-store.mjs';
import { initBackup, openBackup, withBackupLock, exportBackup, verifyBackup, listSnapshots, restoreLocal, restoreCloud, backupStatus, pruneBackups } from './backup-core.mjs';

const GENERIC_BACKUP_ERROR = 'Backup failed while accessing protected data. Credentials and provider details were omitted.';

export class LocalBackupError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'LocalBackupError';
  }
}

class ProviderBackupError extends Error {
  constructor(cause) {
    super(GENERIC_BACKUP_ERROR, { cause });
    this.name = 'ProviderBackupError';
  }
}

function classifyProviderError(error) {
  if (error instanceof LocalBackupError || error instanceof ProviderBackupError) return error;
  if (error?.code === 'EBUSY') return new LocalBackupError('Another wardrobe operation is still running.', { cause: error });
  if (error?.code === 'ESTALE') return new LocalBackupError('The cloud storage lease expired before the backup finished.', { cause: error });
  return new ProviderBackupError(error);
}

function wrapCloudStore(inner) {
  const callProvider = async (fn) => {
    try { return await fn(); }
    catch (error) { throw classifyProviderError(error); }
  };
  return {
    async withLease(callback, ...args) {
      let callbackError;
      let hasCallbackError = false;
      try {
        return await inner.withLease(async () => {
          try { return await callback(); }
          catch (error) { callbackError = error; hasCallbackError = true; throw error; }
        }, ...args);
      } catch (error) {
        if (hasCallbackError && error === callbackError) throw error;
        throw classifyProviderError(error);
      }
    },
    assertLease: (...args) => callProvider(() => inner.assertLease(...args)),
    backupInventory: (...args) => callProvider(() => inner.backupInventory(...args)),
    readBackupBlob: (...args) => callProvider(() => inner.readBackupBlob(...args)),
    replaceFromBackup: (...args) => callProvider(() => inner.replaceFromBackup(...args)),
  };
}

export function formatBackupError(error) {
  if (error instanceof LocalBackupError && error.message) return error.message;
  return GENERIC_BACKUP_ERROR;
}

export function parseBackupArgs(args) {
  const [command, ...rest] = args;
  if (!['init', 'export', 'verify', 'list', 'status', 'restore', 'prune', 'run', 'run-due'].includes(command)) throw new LocalBackupError('Usage: wardrobe-backup.mjs init|export|verify|list|status|restore|prune|run|run-due --repo DIRECTORY --key-file FILE');
  const result = { command };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (['--apply','--replace'].includes(arg)) { if (result[arg.slice(2)] !== undefined) throw new LocalBackupError(`Duplicate option: ${arg}`); result[arg.slice(2)] = true; continue; }
    if (!['--repo','--key-file','--snapshot','--out','--target','--expect-destination'].includes(arg)) throw new LocalBackupError(`Unknown argument: ${arg}`);
    const value = rest[++i], key = arg.slice(2).replace(/-([a-z])/g, (_,c) => c.toUpperCase());
    if (!value || value.startsWith('--') || result[key] !== undefined) throw new LocalBackupError(`Invalid or duplicate ${arg}`);
    result[key] = value;
  }
  result.repo ||= process.env.WARDROBE_BACKUP_DIR;
  result.keyFile ||= process.env.WARDROBE_BACKUP_KEY_FILE;
  if (!result.repo || !result.keyFile) throw new LocalBackupError('--repo and --key-file (or WARDROBE_BACKUP_DIR and WARDROBE_BACKUP_KEY_FILE) are required.');
  const allowed = { init: [], export: [], run: [], 'run-due': [], verify: ['snapshot'], list: [], status: [], prune: ['apply'], restore: ['snapshot','out','target','apply','replace','expectDestination'] };
  for (const key of Object.keys(result)) if (!['command','repo','keyFile',...allowed[command]].includes(key)) throw new LocalBackupError(`${key} is not valid for ${command}.`);
  if (command === 'restore') {
    result.target ||= 'local';
    if (!['local','cloud'].includes(result.target)) throw new LocalBackupError('--target must be local or cloud.');
    if (result.target === 'local' && (result.apply || result.replace || result.expectDestination)) throw new LocalBackupError('Local restore only supports a new --out directory.');
    if (result.target === 'cloud' && result.out) throw new LocalBackupError('--out is only for local restore.');
    if (result.replace && !result.apply) throw new LocalBackupError('--replace requires --apply.');
  }
  return result;
}
function cloudStore(createStore = createCloudStore) {
  if (createStore === createCloudStore && (!process.env.DATABASE_URL || !process.env.BLOB_READ_WRITE_TOKEN)) {
    throw new LocalBackupError('Cloud access requires DATABASE_URL and BLOB_READ_WRITE_TOKEN. No OpenAI key is needed.');
  }
  let inner;
  try { inner = createStore(); }
  catch (error) { throw classifyProviderError(error); }
  return wrapCloudStore(inner);
}
async function runLocalStep(fn) {
  try { return await fn(); }
  catch (error) {
    if (error instanceof LocalBackupError || error instanceof ProviderBackupError) throw error;
    throw new LocalBackupError(String(error?.message || 'Backup failed'), { cause: error });
  }
}
export async function runBackup(args, { createStore = createCloudStore, now } = {}) {
  const options = parseBackupArgs(args);
  if (options.command === 'init') return runLocalStep(() => initBackup(options));
  const repo = await runLocalStep(() => openBackup(options));
  const clock = now ? { now } : {};
  return runLocalStep(() => withBackupLock(repo, async () => {
    switch (options.command) {
      case 'export': return exportBackup(repo, cloudStore(createStore), clock);
      case 'verify': return verifyBackup(repo, options.snapshot);
      case 'list': return { snapshots: await listSnapshots(repo) };
      case 'status': return backupStatus(repo, clock);
      case 'restore': return options.target === 'cloud' ? restoreCloud(repo, cloudStore(createStore), options) : restoreLocal(repo, options);
      case 'prune': return pruneBackups(repo, { ...options, ...clock });
      case 'run-due':
      case 'run': {
        if (options.command === 'run-due') {
          const status = await backupStatus(repo, clock);
          if (status.healthy && status.ageMs < 24 * 3_600_000) return { skipped: true, reason: 'A verified backup is less than 24 hours old.', ...status };
        }
        // Portable scheduler entrypoint. Retention only follows a successful export
        // and full verification; failure leaves existing recovery points intact.
        const backup = await exportBackup(repo, cloudStore(createStore), clock);
        const verified = await verifyBackup(repo, backup.snapshot);
        const retention = await pruneBackups(repo, { apply: true, ...clock });
        return { backup, verified, retention };
      }
    }
  }));
}
export async function runBackupCli(args = process.argv.slice(2), { createStore = createCloudStore, now, stdout = console.log, stderr = console.error } = {}) {
  try {
    const result = await runBackup(args, { createStore, now });
    stdout(JSON.stringify(result, null, 2));
    return result.healthy === false ? 2 : 0;
  } catch (error) {
    // Provider errors can contain connection strings, request IDs, or tokens.
    // Only expose known local errors, never raw HTTP responses or provider diagnostics.
    stderr(formatBackupError(error));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.umask(0o077);
  const code = await runBackupCli(process.argv.slice(2));
  if (code) process.exitCode = code;
}

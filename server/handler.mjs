import { waitUntil } from "@vercel/functions";
import { createCloudStore } from "../scripts/cloud-store.mjs";
import { withStorage, readFile } from "../scripts/storage-fs.mjs";
import { createPlugin, DATA_ROOT } from "./plugins.mjs";
import { sendDisplayImage, sendOriginalImage } from "../scripts/display-image.mjs";
import { createTask, readTask, saveTask, reservePaidCall } from "./task-store.mjs";
import { dispatchTask, recoverOutbox } from "./outbox.mjs";
import { maintenance } from "./maintenance.mjs";
import { hostedEnabled } from "./hosted-enabled.mjs";
import { outsideRequestLease, leaseFreeRequests } from "./request-lease.mjs";

const RECOVERY_LIST_PATHS = new Set(["/api/import/jobs", "/api/outfits/jobs"]);

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "private, no-store");
  res.end(JSON.stringify(value));
}

export function createHandler({
  store: injectedStore,
  enabled = hostedEnabled,
  recover = recoverOutbox,
  schedule = waitUntil,
  now = () => Date.now(),
  createPlugin: pluginFactory = createPlugin,
  dispatch = dispatchTask,
  maintenanceHandler = maintenance,
} = {}) {
  let lastRecovery = 0;
  let imageStore;
  // Reuse only the byte cache/client across warm requests. Each path lookup and
  // route authorization is still fresh; writer ownership uses AsyncLocalStorage.
  const requestStore = () => injectedStore ?? (imageStore ??= createCloudStore());

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Stream large private photographs through the authenticated function rather
    // than returning a buffered payload above Vercel's response size limit.
    const end = res.end.bind(res);
    res.end = (chunk, ...args) => {
      if (Buffer.isBuffer(chunk) && chunk.length > 1024 * 1024) {
        res.removeHeader("Content-Length");
        res.flushHeaders?.();
        for (let offset = 0; offset < chunk.length; offset += 64 * 1024) res.write(chunk.subarray(offset, offset + 64 * 1024));
        return end(undefined, ...args);
      }
      return end(chunk, ...args);
    };
    if (!enabled()) {
      return json(res, 503, { error: "Hosted wardrobe is not enabled for this deployment." });
    }
    const requestUrl = new URL(req.url, "http://localhost");
    const pathname = requestUrl.pathname;
    if (pathname === "/api/maintenance/storage") return maintenanceHandler(req, res, injectedStore ?? createCloudStore());
    const kind = pathname.startsWith("/api/outfits/discovery/") ? "discovery" : pathname.startsWith("/api/import/") ? "import" : pathname.startsWith("/api/outfits") ? "outfit" : pathname.startsWith("/api/shopping/") ? "shopping" : null;
    if (!kind) return json(res, 404, { error: "Not found" });
    if (!["GET", "POST", "DELETE", "PATCH", "PUT"].includes(req.method)) return json(res, 405, { error: "Method not allowed" });
    const readOnly = req.method === "GET";
    const independentDecisions = leaseFreeRequests(pathname);
    // Recovery takes the writer lease and scans every job. Run it from the full
    // list read (opening the importer or outfits), not from frequent progress polls.
    if (readOnly && RECOVERY_LIST_PATHS.has(pathname) && !requestUrl.searchParams.has("ids") && now() - lastRecovery > 30_000) {
      lastRecovery = now();
      schedule(recover());
    }
    const store = requestStore();
    let plugin;
    const serve = () => withStorage(store, async () => {
      let guardedImportJob;
      const jobMatch = pathname.match(/^\/api\/(import|outfits)\/jobs\/([a-f0-9-]{36})(?:\/|$)/i);
      if (!readOnly && jobMatch) {
        try {
          const job = JSON.parse(await readFile(`${DATA_ROOT}/${kind === "import" ? "jobs" : "outfit-jobs"}/${jobMatch[2]}/job.json`, "utf8"));
          const ids = kind === "import" ? Object.values(job.stages || {}).map(stage => stage.taskId).filter(Boolean) : [job.internal?.cloudTaskId].filter(Boolean);
          for (const id of ids) {
            const task = await readTask(id).catch(error => { if (error.code === "ENOENT") return null; throw error; });
            if (task?.state === "running" && Date.parse(task.activeUntil) > now()) {
              return json(res, 409, { error: "This item is still being prepared. Your other items remain available." });
            }
          }
          // The request still owns the writer through plugin setup and the initial route load.
          if (kind === "import" && req.method === "POST" && !independentDecisions && job.id === jobMatch[2]) {
            guardedImportJob = { pathname, job };
          }
        } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      // The library's image route only requires an existing file in imported/.
      // Skip plugin setup and an extra stat; auth and the production gate still apply.
      const libraryImage = pathname.match(/^\/api\/import\/library\/([\w.-]+\.(?:png|jpe?g|webp))$/i);
      if (readOnly && libraryImage) {
        const file = `${DATA_ROOT}/imported/${libraryImage[1]}`;
        try {
          if (await sendDisplayImage(req, res, file, requestUrl)) return;
          await sendOriginalImage(req, res, file);
        } catch (error) {
          if (error?.code === "ENOENT") return json(res, 404, { error: "Not found" });
          throw error;
        }
        return;
      }
      plugin = await pluginFactory(kind, {
        readOnly,
        guardedImportJob,
        beforePaidCall: independentDecisions ? kind => store.withLease(() => reservePaidCall(kind), { waitMs: 8_000, signal: waiting.signal }) : reservePaidCall,
        withDecisionLease: independentDecisions ? callback => store.withLease(callback, { waitMs: 8_000, signal: waiting.signal }) : undefined,
        outsideLease: (callback, validate) => outsideRequestLease(store, pathname, callback, validate),
        scheduleTask: async (payload) => {
          const task = await createTask(payload);
          try {
            await dispatch(task);
          } catch (error) {
            // If dispatch was accepted but acknowledgement was lost, its worker
            // sees this failed record and cannot spend again.
            await plugin.failTask(payload, "Could not start generation. Please retry.");
            await saveTask({ ...task, state: "failed", error: "Could not start generation. Please retry." });
            throw error;
          }
        },
      });
      let route;
      plugin.configureServer({ middlewares: { use(fn) { route = fn; } } });
      await route(req, res, () => json(res, 404, { error: "Not found" }));
    });
    const waiting = new AbortController();
    const disconnected = () => { if (!res.writableEnded) waiting.abort(); };
    req.once("aborted", disconnected);
    res.once("close", disconnected);
    if (req.aborted || res.destroyed) waiting.abort();
    // A finished image can be visible while its worker is recording completion.
    // Keep this action pending through that short handoff instead of returning
    // an error that forces the user to click again. Long-running work still wins.
    try { await (readOnly || independentDecisions ? serve() : store.withLease(serve, { waitMs: 8_000, signal: waiting.signal })); }
    catch (error) {
      if (!res.writableEnded && !waiting.signal.aborted) json(res, error.status || 503, { error: error.status ? error.message : "The wardrobe is temporarily unavailable. Please try again." });
    } finally {
      req.off("aborted", disconnected);
      res.off("close", disconnected);
      await plugin?.closeBundle?.();
    }
  };
}

export default createHandler();

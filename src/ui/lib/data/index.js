/**
 * UI data-source seam.
 *
 * Every view goes through `api` (src/ui/lib/api.js), which delegates to the
 * active backend:
 *
 *   DataSource = {
 *     request(method, path, body): Promise<any>,
 *     mediaUrl(key): string,
 *   }
 *
 * The Worker HTTP backend (worker-api.js) is selected by default. The app
 * build defines `LIBRARY_APP` with esbuild `--define:LIBRARY_APP=true`; when
 * that flag is truthy AND a native SQLite bridge is present on
 * `globalThis.LIBRARY_SQLITE_BRIDGE` or `globalThis.Capacitor.Plugins.LibrarySQLite`,
 * the on-device SQLite backend (local-api.js) is selected instead. Without a
 * bridge the Worker backend remains active, so the web build and every test
 * harness behave exactly as before.
 *
 * A local backend exposes a fetch-like `transport(path, init) -> Promise<Response>`
 * so queue.js replays deferred writes through the same backend.
 * selectDataSource() injects it into queue.setTransport() — queue.js never
 * imports api.js or data/index.js.
 */

import { setTransport } from "../queue.js";
import workerBackend from "./worker-api.js";
import { createLocalBackend, resolveBridge } from "./local-api.js";

const appBuild = typeof LIBRARY_APP !== "undefined" && Boolean(LIBRARY_APP);
const localBridge = appBuild ? resolveBridge() : null;
const localBackend = localBridge ? createLocalBackend(localBridge) : null;

let active = workerBackend;

/** The backend every api.js method is currently routed to. */
export function getDataSource() {
  return active;
}

/**
 * Switch the active backend and point the offline queue's replay transport at
 * it. A backend that omits `transport` keeps the worker replay transport.
 */
export function selectDataSource(source) {
  if (!source || typeof source.request !== "function" || typeof source.mediaUrl !== "function") {
    throw new TypeError("DataSource must implement request(method, path, body) and mediaUrl(key)");
  }
  active = source;
  if (typeof source.transport === "function") setTransport(source.transport);
  return active;
}

export { createLocalBackend, resolveBridge };

selectDataSource(localBackend ?? workerBackend);

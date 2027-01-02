import { mkdirSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { serve } from "@hono/node-server";
import worker from "../worker/index.ts";
import type { Env } from "../worker/lib.ts";
import { FsAssetsAdapter } from "./assets.ts";
import { isLoopbackHost, type LocalConfig } from "./config.ts";
import { D1Adapter } from "./d1.ts";
import { migrateDatabase } from "./migrate.ts";
import { FsR2Adapter } from "./r2.ts";

/**
 * Local Node.js HTTP server wrapping the unchanged Cloudflare Worker app.
 */

export type LocalWorkerEnv = Env;

export interface LocalExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface LocalServer {
  server: Server;
  port: number;
  host: string;
  env: LocalWorkerEnv;
  triggerFollowTick: () => Promise<void>;
  close: () => Promise<void>;
}

const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;

export function buildWorkerEnv(
  config: LocalConfig,
  bindings: { db: D1Adapter; r2: FsR2Adapter; assets: FsAssetsAdapter },
): LocalWorkerEnv {
  const env: LocalWorkerEnv = {
    DB: bindings.db as unknown as Env["DB"],
    MEDIA_BUCKET: bindings.r2 as unknown as NonNullable<Env["MEDIA_BUCKET"]>,
    ASSETS: bindings.assets as unknown as Env["ASSETS"],
    AI: undefined as unknown as Env["AI"],
    APP_NAME: config.appName,
    APP_SHORT_NAME: config.appShortName,
    CLI_TOKEN: config.cliToken,
  };

  if (config.authMode === "none") {
    // Matches the Worker's local-dev bypass: DEV_BYPASS_ACCESS=true plus an
    // empty ACCESS_TEAM_DOMAIN. auth.ts leaves the Worker unchanged.
    env.DEV_BYPASS_ACCESS = "true";
    env.ACCESS_TEAM_DOMAIN = "";
    env.ACCESS_AUD = "";
  } else {
    delete env.DEV_BYPASS_ACCESS;
    env.ACCESS_TEAM_DOMAIN = config.accessTeamDomain;
    env.ACCESS_AUD = config.accessAud;
  }

  return env;
}

export async function startLocalServer(config: LocalConfig): Promise<LocalServer> {
  if (config.authMode === "none" && !isLoopbackHost(config.host)) {
    if (!config.allowUnauthenticatedBind) {
      throw new Error(
        `Refusing to bind an unauthenticated server (AUTH_MODE=none) to non-loopback HOST "${config.host}". ` +
          `Use HOST=127.0.0.1 or AUTH_MODE=access behind an authenticating proxy, ` +
          `or explicitly set ALLOW_UNAUTHENTICATED_BIND=true if another layer protects this port.`,
      );
    }
    console.warn(
      `[serialstead] WARNING: binding an unauthenticated server (AUTH_MODE=none) to non-loopback host ` +
        `"${config.host}" because ALLOW_UNAUTHENTICATED_BIND=true. Make sure a reverse proxy, firewall, ` +
        `or host port mapping restricts access to this server.`,
    );
  }

  const dataDir = path.resolve(config.dataDir);
  const mediaDir = path.join(dataDir, "media");
  const dbPath = path.join(dataDir, "serialstead.sqlite3");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });

  await migrateDatabase(dbPath, { migrationsDir: path.resolve(config.migrationsDir) });

  const d1 = new D1Adapter(dbPath);
  let followTimer: NodeJS.Timeout | null = null;

  try {
    const r2 = new FsR2Adapter(mediaDir);
    const assets = new FsAssetsAdapter(path.resolve(config.publicDir));
    const env = buildWorkerEnv(config, { db: d1, r2, assets });

    const pending = new Set<Promise<void>>();
    const ctx: LocalExecutionContext = {
      waitUntil(promise: Promise<unknown>): void {
        const tracked: Promise<void> = Promise.resolve(promise).then(
          () => {
            pending.delete(tracked);
          },
          (err) => {
            pending.delete(tracked);
            console.error("[serialstead] background task failed:", err);
          },
        );
        pending.add(tracked);
      },
      passThroughOnException(): void {
        // Node has no platform-level fallback response to trigger.
      },
    };

    let followInFlight: Promise<void> | null = null;

    const triggerFollowTick = (): Promise<void> => {
      if (followInFlight) return followInFlight;
      const run = (async () => {
        try {
          const before = new Set(pending);
          const event = {
            scheduledTime: Date.now(),
            cron: `local-follow-${config.followIntervalHours}h`,
          } as unknown as Parameters<typeof worker.scheduled>[0];
          worker.scheduled(
            event,
            env as unknown as Parameters<typeof worker.scheduled>[1],
            ctx as unknown as Parameters<typeof worker.scheduled>[2],
          );
          const tickPromises = [...pending].filter((task) => !before.has(task));
          if (tickPromises.length > 0) await Promise.allSettled(tickPromises);
        } catch (err) {
          console.error("[serialstead] follow cron tick failed:", err);
        }
      })();
      followInFlight = run;
      const clearIfCurrent = () => {
        if (followInFlight === run) followInFlight = null;
      };
      run.then(clearIfCurrent, clearIfCurrent);
      return run;
    };

    if (config.followIntervalHours > 0) {
      const intervalMs = Math.max(1, Math.round(config.followIntervalHours * 3_600_000));
      followTimer = setInterval(() => {
        void triggerFollowTick();
      }, intervalMs);
      followTimer.unref();
    }

    let actualPort = config.port;
    let httpServer: ReturnType<typeof serve> | null = null;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      httpServer = serve(
        {
          fetch: (request) =>
            worker.fetch(
              request,
              env as unknown as Parameters<typeof worker.fetch>[1],
              ctx as unknown as Parameters<typeof worker.fetch>[2],
            ),
          hostname: config.host,
          port: config.port,
        },
        (info) => {
          actualPort = info.port;
          httpServer?.off("error", onError);
          resolve();
        },
      );
      httpServer.once("error", onError);
    });
    if (!httpServer) throw new Error("Local HTTP server failed to start");
    const server = httpServer as unknown as Server;
    const port = actualPort;

    let closePromise: Promise<void> | null = null;

    const drainPending = async (): Promise<void> => {
      const deadline = Date.now() + SHUTDOWN_DRAIN_TIMEOUT_MS;
      while (pending.size > 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        let timer: NodeJS.Timeout | null = null;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
          timer.unref();
        });
        await Promise.race([Promise.allSettled([...pending]), timeout]);
        if (timer) clearTimeout(timer);
        if (Date.now() >= deadline) break;
      }
    };

    const closeHttpServer = (): Promise<void> =>
      new Promise<void>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(() => {
          if (typeof server.closeAllConnections === "function") server.closeAllConnections();
          finish();
        }, SHUTDOWN_DRAIN_TIMEOUT_MS);
        try {
          server.close((err) => {
            if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
              console.error("[serialstead] error closing HTTP server:", err);
            }
            finish();
          });
          if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
            console.error("[serialstead] error closing HTTP server:", err);
          }
          finish();
        }
      });

    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        if (followTimer) {
          clearInterval(followTimer);
          followTimer = null;
        }
        await closeHttpServer();
        try {
          await drainPending();
        } finally {
          d1.checkpointAndClose();
        }
      })();
      return closePromise;
    };

    return {
      server,
      port,
      host: config.host,
      env,
      triggerFollowTick,
      close,
    };
  } catch (err) {
    if (followTimer) {
      clearInterval(followTimer);
      followTimer = null;
    }
    try {
      d1.checkpointAndClose();
    } catch (closeErr) {
      console.error("[serialstead] error closing database after startup failure:", closeErr);
    }
    throw err;
  }
}

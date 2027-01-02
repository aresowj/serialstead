import { parseLocalConfig } from "./config.ts";
import { startLocalServer, type LocalServer } from "./server.ts";

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

async function main(): Promise<void> {
  let config;
  try {
    config = parseLocalConfig(process.env);
  } catch (err) {
    console.error(`[serialstead] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  let local: LocalServer | null = null;
  let shuttingDown = false;

  const closeAndExit = (target: LocalServer): void => {
    target.close().then(
      () => {
        process.exit(0);
      },
      (err) => {
        console.error("[serialstead] shutdown failed:", err);
        process.exit(1);
      },
    );
  };

  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[serialstead] received ${signal}, shutting down`);
    if (local) closeAndExit(local);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const started = await startLocalServer(config);
  if (shuttingDown) {
    local = started;
    closeAndExit(started);
    return;
  }
  local = started;
  const url = `http://${formatHostForUrl(started.host)}:${started.port}`;
  console.log(`[serialstead] listening on ${url}`);
}

main().catch((err) => {
  console.error("[serialstead] failed to start:", err);
  process.exit(1);
});

import { parseLocalConfig } from "./config.ts";
import { startLocalServer } from "./server.ts";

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

  const local = await startLocalServer(config);
  const url = `http://${formatHostForUrl(local.host)}:${local.port}`;
  console.log(`[serialstead] listening on ${url}`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[serialstead] received ${signal}, shutting down`);
    local.close().then(
      () => {
        process.exit(0);
      },
      (err) => {
        console.error("[serialstead] shutdown failed:", err);
        process.exit(1);
      },
    );
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[serialstead] failed to start:", err);
  process.exit(1);
});

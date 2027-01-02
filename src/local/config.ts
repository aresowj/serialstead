/**
 * Local server configuration parsed from environment variables.
 *
 * Defaults are intentionally safe for self-hosting on a laptop or a container:
 * loopback bind, authentication disabled, follow-cron disabled. Binding an
 * unauthenticated server to a non-loopback address requires an explicit
 * `ALLOW_UNAUTHENTICATED_BIND=true` opt-in.
 */

export type AuthMode = "none" | "access";

export interface LocalConfig {
  host: string;
  port: number;
  dataDir: string;
  publicDir: string;
  migrationsDir: string;
  authMode: AuthMode;
  allowUnauthenticatedBind: boolean;
  followIntervalHours: number;
  cliToken?: string;
  appName?: string;
  appShortName?: string;
  accessTeamDomain?: string;
  accessAud?: string;
}

export type LocalConfigEnv = Record<string, string | undefined>;

function readEnv(env: LocalConfigEnv, key: string): string | undefined {
  const value = env[key];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function normalizeHost(raw: string | undefined): string {
  if (raw === undefined) return "127.0.0.1";
  let host = raw.trim();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1).trim();
  if (!host) throw new Error("Invalid HOST: must not be empty");
  return host;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.+)\]$/, "$1");
  if (!normalized) return false;
  if (normalized === "localhost" || normalized === "::1") return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (!match) return false;
  return match.slice(1).every((part) => Number(part) <= 255);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 8787;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid PORT "${raw}": expected an integer between 0 and 65535`);
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${raw}": expected an integer between 0 and 65535`);
  }
  return port;
}

function parseBoolean(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.toLowerCase();
  return value === "true" || value === "1";
}

function parseAuthMode(raw: string | undefined): AuthMode {
  if (raw === undefined) return "none";
  const value = raw.toLowerCase();
  if (value === "none" || value === "access") return value;
  throw new Error(`Invalid AUTH_MODE "${raw}": expected "none" or "access"`);
}

const FOLLOW_INTERVAL_DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const MIN_FOLLOW_INTERVAL_HOURS = 1 / 3600;

function parseFollowIntervalHours(raw: string | undefined): number {
  if (raw === undefined) return 0;
  if (!FOLLOW_INTERVAL_DECIMAL.test(raw)) {
    throw new Error(
      `Invalid FOLLOW_INTERVAL_HOURS "${raw}": expected a non-negative decimal number of hours`,
    );
  }
  const hours = Number(raw);
  if (!Number.isFinite(hours)) {
    throw new Error(`Invalid FOLLOW_INTERVAL_HOURS "${raw}": expected a finite number of hours`);
  }
  if (hours > 0 && hours < MIN_FOLLOW_INTERVAL_HOURS) {
    throw new Error(
      `Invalid FOLLOW_INTERVAL_HOURS "${raw}": minimum positive interval is ` +
        `${MIN_FOLLOW_INTERVAL_HOURS} hours (1 second)`,
    );
  }
  return hours;
}

export function parseLocalConfig(source: LocalConfigEnv = process.env): LocalConfig {
  const host = normalizeHost(readEnv(source, "HOST"));
  const port = parsePort(readEnv(source, "PORT"));
  const dataDir = readEnv(source, "DATA_DIR") ?? "./data";
  const publicDir = readEnv(source, "PUBLIC_DIR") ?? "./public";
  const migrationsDir = readEnv(source, "MIGRATIONS_DIR") ?? "./migrations";
  const authMode = parseAuthMode(readEnv(source, "AUTH_MODE"));
  const allowUnauthenticatedBind = parseBoolean(readEnv(source, "ALLOW_UNAUTHENTICATED_BIND"));
  const followIntervalHours = parseFollowIntervalHours(readEnv(source, "FOLLOW_INTERVAL_HOURS"));

  if (authMode === "none" && !isLoopbackHost(host) && !allowUnauthenticatedBind) {
    throw new Error(
      `Refusing to bind an unauthenticated server (AUTH_MODE=none) to non-loopback HOST "${host}". ` +
        `Use HOST=127.0.0.1 or AUTH_MODE=access behind an authenticating proxy, ` +
        `or explicitly set ALLOW_UNAUTHENTICATED_BIND=true if another layer protects this port.`,
    );
  }

  const accessTeamDomain = readEnv(source, "ACCESS_TEAM_DOMAIN");
  const accessAud = readEnv(source, "ACCESS_AUD");
  if (authMode === "access") {
    const missing: string[] = [];
    if (!accessTeamDomain) missing.push("ACCESS_TEAM_DOMAIN");
    if (!accessAud) missing.push("ACCESS_AUD");
    if (missing.length > 0) {
      throw new Error(
        `AUTH_MODE=access requires ${missing.join(" and ")} to be set`,
      );
    }
  }

  return {
    host,
    port,
    dataDir,
    publicDir,
    migrationsDir,
    authMode,
    allowUnauthenticatedBind,
    followIntervalHours,
    cliToken: readEnv(source, "CLI_TOKEN"),
    appName: readEnv(source, "APP_NAME"),
    appShortName: readEnv(source, "APP_SHORT_NAME"),
    accessTeamDomain,
    accessAud,
  };
}

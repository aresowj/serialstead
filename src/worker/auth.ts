/**
 * Cloudflare Access JWT verification.
 *
 * Verifies `Cf-Access-Jwt-Assertion` against the team's JWKS endpoint
 * (https://<team>.cloudflareaccess.com/cdn-cgi/access/certs) using WebCrypto.
 * Checks: signature (RS256), `exp`, `nbf`, `iat` (skew-tolerant), `aud`, `iss`.
 *
 * There is exactly one bypass, `DEV_BYPASS_ACCESS === "true"` + empty
 * ACCESS_TEAM_DOMAIN, which only makes sense for local `wrangler dev`.
 */

export interface AccessIdentity {
  email?: string;
  sub?: string;
  aud?: string | string[];
  iss?: string;
  exp?: number;
  bypass?: boolean;
}

export interface AccessConfig {
  teamDomain: string;
  aud: string;
  devBypass: boolean;
}

export type AccessResult =
  | { ok: true; identity: AccessIdentity }
  | { ok: false; status: number; reason: string };

interface Jwk {
  kid: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

interface JwksCacheEntry {
  keys: Jwk[];
  fetchedAt: number;
}

const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;
const jwksCache = new Map<string, JwksCacheEntry>();
let fetchImpl: typeof fetch | null = null;

/** Test seam: override the fetch used for JWKS retrieval. */
export function setJwksFetch(f: typeof fetch | null): void {
  fetchImpl = f;
}
export function clearJwksCache(): void {
  jwksCache.clear();
}

export function accessConfig(env: {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DEV_BYPASS_ACCESS?: string;
}): AccessConfig {
  return {
    teamDomain: (env.ACCESS_TEAM_DOMAIN ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, ""),
    aud: (env.ACCESS_AUD ?? "").trim(),
    devBypass: env.DEV_BYPASS_ACCESS === "true",
  };
}

function b64urlToBytes(input: string): Uint8Array {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  try {
    const text = new TextDecoder().decode(b64urlToBytes(segment));
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function decodeJwt(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: Uint8Array;
  signature: Uint8Array;
} | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = decodeJsonSegment(parts[0]);
  const payload = decodeJsonSegment(parts[1]);
  if (!header || !payload) return null;
  return {
    header,
    payload,
    signingInput: new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    signature: b64urlToBytes(parts[2]),
  };
}

async function getJwks(teamDomain: string): Promise<Jwk[]> {
  const cached = jwksCache.get(teamDomain);
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) return cached.keys;
  const doFetch = fetchImpl ?? fetch;
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const res = await doFetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`JWKS fetch failed: ${res.status} ${body && "(" + body.slice(0, 120) + ")"}`);
  }
  const data = (await res.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(data.keys) ? data.keys : [];
  if (!keys.length) throw new Error("JWKS response contained no keys");
  jwksCache.set(teamDomain, { keys, fetchedAt: Date.now() });
  return keys;
}

function audMatches(payloadAud: unknown, expected: string): boolean {
  if (!expected) return false;
  if (typeof payloadAud === "string") return payloadAud === expected;
  if (Array.isArray(payloadAud)) return payloadAud.some((a) => a === expected);
  return false;
}

export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<AccessResult> {
  if (!config.teamDomain || !config.aud) {
    return { ok: false, status: 500, reason: "Access is not configured (ACCESS_TEAM_DOMAIN / ACCESS_AUD)" };
  }
  const decoded = decodeJwt(token);
  if (!decoded) return { ok: false, status: 401, reason: "Malformed Access JWT" };
  const { header, payload, signingInput, signature } = decoded;

  if (header.alg !== "RS256") return { ok: false, status: 401, reason: "Unsupported JWT algorithm" };
  const kid = typeof header.kid === "string" ? header.kid : "";
  if (!kid) return { ok: false, status: 401, reason: "JWT missing kid" };

  const exp = typeof payload.exp === "number" ? payload.exp : undefined;
  const nbf = typeof payload.nbf === "number" ? payload.nbf : undefined;
  const iat = typeof payload.iat === "number" ? payload.iat : undefined;
  if (exp === undefined) return { ok: false, status: 401, reason: "JWT missing exp" };
  if (nowSeconds - CLOCK_SKEW_SECONDS >= exp) return { ok: false, status: 401, reason: "JWT expired" };
  if (nbf !== undefined && nowSeconds + CLOCK_SKEW_SECONDS < nbf) {
    return { ok: false, status: 401, reason: "JWT not yet valid" };
  }
  if (iat !== undefined && nowSeconds + CLOCK_SKEW_SECONDS < iat) {
    return { ok: false, status: 401, reason: "JWT issued in the future" };
  }
  if (!audMatches(payload.aud, config.aud)) {
    return { ok: false, status: 403, reason: "JWT audience mismatch" };
  }
  const iss = typeof payload.iss === "string" ? payload.iss : "";
  const expectedIssuer = `https://${config.teamDomain}`;
  if (iss !== expectedIssuer && iss !== `${expectedIssuer}/`) {
    return { ok: false, status: 403, reason: "JWT issuer mismatch" };
  }

  let keys: Jwk[];
  try {
    keys = await getJwks(config.teamDomain);
  } catch (err) {
    return { ok: false, status: 503, reason: `Unable to load Access signing keys: ${(err as Error).message}` };
  }

  let jwk = keys.find((k) => k.kid === kid);
  if (!jwk) {
    // Key rotation: invalidate and retry once.
    jwksCache.delete(config.teamDomain);
    try {
      keys = await getJwks(config.teamDomain);
    } catch {
      return { ok: false, status: 503, reason: "Unable to refresh Access signing keys" };
    }
    jwk = keys.find((k) => k.kid === kid);
  }
  if (!jwk || !jwk.n || !jwk.e) return { ok: false, status: 401, reason: "Unknown Access signing key" };

  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature as unknown as ArrayBuffer,
    signingInput as unknown as ArrayBuffer,
  );
  if (!valid) return { ok: false, status: 401, reason: "JWT signature verification failed" };

  return {
    ok: true,
    identity: {
      email: typeof payload.email === "string" ? payload.email : undefined,
      sub: typeof payload.sub === "string" ? payload.sub : undefined,
      aud: payload.aud as string | string[] | undefined,
      iss,
      exp,
    },
  };
}

export async function authenticate(
  request: Request,
  env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; DEV_BYPASS_ACCESS?: string },
): Promise<AccessResult> {
  const config = accessConfig(env);
  if (config.devBypass && !config.teamDomain) {
    return { ok: true, identity: { bypass: true, email: "dev@localhost" } };
  }
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return { ok: false, status: 401, reason: "Missing Cf-Access-Jwt-Assertion header" };
  return verifyAccessJwt(token, config);
}

/** Constant-time-ish comparison for the optional CLI token. */
export function cliTokenMatches(provided: string | null, expected: string | undefined): boolean {
  if (!expected) return false;
  if (!provided) return false;
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

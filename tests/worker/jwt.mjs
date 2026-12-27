/** JWT signing helpers for Access verification tests. */

import { webcrypto } from "node:crypto";

const { subtle } = webcrypto;

export async function makeKeypair(kid = "test-kid") {
  const keypair = await subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = await subtle.exportKey("jwk", keypair.publicKey);
  const publicJwk = { ...jwk, kid, alg: "RS256", use: "sig" };
  return { keypair, publicJwk, kid };
}

const enc = new TextEncoder();

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

export async function signJwt(payload, { privateKey, kid = "test-kid", alg = "RS256", headerExtra = {} } = {}) {
  const header = { alg, typ: "JWT", kid, ...headerExtra };
  const signingInput = `${b64url(enc.encode(JSON.stringify(header)))}.${b64url(enc.encode(JSON.stringify(payload)))}`;
  const signature = await subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    privateKey,
    enc.encode(signingInput),
  );
  return `${signingInput}.${b64url(new Uint8Array(signature))}`;
}

export function accessPayload({ team = "test-team.cloudflareaccess.com", aud = "test-aud", email = "reader@example.com", expOffset = 3600, nbfOffset = -60 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: `https://${team}`,
    aud: [aud],
    sub: "user-123",
    email,
    iat: now - 10,
    nbf: now + nbfOffset,
    exp: now + expOffset,
    type: "app",
  };
}

export function jwksResponse(keys) {
  return new Response(JSON.stringify({ keys }), {
    headers: { "Content-Type": "application/json" },
  });
}

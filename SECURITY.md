# Security Policy

Serialstead is a self-hosted, private archive: a Cloudflare Worker serving the
web UI and API, an optional Capacitor shell, and a Python CLI for importing,
exporting, and maintaining content. This policy covers all three components.

## Reporting a vulnerability

Please **do not** open a public issue for a security vulnerability. Use
GitHub's private vulnerability reporting on this repository (the **Security**
tab → **Report a vulnerability**) instead. Include:

- the affected component (Worker, UI, or Python CLI) and version or commit;
- steps to reproduce, or a minimal proof of concept;
- the impact you believe it has, and any suggested mitigation.

Reports are handled privately. Please allow time for a fix and coordinated
disclosure before publishing details.

## Trust model

Serialstead is designed so that a deployment is only as private as its edge
configuration.

- **Cloudflare Access is the primary gate.** The Worker verifies the Access
  JWT (RS256 against the team JWKS, issuer, audience, expiry, and not-before),
  but Access at the edge is the control that must be configured correctly.
  Anyone with a valid Access session can read and write everything the
  deployment holds.
- **`CLI_TOKEN` is an optional second factor for CLI access.** It is a bearer
  secret stored only as a Worker secret, checked for API automation alongside
  the Access gate. It is not a replacement for Access and never substitutes
  for it at the edge. Rotate it if it may have been exposed; keep it out of
  the repository and client bundles.
- **Writes are gated.** Browser edits and chapter splits require an
  authenticated Access session; API automation writes require a matching
  `CLI_TOKEN` in addition to Access.

## Safe defaults already enforced

- `workers_dev: false` and `preview_urls: false` in `wrangler.jsonc`, so no
  `*.workers.dev` or preview hostname is exposed.
- Only the Access-gated custom domain is configured as a route.
- `robots.txt` disallows all crawlers, and responses carry `X-Robots-Tag`
  noindex directives.
- HTML and API responses are served with `Cache-Control: private, no-store`
  and a restrictive Content Security Policy; media stays in a private R2
  bucket with no public `r2.dev` access.
- `DEV_BYPASS_ACCESS` must remain `false` on deployed Workers. Never expose a
  local development port where bypass mode is enabled.
- Deployed secrets (`CLI_TOKEN`, Access credentials, Cloudflare API tokens)
  never belong in the repository.

## Out of scope

- Misconfiguration by an operator that exposes their own deployment (for
  example, making an Access application public or enabling a bypass).
- Vulnerabilities in Cloudflare's platform, GitHub, or other third-party
  services; report those to the respective vendor.
- Content an operator chooses to archive.

# Self-hosting Serialstead (local / Docker)

Serialstead can run entirely on your own machine or server with **no
Cloudflare account**: a Node.js 24 process serves the same Worker API, PWA
assets, and search using built-in SQLite (`node:sqlite`, WAL mode, FTS5
trigram) and a local `media/` directory. The Cloudflare Workers + D1 + R2 +
Access deployment path remains supported; see
[docs/GETTING_STARTED.md](GETTING_STARTED.md) for that setup.

## Quick start with Docker Compose

The published image is `ghcr.io/aresowj/serialstead` (multi-arch
`linux/amd64` + `linux/arm64`).

The container runs as the unprivileged `node` user (uid 1000), so create the
host data directory owned by uid 1000 **before** the first start. Otherwise
Docker Engine on Linux creates `./data` as `root:root` and the container cannot
write to it:

```bash
mkdir -p ./data && sudo chown 1000:1000 ./data
# or: sudo install -d -o 1000 -g 1000 ./data
```

```bash
# Option A: use the published GHCR image
docker compose pull && docker compose up -d

# Option B: build the image from this checkout
docker compose up -d --build

# Or without Compose
docker run -d --name serialstead \
  -p 127.0.0.1:8787:8787 \
  -v "$PWD/data:/data" \
  ghcr.io/aresowj/serialstead:latest
```

Open <http://127.0.0.1:8787>. By default:

- The host port is bound to **`127.0.0.1:8787` only** (not reachable from other
  machines), even though the server listens on `0.0.0.0` inside the container.
- Data persists in `./data` on the host: `serialstead.sqlite3` (SQLite + WAL)
  and `media/` (covers, spillover chapters, illustrations, with `.meta/`
  content-type/ETag sidecars).
- `AUTH_MODE=none` (the loopback binding is the boundary) and the follow-cron
  is disabled (`FOLLOW_INTERVAL_HOURS=0`).

Check health:

```bash
curl -fsS http://127.0.0.1:8787/api/health
# {"ok":true,"app":"Serialstead","r2":true,"time":"..."}
```

## Bare-metal Node.js 24

Prerequisites: Node.js 24 (for built-in `node:sqlite`) and Python 3.12 only if
you use `scripts/library_cli.py`.

```bash
npm ci
npm run serve          # builds dist/local-server.mjs and starts the server
```

`npm run serve` builds on every start (needs devDependencies). For a built
checkout you can run the bundle directly:

```bash
npm run build:local
HOST=127.0.0.1 PORT=8787 DATA_DIR=./data node dist/local-server.mjs
```

`public/` and `migrations/` are read relative to the working directory unless
`PUBLIC_DIR` / `MIGRATIONS_DIR` are set. The bundle is self-contained; the
runtime does not need `node_modules`.

## Environment variables

| Variable | Default (code) | Default (image) | Purpose |
| --- | --- | --- | --- |
| `HOST` | `127.0.0.1` | `0.0.0.0` | Bind address. Non-loopback with `AUTH_MODE=none` requires `ALLOW_UNAUTHENTICATED_BIND=true`. |
| `PORT` | `8787` | `8787` | HTTP port. |
| `DATA_DIR` | `./data` | `/data` | Directory for `serialstead.sqlite3` and `media/`. Created on startup. |
| `PUBLIC_DIR` | `./public` | `/app/public` | Built UI assets to serve. |
| `MIGRATIONS_DIR` | `./migrations` | `/app/migrations` | Ordered `*.sql` migrations applied on startup. |
| `AUTH_MODE` | `none` | `none` | `none` bypasses Access (loopback/dev); `access` verifies `Cf-Access-Jwt-Assertion` JWTs against Cloudflare Access. |
| `ALLOW_UNAUTHENTICATED_BIND` | `false` | `true` | Fail-closed guard: allows `AUTH_MODE=none` on a non-loopback bind (needed inside a container listening on `0.0.0.0`). |
| `ACCESS_TEAM_DOMAIN` | — | — | Required for `AUTH_MODE=access`: `<team>.cloudflareaccess.com`, bare host only. |
| `ACCESS_AUD` | — | — | Required for `AUTH_MODE=access`: the Access application AUD tag. |
| `CLI_TOKEN` | — | — | Optional shared secret for `X-Library-CLI-Token` API automation (e.g. `library_cli.py export --mode api`). |
| `APP_NAME` | `Serialstead` | `Serialstead` | Instance name in the UI, manifest and `/api/health`. |
| `APP_SHORT_NAME` | falls back to `APP_NAME` | — | Short PWA manifest name. |
| `FOLLOW_INTERVAL_HOURS` | `0` | `0` | Follow-cron interval in hours (`0` disables; minimum positive value is 1/3600 = 1 second). |

## Security model and reverse-proxy exposure

- **Loopback by default.** The server defaults to `HOST=127.0.0.1` and the
  Compose file publishes `127.0.0.1:8787:8787`. Keep it that way unless an
  authenticating layer sits in front.
- **Fail-closed bind guard.** With `AUTH_MODE=none`, binding to any
  non-loopback address (`0.0.0.0`, `192.168.x.x`, etc.) refuses to start unless
  `ALLOW_UNAUTHENTICATED_BIND=true` is set explicitly. The Docker image sets it
  because the server must listen on `0.0.0.0` inside the container network;
  the host-side loopback port mapping is what keeps it private. Never publish
  the container port on `0.0.0.0` with `AUTH_MODE=none` unless a firewall or
  reverse proxy protects it.
- **Access mode.** Setting `AUTH_MODE=access` plus `ACCESS_TEAM_DOMAIN` and
  `ACCESS_AUD` makes the server verify Cloudflare Access JWTs exactly like the
  deployed Worker (it fetches `<team>/cdn-cgi/access/certs`). This is the right
  mode for Cloudflare Tunnel + Access or any proxy that injects a valid Access
  JWT.
- **CLI token.** `CLI_TOKEN` authorizes requests carrying
  `X-Library-CLI-Token`; write routes still reject cross-origin browser
  requests via the `Origin` check. Anyone with the same library shares its
  contents, bookmarks, and progress — treat one instance as one trust group.
- **Media and headers.** The Worker's existing protections apply unchanged:
  `SAFE_MEDIA_TYPES` allowlist, `nosniff`, `Content-Disposition: attachment`
  for unknown types, sandboxed CSP for direct SVG views, `noindex`/no-store
  headers, and path/symlink traversal guards in the local adapters.
- **Migrations and WAL.** SQLite runs in WAL mode with `synchronous=NORMAL`,
  `foreign_keys=ON`, and a busy timeout so the CLI and server can share the
  database.

Exposure recipes (keep the Compose port on `127.0.0.1:8787`):

- **Caddy** (terminates TLS, add auth in front):

  ```caddyfile
  library.example.com {
    reverse_proxy 127.0.0.1:8787
    # forward_auth authelia:9091 or basic_auth before exposing publicly
  }
  ```

- **Traefik**: define a router for your host with TLS and a `forwardAuth`
  middleware (Authelia, authentik, etc.) pointing at the Compose service or
  `http://127.0.0.1:8787`.
- **Tailscale** (private tailnet, no public port):

  ```bash
  tailscale serve --bg http://127.0.0.1:8787
  ```

  Tailscale Funnel is public; only use it behind an authentication layer.
- **Authelia / authentik**: run the proxy auth gateway on the host and forward
  authenticated traffic to `127.0.0.1:8787`.
- **Cloudflare Tunnel + Access**: run `cloudflared` on the host with ingress to
  `http://127.0.0.1:8787`, set `AUTH_MODE=access`,
  `ACCESS_TEAM_DOMAIN`, and `ACCESS_AUD` on the container, and gate the tunnel
  hostname with a Cloudflare Access application. See
  [docs/CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md) for the Access setup
  details (the same JWT verification applies locally).

## Using the CLI with local data

`scripts/library_cli.py` writes directly to the same SQLite database and media
directory as the server (no Wrangler required). Point it at the same `--data-dir`
(`<DATA_DIR>/serialstead.sqlite3` and `<DATA_DIR>/media`), or pass `--sqlite`
and `--media-dir` separately:

```bash
# Stage and apply an import into the local library
python3 scripts/library_cli.py bootstrap --raw-dir ./raw --stage-dir ./canonical --plan plan.json --apply --data-dir ./data
python3 scripts/library_cli.py ingest --source ./canonical --out-dir ./out --data-dir ./data --r2-spillover
python3 scripts/library_cli.py rollback --work my-novel --chapter 003-the-gate --version 1 --out-dir ./out --data-dir ./data --apply

# Or separate paths
python3 scripts/library_cli.py ingest --source ./canonical --out-dir ./out \
  --sqlite ./data/serialstead.sqlite3 --media-dir ./data/media

# Export via the running HTTP API (needs CLI_TOKEN when one is configured)
python3 scripts/library_cli.py export --mode api --base-url http://127.0.0.1:8787 \
  --cli-token "$CLI_TOKEN" --out-dir ./backup
```

Use `--dry-run` to preview an ingest and keep `--state-dir` outside the data
directory (e.g. a local checkout state file), with one state directory per
target.

## Backup and restore

Use the WAL-safe local backup command (works while the server/container is
running). It snapshots SQLite through the SQLite backup API, copies `media/`
including `.meta/` sidecars, and writes `backup-manifest.json` with SHA-256
checksums; restore verifies every checksum.

```bash
# Online backup to a directory outside the data tree
python3 scripts/library_cli.py export --mode local-backup --data-dir ./data --out-dir ./backup

# Restore into a fresh data directory (stop the server/writers first)
python3 scripts/library_cli.py export --mode local-restore --from-dir ./backup --data-dir ./restored-data
```

Stop the server or container before restoring, then start it against the
restored directory (or swap it into place). `local-restore` refuses to
overwrite a non-empty target unless `--force` is passed. Backups contain your
full library in plaintext; store them privately.

Do **not** back up a live WAL-mode database with a raw `cp` of
`serialstead.sqlite3`: recent commits may still be in `serialstead.sqlite3-wal`
or a sidecar may be mid-write. If you must copy files manually, stop the server
first (or use the SQLite backup command above / `sqlite3
data/serialstead.sqlite3 ".backup backup/serialstead.sqlite3"` and copy
`data/media/`).

## Upgrading

- **Docker**: `docker compose pull && docker compose up -d` (or rebuild with
  `docker compose up -d --build`). Your `./data` volume is untouched.
- **Bare metal**: pull the new source, `npm ci`, restart with `npm run serve`.

On startup the server applies pending `migrations/*.sql` in order, records
them in `d1_migrations` (Wrangler-compatible), and if an existing database has
pending migrations, first writes a WAL-safe snapshot next to it:
`<dbPath>.pre-migration-<timestamp>-<pid>-<nonce>.bak`. These `.bak` files live
in your data directory and contain the whole database, so prune old ones as
needed and keep one until the upgrade is verified.

To roll back a database upgrade, stop the server, remove
`serialstead.sqlite3-wal`/`-shm` and restore the `.bak` snapshot as
`serialstead.sqlite3` (or use `export --mode local-restore` from a backup taken
before the upgrade). Media files are not altered by migrations.

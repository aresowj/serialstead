# Serialstead

A private archive for web-native serials.

Serialstead is a self-hosted, versioned, raw-text archive for serialized web
fiction, articles, and notes. It runs on **Cloudflare Workers + D1**, with
**R2** for covers, media, and oversized chapters, and sits behind
**Cloudflare Access**. Content enters through a local Python CLI in a
human-editable canonical tree, and every change is preserved as an immutable
snapshot.

Serialstead is a private, versioned archive — **not** a reader app, a
downloader, or a source aggregator, and not a source-plugin platform. It
ships no public content catalog or plugin marketplace; its `crawl` helper has
a built-in generic link-list discovery mode for URLs you supply. You bring your
own text, keep it in a directory you control, and publish it into your own
Access-gated instance.

## What you get

- **Unified catalog.** Every item is a *work* with one or more *chapters*
  (grouped into volumes); articles and notes are single-chapter works.
- **Immutable version history.** Each content change appends a new
  `chapter_versions` row with a SHA-256 content hash; `chapters` points at the
  active version. Imports and browser edits can append snapshots.
  Rollback selects an existing version without rewriting it.
- **Raw-text canonical tree.** Works live as plain text/Markdown folders with
  metadata on disk, so your archive stays diffable, portable, and editable
  outside the app.
- **Import pipeline.** `bootstrap` scans an existing messy folder and stages a
  reviewable plan; `ingest` runs incremental, resumable updates keyed by
  content hashes and per-chapter checkpoints in local state. A `crawl` helper
  can stage a work from a single URL you supply, then hands it to the ordinary
  ingest path.
- **Follow-cron for ongoing works.** A scheduled Worker task re-reads a few
  registered work pages every six hours and appends only unseen chapters,
  politely rate-limited and capped per tick. Follow state and errors are stored
  on the work row.
- **Reading UI with offline support.** A mobile-first PWA with a built-in
  service worker, search over the active versions (D1 FTS5, CJK-friendly
  trigram tokenizer by default), reading progress, bookmarks, and
  three-tier anchored highlights.
- **Organization.** Tags with aliases, favorites, collections, and language /
  origin metadata.
- **Covers and media.** Procedural generated covers shared by the CLI and
  Worker, optional opt-in Workers AI cover and paragraph-illustration assists,
  and private R2 storage for media without public bucket access.
- **Backup and restore.** A local `export` command reconstructs the canonical
  tree from the API or D1, snapshots R2 objects with a manifest, and verifies
  restores.
- **Local-first iOS app.** A Capacitor app build with an on-device SQLite
  store, StoreKit 2 (`sync-unlock`) and CloudKit sync bridges, and a
  provider-agnostic sync contract; see
  [docs/SYNC.md](docs/SYNC.md) and [docs/IOS_SETUP.md](docs/IOS_SETUP.md).

## Architecture

```
  canonical tree / URL
   (txt, md, epub)            scripts/library_cli.py
          │                   bootstrap · crawl · ingest · rollback · export
          ▼                            │                        │
   local SQLite state  ──── hashes,   │ SQL batches            │ R2 objects
   (ingest_state.sqlite3)   versions  ▼                        ▼
          │                          D1 (catalog, bodies, FTS5)   R2 (private media)
          ▼                            │
   Cloudflare Access ──▶ Worker (Hono) ──▶ JSON API + built PWA (ASSETS)
                                   │
                                   ├─ D1: works, chapters, versions,
                                   │      tags, favorites, progress,
                                   │      bookmarks, FTS5
                                   ├─ R2: covers, illustrations, spillover
                                   └─ Workers AI (opt-in assists) + cron
```

- `src/worker/` — Hono Worker: Access JWT verification, D1/R2 queries, API,
  follow-cron, and static asset serving for the built UI.
- `src/ui/` — mobile-first PWA source (vanilla ES modules + CSS); `public/` is
  generated and committed.
- `scripts/library_cli.py` and `scripts/lib/` — the standard-library-only CLI:
  discovery, splitting, SQL generation, state, crawl, rollback, export, and
  renderer-identical cover art.
- `migrations/` and `schema.sql` — ordered D1 migrations and the merged schema
  used by local SQLite and structural tests.
- `tests/worker/` — Miniflare integration tests with real D1 + R2;
  `tests/python/` — CLI unit and pipeline tests.
- `wrangler.jsonc` — Worker config with placeholder route, database id, bucket
  name, and Access values; deploy-time variables are rendered by
  `scripts/deploy_config.py`.

## Privacy and exposure boundary

The deployed Worker is private by default: `workers_dev` and preview URLs are
disabled, the only route is your custom Access-gated hostname, content responses
send `noindex` headers and avoid shared caching, and R2 buckets are never
publicly exposed.

Everyone admitted to one instance shares its library, bookmarks and reading
progress. Cloudflare Access is the exposure boundary. The Worker verifies the Access JWT
(signature against your team JWKS, issuer, audience, and timestamps) and fails
closed when Access configuration is missing. An optional CLI token guards
write paths for scripts. Setup steps and troubleshooting live in
[docs/CLOUDFLARE_ACCESS.md](docs/CLOUDFLARE_ACCESS.md).

## Quick start

Prerequisites: Node.js 24, Python 3.12 (standard library only), and a
Cloudflare account with Workers, D1, Access, and R2 for deployment.

```bash
npm ci
cp .dev.vars.example .dev.vars     # set DEV_BYPASS_ACCESS=true for local browsing
npm run build:ui
npm run db:schema:local
npm run dev
```

The guided walkthrough — canonical tree layout, `bootstrap` planning and
applying, Cloudflare Access and D1/R2 creation, custom-domain routing,
follow-cron, backups, and deployment — is in
[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md).

**Want to self-host without Cloudflare?** Serialstead runs 100% locally on a
single Node.js 24 process (built-in SQLite + filesystem media), distributed as
a multi-arch Docker image on GHCR with a `docker-compose.yml`. See
[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) for Docker Compose, bare-metal
`npm run serve`, environment variables, reverse-proxy/Tailscale exposure, CLI
usage, and WAL-safe local backup/restore.

## Command reference (short form)

All CLI commands accept `--json` for machine-readable output and
`--state-dir DIR` (default: repository root, file `ingest_state.sqlite3`).
Keep private files outside your checkout when possible. Git ignores the
example paths below at the repository root. This does not untrack files
already committed.

```bash
# Scan a folder, write a plan, stage a preview, apply to D1
python3 scripts/library_cli.py bootstrap --raw-dir ./raw --stage-dir ./canonical --plan plan.json
python3 scripts/library_cli.py bootstrap --raw-dir ./raw --stage-dir ./canonical --plan plan.json --stage
python3 scripts/library_cli.py bootstrap --raw-dir ./raw --stage-dir ./canonical --plan plan.json --apply --db library --remote

# Review a delta against D1 before applying it. Check the printed target.
python3 scripts/library_cli.py ingest --source ./canonical --out-dir ./out --db library --remote --r2-spillover --dry-run
python3 scripts/library_cli.py ingest --source ./canonical --out-dir ./out --db library --remote --r2-spillover

# Preview rollback SQL. Supply --body-file with the selected text to rebuild search.
python3 scripts/library_cli.py rollback --work my-novel --chapter 003-the-gate --version 1 --out-dir ./out

# Local target (SQLite + media/ with .meta/ sidecars, no Wrangler needed)
# --data-dir DIR uses <DIR>/serialstead.sqlite3 and <DIR>/media
python3 scripts/library_cli.py bootstrap --raw-dir ./raw --stage-dir ./canonical --plan plan.json --apply --data-dir ./data
python3 scripts/library_cli.py ingest --source ./canonical --out-dir ./out --data-dir ./data --r2-spillover
python3 scripts/library_cli.py rollback --work my-novel --chapter 003-the-gate --version 1 --out-dir ./out --data-dir ./data --apply
# Or pass --sqlite PATH and --media-dir DIR separately.
# WAL-safe local backup/restore (verify SHA-256 manifest; --force overwrites a non-empty target)
# Stop any local server or other writers before local-restore.
python3 scripts/library_cli.py export --mode local-backup --data-dir ./data --out-dir ./backup
python3 scripts/library_cli.py export --mode local-restore --from-dir ./backup --data-dir ./restored-data

# Backup / restore (add Access credentials, e.g. --access-jwt, as needed)
python3 scripts/library_cli.py export --mode api --base-url https://lib.example.com --out-dir ./backup

# Local checks
npm test          # worker (Miniflare) + Python tests
npm run check:ui  # verify public/ matches UI sources
```

### Import safety in 1.0.1

- Use a distinct `--state-dir` per database, bucket and local/remote environment.
  Use the same `--config` and state directory for each run against that target.
  Restart pre-upgrade interrupted bootstraps without `--resume` if their
  checkpoints lack file hashes. Review the target and plan first.
- Use `--r2-spillover` on bootstrap and ingest for oversized chapters. New
  versions use content-addressed keys. To audit older versions against a
  backup, see [backup and recovery](docs/GETTING_STARTED.md#9-backup-and-recovery).
- Preview `--prune` with `--dry-run`. Pruning only archives chapters last
  imported from that folder whose content still matches the import. Old
  state without ownership information is excluded. Empty scans require
  `--allow-empty-prune` as well as `--prune`.
- If both the source and the browser changed a chapter, importing the changed
  file appends a revision. Review changes before applying them.

## Responsible use

Serialstead stores text you choose to import. Respect copyright, site terms,
and local law when archiving anything; see
[docs/RESPONSIBLE_USE.md](docs/RESPONSIBLE_USE.md).

## License and content

Copyright © 2026 Weijie Ou and contributors.

Serialstead is licensed under the GNU Affero General Public
License v3.0 (AGPL-3.0). See [LICENSE](LICENSE) for details.

Imported novels, articles, and notes remain your own content and are not
covered by the code license. The project provides no public sharing or
licensing mechanism for that content and no way to expose it beyond the
Cloudflare Access policy you configure. You are responsible for having the
right to store and read everything you import.

## Public demo

See the [read-only demo setup](demo/README.md) for local preview, GitHub deployment and sample novel sources.

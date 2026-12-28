# Getting started

Serialstead is a private archive for web-native serials: a Cloudflare Worker
serving a local-first PWA, backed by D1 and R2, with a local CLI that
ingests plain-text sources and Cloudflare Access gating every request.

This guide takes a fresh clone to a deployed, Access-gated instance.

## Prerequisites

- Node.js 24 and npm
- Python 3.12 (standard library only; no pip installs)
- A Cloudflare account with a zone on it and Zero Trust enabled
- `npx wrangler login` once for locally run Wrangler commands

## 1. Clone and install

```bash
git clone <your-repo-url> serialstead
cd serialstead
npm ci
```

## 2. Create the D1 database

The database name must be `library`: `wrangler.jsonc` (`database_name:
"library"`) and the npm scripts (`db:schema:local`, `deploy`) hardcode it.

```bash
npx wrangler d1 create library
# Copy the printed database_id — it becomes DATABASE_ID.
```

Do not apply the remote schema yet: the committed `wrangler.jsonc` holds the
all-zero placeholder `database_id` until the deploy config is rendered in
step 7. The deploy workflow and `npm run deploy` both apply the D1 migrations
before deploying (idempotently), so the schema is created during step 8. To
apply it earlier from your machine, first render the config in step 7, then
run:

```bash
npx wrangler d1 migrations apply library --remote --config wrangler.deploy.jsonc
```

## 3. Private R2 bucket

The deploy workflow requires an R2 binding even if your text fits in D1.
R2 stores covers, inline media, and oversized chapter bodies. Create a private bucket (any lowercase name, 3–63 characters) and
record its name as `R2_BUCKET_NAME`:

```bash
npx wrangler r2 bucket create example-media-bucket
```

Do not enable the `r2.dev` public hostname or add a public custom domain; media
is served through the Access-gated `GET /api/media/:key` route. The deploy
workflow's preflight checks that `R2_BUCKET_NAME` is set, so give the variable a
value even if you leave the bucket unused.

## 4. Configure Cloudflare Access

Create the Access application and policy that will protect `DEPLOY_HOSTNAME`
following [docs/CLOUDFLARE_ACCESS.md](CLOUDFLARE_ACCESS.md). You need two values
from it: your Zero Trust team host (`<team>.cloudflareaccess.com`, bare host) and
the application's 64-character hex Audience tag.

## 5. Set repository variables and secrets

In the repository: **Settings → Secrets and variables → Actions**.

Variables:

| Variable | Value |
| --- | --- |
| `ACCESS_TEAM_DOMAIN` | `<team>.cloudflareaccess.com` (bare host, no scheme or path) |
| `ACCESS_AUD` | 64-character hex Application Audience tag |
| `DATABASE_ID` | UUID printed by `wrangler d1 create library` |
| `R2_BUCKET_NAME` | bucket name from step 3 |
| `WORKER_NAME` | Worker to create or update, e.g. `serialstead-personal` |
| `DEPLOY_HOSTNAME` | bare custom hostname, e.g. `library.example.com` (no scheme or path) |

Secrets:

- `CLOUDFLARE_API_TOKEN` — API token with Workers Scripts:Edit, D1:Edit,
  Workers R2 Storage:Edit, and Zone:Read permissions.
- `CLOUDFLARE_ACCOUNT_ID` — your Cloudflare account id (the workflow falls back
  to `R2_ACCOUNT_ID` when this is absent).
- `CLI_TOKEN` — optional shared secret for CLI/API automation. It is a bearer
  secret, never a variable: the workflow uploads it with `wrangler secret put`
  after deploying. For a deployed Worker outside CI, run
  `npx wrangler secret put CLI_TOKEN --config wrangler.deploy.jsonc` after deploying the intended profile.

## 6. Local development

```bash
cp .dev.vars.example .dev.vars
# Keep DEV_BYPASS_ACCESS=true and ACCESS_TEAM_DOMAIN/ACCESS_AUD empty for local browsing.
npm run db:schema:local
npm run dev                 # http://localhost:8787
```

`DEV_BYPASS_ACCESS` is honored only when `ACCESS_TEAM_DOMAIN` is empty and must
stay `"false"` on deployed Workers. `npm run dev` rebuilds the UI and starts
`wrangler dev`.

## 7. Render the deploy config locally

The committed `wrangler.jsonc` holds placeholders; `scripts/deploy_config.py`
substitutes the Worker name, binding ids and route. Provide the six deploy values either
as environment variables or in a gitignored `.deploy.vars` (environment wins):

```bash
cp .deploy.vars.example .deploy.vars   # fill in the six values
# or: export ACCESS_TEAM_DOMAIN=... ACCESS_AUD=... DATABASE_ID=... \
#            R2_BUCKET_NAME=... DEPLOY_HOSTNAME=... WORKER_NAME=...
npm run config:check
npm run config:render                  # writes gitignored wrangler.deploy.jsonc
```

The committed `wrangler.jsonc` is never edited by the render step. For
multiple local profiles, put the values in `.deploy.vars.<env>` (gitignored)
and run commands with `DEPLOY_ENV=<env>`, e.g.
`DEPLOY_ENV=work npm run deploy`. Optional `APP_NAME`, `APP_SHORT_NAME`, and
`DEV_BYPASS_ACCESS=false` keys are also accepted and rendered into the config.

### Multiple instances in one Cloudflare account

Every deploy requires an explicit `WORKER_NAME`. To update the original Worker,
set `WORKER_NAME=serialstead` locally and set the GitHub Actions repository
variable `WORKER_NAME` to `serialstead` for deploys and backups. Choosing a
name already in use updates that Worker, even if the hostname differs.

Copy `.deploy.vars.example` to each profile and fill in all six values.
Use 1–63 lowercase letters, digits or hyphens, starting and ending with a
letter or digit. Give each instance its own hostname, Access application
and audience, D1 database and R2 bucket to keep its data separate.

| Profile | Worker name | Deploy command |
| --- | --- | --- |
| `.deploy.vars.personal` | `serialstead-personal` | `DEPLOY_ENV=personal npm run deploy` |
| `.deploy.vars.family` | `serialstead-family` | `DEPLOY_ENV=family npm run deploy` |

Unset exported deploy variables before switching profiles because they override
the file. Run deploys one at a time per checkout since they share
`wrangler.deploy.jsonc`. Check the target with `DEPLOY_ENV=personal npm run config:check`.

## 8. Deploy

Deploy one of three ways:

- **Push to `main`** — `.github/workflows/deploy.yml` runs automatically for
  changes under `src/`, `public/`, `migrations/`, config, and package files.
- **Manual workflow** — Actions → **deploy** → *Run workflow*, or
  `gh workflow run deploy.yml`.
- **From your machine** — after rendering the config:

  ```bash
  npm run deploy
  ```

  `npm run deploy` renders the deploy config, applies D1 migrations, and runs
  `wrangler deploy` with the Access values as `--var` arguments.

The workflow preflight skips (with a warning) when `CLOUDFLARE_API_TOKEN` is
missing and fails when any required variable is absent. It then runs
`npm run check:ui`, `npx tsc --noEmit`, and `npm test`, applies D1 migrations,
deploys, uploads `CLI_TOKEN` if set, and verifies that the Access gate intercepts
requests. Open `https://<DEPLOY_HOSTNAME>` after it finishes.

To import content, see the CLI and `bootstrap` walkthrough in the
[README](../README.md). The iOS runbook is in [docs/IOS_SETUP.md](IOS_SETUP.md)
and the sync design in [docs/SYNC.md](SYNC.md).

## 9. Backup and recovery

Set the repository secret `BACKUP_PASSPHRASE` and keep a separate secure copy.
Losing the passphrase makes encrypted backups unreadable. The daily **backup**
workflow uses the deployment settings above. For whole-bucket backups, also
set `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` with bucket
read access. Without listing credentials the combined job falls back to keys
discovered in the D1 dump. This may omit unreferenced files and media linked
only inside R2 bodies. R2-only runs need listing credentials.

Run **backup** manually in **both** mode before importing a real library.
Schedule it during a quiet period. Search is temporarily unavailable while the
helper exports D1. If rebuilding search was interrupted, run the generated
`rebuild-fts.sql` against the affected database with the original config.
An export reporting partial results (exit code 2) needs investigation.

Download the encrypted artifact before the 30-day retention period ends.
Extract the artifact ZIP in a private directory outside Git and compare the
encrypted file's SHA-256 with the workflow log. In Bash, replace the filename
with your download and enter the saved passphrase at the prompt.

```bash
umask 077
openssl enc -d -aes-256-cbc -pbkdf2 -iter 210000 \
  -in backup-TIMESTAMP.tar.gz.enc -out backup.tar.gz
tar -xzf backup.tar.gz
```

From the timestamped directory, audit the R2 files against both the manifest
and the D1 version hashes. Set `REPO` to your checkout's absolute path.

```bash
python3 "$REPO/scripts/library_cli.py" export --mode r2-verify \
  --out-dir r2 --export-file d1-export.sql --json
```

This read-only check reports shared keys and mismatched version IDs. Earlier
imports could overwrite a shared object's bytes. Recover missing revisions
from older backups or original files. Keep the original dump and follow the
included `RESTORE.md` to test recovery with an empty database, a separate
bucket and a dedicated Wrangler config. Verify history and reading state
before switching your instance to the restored storage.

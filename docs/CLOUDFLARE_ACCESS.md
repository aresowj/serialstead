# Cloudflare Access setup (exact steps)

This Worker is only as private as the Access application in front of it. The
Worker also verifies the JWT, but Access is the edge gate that must be right.

## 1. Create the application

1. Go to **Cloudflare dashboard → Zero Trust → Access → Applications**.
2. **Add an application → Self-hosted**.
3. Application name: `Serialstead`.
4. Session duration: e.g. 24 hours (or 1 week for a personal reader).
5. Application domain:
   - Subdomain: the label you will use (e.g. `library`)
   - Domain: your zone (e.g. `example.com`)
   - This produces `library.example.com`.
6. Add a policy:
   - Action: **Allow**
   - Include: **Emails** → your email address(es), or a group.
   - Optional: require a **Login method** such as One-time PIN, Google, or
     GitHub. Keep MFA on your identity provider.
7. Save.

## 2. Collect two values (neither is your custom domain)

The custom hostname belongs in `routes`, **not** in the Access variables. It
comes from the `DEPLOY_HOSTNAME` deploy input and is rendered into
`routes[0].pattern` at deploy time; nothing hand-edits `wrangler.jsonc` for it.

- **Team domain** — Zero Trust dashboard → Settings → Custom Pages, or the team
  selector at the top of the dashboard. Format `<team-name>.cloudflareaccess.com`.
  The Worker builds `https://<team>/cdn-cgi/access/certs` from it, so it must be
  a bare host: no `https://`, no path, no trailing slash.
- **Application Audience (AUD) Tag** — your Access application's Overview page.
  64 hex characters. This is per-application, not per-team or per-account.

These are not written into the committed `wrangler.jsonc`; they are passed to
`wrangler deploy` with `--var` (locally and in CI):

```bash
export ACCESS_TEAM_DOMAIN=myteam.cloudflareaccess.com   # NOT your deploy hostname
export ACCESS_AUD=0123...your-64-char-aud...            # NOT the zone/account id
export WORKER_NAME=serialstead-personal              # existing names update that Worker
export DEPLOY_HOSTNAME=library.example.com              # bare host: no scheme, no path, no trailing slash
npm run deploy
```

Instead of exporting them, a gitignored `.deploy.vars` can hold the six deploy
values (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `DATABASE_ID`, `R2_BUCKET_NAME`,
`WORKER_NAME`, `DEPLOY_HOSTNAME`); a non-empty environment variable wins over `.deploy.vars`.

Sanity check before deploying:

```bash
# Should return 200 with a {"keys": [...]} body once the team name is right.
curl -sI "https://$ACCESS_TEAM_DOMAIN/cdn-cgi/access/certs" | head -1

# Should print the resolved bindings (D1, R2, vars) and the route.
npm run config:render
npx wrangler deploy --config wrangler.deploy.jsonc --dry-run \
  --var "ACCESS_TEAM_DOMAIN:$ACCESS_TEAM_DOMAIN" \
  --var "ACCESS_AUD:$ACCESS_AUD" | grep -iE "routes|env\."
```

## 2b. Alternative: one-click Worker-level Access

Instead of a self-hosted hostname app you can use **Workers & Pages → your
Worker → Access → Protect this Worker behind Access → All traffic**. It attaches
the policy to the Worker, so `library.example.com`, any future custom domain, and
preview URLs are all covered without keeping a destination list in sync.

Two caveats:

- Choose **All traffic**, not *Previews only*, or production stays public.
- You still need `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` from the application that
  the button creates. The Worker verifies the JWT itself and fails closed
  (`Access is not configured`) when they are empty.

Hostname-level apps take precedence over Worker-level and account-level rules,
so you can start with the one-click option and add a narrow hostname app later.

## 3. Attach the Worker to the same hostname

`wrangler.jsonc` sets `workers_dev: false` and routes the placeholder
`library.example.com`; `scripts/deploy_config.py` substitutes your
`DEPLOY_HOSTNAME` for it in the rendered config at deploy time. Because the
zone is yours, `custom_domain: true` lets Wrangler create the DNS record and
certificate:

```jsonc
"routes": [
  // Placeholder — scripts/deploy_config.py substitutes DEPLOY_HOSTNAME here.
  { "pattern": "library.example.com", "custom_domain": true }
]
```

The Access application's domain must be exactly this host — your
`DEPLOY_HOSTNAME` (or `<DEPLOY_HOSTNAME>/*`). Deploy and open
`https://<DEPLOY_HOSTNAME>`. You should be redirected to Access, then land in
the library.

## 4. Verify the Worker-side checks

The Worker fetches `https://<team>/cdn-cgi/access/certs` and verifies:

- RS256 signature with the `kid` from the token header
- `iss` exactly `https://<team>` (no lookalike host suffixes)
- `aud` contains your AUD tag
- `exp` / `nbf` / `iat` with 60 seconds of clock skew

If you see 401/403:

- `ACCESS_TEAM_DOMAIN` must be a host, not a URL with a path.
- `ACCESS_AUD` is the application AUD, not the team or account ID.
- The browser must be signed in to the same Access application. Try an
  incognito window and complete the Access login.
- `DEV_BYPASS_ACCESS` must be `false` on deployed Workers.

## 5. Service tokens (optional, for scripts)

For unattended API access:

1. Zero Trust → Access → Service Auth → **Create service token**.
2. Add a policy to the application: Action **Service Auth**, Include
   **Service Token** → your token.
3. For service tokens, send `CF-Access-Client-Id` / `CF-Access-Client-Secret`
   headers to the protected hostname. Cloudflare validates the token at the
   edge and injects `Cf-Access-Jwt-Assertion` before the request reaches the
   Worker, which verifies it like any other Access JWT.

For the Python exporter, supplying a `Cf-Access-Jwt-Assertion` (from a browser
session) is the simplest path:

```bash
python3 scripts/library_cli.py export --mode api \
  --base-url https://library.example.com \
  --access-jwt "$(pbpaste)" \
  --out-dir ./backup
```

Never put Access tokens or service secrets in the repository.

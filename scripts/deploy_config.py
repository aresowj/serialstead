#!/usr/bin/env python3
"""Render a deployable Wrangler config from `wrangler.jsonc` + environment.

Wrangler accepts ordinary variables on the command line (`--var`), but it has
**no flag** for binding identifiers or route patterns: `database_id`,
`bucket_name`, and `routes[0].pattern` can only come from the config file. The
committed `wrangler.jsonc` therefore holds placeholders, and this substitutes
the real values:

    WORKER_NAME     -> name
    DATABASE_ID     -> d1_databases[0].database_id
    R2_BUCKET_NAME  -> r2_buckets[0].bucket_name
    DEPLOY_HOSTNAME -> routes[0].pattern

It also validates the two Access values that are passed via `--var`, so one
script gates every deploy input (six required keys, plus optional APP_NAME,
APP_SHORT_NAME, and DEV_BYPASS_ACCESS which must stay false), and it refuses to
emit a config that must not ship (`DEV_BYPASS_ACCESS` on, or a `CLI_TOKEN`
written into the file).

Deploy inputs come from the environment or from a gitignored `.deploy.vars`
file in the repo root (`KEY=VALUE` lines, `#` comments and blank lines
skipped): a non-empty environment variable wins over `.deploy.vars`, which
wins over the committed placeholders. Only the allowed keys are accepted in the
file. Set `DEPLOY_VARS_FILE` to read a different file instead of
`<root>/.deploy.vars`, or set `DEPLOY_ENV=<name>` to read
`<root>/.deploy.vars.<name>`; an empty `DEPLOY_VARS_FILE` disables the file
(tests use this to stay isolated from a developer's file).

Output defaults to `wrangler.deploy.jsonc` in the repo root, which is gitignored.
It has to live there: Wrangler resolves `main` and `assets.directory` relative to
the config file's directory.

Usage:
    WORKER_NAME=... DATABASE_ID=... R2_BUCKET_NAME=... DEPLOY_HOSTNAME=... ACCESS_AUD=... ACCESS_TEAM_DOMAIN=... \\
        python3 scripts/deploy_config.py

    # or copy .deploy.vars.example to .deploy.vars and fill it in

    python3 scripts/deploy_config.py --check    # validate, write nothing

`npm run deploy` additionally passes `--access-exports` so the merged Access
values (environment wins over `.deploy.vars`) are exported into its shell and
forwarded to `wrangler deploy --var`; the export lines are the only stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = ROOT / "wrangler.jsonc"
DEFAULT_OUT = ROOT / "wrangler.deploy.jsonc"

# Must match the values committed in wrangler.jsonc.
DATABASE_PLACEHOLDER = "00000000-0000-0000-0000-000000000000"
BUCKET_PLACEHOLDER = "placeholder-media-bucket"
ROUTE_PLACEHOLDER = "library.example.com"

REQUIRED = ("WORKER_NAME", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "DATABASE_ID", "R2_BUCKET_NAME", "DEPLOY_HOSTNAME")
OPTIONAL = ("APP_NAME", "APP_SHORT_NAME", "DEV_BYPASS_ACCESS")
ALLOWED = REQUIRED + OPTIONAL

_HEX64 = re.compile(r"^[0-9a-fA-F]{64}$")
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_HOST = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", re.IGNORECASE)
_BUCKET = re.compile(r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$")

# The committed config must contain this exact line; anything else means someone
# enabled the dev bypass.
DEV_BYPASS_LINE = '"DEV_BYPASS_ACCESS": "false"'


class DeployConfigError(RuntimeError):
    pass


def _host_error(host: str) -> str | None:
    """Return an error message for an invalid DEPLOY_HOSTNAME, or None."""
    if host.startswith(("http://", "https://", "//")) or "/" in host:
        return f"DEPLOY_HOSTNAME must be a bare host (no scheme, no path, no trailing slash), got {host!r}"
    if not _HOST.match(host):
        return f"DEPLOY_HOSTNAME does not look like a hostname: {host!r}"
    if host.lower() == ROUTE_PLACEHOLDER.lower():
        return (
            f"DEPLOY_HOSTNAME must not be the committed route placeholder "
            f"{ROUTE_PLACEHOLDER!r}; set your real custom domain"
        )
    if host.lower().endswith(".workers.dev"):
        return (
            f"DEPLOY_HOSTNAME must not be a *.workers.dev host ({host!r}); "
            "it can never be a custom domain on the deploying account"
        )
    return None


def load_inputs(environ, root) -> dict:
    """Merge deploy inputs from `<root>/.deploy.vars` and the environment.

    The file (when present) holds `KEY=VALUE` lines; `#` comments and blank
    lines are skipped, the value is the raw text after the first `=`, trimmed,
    with no quote semantics. A non-empty value in `environ` then wins per key.
    Only the keys in `ALLOWED` are accepted; `CLI_TOKEN` is refused outright
    because it is a Cloudflare secret (see `render`) and a var would shadow it.
    A missing file is fine. `DEPLOY_VARS_FILE` overrides the file path
    (empty = no file). Otherwise `DEPLOY_ENV=<name>` selects
    `.deploy.vars.<name>`, keeping tests isolated from a developer's file.
    """
    env = environ or {}
    values: dict[str, str] = {}
    path: Path | None = Path(root) / ".deploy.vars"
    if "DEPLOY_VARS_FILE" in env:
        override = str(env["DEPLOY_VARS_FILE"]).strip()
        path = Path(override).expanduser() if override else None
    else:
        env_name = str(env.get("DEPLOY_ENV") or "").strip()
        if env_name:
            if not re.fullmatch(r"[A-Za-z0-9_-]+", env_name):
                raise DeployConfigError(
                    f"DEPLOY_ENV must contain only letters, digits, '_' or '-', got {env_name!r}"
                )
            path = Path(root) / f".deploy.vars.{env_name}"
    if path is not None and path.exists():
        for lineno, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if "=" not in line:
                raise DeployConfigError(f".deploy.vars line {lineno} is not KEY=VALUE: {raw_line!r}")
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if key == "CLI_TOKEN":
                raise DeployConfigError(
                    "CLI_TOKEN in .deploy.vars. It is a bearer secret and must be "
                    "set with `wrangler secret put CLI_TOKEN`, not as a var: an "
                    "empty var shadows the secret and silently disables token auth."
                )
            if key not in ALLOWED:
                raise DeployConfigError(
                    f"unknown key {key!r} in .deploy.vars; "
                    f"allowed keys are: {', '.join(ALLOWED)}"
                )
            values[key] = value
    for key in ALLOWED:
        raw = environ.get(key) if environ is not None else None
        if raw is not None and str(raw).strip():
            values[key] = str(raw).strip()
    return values


def validate_ids(env: dict) -> dict:
    """Validate only the binding ids (needed by the CLI for remote commands)."""
    missing = [name for name in ("DATABASE_ID", "R2_BUCKET_NAME") if not (env.get(name) or "").strip()]
    if missing:
        raise DeployConfigError("missing environment variable(s): " + ", ".join(missing))
    database_id = env["DATABASE_ID"].strip()
    bucket = env["R2_BUCKET_NAME"].strip()
    errors: list[str] = []
    if not _UUID.match(database_id) or database_id == DATABASE_PLACEHOLDER:
        errors.append(f"DATABASE_ID must be the D1 database UUID, got {database_id!r}")
    if not _BUCKET.match(bucket) or bucket == BUCKET_PLACEHOLDER:
        errors.append(
            f"R2_BUCKET_NAME must be a bucket name (3-63 chars, a-z 0-9 -), got {bucket!r}"
        )
    if errors:
        raise DeployConfigError("\n".join(errors))
    return {"database_id": database_id, "bucket": bucket}


def validate(env: dict) -> dict:
    """Check every deploy input and return the normalised values."""
    missing = [name for name in REQUIRED if not (env.get(name) or "").strip()]
    if missing:
        raise DeployConfigError(
            "missing environment variable(s): " + ", ".join(missing)
        )

    team = env["ACCESS_TEAM_DOMAIN"].strip()
    aud = env["ACCESS_AUD"].strip()
    database_id = env["DATABASE_ID"].strip()
    bucket = env["R2_BUCKET_NAME"].strip()
    host = env["DEPLOY_HOSTNAME"].strip()
    errors: list[str] = []

    if team.startswith(("http://", "https://", "//")) or "/" in team:
        errors.append(f"ACCESS_TEAM_DOMAIN must be a bare host (no scheme, no path), got {team!r}")
    elif not _HOST.match(team):
        errors.append(f"ACCESS_TEAM_DOMAIN does not look like a hostname: {team!r}")
    elif not team.endswith(".cloudflareaccess.com"):
        errors.append(
            f"ACCESS_TEAM_DOMAIN is {team!r}; Zero Trust team domains end in .cloudflareaccess.com"
        )

    if not _HEX64.match(aud):
        errors.append(f"ACCESS_AUD must be the 64-character hex Application Audience tag, got {len(aud)} chars")

    if not _UUID.match(database_id) or database_id == DATABASE_PLACEHOLDER:
        errors.append(f"DATABASE_ID must be the D1 database UUID, got {database_id!r}")

    if not _BUCKET.match(bucket) or bucket == BUCKET_PLACEHOLDER:
        errors.append(
            f"R2_BUCKET_NAME must be a bucket name (3-63 chars, a-z 0-9 -), got {bucket!r}"
        )

    host_error = _host_error(host)
    if host_error:
        errors.append(host_error)

    worker = env["WORKER_NAME"].strip()
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", worker):
        errors.append("WORKER_NAME must be 1-63 lowercase letters, digits or hyphens, with no leading or trailing hyphen")

    result = {
        "worker": worker,
        "team": team,
        "aud": aud,
        "database_id": database_id,
        "bucket": bucket,
        "host": host,
    }
    for key, out_key in (("APP_NAME", "app_name"), ("APP_SHORT_NAME", "app_short_name")):
        raw = env.get(key)
        if raw is None:
            continue
        value = str(raw).strip()
        if not value:
            errors.append(f"{key} must not be empty")
        elif len(value) > 120 or any(ord(ch) < 32 for ch in value):
            errors.append(f"{key} must be a single line of at most 120 printable characters")
        else:
            result[out_key] = value

    bypass = env.get("DEV_BYPASS_ACCESS")
    if bypass is not None and str(bypass).strip().lower() != "false":
        errors.append(
            f'DEV_BYPASS_ACCESS must be "false" for a deploy; got {str(bypass)!r}'
        )

    if errors:
        raise DeployConfigError("\n".join(errors))

    return result


def render_ids(src: Path = DEFAULT_SRC, env: dict | None = None) -> str:
    """Substitute only the binding ids — no Access values required.

    Local CLI commands (`bootstrap --apply --remote`) need a config with the real
    `database_id`; they do not care about Access, so demanding AUD/team here would
    force people to export values they never use. `DEPLOY_HOSTNAME` is likewise
    never required here (D1/R2 CLI commands ignore routes), but when it is
    provided the route placeholder is substituted too.
    """
    env = os.environ if env is None else env
    values = validate_ids(env)
    pairs = [
        (DATABASE_PLACEHOLDER, values["database_id"]),
        (BUCKET_PLACEHOLDER, values["bucket"]),
    ]
    host = (env.get("DEPLOY_HOSTNAME") or "").strip()
    if host:
        host_error = _host_error(host)
        if host_error:
            raise DeployConfigError(host_error)
        pairs.append((ROUTE_PLACEHOLDER, host))
    text = src.read_text(encoding="utf-8")
    return _substitute(src, text, pairs)


def render(src: Path = DEFAULT_SRC, env: dict | None = None) -> str:
    """Return the deployable config text, with placeholders substituted."""
    values = validate(os.environ if env is None else env)
    text = src.read_text(encoding="utf-8")

    if DEV_BYPASS_LINE not in text:
        raise DeployConfigError(
            f"{src.name} no longer contains {DEV_BYPASS_LINE}. "
            "If you changed that line on purpose, update scripts/deploy_config.py; "
            "otherwise this is a config that must not be deployed."
        )

    # CLI_TOKEN must be a Cloudflare secret, never a var. An empty var deploys a
    # plain-text binding that shadows the secret, so the Worker reads "" and
    # token auth is silently dead. Match an actual key (a comment may mention it).
    if re.search(r'(?m)^\s*"CLI_TOKEN"\s*:', text):
        raise DeployConfigError(
            "CLI_TOKEN appears in the config. It is a bearer secret and must be "
            "set with `wrangler secret put CLI_TOKEN`, not as a var: an empty var "
            "shadows the secret and silently disables token auth."
        )

    text = _substitute_var(src, text, "name", values["worker"])
    return _substitute_var(
        src,
        _substitute_var(
            src,
            _substitute(
                src,
                text,
                [
                    (DATABASE_PLACEHOLDER, values["database_id"]),
                    (BUCKET_PLACEHOLDER, values["bucket"]),
                    (ROUTE_PLACEHOLDER, values["host"]),
                ],
            ),
            "APP_NAME",
            values.get("app_name"),
        ),
        "APP_SHORT_NAME",
        values.get("app_short_name"),
    )


def _substitute_var(src: Path, text: str, name: str, value: str | None) -> str:
    """Replace the quoted value of a unique config key, when provided."""
    if value is None:
        return text
    pattern = rf'(?m)^([ \t]*"{re.escape(name)}"[ \t]*:[ \t]*)"(?:[^"\\]|\\.)*"'
    matches = list(re.finditer(pattern, text))
    if len(matches) != 1:
        raise DeployConfigError(
            f"{src.name} must contain exactly one {name} var, found {len(matches)}"
        )
    encoded = json.dumps(value, ensure_ascii=False)
    return re.sub(pattern, lambda m: m.group(1) + encoded, text, count=1)


def _substitute(src: Path, text: str, pairs: list[tuple[str, str]]) -> str:
    # Check the SOURCE, before any replacement: each placeholder must occur
    # exactly once there. Searching the rendered text instead would reject a
    # legitimate value that merely contains a placeholder as a substring
    # (e.g. the host `library.example.company`).
    bad = [placeholder for placeholder, _value in pairs if text.count(placeholder) != 1]
    if bad:
        raise DeployConfigError(
            f"{src.name} is missing or repeats the placeholders "
            f"({', '.join(bad)}); each must appear exactly once in the committed file."
        )

    for placeholder, value in pairs:
        text = text.replace(placeholder, value, 1)

    return text


def access_exports(values: dict) -> str:
    """Shell `export` lines for the validated (merged) Access values.

    `npm run deploy` captures these into a variable, `eval`s them, and only
    then expands `${ACCESS_TEAM_DOMAIN}` / `${ACCESS_AUD}` for `wrangler
    deploy --var`, so Access values that exist only in `.deploy.vars` reach
    Wrangler instead of expanding to empty strings in the parent shell.
    Values are already validated (host / 64-hex), and `shlex.quote` keeps
    the output safe to `eval` regardless.
    """
    return "\n".join(
        [
            f"export ACCESS_TEAM_DOMAIN={shlex.quote(values['team'])}",
            f"export ACCESS_AUD={shlex.quote(values['aud'])}",
        ]
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--src", default=str(DEFAULT_SRC), help="wrangler.jsonc to read")
    parser.add_argument("--out", default=str(DEFAULT_OUT), help="generated config to write")
    parser.add_argument("--check", action="store_true", help="validate only; write nothing")
    parser.add_argument(
        "--ids-only",
        action="store_true",
        help="render only the binding ids (DATABASE_ID, R2_BUCKET_NAME, plus DEPLOY_HOSTNAME when set); no Access values needed",
    )
    parser.add_argument(
        "--access-exports",
        action="store_true",
        help="also print shell exports for the merged ACCESS_TEAM_DOMAIN/ACCESS_AUD values "
        "to stdout (the summary goes to stderr, so the output is safe to capture and eval); "
        "used by `npm run deploy` to forward file-only Access values to Wrangler",
    )
    args = parser.parse_args(argv)
    if args.ids_only and args.access_exports:
        parser.error("--access-exports cannot be combined with --ids-only (ids-only needs no Access values)")

    try:
        env = load_inputs(os.environ, ROOT)
        text = (render_ids if args.ids_only else render)(Path(args.src), env)
    except DeployConfigError as exc:
        for line in str(exc).splitlines():
            print(f"error: {line}", file=sys.stderr)
        return 2 if "missing environment variable" in str(exc) else 1

    values = validate_ids(env) if args.ids_only else validate(env)
    # In --access-exports mode stdout carries ONLY the export lines (they are
    # captured and eval'd by the caller); human-readable output goes to stderr.
    summary = sys.stderr if args.access_exports else sys.stdout
    if args.check:
        print("deploy inputs OK (nothing written)", file=summary)
    else:
        out = Path(args.out)
        out.write_text(text, encoding="utf-8")
        print(f"wrote {out}", file=summary)

    print(f"  d1:    {values['database_id']}", file=summary)
    print(f"  r2:    {values['bucket']}", file=summary)
    if not args.ids_only:
        print(f"  worker: {values['worker']}", file=summary)
        print(f"  team:  {values['team']}", file=summary)
        print(f"  aud:   {values['aud'][:12]}…", file=summary)
        print(f"  host:  {values['host']}", file=summary)
    if args.access_exports:
        print(access_exports(values))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

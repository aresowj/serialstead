"""Subprocess wrappers around `wrangler d1 execute` and `wrangler r2 object put`.

Everything goes through the official CLI so credentials never touch this
codebase. Commands can be stubbed in tests by injecting a runner.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional, Sequence, Tuple

from .util import CliError

# A runner takes (args, cwd) and returns (returncode, stdout, stderr).
Runner = Callable[[Sequence[str], Optional[Path]], Tuple[int, str, str]]


def default_runner(args: Sequence[str], cwd: Path | None = None) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            list(args),
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            # Wrangler always emits UTF-8 (progress spinners, box drawing). On
            # Windows the default text mode decodes with the ANSI code page
            # (cp1252/cp936), which raises UnicodeDecodeError on those bytes.
            encoding="utf-8",
            errors="replace",
            timeout=600,
        )
    except FileNotFoundError as exc:
        raise CliError(
            f"Command not found: {args[0]}",
            hint="Install wrangler (`npm install`) or pass --wrangler-bin.",
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise CliError(f"Command timed out after 600s: {' '.join(args)}") from exc
    return proc.returncode, proc.stdout, proc.stderr


# The committed wrangler.jsonc keeps binding placeholders; the real ids come
# from the environment at deploy time (scripts/deploy_config.py). Treat the
# placeholder as "not configured" so the CLI asks for a real bucket instead of
# trying to read one that cannot exist.
_BUCKET_PLACEHOLDER = "placeholder-media-bucket"


def _load_jsonc(path: Path) -> dict | None:
    """Parse a JSONC config (strip // and /* */ comments); None if unreadable."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    # Preserve quoted URLs and literal comment markers inside string values.
    string = r'"(?:\\.|[^"\\])*"'
    stripped = re.sub(string + r'|//[^\n]*|/\*.*?\*/',
                      lambda m: m[0] if m[0].startswith('"') else " ", text, flags=re.S)
    stripped = re.sub(string + r'|,(?=\s*[\]}])',
                      lambda m: m[0] if m[0] != "," else "", stripped)
    try:
        data = json.loads(stripped)
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def _rendered_config_matches(path: Path, environ: dict) -> bool:
    """True when a cached rendered config agrees with the current inputs."""
    data = _load_jsonc(path)
    if data is None:
        return False
    database_id = (environ.get("DATABASE_ID") or "").strip()
    if not database_id:
        return False
    d1 = data.get("d1_databases") or []
    if not d1 or not isinstance(d1[0], dict) or d1[0].get("database_id") != database_id:
        return False
    bucket = (environ.get("R2_BUCKET_NAME") or "").strip()
    if bucket:
        r2 = data.get("r2_buckets") or []
        if not r2 or not isinstance(r2[0], dict) or r2[0].get("bucket_name") != bucket:
            return False
    return True


def _read_bindings(config: Path) -> dict:
    if config.suffix == ".toml":
        import tomllib
        try:
            data = tomllib.loads(config.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise CliError(f"Cannot read Wrangler config {config}: {exc}") from exc
    else:
        data = _load_jsonc(config)
    if data is None:
        raise CliError(f"Cannot read Wrangler config {config}")
    return data


def configured_bucket(data: dict, bucket: str | None, binding: str = "MEDIA_BUCKET") -> str | None:
    bound = next((b.get("bucket_name") for b in data.get("r2_buckets", [])
                  if b.get("binding") == binding), None)
    if bound and bound != _BUCKET_PLACEHOLDER:
        if bucket and bucket != bound:
            raise CliError("The supplied R2 bucket differs from MEDIA_BUCKET in the selected config.")
        bucket = bound
    return bucket


def resolve_r2_bucket(
    binding: str = "MEDIA_BUCKET",
    *,
    config: Path | None = None,
    bucket: str | None = None,
    root: Path | None = None,
    environ: dict | None = None,
) -> str | None:
    """Map an R2 binding name (e.g. MEDIA_BUCKET) to its bucket_name.

    `R2_BUCKET_NAME` (the same variable CI uses) wins, then the rendered deploy
    config, then the committed config. The committed file only holds a
    placeholder, so ignoring it would make every local R2 command complain.
    """
    environ = os.environ if environ is None else environ
    from_env = (environ.get("R2_BUCKET_NAME") or "").strip()
    if not bucket and from_env != _BUCKET_PLACEHOLDER:
        bucket = from_env or None
    if config:
        return configured_bucket(_read_bindings(config), bucket, binding)
    if bucket:
        return bucket
    root = root or Path(__file__).resolve().parent.parent.parent
    for name in ("wrangler.deploy.jsonc", "wrangler.jsonc", "wrangler.json", "wrangler.toml"):
        path = root / name
        if not path.exists():
            continue
        return configured_bucket(_read_bindings(path), None, binding)
    return None


def ensure_wrangler_config(
    *,
    explicit: str | None = None,
    remote: bool = False,
    root: Path | None = None,
    environ: dict | None = None,
) -> Path | None:
    """Pick the config Wrangler should use, rendering it from the environment if needed.

    Locally the committed `wrangler.jsonc` has placeholder binding ids, so a
    remote command fails with Cloudflare's `7404 database not found`. Rather than
    making every user remember a separate step, render the deploy config on demand
    from `DATABASE_ID` / `R2_BUCKET_NAME`, and explain the problem if they are
    absent. Inputs may come from a gitignored `.deploy.vars` file in `root`
    (see `.deploy.vars.example`); a non-empty environment variable still wins.
    """
    environ = os.environ if environ is None else environ
    root = Path(root).expanduser() if root else Path(__file__).resolve().parent.parent.parent

    if explicit:
        return Path(explicit).expanduser().resolve()

    existing = (environ.get("WRANGLER_CONFIG") or "").strip()
    if existing:
        return Path(existing).expanduser().resolve()

    # Local D1/R2 emulation does not care about the ids, so leave it alone.
    if not remote:
        return None

    from deploy_config import (  # local import: scripts/ is on sys.path at runtime
        DATABASE_PLACEHOLDER,
        DeployConfigError,
        load_inputs,
        render_ids,
    )

    try:
        merged_environ = load_inputs(environ, root)
    except DeployConfigError as exc:
        raise CliError(
            "cannot read deploy inputs for remote commands: " + str(exc).splitlines()[0],
            hint=(
                "Fix .deploy.vars (see .deploy.vars.example), "
                "or set the deploy inputs in the environment."
            ),
        ) from exc

    rendered = root / "wrangler.deploy.jsonc"
    committed = root / "wrangler.jsonc"
    text = committed.read_text(encoding="utf-8") if committed.exists() else ""

    if (merged_environ.get("DATABASE_ID") or "").strip():
        try:
            text = render_ids(committed, merged_environ)
            rendered.write_text(text, encoding="utf-8")
            return rendered
        except OSError as exc:
            raise CliError(
                f"could not write {rendered.name}: {exc}",
                hint="Pass --config with a writable path, or run `npm run config:render` from a writable checkout.",
            ) from exc
        except DeployConfigError as exc:
            # Reuse a cached render only when it agrees with the current
            # database id (and bucket, when set); a stale file from another
            # project or an old id must never be returned silently.
            if rendered.exists() and _rendered_config_matches(rendered, merged_environ):
                return rendered
            raise CliError(
                "cannot render a deploy config for remote commands: " + str(exc).splitlines()[0],
                hint=(
                    "Set both DATABASE_ID and R2_BUCKET_NAME in the environment or "
                    ".deploy.vars (the values used by CI; see .deploy.vars.example), "
                    "or run `npm run config:render` once."
                ),
            ) from exc

    if rendered.exists() and not (environ.get("DEPLOY_ENV") or environ.get("DEPLOY_VARS_FILE")):
        return rendered

    if DATABASE_PLACEHOLDER in text:
        raise CliError(
            "remote commands need the real database id, but wrangler.jsonc holds a placeholder",
            hint=(
                "Wrangler reports this as `The database 00000000-0000-0000-0000-000000000000 "
                "could not be found [code: 7404]`.\n"
                "Set DATABASE_ID (and R2_BUCKET_NAME) in the environment or .deploy.vars "
                "and re-run, or run `npm run config:render`."
            ),
        )
    return None


def import_bindings(config: Path, db: str, *, remote: bool, bucket: str | None) -> tuple[str, str | None]:
    """Resolve identity and media from the same configuration passed to Wrangler."""
    data = _read_bindings(config)
    matches = [d for d in data.get("d1_databases", [])
               if db in (d.get("database_name"), d.get("binding"))]
    if len(matches) != 1:
        raise CliError(f"Expected one D1 binding for {db} in {config}")
    database_id = matches[0].get("database_id")
    if remote and (not database_id or database_id == "00000000-0000-0000-0000-000000000000"):
        raise CliError("Remote imports require a real database_id in the selected config.")
    return database_id or matches[0]["database_name"], configured_bucket(data, bucket)


def find_wrangler(explicit: str | None = None) -> str:
    if explicit:
        return explicit
    root = Path(__file__).resolve().parent.parent.parent
    # npm creates `wrangler`, `wrangler.cmd` and `wrangler.ps1` on Windows. The
    # extensionless one is a shell script that CreateProcess cannot execute, so
    # prefer the .cmd shim there.
    names = ("wrangler.cmd", "wrangler.ps1", "wrangler") if sys.platform == "win32" else ("wrangler",)
    for name in names:
        local = root / "node_modules" / ".bin" / name
        if local.exists():
            return str(local)
    found = shutil.which("wrangler")
    if found:
        return found
    raise CliError(
        "wrangler not found",
        hint="Run `npm install` in the project root, or use npx: --wrangler-bin 'npx wrangler'.",
    )


@dataclass
class Wrangler:
    bin: str
    db: str
    cwd: Path
    remote: bool = False
    runner: Runner = default_runner
    verbose: bool = False
    extra_args: tuple[str, ...] = ()
    bucket: str | None = None

    def _base(self, *args: str) -> list[str]:
        cmd = [self.bin, "d1", *args, self.db, "--yes"]
        if self.remote:
            cmd.append("--remote")
        else:
            cmd.append("--local")
        cmd.extend(self.extra_args)
        return cmd

    def execute_file(self, path: Path, *, remote: bool | None = None) -> tuple[int, str, str]:
        cmd = [self.bin, "d1", "execute", self.db, "--file", str(path), "--yes"]
        cmd.append("--remote" if (self.remote if remote is None else remote) else "--local")
        cmd.extend(self.extra_args)
        if self.verbose:
            print("+", " ".join(cmd), file=sys.stderr)
        code, out, err = self.runner(cmd, self.cwd)
        if code != 0:
            raise CliError(
                f"wrangler d1 execute failed for {path.name} (exit {code})",
                hint=(err or out).strip()[-1500:] or None,
            )
        return code, out, err

    def execute_sql(self, sql: str, *, remote: bool | None = None) -> tuple[int, str, str]:
        cmd = [self.bin, "d1", "execute", self.db, "--command", sql, "--yes"]
        cmd.append("--remote" if (self.remote if remote is None else remote) else "--local")
        cmd.extend(self.extra_args)
        if self.verbose:
            print("+", " ".join(cmd), file=sys.stderr)
        code, out, err = self.runner(cmd, self.cwd)
        if code != 0:
            raise CliError(
                f"wrangler d1 execute failed (exit {code})",
                hint=(err or out).strip()[-1500:] or None,
            )
        return code, out, err

    def query_json(self, sql: str, *, remote: bool | None = None) -> list[dict]:
        """Run a SELECT and parse wrangler's JSON output."""
        cmd = [self.bin, "d1", "execute", self.db, "--command", sql, "--json", "--yes"]
        cmd.append("--remote" if (self.remote if remote is None else remote) else "--local")
        cmd.extend(self.extra_args)
        code, out, err = self.runner(cmd, self.cwd)
        if code != 0:
            raise CliError(f"wrangler query failed (exit {code})", hint=(err or out).strip()[-1200:] or None)
        return parse_wrangler_json(out)

    def r2_put(self, bucket: str, key: str, file: Path, *, content_type: str | None = None) -> None:
        cmd = [self.bin, "r2", "object", "put", f"{bucket}/{key}", "--file", str(file)]
        cmd.append("--remote" if self.remote else "--local")
        if content_type:
            cmd.extend(["--content-type", content_type])
        cmd.extend(self.extra_args)
        if self.verbose:
            print("+", " ".join(cmd), file=sys.stderr)
        code, out, err = self.runner(cmd, self.cwd)
        if code != 0:
            raise CliError(
                f"wrangler r2 object put failed for {key} (exit {code})",
                hint=(err or out).strip()[-1200:] or None,
            )

    def r2_get(self, bucket: str, key: str, dest: Path) -> None:
        cmd = [self.bin, "r2", "object", "get", f"{bucket}/{key}", "--file", str(dest)]
        cmd.append("--remote" if self.remote else "--local")
        cmd.extend(self.extra_args)
        if self.verbose:
            print("+", " ".join(cmd), file=sys.stderr)
        code, out, err = self.runner(cmd, self.cwd)
        if code != 0:
            raise CliError(
                f"wrangler r2 object get failed for {key} (exit {code})",
                hint=(err or out).strip()[-1200:] or None,
            )

    def r2_delete(self, bucket: str, key: str) -> None:
        cmd = [self.bin, "r2", "object", "delete", f"{bucket}/{key}", "--force"]
        cmd.append("--remote" if self.remote else "--local")
        cmd.extend(self.extra_args)
        if self.verbose:
            print("+", " ".join(cmd), file=sys.stderr)
        code, out, err = self.runner(cmd, self.cwd)
        if code != 0:
            raise CliError(
                f"wrangler r2 object delete failed for {key} (exit {code})",
                hint=(err or out).strip()[-1200:] or None,
            )


def parse_wrangler_json(stdout: str) -> list[dict]:
    """wrangler emits either a bare array or a [{results, success, meta}] envelope."""
    text = stdout.strip()
    if not text:
        return []
    # Tolerate leading log lines before the JSON payload.
    start = text.find("[")
    if start > 0:
        text = text[start:]
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise CliError(f"Could not parse wrangler JSON output: {exc}", hint=stdout[:400]) from exc
    if isinstance(data, dict):
        data = [data]
    if not isinstance(data, list):
        raise CliError("Unexpected wrangler JSON shape", hint=stdout[:400])
    rows: list[dict] = []
    for entry in data:
        if isinstance(entry, dict) and isinstance(entry.get("results"), list):
            rows.extend(entry["results"])
        elif isinstance(entry, dict) and "results" not in entry:
            rows.append(entry)
        elif isinstance(entry, list):
            rows.extend(entry)
    return rows

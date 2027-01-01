"""Local SQLite + filesystem media target for the CLI (no Wrangler required).

`LocalTarget` ducks the subset of `scripts/lib/wrangler.py:Wrangler` the CLI
uses: ``execute_file``, ``execute_sql``, ``query_json`` and ``r2_put``. Media
lives under ``<media_dir>/<key>`` with JSON sidecars in
``<media_dir>/.meta/<key>.json`` so the local Node server and this CLI share
the same layout.

Also provides WAL-safe local backup/restore helpers used by
``library_cli.py export --mode local-backup|local-restore``.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
from pathlib import Path

from .util import CliError, sha256_file, utcnow

DATA_DB_NAME = "serialstead.sqlite3"
DATA_MEDIA_NAME = "media"
META_DIR_NAME = ".meta"
LOCAL_BACKUP_MANIFEST = "backup-manifest.json"
LOCAL_BACKUP_FORMAT = "serialstead-local-backup"
LOCAL_BACKUP_VERSION = 1


# ---- Paths / validation -------------------------------------------------------
def resolve_local_paths(
    *,
    sqlite: str | Path | None = None,
    media_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
) -> tuple[Path, Path | None]:
    """Resolve --sqlite / --media-dir / --data-dir into (db_path, media_dir)."""
    if data_dir:
        base = Path(data_dir).expanduser()
        db = Path(sqlite).expanduser() if sqlite else base / DATA_DB_NAME
        media = Path(media_dir).expanduser() if media_dir else base / DATA_MEDIA_NAME
        return db.resolve(), media.resolve()
    if not sqlite:
        raise CliError(
            "a local target needs --data-dir DIR or --sqlite PATH",
            hint="Example: --data-dir ./data (uses ./data/serialstead.sqlite3 and ./data/media).",
        )
    db = Path(sqlite).expanduser()
    media = Path(media_dir).expanduser() if media_dir else None
    return db.resolve(), media.resolve() if media else None


def validate_media_key(key: str) -> str:
    """Reject keys that could escape the media root or collide with sidecars."""
    if not isinstance(key, str) or not key:
        raise CliError("invalid media key: empty key")
    if "\x00" in key:
        raise CliError("invalid media key: contains NUL byte")
    if "\\" in key:
        raise CliError("invalid media key: backslashes are not allowed")
    if key.startswith("/"):
        raise CliError("invalid media key: must be relative")
    segments = key.split("/")
    if any(segment in ("", ".", "..") for segment in segments):
        raise CliError("invalid media key: empty, '.' or '..' path segment")
    if segments[0] == META_DIR_NAME:
        raise CliError("invalid media key: '.meta' is reserved for object metadata")
    return key


def _resolve_media_paths(media_dir: Path, key: str) -> tuple[Path, Path]:
    validate_media_key(key)
    root = media_dir.expanduser().resolve()
    dest = (root / key).resolve(strict=False)
    if dest == root or not dest.is_relative_to(root):
        raise CliError("invalid media key: path escapes the media directory")
    meta_root = (root / META_DIR_NAME).resolve(strict=False)
    sidecar = (meta_root / f"{key}.json").resolve(strict=False)
    if not sidecar.is_relative_to(meta_root):
        raise CliError("invalid media key: metadata path escapes the media directory")
    return dest, sidecar


# ---- SQL statement splitting --------------------------------------------------
def _split_sql_statements(sql: str) -> list[str]:
    """Split on semicolons outside single-quoted strings and -- comments."""
    out: list[str] = []
    buf: list[str] = []
    in_str = False
    i = 0
    while i < len(sql):
        ch = sql[i]
        if in_str:
            buf.append(ch)
            if ch == "'":
                if i + 1 < len(sql) and sql[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                in_str = False
            i += 1
            continue
        if ch == "'":
            in_str = True
            buf.append(ch)
            i += 1
            continue
        if ch == "-" and i + 1 < len(sql) and sql[i + 1] == "-":
            nl = sql.find("\n", i)
            if nl < 0:
                break
            i = nl
            continue
        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                out.append(stmt)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return out


# ---- Atomic filesystem helpers -----------------------------------------------
def _cleanup(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass


def _atomic_write_bytes(dest: Path, data: bytes) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(dest.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, dest)
    except BaseException:
        _cleanup(tmp)
        raise


def _atomic_copy_with_digest(src: Path, dest: Path) -> str:
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(dest.parent))
    tmp = Path(tmp_name)
    digest = hashlib.sha256()
    try:
        with src.open("rb") as inp, os.fdopen(fd, "wb") as out:
            while True:
                chunk = inp.read(1 << 20)
                if not chunk:
                    break
                digest.update(chunk)
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, dest)
        return digest.hexdigest()
    except BaseException:
        _cleanup(tmp)
        raise


def _fsync_file(path: Path) -> None:
    with path.open("rb+") as fh:
        os.fsync(fh.fileno())


def _swap_dir(staging: Path, target: Path, *, force: bool) -> None:
    old: Path | None = None
    if target.exists():
        if not target.is_dir():
            raise CliError(f"target exists and is not a directory: {target}")
        if any(target.iterdir()):
            if not force:
                raise CliError(
                    f"target directory is not empty: {target}",
                    hint="Pass --force to replace it, or choose an empty target.",
                )
            old = target.parent / f".{target.name}.old-{os.urandom(6).hex()}"
            os.replace(target, old)
        else:
            target.rmdir()
    try:
        os.replace(staging, target)
    except BaseException:
        if old is not None and old.exists() and not target.exists():
            os.replace(old, target)
        raise
    if old is not None:
        shutil.rmtree(old, ignore_errors=True)


# ---- LocalTarget --------------------------------------------------------------
class LocalTarget:
    """Drop-in local replacement for the Wrangler wrapper used by the CLI."""

    def __init__(
        self,
        db_path: Path | str,
        media_dir: Path | str | None = None,
        *,
        bucket: str | None = "local",
        verbose: bool = False,
        migrations_dir: Path | str | None = None,
    ):
        self.db_path = Path(db_path).expanduser().resolve()
        self.media_dir = Path(media_dir).expanduser().resolve() if media_dir else None
        self.bucket = (bucket if self.media_dir is not None else None)
        self.verbose = verbose
        self.migrations_dir = (
            Path(migrations_dir).expanduser().resolve()
            if migrations_dir
            else Path(__file__).resolve().parents[2] / "migrations"
        )
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._ensure_schema()

    # -- sqlite plumbing --
    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA busy_timeout = 5000")
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA foreign_keys = ON")
        except Exception:
            conn.close()
            raise
        return conn

    def _ensure_schema(self) -> None:
        conn = self._connect()
        try:
            tables = {
                str(row[0])
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                )
            }
            if not tables or "d1_migrations" in tables:
                self._apply_migrations(conn)
        finally:
            conn.close()

    def _apply_migrations(self, conn: sqlite3.Connection) -> None:
        if not self.migrations_dir.is_dir():
            raise CliError(f"migrations directory not found: {self.migrations_dir}")
        paths = sorted(self.migrations_dir.glob("*.sql"), key=lambda p: p.name)
        conn.execute(
            "CREATE TABLE IF NOT EXISTS d1_migrations ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "name TEXT UNIQUE NOT NULL, "
            "applied_at TEXT NOT NULL)"
        )
        # CREATE TABLE starts an implicit transaction in Python's sqlite3 only
        # for DML; commit explicitly so BEGIN IMMEDIATE below is clean.
        conn.commit()
        applied = {str(row["name"]) for row in conn.execute("SELECT name FROM d1_migrations")}
        for path in paths:
            if path.name in applied:
                continue
            statements = _split_sql_statements(path.read_text(encoding="utf-8"))
            try:
                conn.execute("BEGIN IMMEDIATE")
                for stmt in statements:
                    conn.execute(stmt)
                conn.execute(
                    "INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)",
                    (path.name, utcnow()),
                )
                conn.commit()
            except sqlite3.Error as exc:
                conn.rollback()
                raise CliError(f"local migration failed for {path.name}: {exc}") from exc

    def _execute_script(self, sql: str, label: str) -> tuple[int, str, str]:
        statements = _split_sql_statements(sql)
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            for stmt in statements:
                conn.execute(stmt)
            conn.commit()
        except sqlite3.Error as exc:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            raise CliError(f"local SQLite execute failed for {label}: {exc}") from exc
        finally:
            conn.close()
        return 0, "", ""

    # -- Wrangler-compatible interface --
    def execute_file(self, path: Path, *, remote: bool | None = None) -> tuple[int, str, str]:
        p = Path(path)
        return self._execute_script(p.read_text(encoding="utf-8"), p.name)

    def execute_sql(self, sql: str, *, remote: bool | None = None) -> tuple[int, str, str]:
        return self._execute_script(sql, "inline SQL")

    def query_json(self, sql: str, *, remote: bool | None = None) -> list[dict]:
        conn = self._connect()
        try:
            rows: list[dict] = []
            for stmt in _split_sql_statements(sql):
                cur = conn.execute(stmt)
                if cur.description is not None:
                    rows = [dict(row) for row in cur.fetchall()]
            return rows
        except sqlite3.Error as exc:
            raise CliError(f"local SQLite query failed: {exc}") from exc
        finally:
            conn.close()

    def r2_put(
        self,
        bucket: str,
        key: str,
        file: Path,
        *,
        content_type: str | None = None,
    ) -> None:
        if self.media_dir is None:
            raise CliError(
                "local media directory is not configured",
                hint="Pass --media-dir DIR or --data-dir DIR.",
            )
        src = Path(file)
        if not src.is_file():
            raise CliError(f"media file not found: {src}")
        dest, sidecar = _resolve_media_paths(self.media_dir, key)
        try:
            digest = _atomic_copy_with_digest(src, dest)
        except OSError as exc:
            raise CliError(f"cannot write media object {key}: {exc}") from exc
        ctype = content_type or "application/octet-stream"
        payload = {"contentType": ctype, "etag": f'"{digest[:16]}"'}
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        try:
            _atomic_write_bytes(sidecar, data)
        except OSError as exc:
            raise CliError(f"cannot write media metadata for {key}: {exc}") from exc


# ---- Local backup / restore ---------------------------------------------------
def _validate_manifest_rel(rel: str) -> Path:
    if not isinstance(rel, str) or not rel:
        raise CliError("invalid backup manifest: empty file path")
    if "\x00" in rel or "\\" in rel or rel.startswith("/"):
        raise CliError(f"invalid backup manifest path: {rel!r}")
    parts = rel.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise CliError(f"invalid backup manifest path: {rel!r}")
    if rel != DATA_DB_NAME and not (len(parts) >= 2 and parts[0] == DATA_MEDIA_NAME):
        raise CliError(f"invalid backup manifest path: {rel!r}")
    return Path(*parts)


def verify_local_backup(from_dir: Path) -> tuple[dict, dict[str, Path]]:
    """Validate the manifest and every SHA-256 in a local backup directory."""
    backup_dir = Path(from_dir).expanduser().resolve()
    manifest_path = backup_dir / LOCAL_BACKUP_MANIFEST
    if not manifest_path.is_file():
        raise CliError(
            f"backup manifest not found: {manifest_path}",
            hint="Pass --from-dir pointing at a directory made by --mode local-backup.",
        )
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CliError(f"cannot read backup manifest {manifest_path}: {exc}") from exc
    if not isinstance(manifest, dict) or manifest.get("format") != LOCAL_BACKUP_FORMAT:
        raise CliError("unrecognized local backup manifest format")
    if manifest.get("version") != LOCAL_BACKUP_VERSION:
        raise CliError(f"unsupported local backup manifest version: {manifest.get('version')!r}")
    files = manifest.get("files")
    if not isinstance(files, dict) or DATA_DB_NAME not in files:
        raise CliError("backup manifest is missing the database entry")
    verified: dict[str, Path] = {}
    for rel, info in files.items():
        rel_path = _validate_manifest_rel(rel)
        if not isinstance(info, dict) or not isinstance(info.get("sha256"), str):
            raise CliError(f"invalid backup manifest entry for {rel}")
        path = (backup_dir / rel_path).resolve(strict=False)
        if not path.is_relative_to(backup_dir):
            raise CliError(f"backup manifest path escapes the backup directory: {rel}")
        if not path.is_file():
            raise CliError(f"backup file missing: {rel}")
        actual = sha256_file(path)
        if actual != info["sha256"]:
            raise CliError(
                f"backup file checksum mismatch: {rel}",
                hint="The backup is corrupt or was modified; use a different copy.",
            )
        size = info.get("bytes")
        if isinstance(size, int) and path.stat().st_size != size:
            raise CliError(f"backup file size mismatch: {rel}")
        verified[rel] = path
    return manifest, verified


def _snapshot_sqlite(source: Path, dest: Path) -> None:
    if not source.is_file():
        raise CliError(f"local database not found: {source}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    src_conn = sqlite3.connect(str(source), timeout=5.0)
    dst_conn = sqlite3.connect(str(dest))
    try:
        src_conn.execute("PRAGMA busy_timeout = 5000")
        src_conn.backup(dst_conn)
        # The backup contains a single self-contained database file (no -wal).
        try:
            dst_conn.execute("PRAGMA journal_mode = DELETE")
        except sqlite3.Error:
            pass
        dst_conn.commit()
    except sqlite3.Error as exc:
        raise CliError(f"cannot snapshot SQLite database {source}: {exc}") from exc
    finally:
        dst_conn.close()
        src_conn.close()
    _fsync_file(dest)


def backup_local(
    sqlite_path: Path,
    media_dir: Path | None,
    out_dir: Path,
    *,
    force: bool = False,
) -> dict:
    """WAL-safe online snapshot + media copy + SHA-256 manifest."""
    source_db = Path(sqlite_path).expanduser().resolve()
    source_media = Path(media_dir).expanduser().resolve() if media_dir else None
    target = Path(out_dir).expanduser().resolve()
    if not source_db.is_file():
        raise CliError(f"local database not found: {source_db}")
    if source_media is not None and source_media.exists() and not source_media.is_dir():
        raise CliError(f"media path is not a directory: {source_media}")
    if target.exists():
        if not target.is_dir():
            raise CliError(f"backup output is not a directory: {target}")
        if any(target.iterdir()) and not force:
            raise CliError(
                f"backup directory is not empty: {target}",
                hint="Pass --force to replace it, or choose an empty --out-dir.",
            )
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".tmp-backup-", dir=str(target.parent)))
    try:
        _snapshot_sqlite(source_db, staging / DATA_DB_NAME)
        media_out = staging / DATA_MEDIA_NAME
        media_out.mkdir(parents=True, exist_ok=True)
        media_files = 0
        if source_media is not None and source_media.is_dir():
            for src in sorted(source_media.rglob("*")):
                if not src.is_file():
                    continue
                rel = src.relative_to(source_media)
                dest = media_out / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dest)
                media_files += 1
        files: dict[str, dict] = {}
        total_bytes = 0
        for path in sorted(staging.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(staging).as_posix()
            size = path.stat().st_size
            total_bytes += size
            files[rel] = {"sha256": sha256_file(path), "bytes": size}
        manifest = {
            "format": LOCAL_BACKUP_FORMAT,
            "version": LOCAL_BACKUP_VERSION,
            "created_at": utcnow(),
            "files": files,
        }
        manifest_bytes = (
            json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        ).encode("utf-8")
        _atomic_write_bytes(staging / LOCAL_BACKUP_MANIFEST, manifest_bytes)
        _swap_dir(staging, target, force=force)
        return {
            "out_dir": str(target),
            "manifest": str(target / LOCAL_BACKUP_MANIFEST),
            "database": str(target / DATA_DB_NAME),
            "files": len(files),
            "media_files": media_files,
            "bytes": total_bytes,
        }
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def _copy_verified_media(verified: dict[str, Path], media_out: Path) -> int:
    media_out.mkdir(parents=True, exist_ok=True)
    count = 0
    for rel, src in verified.items():
        if rel == DATA_DB_NAME:
            continue
        parts = _validate_manifest_rel(rel).parts[1:]
        dest = media_out.joinpath(*parts)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
        count += 1
    return count


def restore_local_dir(from_dir: Path, data_dir: Path, *, force: bool = False) -> dict:
    """Verify a backup and restore it into a data directory atomically."""
    backup_dir = Path(from_dir).expanduser().resolve()
    manifest, verified = verify_local_backup(backup_dir)
    target = Path(data_dir).expanduser().resolve()
    if target.exists():
        if not target.is_dir():
            raise CliError(f"restore target is not a directory: {target}")
        if any(target.iterdir()) and not force:
            raise CliError(
                f"restore target is not empty: {target}",
                hint="Pass --force to replace it, or choose an empty --data-dir.",
            )
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".tmp-restore-", dir=str(target.parent)))
    try:
        db_dest = staging / DATA_DB_NAME
        shutil.copy2(verified[DATA_DB_NAME], db_dest)
        _fsync_file(db_dest)
        media_files = _copy_verified_media(verified, staging / DATA_MEDIA_NAME)
        _swap_dir(staging, target, force=force)
        return {
            "data_dir": str(target),
            "from_dir": str(backup_dir),
            "files": len(manifest.get("files") or {}),
            "media_files": media_files,
        }
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def restore_local_paths(
    from_dir: Path,
    sqlite_path: Path,
    media_dir: Path,
    *,
    force: bool = False,
) -> dict:
    """Restore a backup into explicit sqlite/media paths."""
    backup_dir = Path(from_dir).expanduser().resolve()
    manifest, verified = verify_local_backup(backup_dir)
    db_target = Path(sqlite_path).expanduser().resolve()
    media_target = Path(media_dir).expanduser().resolve()
    has_content = (
        db_target.exists()
        or Path(f"{db_target}-wal").exists()
        or Path(f"{db_target}-shm").exists()
        or (media_target.exists() and media_target.is_dir() and any(media_target.iterdir()))
    )
    if has_content and not force:
        raise CliError(
            f"restore target is not empty: {db_target.parent}",
            hint="Pass --force to replace it, or choose an empty --data-dir.",
        )
    if media_target.exists() and not media_target.is_dir():
        raise CliError(f"media target is not a directory: {media_target}")
    db_target.parent.mkdir(parents=True, exist_ok=True)
    media_target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_db_name = tempfile.mkstemp(prefix=".tmp-restore-", dir=str(db_target.parent))
    os.close(fd)
    tmp_db = Path(tmp_db_name)
    staging_media = Path(tempfile.mkdtemp(prefix=".tmp-restore-media-", dir=str(media_target.parent)))
    try:
        shutil.copy2(verified[DATA_DB_NAME], tmp_db)
        _fsync_file(tmp_db)
        media_files = _copy_verified_media(verified, staging_media)
        _swap_dir(staging_media, media_target, force=force)
        for suffix in ("-wal", "-shm"):
            stale = Path(f"{db_target}{suffix}")
            try:
                stale.unlink()
            except FileNotFoundError:
                pass
        os.replace(tmp_db, db_target)
        return {
            "data_dir": str(db_target.parent),
            "from_dir": str(backup_dir),
            "files": len(manifest.get("files") or {}),
            "media_files": media_files,
        }
    except BaseException:
        _cleanup(tmp_db)
        shutil.rmtree(staging_media, ignore_errors=True)
        raise

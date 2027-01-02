"""Local SQLite + filesystem media target for the CLI (no Wrangler required).

`LocalTarget` ducks the subset of `scripts/lib/wrangler.py:Wrangler` the CLI
uses: ``execute_file``, ``execute_sql``, ``query_json`` and ``r2_put``. Media
lives under ``<media_dir>/<key>`` with JSON sidecars in
``<media_dir>/.meta/<key>.json`` so the local Node server and this CLI share
the same layout.

Also provides WAL-safe local backup/restore helpers used by
``library_cli.py export --mode local-backup|local-restore``. LocalTarget
writes and backup/restore coordinate through an advisory file lock; stop any
external server or process using the database before restoring.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]
try:
    import msvcrt
except ImportError:  # pragma: no cover - POSIX
    msvcrt = None  # type: ignore[assignment]

from .util import CliError, sha256_file, utcnow

DATA_DB_NAME = "serialstead.sqlite3"
DATA_MEDIA_NAME = "media"
META_DIR_NAME = ".meta"
LOCAL_BACKUP_MANIFEST = "backup-manifest.json"
LOCAL_BACKUP_FORMAT = "serialstead-local-backup"
LOCAL_BACKUP_VERSION = 1


# ---- Locking ------------------------------------------------------------------
def _lock_uid_label() -> str:
    geteuid = getattr(os, "geteuid", None)
    if callable(geteuid):
        return str(geteuid())
    getuid = getattr(os, "getuid", None)
    if callable(getuid):
        return str(getuid())
    return os.environ.get("USERNAME", "user")


def _lock_dir() -> Path:
    return Path(tempfile.gettempdir()) / f"serialstead-locks-{_lock_uid_label()}"


def _lock_path_for_db(db_path: Path) -> Path:
    """Stable per-user lock path outside the data tree."""
    resolved = str(Path(db_path).expanduser().resolve())
    digest = hashlib.sha256(resolved.encode("utf-8")).hexdigest()[:24]
    return _lock_dir() / f"{digest}.lock"


def _lock_owned_by_user(st: os.stat_result) -> bool:
    geteuid = getattr(os, "geteuid", None)
    return True if not callable(geteuid) else st.st_uid == geteuid()


_POSIX_LOCK_DIR_FD = (
    os.name == "posix"
    and os.open in getattr(os, "supports_dir_fd", set())
    and hasattr(os, "O_DIRECTORY")
)


def _open_lock_dir_fd(path: Path) -> int:
    flags = os.O_RDONLY
    flags |= getattr(os, "O_DIRECTORY", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0)
    flags |= getattr(os, "O_CLOEXEC", 0)
    try:
        try:
            fd = os.open(str(path), flags)
        except FileNotFoundError:
            try:
                os.mkdir(str(path), 0o700)
            except FileExistsError:
                pass
            except OSError as exc:
                raise CliError(
                    f"cannot create local target lock directory {path}: {exc}"
                ) from exc
            fd = os.open(str(path), flags)
    except OSError as exc:
        raise CliError(f"cannot open local target lock directory {path}: {exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            raise CliError(f"unsafe local target lock directory: {path}")
        if not _lock_owned_by_user(st):
            raise CliError(f"local target lock directory is not owned by this user: {path}")
        if hasattr(os, "fchmod") and (st.st_mode & 0o077):
            os.fchmod(fd, 0o700)
            st = os.fstat(fd)
        if st.st_mode & 0o077:
            raise CliError(f"local target lock directory is not private: {path}")
    except CliError:
        os.close(fd)
        raise
    except OSError as exc:
        os.close(fd)
        raise CliError(f"cannot validate local target lock directory {path}: {exc}") from exc
    return fd


def _open_lock_file_fd(path: Path, dir_fd: int, name: str) -> int:
    flags = os.O_CREAT | os.O_RDWR
    flags |= getattr(os, "O_NOFOLLOW", 0)
    flags |= getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(name, flags, 0o600, dir_fd=dir_fd)
    except OSError as exc:
        raise CliError(f"cannot open local target lock {path}: {exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or not _lock_owned_by_user(st):
            raise CliError(f"unsafe local target lock file: {path}")
    except CliError:
        os.close(fd)
        raise
    except OSError as exc:
        os.close(fd)
        raise CliError(f"cannot inspect local target lock {path}: {exc}") from exc
    return fd


def _open_lock_file_portable(path: Path) -> int:
    """Non-POSIX fallback without dir_fd/O_DIRECTORY/fchmod support."""
    dir_path = path.parent
    if dir_path.is_symlink():
        raise CliError(f"unsafe local target lock directory: {dir_path}")
    try:
        dir_path.mkdir(parents=True, exist_ok=True)
        st = dir_path.lstat()
    except OSError as exc:
        raise CliError(f"cannot prepare local target lock directory {dir_path}: {exc}") from exc
    if not stat.S_ISDIR(st.st_mode):
        raise CliError(f"unsafe local target lock directory: {dir_path}")
    if not _lock_owned_by_user(st):
        raise CliError(f"local target lock directory is not owned by this user: {dir_path}")
    if path.is_symlink():
        raise CliError(f"unsafe local target lock file: {path}")
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(str(path), flags, 0o600)
    except OSError as exc:
        raise CliError(f"cannot open local target lock {path}: {exc}") from exc
    try:
        file_stat = os.fstat(fd)
        if not stat.S_ISREG(file_stat.st_mode) or not _lock_owned_by_user(file_stat):
            raise CliError(f"unsafe local target lock file: {path}")
    except CliError:
        os.close(fd)
        raise
    except OSError as exc:
        os.close(fd)
        raise CliError(f"cannot inspect local target lock {path}: {exc}") from exc
    return fd


@contextmanager
def _target_lock(db_path: Path, *, exclusive: bool) -> Iterator[None]:
    """Coordinate CLI writers against backup/restore snapshots."""
    path = _lock_path_for_db(db_path)
    if _POSIX_LOCK_DIR_FD:
        dir_fd = _open_lock_dir_fd(path.parent)
        try:
            fd = _open_lock_file_fd(path, dir_fd, path.name)
        finally:
            os.close(dir_fd)
    else:  # pragma: no cover - Windows
        fd = _open_lock_file_portable(path)
    try:
        if fcntl is not None:
            fcntl.flock(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        elif msvcrt is not None:  # pragma: no cover - Windows
            os.lseek(fd, 0, os.SEEK_SET)
            if os.fstat(fd).st_size == 0:
                os.write(fd, b"\0")
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        yield
    finally:
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_UN)
            elif msvcrt is not None:  # pragma: no cover - Windows
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        finally:
            os.close(fd)


# ---- Paths / validation -------------------------------------------------------
def _reject_db_media_overlap(db_path: Path, media_dir: Path | None) -> None:
    if media_dir is None:
        return
    if (
        db_path == media_dir
        or db_path.is_relative_to(media_dir)
        or media_dir.is_relative_to(db_path)
    ):
        raise CliError(
            "the local database path must not overlap the media directory",
            hint="Keep --sqlite outside --media-dir (or use --data-dir).",
        )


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
        db_resolved, media_resolved = db.resolve(), media.resolve()
        _reject_db_media_overlap(db_resolved, media_resolved)
        return db_resolved, media_resolved
    if not sqlite:
        raise CliError(
            "a local target needs --data-dir DIR or --sqlite PATH",
            hint="Example: --data-dir ./data (uses ./data/serialstead.sqlite3 and ./data/media).",
        )
    db = Path(sqlite).expanduser()
    media = Path(media_dir).expanduser() if media_dir else None
    db_resolved = db.resolve()
    media_resolved = media.resolve() if media else None
    _reject_db_media_overlap(db_resolved, media_resolved)
    return db_resolved, media_resolved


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
    # Windows trims trailing dots/spaces, which can alias traversal or .meta
    # names during filesystem operations.
    for segment in segments:
        if segment in ("", ".", "..") or segment.endswith((".", " ")):
            raise CliError("invalid media key: empty, '.' or '..' path segment or trailing dot/space")
        if segment.rstrip(" .") in ("", ".", ".."):
            raise CliError("invalid media key: empty, '.' or '..' path segment")
    # Case-insensitive filesystems and Windows trailing dot/space trimming would
    # alias variants like .META or ".meta." onto the reserved sidecar directory.
    if segments[0].casefold().rstrip(" .") == META_DIR_NAME:
        raise CliError("invalid media key: '.meta' is reserved for object metadata")
    return key


def _resolve_media_paths(media_dir: Path, key: str) -> tuple[Path, Path]:
    validate_media_key(key)
    root = media_dir.expanduser().resolve()
    meta_root = (root / META_DIR_NAME).resolve(strict=False)
    if meta_root != root / META_DIR_NAME or meta_root.parent != root:
        raise CliError("invalid media directory: '.meta' must not be a symlink")
    dest = (root / key).resolve(strict=False)
    if dest == root or not dest.is_relative_to(root):
        raise CliError("invalid media key: path escapes the media directory")
    if dest == meta_root or dest.is_relative_to(meta_root):
        raise CliError("invalid media key: '.meta' is reserved for object metadata")
    sidecar = (meta_root / f"{key}.json").resolve(strict=False)
    if not sidecar.is_relative_to(meta_root):
        raise CliError("invalid media key: metadata path escapes the media directory")
    return dest, sidecar


# ---- SQL statement splitting --------------------------------------------------
def _is_comment_only(stmt: str) -> bool:
    stripped = re.sub(r"--[^\n]*|/\*.*?\*/", "", stmt, flags=re.S).strip()
    return not stripped


def _split_sql_statements(sql: str) -> list[str]:
    """Split statements using SQLite's own completeness check.

    This handles semicolons inside quoted strings, line/block comments, and
    trigger BEGIN ... END bodies correctly.
    """
    out: list[str] = []
    buf: list[str] = []
    for ch in sql:
        buf.append(ch)
        if ch == ";":
            candidate = "".join(buf)
            if sqlite3.complete_statement(candidate):
                stmt = candidate.strip()
                if stmt and not _is_comment_only(stmt):
                    out.append(stmt)
                buf = []
    tail = "".join(buf).strip()
    if tail and not _is_comment_only(tail):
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


def _stage_copy_with_digest(src: Path, parent: Path) -> tuple[Path, str]:
    parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(parent))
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
        return tmp, digest.hexdigest()
    except BaseException:
        _cleanup(tmp)
        raise


def _stage_bytes(parent: Path, data: bytes) -> Path:
    parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        return tmp
    except BaseException:
        _cleanup(tmp)
        raise


def _backup_file(src: Path) -> Path:
    """Copy an existing file to a private temp sibling for rollback."""
    fd, backup_name = tempfile.mkstemp(prefix=".tmp-old-", dir=str(src.parent))
    os.close(fd)
    backup = Path(backup_name)
    try:
        backup.unlink()
    except OSError:
        pass
    try:
        try:
            os.link(src, backup)
        except OSError:
            shutil.copy2(src, backup)
        return backup
    except BaseException:
        _cleanup(backup)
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
        fts_tokenizer: str | None = None,
    ):
        self.db_path = Path(db_path).expanduser().resolve()
        self.media_dir = Path(media_dir).expanduser().resolve() if media_dir else None
        _reject_db_media_overlap(self.db_path, self.media_dir)
        self.bucket = (bucket if self.media_dir is not None else None)
        self.verbose = verbose
        self.migrations_dir = (
            Path(migrations_dir).expanduser().resolve()
            if migrations_dir
            else Path(__file__).resolve().parents[2] / "migrations"
        )
        if fts_tokenizer and not re.fullmatch(r"[A-Za-z0-9_ ]+", fts_tokenizer):
            raise CliError(f"invalid FTS tokenizer: {fts_tokenizer!r}")
        self.fts_tokenizer = fts_tokenizer or None
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with _target_lock(self.db_path, exclusive=True):
            self._ensure_schema()

    # -- sqlite plumbing --
    def _connect(self) -> sqlite3.Connection:
        conn: sqlite3.Connection | None = None
        try:
            conn = sqlite3.connect(str(self.db_path), timeout=5.0)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout = 5000")
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA foreign_keys = ON")
        except sqlite3.Error as exc:
            if conn is not None:
                conn.close()
            raise CliError(f"local SQLite connection failed: {exc}") from exc
        return conn

    def _ensure_schema(self) -> None:
        conn = self._connect()
        try:
            self._apply_migrations(conn)
        finally:
            conn.close()

    def _statement_already_present(self, conn: sqlite3.Connection, stmt: str) -> bool:
        text = re.sub(r"/\*.*?\*/|--[^\n]*", "", stmt, flags=re.S).strip()
        m = re.match(
            r"(?is)^CREATE\s+(?:VIRTUAL\s+)?(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+"
            r"IF\s+NOT\s+EXISTS\s+([^\s(]+)",
            text,
        )
        if m:
            name = m.group(1).strip('`"[]')
            row = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name = ?", (name,)
            ).fetchone()
            return row is not None
        m = re.match(
            r"(?is)^ALTER\s+TABLE\s+([^\s]+)\s+ADD\s+COLUMN\s+([^\s]+)", text
        )
        if m:
            table = m.group(1).strip('`"[]')
            column = m.group(2).strip('`"[]')
            rows = conn.execute(f'PRAGMA table_info("{table}")').fetchall()
            return any(str(row[1]) == column for row in rows)
        return False

    def _apply_migrations(self, conn: sqlite3.Connection) -> None:
        if not self.migrations_dir.is_dir():
            raise CliError(f"migrations directory not found: {self.migrations_dir}")
        paths = sorted(self.migrations_dir.glob("*.sql"), key=lambda p: p.name)
        try:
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
        except sqlite3.Error as exc:
            raise CliError(f"local migration setup failed: {exc}") from exc
        for path in paths:
            if path.name in applied:
                continue
            try:
                sql = path.read_text(encoding="utf-8")
            except OSError as exc:
                raise CliError(f"cannot read local migration {path.name}: {exc}") from exc
            if self.fts_tokenizer:
                sql = re.sub(
                    r"tokenize\s*=\s*'[^']*'",
                    f"tokenize='{self.fts_tokenizer}'",
                    sql,
                )
            statements = _split_sql_statements(sql)
            try:
                conn.execute("BEGIN IMMEDIATE")
                # Re-check under the write lock: another process may have applied
                # this migration while we waited for BEGIN IMMEDIATE.
                row = conn.execute(
                    "SELECT 1 FROM d1_migrations WHERE name = ?", (path.name,)
                ).fetchone()
                if row is not None:
                    conn.commit()
                    applied.add(path.name)
                    continue
                for stmt in statements:
                    # Existing schema.sql-created databases (and concurrent
                    # upgraders) may already have some or all effects present.
                    if self._statement_already_present(conn, stmt):
                        continue
                    conn.execute(stmt)
                conn.execute(
                    "INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)",
                    (path.name, utcnow()),
                )
                conn.commit()
                applied.add(path.name)
            except sqlite3.Error as exc:
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
                raise CliError(f"local migration failed for {path.name}: {exc}") from exc

    def _execute_script(self, sql: str, label: str) -> tuple[int, str, str]:
        with _target_lock(self.db_path, exclusive=False):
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
        with _target_lock(self.db_path, exclusive=False):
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
        with _target_lock(self.db_path, exclusive=False):
            self._r2_put_locked(bucket, key, file, content_type=content_type)

    def _r2_put_locked(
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
        payload_tmp: Path | None = None
        sidecar_tmp: Path | None = None
        backup: Path | None = None
        payload_replaced = False
        restore_failed = False
        try:
            payload_tmp, digest = _stage_copy_with_digest(src, dest.parent)
            ctype = content_type or "application/octet-stream"
            meta = {"contentType": ctype, "etag": f'"{digest[:16]}"'}
            data = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            sidecar_tmp = _stage_bytes(sidecar.parent, data)
            if dest.exists():
                backup = _backup_file(dest)
            os.replace(payload_tmp, dest)
            payload_tmp = None
            payload_replaced = True
            try:
                os.replace(sidecar_tmp, sidecar)
                sidecar_tmp = None
            except OSError as exc:
                # Restore the previous payload so the sidecar and object stay in sync.
                if backup is not None:
                    try:
                        os.replace(backup, dest)
                        backup = None
                    except OSError:
                        restore_failed = True
                elif payload_replaced:
                    _cleanup(dest)
                raise CliError(f"cannot write media metadata for {key}: {exc}") from exc
            if backup is not None:
                _cleanup(backup)
                backup = None
        except CliError:
            raise
        except OSError as exc:
            raise CliError(f"cannot write media object {key}: {exc}") from exc
        finally:
            if payload_tmp is not None:
                _cleanup(payload_tmp)
            if sidecar_tmp is not None:
                _cleanup(sidecar_tmp)
            if backup is not None and not restore_failed:
                _cleanup(backup)


# ---- Local backup / restore ---------------------------------------------------
def _validate_manifest_rel(rel: str) -> Path:
    if not isinstance(rel, str) or not rel:
        raise CliError("invalid backup manifest: empty file path")
    if "\x00" in rel or "\\" in rel or rel.startswith("/"):
        raise CliError(f"invalid backup manifest path: {rel!r}")
    parts = rel.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise CliError(f"invalid backup manifest path: {rel!r}")
    for part in parts:
        if part.endswith((".", " ")):
            raise CliError(f"invalid backup manifest path: {rel!r}")
        if part.rstrip(" .").casefold() in ("", ".", ".."):
            raise CliError(f"invalid backup manifest path: {rel!r}")
    if rel != DATA_DB_NAME and not (len(parts) >= 2 and parts[0] == DATA_MEDIA_NAME):
        raise CliError(f"invalid backup manifest path: {rel!r}")
    if rel != DATA_DB_NAME and parts[1] != META_DIR_NAME:
        if parts[1].casefold().rstrip(" .") == META_DIR_NAME:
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
        try:
            actual = sha256_file(path)
            file_size = path.stat().st_size
        except OSError as exc:
            raise CliError(f"cannot read backup file {rel}: {exc}") from exc
        if actual != info["sha256"]:
            raise CliError(
                f"backup file checksum mismatch: {rel}",
                hint="The backup is corrupt or was modified; use a different copy.",
            )
        size = info.get("bytes")
        if isinstance(size, int) and file_size != size:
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
    try:
        with _target_lock(source_db, exclusive=True):
            return _backup_local_locked(source_db, media_dir, out_dir, force=force)
    except CliError:
        raise
    except (OSError, sqlite3.Error) as exc:
        raise CliError(f"local backup failed: {exc}") from exc


def _backup_local_locked(
    sqlite_path: Path,
    media_dir: Path | None,
    out_dir: Path,
    *,
    force: bool = False,
) -> dict:
    source_db = Path(sqlite_path).expanduser().resolve()
    source_media = Path(media_dir).expanduser().resolve() if media_dir else None
    _reject_db_media_overlap(source_db, source_media)
    target = Path(out_dir).expanduser().resolve()
    if not source_db.is_file():
        raise CliError(f"local database not found: {source_db}")
    if source_media is not None and source_media.exists() and not source_media.is_dir():
        raise CliError(f"media path is not a directory: {source_media}")
    source_root = source_db.parent
    if source_root.is_relative_to(target):
        raise CliError(
            "backup output must not be or contain the live data directory",
            hint="Choose --out-dir outside the --data-dir tree.",
        )
    if source_media is not None and (
        target == source_media
        or target.is_relative_to(source_media)
        or source_media.is_relative_to(target)
    ):
        raise CliError(
            "backup output must not overlap the media directory",
            hint="Choose --out-dir outside the media directory and its children.",
        )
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
    """Verify a backup and restore it into a data directory atomically.

    Takes an exclusive advisory lock shared with LocalTarget writers. Stop any
    external server or process using the database before restoring.
    """
    target = Path(data_dir).expanduser().resolve()
    try:
        with _target_lock(target / DATA_DB_NAME, exclusive=True):
            return _restore_local_dir_locked(from_dir, target, force=force)
    except CliError:
        raise
    except (OSError, sqlite3.Error) as exc:
        raise CliError(f"local restore failed: {exc}") from exc


def _restore_local_dir_locked(from_dir: Path, data_dir: Path, *, force: bool = False) -> dict:
    backup_dir = Path(from_dir).expanduser().resolve()
    manifest, verified = verify_local_backup(backup_dir)
    target = Path(data_dir).expanduser().resolve()
    if (
        backup_dir == target
        or backup_dir.is_relative_to(target)
        or target.is_relative_to(backup_dir)
    ):
        raise CliError(
            "backup directory must not overlap the restore target",
            hint="Choose --from-dir outside the --data-dir tree.",
        )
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
    """Restore a backup into explicit sqlite/media paths.

    Takes an exclusive advisory lock shared with LocalTarget writers. Stop any
    external server or process using the database before restoring.
    """
    db_target = Path(sqlite_path).expanduser().resolve()
    try:
        with _target_lock(db_target, exclusive=True):
            return _restore_local_paths_locked(from_dir, sqlite_path, media_dir, force=force)
    except CliError:
        raise
    except (OSError, sqlite3.Error) as exc:
        raise CliError(f"local restore failed: {exc}") from exc


def _restore_local_paths_locked(
    from_dir: Path,
    sqlite_path: Path,
    media_dir: Path,
    *,
    force: bool = False,
) -> dict:
    backup_dir = Path(from_dir).expanduser().resolve()
    manifest, verified = verify_local_backup(backup_dir)
    db_target = Path(sqlite_path).expanduser().resolve()
    media_target = Path(media_dir).expanduser().resolve()
    _reject_db_media_overlap(db_target, media_target)
    if (
        db_target == backup_dir
        or db_target.is_relative_to(backup_dir)
        or backup_dir == media_target
        or backup_dir.is_relative_to(media_target)
        or media_target.is_relative_to(backup_dir)
    ):
        raise CliError(
            "backup directory must not overlap the restore targets",
            hint="Choose --from-dir outside the target database and media directory.",
        )
    has_content = (
        db_target.exists()
        or Path(f"{db_target}-wal").exists()
        or Path(f"{db_target}-shm").exists()
        or Path(f"{db_target}-journal").exists()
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
    media_backup: Path | None = None
    media_installed = False
    wal_backups: dict[Path, Path] = {}
    try:
        shutil.copy2(verified[DATA_DB_NAME], tmp_db)
        _fsync_file(tmp_db)
        media_files = _copy_verified_media(verified, staging_media)

        # Park the old media directory instead of deleting it so a later
        # failure can restore the previous target intact.
        if media_target.exists():
            media_backup = media_target.parent / f".{media_target.name}.old-{os.urandom(6).hex()}"
            os.replace(media_target, media_backup)
        try:
            os.replace(staging_media, media_target)
            media_installed = True
        except BaseException:
            if media_backup is not None and media_backup.exists() and not media_target.exists():
                os.replace(media_backup, media_target)
                media_backup = None
            raise

        # Move old WAL/SHM sidecars aside (never delete before the database
        # replacement succeeds) and roll everything back if any step fails.
        try:
            for suffix in ("-wal", "-shm", "-journal"):
                stale = Path(f"{db_target}{suffix}")
                if stale.exists():
                    backup = stale.parent / f".{stale.name}.old-{os.urandom(6).hex()}"
                    os.replace(stale, backup)
                    wal_backups[stale] = backup
            os.replace(tmp_db, db_target)
        except BaseException:
            for stale, backup in wal_backups.items():
                try:
                    os.replace(backup, stale)
                except OSError:
                    pass
            wal_backups.clear()
            if media_installed:
                try:
                    if media_target.is_dir():
                        shutil.rmtree(media_target)
                    else:
                        _cleanup(media_target)
                    if media_backup is not None and media_backup.exists():
                        os.replace(media_backup, media_target)
                        media_backup = None
                except OSError:
                    pass
            raise

        for backup in wal_backups.values():
            _cleanup(backup)
        wal_backups.clear()
        if media_backup is not None:
            if media_backup.is_dir():
                shutil.rmtree(media_backup, ignore_errors=True)
            else:
                _cleanup(media_backup)
            media_backup = None
        return {
            "data_dir": str(db_target.parent),
            "from_dir": str(backup_dir),
            "files": len(manifest.get("files") or {}),
            "media_files": media_files,
        }
    except BaseException as exc:
        if tmp_db.exists():
            _cleanup(tmp_db)
        if staging_media.exists():
            shutil.rmtree(staging_media, ignore_errors=True)
        if (
            not media_installed
            and media_backup is not None
            and media_backup.exists()
            and not media_target.exists()
        ):
            try:
                os.replace(media_backup, media_target)
            except OSError:
                pass
        if isinstance(exc, CliError):
            raise
        if isinstance(exc, OSError):
            raise CliError(f"local restore failed: {exc}") from exc
        raise

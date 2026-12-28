"""`export`: back up content without git.

`wrangler d1 export` fails while virtual FTS5 tables exist ("cannot export
virtual table"). This module provides three recovery paths:

  1. `api`      — walk the authenticated Worker API, reconstruct the canonical
                  `<work-slug>/<nn-chapter>.md` + `work.yaml` tree + JSON metadata.
  2. `d1-workflow` — write the helper workflow that DROPs `chapters_fts`,
                  runs `wrangler d1 export`, then recreates + repopulates the index.
  3. `sql-parse`— parse a previously produced D1 export .sql and rebuild files
                  from INSERT statements (no network needed).
"""

from __future__ import annotations

import json
import re
import shlex
import sqlite3
import urllib.error
import urllib.parse
import urllib.request
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path

from .layout import ChapterFile, WorkSource, write_work_dir
from .util import CliError, ensure_dir, human_bytes, slugify, utcnow, write_text_atomic


# ---- Canonical tree export (API) ----------------------------------------------
@dataclass
class ExportResult:
    out_dir: Path
    works: int = 0
    chapters: int = 0
    bytes: int = 0
    metadata_files: list[Path] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


class LibraryClient:
    """Minimal authenticated client for the private Worker API."""

    def __init__(self, base_url: str, *, jwt: str | None = None, cf_cookie: str | None = None, cli_token: str | None = None, timeout: float = 30.0):
        self.base_url = base_url.rstrip("/")
        self.jwt = jwt
        self.cf_cookie = cf_cookie
        self.cli_token = cli_token
        self.timeout = timeout

    def get(self, path: str, params: dict | None = None, **required: type) -> dict:
        url = f"{self.base_url}{path}"
        if params:
            clean = {k: v for k, v in params.items() if v not in (None, "")}
            if clean:
                url += "?" + urllib.parse.urlencode(clean)
        req = urllib.request.Request(url, headers=self._headers(), method="GET")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                payload = res.read()
                data = json.loads(payload.decode("utf-8"))
                if not isinstance(data, dict) or any(
                    not isinstance(data.get(key), kind) for key, kind in required.items()
                ):
                    raise CliError(f"Incomplete API response for {url}")
                return data
        except ValueError as exc:
            raise CliError(f"Invalid JSON response for {url}") from exc
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:400]
            raise CliError(
                f"API request failed ({exc.code}) for {url}",
                hint=_explain_http(exc.code, body),
            ) from exc
        except urllib.error.URLError as exc:
            raise CliError(f"Could not reach {self.base_url}: {exc.reason}") from exc

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": "serialstead-export/1.0"}
        if self.jwt:
            headers["Cf-Access-Jwt-Assertion"] = self.jwt
        if self.cf_cookie:
            headers["Cookie"] = self.cf_cookie
        if self.cli_token:
            headers["X-Library-CLI-Token"] = self.cli_token
        return headers


def _explain_http(code: int, body: str) -> str:
    if code in (401, 403):
        return (
            "Cloudflare Access rejected the request. Provide --access-jwt (from a signed-in "
            "browser: `document.cookie` / the Cf-Access-Jwt-Assertion header), or --cf-cookie, "
            "or set up a service token."
        )
    return body or f"HTTP {code}"


def export_via_api(
    base_url: str,
    out_dir: Path,
    *,
    jwt: str | None = None,
    cf_cookie: str | None = None,
    cli_token: str | None = None,
    include_versions: bool = True,
    progress: bool = True,
) -> ExportResult:
    client = LibraryClient(base_url, jwt=jwt, cf_cookie=cf_cookie, cli_token=cli_token)
    ensure_dir(out_dir)
    result = ExportResult(out_dir=out_dir)

    metadata: dict = {"exported_at": utcnow(), "base_url": base_url, "works": []}
    cursor = None
    works: list[dict] = []
    while True:
        page = client.get("/api/works", {"limit": 100, "cursor": cursor}, items=list)
        works.extend(page["items"])
        cursor = page.get("nextCursor")
        if not cursor:
            break

    total = len(works)
    for i, item in enumerate(works, start=1):
        if progress and (i == 1 or i % 10 == 0 or i == total):
            print(f"Exporting {i}/{total}: {item['slug']}", flush=True)
        try:
            detail = client.get(f"/api/works/{urllib.parse.quote(item['slug'])}", work=dict, chapters=list)
        except CliError as exc:
            result.warnings.append(f"{item['slug']}: {exc}")
            continue

        work_meta = {
            "slug": detail["work"]["slug"],
            "title": detail["work"]["title"],
            "author": detail["work"].get("author"),
            "kind": detail["work"]["kind"],
            "status": detail["work"]["status"],
            "summary": detail["work"].get("summary"),
            "tags": detail.get("tags") or [],
            "lang": detail["work"].get("lang"),
            "favorite": bool(detail["work"].get("favorite")),
            "collections": [c["slug"] for c in detail.get("collections") or []],
            "word_count_total": detail["work"].get("wordCountTotal", 0),
            "progress": detail.get("progress"),
            "bookmark_count": detail.get("bookmarkCount", 0),
            "chapters": [],
        }

        safe_slug = slugify(item["slug"], fallback="work")
        chapters: list[ChapterFile] = []
        for ch in detail["chapters"]:
            try:
                payload = client.get(
                    f"/api/works/{urllib.parse.quote(item['slug'])}/chapters/{urllib.parse.quote(ch['slug'])}",
                    body=str, chapter=dict, version=dict,
                )
            except CliError as exc:
                result.warnings.append(f"{item['slug']}/{ch['slug']}: {exc}")
                continue
            body = payload["body"]
            chapters.append(
                ChapterFile(
                    path=Path(f"{ch['chapterNumber']:03d}-{ch['slug']}.md"),
                    rel_path=f"{ch['chapterNumber']:03d}-{ch['slug']}.md",
                    slug=ch["slug"],
                    number=int(ch["chapterNumber"]),
                    title=ch["title"],
                    volume_num=int(ch.get("volumeNum") or 1),
                    volume_label=ch.get("volumeLabel"),
                    text=body if body.endswith("\n") else body + "\n",
                )
            )
            work_meta["chapters"].append({
                "slug": ch["slug"],
                "title": ch["title"],
                "number": ch["chapterNumber"],
                "version_num": payload.get("version", {}).get("versionNum"),
                "content_hash": payload.get("version", {}).get("contentHash"),
                "word_count": payload.get("version", {}).get("wordCount"),
                "storage_mode": payload.get("version", {}).get("storageMode"),
            })
            result.chapters += 1

            if include_versions:
                chapter_id = payload["chapter"]["id"]
                versions_dir = out_dir / safe_slug / ".versions" / slugify(ch["slug"], fallback="chapter")
                versions_path = f"/api/works/{urllib.parse.quote(item['slug'])}/chapters/{chapter_id}/versions"
                try:
                    versions = client.get(versions_path, versions=list)
                except CliError as exc:
                    result.warnings.append(f"{item['slug']}/{ch['slug']} versions: {exc}")
                    continue
                for v in versions["versions"]:
                    try:
                        snap = client.get(f"{versions_path}/{v['versionNum']}", body=str)
                    except CliError as exc:
                        result.warnings.append(f"{item['slug']}/{ch['slug']} v{v['versionNum']}: {exc}")
                        continue
                    ensure_dir(versions_dir)
                    write_text_atomic(versions_dir / f"v{v['versionNum']:04d}.md", snap["body"])

        source = WorkSource(
            directory=out_dir / safe_slug,
            slug=safe_slug,
            title=detail["work"]["title"],
            author=detail["work"].get("author"),
            kind=detail["work"]["kind"],
            status=detail["work"]["status"],
            summary=detail["work"].get("summary"),
            tags=detail.get("tags") or [],
            collections=[c["slug"] for c in detail.get("collections") or []],
            chapters=chapters,
            lang=detail["work"].get("lang"),
        )
        write_work_dir(out_dir, source, overwrite=True)
        result.works += 1
        metadata["works"].append(work_meta)

    # Reading state and bookmarks are part of the backup too.
    bookmarks: list[dict] = []
    cursor = None
    try:
        while True:
            page = client.get("/api/bookmarks", {"limit": 100, "cursor": cursor}, items=list)
            bookmarks.extend(page["items"])
            cursor = page.get("nextCursor")
            if not cursor:
                break
    except CliError as exc:
        result.warnings.append(f"bookmarks: {exc}")
    bookmarks_path = out_dir / "bookmarks.json"
    write_text_atomic(bookmarks_path, json.dumps(bookmarks, ensure_ascii=False, indent=2) + "\n")
    result.metadata_files.append(bookmarks_path)

    meta_path = out_dir / "library-export.json"
    write_text_atomic(meta_path, json.dumps(metadata, ensure_ascii=False, indent=2) + "\n")
    result.metadata_files.append(meta_path)
    for path in out_dir.rglob("*.md"):
        result.bytes += path.stat().st_size
    return result


# ---- D1 export helper workflow ------------------------------------------------
# Only inline chapters can be reindexed from chapter_versions. Keep R2 excerpts
# in an ordinary table that travels in the dump and survives an interrupted run.
# Run the same capture on rebuild so retrying it preserves existing R2 entries,
# including when the dump predates the staging table.
_CAPTURE_FTS_SQL = """CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(
  work_slug,
  chapter_slug,
  title,
  body_text,
  tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS serialstead_fts_backup (
  version_id INTEGER PRIMARY KEY,
  body_text TEXT
);
INSERT OR IGNORE INTO serialstead_fts_backup (version_id, body_text)
SELECT cv.id, f.body_text
  FROM chapters_fts f
  JOIN works w ON w.slug = f.work_slug
  JOIN chapters c ON c.work_id = w.id AND c.slug = f.chapter_slug
  JOIN chapter_versions cv ON cv.id = c.active_version_id
 WHERE c.archived_at IS NULL AND w.archived_at IS NULL AND cv.storage_mode = 'r2';
"""

DROP_FTS_SQL = _CAPTURE_FTS_SQL + "DROP TABLE IF EXISTS chapters_fts;\n"

RECREATE_FTS_SQL = _CAPTURE_FTS_SQL + """DELETE FROM chapters_fts;
INSERT INTO chapters_fts (work_slug, chapter_slug, title, body_text)
SELECT w.slug, c.slug, c.title, COALESCE(cv.body_text, b.body_text, '')
  FROM chapters c
  JOIN works w ON w.id = c.work_id
  JOIN chapter_versions cv ON cv.id = c.active_version_id
  LEFT JOIN serialstead_fts_backup b ON b.version_id = cv.id
 WHERE c.archived_at IS NULL AND w.archived_at IS NULL;
DROP TABLE serialstead_fts_backup;
"""


def d1_export_workflow(
    db: str,
    out_file: Path,
    *,
    remote: bool,
    wrangler_bin: str,
    config: str | None = None,
) -> str:
    """Return a copy-pasteable shell script implementing the safe export dance.

    Steps: drop chapters_fts -> `wrangler d1 export` (schema + data) -> recreate
    and repopulate chapters_fts. The export is attempted with the schema because
    the virtual table has already been dropped, so the dump is self-contained.

    `config` points Wrangler at a config file with the real binding ids (the
    committed wrangler.jsonc keeps placeholders, so it must not be used here).
    """
    scope = "--remote" if remote else "--local"
    config_args = f"--config {shlex.quote(config)}" if config else ""
    return f"""#!/usr/bin/env bash
# Generated by scripts/library_cli.py export --mode d1-workflow
#
# D1 cannot export a database that contains virtual tables, so this:
#   1. saves R2 excerpts, then drops chapters_fts,
#   2. exports schema + data,
#   3. recreates and repopulates chapters_fts.
# If step 2 fails, step 3 still runs.
set -euo pipefail

WRANGLER={shlex.quote(wrangler_bin)}
DB={shlex.quote(db)}
OUT={shlex.quote(str(out_file))}
SCOPE="{scope}"
CONFIG=({config_args})

restore_index() {{
  "$WRANGLER" d1 execute "$DB" $SCOPE "${{CONFIG[@]}}" --yes --command "$(cat <<'SQL'
{RECREATE_FTS_SQL}SQL
)"
}}

# 1. Save R2 excerpts and drop the virtual table.
trap restore_index EXIT
trap 'exit 1' HUP INT TERM
"$WRANGLER" d1 execute "$DB" $SCOPE "${{CONFIG[@]}}" --yes --command "$(cat <<'SQL'
{DROP_FTS_SQL}SQL
)"

# 2. Export schema + data.
if ! "$WRANGLER" d1 export "$DB" $SCOPE "${{CONFIG[@]}}" --output "$OUT" --skip-confirmation; then
  echo "Export failed — restoring the search index..." >&2
  exit 1
fi
test -s "$OUT"

# 3. Recreate and repopulate the FTS index.
trap - EXIT
restore_index

echo "Exported to $OUT and rebuilt chapters_fts."
"""


def backup_restore_readme(db: str, *, bucket: str | None = None) -> str:
    """Human-readable restore instructions shipped alongside a D1 export."""
    return f"""# Restoring this backup

The source used D1 `{db}` and R2 `{bucket or 'unspecified'}`. Keep the original
files until you have checked the restored library. Use a fresh, empty database
and private bucket. Put their bindings in a separate Wrangler config.

From the extracted backup directory, set `REPO` to the checkout's absolute path,
`CONFIG` to the new config's absolute path and `DB` to the new database name.
Use the Wrangler installed by `npm ci`. The commands below target remote storage.
For a local rehearsal replace every `--remote` with `--local`.

```bash
set -eu
CLI="$REPO/scripts/library_cli.py"
WRANGLER="$REPO/node_modules/.bin/wrangler"
if [ -f r2/r2-manifest.json ]; then
  python3 "$CLI" export --mode r2-verify --out-dir r2 --export-file d1-export.sql
  python3 "$CLI" export --mode r2-restore --out-dir r2 --config "$CONFIG" --remote
fi
"$WRANGLER" d1 execute "$DB" --config "$CONFIG" --remote --file=d1-export.sql
"$WRANGLER" d1 execute "$DB" --config "$CONFIG" --remote --file=rebuild-fts.sql
"$WRANGLER" d1 execute "$DB" --config "$CONFIG" --remote --command "
  SELECT (SELECT COUNT(*) FROM works) AS works,
         (SELECT COUNT(*) FROM chapter_versions) AS versions,
         (SELECT COUNT(*) FROM chapters_fts) AS fts"
```

The dump contains the schema. Do not apply `schema.sql` first. If you have a
D1-only backup, recover any referenced R2 objects separately. A failed hash
check may require an earlier backup or original chapter files.

Before switching over, check chapter history, search, media, bookmarks and
reading progress. Use a separate `--state-dir` for the restored library.
If search rebuild was interrupted, rerun just the `rebuild-fts.sql` command
against the affected database.
"""


# ---- Parse a D1 export .sql --------------------------------------------------
_INSERT_RE = re.compile(
    r"^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+[`\"\[]?(\w+)[`\"\]]?\s*(?:\(([^)]*)\))?\s*VALUES\s*\((.*)\)\s*$",
    re.IGNORECASE | re.DOTALL,
)

# Column order used by SQLite `.dump` style INSERTs that omit the column list.
TABLE_COLUMNS = {
    "works": [
        "id", "slug", "title", "author", "kind", "status", "summary", "cover_r2_key",
        "word_count_total", "archived_at", "created_at", "updated_at",
    ],
    "chapters": [
        "id", "work_id", "volume_num", "volume_label", "chapter_number", "slug", "title",
        "active_version_id", "archived_at", "updated_at",
    ],
    "chapter_versions": [
        "id", "chapter_id", "version_num", "content_hash", "storage_mode", "body_text",
        "r2_key", "word_count", "source_filename", "created_at",
    ],
    "work_covers": ["id", "work_id", "r2_key", "created_at"],
    "paragraph_illustrations": [
        "id", "chapter_id", "paragraph_index", "r2_key", "prompt", "created_at", "updated_at",
    ],
}


def split_sql_statements(sql: str) -> list[str]:
    """Split on semicolons outside single-quoted strings."""
    out, buf, in_str, i = [], [], False, 0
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
            i = len(sql) if nl < 0 else nl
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


@dataclass
class ParsedExport:
    works: dict[str, dict] = field(default_factory=dict)
    chapters: list[dict] = field(default_factory=list)
    versions: list[dict] = field(default_factory=list)
    illustrations: list[dict] = field(default_factory=list)
    covers: list[dict] = field(default_factory=list)


def parse_d1_export(sql_text: str) -> ParsedExport:
    """Read the library rows in a D1 dump without executing any supplied SQL."""
    parsed = ParsedExport()
    lists = {
        "chapters": parsed.chapters,
        "chapter_versions": parsed.versions,
        "paragraph_illustrations": parsed.illustrations,
        "work_covers": parsed.covers,
    }
    for statement in split_sql_statements(sql_text):
        target = re.match(r'^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+["`\[]?(\w+)', statement, re.I)
        if not target:
            continue
        table = target.group(1).lower()
        if table != "works" and table not in lists:
            continue
        match = _INSERT_RE.fullmatch(statement)
        if not match:
            raise CliError(f"Malformed INSERT for {table} in D1 export")
        if match.group(2):
            columns = [c.strip().strip("`\"[]").lower() for c in match.group(2).split(",")]
        else:
            columns = TABLE_COLUMNS[table]
        values = _parse_values(match.group(3))
        if values is None or len(values) != len(columns):
            raise CliError(f"Unsupported or incomplete INSERT for {table} in D1 export")
        row = dict(zip(columns, values))
        if table == "works":
            parsed.works[str(row.get("slug"))] = row
        else:
            lists[table].append(row)
    return parsed


# Wrangler encodes line breaks as replace(replace('...', '\r', char(13)), '\n', char(10)).
# Accept only literal values and those two wrappers, never arbitrary SQL expressions.
_VALUE = re.compile(
    r"\s*(?:(?P<wrap>(?:replace\s*\(\s*){0,2})'(?P<text>[^']*(?:''[^']*)*)'"
    r"|(?P<null>NULL)|(?P<number>-?\d+(?:\.\d+)?(?:e[+-]?\d+)?))",
    re.I,
)
_LINE_BREAK = re.compile(r"\s*,\s*'\\([rn])'\s*,\s*char\s*\(\s*(10|13)\s*\)\s*\)", re.I)
_SEPARATOR = re.compile(r"\s*(,|$)")


def _parse_values(raw: str) -> list | None:
    values = []
    pos = 0
    while match := _VALUE.match(raw, pos):
        pos = match.end()
        if match["text"] is not None:
            value = match["text"].replace("''", "'")
            for _ in range(match["wrap"].count("(")):
                replacement = _LINE_BREAK.match(raw, pos)
                if not replacement:
                    return None
                value = value.replace("\\" + replacement[1], chr(int(replacement[2])))
                pos = replacement.end()
        elif match["null"]:
            value = None
        else:
            number = match["number"]
            value = float(number) if "." in number or "e" in number.lower() else int(number)
        values.append(value)
        separator = _SEPARATOR.match(raw, pos)
        if not separator:
            return None
        if not separator[1]:
            return values
        pos = separator.end()
    return None


def rebuild_from_export(sql_path: Path, out_dir: Path) -> ExportResult:
    try:
        parsed = parse_d1_export(sql_path.read_text(encoding="utf-8"))
    except (UnicodeError, OSError) as exc:
        raise CliError(f"Cannot read D1 export {sql_path}: {exc}") from exc
    if not parsed.works or not parsed.chapters:
        raise CliError("No works or chapters found in D1 export")
    ensure_dir(out_dir)
    result = ExportResult(out_dir=out_dir)

    chapter_by_id = {row.get("id"): row for row in parsed.chapters}
    active_by_chapter: dict = {}
    for v in parsed.versions:
        cid = v.get("chapter_id")
        if cid in chapter_by_id and chapter_by_id[cid].get("active_version_id") == v.get("id"):
            active_by_chapter[cid] = v

    by_work: dict[str, list[dict]] = {}
    for cid, chapter in chapter_by_id.items():
        if chapter.get("archived_at"):
            continue
        by_work.setdefault(str(chapter.get("work_id")), []).append(chapter)

    for work_id, chapters in by_work.items():
        work = next((w for w in parsed.works.values() if str(w.get("id")) == str(work_id)), None)
        if not work:
            result.warnings.append(f"work id {work_id} missing from export")
            continue
        files: list[ChapterFile] = []
        for ch in sorted(chapters, key=lambda c: (c.get("volume_num") or 1, c.get("chapter_number") or 0)):
            version = active_by_chapter.get(ch.get("id"))
            if not version:
                result.warnings.append(f"{ch.get('slug')}: active version missing from export")
                continue
            if version.get("storage_mode") == "r2":
                result.warnings.append(
                    f"{ch.get('slug')}: body lives in R2 ({version.get('r2_key')}); fetch it from MEDIA_BUCKET"
                )
                continue
            body = version.get("body_text")
            if not isinstance(body, str) or not body:
                result.warnings.append(f"{ch.get('slug')}: missing inline body in export")
                continue
            files.append(
                ChapterFile(
                    path=Path(f"{int(ch.get('chapter_number') or 1):03d}-{ch.get('slug')}.md"),
                    rel_path=f"{int(ch.get('chapter_number') or 1):03d}-{ch.get('slug')}.md",
                    slug=str(ch.get("slug")),
                    number=int(ch.get("chapter_number") or 1),
                    title=str(ch.get("title") or "Untitled"),
                    volume_num=int(ch.get("volume_num") or 1),
                    volume_label=ch.get("volume_label"),
                    text=body if body.endswith("\n") else body + "\n",
                )
            )
        if not files:
            continue
        safe_slug = slugify(str(work.get("slug")), fallback="work")
        source = WorkSource(
            directory=out_dir / safe_slug,
            slug=safe_slug,
            title=str(work.get("title") or "Untitled"),
            author=work.get("author"),
            kind=str(work.get("kind") or "novel"),
            status=str(work.get("status") or "completed"),
            summary=work.get("summary"),
            lang=work.get("lang"),
            chapters=files,
        )
        write_work_dir(out_dir, source, overwrite=True)
        result.works += 1
        result.chapters += len(files)

    for path in out_dir.rglob("*.md"):
        result.bytes += path.stat().st_size
    return result


def backup_state(state_path: Path, out_dir: Path) -> Path:
    """Snapshot committed ingest state, including rows still in SQLite's WAL."""
    ensure_dir(out_dir)
    if not state_path.exists():
        raise CliError(f"state file not found: {state_path}")
    target = out_dir / f"ingest_state-{utcnow().replace(':', '').replace('-', '')}.sqlite3"
    try:
        with closing(sqlite3.connect(state_path)) as source, closing(sqlite3.connect(target)) as dest:
            source.backup(dest)
    except sqlite3.Error as exc:
        raise CliError(f"Cannot snapshot ingest state: {exc}") from exc
    return target

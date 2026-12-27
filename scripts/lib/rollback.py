"""`rollback`: re-point a chapter at a previous immutable version (+ FTS resync).

The rollback is expressed as SQL so it can be reviewed, applied by the CLI, or
applied by the Worker API. It never deletes history.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .sqlgen import BatchWriter, activate_version_sql, fts_delete_sql, fts_insert_sql, update_word_count_sql
from .state import IngestState
from .util import CliError, ensure_dir, new_run_id, utcnow, write_text_atomic
from .wrangler import Wrangler


@dataclass
class RollbackResult:
    work_slug: str
    chapter_slug: str
    version_num: int
    sql_path: Path | None = None
    content_hash: str | None = None
    word_count: int = 0
    storage_mode: str = "inline"


def plan_rollback(
    *,
    work_slug: str,
    chapter_slug: str,
    version_num: int,
    state: IngestState,
    out_dir: Path,
    body_text: str | None = None,
    chapter_title: str | None = None,
    force: bool = False,
) -> RollbackResult:
    """Emit SQL for a rollback.

    `body_text` is required to resync FTS when the target version is inline;
    the CLI fetches it from the staging tree (or the caller supplies it from D1).
    """
    ensure_dir(out_dir)
    known = [v for v in state.versions_for(work_slug, chapter_slug) if int(v["version_num"]) == int(version_num)]
    if not known and not force:
        raise CliError(
            f"{work_slug}/{chapter_slug} has no local record of v{version_num}",
            hint="Sync state by running ingest --db, or pass --force to emit the rollback without local metadata.",
        )
    record = known[0] if known else None
    storage_mode = str(record["storage_mode"]) if record else ("inline" if body_text is not None else "r2")
    title = chapter_title or chapter_slug.replace("-", " ").title()

    writer = BatchWriter(out_dir, prefix="rollback")
    now = utcnow()
    writer.add(activate_version_sql(
        work_slug=work_slug, chapter_slug=chapter_slug, version_num=version_num, now=now
    ), label=f"activate {work_slug}/{chapter_slug} v{version_num}")
    writer.add(fts_delete_sql(work_slug, chapter_slug), label="fts clear")
    if storage_mode == "inline" and body_text is not None:
        writer.add(fts_insert_sql(work_slug, chapter_slug, title, body_text), label="fts rebuild")
    writer.add(update_word_count_sql(work_slug), label=f"wordcount {work_slug}")
    writer.close()
    path = out_dir / "rollback.sql"
    if not path.exists():
        files = sorted(out_dir.glob("rollback_*.sql"))
        if files:
            write_text_atomic(path, files[-1].read_text(encoding="utf-8"))
    return RollbackResult(
        work_slug=work_slug,
        chapter_slug=chapter_slug,
        version_num=version_num,
        sql_path=path if path.exists() else (sorted(out_dir.glob("rollback_*.sql")) or [None])[-1],
        content_hash=str(record["content_hash"]) if record else None,
        word_count=int(record["word_count"]) if record else 0,
        storage_mode=storage_mode,
    )


def apply_rollback(wrangler: Wrangler, result: RollbackResult, *, state: IngestState, run_id: str) -> None:
    files = sorted(result.sql_path.parent.glob("rollback_*.sql")) if result.sql_path else []
    if not files:
        raise CliError("no rollback SQL was generated")
    for path in files:
        wrangler.execute_file(path)
    target = next(
        (v for v in state.versions_for(result.work_slug, result.chapter_slug)
         if int(v["version_num"]) == int(result.version_num)),
        None,
    )
    with state.tx() as conn:
        if target is None:
            conn.execute(
                "UPDATE chapters SET version_num = ?, updated_at = ? WHERE work_slug = ? AND slug = ?",
                (result.version_num, utcnow(), result.work_slug, result.chapter_slug),
            )
        else:
            conn.execute(
                "UPDATE chapters SET version_num = ?, content_hash = ?, word_count = ?, "
                "storage_mode = ?, r2_key = ?, updated_at = ? WHERE work_slug = ? AND slug = ?",
                (
                    result.version_num,
                    target["content_hash"],
                    int(target["word_count"]),
                    target["storage_mode"],
                    target["r2_key"],
                    utcnow(),
                    result.work_slug,
                    result.chapter_slug,
                ),
            )
    state.log_event(
        "rollback",
        run_id=run_id,
        work_slug=result.work_slug,
        chapter_slug=result.chapter_slug,
        detail={"version": result.version_num},
    )

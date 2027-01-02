#!/usr/bin/env python3
"""library_cli.py — local toolkit for the private read-only library.

Subcommands:
    bootstrap   guided first-time bulk import (scan → review plan → apply)
    crawl       fetch a work's chapters from a URL into the canonical tree
    ingest      incremental sync from the canonical source tree
    rollback    re-point a chapter at a previous version (+ FTS resync)
    export      back up content and/or state without git
    status      show local state, runs and pending batches

Cloudflare writes go through `wrangler d1 execute` / `wrangler r2 object put`
so no credentials are handled here. Alternatively pass `--data-dir DIR` (or
`--sqlite PATH [--media-dir DIR]`) to write directly to a local SQLite file and
media directory without Wrangler. Content never goes through git.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from lib import bootstrap as bs  # noqa: E402
from lib.bootstrap import load_plan  # noqa: E402
from lib import crawl as cw  # noqa: E402
from lib.crawlplan import discovery_from_plan, load_crawl_plan, render_plan  # noqa: E402
from lib import export as ex  # noqa: E402
from lib import r2backup as rb2  # noqa: E402
from lib import ingest as ing  # noqa: E402
from lib import local_target as lt  # noqa: E402
from lib import rollback as rb  # noqa: E402
from lib.discovery import discover  # noqa: E402
from lib.state import IngestState, default_state_path  # noqa: E402
from lib.util import (  # noqa: E402
    CliError,
    STATE_FILENAME,
    ensure_outside,
    human_bytes,
    print_json,
    slugify,
    utcnow,
    write_text_atomic,
)
from lib.wrangler import (  # noqa: E402
    Wrangler,
    ensure_wrangler_config,
    find_wrangler,
    import_bindings,
    resolve_r2_bucket,
)

ROOT = SCRIPT_DIR.parent
DEFAULT_SCHEMA = ROOT / "schema.sql"


# ---- Output helpers -----------------------------------------------------------
class Out:
    def __init__(self, json_mode: bool = False, quiet: bool = False):
        self.json = json_mode
        self.quiet = quiet
        self._tables: list[dict] = []

    def info(self, msg: str = "") -> None:
        if not self.json and not self.quiet:
            print(msg)

    def warn(self, msg: str) -> None:
        if not self.json:
            print(f"warning: {msg}", file=sys.stderr)

    def data(self, payload) -> None:
        if self.json:
            if self._tables:
                if isinstance(payload, dict):
                    payload = {**payload, "tables": self._tables}
                else:
                    payload = {"result": payload, "tables": self._tables}
            print_json(payload)
        elif not self.quiet and isinstance(payload, (dict, list)):
            print_json(payload)

    def table(self, rows: list[list[str]], headers: list[str]) -> None:
        if self.json:
            self._tables.append({"headers": headers, "rows": rows})
            return
        if not rows:
            return
        widths = [len(h) for h in headers]
        for row in rows:
            for i, cell in enumerate(row):
                widths[i] = max(widths[i], len(str(cell)))
        line = "  ".join(h.ljust(widths[i]) for i, h in enumerate(headers))
        if not self.quiet:
            print(line)
            print("  ".join("-" * w for w in widths))
        for row in rows:
            if not self.quiet:
                print("  ".join(str(c).ljust(widths[i]) for i, c in enumerate(row)))


def fail(message: str, hint: str | None = None, code: int = 1) -> int:
    print(f"error: {message}", file=sys.stderr)
    if hint:
        print(hint, file=sys.stderr)
    return code


# ---- Shared argument groups ---------------------------------------------------
def add_wrangler_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("D1 / wrangler")
    group.add_argument("--db", metavar="NAME", help="D1 database name (e.g. library)")
    group.add_argument("--remote", action="store_true", help="Target the remote D1 database (default: local)")
    group.add_argument("--wrangler-bin", metavar="PATH", help="wrangler executable (default: node_modules/.bin/wrangler)")
    group.add_argument("--config", metavar="PATH", help="Wrangler config for both D1 and R2")
    group.add_argument("--schema", metavar="PATH", default=str(DEFAULT_SCHEMA), help="schema.sql path (bootstrap)")
    group.add_argument("--verbose", "-v", action="store_true", help="echo wrangler commands")
    local = parser.add_argument_group("Local target (no wrangler)")
    local.add_argument("--sqlite", metavar="PATH", help="local SQLite database path (replaces Wrangler/D1)")
    local.add_argument("--media-dir", metavar="DIR", help="local media directory (with --sqlite)")
    local.add_argument(
        "--data-dir",
        metavar="DIR",
        help=f"local data directory (<dir>/{lt.DATA_DB_NAME} + <dir>/{lt.DATA_MEDIA_NAME})",
    )


def has_local_target(args: argparse.Namespace) -> bool:
    return bool(
        getattr(args, "data_dir", None)
        or getattr(args, "sqlite", None)
        or getattr(args, "media_dir", None)
    )


def make_local_target(args: argparse.Namespace, state: IngestState, out: Out) -> lt.LocalTarget:
    if getattr(args, "remote", False):
        raise CliError(
            "--remote cannot be combined with --sqlite/--media-dir/--data-dir",
            hint="Local targets always use the local SQLite file; drop --remote.",
        )
    db_path, media_dir = lt.resolve_local_paths(
        sqlite=getattr(args, "sqlite", None),
        media_dir=getattr(args, "media_dir", None),
        data_dir=getattr(args, "data_dir", None),
    )
    bucket = "local" if media_dir is not None else None
    state.bind_target(json.dumps(["local", str(db_path), str(media_dir) if media_dir else None]))
    out.info(
        f"Target: local SQLite {db_path}, media {media_dir or 'disabled'}"
    )
    return lt.LocalTarget(
        db_path,
        media_dir,
        bucket=bucket,
        verbose=bool(getattr(args, "verbose", False)),
        fts_tokenizer=getattr(args, "fts_tokenizer", None),
    )


def make_target(args: argparse.Namespace, state: IngestState, out: Out) -> Wrangler | lt.LocalTarget:
    if has_local_target(args):
        return make_local_target(args, state, out)
    return make_wrangler(args, state, out)


def make_wrangler(args: argparse.Namespace, state: IngestState, out: Out) -> Wrangler:
    if not getattr(args, "db", None):
        raise CliError("--db is required when applying to D1", hint="Example: --db library")
    bin_path = find_wrangler(args.wrangler_bin) if args.wrangler_bin else find_wrangler()
    # Remote commands need the rendered config (real binding ids); the committed
    # wrangler.jsonc only has placeholders, which Cloudflare rejects with 7404.
    config = ensure_wrangler_config(
        explicit=getattr(args, "config", None),
        remote=bool(getattr(args, "remote", False)),
    )
    config = (config or ROOT / "wrangler.jsonc").expanduser().resolve()
    bucket = getattr(args, "r2_bucket", None) or os.environ.get("LIBRARY_R2_BUCKET") or os.environ.get("R2_BUCKET_NAME")
    database_id, bucket = import_bindings(config, args.db, remote=args.remote, bucket=bucket or None)
    scope = "remote" if args.remote else "local"
    # Wrangler keeps local storage relative to the selected project.
    local_root = None if args.remote else str(config.parent)
    state.bind_target(json.dumps([scope, database_id, bucket, local_root]))
    out.info(f"Target: {scope} D1 {args.db} ({database_id}), R2 {bucket or 'disabled'}")
    return Wrangler(
        bin=bin_path,
        extra_args=("--config", str(config)),
        bucket=bucket,
        db=args.db,
        cwd=ROOT,
        remote=bool(getattr(args, "remote", False)),
        verbose=bool(getattr(args, "verbose", False)),
    )


def resolve_state(args: argparse.Namespace) -> IngestState:
    base = Path(args.state_dir).expanduser() if getattr(args, "state_dir", None) else ROOT
    path = default_state_path(base)
    return IngestState(path)


# ---- bootstrap ----------------------------------------------------------------
def cmd_bootstrap(args: argparse.Namespace, out: Out) -> int:
    raw_dir = Path(args.raw_dir).expanduser().resolve()
    stage_dir = Path(args.stage_dir).expanduser().resolve()
    plan_path = Path(args.plan).expanduser() if args.plan else (Path.cwd() / bs.PLAN_FILENAME)
    plan_path = plan_path.resolve()

    if not raw_dir.exists():
        return fail(f"raw directory not found: {raw_dir}", "Pass --raw-dir <dir> with your loose files.")

    # The raw folder is read-only input: never stage, emit, or checkpoint inside it.
    try:
        ensure_outside(raw_dir, stage_dir, "--raw-dir", "--stage-dir")
        if args.out_dir:
            ensure_outside(raw_dir, Path(args.out_dir).expanduser(), "--raw-dir", "--out-dir")
        ensure_outside(raw_dir, plan_path, "--raw-dir", "--plan")
    except CliError as exc:
        return fail(str(exc), exc.hint)

    state = resolve_state(args)
    run_id = bs.new_run_id("bootstrap")

    # ---- scan / stage / apply ----
    if args.apply and not plan_path.exists():
        return fail(
            f"plan not found: {plan_path}",
            "Run the bootstrap scan first, review the generated plan, then pass --apply.",
        )

    if not args.apply and not args.stage:
        # Scan & (re)generate the plan. Never clobber an edited plan silently.
        if plan_path.exists() and not args.force_plan:
            out.warn(f"plan already exists: {plan_path} (not overwritten; pass --force-plan to regenerate)")
            return _show_plan(plan_path, out, args)
        out.info(f"Scanning {raw_dir} …")
        report = discover(raw_dir, per_file=args.per_file, clean=not args.no_clean)
        summary = report.summary()
        out.table(
            [
                ["works", summary["works"]],
                ["  novels", summary["novels"]],
                ["  articles", summary["articles"]],
                ["  notes", summary["notes"]],
                ["chapters (proposed)", summary["chapters"]],
                ["text files", summary["text_files"]],
                ["media files", summary["media_files"]],
                ["total size", human_bytes(summary["total_bytes"])],
                ["encodings", ", ".join(f"{k}×{v}" for k, v in summary["encodings"].items()) or "—"],
                ["duplicates", summary["duplicates"]],
                ["unreadable", summary["unreadable"]],
                ["skipped", summary["skipped"]],
            ],
            ["metric", "value"],
        )

        if report.unreadable:
            out.info("\nUnreadable files:")
            for item in report.unreadable[:10]:
                out.info(f"  - {item['path']}: {item['reason']}")
            if len(report.unreadable) > 10:
                out.info(f"  … and {len(report.unreadable) - 10} more")

        if report.duplicates:
            out.info("\nDuplicate content (same SHA-256):")
            for dup in report.duplicates[:8]:
                out.info(f"  - {', '.join(dup['paths'])}")

        plan = bs.build_plan(
            report,
            stage_dir,
            force_kind=args.kind,
            per_file=args.per_file,
            split_pattern=args.split_pattern,
            split_literal=args.split_literal,
        )
        plan_path.parent.mkdir(parents=True, exist_ok=True)
        plan_path.write_text(plan.to_yaml(), encoding="utf-8")

        rows = []
        for work in plan.works:
            rows.append([
                work.slug,
                work.kind,
                work.status,
                len(work.sources),
                "split" if work.split_pattern or work.split_literal or work.split_strategy == "headings" else "—",
            ])
        out.table(rows, ["slug", "kind", "status", "files", "split"])

        out.info(f"\nPlan written to {plan_path}")
        out.info("Next steps:")
        out.info(f"  1. Review/edit {plan_path.name} (titles, kinds, tags, split rules).")
        out.info("  2. Stage a preview:")
        out.info(f"       python3 scripts/library_cli.py bootstrap --raw-dir {raw_dir} --stage-dir {stage_dir} \\")
        out.info(f"         --plan {plan_path} --stage")
        out.info("  3. Apply to D1:")
        out.info(f"       python3 scripts/library_cli.py bootstrap --raw-dir {raw_dir} --stage-dir {stage_dir} \\")
        out.info(f"         --plan {plan_path} --apply --db {args.db or '<db>'} [--remote]")
        state.close()
        if args.json:
            out.data({"plan": str(plan_path), "audit": summary, "works": [w.to_dict() for w in plan.works]})
        return 0

    plan = load_plan(plan_path)
    # The plan records the grouping mode, so a follow-up --stage/--apply keeps
    # treating each file as its own work even without repeating the flag.
    per_file = bool(args.per_file or getattr(plan, "per_file", False))
    if not any(w.enabled for w in plan.works):
        state.close()
        return fail("every work in the plan is disabled", f"Edit {plan_path} and set enabled: true")

    if args.stage and not args.apply:
        report = discover(raw_dir, per_file=per_file, clean=not args.no_clean)
        staged = bs.stage_plan(plan, report, stage_dir=stage_dir, overwrite=args.overwrite)
        out.info(f"Staged {len(staged)} work(s) into {stage_dir}")
        for sw in staged:
            out.info(f"  - {sw.source.slug}: {len(sw.source.chapters)} chapter(s)")
        state.close()
        if args.json:
            out.data({"stage_dir": str(stage_dir), "works": [sw.source.slug for sw in staged]})
        return 0

    # ---- apply ----
    if not args.db and not has_local_target(args):
        state.close()
        return fail(
            "--db is required with --apply (or pass --data-dir/--sqlite for a local target)",
            "Example: --apply --db library [--remote]  or  --apply --data-dir ./data",
        )

    wrangler = make_target(args, state, out)
    out_dir = Path(args.out_dir).expanduser().resolve() if args.out_dir else (stage_dir / "_sql")
    if args.resume:
        latest = state.latest_resumable_run("bootstrap")
        if latest:
            if latest["source_dir"] != str(raw_dir) or latest["out_dir"] != str(out_dir):
                raise CliError("Resume requires the original --raw-dir and --out-dir.")
            run_id = str(latest["id"])
            out.info(f"Resuming run {run_id}")
        else:
            out.warn(
                "no resumable run found; starting a new one. "
                "Check --state-dir/--out-dir: the checkpoint DB and the batch files must be the ones "
                "the interrupted run used."
            )

    out_dir.mkdir(parents=True, exist_ok=True)
    r2_bucket = wrangler.bucket

    try:
        result = bs.run_full_bootstrap(
            raw_dir=raw_dir,
            stage_dir=stage_dir,
            plan_path=plan_path,
            out_dir=out_dir,
            state=state,
            wrangler=wrangler,
            schema_path=Path(args.schema) if args.schema else None,
            r2_bucket=r2_bucket,
            r2_spillover=args.r2_spillover,
            apply=True,
            remote=args.remote,
            fts_tokenizer=args.fts_tokenizer,
            run_id=run_id,
            resume=args.resume,
            progress=not args.quiet,
            per_file=per_file,
            clean=not args.no_clean,
            generated_covers=not args.no_generated_covers,
        )
    except CliError as exc:
        # Keep the metadata a later `--resume` needs (`expected`, batch list);
        # marking the run failed used to overwrite it with just the error.
        details: dict = {}
        row = state.get_run(run_id)
        if row and row["details"]:
            try:
                details = json.loads(row["details"])
            except (TypeError, json.JSONDecodeError):
                details = {}
        details["error"] = str(exc)
        state.update_run_details(run_id, details)
        resumable = bool(details.get("batches")) or bool(state.pending_batches(run_id))
        state.finish_run(run_id, "interrupted" if resumable else "failed")
        state.close()
        return fail(str(exc), exc.hint, exc.exit_code)

    out.info("")
    expected = result.get("expected") or {}
    if expected.get("works"):
        out.info(f"Bootstrap complete: {expected['works']} work(s), "
                 f"{expected.get('chapters', 0)} chapter(s), {len(result['batches'])} batch(es)")
    else:
        out.info(f"Bootstrap complete (resumed): {len(result['batches'])} batch(es) "
                 "replayed from checkpoints")
    verify = result.get("verify") or {}
    if verify:
        out.table(
            [[k, v.get("expected"), v.get("actual"), "ok" if v.get("ok") else "MISMATCH"]
             for k, v in verify.items() if not k.startswith("_")],
            ["table", "expected", "actual", "status"],
        )
    if result.get("uploads"):
        if r2_bucket:
            out.info(f"R2 assets uploaded: {len(result['uploads'])}")
        else:
            out.warn(
                f"{len(result['uploads'])} media asset(s) were not uploaded: no R2 bucket configured. "
                "Pass --r2-bucket <bucket-name> and re-run, or set LIBRARY_R2_BUCKET."
            )
    state.close()
    if args.json:
        out.data(result)
    return 0


def _show_plan(plan_path: Path, out: Out, args: argparse.Namespace) -> int:
    plan = load_plan(plan_path)
    out.table(
        [[w.slug, w.kind, w.status, len(w.sources), "yes" if w.enabled else "no"] for w in plan.works],
        ["slug", "kind", "status", "files", "enabled"],
    )
    out.info(f"\nPlan: {plan_path}")
    out.info("Stage with --stage, or apply with --apply --db <name>.")
    if args.json:
        out.data({"plan": str(plan_path), "works": [w.to_dict() for w in plan.works]})
    return 0


# ---- ingest -------------------------------------------------------------------
def cmd_ingest(args: argparse.Namespace, out: Out) -> int:
    source_dir = Path(args.source).expanduser().resolve()
    out_dir = Path(args.out_dir).expanduser().resolve() if args.out_dir else ROOT / "out"
    if not source_dir.exists():
        return fail(f"source directory not found: {source_dir}")
    # Writes (batches, split parts, spillover bodies) must never land in the
    # source tree; `ingest --overwrite` could otherwise damage chapter files.
    try:
        ensure_outside(source_dir, out_dir, "--source", "--out-dir")
    except CliError as exc:
        return fail(str(exc), exc.hint)
    state = resolve_state(args)
    use_target = bool(args.db or has_local_target(args))
    wrangler = make_target(args, state, out) if use_target else None
    r2_bucket = wrangler.bucket if wrangler else (
        args.r2_bucket or os.environ.get("LIBRARY_R2_BUCKET") or resolve_r2_bucket("MEDIA_BUCKET")
    )

    try:
        result = ing.run_ingest(
            source_dir=source_dir,
            out_dir=out_dir,
            state=state,
            wrangler=wrangler,
            prune=args.prune,
            allow_empty_prune=args.allow_empty_prune,
            split_pattern=args.split_pattern,
            split_literal=args.split_literal,
            r2_spillover=args.r2_spillover,
            r2_bucket=r2_bucket,
            dry_run=args.dry_run,
            mark_applied=args.mark_applied,
            sync_state=use_target,
            progress=not args.quiet,
            clean=not args.no_clean,
            generated_covers=not args.no_generated_covers,
        )
    except CliError as exc:
        state.close()
        return fail(str(exc), exc.hint, exc.exit_code)

    summary = result["summary"]
    out.info("")
    out.table(
        [
            ["works changed", summary["works_changed"]],
            ["added", summary["added"]],
            ["updated", summary["updated"]],
            ["pruned", summary["pruned"]],
            ["unchanged", summary["unchanged"]],
            ["files scanned", summary["files_scanned"]],
        ],
        ["metric", "value"],
    )
    for warning in summary.get("warnings") or []:
        out.warn(warning)

    fold = result.get("tag_fold") or []
    if fold:
        out.info(f"\nTag names folded to one canonical shape ({len(fold)}):")
        out.table([[s["from"], ", ".join(s["to"])] for s in fold], ["was", "now"])

    if args.dry_run and result.get("changes"):
        out.info("\nPlanned changes:")
        out.table(
            [[c["work"], c["chapter"], c["action"], c["version"], human_bytes(c["bytes"])] for c in result["changes"]],
            ["work", "chapter", "action", "version", "size"],
        )
    elif result.get("sql"):
        out.info(f"\nSQL written to {result['sql']} ({result.get('statements', 0)} statements)")
        if result.get("apply"):
            if result["apply"].get("manual"):
                out.info("Local state marked as applied (SQL was run manually).")
            else:
                out.info(f"Applied {result['apply'].get('applied_batches', 0)} batch(es) to D1")
        elif not result.get("state_recorded"):
            out.warn(
                "Local state was NOT advanced. Apply the SQL (wrangler d1 execute --file ...), then re-run "
                "with --mark-applied (or next time use --db to apply directly)."
            )
        if result.get("uploads"):
            out.info(f"R2 uploads: {len(result['uploads'])}")
    else:
        out.info("\nNo changes.")
    state.close()
    if args.json:
        out.data(result)
    return 0


# ---- crawl --------------------------------------------------------------------
def _crawl_fetcher(args: argparse.Namespace) -> cw.Fetcher:
    return cw.Fetcher(
        timeout=args.timeout,
        delay=args.delay,
        max_page_bytes=args.max_page_bytes,
        retries=args.retries,
        cookie=args.cookie or os.environ.get("LIBRARY_CRAWL_COOKIE") or None,
    )


def _ingest_hint(stage_dir: Path, slug: str) -> str:
    return (
        f"python3 scripts/library_cli.py ingest --source {stage_dir} --out-dir ./out --dry-run\n"
        f"  then review {stage_dir / slug}/work.yaml and re-run without --dry-run"
    )


CRAWL_PLAN_SHAPES = (
    "Valid shapes:\n"
    "  crawl --url URL --plan PATH       # write an editable discovery plan (fetches nothing)\n"
    "  crawl --plan PATH --stage-dir DIR # fetch the chapters of the edited plan (the plan owns the URL)\n"
    "  crawl --url URL --stage-dir DIR   # discover and fetch in one go"
)


def _crawl_options(args: argparse.Namespace, stage_dir: Path, *, slug: str | None = None) -> cw.CrawlOptions:
    return cw.CrawlOptions(
        stage_dir=stage_dir,
        slug=slug if slug is not None else args.slug,
        max_chapters=args.max_chapters,
        max_total_bytes=args.max_total_bytes,
        only_free=not args.include_locked,
        clean=not args.no_clean,
        resume=not args.no_resume,
        overwrite=args.overwrite,
        progress=not args.quiet,
    )


def cmd_crawl(args: argparse.Namespace, out: Out) -> int:
    stage_dir = Path(args.stage_dir).expanduser().resolve() if args.stage_dir else None
    plan_path = Path(args.plan).expanduser().resolve() if args.plan else None

    # Argument hygiene first: no request leaves the machine until the shape of
    # the command is settled.
    if args.dry_run and plan_path is not None:
        return fail(
            "--dry-run and --plan are mutually exclusive",
            "--dry-run prints the discovery; --plan writes it to a file you can edit:\n"
            "  crawl --url URL --plan PATH, then crawl --plan PATH --stage-dir DIR",
        )
    if args.single:
        combined = [name for name, on in (("--plan", plan_path), ("--adapter", args.adapter), ("--link-pattern", args.link_pattern)) if on]
        if combined:
            return fail(
                f"--single cannot be combined with {' and '.join(combined)}",
                "--single stages the one page --url names; there is no table of contents to plan or pattern-match.",
            )
        if args.dry_run:
            return fail(
                "--single has nothing to preview — it stages the one page you name",
                "Drop --single to preview a table of contents, or drop --dry-run to fetch the article.",
            )
    if not args.url and plan_path is None:
        return fail("either --url or --plan is required", CRAWL_PLAN_SHAPES)
    if plan_path is not None and not args.url:
        if stage_dir is None:
            return fail("--plan without --url needs --stage-dir", CRAWL_PLAN_SHAPES)
        return _crawl_from_plan(args, out, plan_path, stage_dir)
    if plan_path is not None:  # --url + --plan: discovery only, write the editable plan
        return _crawl_write_plan(args, out, plan_path, stage_dir)
    if args.single:
        if stage_dir is None:
            return fail("--single needs --stage-dir", "Example: crawl --url URL --single --stage-dir ./stage")
        return _crawl_and_report(args, out, stage_dir, lambda fetcher: cw.crawl_single(fetcher, args.url, _crawl_options(args, stage_dir)))
    if stage_dir is None and not args.dry_run:
        return fail("--stage-dir is required unless --dry-run", "Example: --stage-dir ./stage")
    if args.dry_run:
        try:
            plan = cw.preview(
                _crawl_fetcher(args), args.url,
                adapter=args.adapter, link_pattern=args.link_pattern, slug=args.slug,
                max_tags=args.max_tags,
            )
        except CliError as exc:
            return fail(str(exc), exc.hint, exc.exit_code)
        out.info(f"Discovery: {plan.source} adapter → {plan.work_url}")
        out.info(f"  title:  {plan.title or '(none found)'}")
        out.info(f"  slug:   {plan.slug}")
        if plan.index_url:
            out.info(f"  index:  {plan.index_url}")
        listed = len(plan.targets)
        expected = plan.expected_chapters
        out.info(f"  chapters: {listed} listed" + (f", {expected} announced by the source" if expected else ", no count announced"))
        if plan.expected_chapters and listed != plan.expected_chapters:
            out.info(f"  MISMATCH: listed {listed} != announced {plan.expected_chapters}")
        if plan.estimated_words:
            out.info(f"  size:   ~{plan.estimated_words:,} words (from the source's own counts)")
        if plan.status:
            out.info(f"  status: {plan.status}")
        if plan.tags:
            out.info(f"  tags:   {', '.join(plan.tags)}")
        if plan.blocked:
            out.info(f"  locked/paid: {len(plan.blocked)} (excluded; --include-locked to override)")
        for warning in plan.warnings:
            out.warn(warning)
        rows = [[str(t.number or i), (t.title or "(untitled)")[:56], t.url] for i, t in enumerate(plan.targets[:40], start=1)]
        out.table(rows, ["#", "chapter title", "url"])
        if len(plan.targets) > 40:
            out.info(f"  … {len(plan.targets) - 40} more")
        if stage_dir is not None:
            out.info(f"\nNothing fetched. Stage target: {stage_dir}")
            out.info(_ingest_hint(stage_dir, plan.slug))
        if args.json:
            out.data(
                {
                    "dry_run": True,
                    "source": plan.source,
                    "slug": plan.slug,
                    "title": plan.title,
                    "expected_chapters": plan.expected_chapters,
                    "listed_chapters": len(plan.targets),
                    "blocked": len(plan.blocked),
                    "estimated_words": plan.estimated_words,
                    "warnings": plan.warnings,
                    "targets": [{"n": t.number, "title": t.title, "url": t.url} for t in plan.targets],
                }
            )
        return 0

    return _crawl_and_report(args, out, stage_dir, lambda fetcher: cw.crawl(
        fetcher, args.url, _crawl_options(args, stage_dir),
        adapter=args.adapter, link_pattern=args.link_pattern, max_tags=args.max_tags,
    ))


def _crawl_and_report(args: argparse.Namespace, out: Out, stage_dir: Path, fetch) -> int:
    """Run `fetch(fetcher)` and report the staged result with the shared printer."""
    try:
        result = fetch(_crawl_fetcher(args))
    except CliError as exc:
        return fail(str(exc), exc.hint, exc.exit_code)
    return _report_crawl_result(out, args, result, stage_dir)


def _crawl_write_plan(args: argparse.Namespace, out: Out, plan_path: Path, stage_dir: Path | None) -> int:
    """Discovery only: write the chapter list to a YAML file a human can edit."""
    if plan_path.exists() and not args.force_plan:
        return fail(
            f"plan already exists: {plan_path} (not overwritten)",
            "Edit it, then fetch from it — the plan owns the URL, so drop --url:\n"
            f"  crawl --plan {plan_path} --stage-dir {stage_dir or '<dir>'}\n"
            "  (pass --force-plan to regenerate the plan from --url and discard your edits)",
        )
    try:
        fetcher = _crawl_fetcher(args)
        found = cw.discover(
            fetcher, args.url,
            adapter=args.adapter, link_pattern=args.link_pattern, max_tags=args.max_tags,
        )
    except CliError as exc:
        return fail(str(exc), exc.hint, exc.exit_code)
    slug = args.slug or slugify(found.title or "work", fallback="work")
    plan_path.parent.mkdir(parents=True, exist_ok=True)
    write_text_atomic(plan_path, render_plan(args.url, found, slug=slug))

    listed = len(found.targets)
    locked = len(found.blocked)
    out.info(f"Discovery plan: {plan_path}")
    out.info(f"  work:     {found.title or '(no title found)'}")
    out.info(f"  source:   {found.source}")
    out.info(f"  slug:     {slug}")
    out.info(f"  chapters: {listed} to fetch" + (f", {locked} locked/paid (written disabled)" if locked else ""))
    if found.expected_chapters:
        mismatch = found.expected_chapters != listed + locked
        out.info(
            f"  source announced {found.expected_chapters} chapters"
            + (" — MISMATCH with the list, check the plan" if mismatch else "")
        )
    else:
        out.info("  the source announced no chapter count — compare the plan with the site")
    for warning in found.warnings:
        out.warn(warning)
    out.info(
        f"\nReview/edit {plan_path.name}, then fetch with:\n"
        f"  python3 scripts/library_cli.py crawl --plan {plan_path} --stage-dir {stage_dir or '<dir>'}"
    )
    if args.json:
        out.data(
            {
                "plan": str(plan_path),
                "url": args.url,
                "source": found.source,
                "slug": slug,
                "title": found.title,
                "chapters": listed,
                "locked": locked,
                "expected_chapters": found.expected_chapters,
                "warnings": found.warnings,
            }
        )
    return 0


def _crawl_from_plan(args: argparse.Namespace, out: Out, plan_path: Path, stage_dir: Path) -> int:
    """Fetch the chapters of a human-edited plan; every crawl guard still applies."""
    try:
        doc = load_crawl_plan(plan_path)
        found = discovery_from_plan(doc, include_locked=args.include_locked)
        options = _crawl_options(args, stage_dir, slug=args.slug or doc.slug)
        result = cw.crawl_found(_crawl_fetcher(args), doc.url, found, options)
    except CliError as exc:
        return fail(str(exc), exc.hint, exc.exit_code)
    return _report_crawl_result(out, args, result, stage_dir)


def _report_crawl_result(out: Out, args: argparse.Namespace, result: cw.CrawlResult, stage_dir: Path) -> int:
    out.info(f"Crawled {result.got}/{result.planned} planned chapters via the {result.source} adapter")
    out.info(f"  work:  {result.title}")
    out.info(f"  dir:   {result.work_dir}")
    out.info(f"  size:  {human_bytes(result.bytes)}")
    if result.reused:
        out.info(f"  reused from a previous crawl: {result.reused}")
    if result.skipped_paid:
        out.info(f"  skipped locked/paid: {result.skipped_paid}")
    if result.expected_chapters:
        state = "complete" if result.complete else "INCOMPLETE"
        out.info(f"  source announced {result.expected_chapters} chapters → {state}")
    for warning in result.warnings:
        out.warn(warning)
    if result.failed:
        out.warn(f"{len(result.failed)} chapter(s) failed:")
        for row in result.failed[:10]:
            out.info(f"    {row['number']}: {row['error']} ({row['url']})")
        if len(result.failed) > 10:
            out.info(f"    … {len(result.failed) - 10} more")
    out.info(f"\nNext:\n{_ingest_hint(stage_dir, result.slug)}")
    if args.json:
        out.data(
            {
                "slug": result.slug,
                "title": result.title,
                "dir": str(result.work_dir),
                "source": result.source,
                "planned": result.planned,
                "written": result.written,
                "reused": result.reused,
                "skipped_paid": result.skipped_paid,
                "expected_chapters": result.expected_chapters,
                "complete": result.complete,
                "bytes": result.bytes,
                "failed": result.failed,
                "warnings": result.warnings,
            }
        )
    return 0 if result.complete and not result.failed else 2


# ---- rollback -----------------------------------------------------------------
def cmd_rollback(args: argparse.Namespace, out: Out) -> int:
    out_dir = Path(args.out_dir).expanduser().resolve()
    state = resolve_state(args)
    body_text = None
    if args.body_file:
        body_text = Path(args.body_file).expanduser().read_text(encoding="utf-8")
    try:
        wrangler = make_target(args, state, out) if args.apply else None
        result = rb.plan_rollback(
            work_slug=args.work,
            chapter_slug=args.chapter,
            version_num=args.version,
            state=state,
            out_dir=out_dir,
            body_text=body_text,
            chapter_title=args.title,
            force=args.force,
        )
        out.info(f"Rollback SQL for {args.work}/{args.chapter} → v{args.version}")
        out.info(f"  content hash: {result.content_hash}")
        out.info(f"  storage: {result.storage_mode}")
        out.info(f"  sql: {result.sql_path}")
        if result.storage_mode == "inline" and body_text is None:
            out.warn("No --body-file supplied: FTS will be cleared but not rebuilt for this chapter.")
            out.info("  Pass --body-file <snapshot.md> to rebuild the search index.")
        if wrangler:
            run_id = rb.new_run_id("rollback")
            state.begin_run(run_id, "rollback")
            rb.apply_rollback(wrangler, result, state=state, run_id=run_id)
            state.finish_run(run_id, "complete")
            out.info("Applied to D1.")
    except CliError as exc:
        state.close()
        return fail(str(exc), exc.hint, exc.exit_code)
    state.close()
    if args.json:
        out.data({
            "work": result.work_slug,
            "chapter": result.chapter_slug,
            "version": result.version_num,
            "sql": str(result.sql_path) if result.sql_path else None,
            "content_hash": result.content_hash,
            "storage_mode": result.storage_mode,
        })
    return 0


# ---- export -------------------------------------------------------------------
def export_bucket(args: argparse.Namespace) -> tuple[Path | None, str | None]:
    selected = args.config or os.environ.get("WRANGLER_CONFIG")
    config = Path(selected).expanduser().resolve() if selected else None
    bucket = args.r2_bucket or os.environ.get("LIBRARY_R2_BUCKET")
    return config, resolve_r2_bucket(config=config, bucket=bucket)


def cmd_export(args: argparse.Namespace, out: Out) -> int:
    mode = args.mode
    if mode == "local-restore":
        return _export_local_restore(args, out)
    if not args.out_dir:
        return fail(f"--out-dir is required for --mode {mode}")
    out_dir = Path(args.out_dir).expanduser().resolve()

    if mode == "local-backup":
        return _export_local_backup(args, out, out_dir)

    if mode == "r2-verify":
        try:
            parsed = None
            if args.export_file:
                parsed = ex.parse_d1_export(Path(args.export_file).expanduser().read_text(encoding="utf-8"))
            report = rb2.verify_backup(out_dir, parsed)
        except CliError as exc:
            return fail(str(exc), exc.hint, exc.exit_code)
        out.info(f"R2 backup at {out_dir}")
        out.info(f"  ok objects: {report['objects']} ({human_bytes(report['bytes'])})")
        if report["missing"]:
            out.warn(f"  missing files: {len(report['missing'])}")
            for key in report["missing"][:10]:
                out.info(f"    - {key}")
        if report["corrupt"]:
            out.warn(f"  sha256 mismatches: {len(report['corrupt'])}")
            for key in report["corrupt"][:10]:
                out.info(f"    - {key}")
        for key, ids in report["shared_keys"].items():
            out.warn(f"  shared R2 key {key} for chapter version IDs {ids}")
        if report["mismatched_versions"]:
            out.warn(f"  missing or mismatched R2 bodies for chapter version IDs {report['mismatched_versions']}")
        if args.json:
            out.data(report)
        return 0 if report["ok"] else 2

    if mode == "r2-restore":
        config, bucket = export_bucket(args)
        if not bucket:
            return fail("no R2 bucket configured", "Pass --r2-bucket <bucket-name>.")
        try:
            result = rb2.restore_r2(
                backup_dir=out_dir,
                bucket=bucket,
                remote=args.remote or not args.local,
                wrangler_bin=find_wrangler(args.wrangler_bin),
                config=config,
                verify=not args.no_verify,
                dry_run=args.dry_run,
                progress=not args.quiet,
            )
        except CliError as exc:
            return fail(str(exc), exc.hint, exc.exit_code)
        out.info(f"Restored {result.uploaded} object(s) to {bucket}")
        if result.skipped:
            out.info(f"  dry-run skipped: {result.skipped}")
        for failure in result.failures[:10]:
            out.warn(f"{failure['key']}: {failure['error']}")
        if args.json:
            out.data(
                {
                    "bucket": bucket,
                    "uploaded": result.uploaded,
                    "skipped": result.skipped,
                    "failures": result.failures,
                }
            )
        return 0 if not result.failures else 2

    if mode == "api":
        if not args.base_url:
            return fail("--base-url is required for --mode api", "Example: --base-url https://lib.example.com")
        try:
            result = ex.export_via_api(
                args.base_url,
                out_dir,
                jwt=args.access_jwt,
                cf_cookie=args.cf_cookie,
                cli_token=args.cli_token,
                include_versions=not args.no_versions,
                progress=not (args.quiet or args.json),
            )
        except CliError as exc:
            return fail(str(exc), exc.hint, exc.exit_code)
        for w in result.warnings:
            out.warn(w)
        out.info(f"\nExported {result.works} work(s), {result.chapters} chapter(s), {human_bytes(result.bytes)} → {out_dir}")
        state = resolve_state(args)
        try:
            backup = ex.backup_state(state.path, out_dir)
            out.info(f"State snapshot: {backup}")
        except CliError as exc:
            out.warn(str(exc))
            result.warnings.append(str(exc))
        finally:
            state.close()
        if args.json:
            out.data({"works": result.works, "chapters": result.chapters, "bytes": result.bytes,
                      "out_dir": str(out_dir), "warnings": result.warnings})
        return 2 if result.warnings else 0

    if mode == "d1-workflow":
        if not args.db:
            return fail("--db is required for --mode d1-workflow")
        script = ex.d1_export_workflow(
            args.db,
            out_dir / "d1-export.sql",
            remote=args.remote,
            wrangler_bin=find_wrangler(args.wrangler_bin),
            config=str(ensure_wrangler_config(explicit=args.config, remote=args.remote) or ROOT / "wrangler.jsonc"),
        )
        script_path = out_dir / "d1-export.sh"
        script_path.parent.mkdir(parents=True, exist_ok=True)
        script_path.write_text(script, encoding="utf-8")
        script_path.chmod(0o755)

        # Ship a self-contained, restorable set alongside the dump.
        out_dir.mkdir(parents=True, exist_ok=True)
        write_text_atomic(out_dir / "rebuild-fts.sql", ex.RECREATE_FTS_SQL)
        schema_src = Path(args.schema or DEFAULT_SCHEMA)
        if schema_src.exists():
            write_text_atomic(out_dir / "schema.sql", schema_src.read_text(encoding="utf-8"))
        write_text_atomic(
            out_dir / "RESTORE.md",
            ex.backup_restore_readme(args.db, bucket=args.r2_bucket),
        )
        out.info(f"Wrote safe export workflow to {script_path}")
        out.info("It drops chapters_fts, exports, then rebuilds the index. Review before running.")
        out.info(f"  bash {script_path}")
        if args.json:
            out.data({"script": str(script_path), "sql": str(out_dir / "d1-export.sql")})
        return 0

    if mode == "sql-parse":
        if not args.export_file:
            return fail("--export-file is required for --mode sql-parse")
        try:
            result = ex.rebuild_from_export(Path(args.export_file).expanduser().resolve(), out_dir)
        except CliError as exc:
            return fail(str(exc), exc.hint, exc.exit_code)
        for w in result.warnings:
            out.warn(w)
        out.info(f"Rebuilt {result.works} work(s), {result.chapters} chapter(s) → {out_dir}")
        if args.json:
            out.data({"works": result.works, "chapters": result.chapters, "out_dir": str(out_dir),
                      "warnings": result.warnings})
        return 2 if result.warnings else 0

    if mode == "r2":
        return _export_r2(args, out, out_dir)

    return fail(f"unknown export mode: {mode}")


def _export_local_paths(args: argparse.Namespace, *, require_media: bool) -> tuple[Path, Path | None]:
    sqlite_path, media_dir = lt.resolve_local_paths(
        sqlite=args.sqlite,
        media_dir=args.media_dir,
        data_dir=args.data_dir,
    )
    if require_media and media_dir is None:
        raise CliError(
            "local backup/restore needs a media directory",
            hint="Pass --data-dir DIR, or --sqlite PATH --media-dir DIR.",
        )
    return sqlite_path, media_dir


def _export_local_backup(args: argparse.Namespace, out: Out, out_dir: Path) -> int:
    try:
        sqlite_path, media_dir = _export_local_paths(args, require_media=False)
        result = lt.backup_local(sqlite_path, media_dir, out_dir, force=bool(args.force))
    except CliError as exc:
        return fail(str(exc), exc.hint, exc.exit_code)
    out.info(f"Local backup → {result['out_dir']}")
    out.info(f"  database: {result['database']}")
    out.info(f"  files: {result['files']} ({human_bytes(result['bytes'])})")
    out.info(f"  media files: {result['media_files']}")
    out.info(f"  manifest: {result['manifest']}")
    if args.json:
        out.data(result)
    return 0


def _export_local_restore(args: argparse.Namespace, out: Out) -> int:
    if not args.from_dir:
        return fail("--from-dir is required for --mode local-restore", "Example: --mode local-restore --from-dir ./backup --data-dir ./data")
    try:
        from_dir = Path(args.from_dir).expanduser().resolve()
        if (
            args.data_dir
            and not args.sqlite
            and not args.media_dir
        ):
            result = lt.restore_local_dir(
                from_dir, Path(args.data_dir).expanduser().resolve(), force=bool(args.force)
            )
        else:
            sqlite_path, media_dir = _export_local_paths(args, require_media=True)
            assert media_dir is not None
            result = lt.restore_local_paths(
                from_dir, sqlite_path, media_dir, force=bool(args.force)
            )
    except CliError as exc:
        return fail(str(exc), exc.hint, exc.exit_code)
    out.info(f"Restored local backup → {result['data_dir']}")
    out.info(f"  from: {result['from_dir']}")
    out.info(f"  files: {result['files']}")
    out.info(f"  media files: {result['media_files']}")
    if args.json:
        out.data(result)
    return 0


def _export_r2(args: argparse.Namespace, out: Out, out_dir: Path) -> int:
    """Back up every R2 object the library references (or the whole bucket)."""
    config, bucket = export_bucket(args)
    if not bucket:
        return fail(
            "no R2 bucket configured",
            "Pass --r2-bucket <bucket-name>, set LIBRARY_R2_BUCKET, or add r2_buckets to wrangler.jsonc.",
        )

    keys: dict[str, str] = {}
    r2_mode = "s3" if args.r2_all else "keys"

    if r2_mode == "keys":
        if args.export_file:
            parsed = ex.parse_d1_export(Path(args.export_file).expanduser().resolve().read_text(encoding="utf-8", errors="replace"))
            keys = rb2.keys_from_parsed_export(parsed)
        else:
            state = resolve_state(args)
            keys = rb2.keys_from_state_and_tree(state.path, Path(args.source).expanduser() if args.source else None)
            state.close()
            if not keys:
                out.warn(
                    "no R2 keys found locally. Pass --export-file <d1-export.sql> (from --mode d1-workflow) "
                    "or --source <canonical-tree>, or use --r2-all for a full bucket listing."
                )
        if keys:
            out.info(f"Found {len(keys)} referenced object(s) in {bucket}")

    try:
        result = rb2.backup_r2(
            out_dir=out_dir,
            bucket=bucket,
            remote=args.remote or not args.local,
            wrangler_bin=find_wrangler(args.wrangler_bin),
            config=config,
            mode=r2_mode,
            keys=keys,
            prefix=args.r2_prefix or "",
            account_id=args.r2_account_id or os.environ.get("R2_ACCOUNT_ID"),
            access_key=args.r2_access_key or os.environ.get("R2_ACCESS_KEY_ID"),
            secret_key=args.r2_secret_key or os.environ.get("R2_SECRET_ACCESS_KEY"),
            force=args.force,
            progress=not args.quiet,
        )
    except CliError as exc:
        return fail(str(exc), exc.hint, exc.exit_code)

    for warning in result.warnings:
        out.warn(warning)
    out.info(f"\nR2 backup → {out_dir}")
    out.info(f"  objects: {result.objects} ({human_bytes(result.bytes)})")
    if result.skipped:
        out.info(f"  reused from previous run: {result.skipped}")
    if result.failures:
        for failure in result.failures[:10]:
            out.warn(f"{failure['key']}: {failure['error']}")
        out.warn(f"{len(result.failures)} object(s) failed; re-run to retry (completed files are kept).")
    out.info(f"  manifest: {result.manifest}")
    out.info("Verify with: library_cli.py export --mode r2-verify --out-dir ...")
    if args.json:
        out.data(
            {
                "bucket": bucket,
                "mode": r2_mode,
                "objects": result.objects,
                "bytes": result.bytes,
                "skipped": result.skipped,
                "failures": result.failures,
                "manifest": str(result.manifest) if result.manifest else None,
            }
        )
    return 0 if not result.failures else 2


# ---- status -------------------------------------------------------------------
def cmd_status(args: argparse.Namespace, out: Out) -> int:
    state = resolve_state(args)
    stats = state.stats()
    out.table([[k, v] for k, v in stats.items()], ["local state", "value"])

    runs = state.conn.execute(
        "SELECT id, command, status, started_at, finished_at FROM runs ORDER BY started_at DESC LIMIT 8"
    ).fetchall()
    if runs:
        out.info("\nRecent runs:")
        out.table(
            [[r["id"], r["command"], r["status"], r["started_at"]] for r in runs],
            ["run", "command", "status", "started"],
        )

    pending = state.conn.execute(
        "SELECT run_id, COUNT(*) AS n FROM bootstrap_batches WHERE status != 'applied' GROUP BY run_id"
    ).fetchall()
    if pending:
        out.info("\nRuns with pending batches (resumable):")
        for row in pending:
            out.info(f"  - {row['run_id']}: {row['n']} batch(es)")
            failed = state.conn.execute(
                "SELECT batch_index, filename, error FROM bootstrap_batches "
                "WHERE run_id = ? AND status = 'failed' ORDER BY batch_index LIMIT 1",
                (row["run_id"],),
            ).fetchone()
            done = state.conn.execute(
                "SELECT COUNT(*) AS n FROM bootstrap_batches WHERE run_id = ? AND status = 'applied'",
                (row["run_id"],),
            ).fetchone()
            out.info(f"    applied: {done['n'] if done else 0}, next to run: "
                     f"{failed['filename'] if failed else 'the first pending batch'}")
            if failed and failed["error"]:
                out.info(f"    last error: {str(failed['error']).splitlines()[0][:160]}")
        out.info("\nContinue with the same --raw-dir/--stage-dir/--plan/--out-dir/--state-dir plus --resume.")

    events = state.events(limit=8)
    if events:
        out.info("\nRecent events:")
        out.table(
            [[e["created_at"], e["kind"], e["work_slug"] or "", e["chapter_slug"] or ""] for e in events],
            ["when", "kind", "work", "chapter"],
        )
    state.close()
    if args.json:
        out.data({"stats": stats, "runs": [dict(r) for r in runs]})
    return 0


# ---- parser -------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="library_cli.py",
        description="Local toolkit for the private read-only library (no git content storage).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  library_cli.py bootstrap --raw-dir ~/raw --stage-dir ./library\n"
            "  library_cli.py bootstrap --raw-dir ~/raw --stage-dir ./library --stage\n"
            "  library_cli.py bootstrap --raw-dir ~/raw --stage-dir ./library --apply --db library --remote\n"
            "  library_cli.py ingest --source ./library --out-dir ./out --dry-run\n"
            "  library_cli.py ingest --source ./library --out-dir ./out --db library --remote\n"
            "  library_cli.py crawl --url https://site.test/books/123 --dry-run\n"
            "  library_cli.py crawl --url https://site.test/books/123 --plan ./crawl-plan.yaml\n"
            "  library_cli.py crawl --plan ./crawl-plan.yaml --stage-dir ./stage\n"
            "  library_cli.py crawl --url https://site.test/articles/9 --single --stage-dir ./stage\n"
            "  library_cli.py crawl --url https://site.test/books/123 --stage-dir ./stage\n"
            "  library_cli.py rollback --work my-novel --chapter 003-the-gate --version 1 --out-dir ./out\n"
            "  library_cli.py ingest --source ./library --out-dir ./out --data-dir ./data --r2-spillover\n"
            "  library_cli.py export --mode api --base-url https://lib.example.com --out-dir ./backup\n"
            "  library_cli.py export --mode local-backup --data-dir ./data --out-dir ./backup\n"
            "  library_cli.py export --mode local-restore --from-dir ./backup --data-dir ./data\n"
            "  library_cli.py status\n"
        ),
    )
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="machine-readable output")
    common.add_argument("--quiet", "-q", action="store_true", default=argparse.SUPPRESS, help="suppress progress output")
    common.add_argument("--state-dir", metavar="DIR", default=argparse.SUPPRESS,
                        help=f"directory containing {STATE_FILENAME} (default: repo root)")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    parser.add_argument("--quiet", "-q", action="store_true", help="suppress progress output")
    parser.add_argument("--state-dir", metavar="DIR", help=f"directory containing {STATE_FILENAME} (default: repo root)")
    sub = parser.add_subparsers(dest="command", required=True)

    # bootstrap
    p = sub.add_parser("bootstrap", parents=[common], help="guided first-time bulk import")
    p.add_argument("--raw-dir", required=True, metavar="DIR", help="unorganized folder of source files (never modified)")
    p.add_argument("--stage-dir", required=True, metavar="DIR", help="canonical output tree (<work-slug>/<nn-chapter>.md)")
    p.add_argument("--plan", metavar="FILE", help=f"plan file (default: ./{bs.PLAN_FILENAME})")
    p.add_argument("--out-dir", metavar="DIR", help="directory for batch_NNN.sql files (default: <stage-dir>/_sql)")
    p.add_argument("--scan", "--dry-run", dest="scan", action="store_true",
                   help="scan and write the plan without copying or applying anything (default)")
    p.add_argument("--stage", action="store_true", help="write the staged tree without emitting/applying SQL")
    p.add_argument("--apply", action="store_true", help="emit + upload + execute against D1")
    p.add_argument("--resume", action="store_true", help="resume the most recent interrupted run")
    p.add_argument("--overwrite", action="store_true", help="overwrite non-empty staged chapter files")
    p.add_argument("--force-plan", action="store_true", help="regenerate an existing plan (discards edits)")
    p.add_argument("--kind", choices=["novel", "article", "note"], help="force a kind for every discovered work")
    p.add_argument(
        "--per-file",
        action="store_true",
        help="treat every text/markdown file as its own work, even when a folder holds several",
    )
    p.add_argument("--r2-spillover", action="store_true", help="use R2 above the inline body or SQL size limit")
    p.add_argument("--r2-bucket", metavar="NAME", help="R2 bucket name (default: from wrangler.jsonc)")
    p.add_argument(
        "--no-generated-covers",
        action="store_true",
        help="leave works without a cover file art-less, instead of drawing a procedural SVG",
    )
    p.add_argument("--no-clean", action="store_true",
                   help="keep the nav/ads/watermark lines the junk cleaner would drop (invisibility stripping still runs)")
    split = p.add_mutually_exclusive_group()
    split.add_argument(
        "--split-pattern",
        metavar="REGEX",
        help="new plan only: split each single-file work on this heading regex",
    )
    split.add_argument(
        "--split-literal",
        metavar="TEXT",
        help="new plan only: split each single-file work on this exact line",
    )
    p.add_argument("--fts-tokenizer", metavar="SPEC",
                   help="FTS5 tokenizer for a fresh DB, e.g. 'trigram' (default) or 'porter unicode61'")
    add_wrangler_args(p)

    # ingest
    p = sub.add_parser("ingest", parents=[common], help="incremental sync from the canonical source tree")
    p.add_argument("--source", required=True, metavar="DIR", help="canonical tree (contains <work-slug>/ dirs)")
    p.add_argument("--out-dir", metavar="DIR", help="directory for generated SQL (default: ./out)")
    p.add_argument("--dry-run", action="store_true", help="show planned changes without writing SQL")
    split = p.add_mutually_exclusive_group()
    split.add_argument("--split-pattern", metavar="REGEX", help="split oversized monolithic files on this heading regex")
    split.add_argument("--split-literal", metavar="TEXT", help="split oversized monolithic files on this exact line")
    p.add_argument("--prune", action="store_true", help="soft-archive missing chapters owned by this source")
    p.add_argument("--allow-empty-prune", action="store_true",
                   help="with --prune, allow archiving all chapters from an empty source")
    p.add_argument("--r2-spillover", action="store_true", help="use R2 above the inline body or SQL size limit")
    p.add_argument("--r2-bucket", metavar="NAME", help="R2 bucket name for spillover (default: from wrangler.jsonc)")
    p.add_argument(
        "--no-generated-covers",
        action="store_true",
        help="leave newly discovered works without a cover file art-less",
    )
    p.add_argument("--no-clean", action="store_true",
                   help="keep the nav/ads/watermark lines the junk cleaner would drop (invisibility stripping still runs)")
    p.add_argument("--mark-applied", action="store_true",
                   help="advance local state when you applied the emitted SQL manually")
    add_wrangler_args(p)

    # crawl
    p = sub.add_parser("crawl", parents=[common], help="fetch a work from a URL into the canonical tree")
    p.add_argument("--url", metavar="URL", help="book / table-of-contents page to crawl (omit with --plan to fetch from an edited plan)")
    p.add_argument("--stage-dir", metavar="DIR", help="canonical tree to write (required unless --dry-run)")
    p.add_argument("--slug", metavar="SLUG", help="work slug (default: from the discovered or planned title)")
    p.add_argument("--dry-run", action="store_true", help="discover and list the chapters; fetch no bodies")
    p.add_argument("--plan", metavar="FILE",
                   help="with --url: write an editable discovery plan and fetch nothing; "
                        "without --url: fetch the chapters of that edited plan (needs --stage-dir)")
    p.add_argument("--force-plan", action="store_true", help="regenerate an existing --plan file (discards your edits)")
    p.add_argument("--single", action="store_true",
                   help="stage the one page --url names as a single-chapter article; no table-of-contents discovery")
    p.add_argument("--adapter", metavar="NAME", help=f"force a discovery adapter: {', '.join(sorted(list(cw.ADAPTERS) + ['generic']))}")
    p.add_argument("--link-pattern", metavar="REGEX", help="generic adapter: href/title regex that names chapter links")
    p.add_argument("--max-chapters", type=int, default=cw.DEFAULT_MAX_CHAPTERS, metavar="N", help="refuse to crawl more than this many chapters")
    p.add_argument("--max-total-bytes", type=int, default=cw.DEFAULT_MAX_TOTAL_BYTES, metavar="N", help="stop the crawl past this much content")
    p.add_argument("--max-page-bytes", type=int, default=cw.DEFAULT_MAX_PAGE_BYTES, metavar="N", help="per-page response size cap")
    p.add_argument("--delay", type=float, default=cw.DEFAULT_DELAY_SECONDS, metavar="SECONDS", help="pause between requests")
    p.add_argument("--timeout", type=float, default=cw.DEFAULT_TIMEOUT, metavar="SECONDS", help="per-request timeout")
    p.add_argument("--retries", type=int, default=cw.RETRIES, metavar="N", help="retries for a 429/5xx response")
    p.add_argument("--max-tags", type=int, default=cw.DEFAULT_MAX_TAGS, metavar="N", help="tags copied from the source into work.yaml")
    p.add_argument("--cookie", metavar="HEADER", help="Cookie header for hosts that need your session")
    p.add_argument("--include-locked", action="store_true", help="also fetch chapters the source marks paid/locked")
    p.add_argument("--no-clean", action="store_true", help="keep the junk lines the cleaner would drop")
    p.add_argument("--no-resume", action="store_true", help="re-fetch chapters already staged")
    p.add_argument("--overwrite", action="store_true", help="overwrite staged chapter files")

    # rollback
    p = sub.add_parser("rollback", parents=[common], help="activate a previous chapter version")
    p.add_argument("--work", required=True, metavar="SLUG")
    p.add_argument("--chapter", required=True, metavar="SLUG")
    p.add_argument("--version", required=True, type=int, metavar="N")
    p.add_argument("--out-dir", required=True, metavar="DIR")
    p.add_argument("--body-file", metavar="FILE", help="target snapshot body (for FTS rebuild)")
    p.add_argument("--title", metavar="TEXT", help="chapter title for the FTS row")
    p.add_argument("--r2-bucket", metavar="NAME", help="bucket used for this target during ingest")
    p.add_argument("--apply", action="store_true", help="execute the rollback SQL against D1")
    p.add_argument("--force", action="store_true", help="emit SQL even without a local state record")
    add_wrangler_args(p)

    # export
    p = sub.add_parser("export", parents=[common], help="back up content and state without git")
    p.add_argument(
        "--mode",
        choices=[
            "api", "d1-workflow", "sql-parse", "r2", "r2-verify", "r2-restore",
            "local-backup", "local-restore",
        ],
        default="api",
    )
    p.add_argument("--out-dir", metavar="DIR", help="backup/output directory (all modes except local-restore)")
    p.add_argument("--from-dir", metavar="DIR", help="local backup directory to restore (mode=local-restore)")
    p.add_argument("--base-url", metavar="URL", help="Worker base URL (mode=api)")
    p.add_argument("--access-jwt", metavar="TOKEN", help="Cf-Access-Jwt-Assertion value (mode=api)")
    p.add_argument("--cf-cookie", metavar="COOKIE", help="Cloudflare Access cookie header (mode=api)")
    p.add_argument("--cli-token", metavar="TOKEN", help="X-Library-CLI-Token value (mode=api)")
    p.add_argument("--no-versions", action="store_true", help="skip historical version snapshots (mode=api)")
    p.add_argument("--no-verify", action="store_true", help="skip sha256 checks on restore (mode=r2-restore)")
    p.add_argument("--dry-run", action="store_true", help="list what would upload (mode=r2-restore)")
    p.add_argument("--export-file", metavar="FILE",
                   help="D1 dump to reconstruct (sql-parse), discover objects (r2), or audit version hashes (r2-verify)")
    p.add_argument("--r2-bucket", metavar="NAME",
                   help="R2 bucket (mode=r2 / d1-workflow; default: from wrangler.jsonc)")
    p.add_argument("--r2-all", action="store_true",
                   help="list the entire bucket via the S3 API (mode=r2; catches orphans)")
    p.add_argument("--r2-prefix", metavar="PREFIX", help="only back up keys under this prefix (mode=r2)")
    p.add_argument("--r2-account-id", metavar="ID", help="R2 account id (or R2_ACCOUNT_ID)")
    p.add_argument("--r2-access-key", metavar="KEY", help="R2 access key id (or R2_ACCESS_KEY_ID)")
    p.add_argument("--r2-secret-key", metavar="SECRET", help="R2 secret access key (or R2_SECRET_ACCESS_KEY)")
    p.add_argument("--source", metavar="DIR", help="canonical tree for local media discovery (mode=r2)")
    p.add_argument("--local", action="store_true", help="use local Wrangler storage instead of remote R2")
    p.add_argument(
        "--force",
        action="store_true",
        help="overwrite a non-empty backup/restore target (or re-download matching R2 objects)",
    )
    add_wrangler_args(p)

    # status
    p = sub.add_parser("status", parents=[common], help="show local state, runs and resumable batches")

    return parser


def _configure_stdio() -> None:
    """Never crash while printing progress on a non-UTF-8 console.

    The CLI prints UTF-8 (→, —, …, ×, box drawing). On Windows a *redirected*
    stdout uses the ANSI code page, so `print` raises UnicodeEncodeError and the
    import dies halfway. Prefer UTF-8, and degrade characters rather than fail.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
        except (AttributeError, ValueError, OSError):
            pass


def _known_option_strings(parser: argparse.ArgumentParser) -> set[str]:
    known: set[str] = set()
    stack = [parser]
    while stack:
        current = stack.pop()
        for action in current._actions:  # noqa: SLF001 — argparse has no public walker
            known.update(action.option_strings)
            if isinstance(action, argparse._SubParsersAction):  # noqa: SLF001
                stack.extend(action.choices.values())
    return known


def _join_dash_values(argv: list[str], parser: argparse.ArgumentParser) -> list[str]:
    """Let ``--split-literal ----`` work.

    Argparse reads a value starting with ``-`` as another option, so the most
    natural separators (``----``, ``---``) would be rejected unless written as
    ``--split-literal=----``. Join those two options with their value when the
    next token is not itself a known option.
    """
    known = _known_option_strings(parser)
    out: list[str] = []
    i = 0
    while i < len(argv):
        item = argv[i]
        if item in ("--split-literal", "--split-pattern") and i + 1 < len(argv):
            value = argv[i + 1]
            if value.startswith("-") and value not in known:
                out.append(f"{item}={value}")
                i += 2
                continue
        out.append(item)
        i += 1
    return out


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    parser = build_parser()
    args = parser.parse_args(_join_dash_values(list(sys.argv[1:] if argv is None else argv), parser))
    out = Out(json_mode=getattr(args, "json", False), quiet=getattr(args, "quiet", False))
    try:
        if args.command == "bootstrap":
            return cmd_bootstrap(args, out)
        if args.command == "ingest":
            return cmd_ingest(args, out)
        if args.command == "crawl":
            return cmd_crawl(args, out)
        if args.command == "rollback":
            return cmd_rollback(args, out)
        if args.command == "export":
            return cmd_export(args, out)
        if args.command == "status":
            return cmd_status(args, out)
    except CliError as exc:
        return fail(str(exc), exc.hint, exc.exit_code)
    except KeyboardInterrupt:
        return fail("interrupted", "Re-run with --resume (bootstrap) to continue where you left off.", 130)
    return fail(f"unknown command: {args.command}")


if __name__ == "__main__":
    raise SystemExit(main())

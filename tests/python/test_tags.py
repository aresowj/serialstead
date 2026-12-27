"""Tag ownership: CLI-declared vs browser-added tags must never destroy each other."""

from __future__ import annotations

import json
import sqlite3
import unittest
from pathlib import Path

from tests.python.helpers import ROOT, SCHEMA, TempWorkspace, run_cli

from lib.layout import scan_work_dir
from lib.sqlgen import tag_fold_plan, tag_fold_sqls, tag_sqls
from lib.util import normalize_tag, tag_tokens, utcnow

TAG_CASES = json.loads((ROOT / "tests" / "fixtures" / "tag-cases.json").read_text(encoding="utf-8"))["cases"]


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


class TagSqlTests(unittest.TestCase):
    """tag_sqls() mutates a real SQLite database, one tag set at a time."""

    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA.read_text(encoding="utf-8"))
        self.db.execute(
            "INSERT INTO works (slug, title, kind, status, created_at, updated_at) VALUES ('w', 'W', 'novel', 'completed', 'now', 'now')"
        )
        self.db.commit()

    def tearDown(self) -> None:
        self.db.close()

    def apply(self, tags, declared: bool = True, aliases=None) -> None:
        for statement in tag_sqls("w", tags, utcnow(), declared=declared, aliases=aliases):
            self.db.execute(statement)
        self.db.commit()

    def rows(self) -> dict[str, tuple[int, int]]:
        return {
            row["name"]: (int(row["from_cli"]), int(row["from_web"]))
            for row in self.db.execute(
                "SELECT t.name, wt.from_cli, wt.from_web FROM work_tags wt JOIN tags t ON t.id = wt.tag_id ORDER BY t.name"
            )
        }

    def add_browser_tag(self, name: str) -> None:
        self.db.execute("INSERT OR IGNORE INTO tags (name) VALUES (?)", (name,))
        # Mirrors PUT /api/works/:slug/tags: attach if new, then mark from_web.
        self.db.execute(
            "INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_web) "
            "SELECT w.id, t.id, 1 FROM works w, tags t WHERE w.slug = 'w' AND t.name = ?",
            (name,),
        )
        self.db.execute(
            "UPDATE work_tags SET from_web = 1 WHERE work_id = (SELECT id FROM works WHERE slug = 'w') "
            "AND tag_id = (SELECT id FROM tags WHERE name = ?)",
            (name,),
        )
        self.db.commit()

    def test_declared_tags_are_marked_cli(self):
        self.apply(["a", "b"])
        self.assertEqual(self.rows(), {"a": (1, 0), "b": (1, 0)})

    def test_browser_tag_survives_a_reimport_that_does_not_mention_it(self):
        self.apply(["a"])
        self.add_browser_tag("browser")
        self.apply(["a"])
        self.assertEqual(self.rows(), {"a": (1, 0), "browser": (0, 1)})

    def test_removing_from_yaml_only_deletes_cli_only_tags(self):
        self.apply(["a", "b"])
        self.add_browser_tag("b")
        self.apply(["a"])
        # b is still claimed by the browser, so the row survives.
        self.assertEqual(self.rows(), {"a": (1, 0), "b": (0, 1)})

    def test_tag_in_both_columns_survives_removal_from_yaml(self):
        self.apply(["a"])
        self.add_browser_tag("a")
        self.assertEqual(self.rows(), {"a": (1, 1)})
        self.apply([])
        self.assertEqual(self.rows(), {"a": (0, 1)})

    def test_explicit_empty_tags_clears_cli_tags_only(self):
        self.apply(["a"])
        self.add_browser_tag("browser")
        self.apply([])
        self.assertEqual(self.rows(), {"browser": (0, 1)})

    def test_undeclared_tags_emit_no_sql(self):
        self.assertEqual(tag_sqls("w", [], utcnow(), declared=False), [])

    def test_declared_alias_resolves_to_its_canonical_tag(self):
        self.db.execute("INSERT INTO tags (name) VALUES ('saga')")
        self.db.execute(
            "INSERT INTO tag_aliases (alias, tag_id) SELECT 'old-saga', id FROM tags WHERE name = 'saga'"
        )
        self.db.commit()
        self.apply(["old-saga", "saga"], aliases={"old-saga": "saga"})
        self.assertEqual(self.rows(), {"saga": (1, 0)})
        names = [r[0] for r in self.db.execute("SELECT name FROM tags ORDER BY name")]
        self.assertEqual(names, ["saga"], "no tag row is created for the alias name")

    def test_names_are_canonical_and_deduplicated(self):
        self.apply([" #Foo ", "bar  baz", "Foo"])
        self.assertEqual(self.rows(), {"foo": (1, 0), "bar": (1, 0), "baz": (1, 0)})

    def test_traditional_and_latin_case_merge_into_one_tag(self):
        self.apply(["歷史", "Foo"])
        self.add_browser_tag("历史")
        self.assertEqual(self.rows(), {"历史": (1, 1), "foo": (1, 0)})

    def test_punctuation_and_length_limits(self):
        self.apply(["x" * 65, "!!!", "sci-fi"])
        self.assertEqual(self.rows(), {"sci-fi": (1, 0)})

    def test_normalize_tag(self):
        self.assertEqual(normalize_tag("  #中文 标签 "), None, "two tags are not one name")
        self.assertEqual(normalize_tag("  #中文 "), "中文")
        self.assertEqual(normalize_tag("Foo"), "foo")
        self.assertEqual(normalize_tag("歷史"), "历史")
        self.assertIsNone(normalize_tag(""))
        self.assertIsNone(normalize_tag("x" * 65))

    def test_tag_cases_fixture(self):
        for case in TAG_CASES:
            with self.subTest(case=case["name"]):
                self.assertEqual(tag_tokens(case["input"]), case["tags"])


class TagFoldTests(unittest.TestCase):
    """tag_fold_sqls() rewrites legacy names and merges them into canonical rows."""

    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA.read_text(encoding="utf-8"))
        for slug in ("a", "b"):
            self.db.execute(
                "INSERT INTO works (slug, title, kind, status, created_at, updated_at) VALUES (?, ?, 'novel', 'completed', 'now', 'now')",
                (slug, slug.upper()),
            )
        self.db.commit()

    def tearDown(self) -> None:
        self.db.close()

    def seed(self, name: str, slugs: tuple[str, ...], cli: int = 1, web: int = 0) -> None:
        self.db.execute("INSERT OR IGNORE INTO tags (name) VALUES (?)", (name,))
        for slug in slugs:
            self.db.execute(
                "INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_cli, from_web) "
                "SELECT w.id, t.id, ?, ? FROM works w, tags t WHERE w.slug = ? AND t.name = ?",
                (cli, web, slug, name),
            )
        self.db.commit()

    def fold(self) -> list[dict]:
        rows = [dict(r) for r in self.db.execute("SELECT id, name, category FROM tags")]
        plan = tag_fold_plan(rows)
        for statement in tag_fold_sqls(plan):
            self.db.execute(statement)
        self.db.commit()
        return plan

    def attached(self) -> dict[str, set[str]]:
        return {
            row["name"]: set(row["slugs"].split(","))
            for row in self.db.execute(
                "SELECT t.name, GROUP_CONCAT(w.slug) AS slugs FROM work_tags wt "
                "JOIN tags t ON t.id = wt.tag_id JOIN works w ON w.id = wt.work_id "
                "GROUP BY t.name"
            )
        }

    def flags(self, name: str, slug: str = "a") -> tuple[int, int]:
        row = self.db.execute(
            "SELECT wt.from_cli, wt.from_web FROM work_tags wt JOIN works w ON w.id = wt.work_id "
            "WHERE wt.tag_id = (SELECT id FROM tags WHERE name = ?) AND w.slug = ?",
            (name, slug),
        ).fetchone()
        return (int(row["from_cli"]), int(row["from_web"])) if row else (-1, -1)

    def row_count(self, name: str) -> int:
        return int(self.db.execute("SELECT COUNT(*) FROM tags WHERE name = ?", (name,)).fetchone()[0])

    def test_legacy_case_is_renamed(self):
        self.seed("Chronicle", ("a",))
        self.assertEqual([step["to"] for step in self.fold()], [["chronicle"]])
        self.assertEqual(self.attached(), {"chronicle": {"a"}})
        self.assertEqual(self.flags("chronicle"), (1, 0))

    def test_traditional_is_folded(self):
        self.seed("歷史", ("a", "b"))
        self.fold()
        self.assertEqual(self.attached(), {"历史": {"a", "b"}})

    def test_spaces_split_one_row_into_several_tags(self):
        self.seed("sci fi", ("a",))
        self.seed("space", ("b",))
        self.fold()
        self.assertEqual(self.attached(), {"sci": {"a"}, "fi": {"a"}, "space": {"b"}})

    def test_existing_canonical_row_absorbs_the_legacy_one(self):
        # Work a holds both rows, so the merge must union the ownership flags;
        # work b only has the canonical one and must stay browser-owned.
        self.seed("Chronicle", ("a",), cli=1, web=0)
        self.seed("chronicle", ("a", "b"), cli=0, web=1)
        self.fold()
        self.assertEqual(self.attached(), {"chronicle": {"a", "b"}})
        self.assertEqual(self.flags("chronicle", "a"), (1, 1), "ownership flags union")
        self.assertEqual(self.flags("chronicle", "b"), (0, 1))
        self.assertEqual(self.row_count("Chronicle"), 0, "the legacy row is gone")

    def test_canonical_names_are_left_alone(self):
        self.seed("sci-fi", ("a",))
        self.seed("历史", ("a",))
        self.assertEqual(self.fold(), [])
        self.assertEqual(self.attached(), {"sci-fi": {"a"}, "历史": {"a"}})

    def test_a_name_with_no_canonical_form_survives(self):
        self.seed("!!!", ("a",))
        self.assertEqual(self.fold(), [])
        self.assertEqual(self.attached(), {"!!!": {"a"}})

    def test_a_step_that_went_stale_before_the_sql_runs_is_a_noop(self):
        self.seed("Chronicle", ("a",))
        rows = [dict(r) for r in self.db.execute("SELECT id, name, category FROM tags")]
        plan = tag_fold_plan(rows)
        # The browser renames the tag between the plan query and the batch.
        self.db.execute("UPDATE tags SET name = 'medieval' WHERE id = ?", (plan[0]["id"],))
        self.db.commit()
        for statement in tag_fold_sqls(plan):
            self.db.execute(statement)
        self.db.commit()
        self.assertEqual(self.attached(), {"medieval": {"a"}})
        self.assertEqual(self.row_count("chronicle"), 0, "no orphan keeper row")


class LayoutTagDeclarationTests(TempWorkspace):
    def test_presence_of_the_tags_key_is_recorded(self):
        without = self.tmp / "without"
        write(without / "work.yaml", "slug: without\ntitle: Without\n")
        write(without / "001-a.md", "Body.\n")
        self.assertFalse(scan_work_dir(without).tags_declared)

        with_tags = self.tmp / "with-tags"
        write(with_tags / "work.yaml", "slug: with-tags\ntitle: With\ntags: [a, b]\nlang: zh-Hant\n")
        write(with_tags / "001-a.md", "Body.\n")
        source = scan_work_dir(with_tags)
        self.assertTrue(source.tags_declared)
        self.assertEqual(source.tags, ["a", "b"])
        self.assertEqual(source.lang, "zh-Hant")
        # Round-trips through to_meta (export writes this back to work.yaml).
        self.assertEqual(source.to_meta()["lang"], "zh-Hant")


class IngestTagOwnershipTests(TempWorkspace):
    """The gate is a declaration, not emptiness: no `tags:` key means no writes."""

    def setUp(self) -> None:
        super().setUp()
        self.stage = self.tmp / "source"

    def ingest(self):
        return run_cli(
            [
                "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
                "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
            ],
            env=self.env(),
        )

    def make_work(self, yaml_extra: str = "", chapter: str = "001-one.md") -> None:
        work = self.stage / "novel-a"
        write(work / "work.yaml", f"slug: novel-a\ntitle: Novel A\nkind: novel\nstatus: completed\n{yaml_extra}")
        write(work / chapter, "# One\n\nBody of the chapter.\n")

    def add_browser_tag(self, tag: str) -> None:
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute("INSERT OR IGNORE INTO tags (name) VALUES (?)", (tag,))
            conn.execute(
                "INSERT OR IGNORE INTO work_tags (work_id, tag_id, from_web) "
                "SELECT w.id, t.id, 1 FROM works w, tags t WHERE w.slug = 'novel-a' AND t.name = ?",
                (tag,),
            )
            conn.execute(
                "UPDATE work_tags SET from_web = 1 WHERE work_id = (SELECT id FROM works WHERE slug = 'novel-a') "
                "AND tag_id = (SELECT id FROM tags WHERE name = ?)",
                (tag,),
            )
            conn.commit()
        finally:
            conn.close()

    def tags(self) -> dict[str, tuple[int, int]]:
        conn = sqlite3.connect(str(self.db_path))
        try:
            return {
                row[0]: (int(row[1]), int(row[2]))
                for row in conn.execute(
                    "SELECT t.name, wt.from_cli, wt.from_web FROM work_tags wt "
                    "JOIN tags t ON t.id = wt.tag_id ORDER BY t.name"
                )
            }
        finally:
            conn.close()

    def test_reimport_without_a_tags_key_keeps_browser_tags(self):
        self.make_work()
        self.assertEqual(self.ingest().returncode, 0)
        self.add_browser_tag("browser")
        # Touch the chapter so this is a real re-import, not a no-op.
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nRevised body text.\n")
        self.assertEqual(self.ingest().returncode, 0)
        self.assertEqual(self.tags(), {"browser": (0, 1)})

    def test_union_of_yaml_and_browser_tags(self):
        self.make_work("tags: [a, b]\n")
        self.assertEqual(self.ingest().returncode, 0)
        self.add_browser_tag("c")
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nRevised body text.\n")
        self.assertEqual(self.ingest().returncode, 0)
        self.assertEqual(self.tags(), {"a": (1, 0), "b": (1, 0), "c": (0, 1)})

    def test_ingest_folds_legacy_tag_names(self):
        self.make_work("tags: [a]\n")
        self.assertEqual(self.ingest().returncode, 0)
        # A row as the pre-canonical shape would have written it.
        conn = sqlite3.connect(str(self.db_path))
        conn.execute("INSERT INTO tags (name) VALUES ('Chronicle')")
        conn.execute(
            "INSERT INTO work_tags (work_id, tag_id, from_web) VALUES ("
            "(SELECT id FROM works WHERE slug = 'novel-a'), (SELECT id FROM tags WHERE name = 'Chronicle'), 1)"
        )
        conn.commit()
        conn.close()
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nRevised body text.\n")
        self.assertEqual(self.ingest().returncode, 0)
        self.assertEqual(self.tags(), {"a": (1, 0), "chronicle": (0, 1)})

    def test_removing_a_yaml_tag_deletes_it_only_if_no_browser_claim(self):
        self.make_work("tags: [a, b]\n")
        self.assertEqual(self.ingest().returncode, 0)
        self.add_browser_tag("b")
        # Remove `a` from the declaration list, keep `b` (browser also claims it).
        write(
            self.stage / "novel-a" / "work.yaml",
            "slug: novel-a\ntitle: Novel A\nkind: novel\nstatus: completed\ntags: [b]\n",
        )
        self.assertEqual(self.ingest().returncode, 0)
        self.assertEqual(self.tags(), {"b": (1, 1)})

    def test_yaml_alias_resolves_to_the_canonical_tag(self):
        self.make_work("tags: [saga]\n")
        self.assertEqual(self.ingest().returncode, 0)
        conn = sqlite3.connect(str(self.db_path))
        conn.execute(
            "INSERT INTO tag_aliases (alias, tag_id) SELECT 'old-saga', id FROM tags WHERE name = 'saga'"
        )
        conn.commit()
        conn.close()
        # The YAML switches to the alias name; the tag set must not change.
        self.make_work("tags: [old-saga]\n")
        write(self.stage / "novel-a" / "001-one.md", "# One\n\nRevised body text.\n")
        self.assertEqual(self.ingest().returncode, 0)
        self.assertEqual(self.tags(), {"saga": (1, 0)})
        conn = sqlite3.connect(str(self.db_path))
        try:
            names = [r[0] for r in conn.execute("SELECT name FROM tags ORDER BY name")]
        finally:
            conn.close()
        self.assertEqual(names, ["saga"])

    def test_tags_key_that_merely_changes_order_still_reconciles(self):
        self.make_work("tags: [a]\n")
        self.assertEqual(self.ingest().returncode, 0)
        write(self.stage / "novel-a" / "work.yaml", "slug: novel-a\ntitle: Novel A\nkind: novel\nstatus: completed\ntags: []\n")
        self.assertEqual(self.ingest().returncode, 0)
        self.assertEqual(self.tags(), {})


if __name__ == "__main__":
    unittest.main()

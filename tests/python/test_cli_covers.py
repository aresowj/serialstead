"""CLI parity for generated covers: `bootstrap` and `ingest` draw the same art the Worker does.

Both commands use scripts/lib/cover.py, so the object they upload must equal what
the browser's "Generate cover" endpoint would produce for the same seed — and the
seed is the work slug, which keeps re-runs stable.
"""

from __future__ import annotations

import unittest
from pathlib import Path

from tests.python.helpers import TempWorkspace, run_cli

from lib.cover import generate_cover_svg


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def make_work(root: Path, slug: str, title: str, chapters: dict[str, str], *, kind: str = "novel") -> None:
    work = root / slug
    work.mkdir(parents=True, exist_ok=True)
    (work / "work.yaml").write_text(
        f"slug: {slug}\ntitle: {title}\nkind: {kind}\nstatus: completed\n", encoding="utf-8"
    )
    for name, body in chapters.items():
        write(work / name, body)


class BootstrapCoverTests(TempWorkspace):
    def _bootstrap(self, *extra: str):
        for i in (1, 2):
            write(self.raw / "novels" / "book" / f"{i:03d}-c{i}.md", f"# C{i}\n\nParagraph {i} uniqueword{i}.\n")
        plan_path = self.tmp / "bootstrap-plan.yaml"
        run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir), "--force-plan", "--quiet",
        ])
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet", *extra,
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        return plan_path

    def cover_uploads(self) -> list[dict]:
        return [row for row in self.logs() if row.get("kind") == "r2" and "/covers/" in str(row.get("target"))]

    def test_art_less_work_gets_a_cover(self):
        self._bootstrap()
        slug, key, title, author, kind = self.one("SELECT slug, cover_r2_key, title, author, kind FROM works")
        self.assertEqual(key, f"covers/{slug}.svg")

        stored = Path(self.r2_dir, "test-media", key)
        self.assertTrue(stored.exists(), f"{stored} was not uploaded")
        self.assertEqual(
            stored.read_text(encoding="utf-8"),
            generate_cover_svg(slug, title=title, author=author, kind=kind),
            "the CLI drew different art than the Worker would",
        )
        self.assertEqual(len(self.cover_uploads()), 1)

    def test_flag_skips_generation(self):
        self._bootstrap("--no-generated-covers")
        self.assertIsNone(self.one("SELECT cover_r2_key FROM works")[0])
        self.assertEqual(self.cover_uploads(), [])

    def test_a_cover_file_wins_over_drawn_art(self):
        (self.raw / "novels" / "book" / "media").mkdir(parents=True, exist_ok=True)
        # Discovery matches a cover to its work by name, so the slug is in it.
        write(self.raw / "novels" / "book" / "media" / "cover-book.png", "not really a png")
        self._bootstrap()
        slug, key = self.one("SELECT slug, cover_r2_key FROM works")
        self.assertEqual(key, f"media/{slug}/cover.png")
        self.assertEqual(self.cover_uploads(), [])

    def test_second_apply_does_not_redraw(self):
        plan_path = self._bootstrap()
        before = self.one("SELECT cover_r2_key FROM works")[0]
        proc = run_cli([
            "bootstrap", "--raw-dir", str(self.raw), "--stage-dir", str(self.stage),
            "--plan", str(plan_path), "--state-dir", str(self.state_dir),
            "--apply", "--db", "library", *self.wrangler_cmd(), "--quiet",
        ], env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(self.one("SELECT cover_r2_key FROM works")[0], before)
        # The state already knows the work, so no second object is drawn or uploaded.
        self.assertEqual(len(self.cover_uploads()), 1)


class IngestCoverTests(TempWorkspace):
    def ingest(self, *extra: str):
        args = [
            "ingest", "--source", str(self.stage), "--out-dir", str(self.out),
            "--state-dir", str(self.state_dir), "--db", "library", *self.wrangler_cmd(), "--quiet",
        ]
        proc = run_cli(args + list(extra), env=self.env())
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        return proc

    def cover_uploads(self) -> list[dict]:
        return [row for row in self.logs() if row.get("kind") == "r2" and "/covers/" in str(row.get("target"))]

    def test_new_work_gets_a_cover(self):
        make_work(self.stage, "novel-a", "Novel A", {"001-one.md": "# One\n\nuniqueword.\n"})
        self.ingest()
        slug, key = self.one("SELECT slug, cover_r2_key FROM works")
        self.assertEqual(key, f"covers/{slug}.svg")
        self.assertTrue(Path(self.r2_dir, "test-media", key).exists())

    def test_flag_skips_generation(self):
        make_work(self.stage, "novel-a", "Novel A", {"001-one.md": "# One\n\nuniqueword.\n"})
        self.ingest("--no-generated-covers")
        self.assertIsNone(self.one("SELECT cover_r2_key FROM works")[0])
        self.assertEqual(self.cover_uploads(), [])

    def test_redrawing_for_an_existing_work_is_left_to_the_browser(self):
        make_work(self.stage, "novel-a", "Novel A", {"001-one.md": "# One\n\nuniqueword.\n"})
        self.ingest()
        # Pretend the reader rolled a preferred cover in the browser.
        picked = "media/novel-a/cover.png"
        self.db.execute("UPDATE works SET cover_r2_key = ? WHERE slug = 'novel-a'", (picked,))
        self.db.commit()

        write(self.stage / "novel-a" / "002-two.md", "# Two\n\nAnother chapter.\n")
        self.ingest()
        self.assertEqual(self.one("SELECT cover_r2_key FROM works WHERE slug='novel-a'")[0], picked)

        # A work the state has never seen is still drawn, even on a later run.
        make_work(self.stage, "novel-b", "Novel B", {"001-one.md": "# One\n\nThird book.\n"})
        self.ingest()
        self.assertEqual(self.one("SELECT cover_r2_key FROM works WHERE slug='novel-b'")[0], "covers/novel-b.svg")


if __name__ == "__main__":
    unittest.main()

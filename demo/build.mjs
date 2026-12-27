// Materialize the real API responses in a disposable local D1. Only JSON ships.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { bundleModule, createWorker, seedWork } from "../tests/worker/harness.mjs";

const books = [
  ["alice", "Alice’s Adventures in Wonderland", "Lewis Carroll", "Fantasy", 12,
    "A white rabbit with a pocket watch leads Alice into a world governed by peculiar rules."],
  ["frankenstein", "Frankenstein", "Mary Shelley", "Gothic", 29,
    "An Arctic explorer rescues a scientist pursuing the creature he brought to life."],
  ["pride-and-prejudice", "Pride and Prejudice", "Jane Austen", "Romance", 61,
    "Elizabeth Bennet has made up her mind about Mr Darcy. A letter gives her reason to reconsider."],
];

const { coverBytes, coverKey, renderCoverSvg } = await bundleModule("src/worker/cover.ts");
const worker = await createWorker();
const pages = {};
async function capture(path) {
  const response = await worker.fetch(path);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  pages[path] = await response.json();
}

try {
  for (const [slug, title, author, tag, count, summary] of books) {
    const text = readFileSync(new URL(`books/${slug}.txt`, import.meta.url), "utf8");
    const chapters = text.trim().split(/^# /m).slice(1).map((section, index) => {
      const [heading, ...paragraphs] = section.trim().split("\n\n");
      const body = paragraphs.map(p => p.replace(/\n/g, " ")).join("\n\n");
      return { title: heading, slug: String(index + 1), body,
        hashes: [createHash("sha256").update(body).digest("hex")] };
    });
    if (chapters.length !== count || chapters.some(c => !c.body)) throw new Error(slug);
    await seedWork(worker.db, { slug, title, author, summary, tags: ["Classics", tag], chapters,
      now: "2026-01-01T00:00:00.000Z" });
    const key = coverKey(slug);
    pages[`/api/media/${key}`] = renderCoverSvg(await coverBytes(slug), { title, author, kind: "novel" });
    await worker.db.prepare("UPDATE works SET cover_r2_key = ? WHERE slug = ?").bind(key, slug).run();
    const path = `/api/works/${slug}`;
    await capture(path);
    for (const chapter of chapters) {
      const url = `${path}/chapters/`;
      await capture(url + chapter.slug);
      await capture(url + pages[url + chapter.slug].chapter.id + "/versions");
    }
  }
  for (const path of ["/api/works", "/api/taxonomy", "/api/bookmarks"]) await capture(path);
  writeFileSync(new URL("library.json", import.meta.url), JSON.stringify(pages));
} finally {
  await worker.dispose();
}

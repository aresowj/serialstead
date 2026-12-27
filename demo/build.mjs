// Materialize the real API responses in a disposable local D1. Only JSON ships.
import { splitOnPattern } from "../src/ui/lib/split.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { bundleModule, createWorker, seedWork } from "../tests/worker/harness.mjs";

const books = [
  ["alice", "Alice’s Adventures in Wonderland", "Lewis Carroll", "Fantasy", 12,
    "A white rabbit with a pocket watch leads Alice into a world governed by peculiar rules."],
  ["frankenstein", "Frankenstein", "Mary Shelley", "Gothic", 29,
    "An Arctic explorer rescues a scientist pursuing the creature he brought to life."],
  ["pride-and-prejudice", "Pride and Prejudice", "Jane Austen", "Romance", 61,
    "Elizabeth Bennet has made up her mind about Mr Darcy. A letter gives her reason to reconsider."],
  ["xiyouji", "西遊記", "吳承恩", "神魔小說", 100,
    "孫悟空、豬八戒與沙悟淨護送唐僧西行取經，沿途歷經九九八十一難。", "zh-Hant"],
  ["botchan", "坊っちゃん", "夏目漱石", "風刺小説", 11,
    "東京から四国の中学校に赴任した数学教師が、持ち前の正義感で騒動を巻き起こす。", "ja"],
  ["airlock-bound", "Airlock Bound", "Studio High Sea", "Fantasy", 9,
    "A disturbance in the forest draws Gale into an encounter that changes how he sees his world.", null, "ongoing"],
  ["gakusei", "がくせいになりました", "もりゃき.xyz", "異世界", 19,
    "見知らぬ世界で目覚めたセドリック。学校で出会う数学の常識は、彼が知るものとは少し違っていた。", "ja", "completed"],
  ["joso-danshi-kakumei", "女装男子革命", "@kanda3", "恋愛", 5,
    "静かに過ごすはずだった島での夏。初日の朝の出会いが、二人の日常を変えていく。", "ja", "completed"],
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
  for (const [slug, title, author, tag, count, summary, lang = null, serialStatus] of books) {
    const text = readFileSync(new URL(`books/${slug}.txt`, import.meta.url), "utf8");
    const { chapters: sections } = splitOnPattern(text, "^# .+$");
    const chapters = sections.map(({ title: heading, text: content }, index) => {
      const paragraphs = content.split("\n\n");
      const body = paragraphs.map(p => p.replace(/\n/g, " ")).join("\n\n");
      return { title: heading, slug: String(index + 1), body,
        hashes: [createHash("sha256").update(body).digest("hex")] };
    });
    if (chapters.length !== count || chapters.some(c => !c.body)) throw new Error(slug);
    await seedWork(worker.db, { slug, title, author, summary, status: serialStatus ?? "completed",
      tags: [serialStatus ? "Web serials" : "Classics", tag], chapters,
      now: "2026-01-01T00:00:00.000Z" });
    const art = new URL(`art/${slug}.jpg`, import.meta.url);
    const key = existsSync(art) ? `covers/${slug}.jpg` : coverKey(slug);
    if (existsSync(art)) pages[`/api/media/${key}`] = readFileSync(art, "base64");
    else pages[`/api/media/${key}`] = renderCoverSvg(await coverBytes(slug), { title, author, kind: "novel" });
    await worker.db.prepare("UPDATE works SET cover_r2_key = ?, lang = ? WHERE slug = ?").bind(key, lang, slug).run();
    const path = `/api/works/${slug}`;
    await capture(path);
    for (const chapter of chapters) {
      const url = `${path}/chapters/`;
      await capture(url + chapter.slug);
      const plate = new URL(`art/${slug}-${chapter.slug}.jpg`, import.meta.url);
      if (existsSync(plate)) {
        const image = `/api/media/plates/${slug}-${chapter.slug}.jpg`;
        pages[image] = readFileSync(plate, "base64");
        pages[url + chapter.slug].illustrations = [{ paragraphIndex: 0, url: image }];
      }
      await capture(url + pages[url + chapter.slug].chapter.id + "/versions");
    }
  }
  for (const path of ["/api/works", "/api/taxonomy", "/api/bookmarks"]) await capture(path);
  writeFileSync(new URL("library.json", import.meta.url), JSON.stringify(pages));
} finally {
  await worker.dispose();
}

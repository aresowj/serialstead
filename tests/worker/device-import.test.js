/**
 * On-device import pipeline: ZIP reader, encoding detection, DOM HTML→Markdown
 * port, and EPUB extraction.
 *
 * `htmltext.js` is pinned against the same `crawl-cases.json` body fixtures as
 * the Worker/Python converters, proving the DOMParser port matches the Worker
 * rules. The EPUB fixture is built in-test with `CompressionStream("deflate-raw")`
 * so no binary fixture is committed.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import { parseZip, readZipEntry, extractZip } from "../../src/ui/lib/import/zip.js";
import { decodeBytes } from "../../src/ui/lib/import/encoding.js";
import {
  htmlToMarkdown,
  htmlTitleSuggestion,
  chapterBody,
  looksJsRendered,
  dropLeakedTitleLine,
} from "../../src/ui/lib/import/htmltext.js";
import { parseEpub } from "../../src/ui/lib/import/epub.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/crawl-cases.json"), "utf8"));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://library.test/" });
globalThis.DOMParser = dom.window.DOMParser;

// ---- ZIP builder -----------------------------------------------------------
async function deflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Build a small ZIP archive. Each file is `{ name, data, method? }`; method 8
 * deflates via CompressionStream, method 0 stores bytes as-is.
 */
async function makeZip(files) {
  const encoder = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const file of files) {
    const name = encoder.encode(file.name);
    const raw = typeof file.data === "string" ? encoder.encode(file.data) : new Uint8Array(file.data);
    const method = file.method ?? 8;
    const payload = method === 8 ? await deflateRaw(raw) : raw;

    const local = new Uint8Array(30 + name.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, 0, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    local.set(payload, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, 0, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralStart = offset;
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralStart, true);

  const out = new Uint8Array(centralStart + centralSize + eocd.length);
  let pos = 0;
  for (const part of locals) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centrals) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

const decoder = new TextDecoder("utf-8");

// ---- ZIP -------------------------------------------------------------------
test("zip: central directory entries, stored and deflated extraction", async () => {
  const zip = await makeZip([
    { name: "stored.txt", data: "stored bytes", method: 0 },
    { name: "dir/deflated.txt", data: "deflated bytes — 世界", method: 8 },
  ]);
  const { entries } = parseZip(zip);
  assert.deepEqual(entries.map((entry) => entry.name), ["stored.txt", "dir/deflated.txt"]);
  assert.equal(entries[0].method, 0);
  assert.equal(entries[0].uncompressedSize, 12);
  assert.equal(entries[1].method, 8);

  assert.equal(decoder.decode(await readZipEntry(zip, entries[0])), "stored bytes");
  assert.equal(decoder.decode(await readZipEntry(zip, entries[1])), "deflated bytes — 世界");

  const all = await extractZip(zip);
  assert.deepEqual([...all.keys()], ["stored.txt", "dir/deflated.txt"]);
  assert.equal(decoder.decode(all.get("dir/deflated.txt")), "deflated bytes — 世界");
});

test("zip: malformed input fails with a clear error", () => {
  assert.throws(() => parseZip(new Uint8Array(4)), /too small|central directory/);
  assert.throws(() => parseZip(new Uint8Array(64)), /central directory/);
});

// ---- Encoding --------------------------------------------------------------
test("encoding: UTF-8, BOM variants and UTF-16 with and without BOM", () => {
  const utf8 = new TextEncoder().encode("Hello 世界\nline two");
  assert.deepEqual(
    (({ encoding, text }) => ({ encoding, text }))(decodeBytes(utf8)),
    { encoding: "utf-8", text: "Hello 世界\nline two" },
  );

  const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]);
  const bomDecoded = decodeBytes(utf8Bom);
  assert.equal(bomDecoded.encoding, "utf-8-sig");
  assert.equal(bomDecoded.hadBom, true);
  assert.equal(bomDecoded.text, "Hello 世界\nline two");

  const text = "UTF sixteen 世界\n";
  const le = Buffer.from(text, "utf16le");
  const leBom = new Uint8Array([0xff, 0xfe, ...le]);
  const leDecoded = decodeBytes(leBom);
  assert.equal(leDecoded.encoding, "utf-16-le");
  assert.equal(leDecoded.text, text);

  const be = Buffer.alloc(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1];
    be[i + 1] = le[i];
  }
  const beDecoded = decodeBytes(new Uint8Array([0xfe, 0xff, ...be]));
  assert.equal(beDecoded.encoding, "utf-16-be");
  assert.equal(beDecoded.text, text);

  const leNoBom = decodeBytes(new Uint8Array(le));
  assert.equal(leNoBom.encoding, "utf-16-le");
  assert.equal(leNoBom.text, text);
  assert.ok(leNoBom.warnings.some((warning) => warning.includes("UTF-16 without BOM")));

  const beNoBom = decodeBytes(new Uint8Array(be));
  assert.equal(beNoBom.encoding, "utf-16-be");
  assert.equal(beNoBom.text, text);
});

test("encoding: legacy probes gb18030, big5, shift_jis and windows-1252", () => {
  const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
  const gbkDecoded = decodeBytes(gbk);
  assert.equal(gbkDecoded.text, "中文测试");
  assert.ok(["gb18030", "gbk"].includes(gbkDecoded.encoding), gbkDecoded.encoding);

  const big5 = new Uint8Array([0xa4, 0xa4, 0xa4, 0xe5, 0xb4, 0xfa, 0xb8, 0xd5]);
  const big5Decoded = decodeBytes(big5);
  assert.equal(big5Decoded.encoding, "big5");
  assert.equal(big5Decoded.text, "中文測試");

  const sjis = new Uint8Array([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]);
  const sjisDecoded = decodeBytes(sjis);
  assert.equal(sjisDecoded.encoding, "shift_jis");
  assert.equal(sjisDecoded.text, "こんにちは");

  const win = new Uint8Array([0xe9, 0xe8, 0xfc, 0x20, 0x63, 0x61, 0x66, 0xe9]);
  const winDecoded = decodeBytes(win);
  assert.equal(winDecoded.encoding, "windows-1252");
  assert.equal(winDecoded.text, "éèü café");
});

test("encoding: never throws and warns on bad input", () => {
  const empty = decodeBytes(new Uint8Array(0));
  assert.equal(empty.encoding, "utf-8");
  assert.equal(empty.text, "");
  assert.ok(empty.warnings.length > 0);

  // A truncated UTF-16 BOM payload: decode cannot succeed, yet the function
  // returns a best-effort UTF-8 text with warnings instead of throwing.
  const brokenBom = decodeBytes(new Uint8Array([0xff, 0xfe, 0x41]));
  assert.equal(typeof brokenBom.text, "string");
  assert.equal(brokenBom.warning, true);
  assert.ok(brokenBom.warnings.length > 0);

  // Invalid UTF-8 bytes fall through to the legacy probes (windows-1252).
  const invalidUtf8 = decodeBytes(new Uint8Array([0xff, 0xff, 0xff]));
  assert.equal(typeof invalidUtf8.text, "string");
  assert.ok(invalidUtf8.encoding.length > 0);
});

// ---- HTML → Markdown parity with the Worker fixtures -----------------------
test("htmltext: body fixtures match the Worker/Python contract", () => {
  assert.ok(FIXTURE.body.length >= 5, "the fixture file lost its body cases");
  for (const entry of FIXTURE.body) {
    const { html, expected } = entry;
    assert.equal(htmlToMarkdown(html), expected.markdown, `${entry.name}: htmlToMarkdown`);
    const body = chapterBody(html);
    assert.equal(body.text, expected.text, `${entry.name}: chapter_body text`);
    assert.equal(body.dropped, expected.dropped, `${entry.name}: dropped lines`);
    assert.equal(looksJsRendered(html), expected.jsRendered, `${entry.name}: looksJsRendered`);
  }
});

test("htmltext: title suggestion and leaked-title drop follow the Worker rules", () => {
  assert.equal(
    htmlTitleSuggestion('<html><head><meta property="og:title" content="OG Title"><title>Site</title></head></html>'),
    "OG Title",
  );
  assert.equal(
    htmlTitleSuggestion('<html><head><title>Chapter 1 - Site Name</title></head></html>'),
    "Chapter 1",
  );
  assert.equal(htmlTitleSuggestion("<html><body><h1># Heading</h1></body></html>"), "Heading");
  assert.equal(htmlTitleSuggestion("<html><body><p>no title</p></body></html>"), null);

  const html = "<html><head><title>Title</title></head><body><p>Body.</p></body></html>";
  assert.equal(dropLeakedTitleLine(htmlToMarkdown(html), html).trim(), "Body.");
});

// ---- EPUB ------------------------------------------------------------------
test("epub: container → OPF metadata/spine → chapters and manifest media", async () => {
  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const epub = await makeZip([
    { name: "mimetype", data: "application/epub+zip", method: 0 },
    {
      name: "META-INF/container.xml",
      data: `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
    {
      name: "OEBPS/content.opf",
      data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">test-book</dc:identifier>
    <dc:title>Test Book</dc:title>
    <dc:creator>Ada Author</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="img" href="images/pic.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="c2"/>
    <itemref idref="c1"/>
  </spine>
</package>`,
    },
    {
      name: "OEBPS/chapter1.xhtml",
      data: `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter One - Site</title></head><body><h1>Chapter One</h1><p>First chapter <strong>body</strong>.</p></body></html>`,
    },
    {
      name: "OEBPS/chapter2.xhtml",
      data: `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter Two</title></head><body><h1>Chapter Two</h1><p>Second chapter body.</p></body></html>`,
    },
    { name: "OEBPS/images/pic.png", data: imageBytes, method: 0 },
  ]);

  const book = await parseEpub(epub);
  assert.equal(book.title, "Test Book");
  assert.equal(book.author, "Ada Author");
  assert.equal(book.lang, "en");
  assert.deepEqual(
    book.chapters.map((chapter) => chapter.title),
    ["Chapter Two", "Chapter One"],
    "spine order is preserved",
  );
  assert.equal(book.chapters[0].body, "# Chapter Two\n\nSecond chapter body.");
  assert.equal(book.chapters[1].body, "# Chapter One\n\nFirst chapter **body**.");
  assert.equal(book.media.length, 1);
  assert.equal(book.media[0].name, "OEBPS/images/pic.png");
  assert.deepEqual(book.media[0].bytes, imageBytes);
});

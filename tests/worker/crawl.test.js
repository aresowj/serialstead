/**
 * The Worker-side crawler port: discovery (`src/worker/crawl.ts`) and body
 * extraction (`src/worker/htmltext.ts`).
 *
 * Half of this file replays `tests/fixtures/crawl-cases.json` — the same file
 * `tests/python/test_crawl_parity.py` runs through `scripts/lib/crawl.py`, so a
 * behavior change on one side fails the other suite. The rest covers the port's
 * own contract: injected transport (no network, ever), typed `CrawlError`s, and
 * the invariants — the announced total travels with the found list, a list that
 * counts itself down is turned into reading order, and a generic anchor list
 * never invents author or summary metadata.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bundleModule } from "./harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/crawl-cases.json"), "utf8"));

const { discover, adapterNameFor, CrawlError } = await bundleModule("src/worker/crawl.ts");
const { htmlToMarkdown, chapterBody, looksJsRendered, dropLeakedTitleLine } = await bundleModule("src/worker/htmltext.ts");

/** The fixture's injected transport: a URL table, and a log of what was asked. */
function stubFetcher(pages, log = []) {
  return {
    async get(url, headers) {
      log.push({ url, headers: headers ?? null });
      const page = pages[url];
      assert.ok(page, `the fixture serves no page for ${url}`);
      return { url: page.url, text: page.text };
    },
  };
}

function runDiscovery(entry, log = []) {
  return discover(stubFetcher(entry.pages, log), entry.url, {
    adapter: entry.options?.adapter ?? null,
    linkPattern: entry.options?.linkPattern ?? null,
    maxTags: entry.options?.maxTags ?? 10,
  });
}

function shapeOf(found) {
  const target = (t) => ({
    url: t.url,
    title: t.title,
    number: t.number,
    free: t.free,
    blockedReason: t.blockedReason,
    wordCount: t.wordCount,
  });
  return {
    source: found.source,
    workUrl: found.workUrl,
    title: found.title,
    author: found.author,
    summary: found.summary,
    status: found.status,
    tags: found.tags,
    expectedChapters: found.expectedChapters,
    targets: found.targets.map(target),
    blocked: found.blocked.map(target),
    warnings: found.warnings,
    extras: found.extras,
  };
}

/**
 * Two pinned messages embed whatever the JSON/regex engine said, and the two
 * engines word that differently. Everything up to and including the leading
 * `": "` is compared; the detail after it is the port's own.
 */
function assertMessage(actual, pinned, name) {
  const dynamic = pinned.includes("was not JSON: ") || pinned.includes("link-pattern regex: ");
  if (dynamic) {
    const prefix = pinned.slice(0, pinned.indexOf(": ") + 2);
    assert.ok(actual.startsWith(prefix), `${name}: expected "${actual}" to start with "${prefix}"`);
  } else {
    assert.equal(actual, pinned, name);
  }
}

test("discovery fixtures match the Python port, case by case", async () => {
  assert.ok(FIXTURE.discovery.length >= 12, "the fixture file lost its discovery cases");
  for (const entry of FIXTURE.discovery) {
    const log = [];
    if (entry.expected.error) {
      await assert.rejects(
        () => runDiscovery(entry, log),
        (error) => {
          assert.ok(error instanceof CrawlError, `${entry.name}: not a CrawlError (${error && error.name})`);
          assertMessage(error.message, entry.expected.error.message, `${entry.name}: message`);
          assert.equal(error.hint ?? "", entry.expected.error.hint, `${entry.name}: hint`);
          return true;
        },
        entry.name,
      );
    } else {
      const found = await runDiscovery(entry, log);
      const { calls, ...expected } = entry.expected;
      assert.deepEqual(shapeOf(found), expected, entry.name);
      assert.ok(Array.isArray(calls), `${entry.name}: the fixture pins its request log`);
    }
    assert.deepEqual(log.map((call) => call.url), entry.expected.calls, `${entry.name}: requests made`);
  }
});

test("adapter is chosen by host suffix, the same table as the CLI", () => {
  for (const entry of FIXTURE.adapters) {
    assert.equal(adapterNameFor(entry.url), entry.expected, entry.url);
  }
});

test("nothing but the injected fetcher is ever called", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("discovery reached the network");
  };
  try {
    const entry = FIXTURE.discovery[0];
    const found = await runDiscovery(entry);
    assert.equal(found.targets.length, entry.expected.targets.length);
    const generic = FIXTURE.discovery.find((caseEntry) => caseEntry.expected.source === "generic");
    assert.ok((await runDiscovery(generic)).targets.length >= 2);
  } finally {
    globalThis.fetch = real;
  }
});

// ---- typed failures ---------------------------------------------------------
async function errorFor(entryName, overrides = {}) {
  const entry = FIXTURE.discovery.find((caseEntry) => caseEntry.name === entryName) ?? FIXTURE.discovery.find((caseEntry) => caseEntry.name.startsWith(entryName));
  assert.ok(entry, `no fixture case named ${entryName}`);
  try {
    await runDiscovery({ ...entry, ...overrides, options: { ...entry.options, ...overrides.options } });
  } catch (error) {
    return error;
  }
  throw new assert.AssertionError({ message: `${entryName}: expected a throw` });
}

test("every discovery failure is a CrawlError with a stable kind", async () => {
  const cases = [
    ["generic: a page with one link is refused", "too_few_links"],
    ["generic: an invalid link-pattern regex is refused", "bad_link_pattern"],
  ];
  for (const [name, kind] of cases) {
    const error = await errorFor(name);
    assert.ok(error instanceof CrawlError, name);
    assert.equal(error.name, "CrawlError", name);
    assert.equal(error.kind, kind, name);
    assert.ok(error.message.length > 10, name);
  }
});

test("an unknown adapter name is refused", async () => {
  const error = await errorFor("generic: folder grouping", { options: { adapter: "nope.example" } });
  assert.equal(error.kind, "unknown_adapter");
  assert.match(error.message, /nope\.example/);
  assert.match(error.hint, /generic/);
});

// ---- the invariants --------------------------------------------------------
test("the source's announced total travels next to what was found", async () => {
  const entry = FIXTURE.discovery.find((caseEntry) => caseEntry.name.includes("共261章"));
  assert.ok(entry, "the fixture keeps the announced-total case");
  const found = await runDiscovery(entry);
  assert.equal(found.expectedChapters, 261, "the page announced 261");
  assert.equal(found.targets.length, 10, "the page rendered ten links");
  assert.equal(found.blocked.length, 0);

  // A generic page that prints no count for itself still warns when it offers
  // more rows, so the shortfall is never read as a complete list.
  const truncated = FIXTURE.discovery.find((caseEntry) => caseEntry.name.includes("expand control"));
  const generic = await runDiscovery(truncated);
  assert.equal(generic.expectedChapters, null);
  assert.ok(generic.warnings.some((warning) => warning.includes("may be truncated")), generic.warnings.join(" | "));
});

// ---- author and summary ----------------------------------------------------
test("a generic anchor list states neither author nor summary", async () => {
  for (const entry of FIXTURE.discovery.filter((caseEntry) => caseEntry.expected && caseEntry.expected.source === "generic")) {
    const found = await runDiscovery(entry);
    assert.equal(found.author, null, entry.name);
    assert.equal(found.summary, null, entry.name);
  }
});

// ---- reading order ---------------------------------------------------------
const NEWEST_FIRST = "chapter list looks newest-first; reversed it into reading order";

test("a newest-first generic list is reversed before it is numbered", async () => {
  const entry = FIXTURE.discovery.find((caseEntry) => caseEntry.name.includes("newest-first"));
  const found = await runDiscovery(entry);
  assert.equal(found.warnings[0], NEWEST_FIRST, "the reversal is the first warning the reader sees");
  assert.deepEqual(
    found.targets.map((target) => target.url),
    ["/book/77/5", "/book/77/6", "/book/77/7", "/book/77/8", "/book/77/9"].map((tail) => `https://host.test${tail}`),
    "reading order, not the order the page printed",
  );
  assert.deepEqual(
    found.targets.map((target) => target.number),
    [1, 2, 3, 4, 5],
    "the staged numbering follows the reversed list",
  );

  // Latin anchors count themselves the same way.
  const latin = FIXTURE.discovery.find((caseEntry) => caseEntry.name.includes("latin list numbered Chapter N"));
  const latinFound = await runDiscovery(latin);
  assert.equal(latinFound.warnings[0], NEWEST_FIRST);
  assert.deepEqual(latinFound.targets.map((target) => target.title), ["Chapter 1", "Chapter 2", "Chapter 3", "Chapter 4"]);
});

test("a list that does not overwhelmingly count down keeps its published order", async () => {
  for (const needle of ["oldest-first", "unnumbered list"]) {
    const entry = FIXTURE.discovery.find((caseEntry) => caseEntry.name.includes(needle));
    assert.ok(entry, `the fixture keeps the ${needle} case`);
    const found = await runDiscovery(entry);
    assert.ok(!found.warnings.includes(NEWEST_FIRST), `${entry.name}: ${found.warnings.join(" | ")}`);
    assert.deepEqual(
      found.targets.map((target) => target.url),
      entry.expected.targets.map((target) => target.url),
      entry.name,
    );
  }

  // Two numbers is not a run: the threshold needs >= 3 numbered anchors.
  const pair = {
    url: "https://host.test/book/77",
    options: { adapter: null, linkPattern: null, maxTags: 10 },
    pages: {
      "https://host.test/book/77": {
        url: "https://host.test/book/77",
        text: '<html><head><title>某本书</title></head><body><div><a href="/book/77/9">第9章</a><a href="/book/77/8">第8章</a></div></body></html>',
      },
    },
  };
  const found = await runDiscovery(pair);
  assert.ok(!found.warnings.includes(NEWEST_FIRST), found.warnings.join(" | "));
  assert.deepEqual(found.targets.map((target) => target.url), [
    "https://host.test/book/77/9",
    "https://host.test/book/77/8",
  ]);
});

// ---- the announced total ---------------------------------------------------
test("the count a generic page prints for itself becomes expectedChapters", async () => {
  const cases = [
    ["共261章 announces the total", 261],
    ["an English page announces its chapter count", 87],
    ["the latest-chapter banner announces the count", 98],
    ["announces nothing declares no total", null],
  ];
  for (const [needle, expected] of cases) {
    const entry = FIXTURE.discovery.find((caseEntry) => caseEntry.name.includes(needle));
    assert.ok(entry, `the fixture keeps the "${needle}" case`);
    const log = [];
    const found = await runDiscovery(entry, log);
    assert.equal(found.expectedChapters, expected, entry.name);
    // The count is a completeness check, never a queue: the page is read once.
    assert.deepEqual(log.map((call) => call.url), [entry.url], `${entry.name}: discovery followed pagination`);
  }
});

// ---- body extraction -------------------------------------------------------
test("body fixtures match the Python port, case by case", () => {
  assert.ok(FIXTURE.body.length >= 5, "the fixture file lost its body cases");
  for (const entry of FIXTURE.body) {
    assert.equal(htmlToMarkdown(entry.html), entry.expected.markdown, `${entry.name}: htmlToMarkdown`);
    const body = chapterBody(entry.html);
    assert.equal(body.text, entry.expected.text, `${entry.name}: chapterBody text`);
    assert.equal(body.dropped, entry.expected.dropped, `${entry.name}: dropped lines`);
    assert.equal(looksJsRendered(entry.html), entry.expected.jsRendered, `${entry.name}: looksJsRendered`);
  }
});

test("a page without block tags is not converted", () => {
  const html = "第一章\n\n纯文本没有标签。";
  assert.deepEqual(chapterBody(html), { text: "第一章\n\n纯文本没有标签。", dropped: 0 });
  // `<pre>` is not in the block-tag list either; `<p>` is.
  assert.deepEqual(chapterBody("<pre>x</pre>"), { text: "<pre>x</pre>", dropped: 0 });
});

test("clean: false keeps the junk lines the cleaner would drop", () => {
  const html = "<p>正文正文正文</p><p>上一章 目录 下一章</p>";
  assert.equal(chapterBody(html).text, "正文正文正文");
  assert.equal(chapterBody(html, { clean: false }).text, "正文正文正文\n\n上一章 目录 下一章");
});

test("the leaked title line is only dropped inside the first three lines", () => {
  const html = "<title>书名</title><div><p>书名</p><p>正文</p></div>";
  assert.equal(dropLeakedTitleLine("书名\n\n正文\n", html), "正文\n");
  assert.equal(dropLeakedTitleLine("别的\n一行\n书名\n正文\n", html), "正文\n");
  assert.equal(dropLeakedTitleLine("别的\n一行\n二行\n书名\n正文\n", html), "别的\n一行\n二行\n书名\n正文\n");
  assert.equal(dropLeakedTitleLine("# 书名 #\n\n正文\n", html), "正文\n");
  assert.equal(dropLeakedTitleLine("书名\n\n正文\n", "<div>正文</div>"), "书名\n\n正文\n");
  // The Python side compares raw tag text, so an entity never matches back.
  assert.equal(dropLeakedTitleLine("Chapter 1 — go\n\n正文\n", "<title>Chapter 1 &mdash; go</title>"), "Chapter 1 — go\n\n正文\n");
});

test("looksJsRendered needs two markers, not one", () => {
  assert.equal(looksJsRendered('<div id="content_loading"></div>'), false);
  assert.equal(looksJsRendered('<div id="content_loading"></div><canvas id="c"></canvas>'), true);
  assert.equal(looksJsRendered("<div>plain prose</div>"), false);
});

test("page chrome is dropped and unknown tags are unwrapped", () => {
  const html = "<nav><a href=\"/x\">Home</a></nav><p>Body <span>text</span> here.</p>";
  assert.equal(htmlToMarkdown(html), "Body text here.\n");
});

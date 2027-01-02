import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { FsR2Adapter } from "../../src/local/r2.ts";

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "serialstead-r2-"));
  const root = path.join(dir, "media");
  const r2 = new FsR2Adapter(root);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, root, r2 };
}

function sha16(data) {
  return createHash("sha256").update(data).digest("hex").slice(0, 16);
}

function walkFiles(dir, prefix = "") {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

test("put/get/delete round-trip payload and exact sidecar metadata", async (t) => {
  const { root, r2 } = setup(t);
  const payload = new TextEncoder().encode("line one\nline two\n");
  await r2.put("chapters/book/001.md", "line one\nline two\n", {
    httpMetadata: { contentType: "text/markdown; charset=utf-8" },
  });

  assert.deepEqual(readFileSync(path.join(root, "chapters/book/001.md")), Buffer.from(payload));
  const sidecarPath = path.join(root, ".meta/chapters/book/001.md.json");
  assert.ok(existsSync(sidecarPath));
  const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
  assert.equal(sidecar.contentType, "text/markdown; charset=utf-8");
  assert.equal(sidecar.etag, `"${sha16(payload)}"`);
  assert.match(sidecar.etag, /^"[0-9a-f]{16}"$/);

  const object = await r2.get("chapters/book/001.md");
  assert.ok(object);
  assert.ok(object.body instanceof ReadableStream);
  assert.equal(object.httpEtag, sidecar.etag);
  assert.equal(await object.text(), "line one\nline two\n");
  assert.equal(Buffer.from(await object.arrayBuffer()).toString("utf8"), "line one\nline two\n");
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  assert.equal(headers.get("Content-Type"), "text/markdown; charset=utf-8");
  assert.equal(await new Response(object.body).text(), "line one\nline two\n");

  const head = await r2.head("chapters/book/001.md");
  assert.ok(head);
  assert.equal(head.httpEtag, sidecar.etag);
  assert.equal(await r2.get("chapters/book/missing.md"), null);
  assert.equal(await r2.head("chapters/book/missing.md"), null);

  await r2.delete("chapters/book/001.md");
  assert.equal(await r2.get("chapters/book/001.md"), null);
  assert.equal(await r2.head("chapters/book/001.md"), null);
  assert.equal(existsSync(path.join(root, "chapters/book/001.md")), false);
  assert.equal(existsSync(sidecarPath), false);
  await r2.delete("chapters/book/001.md");
});

test("put accepts string, Uint8Array, ArrayBuffer, ReadableStream, and Blob", async (t) => {
  const { r2 } = setup(t);
  await r2.put("blobs/string.txt", "hello", { httpMetadata: { contentType: "text/plain" } });
  await r2.put("blobs/bytes.bin", Uint8Array.from([0, 1, 2, 255]));
  await r2.put("blobs/arraybuffer.bin", Uint8Array.from([9, 8, 7]).buffer);
  await r2.put(
    "blobs/stream.txt",
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed "));
        controller.enqueue(new TextEncoder().encode("body"));
        controller.close();
      },
    }),
  );
  await r2.put("blobs/blob.bin", new Blob(["from blob"]));

  assert.equal(await (await r2.get("blobs/string.txt")).text(), "hello");
  assert.deepEqual(Array.from(new Uint8Array(await (await r2.get("blobs/bytes.bin")).arrayBuffer())), [0, 1, 2, 255]);
  assert.deepEqual(Array.from(new Uint8Array(await (await r2.get("blobs/arraybuffer.bin")).arrayBuffer())), [9, 8, 7]);
  assert.equal(await (await r2.get("blobs/stream.txt")).text(), "streamed body");
  assert.equal(await (await r2.get("blobs/blob.bin")).text(), "from blob");
});

test("missing sidecar falls back to extension MIME and a stat-based ETag", async (t) => {
  const { root, r2 } = setup(t);
  mkdirSync(path.join(root, "legacy"), { recursive: true });
  writeFileSync(path.join(root, "legacy/cover.png"), Buffer.from([137, 80, 78, 71]));

  const object = await r2.get("legacy/cover.png");
  assert.ok(object);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  assert.equal(headers.get("Content-Type"), "image/png");
  assert.match(object.httpEtag, /^".+"$/);
  assert.equal(object.httpEtag, (await r2.get("legacy/cover.png")).httpEtag);
  assert.deepEqual(Array.from(new Uint8Array(await object.arrayBuffer())), [137, 80, 78, 71]);
});

test("atomic writes leave no temp files and keep prior content on failure", async (t) => {
  const { root, r2 } = setup(t);
  await r2.put("covers/a.svg", "<svg>one</svg>", { httpMetadata: { contentType: "image/svg+xml" } });
  await r2.put("covers/a.svg", "<svg>two</svg>", { httpMetadata: { contentType: "image/svg+xml" } });
  assert.equal(await (await r2.get("covers/a.svg")).text(), "<svg>two</svg>");

  const temps = walkFiles(root).filter((file) => path.basename(file).startsWith(".tmp-"));
  assert.deepEqual(temps, []);

  const failing = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("partial"));
      controller.error(new Error("stream failed"));
    },
  });
  await assert.rejects(r2.put("covers/a.svg", failing));
  assert.equal(await (await r2.get("covers/a.svg")).text(), "<svg>two</svg>", "failed write leaves old payload");
  assert.deepEqual(
    walkFiles(root).filter((file) => path.basename(file).startsWith(".tmp-")),
    [],
  );
});

test("invalid keys are rejected for get, put, head, and delete", async (t) => {
  const { root, r2 } = setup(t);
  const badKeys = [
    "",
    "/absolute",
    "../outside",
    "covers/../../escalate",
    ".meta",
    ".meta/secret.json",
    ".META/secret.json",
    "a\\b",
    "a\0b",
    "a//b",
    "a/./b",
    "a/",
  ];
  for (const key of badKeys) {
    await assert.rejects(r2.get(key), `get rejects ${JSON.stringify(key)}`);
    await assert.rejects(r2.put(key, "x"), `put rejects ${JSON.stringify(key)}`);
    await assert.rejects(r2.head(key), `head rejects ${JSON.stringify(key)}`);
    await assert.rejects(r2.delete(key), `delete rejects ${JSON.stringify(key)}`);
  }
  assert.equal(existsSync(path.join(root, "..", "outside")), false);
});

test("symlinks escaping the bucket root are rejected on read and write", async (t) => {
  const { dir, root, r2 } = setup(t);
  const outsideDir = path.join(dir, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(path.join(outsideDir, "secret.txt"), "outside secret");
  symlinkSync(outsideDir, path.join(root, "escape-dir"));
  symlinkSync(path.join(outsideDir, "secret.txt"), path.join(root, "escape-file.txt"));

  await assert.rejects(r2.get("escape-file.txt"), /symlink|escapes/i);
  await assert.rejects(r2.get("escape-dir/secret.txt"), /symlink|escapes/i);
  await assert.rejects(r2.put("escape-dir/new.txt", "nope"), /symlink|escapes/i);
  await assert.rejects(r2.put("escape-file.txt", "nope"), /symlink|escapes/i);
  await assert.rejects(r2.head("escape-file.txt"), /symlink|escapes/i);
  await assert.rejects(r2.delete("escape-dir/secret.txt"), /symlink|escapes/i);
  assert.equal(readFileSync(path.join(outsideDir, "secret.txt"), "utf8"), "outside secret");
  assert.equal(existsSync(path.join(outsideDir, "new.txt")), false);
});

test("concurrent puts keep payload and sidecar consistent", async (t) => {
  const { root, r2 } = setup(t);
  const values = Array.from({ length: 8 }, (_, index) => `<svg>${index}</svg>`);
  await Promise.all(
    values.map((value) => r2.put("covers/race.svg", value, { httpMetadata: { contentType: "image/svg+xml" } })),
  );
  const object = await r2.get("covers/race.svg");
  assert.ok(object);
  const text = await object.text();
  assert.ok(values.includes(text), "payload is one whole write");
  const sidecar = JSON.parse(readFileSync(path.join(root, ".meta/covers/race.svg.json"), "utf8"));
  assert.equal(sidecar.etag, `"${sha16(Buffer.from(text))}"`);
  assert.equal(object.httpEtag, sidecar.etag);
  assert.deepEqual(
    walkFiles(root).filter((file) => path.basename(file).startsWith(".tmp-")),
    [],
  );
});

test("a metadata commit failure leaves the previous payload intact", async (t) => {
  const { root, r2 } = setup(t);
  await r2.put("covers/keep.svg", "<svg>old</svg>", { httpMetadata: { contentType: "image/svg+xml" } });
  const metaPath = path.join(root, ".meta/covers/keep.svg.json");
  unlinkSync(metaPath);
  mkdirSync(metaPath);
  await assert.rejects(r2.put("covers/keep.svg", "<svg>new</svg>", { httpMetadata: { contentType: "image/svg+xml" } }));
  assert.equal(readFileSync(path.join(root, "covers/keep.svg"), "utf8"), "<svg>old</svg>");
  const degraded = await r2.get("covers/keep.svg");
  assert.ok(degraded, "unreadable sidecar degrades to extension fallback");
  const degradedHeaders = new Headers();
  degraded.writeHttpMetadata(degradedHeaders);
  assert.equal(degradedHeaders.get("Content-Type"), "image/svg+xml");
  assert.deepEqual(
    walkFiles(root).filter((file) => path.basename(file).startsWith(".tmp-")),
    [],
  );
});

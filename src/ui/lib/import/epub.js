/**
 * EPUB extraction for the on-device importer.
 *
 * Reads the ZIP central directory via `zip.js`, follows
 * `META-INF/container.xml` → rootfile OPF → metadata + spine, extracts each
 * spine document through `htmltext.js`, and collects manifest images as media
 * candidates.
 *
 * Output shape (documented in `notes/PR-D.md`):
 *   {
 *     title: string | null,
 *     author: string | null,
 *     lang: string | null,
 *     chapters: [{ title: string, body: string }],
 *     media: [{ name: string, bytes: Uint8Array }]
 *   }
 */

import { decodeBytes } from "./encoding.js";
import { chapterBody, htmlTitleSuggestion } from "./htmltext.js";
import { parseZip, readZipEntry } from "./zip.js";

function normalizePath(value) {
  const parts = String(value ?? "").split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function dirnameOf(value) {
  const normalized = normalizePath(value);
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(0, index + 1) : "";
}

function resolveHref(baseDir, href) {
  const raw = String(href ?? "").split(/[?#]/)[0];
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    /* keep the raw href when it is not valid percent-encoding */
  }
  if (decoded.startsWith("/")) return normalizePath(decoded);
  return normalizePath(baseDir + decoded);
}

function attrOf(node, name) {
  return node.getAttribute(name) ?? node.getAttribute(name.toLowerCase()) ?? "";
}

function elementsByLocalName(doc, name) {
  const wanted = name.toLowerCase();
  const out = [];
  const all = doc.getElementsByTagName("*");
  for (let i = 0; i < all.length; i += 1) {
    const node = all[i];
    const local = (node.localName ?? node.tagName ?? "").toLowerCase();
    const tag = (node.tagName ?? "").toLowerCase();
    if (local === wanted || tag === wanted || tag.endsWith(`:${wanted}`)) out.push(node);
  }
  return out;
}

function parseXml(text) {
  return new DOMParser().parseFromString(String(text ?? ""), "application/xml");
}

function findEntry(entries, path) {
  const wanted = normalizePath(path);
  return (
    entries.find((entry) => normalizePath(entry.name) === wanted) ??
    entries.find((entry) => entry.name === path) ??
    null
  );
}

function containerRootfile(xmlText) {
  const doc = parseXml(xmlText);
  const rootfiles = elementsByLocalName(doc, "rootfile");
  for (const node of rootfiles) {
    const fullPath = attrOf(node, "full-path");
    if (fullPath) return fullPath;
  }
  return "";
}

function parseOpf(opfText) {
  const doc = parseXml(opfText);
  const metadata = elementsByLocalName(doc, "metadata")[0] ?? doc;
  const readMeta = (name) => {
    const nodes = elementsByLocalName(metadata, name);
    for (const node of nodes) {
      const value = (node.textContent ?? "").trim();
      if (value) return value;
    }
    return null;
  };

  const manifest = [];
  for (const node of elementsByLocalName(doc, "item")) {
    const id = attrOf(node, "id");
    const href = attrOf(node, "href");
    if (!id || !href) continue;
    manifest.push({
      id,
      href,
      mediaType: attrOf(node, "media-type"),
      properties: attrOf(node, "properties"),
    });
  }

  const byId = new Map(manifest.map((item) => [item.id, item]));
  const spine = [];
  for (const node of elementsByLocalName(doc, "itemref")) {
    const idref = attrOf(node, "idref");
    const item = byId.get(idref);
    if (item) spine.push(item);
  }

  return {
    title: readMeta("title"),
    author: readMeta("creator"),
    lang: readMeta("language"),
    manifest,
    spine,
  };
}

/**
 * Parse an EPUB archive into book metadata, ordered chapters and media bytes.
 * @param {ArrayBuffer | Uint8Array} data
 * @returns {Promise<{
 *   title: string | null,
 *   author: string | null,
 *   lang: string | null,
 *   chapters: Array<{title: string, body: string}>,
 *   media: Array<{name: string, bytes: Uint8Array}>
 * }>}
 */
export async function parseEpub(data) {
  const { entries } = parseZip(data);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));

  const containerEntry = findEntry(entries, "META-INF/container.xml");
  if (!containerEntry) throw new Error("epub: META-INF/container.xml is missing");
  const containerText = decodeBytes(await readZipEntry(data, containerEntry)).text;
  const opfPath = containerRootfile(containerText);
  if (!opfPath) throw new Error("epub: container.xml names no rootfile");
  const opfEntry = findEntry(entries, opfPath);
  if (!opfEntry) throw new Error(`epub: rootfile ${opfPath} is missing`);

  const opfDir = dirnameOf(opfEntry.name);
  const opfText = decodeBytes(await readZipEntry(data, opfEntry)).text;
  const opf = parseOpf(opfText);

  const chapters = [];
  for (const [index, item] of opf.spine.entries()) {
    const href = resolveHref(opfDir, item.href);
    const entry = byName.get(href) ?? findEntry(entries, href);
    if (!entry) continue;
    const html = decodeBytes(await readZipEntry(data, entry)).text;
    const suggested = htmlTitleSuggestion(html);
    const body = chapterBody(html).text;
    if (!body.trim()) continue;
    chapters.push({ title: suggested || `Chapter ${index + 1}`, body });
  }

  const media = [];
  const seenMedia = new Set();
  for (const item of opf.manifest) {
    if (!/^image\//i.test(item.mediaType)) continue;
    const name = resolveHref(opfDir, item.href);
    if (seenMedia.has(name)) continue;
    const entry = byName.get(name) ?? findEntry(entries, name);
    if (!entry) continue;
    seenMedia.add(name);
    media.push({ name, bytes: await readZipEntry(data, entry) });
  }

  return {
    title: opf.title,
    author: opf.author,
    lang: opf.lang,
    chapters,
    media,
  };
}

export default parseEpub;

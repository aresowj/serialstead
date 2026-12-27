/**
 * Minimal dependency-free ZIP reader for the on-device importer.
 *
 * Parses the central directory (scanned from the end-of-central-directory
 * record), lists entries with their names and sizes, and extracts entries with
 * the standard streams: `DecompressionStream("deflate-raw")` for method 8 and a
 * pass-through slice for stored entries (method 0). No ZIP64, encryption or
 * other compression methods: EPUBs and ordinary archives use stored/deflate.
 *
 * Works in Node >= 18 and WKWebView >= 16.4 — the same platforms that ship
 * `DecompressionStream`.
 */

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError("zip: expected an ArrayBuffer or Uint8Array");
}

function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function findEocd(bytes, view) {
  const stop = Math.max(0, bytes.length - EOCD_MIN - MAX_COMMENT);
  for (let i = bytes.length - EOCD_MIN; i >= stop; i -= 1) {
    if (view.getUint32(i, true) !== EOCD_SIG) continue;
    const commentLen = view.getUint16(i + 20, true);
    if (i + EOCD_MIN + commentLen !== bytes.length) continue;
    return i;
  }
  return -1;
}

/**
 * Parse the central directory without reading file data.
 * @param {ArrayBuffer | Uint8Array} data
 * @returns {{entries: Array<{
 *   name: string, method: number, flags: number, crc32: number,
 *   compressedSize: number, uncompressedSize: number,
 *   localHeaderOffset: number
 * }>}}
 */
export function parseZip(data) {
  const bytes = toBytes(data);
  if (bytes.length < EOCD_MIN) throw new Error("zip: file is too small to be an archive");
  const view = viewOf(bytes);
  const eocd = findEocd(bytes, view);
  if (eocd < 0) throw new Error("zip: end of central directory not found");

  const totalEntries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (centralOffset + centralSize > bytes.length) {
    throw new Error("zip: central directory points outside the archive");
  }

  const decoder = new TextDecoder("utf-8");
  const entries = [];
  let pos = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== CENTRAL_SIG) {
      throw new Error("zip: corrupt central directory entry");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc32 = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > bytes.length) {
      throw new Error("zip: truncated central directory entry");
    }
    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    entries.push({
      name,
      method,
      flags,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    pos = nameEnd + extraLen + commentLen;
  }
  return { entries };
}

/**
 * Extract one entry's bytes.
 * @param {ArrayBuffer | Uint8Array} data
 * @param {{method: number, compressedSize: number, localHeaderOffset: number}} entry
 * @returns {Promise<Uint8Array>}
 */
export async function readZipEntry(data, entry) {
  const bytes = toBytes(data);
  const view = viewOf(bytes);
  const lh = entry.localHeaderOffset;
  if (lh + 30 > bytes.length || view.getUint32(lh, true) !== LOCAL_SIG) {
    throw new Error(`zip: bad local header for ${entry.name ?? "entry"}`);
  }
  const nameLen = view.getUint16(lh + 26, true);
  const extraLen = view.getUint16(lh + 28, true);
  const start = lh + 30 + nameLen + extraLen;
  const end = start + entry.compressedSize;
  if (end > bytes.length) throw new Error(`zip: truncated data for ${entry.name ?? "entry"}`);
  const compressed = bytes.subarray(start, end);

  if (entry.method === 0) return compressed.slice();
  if (entry.method === 8) {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new Error(`zip: unsupported compression method ${entry.method}`);
}

/**
 * Extract every entry into a Map keyed by entry name.
 * @param {ArrayBuffer | Uint8Array} data
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function extractZip(data) {
  const { entries } = parseZip(data);
  const out = new Map();
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    out.set(entry.name, await readZipEntry(data, entry));
  }
  return out;
}

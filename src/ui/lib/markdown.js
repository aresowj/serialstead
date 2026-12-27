/**
 * Markdown-lite renderer for chapter bodies.
 *
 * Design constraints (see README):
 *  - Every block-level element that can be anchored receives a deterministic,
 *    0-based `data-p-idx`, in document order.
 *  - No raw HTML passthrough: everything is escaped, so imported content can
 *    never inject scripts into the reader.
 *  - Blocks are: heading (h2/h3), paragraph, blockquote, list item, fenced
 *    code, figure (image), hr. Blank lines separate blocks, matching the CLI's
 *    paragraph counter.
 */

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESC[c]);
}

/** Inline markdown: code spans, bold, italic, links, images (inline). */
export function renderInline(text) {
  let out = escapeHtml(text);
  // Inline code first so its contents aren't further transformed.
  const codes = [];
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt, src) => {
    const safe = sanitizeUrl(src);
    return safe ? `<img src="${safe}" alt="${alt}" loading="lazy" decoding="async">` : alt;
  });
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, label, href) => {
    const safe = sanitizeUrl(href);
    return safe ? `<a href="${safe}" rel="noreferrer noopener">${label}</a>` : label;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
  out = out.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
  return out;
}

function sanitizeUrl(url) {
  const trimmed = String(url).trim();
  if (/^(javascript|data|vbscript):/i.test(trimmed)) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^(https?|mailto):/i.test(trimmed)) return "";
  if (trimmed.startsWith("//")) return "";
  return escapeHtml(trimmed);
}

/** Strip inline markup so `block.text` exactly matches the rendered DOM text. */
export function plainInline(text) {
  let out = String(text ?? "");
  // Inline images render as <img> with no text content.
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "");
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  out = out.replace(/`([^`]+)`/g, "$1");
  out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1$2");
  out = out.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, "$1$2");
  return out;
}

/**
 * Parse markdown-lite into typed blocks. Each block has a stable index.
 * `text` is the plain text (matches DOM textContent); `raw` keeps inline
 * markup for rendering; `start` is the block's offset in the source markdown.
 * @returns {{type: string, index: number, start: number, text: string, raw?: string, level?: number, ordered?: boolean, meta?: object}[]}
 */
export function parseBlocks(markdown) {
  const lines = String(markdown ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const blocks = [];
  let i = 0;
  let index = 0;
  // Absolute offset of each source line, so a block can report where it starts
  // in the original markdown (used by "split chapter here" without re-parsing).
  const lineStart = [];
  {
    let pos = 0;
    for (const line of lines) {
      lineStart.push(pos);
      pos += line.length + 1;
    }
  }
  let blockStart = 0;

  const push = (block) => {
    if (block.raw === undefined && block.text !== undefined && !["code", "hr", "figure"].includes(block.type)) {
      block.raw = block.text;
      block.text = plainInline(block.text);
    }
    block.index = index++;
    block.start = blockStart;
    blocks.push(block);
  };

  while (i < lines.length) {
    blockStart = lineStart[i] ?? 0;
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+#-]*)\s*$/);
    if (fence) {
      const marker = fence[1][0];
      const lang = fence[2] || "";
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${marker}{3,}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // consume closing fence
      push({ type: "code", text: body.join("\n"), lang });
      continue;
    }

    // Horizontal rule
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      push({ type: "hr", text: "" });
      i++;
      continue;
    }

    // Heading
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, heading[1].length);
      push({ type: "heading", level: level <= 2 ? 2 : 3, text: heading[2].replace(/\s+#+\s*$/, "").trim() });
      i++;
      continue;
    }

    // Setext heading (=== / --- under a single line)
    if (i + 1 < lines.length && /^\s{0,3}(=+|-{2,})\s*$/.test(lines[i + 1]) && line.trim()) {
      push({ type: "heading", level: lines[i + 1].includes("=") ? 1 : 2, text: line.trim() });
      i += 2;
      continue;
    }

    // Blockquote
    if (/^\s{0,3}>/.test(line)) {
      const body = [];
      while (i < lines.length && (/^\s{0,3}>/.test(lines[i]) || (!lines[i].trim() && i + 1 < lines.length && /^\s{0,3}>/.test(lines[i + 1])))) {
        body.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i++;
      }
      push({ type: "blockquote", text: body.join("\n").trim() });
      continue;
    }

    // Lists (a run of items, each item is its own anchored block)
    const listMatch = line.match(/^\s{0,3}([-*+]|\d{1,9}[.)])\s+(.*)$/);
    if (listMatch) {
      const ordered = /\d/.test(listMatch[1]);
      const isOrderedMarker = (marker) => /\d/.test(marker);
      while (i < lines.length) {
        const m = lines[i].match(/^\s{0,3}([-*+]|\d{1,9}[.)])\s+(.*)$/);
        if (!m) break;
        if (isOrderedMarker(m[1]) !== ordered) break;
        blockStart = lineStart[i] ?? 0;
        const itemText = [m[2]];
        i++;
        // Continuation lines (indented) belong to the item.
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s{0,3}([-*+]|\d{1,9}[.)])\s+/.test(lines[i])) {
          itemText.push(lines[i].trim());
          i++;
        }
        push({ type: "li", text: itemText.join(" "), ordered });
        // Skip blank lines between items of the same list kind.
        while (i < lines.length && !lines[i].trim()) {
          const nxt = i + 1 < lines.length ? lines[i + 1].match(/^\s{0,3}([-*+]|\d{1,9}[.)])\s+/) : null;
          if (nxt && isOrderedMarker(nxt[1]) === ordered) i++;
          else break;
        }
        if (i < lines.length) {
          const nxt = lines[i].match(/^\s{0,3}([-*+]|\d{1,9}[.)])\s+/);
          if (!nxt || isOrderedMarker(nxt[1]) !== ordered) break;
        }
      }
      continue;
    }

    // Standalone image paragraph -> figure
    const imgOnly = line.trim().match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
    if (imgOnly) {
      // A figure has no text content; keep the alt text only for the <img>.
      push({ type: "figure", text: "", meta: { src: imgOnly[2], alt: imgOnly[1] || "" } });
      i++;
      continue;
    }

    // Paragraph: consume until blank line or a new block starter.
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim()) {
      if (
        /^\s{0,3}(#{1,6})\s+/.test(lines[i]) ||
        /^\s*(```+|~~~+)/.test(lines[i]) ||
        /^\s{0,3}>/.test(lines[i]) ||
        /^\s{0,3}([-*+]|\d{1,9}[.)])\s+/.test(lines[i])
      ) {
        break;
      }
      para.push(lines[i].trim());
      i++;
    }
    push({ type: "paragraph", text: para.join(" ") });
  }

  return blocks;
}

/** Render blocks to HTML with data-p-idx anchors. */
export function renderBlocks(blocks) {
  const out = [];
  let listBuffer = null;
  const flushList = () => {
    if (!listBuffer) return;
    const tag = listBuffer.ordered ? "ol" : "ul";
    out.push(`<${tag}>${listBuffer.items.join("")}</${tag}>`);
    listBuffer = null;
  };

  for (const b of blocks) {
    const idx = ` data-p-idx="${b.index}"`;
    const inline = renderInline(b.raw ?? b.text ?? "");
    switch (b.type) {
      case "heading": {
        flushList();
        const tag = b.level <= 1 ? "h2" : b.level === 2 ? "h2" : "h3";
        out.push(`<${tag}${idx}>${inline}</${tag}>`);
        break;
      }
      case "paragraph":
        flushList();
        out.push(`<p${idx}>${inline}</p>`);
        break;
      case "blockquote":
        flushList();
        out.push(`<blockquote${idx}>${inline}</blockquote>`);
        break;
      case "li":
        if (!listBuffer || listBuffer.ordered !== b.ordered) {
          flushList();
          listBuffer = { ordered: b.ordered, items: [] };
        }
        listBuffer.items.push(`<li${idx}>${inline}</li>`);
        break;
      case "code":
        flushList();
        out.push(
          `<pre${idx}><code${b.lang ? ` class="language-${escapeHtml(b.lang)}"` : ""}>${escapeHtml(b.text)}</code></pre>`,
        );
        break;
      case "figure": {
        flushList();
        const safe = sanitizeUrl(b.meta?.src ?? "");
        if (safe) {
          out.push(
            `<figure${idx}><img src="${safe}" alt="${escapeHtml(b.meta?.alt || "")}" loading="lazy" decoding="async"></figure>`,
          );
        }
        break;
      }
      case "hr":
        flushList();
        out.push(`<hr>`);
        break;
      default:
        flushList();
        out.push(`<p${idx}>${inline}</p>`);
    }
  }
  flushList();
  return out.join("\n");
}

export function renderMarkdown(markdown) {
  const blocks = parseBlocks(markdown);
  return { html: renderBlocks(blocks), blocks };
}

/** Plain text per anchored block, index-aligned with data-p-idx. Used by anchor resolution. */
export function blockTexts(markdown) {
  return parseBlocks(markdown).map((b) => b.text || "");
}

/**
 * In-chapter find helpers. Marks wrap matched text in <mark class="find-hit">
 * without changing the chapter's textContent, so bookmark character offsets
 * stay valid while the find bar is open. Only `mark.find-hit` is ever removed,
 * which leaves bookmark highlights (`mark.hl`) and transient `?q=` search hits
 * (`mark.search-hit`) untouched.
 *
 * Limitation: matches are looked for inside each text node independently, so a
 * match that spans inline markup (for example "un<b>believ</b>able") is skipped.
 */

/**
 * Wrap every case-insensitive occurrence of `query` in the chapter content.
 * Returns the marks in document order.
 */
export function markFindHits(content, query) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return [];
  const marks = [];
  const walker = content.ownerDocument.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let node;
  while ((node = walker.nextNode())) nodes.push(node);
  for (const textNode of nodes) {
    const text = textNode.nodeValue ?? "";
    const hay = text.toLowerCase();
    let at = hay.indexOf(needle);
    if (at < 0) continue;
    const frag = content.ownerDocument.createDocumentFragment();
    let from = 0;
    while (at >= 0) {
      if (at > from) frag.append(content.ownerDocument.createTextNode(text.slice(from, at)));
      const mark = content.ownerDocument.createElement("mark");
      mark.className = "find-hit";
      mark.textContent = text.slice(at, at + needle.length);
      marks.push(mark);
      frag.append(mark);
      from = at + needle.length;
      at = hay.indexOf(needle, from);
    }
    if (from < text.length) frag.append(content.ownerDocument.createTextNode(text.slice(from)));
    textNode.replaceWith(frag);
  }
  return marks;
}

/** Remove every find mark, restoring the original text nodes and normalizing. */
export function clearFindHits(content) {
  for (const mark of [...content.querySelectorAll("mark.find-hit")]) {
    const parent = mark.parentNode;
    mark.replaceWith(content.ownerDocument.createTextNode(mark.textContent ?? ""));
    parent?.normalize();
  }
}

/**
 * Toggle `is-active` on the current hit and optionally scroll it into view.
 * Returns the wrapped/clamped index (-1 when there are no marks).
 */
export function setActiveFindHit(marks, index, { scroll = true, behavior = "smooth" } = {}) {
  if (!marks.length) return -1;
  const activeIndex = ((index % marks.length) + marks.length) % marks.length;
  marks.forEach((mark, i) => mark.classList.toggle("is-active", i === activeIndex));
  if (scroll) marks[activeIndex].scrollIntoView({ block: "center", behavior });
  return activeIndex;
}

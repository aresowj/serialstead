/**
 * Worker-side language detection.
 *
 * The algorithm is shared with the reader (`src/ui/lib/lang.js`) rather than
 * duplicated, so the API can annotate writes with the same answer the UI would
 * compute. Both are guarded by `tests/fixtures/lang-cases.json`.
 */
export { detectLang, resolveScript, isCjk, isHan, SCRIPTS, CJK_SCRIPTS, SCRIPT_LABELS } from "../ui/lib/lang.js";

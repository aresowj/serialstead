/**
 * Script / language detection for CJK text.
 *
 * Same algorithm as `scripts/lib/lang.py`; both are asserted against
 * `tests/fixtures/lang-cases.json`. Deliberately heuristic:
 *
 * 1. Kana must make up at least a tenth of the Han + kana characters ⇒ Japanese.
 *    A stray kana, a ・ separator or one Japanese quote inside Chinese prose is
 *    not enough; Japanese interleaves kana throughout.
 * 2. Han characters below 2% of all letters ⇒ null (treat the text as Latin).
 * 3. Traditional-only vs Simplified-only markers: the majority wins.
 * 4. Tie or no markers ⇒ Simplified Chinese.
 */

export const SCRIPTS = ["auto", "latin", "zh-Hans", "zh-Hant", "ja"];
export const CJK_SCRIPTS = ["zh-Hans", "zh-Hant", "ja"];
/** The scripts a language picker offers (the reading language of a work). */
export const LABELED_SCRIPTS = ["zh-Hans", "zh-Hant", "ja"];
/**
 * The reading-script names. `简体` / `繁體` / `日本語` are proper nouns and are
 * never translated; `auto` and `latin` are interface words, so the chrome
 * reads those from the locale (`scriptLabel()` in `lib/i18n.js`).
 */
export const SCRIPT_LABELS = {
  auto: "Auto",
  latin: "Latin",
  "zh-Hans": "简体",
  "zh-Hant": "繁體",
  ja: "日本語",
};

const HAN_RANGES = [
  // Unicode Script=Han: ideographs plus CJK radicals and description characters.
  [0x2e80, 0x2eff],
  [0x3005, 0x3005],
  [0x3007, 0x3007],
  [0x3021, 0x3029],
  [0x3038, 0x303b],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0x20000, 0x2fa1f],
  [0x30000, 0x3134f],
];

// Pairs that differ between Simplified and Traditional (excluding forms that
// are identical in both). Keep in sync with scripts/lib/lang.py.
const MARKER_PAIRS = [
  ["這", "这"], ["們", "们"], ["說", "说"], ["國", "国"], ["學", "学"], ["體", "体"],
  ["為", "为"], ["來", "来"], ["個", "个"], ["時", "时"], ["對", "对"], ["開", "开"],
  ["關", "关"], ["後", "后"], ["東", "东"], ["車", "车"], ["書", "书"], ["長", "长"],
  ["門", "门"], ["問", "问"], ["語", "语"], ["話", "话"], ["讀", "读"], ["寫", "写"],
  ["聽", "听"], ["買", "买"], ["賣", "卖"], ["愛", "爱"], ["麼", "么"], ["樣", "样"],
  ["誰", "谁"], ["雖", "虽"], ["從", "从"], ["眾", "众"], ["義", "义"], ["樂", "乐"],
  ["習", "习"], ["變", "变"], ["讓", "让"], ["認", "认"], ["識", "识"], ["達", "达"],
  ["運", "运"], ["過", "过"], ["還", "还"], ["邊", "边"], ["進", "进"], ["遠", "远"],
  ["選", "选"], ["鐘", "钟"], ["錢", "钱"], ["錯", "错"], ["難", "难"], ["響", "响"],
  ["頁", "页"], ["風", "风"], ["飛", "飞"], ["飯", "饭"], ["養", "养"], ["點", "点"],
  ["電", "电"], ["腦", "脑"], ["設", "设"], ["計", "计"], ["數", "数"], ["據", "据"],
  ["萬", "万"], ["與", "与"], ["將", "将"], ["無", "无"], ["歲", "岁"], ["舊", "旧"],
  ["歡", "欢"], ["發", "发"], ["現", "现"], ["實", "实"], ["經", "经"], ["給", "给"],
  ["結", "结"], ["總", "总"], ["間", "间"], ["場", "场"], ["帶", "带"], ["戰", "战"],
  ["軍", "军"], ["親", "亲"], ["兒", "儿"], ["幾", "几"],
];
const TRAD_ONLY = new Set(MARKER_PAIRS.map((pair) => pair[0]));
const SIMP_ONLY = new Set(MARKER_PAIRS.map((pair) => pair[1]));

const LETTER = /\p{L}/u;
const KANA = /[\u3040-\u309f\u30a0-\u30ff]/;

// Shared with scripts/lib/lang.py. Japanese prose is roughly a third kana;
// Chinese prose only picks up the odd kana from a title, a name or a stray
// glyph, so a small share is not evidence of Japanese. Kanji-heavy Japanese
// still runs well above a tenth.
const KANA_SHARE = 0.1;

export function isHan(char) {
  const code = char.codePointAt(0) ?? 0;
  for (const [low, high] of HAN_RANGES) {
    if (code >= low && code <= high) return true;
  }
  return false;
}

/** Return "zh-Hans" | "zh-Hant" | "ja" | null for a block of text. */
export function detectLang(text) {
  if (!text) return null;
  const value = String(text);

  let han = 0;
  let kana = 0;
  let letters = 0;
  for (const char of value) {
    // Kana punctuation such as ・ (U+30FB) is not a letter and must not count.
    if (!LETTER.test(char)) continue;
    letters += 1;
    if (isHan(char)) han += 1;
    else if (KANA.test(char)) kana += 1;
  }

  if (kana && kana / (han + kana) >= KANA_SHARE) return "ja";
  if (!han || !letters || han / letters < 0.02) return null;

  let traditional = 0;
  let simplified = 0;
  for (const char of value) {
    if (TRAD_ONLY.has(char)) traditional += 1;
    if (SIMP_ONLY.has(char)) simplified += 1;
  }
  return traditional > simplified ? "zh-Hant" : "zh-Hans";
}

/**
 * One resolution order for the reader, the settings sheet and the work page:
 * explicit work language → manual preference → detection → Latin.
 */
export function resolveScript({ workLang = null, prefsScript = "auto", body = "" } = {}) {
  if (workLang && CJK_SCRIPTS.includes(workLang)) return workLang;
  if (prefsScript && prefsScript !== "auto" && SCRIPTS.includes(prefsScript)) return prefsScript;
  return detectLang(body) ?? "latin";
}

export function isCjk(script) {
  return CJK_SCRIPTS.includes(script);
}

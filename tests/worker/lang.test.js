import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { detectLang, resolveScript, isCjk } from "../../src/ui/lib/lang.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CASES = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/lang-cases.json"), "utf8")).cases;

test("language detection matches the shared fixture file", () => {
  for (const entry of CASES) {
    assert.equal(detectLang(entry.text), entry.lang, entry.note);
  }
});

test("kana wins over a latin-dominant body", () => {
  assert.equal(detectLang("chapter one の prologue"), "ja");
});

test("a stray kana in chinese prose does not make it japanese", () => {
  const novel = "他回过头来，看见门外站着一个穿着青色长衫的人，手里拿着一封书信。の";
  assert.equal(detectLang(novel), "zh-Hans");
  // ・ is kana-block punctuation, not kana prose.
  assert.equal(detectLang("第一卷・序章・终章，故事从这里开始。"), "zh-Hans");
  assert.equal(detectLang("田中・美咲の日记里写着：这个人从小在长野长大。"), "zh-Hans");
});

test("kana-heavy japanese still wins inside chinese-looking prose", () => {
  assert.equal(detectLang("政府は新しい政策を発表した。"), "ja");
  assert.equal(detectLang("第三章　彼女は窓の外を見ていた"), "ja");
});

test("a single han character in a long english sentence stays Latin", () => {
  const text = "This is a long English sentence with one 王 in the middle, which is not enough to look Chinese.";
  assert.equal(detectLang(text), null);
});

test("marker majority decides simplified vs traditional", () => {
  assert.equal(detectLang("這場比賽我們赢了"), "zh-Hant");
  assert.equal(detectLang("这场比赛我们赢了"), "zh-Hans");
  assert.equal(detectLang("這国"), "zh-Hans", "a tie falls back to simplified");
});

test("empty and letterless input", () => {
  assert.equal(detectLang(""), null);
  assert.equal(detectLang(null), null);
  assert.equal(detectLang("123 — 456"), null);
});

test("resolveScript order: work lang, manual pref, detection, latin", () => {
  assert.equal(resolveScript({ workLang: "ja", prefsScript: "zh-Hant", body: "这场" }), "ja");
  assert.equal(resolveScript({ workLang: null, prefsScript: "zh-Hant", body: "这场" }), "zh-Hant");
  assert.equal(resolveScript({ workLang: null, prefsScript: "auto", body: "这是一个测试" }), "zh-Hans");
  assert.equal(resolveScript({ workLang: null, prefsScript: "auto", body: "plain english" }), "latin");
  assert.equal(resolveScript({ workLang: null, prefsScript: "auto", body: "" }), "latin");
});

test("isCjk", () => {
  assert.equal(isCjk("ja"), true);
  assert.equal(isCjk("latin"), false);
  assert.equal(isCjk("auto"), false);
});

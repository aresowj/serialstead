/**
 * The art directives an AI cover and a paragraph photo share.
 *
 * Both flows ask the same questions — style, mood, era, characters' race, the
 * people in frame and an optional free-text scene — and both review the prompt
 * those answers rebuild. Defining the fields here once keeps the two sheets from
 * drifting: a new choice, a relabelled option or a changed default lands in
 * both at the same time, and the prompt-refresh race is arbitrated in one place.
 */

import { el } from "./dom.js";
import { t } from "./i18n.js";

/**
 * Every field both sheets show, in order. `key` is the prepare/paint body field
 * (`src/worker/ai.ts` folds the same names into the prompt), `any` is the
 * "no directive" choice, and each `choices` pair is `[value sent, label shown]`.
 */
export const ART_FIELDS = [
  {
    key: "style",
    choices: [
      ["写实摄影", "art.style.photographic"], ["电影感", "art.style.cinematic"], ["水彩", "art.style.watercolour"],
      ["油画", "art.style.oil"], ["动漫", "art.style.anime"], ["极简", "art.style.minimal"],
    ],
  },
  {
    key: "mood",
    choices: [
      ["宁静", "art.mood.calm"], ["温馨", "art.mood.warm"], ["忧郁", "art.mood.melancholy"],
      ["紧张", "art.mood.tense"], ["神秘", "art.mood.mysterious"], ["史诗", "art.mood.epic"],
    ],
  },
  {
    key: "era",
    choices: [
      ["古代", "art.era.ancient"], ["近代", "art.era.early-modern"], ["现代", "art.era.modern"],
      ["近未来", "art.era.near-future"], ["未来", "art.era.far-future"], ["架空世界", "art.era.secondary"],
    ],
  },
  {
    key: "race",
    choices: [
      ["东亚人", "art.race.east-asian"], ["东南亚人", "art.race.southeast-asian"], ["南亚人", "art.race.south-asian"],
      ["中东人", "art.race.middle-eastern"], ["黑人", "art.race.black"], ["白人", "art.race.white"], ["拉丁裔", "art.race.latino"],
    ],
  },
  {
    key: "people",
    choices: [
      ["无人", "art.people.none"], ["1人", "art.people.one"], ["2人", "art.people.two"],
      ["3人", "art.people.three"], ["多人", "art.people.several"], ["人群", "art.people.crowd"],
    ],
  },
];

/**
 * What a sheet starts from. The race defaults to East Asian because this
 * library's works are Chinese-language stories about East Asian characters, so
 * the common case needs no tap; *Any* stays one choice away for the rest.
 */
export const ART_DEFAULTS = { race: "东亚人" };

function picker(choices, value) {
  const node = el("select", { class: "text-input" });
  for (const [key, label] of choices) {
    const option = el("option", { value: key }, label);
    if (key === value) option.selected = true;
    node.append(option);
  }
  return node;
}

/**
 * The options block one sheet is built from: the five pickers, the scene line,
 * the reviewed prompt and its warning slot.
 *
 * `promptLabel` names the textarea for screen readers and tests, and it is the
 * only thing the two sheets say differently about the same fields.
 */
export function artOptionsPanel({ promptLabel = null, promptRows = 8 } = {}) {
  const selects = new Map();
  const groups = [];
  for (const field of ART_FIELDS) {
    const label = t(`art.${field.key}`);
    // Choices carry translation keys, not copy: the sheet is built inside a
    // render, but a panel can outlive a language switch only if it is rebuilt,
    // which every sheet is.
    const select = picker([["", t("art.any")], ...field.choices.map(([value, key]) => [value, t(key)])], ART_DEFAULTS[field.key] ?? "");
    select.setAttribute("aria-label", label);
    selects.set(field.key, select);
    groups.push(el("label", { class: "settings-group" }, el("span", { class: "settings-label" }, label), select));
  }
  const scene = el("input", {
    class: "text-input", type: "text", value: "", "aria-label": t("art.scene"),
    placeholder: t("art.scene-placeholder"), autocomplete: "off",
  });
  groups.push(el("label", { class: "settings-group" }, el("span", { class: "settings-label" }, t("art.scene")), scene));
  const prompt = el("textarea", { class: "text-input", rows: String(promptRows), "aria-label": promptLabel ?? t("art.prompt") });
  const warning = el("p", { class: "inline-error", hidden: true });
  const node = el(
    "div",
    {},
    ...groups,
    el("label", { class: "settings-group" }, el("span", { class: "settings-label" }, t("art.prompt")), prompt),
    warning,
  );
  return {
    node,
    prompt,
    warning,
    /** The exact body fields the Worker folds into the prompt. */
    options: () => ({
      style: selects.get("style").value,
      mood: selects.get("mood").value,
      era: selects.get("era").value,
      race: selects.get("race").value,
      people: selects.get("people").value,
      scene: scene.value.trim(),
    }),
    /** What a new answer may rewrite: the selects and the scene line. */
    inputs: [...selects.values(), scene],
    setWarning(message) {
      warning.hidden = !message;
      warning.textContent = message || "";
    },
  };
}

/**
 * Rebuilds the reviewed prompt whenever an option changes.
 *
 * Options can change faster than the prepare round-trip, so only the newest
 * request may write the prompt: an older answer is dropped rather than flipping
 * the textarea back to a stale set. The paint button is held disabled for the
 * duration, so a prompt under the caret is never the one painted.
 */
export function createPrepareLoop({ panel, prepare, button, busyLabel, onPrepared, onFailed }) {
  let seq = 0;
  const refresh = async () => {
    const run = ++seq;
    button.disabled = true;
    button.textContent = t("art.preparing");
    try {
      const prepared = await prepare(panel.options());
      if (run !== seq) return;
      onPrepared(prepared);
    } catch (err) {
      if (run !== seq) return;
      onFailed(err);
    } finally {
      if (run === seq) {
        button.disabled = false;
        button.textContent = busyLabel();
      }
    }
  };
  for (const input of panel.inputs) input.addEventListener("change", refresh);
  return refresh;
}

/**
 * Opt-in AI assist: a draft summary and tag suggestions for one work.
 *
 * The point of this module is that it is *read-only*. It samples a few chapter
 * bodies, asks a Cloudflare Workers AI model for a summary and tags — always in
 * Simplified Chinese, whatever script the source uses — validates the answer,
 * and hands it back. Nothing is written: applying a suggestion is a
 * separate, explicit action in the UI (a PATCH for the summary and the existing
 * `PUT /api/works/:slug/tags` for the browser tag set), so a wrong answer from a
 * model can never reach the library by itself.
 *
 * Sampling is deliberately crude and cheap: first, middle and latest chapter,
 * each capped, total capped. That is enough to name the genre and the premise of
 * a book, which is all a summary field is for here.
 */

import { normalizeTag, readVersionBody } from "./db";
import type { Env, VersionRow } from "./lib";

/** Cloudflare's own text model: no third-party account, no secret to store. */
export const AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/**
 * Cloudflare-hosted image model for the opt-in AI cover. FLUX.2 [klein] reads
 * prompts through a multilingual Qwen3 text encoder, so a Chinese title or
 * summary reaches the model as itself — FLUX.1's English-only CLIP+T5 could
 * not read them, and covers came back unrelated to the work. The 9B reads
 * prompts more closely than the 4B. Distilled to a fixed 4 steps (no `steps`
 * input); pricing is 1,363.64 neurons per first megapixel (1024×1024) — ~7
 * covers/day inside the free 10,000-neuron allowance (shared with the text
 * assist). Output is 768×768: smaller files and display-fine detail, though
 * the first-megapixel billing floor means it costs the same neurons as 1024².
 * Takes multipart form fields (`prompt`, `width`, `height`); answers
 * `{image: <base64>}`.
 */
export const AI_COVER_MODEL = "@cf/black-forest-labs/flux-2-klein-9b";
/** Conservative prompt cap; the encoder reads on the order of 512 tokens. */
export const COVER_PROMPT_CHARS = 2048;
/** A paragraph photo is the same model, so the same encoder budget applies. */
export const PARAGRAPH_PROMPT_CHARS = COVER_PROMPT_CHARS;
/**
 * How much of the chapter before the painted paragraph rides along as context.
 * Enough to place a scene (who is there, where, what just happened), little
 * enough that the paragraph itself stays the subject.
 */
const PARAGRAPH_CONTEXT_CHARS = 600;
/** One scene option is a short directive, never an essay. */
const COVER_OPTION_CHARS = 120;
/** Bounds on the answer: ~4 MB of JPEG is far more than a 768² cover needs. */
const COVER_BASE64_CHARS = 6_000_000;
const COVER_IMAGE_BYTES = 4_000_000;

/** Chapters sampled per work (first, middle, latest). */
const SAMPLE_CHAPTERS = 3;
/** Cap on one sampled chapter body. */
const SAMPLE_CHARS = 4000;
/** Cap on the whole user message, so a long chapter cannot crowd out the rest. */
const INPUT_CHARS = 12000;
/** `works.summary` cap in db.ts — a longer answer would fail the PATCH it feeds. */
const SUMMARY_CHARS = 4000;
/** Suggested tags per request. db.ts allows 24 per work; a draft needs fewer. */
const TAG_LIMIT = 8;
/** The answer is a small JSON object; nothing legitimate needs more. */
const MAX_TOKENS = 1024;

const SYSTEM_PROMPT = [
  "You summarize works in a private reading library so the owner can find them again.",
  "Reply with ONLY a JSON object shaped like",
  '{"summary": string, "tags": string[]}',
  "Rules:",
  "- Write the summary and every tag in Simplified Chinese (简体中文), whatever the",
  "  language or script of the sampled text. Never use Traditional Chinese characters.",
  "- summary: at most 500 characters, plain prose.",
  "  Describe premise, setting and main characters only. Never state or guess an",
  "  ending or a twist that is not in the sampled text.",
  "- tags: 3 to 8 tags. Each tag is exactly one lowercase token: no spaces, no",
  "  punctuation, no leading '#'. For example \"修仙\", not \"Xianxia Cultivation\".",
  "  Tags name what the work is: genre, setting, tone, recurring elements.",
  "- No markdown, no code fences, no commentary before or after the JSON object.",
].join("\n");

/** A failure the route can turn into an HTTP answer without leaking chapter text. */
export class AiAssistError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AiAssistError";
  }
}

export interface AiSuggestion {
  summary: string;
  tags: string[];
}

interface SampledChapter {
  slug: string;
  title: string;
  body: string;
}

/**
 * Draft a summary and tags for `slug`.
 *
 * Throws `AiAssistError`: 404 `not_found` for a work that is missing or archived,
 * 409 `no_text` when there is no chapter body to read, and 502 `ai_failed` for a
 * missing binding, a model error, or an answer that is not usable JSON.
 */
export async function suggestForWork(env: Env, slug: string): Promise<AiSuggestion> {
  const work = await env.DB.prepare(
    `SELECT id, title, author, kind, lang FROM works WHERE slug = ? AND archived_at IS NULL`,
  )
    .bind(slug)
    .first<{ id: number; title: string; author: string | null; kind: string; lang: string | null }>();
  if (!work) throw new AiAssistError(404, "not_found", "Work not found");

  const samples = await sampleChapters(env, Number(work.id));
  if (!samples.length) {
    throw new AiAssistError(409, "no_text", "This work has no readable chapter text to summarize");
  }

  const raw = await runModel(env, userContent(work, samples));
  const parsed = parseSuggestion(raw);
  if (typeof parsed.summary !== "string") {
    throw new AiAssistError(502, "ai_failed", "The model answer has no summary string");
  }
  const summary = parsed.summary.trim();
  if (!summary) throw new AiAssistError(502, "ai_failed", "The model returned an empty summary");
  return { summary: summary.slice(0, SUMMARY_CHARS), tags: foldTags(parsed.tags) };
}

/**
 * First, middle and latest non-archived chapter, in reading order, at most one
 * entry each. Bodies come from the active version, inline or R2-backed.
 *
 * A chapter whose body cannot be read is skipped rather than failed: one broken
 * R2 object must not take the whole assist down.
 */
async function sampleChapters(env: Env, workId: number): Promise<SampledChapter[]> {
  const { results } = await env.DB.prepare(
    `SELECT c.slug, c.title, c.id,
            cv.id AS version_id, cv.version_num, cv.content_hash, cv.storage_mode,
            cv.body_text, cv.r2_key, cv.word_count, cv.source_filename, cv.created_at
       FROM chapters c
       JOIN chapter_versions cv ON cv.id = c.active_version_id
      WHERE c.work_id = ? AND c.archived_at IS NULL
      ORDER BY c.volume_num ASC, c.chapter_number ASC, c.id ASC`,
  )
    .bind(workId)
    .all<Record<string, unknown>>();

  const rows = results ?? [];
  if (!rows.length) return [];
  const picks = new Map<number, Record<string, unknown>>();
  for (const index of [0, Math.floor((rows.length - 1) / 2), rows.length - 1]) {
    if (picks.size >= SAMPLE_CHAPTERS || picks.has(index)) continue;
    picks.set(index, rows[index]);
  }

  const samples: SampledChapter[] = [];
  for (const row of picks.values()) {
    const version: VersionRow = {
      id: Number(row.version_id),
      chapter_id: Number(row.id),
      version_num: Number(row.version_num),
      content_hash: String(row.content_hash),
      storage_mode: row.storage_mode as "inline" | "r2",
      body_text: (row.body_text as string | null) ?? null,
      r2_key: (row.r2_key as string | null) ?? null,
      word_count: Number(row.word_count ?? 0),
      source_filename: String(row.source_filename ?? ""),
      created_at: String(row.created_at ?? ""),
    };
    let body: string;
    try {
      body = await readVersionBody(env, version);
    } catch {
      continue;
    }
    const text = body.trim();
    if (text) samples.push({ slug: String(row.slug), title: String(row.title), body: text.slice(0, SAMPLE_CHARS) });
  }
  return samples;
}

function userContent(work: { title: string; author: string | null; kind: string; lang: string | null }, samples: SampledChapter[]): string {
  const intro = [
    `Title: ${work.title}`,
    `Author: ${work.author || "unknown"}`,
    `Kind: ${work.kind}`,
    `Language: ${work.lang || "unknown"}`,
    "",
    "Sampled text:",
  ].join("\n");

  let used = intro.length;
  const blocks: string[] = [];
  for (const sample of samples) {
    const room = INPUT_CHARS - used;
    if (room <= 0) break;
    const block = `\n\n--- ${sample.title} (${sample.slug}) ---\n${sample.body}`.slice(0, room);
    blocks.push(block);
    used += block.length;
  }
  return intro + blocks.join("");
}

/** workerd builds the binding error as `"<internalCode>: <description>"`. */
const MODEL_ERROR_CODE = /^\s*(?:AiError:\s*)*(\d{4})\s*:/;

/**
 * Code 3030 covers two different refusals, and Cloudflare words them
 * differently: the filter reads the prompt, or it reads the picture the model
 * drew. Which one it was changes the fix, so it is classified here — from the
 * description, only ever to pick a message, never to echo it.
 */
function flaggedSource(message: string): "prompt" | "output" | null {
  if (/\binput prompt\b/i.test(message)) return "prompt";
  if (/\boutput\b/i.test(message) || /\bflagged\b/i.test(message)) return "output";
  return null;
}

/**
 * What was being painted, so a refusal can name it instead of talking about
 * "the image model" in the abstract.
 */
export interface AiImageSubject {
  /** What is being painted, as a noun phrase: `this paragraph`, `this cover`. */
  label: string;
  /** What the reader can do about a 3030, in their own terms. */
  remedy: string;
}

/**
 * Turn a throwing `env.AI.run()` into the answer the caller's route returns.
 *
 * The binding throws `InferenceUpstreamError`, whose message workerd builds as
 * `"<internalCode>: <description>"` (see `Ai._parseError` in workerd). The code
 * is the only part worth trusting: the description is upstream prose, and for an
 * image model it can quote the content the filter refused, so it is never echoed.
 *
 * A few codes are worth telling the reader apart, because each needs a different
 * action from them:
 *
 *   3030  the content filter refused the prompt or the painted picture
 *   3036  the daily free neuron allowance is gone — nothing to do until it resets
 *   3040  no capacity right now — try again, a retry can succeed
 *   3007  the model timed out (3008 "aborted" reads the same way to a reader)
 *   3006  the request exceeded the model's size limit
 *
 * Everything else, including an error that is not a binding error at all, keeps
 * the caller's generic message and the 502 the routes already answer.
 */
function modelFailure(
  err: unknown,
  model: string,
  fallback: string,
  subject?: AiImageSubject,
): AiAssistError {
  const message = err instanceof Error ? err.message : "";
  const match = MODEL_ERROR_CODE.exec(message);
  const code = match ? Number(match[1]) : null;
  // The dashboard log is the only place the real code can be seen: the routes
  // answer from the message below. Log the model and the code, never the
  // description, which can quote the scene the filter refused.
  console.warn("model error", model, code === null ? "unclassified" : String(code));
  const thing = subject?.label ?? "the picture";
  switch (code) {
    case 3030: {
      const source = flaggedSource(message);
      const what =
        source === "prompt"
          ? `the prompt sent for ${thing}`
          : source === "output"
            ? `the finished picture of ${thing}`
            : `the prompt or the picture for ${thing}`;
      // A prompt refusal is deterministic: the same words fail again. An output
      // refusal can be a false positive, so a retry is worth naming.
      const tryThis =
        source === "prompt"
          ? "Rewrite the prompt to be less explicit; it is the wording that was refused."
          : source === "output"
            ? "Try it once more, or soften the scene; the picture, not the wording, was refused."
            : "Rewrite the prompt, or try once more; either the wording or the resulting picture was refused.";
      return new AiAssistError(
        422,
        "ai_flagged",
        `Content filter (3030) blocked ${what}. ${tryThis} ${
          subject?.remedy ?? "The source text itself is untouched."
        }`,
      );
    }
    case 3036:
      return new AiAssistError(
        429,
        "ai_quota",
        `The daily Workers AI allowance is used up (3036), so ${thing} was not painted. ` +
          "It resets at 00:00 UTC; the text assist and every other picture share the same allowance.",
      );
    case 3040:
      return new AiAssistError(
        503,
        "ai_busy",
        `Workers AI had no spare capacity for ${thing} (3040). This is transient — send it again in a few seconds.`,
      );
    case 3007:
    case 3008:
      return new AiAssistError(
        504,
        "ai_timeout",
        `The model ran out of time before finishing ${thing} (3007). Sending it again usually works.`,
      );
    case 3006:
      return new AiAssistError(
        413,
        "ai_too_large",
        `The prompt was too large for the model to accept (3006), so ${thing} was not painted. Shorten it and try again.`,
      );
    default:
      return new AiAssistError(502, "ai_failed", fallback);
  }
}

/** One model round-trip. The failure message is fixed: never echo the prompt. */
async function runModel(env: Env, content: string): Promise<unknown> {
  const ai = env.AI as Ai | undefined;
  if (!ai || typeof ai.run !== "function") {
    throw new AiAssistError(502, "ai_failed", "Workers AI is not bound on this Worker");
  }
  try {
    return await ai.run(AI_MODEL, {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content },
      ],
      max_tokens: MAX_TOKENS,
    });
  } catch (err) {
    throw modelFailure(err, AI_MODEL, "The model request failed");
  }
}

/**
 * Lenient answer parsing. A chat model wraps JSON in a fence, adds a sentence, or
 * answers with prose — all of which are failures here, none of which are worth a
 * different error code. Chapter text never appears in these messages.
 */
function parseSuggestion(raw: unknown): { summary?: unknown; tags?: unknown } {
  const text = answerText(raw).trim();
  if (!text) throw new AiAssistError(502, "ai_failed", "The model returned no answer");
  const candidate = text
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) throw new AiAssistError(502, "ai_failed", "The model answer is not a JSON object");
  let value: unknown;
  try {
    value = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new AiAssistError(502, "ai_failed", "The model answer is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AiAssistError(502, "ai_failed", "The model answer is not a JSON object");
  }
  return value as { summary?: unknown; tags?: unknown };
}

/** The model's text, whatever shape the binding hands back. */
function answerText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  const response = (raw as { response?: unknown } | null)?.response;
  if (typeof response === "string") return response;
  if (response && typeof response === "object") return JSON.stringify(response);
  return "";
}

/**
 * Fold a model's tags into the shape the tag API accepts: one lowercase token
 * each. `normalizeTag` is the same rule every other tag write goes through, so
 * the assist cannot create a tag the PUT endpoint would reject.
 */
function foldTags(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const tags: string[] = [];
  for (const entry of entries) {
    for (const token of tokensOf(String(entry ?? ""))) {
      const tag = normalizeTag(token);
      if (!tag || tags.includes(tag)) continue;
      tags.push(tag);
      if (tags.length >= TAG_LIMIT) return tags;
    }
  }
  return tags;
}

const TAG_SEPARATORS = /[\s,，、;；|/]+/;
const EDGE_PUNCTUATION = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;

function tokensOf(text: string): string[] {
  return text
    .split(TAG_SEPARATORS)
    .map((token) => token.replace(EDGE_PUNCTUATION, "").toLowerCase())
    .filter(Boolean);
}

/** The fields an AI cover is painted from: title and premise, nothing else. */
export interface AiCoverWork {
  title: string;
  summary: string | null;
}

/** Reader-chosen art directives, folded into the prompt as context lines. Both
 * the AI cover and a paragraph photo take exactly these six fields. */
export interface ArtOptions {
  style?: string;
  mood?: string;
  era?: string;
  race?: string;
  people?: string;
  scene?: string;
}

/** The directive fields, in the order they ride in the prompt. */
export const ART_OPTION_KEYS = ["style", "mood", "era", "race", "people", "scene"] as const;

/** Validates the option fields of a prepare/paint body; empty means unset. */
export function artOptionsFrom(body: Record<string, unknown> | null): ArtOptions {
  const options: ArtOptions = {};
  for (const key of ART_OPTION_KEYS) {
    const value = body?.[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string") throw new AiAssistError(400, "bad_body", `${key} must be a string`);
    const text = value.trim().slice(0, COVER_OPTION_CHARS);
    if (text) options[key] = text;
  }
  return options;
}

/**
 * The directive lines themselves, so a cover and a paragraph photo fold the
 * reader's answers into their prompts identically: one label per field, and
 * unset fields contribute nothing.
 */
export function artOptionLines(options: ArtOptions = {}): string[] {
  const lines: string[] = [];
  if (options.style) lines.push(`风格：${options.style}`);
  if (options.mood) lines.push(`氛围：${options.mood}`);
  if (options.era) lines.push(`时代：${options.era}`);
  if (options.race) lines.push(`人物种族：${options.race}`);
  if (options.people) lines.push(`画面人数：${options.people}`);
  if (options.scene) lines.push(`场景：${options.scene}`);
  return lines;
}

/**
 * A short, subject-first prompt. klein's encoder reads roughly 512 tokens and
 * weights the opening content most, so the title and premise lead, the summary
 * is trimmed to its opening 300 characters, and the style rules stay to one
 * compact line at the end. Options follow the premise.
 *
 * Never say 封面 or "book cover", never label the title 书名 or wrap it in
 * 《》, and never name the author: flux's prior for a cover is a typeset title,
 * and those tokens read as words to render. The title stays bare and the ban
 * stays implicit in the short no-lettering clause.
 *
 * There is deliberately no "one centred subject" rule: a crowd, an empty
 * landscape and a full scene are all covers.
 */
export function coverPrompt(work: AiCoverWork, options: ArtOptions = {}): string {
  const parts = [work.title];
  if (work.summary) parts.push(work.summary.slice(0, 300));
  parts.push(...artOptionLines(options));
  parts.push("一张照片，自然光，真实细节与质感，竖幅满版构图，画面无文字。");
  return parts.join("\n").slice(0, COVER_PROMPT_CHARS);
}

/**
 * The prompt for one paragraph's photo.
 *
 * Same house style as `coverPrompt`, with the whole paragraph standing in for
 * the summary: it is already the scene, so nothing is invented to set it up.
 * The reading-order context before the paragraph rides in first, capped, so the
 * model knows who is present without burying the paragraph that must be painted.
 *
 * The reader's directives fold in exactly as on a cover (`artOptionLines`), so
 * the same six choices mean the same thing in both sheets: a style, a mood, an
 * era, the characters' race, how many people are in frame, and a free-text
 * scene tweak. They sit after the rules and before the prose, so truncation
 * drops prose before it drops what the reader asked for.
 *
 * Like the cover prompt there is no "one centred subject" rule: a paragraph can
 * describe a crowd, an empty room or a whole landscape.
 *
 * The rules come first and the paragraph last, so an encoder that truncates
 * drops prose, never the "no lettering" clause. `title` is bare context, never
 * labelled and never bracketed — flux reads a label as text to typeset.
 */
export function paragraphPrompt(
  work: { title: string },
  paragraph: string,
  context: string | null = null,
  options: ArtOptions = {},
): string {
  const parts = [
    "一张照片：自然光，真实的细节与质感，竖幅满版构图。画面中没有任何文字。",
    "照片呈现下面这段文字描写的情景；以下文字只是内容参考，不是要写进画面的文字。",
    ...artOptionLines(options),
  ];
  parts.push(work.title);
  const lead = context?.trim().slice(-PARAGRAPH_CONTEXT_CHARS);
  if (lead) parts.push(`前文：${lead}`);
  parts.push(`这段：${paragraph.trim()}`);
  return parts.join("\n").slice(0, PARAGRAPH_PROMPT_CHARS);
}

/** The validated model answer: the base64 payload and the format it carries. */
export interface AiCoverImage {
  image: string;
  mime: "image/jpeg" | "image/png";
}

/**
 * One image round-trip, validated down to the magic bytes so a model error
 * page or an empty answer can never be stored as a cover.
 *
 * `prompt` is sent verbatim: the cover path builds it from the stored fields,
 * the paragraph path from the reader-reviewed text, so neither decides here
 * what the model sees. klein answers JPEG or PNG; both are accepted.
 * Failures are `AiAssistError` with fixed messages — the prompt is never
 * echoed, and neither is the model's own description, which can quote back the
 * text it refused. `subject` names what was being painted so the refusal reads
 * as "this paragraph's picture" rather than "the image model".
 */
export async function generateAiImage(
  env: Env,
  prompt: string,
  subject: AiImageSubject,
): Promise<AiCoverImage> {
  const ai = env.AI as Ai | undefined;
  if (!ai || typeof ai.run !== "function") {
    throw new AiAssistError(502, "ai_failed", "Workers AI is not bound on this Worker");
  }
  // klein takes multipart form fields, not a JSON body: a Response serializes
  // the FormData into the body stream and the boundary-bearing content type
  // the binding forwards.
  const form = new FormData();
  form.append("prompt", prompt);
  form.append("width", "768");
  form.append("height", "768");
  const serialized = new Response(form);
  let raw: unknown;
  try {
    raw = await ai.run(AI_COVER_MODEL, {
      multipart: {
        body: serialized.body!,
        contentType: serialized.headers.get("content-type") ?? undefined,
      },
    });
  } catch (err) {
    throw modelFailure(err, AI_COVER_MODEL, "The model request failed", subject);
  }
  const image = (raw as { image?: unknown } | null)?.image;
  const unusable = () =>
    new AiAssistError(
      502,
      "ai_failed",
      `The model answered without a usable image, so ${subject.label} was not painted.`,
    );
  if (typeof image !== "string" || !image || image.length > COVER_BASE64_CHARS) throw unusable();
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(image), (ch) => ch.charCodeAt(0));
  } catch {
    throw unusable();
  }
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (bytes.length > COVER_IMAGE_BYTES || (!jpeg && !png)) throw unusable();
  return { image, mime: jpeg ? "image/jpeg" : "image/png" };
}

/** The cover path's call: the reader's reviewed prompt when there is one. */
export async function generateAiCoverImage(
  env: Env,
  work: AiCoverWork,
  promptOverride?: string,
): Promise<AiCoverImage> {
  return generateAiImage(env, promptOverride ?? coverPrompt(work), {
    label: "this cover",
    remedy: "The current cover is unchanged, and you can edit the prompt in the sheet and paint again.",
  });
}

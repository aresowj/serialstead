/** Typed API surface for the Worker API (transport lives in ./data/). */

import { getDataSource } from "./data/index.js";
export { ApiError } from "./data/worker-api.js";

const request = (method, path, body, options) => getDataSource().request(method, path, body, options);

const qs = (params) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
};

const chapterPath = (workSlug, chapterId) =>
  `/api/works/${encodeURIComponent(workSlug)}/chapters/${encodeURIComponent(chapterId)}`;

export const api = {
  works: (params) => request("GET", `/api/works${qs(params)}`),
  taxonomy: () => request("GET", "/api/taxonomy"),
  work: (slug) => request("GET", `/api/works/${encodeURIComponent(slug)}`),
  createWork: (payload) => request("POST", "/api/works", payload),
  updateWork: (slug, payload) => request("PATCH", `/api/works/${encodeURIComponent(slug)}`, payload),
  deleteWork: (slug) => request("DELETE", `/api/works/${encodeURIComponent(slug)}`),
  generateCover: (slug) => request("POST", `/api/works/${encodeURIComponent(slug)}/cover`),
  setFavorite: (slug, favorite) => request("PUT", `/api/works/${encodeURIComponent(slug)}/favorite`, { favorite }),
  deleteTag: (name, force = false) =>
    request("DELETE", `/api/tags?name=${encodeURIComponent(name)}${force ? "&force=1" : ""}`),
  createTag: (payload) => request("POST", "/api/tags", payload),
  renameTag: (payload) => request("PATCH", "/api/tags", payload),
  /** Fold 2..24 tags into one: `{ from: [...names], to }`. */
  mergeTags: (payload) => request("POST", "/api/tags/merge", payload),
  /** Permanently delete every work carrying the tag (the tag itself stays). */
  deleteTagWorks: (name) => request("DELETE", `/api/tags/works?name=${encodeURIComponent(name)}`),
  /** Another name for a tag: `{ alias, tag }`. Typing the alias assigns the tag. */
  createTagAlias: (payload) => request("POST", "/api/tags/aliases", payload),
  deleteTagAlias: (alias) => request("DELETE", `/api/tags/aliases?alias=${encodeURIComponent(alias)}`),
  setWorkTags: (slug, tags) => request("PUT", `/api/works/${encodeURIComponent(slug)}/tags`, { tags }),
  aiSuggest: (slug) => request("POST", `/api/works/${encodeURIComponent(slug)}/ai/suggest`),
  /** The review step: auto-drafts a missing summary and returns the prompt. */
  aiCoverPrepare: (slug, options) => request("POST", `/api/works/${encodeURIComponent(slug)}/ai/cover/prepare`, options ?? {}),
  /** Paints a candidate; `works.cover_r2_key` changes only on `saveAiCover`. */
  aiCover: (slug, prompt) =>
    request("POST", `/api/works/${encodeURIComponent(slug)}/ai/cover`, prompt === undefined ? undefined : { prompt }),
  /** Works with no AI cover yet: `{total, works: [{slug, title}]}`. */
  aiCoversMissing: () => request("GET", "/api/ai/covers/missing"),
  /** One page of chapters under `min` characters: `{minChars, limit, offset, totalWorks, totalChapters, works: [{slug, title, chapters}]}`. */
  shortChapters: ({ min, limit, offset } = {}) => {
    const q = new URLSearchParams();
    if (min) q.set("min", String(min));
    if (limit) q.set("limit", String(limit));
    if (offset) q.set("offset", String(offset));
    const qs = q.toString();
    return request("GET", `/api/chapters/short${qs ? `?${qs}` : ""}`);
  },
  /** Delete several chapters of one work: `{ ids }` (at most 200). */
  deleteChapters: (workSlug, ids) =>
    request("POST", `/api/works/${encodeURIComponent(workSlug)}/chapters/delete`, { ids }),
  /** Works lacking a summary and/or tags: `{total, works: [{slug, title, needsSummary, needsTags}]}`. */
  aiSuggestMissing: () => request("GET", "/api/ai/suggest/missing"),
  /** Painted candidates still waiting for Save, newest first. */
  aiCovers: (slug) => request("GET", `/api/works/${encodeURIComponent(slug)}/ai/covers`),
  saveAiCover: (slug, id) =>
    request("POST", `/api/works/${encodeURIComponent(slug)}/ai/covers/${encodeURIComponent(id)}/save`),
  /** The cron's follow step on demand: `{added, skipped, failed, error, remaining}`. */
  followWork: (slug) => request("POST", `/api/works/${encodeURIComponent(slug)}/follow`),
  addChapter: (slug, payload) => request("POST", `/api/works/${encodeURIComponent(slug)}/chapters`, payload),
  importWork: (payload) => request("POST", "/api/import", payload),
  importUrl: (payload) => request("POST", "/api/import/url", payload),
  /** TOC page → chapter links + metadata (nothing fetched beyond that page). */
  importToc: (payload) => request("POST", "/api/import/toc", payload),
  /** One batch of chapter pages from a discovered TOC. */
  importTocChapters: (payload) => request("POST", "/api/import/toc/chapters", payload),
  chapter: (workSlug, chapterSlug) =>
    request("GET", `/api/works/${encodeURIComponent(workSlug)}/chapters/${encodeURIComponent(chapterSlug)}`),
  versions: (workSlug, chapterId) => request("GET", `${chapterPath(workSlug, chapterId)}/versions`),
  version: (workSlug, chapterId, versionNum) => request("GET", `${chapterPath(workSlug, chapterId)}/versions/${versionNum}`),
  rollback: (workSlug, chapterId, versionNum) => request("POST", `${chapterPath(workSlug, chapterId)}/rollback`, { versionNum }),
  createVersion: (workSlug, chapterId, payload) => request("POST", `${chapterPath(workSlug, chapterId)}/versions`, payload),
  updateChapter: (workSlug, chapterId, payload) => request("PATCH", chapterPath(workSlug, chapterId), payload),
  deleteChapter: (workSlug, chapterId) => request("DELETE", chapterPath(workSlug, chapterId)),
  splitChapter: (workSlug, chapterId, payload) => request("POST", `${chapterPath(workSlug, chapterId)}/split`, payload),
  /** Fold several chapters of one volume into the earliest: `{ ids, title? }`. */
  combineChapters: (workSlug, payload) =>
    request("POST", `/api/works/${encodeURIComponent(workSlug)}/chapters/combine`, payload),
  /** Save chapter order, volume assignments, and volume labels in one write. */
  reorderChapters: (workSlug, chapters) =>
    request("POST", `/api/works/${encodeURIComponent(workSlug)}/chapters/reorder`, { chapters }),
  progress: (workId, payload, options) => request("PUT", `/api/progress/${workId}`, payload, options),
  /** The prompt for one paragraph's photo; writes nothing. */
  illustratePrepare: (workSlug, chapterId, payload) =>
    request("POST", `${chapterPath(workSlug, chapterId)}/illustrations/prepare`, payload),
  /** Paint one paragraph's photo and store it. */
  illustrate: (workSlug, chapterId, payload) =>
    request("POST", `${chapterPath(workSlug, chapterId)}/illustrations`, payload),
  removeIllustration: (workSlug, chapterId, paragraphIndex) =>
    request("DELETE", `${chapterPath(workSlug, chapterId)}/illustrations/${encodeURIComponent(paragraphIndex)}`),
  search: (params) => request("GET", `/api/search${qs(params)}`),
  workBookmarks: (slug) => request("GET", `/api/works/${encodeURIComponent(slug)}/bookmarks`),
  chapterBookmarks: (workSlug, chapterId) => request("GET", `${chapterPath(workSlug, chapterId)}/bookmarks`),
  bookmarks: (params) => request("GET", `/api/bookmarks${qs(params)}`),
  createBookmark: (payload) => request("POST", "/api/bookmarks", payload),
  patchBookmark: (id, payload) => request("PATCH", `/api/bookmarks/${id}`, payload),
  deleteBookmark: (id) => request("DELETE", `/api/bookmarks/${id}`),
};

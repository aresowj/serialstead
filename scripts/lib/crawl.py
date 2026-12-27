"""Crawl a work's URL into the canonical tree that `ingest` already consumes.

Output shape is the one defined by ``lib/layout.py``::

    <stage-dir>/<work-slug>/work.yaml
    <stage-dir>/<work-slug>/001-<title>.md   (one file per chapter)
    <stage-dir>/<work-slug>/.source.json     (provenance + resume index)

Nothing here writes to D1: the stage tree is handed to ``ingest --source``, which
does review, hashing, state and immutable versions. Re-crawling an ongoing work
therefore appends new chapter versions instead of duplicating them.

Network access is injected (``opener``/``sleep``) so the suite stays offline, the
same convention ``lib/r2backup.py`` uses.

Guards deliberately differ from the Worker's ``src/worker/fetchproxy.ts``: that
proxy is multi-tenant and SSRF-sensitive, this runs on the owner's own machine.
So plain ``http`` and arbitrary hosts are allowed here, while every response is
still scheme-checked, size-capped and timeout-bounded.
"""

from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import nullcontext
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Sequence

from .clean import clean_text
from .layout import (
    ChapterFile,
    WorkSource,
    write_work_meta,
)
from .splitter import _find_heading, _parse_numeral
from .text import decode_bytes, html_to_markdown, html_title_suggestion
from .util import (
    CHAPTER_INLINE_LIMIT_BYTES,
    CliError,
    Progress,
    count_words,
    ensure_dir,
    human_bytes,
    sha256_file,
    sha256_text,
    slugify,
    utf8_len,
    write_text_atomic,
)

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
DEFAULT_TIMEOUT = 20.0
# Politeness first: a crawl is one reader fetching their own shelf, not a robot.
DEFAULT_DELAY_SECONDS = 0.6
RETRY_BACKOFF_SECONDS = (2.0, 5.0)
DEFAULT_MAX_PAGE_BYTES = 3_000_000
DEFAULT_MAX_CHAPTERS = 300
DEFAULT_MAX_TOTAL_BYTES = 32_000_000
DEFAULT_MAX_TAGS = 10
RETRIES = 1
SOURCE_SIDECAR = ".source.json"

_RETRYABLE_STATUS = {408, 425, 429, 500, 502, 503, 504}


# ---- Fetching -----------------------------------------------------------------
@dataclass
class Fetched:
    url: str
    content_type: str
    charset: str
    text: str
    bytes_read: int
    warning: str | None = None


def _media_type(header: str | None) -> str:
    return str(header or "").split(";")[0].strip().lower()


def _charset_of(header: str | None) -> str | None:
    match = re.search(r";\s*charset\s*=\s*\"?([^\";]+)\"?", str(header or ""), re.IGNORECASE)
    return (match.group(1).strip() or None) if match else None


def _sniff_meta_charset(data: bytes) -> str | None:
    head = data[:4096].decode("utf-8", errors="replace")
    direct = re.search(r"<meta\b[^>]*charset\s*=\s*[\"']?([\w-]+)", head, re.IGNORECASE)
    if direct:
        return direct.group(1)
    equiv = re.search(
        r"<meta\b[^>]*http-equiv\s*=\s*[\"']?content-type[\"']?[^>]*charset=([\w-]+)",
        head,
        re.IGNORECASE,
    )
    return equiv.group(1) if equiv else None


def _decode(data: bytes, *, url: str, header_charset: str | None) -> tuple[str, str, str | None]:
    """Decode a response body: header charset, then <meta charset>, then probe."""
    labels: list[str] = []
    for label in (header_charset, _sniff_meta_charset(data)):
        norm = str(label or "").strip().replace("_", "-").lower()
        if norm and norm not in labels:
            labels.append(norm)
    for label in labels:
        try:
            return data.decode(label), label, None
        except (LookupError, UnicodeDecodeError):
            continue
    decoded = decode_bytes(data, filename=url)
    warning = None
    if labels and decoded.encoding not in labels:
        warning = f"declared {labels[0]} but decoded as {decoded.encoding}"
    elif decoded.warnings:
        warning = decoded.warnings[0]
    return decoded.text, decoded.encoding, warning


class Fetcher:
    """Small polite HTTP client: timeout, size cap, retry-with-backoff, delay."""

    def __init__(
        self,
        *,
        opener: Callable[..., object] | None = None,
        sleep: Callable[[float], None] | None = None,
        user_agent: str = USER_AGENT,
        timeout: float = DEFAULT_TIMEOUT,
        delay: float = DEFAULT_DELAY_SECONDS,
        max_page_bytes: int = DEFAULT_MAX_PAGE_BYTES,
        retries: int = RETRIES,
        cookie: str | None = None,
        headers: dict | None = None,
    ):
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep if sleep is not None else time.sleep
        self.user_agent = user_agent
        self.timeout = timeout
        self.delay = max(0.0, delay)
        self.max_page_bytes = max_page_bytes
        self.retries = max(0, retries)
        self.extra_headers = dict(headers or {})
        if cookie:
            self.extra_headers.setdefault("Cookie", cookie)
        self._last_request = 0.0

    def _throttle(self) -> None:
        if not self.delay:
            return
        wait = self.delay - (time.monotonic() - self._last_request)
        if wait > 0:
            self._sleep(wait)

    def get(self, url: str, *, headers: dict | None = None) -> Fetched:
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("http", "https"):
            raise CliError(
                f"Refusing to fetch a {parts.scheme or 'unknown'}-scheme URL",
                hint="Only http:// and https:// addresses can be crawled.",
            )
        request_headers = {
            "User-Agent": self.user_agent,
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5",
            "Accept-Language": "zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7",
            **self.extra_headers,
            **(headers or {}),
        }
        last_error: Exception | None = None
        for attempt in range(self.retries + 1):
            if attempt:
                self._sleep(RETRY_BACKOFF_SECONDS[min(attempt - 1, len(RETRY_BACKOFF_SECONDS) - 1)])
            self._throttle()
            self._last_request = time.monotonic()
            request = urllib.request.Request(url, headers=request_headers, method="GET")
            try:
                response = self._open(request, timeout=self.timeout)
            except urllib.error.HTTPError as exc:
                last_error = exc
                if exc.code not in _RETRYABLE_STATUS:
                    raise CliError(
                        f"Fetch failed ({exc.code}) for {url}",
                        hint=_http_hint(exc.code, url, _read_a_bit(exc)),
                    ) from exc
                continue
            except urllib.error.URLError as exc:
                last_error = exc
                continue
            except OSError as exc:  # socket timeout, connection reset
                last_error = exc
                continue
            try:
                return self._read(url, response)
            finally:
                closer = getattr(response, "close", None)
                if callable(closer):
                    closer()
        reason = getattr(last_error, "reason", None) or last_error or "unknown error"
        raise CliError(f"Could not fetch {url}: {reason}", hint="Check the address, then retry with --delay 2.")

    def _read(self, url: str, response) -> Fetched:
        raw_status = getattr(response, "status", None) or 200
        if raw_status >= 400:
            raise CliError(f"Fetch failed ({raw_status}) for {url}", hint=_http_hint(raw_status, url))
        content_type = str(getattr(response.headers, "get", lambda *_: "")("Content-Type"))
        declared = _content_length(getattr(response.headers, "get", None))
        if declared is not None and declared > self.max_page_bytes:
            raise CliError(
                f"Page is {human_bytes(declared)}, over the {human_bytes(self.max_page_bytes)} page limit",
                hint=f"Raise it with --max-page-bytes {declared + 1}.",
            )
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = response.read(65_536) or b""
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > self.max_page_bytes:
                raise CliError(
                    f"Page is larger than the {human_bytes(self.max_page_bytes)} page limit",
                    hint=f"Raise it with --max-page-bytes {total * 2}.",
                )
        data = b"".join(chunks)
        final_url = getattr(response, "url", None) or url
        text, charset, warning = _decode(data, url=final_url, header_charset=_charset_of(content_type))
        return Fetched(
            url=str(final_url),
            content_type=_media_type(content_type) or "text/html",
            charset=charset,
            text=text,
            bytes_read=total,
            warning=warning,
        )


def _content_length(getter) -> int | None:
    if getter is None:
        return None
    try:
        value = int(str(getter("Content-Length") or "").strip())
    except ValueError:
        return None
    return value if value > 0 else None


def _read_a_bit(exc: urllib.error.HTTPError) -> str:
    try:
        return exc.read(600).decode("utf-8", errors="replace")
    except Exception:  # a broken error body must not mask the status code
        return ""


def _http_hint(code: int, url: str, body: str = "") -> str:
    host = urllib.parse.urlsplit(url).netloc
    if code in (401, 403):
        return (
            f"{host} rejected an anonymous request. If you have an account there, pass your own "
            "session with --cookie \"name=value; name2=value2\" (copy it from the browser's DevTools)."
        )
    if code == 404:
        return "Check the URL — the work may have been removed or renamed."
    if code in (429, 503):
        return f"{host} is rate-limiting this crawl. Retry later with --delay 3."
    if body:
        return body.strip()[:200]
    return f"Upstream returned {code}."


# ---- Discovery ----------------------------------------------------------------
@dataclass
class ChapterTarget:
    url: str
    title: str | None = None
    number: int | None = None
    free: bool = True
    blocked_reason: str = ""
    word_count: int | None = None


@dataclass
class Discovery:
    """A candidate work: metadata plus the ordered chapter list it advertises."""

    source: str
    work_url: str
    title: str | None = None
    author: str | None = None
    summary: str | None = None
    kind: str = "novel"
    status: str | None = None
    tags: list[str] = field(default_factory=list)
    expected_chapters: int | None = None
    targets: list[ChapterTarget] = field(default_factory=list)
    blocked: list[ChapterTarget] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    extras: dict = field(default_factory=dict)


# Markers that a chapter list on the page is deliberately incomplete.
_TRUNCATION_MARKERS = (
    "展开全部", "显示全部", "查看全部", "更多章节", "全部章节", "展开目录",
    "load more", "show all", "view all", "expand all", "more chapters",
)
def _page_text(html: str) -> str:
    """Flatten Next.js `self.__next_f.push([1,"…"])` flight chunks into one string.

    The values we need (internal ids, chapter counts) live in that payload, and
    at low `n` they are JSON-inside-a-JS-string-literal, so the quotes arrive
    escaped. Decoding each literal makes every key searchable as plain text.
    """
    pushes = re.findall(r'self\.__next_f\.push\(\s*\[\s*1\s*,\s*"(.*?)"\s*\]\s*\)', str(html or ""), re.S)
    if not pushes:
        return str(html or "")
    out: list[str] = []
    for chunk in pushes:
        try:
            out.append(json.loads(f'"{chunk}"'))
        except ValueError:
            out.append(chunk)
    return "".join(out)


# Anchors that name a chapter list entry without being one.
_ANCHOR_JUNK = re.compile(
    r"^(开始阅读|立即阅读|最新章节|第\d+页|上一页|下一页|下一章|上一章|目录|首页|"
    r"start reading|read now|table of contents|page \d+|prev|next)\b",
    re.IGNORECASE,
)
# Trailing site chrome glued onto a TOC anchor: "第一章获得系统1,550字·2026.09.21 18:38".
_ANCHOR_TAIL = re.compile(
    r"[\s·\-|]*(?:[\d,]{1,9}\s*(?:字|萬字|万字|words?)\s*[·|]?\s*)?(?:\d{4}[./-]\d{1,2}[./-]\d{1,2})?"
    r"(?:\s*\d{1,2}:\d{2}(?::\d{2})?)?\s*$"
)


def _tidy_anchor(text: str) -> str | None:
    """Anchor text as a chapter title: one line, chrome tail removed."""
    value = re.sub(r"<[^>]+>", "", str(text or ""))
    value = value.replace("&nbsp;", " ")
    value = re.sub(r"\s+", " ", value).strip(" \t\r\n-—–·|、,，:：")
    if not value or _ANCHOR_JUNK.match(value):
        return None
    stripped = _ANCHOR_TAIL.sub("", value).strip(" \t-—–·|、,，:：")
    return stripped or value


# An anchor that states its own position: "第12章", "Chapter 12", "12. 起风了".
# The number is read as a token and handed to `_parse_numeral`, which is what
# decides whether it is a numeral at all (十二, ⑫, XII and １２ all read; 3.5 does not).
_ANCHOR_NUMBER = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:"
    r"第\s*([^\s第]{1,8})\s*[章节話话回]"
    r"|(?:chapter|chap|ch)\.?\s+(\d{1,4})"
    r"|(\d{1,4})[.、．)）\s]\s*(?=\D)"
    r")",
    re.IGNORECASE,
)


def _anchor_number(title: str) -> int | None:
    """The chapter number an anchor title states, or None when it states none.

    Used only to read the *order* a list was published in. The staged numbering
    stays positional, because a site's own numbers restart per volume and skip.
    """
    match = _ANCHOR_NUMBER.match(str(title or ""))
    if not match:
        return None
    token = next((group for group in match.groups() if group), None)
    return _parse_numeral(token) if token else None


# The chapter count a page prints about itself, in the shapes we have met.
_ANNOUNCED_TOTAL = (
    re.compile(r"共\s*(\d+)\s*[章节]"),
    re.compile(r"(\d+)\s*chapters", re.IGNORECASE),
    re.compile(r"最新章节[：:]?\s*第(\d+)章"),
)


def _announced_total(html: str) -> int | None:
    """A page's own claim about how many chapters it has, when it makes one.

    Read out of ``_page_text`` so a count that only exists in the Next.js flight
    payload still counts as printed on the page.
    """
    text = _page_text(html)
    for pattern in _ANNOUNCED_TOTAL:
        match = pattern.search(text)
        if match:
            return int(match.group(1))
    return None


def _same_host(base: str, candidate: str) -> bool:
    a = urllib.parse.urlsplit(base)
    b = urllib.parse.urlsplit(candidate)
    if not b.netloc:
        return True
    return a.netloc.lower() == b.netloc.lower()


def _dedupe_targets(targets: Iterable[ChapterTarget]) -> list[ChapterTarget]:
    """Keep first-seen order; prefer a heading-looking title when a URL repeats.

    A book page links chapter 1 twice (`开始阅读` plus the real TOC row), so a
    plain URL dedupe would title chapter 1 "开始阅读".
    """
    by_url: dict[str, ChapterTarget] = {}
    order: list[str] = []
    for target in targets:
        key = target.url.split("#")[0]
        existing = by_url.get(key)
        if existing is None:
            by_url[key] = target
            order.append(key)
            continue
        new_is_heading = bool(_find_heading(target.title or "")) if target.title else False
        old_is_heading = bool(_find_heading(existing.title or "")) if existing.title else False
        if new_is_heading and not old_is_heading:
            by_url[key] = target
    return [by_url[key] for key in order]


def _host_of(url: str) -> str:
    return urllib.parse.urlsplit(url).netloc.lower()


# ---- adapters ----------------------------------------------------------------
ADAPTERS: dict[str, Callable[..., Discovery]] = {}


def adapter_name_for(url: str) -> str | None:
    host = _host_of(url)
    for suffix in ADAPTERS:
        if host == suffix or host.endswith("." + suffix):
            return suffix
    return None


# ---- adapter: generic link list ----------------------------------------------
def _common_prefix(paths: Sequence[str]) -> str:
    if not paths:
        return ""
    split = [p.split("/")[:-1] for p in paths]
    shortest = min(len(parts) for parts in split)
    common: list[str] = []
    for depth in range(shortest):
        segment = split[0][depth]
        if any(parts[depth] != segment for parts in split):
            break
        common.append(segment)
    return "/".join(common)


def _discover_generic(fetcher: Fetcher, url: str, *, link_pattern: str | None = None) -> Discovery:
    """Same-host anchors — the no-adapter fallback.

    Deliberately conservative: it needs a real list (>= 2 links sharing a path
    prefix) and it warns when the page advertises more rows than it rendered,
    which is exactly how a capped TOC smuggles a partial import past a crawler.
    Two reads of the page make the list trustworthy: anchors that number
    themselves reveal a newest-first TOC, and the count the page prints for
    itself becomes the completeness target.
    """
    entry = fetcher.get(url)
    html = entry.text
    rx = None
    if link_pattern:
        try:
            rx = re.compile(link_pattern)
        except re.error as exc:
            raise CliError(f"Invalid --link-pattern regex: {exc}") from exc

    anchors = re.findall(r"<a\b[^>]*href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", html, re.S | re.I)
    candidates: list[ChapterTarget] = []
    for href, inner in anchors:
        raw = str(href).strip()
        if not raw or raw.startswith(("#", "javascript:", "mailto:", "tel:")):
            continue
        absolute = urllib.parse.urljoin(entry.url, raw)
        if not _same_host(entry.url, absolute):
            continue
        title = _tidy_anchor(inner)
        if title is None:
            continue
        path = urllib.parse.urlsplit(absolute).path
        if rx and not rx.search(path) and not rx.search(title or ""):
            continue
        candidates.append(ChapterTarget(url=absolute, title=title))

    if not rx:
        by_dir: dict[str, list[ChapterTarget]] = {}
        for target in candidates:
            folder = urllib.parse.urlsplit(target.url).path.rsplit("/", 1)[0]
            by_dir.setdefault(folder, []).append(target)
        if by_dir:
            folder = max(by_dir, key=lambda key: len(by_dir[key]))
            if len(by_dir[folder]) >= 2:
                candidates = by_dir[folder]

    if len(candidates) < 2:
        raise CliError(
            f"Only {len(candidates)} chapter link(s) found on {entry.url}.",
            hint=(
                "Pass --link-pattern (a regex matched against the href or title) to name the "
                "chapter URLs, or give the book/TOC page instead of a chapter page."
            ),
        )

    warnings: list[str] = []
    numbers = [number for number in (_anchor_number(target.title or "") for target in candidates) if number is not None]
    if len(numbers) >= 3:
        # A page headed 最新章节 lists its rows back to front. Only a run that is
        # overwhelmingly counting down is that: a list which merely mixes orders
        # keeps the order the site published it in.
        descending = sum(1 for first, second in zip(numbers, numbers[1:]) if second < first)
        if descending * 5 >= (len(numbers) - 1) * 4:
            candidates.reverse()
            warnings.append("chapter list looks newest-first; reversed it into reading order")

    for index, target in enumerate(candidates, start=1):
        if target.number is None:
            target.number = index

    lowered = html.lower()
    if any(marker in lowered for marker in _TRUNCATION_MARKERS):
        warnings.append(
            "this page advertises an expand/load-more control, so the link list may be truncated; "
            "compare the count below with the site's own chapter count"
        )
    prefix = _common_prefix([urllib.parse.urlsplit(t.url).path for t in candidates])
    if prefix:
        warnings.append(f"grouped on the path prefix /{prefix}/")
    return Discovery(
        source="generic",
        work_url=entry.url,
        title=html_title_suggestion(html),
        expected_chapters=_announced_total(html),
        targets=_dedupe_targets(candidates),
        warnings=warnings,
        extras={"path_prefix": prefix},
    )


def discover(fetcher: Fetcher, url: str, *, adapter: str | None = None, link_pattern: str | None = None, max_tags: int = DEFAULT_MAX_TAGS) -> Discovery:
    if adapter and adapter != "generic":
        host = ADAPTERS.get(adapter)
        if host is None:
            raise CliError(
                f"Unknown --adapter {adapter!r}",
                hint="Adapters: " + ", ".join(sorted(list(ADAPTERS) + ["generic"])),
            )
        return host(fetcher, url, max_tags=max_tags)
    name = adapter_name_for(url)
    if name and not adapter:
        return ADAPTERS[name](fetcher, url, max_tags=max_tags)
    return _discover_generic(fetcher, url, link_pattern=link_pattern)


# ---- Chapter bodies ----------------------------------------------------------
_JS_ONLY_MARKERS = (
    "no_robot.js",
    'id="content_loading"',
    "<canvas id=",
    "var string = '",
)


def _looks_js_rendered(html: str) -> bool:
    return sum(1 for marker in _JS_ONLY_MARKERS if marker in html) >= 2


def _drop_leaked_title_line(markdown: str, html: str) -> str:
    """The Python converter walks the whole document, so `<title>` arrives as prose.

    `src/ui/lib/clean.js`'s browser counterpart parses from `body` and never sees
    it; dropping the leading duplicate keeps the two import paths identical.
    """
    match = re.search(r"<title\b[^>]*>(.*?)</title\s*>", html, re.S | re.I)
    if not match:
        return markdown
    title = re.sub(r"\s+", "", re.sub(r"<[^>]+>", "", match.group(1)))
    if not title:
        return markdown
    lines = markdown.split("\n")
    for index, line in enumerate(lines[:3]):
        if re.sub(r"\s+", "", line).strip("#")[:80] == title[:80]:
            return "\n".join(lines[index + 1 :]).lstrip("\n")
    return markdown


def _drop_work_heading(text: str, normalized_title: str) -> str:
    """Drop a leading heading that only repeats the work title.

    The reader prints the chapter title in its own header and `ingest` takes the
    title from the file name, so a body opening with `# <work title>` says twice
    what the page already says — the same rule bootstrap applies to a `# Title`
    line in --per-file mode.
    """
    if not normalized_title:
        return text
    lines = text.split("\n")
    for index, line in enumerate(lines[:4]):
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("#") and re.sub(r"\s+", "", stripped.lstrip("#").strip()) == normalized_title:
            return "\n".join(lines[:index] + lines[index + 1 :]).lstrip("\n")
        return text
    return text


def chapter_body(html: str, *, clean: bool = True) -> tuple[str, int]:
    """Page HTML → (chapter text, junk lines dropped)."""
    if re.search(r"<(p|div|br|h[1-6]|article|section)\b", html, re.I):
        text = html_to_markdown(html)
        text = _drop_leaked_title_line(text, html)
    else:
        text = html
    result = clean_text(text, drop_junk=clean)
    return result.text.strip(), len(result.dropped)


# ---- Crawl -------------------------------------------------------------------
@dataclass
class CrawlOptions:
    stage_dir: Path
    slug: str | None = None
    max_chapters: int = DEFAULT_MAX_CHAPTERS
    max_total_bytes: int = DEFAULT_MAX_TOTAL_BYTES
    only_free: bool = True
    clean: bool = True
    resume: bool = True
    overwrite: bool = False
    progress: bool = True


@dataclass
class CrawlResult:
    slug: str
    title: str
    work_dir: Path
    planned: int
    written: int = 0
    reused: int = 0
    skipped_paid: int = 0
    failed: list[dict] = field(default_factory=list)
    bytes: int = 0
    warnings: list[str] = field(default_factory=list)
    expected_chapters: int | None = None
    source: str = "generic"
    index_url: str | None = None

    @property
    def complete(self) -> bool:
        if self.expected_chapters:
            return self.written + self.reused + self.skipped_paid >= self.expected_chapters
        return not self.failed

    @property
    def got(self) -> int:
        return self.written + self.reused


def _staged_filename(number: int, title: str) -> str:
    """``NNN-<slug>.md``, with spaces that survive the round trip.

    ``layout.chapter_filename`` slugs spaces to ``-``, and its parser only maps
    ``_`` back to a space — so a crawled title like "第1话 标题1" would come back
    hyphenated. Underscores are the layout's own convention for a real space.
    """
    slug = slugify(title, max_length=60, fallback="chapter").replace("-", "_").strip("_")
    return f"{number:03d}-{slug or 'chapter'}.md"


def _work_dir_of(stage_dir: Path, slug: str) -> Path:
    return ensure_dir(stage_dir / slug)


def _resume_index(work_dir: Path) -> dict:
    sidecar = work_dir / SOURCE_SIDECAR
    if not sidecar.exists():
        return {}
    try:
        data = json.loads(sidecar.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    chapters = data.get("chapters")
    return chapters if isinstance(chapters, dict) else {}


@dataclass
class CrawlPlan:
    """What ``--dry-run`` reports: the list a crawl would fetch, and nothing else."""

    slug: str
    title: str | None
    source: str
    work_url: str
    index_url: str | None = None
    expected_chapters: int | None = None
    status: str | None = None
    tags: list[str] = field(default_factory=list)
    targets: list[ChapterTarget] = field(default_factory=list)
    blocked: list[ChapterTarget] = field(default_factory=list)
    estimated_words: int = 0
    warnings: list[str] = field(default_factory=list)


def preview(fetcher: Fetcher, url: str, *, adapter: str | None = None, link_pattern: str | None = None, slug: str | None = None, max_tags: int = DEFAULT_MAX_TAGS) -> CrawlPlan:
    found = discover(fetcher, url, adapter=adapter, link_pattern=link_pattern, max_tags=max_tags)
    expected = found.expected_chapters or len(found.targets)
    warnings = list(found.warnings)
    if not found.expected_chapters:
        warnings.append("the source announced no chapter count — compare this list with the site")
    if found.targets and found.blocked:
        warnings.append(f"{len(found.blocked)} locked chapter(s) excluded (use --include-locked to override)")
    return CrawlPlan(
        slug=slug or slugify(found.title or "work", fallback="work"),
        title=found.title,
        source=found.source,
        work_url=found.work_url,
        index_url=found.extras.get("index_url"),
        expected_chapters=expected,
        status=found.status,
        tags=found.tags,
        targets=found.targets,
        blocked=found.blocked,
        estimated_words=sum(t.word_count or 0 for t in found.targets),
        warnings=warnings,
    )


def crawl(fetcher: Fetcher, url: str, options: CrawlOptions, *, adapter: str | None = None, link_pattern: str | None = None, max_tags: int = DEFAULT_MAX_TAGS) -> CrawlResult:
    return crawl_found(
        fetcher,
        url,
        discover(fetcher, url, adapter=adapter, link_pattern=link_pattern, max_tags=max_tags),
        options,
    )


def crawl_found(fetcher: Fetcher, url: str, found: Discovery, options: CrawlOptions) -> CrawlResult:
    """Stage an already-discovered work — everything ``crawl`` does after discovery.

    ``url`` is the address the user asked for, recorded as ``origin_url``; the
    chapter list and metadata come from ``found``. Split out so a caller that
    assembled a ``Discovery`` elsewhere (a saved plan, one page of a paginated
    TOC) still runs every guard below.
    """
    if not found.targets and not found.blocked:
        raise CliError(
            "Discovery found no chapters on that page.",
            hint="Give the book/TOC page, or name the chapter URLs with --link-pattern.",
        )
    if not found.targets and found.blocked and options.only_free:
        raise CliError(
            f"All {len(found.blocked)} chapter(s) on this work are marked locked/paid.",
            hint="This crawler will not fetch content the source says you have not bought; "
            "open the work in the browser and paste the chapters you own.",
        )
    # Locked rows stay out of the plan unless the user opts in, and the opt-in is
    # only ever meant for chapters the account behind --cookie has actually bought.
    plan = list(found.targets) + ([] if options.only_free else list(found.blocked))
    plan.sort(key=lambda target: (target.number or 0, target.url))
    if len(plan) > options.max_chapters:
        raise CliError(
            f"{len(plan)} chapters exceeds --max-chapters {options.max_chapters}.",
            hint="Raise the cap, or use --adapter/--link-pattern to select a volume.",
        )

    title = found.title or "Untitled work"
    slug = options.slug or slugify(title, fallback="work")
    work_dir = _work_dir_of(options.stage_dir, slug)
    expected = found.expected_chapters or len(found.targets)
    result = CrawlResult(
        slug=slug,
        title=title,
        work_dir=work_dir,
        planned=len(plan),
        skipped_paid=len(found.blocked) if options.only_free else 0,
        expected_chapters=expected,
        source=found.source,
        index_url=found.extras.get("index_url"),
    )
    result.warnings.extend(found.warnings)
    if not found.expected_chapters:
        result.warnings.append(
            "the source announced no chapter count; compare this list with the site before importing"
        )
    return _fetch_all(fetcher, url, options, found, plan, work_dir, title, slug, expected, result)


def _fetch_all(fetcher, url, options, found, plan, work_dir, title, slug, expected, result) -> CrawlResult:
    """Fetch every planned chapter, then write work.yaml and the provenance sidecar."""
    previous = _resume_index(work_dir) if options.resume else {}
    # The sidecar maps staged file name -> entry, because two volumes of one work
    # can number a chapter 1 and one entry would overwrite the other's provenance.
    # Resume therefore matches on the URL, which is the only unique key.
    by_url: dict[str, dict] = {}
    for cached in previous.values():
        if isinstance(cached, dict) and isinstance(cached.get("url"), str) and cached["url"]:
            by_url.setdefault(cached["url"], cached)
    taken: set[str] = set()
    chapters: list[ChapterFile] = []
    recorded: dict[str, dict] = {}
    empty_streak = 0
    plain_title = re.sub(r"\s+", "", title or "")

    with (Progress(total=len(plan), label="Crawling") if options.progress else nullcontext(None)) as iterator:
        for position, target in enumerate(plan, start=1):
            number = target.number or position
            chapter_title = target.title or f"Chapter {number}"
            declared = target.word_count if isinstance(target.word_count, int) and target.word_count > 0 else None
            filename = _staged_filename(number, chapter_title)
            if filename in taken:
                filename = _staged_filename(number, f"{chapter_title} {position}")
                result.warnings.append(f"chapter {number} duplicated an existing file name; renamed it")
            taken.add(filename)
            destination = work_dir / filename
            entry = {
                "number": number,
                "url": target.url,
                "title": chapter_title,
                "file": filename,
                "sha256": "",
                "bytes": 0,
            }

            cached = None if options.overwrite else by_url.pop(target.url, None)
            if isinstance(cached, dict):
                candidate = work_dir / str(cached.get("file") or filename)
                if candidate.exists() and candidate.stat().st_size:
                    entry["file"] = candidate.name
                    # Staged files are reviewed and edited in place, so the sidecar
                    # re-reads what is on disk rather than repeating what it recorded
                    # last time — a stale hash would make `ingest` re-version nothing.
                    entry["sha256"] = sha256_file(candidate)
                    entry["bytes"] = candidate.stat().st_size
                    # A cached word count only describes the text we staged; if the
                    # file has been edited since, the number is dropped rather than
                    # left to claim it still matches what the source declared.
                    if str(cached.get("sha256") or "") == entry["sha256"] and isinstance(cached.get("word_count"), int):
                        entry["word_count"] = cached["word_count"]
                    if declared:
                        entry["word_count_declared"] = declared
                    result.reused += 1
                    result.bytes += entry["bytes"]
                    recorded[entry["file"]] = entry
                    chapters.append(ChapterFile(path=candidate, rel_path=candidate.name, slug=candidate.name, number=number, title=chapter_title))
                    if iterator:
                        iterator.update(position, extra=f"~ {chapter_title[:18]}")
                    continue

            try:
                page = fetcher.get(target.url)
            except CliError as exc:
                result.failed.append({"number": number, "url": target.url, "error": str(exc)})
                if iterator:
                    iterator.update(position, extra="failed")
                continue

            text, dropped = chapter_body(page.text, clean=options.clean)
            text = _drop_work_heading(text, plain_title)
            if len(text) < 40:
                diagnosis = (
                    "the body is rendered by JavaScript (this page ships a script-only container), "
                    "so it cannot be crawled from HTML"
                    if _looks_js_rendered(page.text)
                    else "the extracted body was empty"
                )
                result.failed.append({"number": number, "url": target.url, "error": diagnosis})
                empty_streak += 1
                # Three empty chapters in a row is a host that will never yield text;
                # stopping here beats writing 261 files of nothing.
                if empty_streak >= 3 and result.written + result.reused == 0:
                    raise CliError(
                        f"{empty_streak} chapters in a row came back empty from {_host_of(url)}.",
                        hint="That host renders or obfuscates its text client-side. Read it in the "
                        "browser and use the paste importer instead.",
                    )
                continue

            words = count_words(text)
            if declared and words * 2 < declared:
                # The source says how long this chapter is. Under half of it is not
                # a short chapter but a sample: a paywall stub or a truncated page,
                # which must never be filed as the real text.
                result.failed.append({
                    "number": number,
                    "url": target.url,
                    "error": f"body has {words} words but the source declares {declared} — "
                    "likely a paywall stub or truncated page",
                })
                continue
            empty_streak = 0

            content = text if text.endswith("\n") else text + "\n"
            size = utf8_len(content)
            if result.bytes + size > options.max_total_bytes:
                result.warnings.append(
                    f"stopped at chapter {number}: the crawl passed {options.max_total_bytes:,} bytes; "
                    "raise --max-total-bytes to continue"
                )
                break
            if size > CHAPTER_INLINE_LIMIT_BYTES:
                result.warnings.append(
                    f"chapter {number} is {size:,} bytes, over the {CHAPTER_INLINE_LIMIT_BYTES:,}-byte inline "
                    "limit — ingest with --r2-spillover or split it"
                )
            write_text_atomic(destination, content)
            # The hash and size describe the staged file byte for byte, so a later
            # resume (which re-reads the file) records exactly the same numbers.
            entry["sha256"] = sha256_text(content)
            entry["bytes"] = size
            entry["dropped_junk_lines"] = dropped
            entry["word_count"] = words
            if declared:
                entry["word_count_declared"] = declared
            result.written += 1
            result.bytes += size
            recorded[entry["file"]] = entry
            chapters.append(ChapterFile(path=destination, rel_path=filename, slug=filename, number=number, title=chapter_title))
            if iterator:
                iterator.update(position, extra=chapter_title[:18])

    # A work that announced 261 chapters and yielded 260 is still being written;
    # saying so in work.yaml is what makes `ingest --prune` safe later on.
    partial = bool(expected) and result.got < expected
    status = found.status or ("ongoing" if partial else "completed")
    if partial and not found.status:
        result.warnings.append(f"got {result.got} of {expected} chapters — marked status: ongoing")

    source = WorkSource(
        directory=work_dir,
        slug=slug,
        title=title,
        author=found.author,
        kind=found.kind,
        status=status,
        summary=found.summary,
        tags=found.tags,
    )
    source.chapters = chapters
    write_work_meta(work_dir, source)
    write_text_atomic(
        work_dir / SOURCE_SIDECAR,
        json.dumps(
            {
                "schema": 1,
                "origin_url": url,
                "work_url": found.work_url,
                "adapter": found.source,
                "index_url": found.extras.get("index_url"),
                "crawled_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "expected_chapters": found.expected_chapters,
                "user_agent": fetcher.user_agent,
                "chapters": recorded,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
    )
    return result


def crawl_single(fetcher: Fetcher, url: str, options: CrawlOptions) -> CrawlResult:
    """One article URL staged as a one-chapter work, with no table of contents.

    Generic discovery refuses a page that links fewer than two chapters, which is
    exactly what a standalone article looks like, so this says: this page *is* the
    work. The body goes through the same staging path, so it gets the same junk
    stripping, empty-body diagnosis, work.yaml and provenance sidecar.
    """
    page = fetcher.get(url)
    title = html_title_suggestion(page.text)
    work_url = page.url or url
    found = Discovery(
        source="single",
        work_url=work_url,
        title=title,
        kind="article",
        status="completed",
        expected_chapters=1,
        targets=[ChapterTarget(url=work_url, title=title, number=1)],
    )
    # `page` is fetched for its title; `_fetch_all` fetches the body through the
    # shared path, so an article costs two polite requests rather than one.
    return crawl_found(fetcher, url, found, options)

"""Opaque-box Playwright E2E harness, userscript header parser, and Shadow DOM helpers."""

from __future__ import annotations

import base64
import difflib
import re
import struct
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from urllib.parse import unquote, urlparse

from PIL import Image
from playwright.sync_api import Browser, BrowserContext, Page, Playwright, sync_playwright

from gm_shim import (
    DownloadFailureRule,
    GmShimState,
    build_gm_shim_js,
    finalize_anchor_revoke_delays,
    install_gm_bridges,
)
from media_fixtures import (
    MediaFixtures,
    get_fixtures,
    get_webp_anmf_duration_ms,
    get_webp_frame_count,
    is_animated_webp,
    sha256_hex,
    verify_store_zip,
)
from pinterest_routes import PinterestRoutes


# Exact 45 verified regional Pinterest TLDs from PROJECT.md § 4
EXPECTED_45_TLDS: Tuple[str, ...] = (
    "com",
    "fr",
    "de",
    "ch",
    "jp",
    "cl",
    "ca",
    "it",
    "co.uk",
    "uk",
    "nz",
    "co.nz",
    "ru",
    "com.au",
    "at",
    "co.at",
    "pt",
    "co.kr",
    "kr",
    "es",
    "com.mx",
    "mx",
    "dk",
    "ph",
    "th",
    "com.uy",
    "co",
    "nl",
    "info",
    "ie",
    "vn",
    "com.vn",
    "ec",
    "com.ec",
    "in",
    "co.in",
    "pe",
    "com.pe",
    "hu",
    "id",
    "com.py",
    "tw",
    "be",
    "com.bo",
    "se",
)

EXPECTED_45_MATCHES: Tuple[str, ...] = tuple(
    f"*://*.pinterest.{tld}/*" for tld in EXPECTED_45_TLDS
)

EXPECTED_EXCLUDES: Tuple[str, ...] = (
    "*://accounts.pinterest.com/*",
    "*://business.pinterest.com/*",
    "*://developers.pinterest.com/*",
    "*://policy.pinterest.com/*",
    "*://help.pinterest.com/*",
)

EXPECTED_CONNECTS: Tuple[str, ...] = (
    "pinimg.com",
    "i.pinimg.com",
    "v.pinimg.com",
    "v1.pinimg.com",
    "self",
)

ALLOWED_GRANTS: frozenset[str] = frozenset(
    {
        "GM_xmlhttpRequest",
        "GM_download",
        "GM_getValue",
        "GM_setValue",
        "GM_registerMenuCommand",
        "GM_unregisterMenuCommand",
        "GM_setClipboard",
        "window.onurlchange",
        "unsafeWindow",
    }
)

REQUIRED_GRANTS: frozenset[str] = ALLOWED_GRANTS

THUMBNAIL_SEGMENTS: Tuple[str, ...] = (
    "/1200x/",
    "/736x/",
    "/564x/",
    "/474x/",
    "/236x/",
    "/75x75_RS/",
    "/vwebp/",
)

# Shared strict O(n) UI notice/status helpers & regexes (verified zero matches on permanent zh-CN/en labels)

CANCELLED_STATUS_RE = re.compile(r"已取消|cancelled|canceled", re.I)

_ZERO_DELIMS = frozenset(":：-–—·•")
_ZH_UNITS = frozenset("个条项张")
_EN_FAIL_VERBS = frozenset(("retry", "copy", "import", "no", "not", "never"))
_EN_FAIL_NOUNS = frozenset((
    "item", "items", "pin", "pins", "file", "files", "task", "tasks", "download", "downloads"
))
_EN_NO_NEG_SUBJECTS = _EN_FAIL_NOUNS | frozenset(("nothing", "none"))
_CLAUSE_BREAKS = frozenset(",;:.|·•!?！？；，。：")
_SUMMARY_MARKERS = ("跳过", "完成", "saved", "skipped", "completed")
_NON_FAIL_PREV_LINES = (
    frozenset(("重试", "复制", "导入", "没有", "未", "无", "nothing", "none"))
    | _EN_FAIL_VERBS
)
_ZH_FAIL_PREFIXES = ("解析原图", "下载", "获取", "已")
_ZH_FAIL_PFX_LAST = frozenset("图载取已")
_ZH_COUNT_EXCLUSIONS = ("跳过", "成功", "已保存", "已下载")
_EN_COUNT_EXCLUSIONS = ("saved", "succeeded", "downloaded", "skipped", "completed")
_PAREN_COUNT_LABELS = frozenset(("selected", "items", "item", "pins", "pin", "张", "项", "个"))
_BARE_FAIL_LABELS = frozenset(("failed", "失败", "下载失败", "已失败", "获取失败"))
_RETRY_HTTP_CODES = frozenset(("400", "401", "403", "404", "408", "410", "429", "500", "502", "503", "504"))
_ORIGINAL_NOUNS = frozenset(("original", "originals"))

_NON_ZERO_RE = re.compile(r"[^0]")
_CAMEL_SPLIT_RE = re.compile(r"([a-z])([A-Z])")
_FLAT_FAIL_KW_RE = re.compile(
    r"original_not_found|原图 ?未找到|not found|invalid original|\brejected\b"
)
_IF_WORD_RE = re.compile(r"\bif\b")
_ACTIVE_FLATTEN_RE = re.compile(
    "|".join(re.escape(p) for p in (
        "当前下载模式为 native", "当前下载模式为native",
        "当前下载模式：native", "当前下载模式:native", "当前下载模式: native",
        "当前下载模式为 disabled", "当前下载模式为disabled",
        "当前下载模式：disabled", "当前下载模式:disabled", "当前下载模式: disabled",
        "当前下载模式为 <a>", "当前下载模式为<a>",
        "当前下载模式：<a>", "当前下载模式:<a>", "当前下载模式: <a>",
        "当前使用原生模式", "已扁平化",
        "不支持子文件夹", "无子文件夹", "无法创建子文件夹", "无法直接创建子文件夹",
        "current download mode is native", "current download mode is disabled",
        "current download mode is <a>",
        "current download mode: native", "current download mode:native", "current download mode：native",
        "current download mode: disabled", "current download mode:disabled", "current download mode：disabled",
        "current download mode: <a>", "current download mode:<a>", "current download mode：<a>",
        "downloadmode: native", "downloadmode：native", "downloadmode=native",
        "downloadmode: disabled", "downloadmode：disabled", "downloadmode=disabled",
        "native mode:", "native mode：",
        "native mode active", "native mode will flatten", "native 模式将", "当前模式将",
        "paths flattened", "flattening /", "flattening to",
        "subfolders unsupported", "subfolder unsupported",
        "subfolders cannot be created", "subfolder cannot be created",
        "cannot create subfolder", "does not support subfolder",
        "not support subfolder", "unsupported in current download mode",
        "unsupported in the current download mode", "no subfolder",
    ))
)
_FLATTEN_SIG_RE = re.compile(
    "|".join(re.escape(p) for p in (
        "扁平", "flatten", "下划线", "underscore",
        "native模式", "native 模式", "原生模式", "native mode", "native download",
    ))
)
_REPLACE_SIG_RE = re.compile("替换为|replaced with|replace with|replaced by")
_PATH_CTX_RE = re.compile("/|分隔符|子文件夹|路径|subfolder|separator|path")
_CHAR_SANITIZE_RE = re.compile(
    "非法字符|无效字符|invalid character|invalid path character|"
    "illegal character|illegal path character|forbidden character|disallowed character"
)
_FLATTEN_NEG_RE = re.compile(
    r"(?<![a-z])(?:not|no|won't|doesn't|does not|never|if|when|beats)(?![a-z])\s|"
    r"replaces nothing|不会|无需|并非|不是|如果|假如|若"
)
_COND_PREFIX_RE = re.compile(
    r"^(?:if|when)\s+(?:the\s+)?(?:current\s+)?(?:download\s+)?mode\b|"
    r"^(?:如果|假如|若)(?:当前)?下载模式"
)
_BROWSER_NEG_RE = re.compile(
    "downloadmode: browser|downloadmode：browser|downloadmode=browser|"
    "downloadmode is browser|下载模式为 browser|下载模式为browser|"
    "browser mode|browser api beats"
)
_BROWSER_NEG_GUARD_RE = re.compile(
    "not in |switch to |enable |requires |require |需|切换|请"
)
_GENERIC_BAPI_RE = re.compile("browser api|浏览器 api|浏览器api|浏览器下载|浏览器模式")
_GENERIC_REQ_RE = re.compile(r"需|require|仅|须|(?<!-)\bonly\b")
_SUBFOLDER_EXTRA_RE = re.compile(
    "browser api|browser download mode|browser mode|browser模式|browser 模式|"
    "下载模式为 browser|下载模式为browser|浏览器模式|浏览器下载模式|浏览器 api|浏览器api"
)
_IMPORT_ERR_RE = re.compile(
    "|".join(re.escape(p) for p in (
        "无效", "格式错误", "解析失败", "导入失败", "校验失败", "版本不支持", "不是有效",
        "invalid json", "invalid format", "invalid schema", "invalid import",
        "invalid history", "invalid file", "invalid record", "invalid data",
        "unsupported schema", "malformed", "not valid json",
        "schema error", "schema mismatch", "schema version mismatch",
        "version mismatch", "schema invalid",
        "parse error", "failed to parse", "failed to import", "import failed", "bad json",
    ))
)
_IMPORT_PAIR_HEADS = ("invalid", "unsupported", "schema", "not valid", "parse", "import", "bad")
_IMPORT_PAIR_TAILS = ("json", "schema", "format", "version", "error", "failed", "mismatch", "import", "history")
_IMPORT_ERR_TRAILING_BOUNDARY = frozenset((
    "import failed", "failed to import", "failed to parse",
    "parse error", "schema error", "invalid json", "bad json", "not valid json",
    "schema invalid", "schema mismatch", "version mismatch",
))
_NON_SELECT_ZH_RE = re.compile(
    "部分已保存|已保存|已存|保存|进度|已完成|完成|已下载|下载|部分|排队|失败|重试|跳过|已加载|已缓存|未加载|成功|错误"
)
_NON_SELECT_EN_RE = re.compile(
    r"(?<![a-z])(?:saved|partial|partially|progress|completed|complete|done|"
    r"downloaded|download|queued|queue|failed|fail|retry|skipped|skip|"
    r"unselected|deselected|not\s+selected|succeeded|error|loaded|cached|page|step)(?![a-z])"
)
_NON_SELECT_ALLCAPS_RE = re.compile(
    r"(?:SAVED|PARTIAL|PROGRESS|COMPLETED|DOWNLOADED|QUEUED|FAILED|SKIPPED|CACHED|UNSELECTED|DESELECTED)"
)
_DATE_YMD_RE = re.compile(r"(?<!\d)\d{4}/\d{1,2}/\d{1,2}(?!\d)")
# NOTE: Do NOT include `loaded` here — `batch.counts` formats as `Selected {selected} / Loaded {loaded}`!
_SELECT_SEP_BAD_RE = re.compile(
    r"(?<![a-z])(?:saved|partial|progress|failed|skipped|done|completed|cached|succeeded|error)(?![a-z])|"
    r"已保存|已存|保存|跳过|失败|已完成|完成|部分|进度|已下载|排队|成功|错误|未加载"
)
_SELECTED_OR_BATCH_RE = re.compile(r"已选|(?<![a-z])(?:selected|batch)(?![a-z])")
_EXPLICIT_SELECT_RE = re.compile(r"已选|(?<![a-z])selected(?![a-z])")
_BARE_BROWSER_MODE_RE = re.compile(
    r"^(?:downloadmode\s*[:=：]\s*browser|下载模式[为是:：]\s*browser)\s*[;；,.。]?$"
)
_HELP_END_CONTS = (
    "或", "or", "为", "需", "需要", "tampermonkey",
    "api", "mode", "download", "下载", "下载模式", "the", "to",
    "with", "require", "requires", ",", "，", "、",
    "fallback", "回退", "自动将", "自动把", "否则回退", "native", "<a>",
)
_HELP_START_CONTS = (
    "<", "<a>", "回退", "fallback", "browser api", "api",
    "mode", "模式", "下载模式", ";", "；", "会自动", "自动将",
    "flattened names", "扁平命名",
    "or ", "or\t", "或", "native 或", "native or",
)
_HELP_STOP_STARTS = (
    "当前下载模式", "current download mode", "当前下载方式", "当前模式将",
    "当前使用原生模式", "已扁平化",
    "downloadmode:", "downloadmode：", "downloadmode=",
    "native mode:", "native mode：", "native mode active", "native mode will", "native 模式将",
    "paths flattened", "flattening ", "flatten notice", "flatten /", "flattened /", 'flattened "/"',
    "subfolders unsupported", "不支持子文件夹", "扁平化提示",
)
_HELP_NATIVE_OK_NEXT = (
    "or ", "or\t", "或", "<a>", "<", "mode", "模式", "fallback", "回退",
    "flattens", "会自动", "自动将", "自动把",
)
_HELP_SLASH_CONT_END = ("/", '"/"', "“/”", "自动将", "自动把")
_SENTENCE_END_CHARS = (".", "。", "!", "！", "?", "？")
_HELP_FALLBACK_OK_NEXT = (
    "to flattened", "to <a>", "to native",
    "flattens", "automatically flattens",
    "or ", "or\t", ",", ";", "mode", "names",
)
_HELP_ZH_FALLBACK_OK_NEXT = (
    "到扁平", "为扁平", "至扁平",
    "到 native", "为 native", "至 native", "到native", "为native", "至native",
    "到 <a>", "为 <a>", "至 <a>", "到<a>", "为<a>", "至<a>",
    "会自动", "自动将", "自动把",
    "时", "模式", "或", ",", "，", ";", "；", "。",
)
_HELP_ACTIVE_WARN_RE = re.compile(
    r"->|→|"
    r"(?<![a-z])(?:unavailable|disabled|active|replaced|flattening)(?![a-z])|"
    r"flattened\s+(?:/|\"/\"|to(?![a-z]))|"
    r"已将|已替换|替换为|已回退|已扁平|不可用|未启用|将被替换"
)
_HELP_AMBIG_WARN_RE = re.compile(
    r"[:：;；]|(?:下载)?模式\s*[为是:=：]\s*(?:native|disabled|<a>)|mode\s+is\s+(?:native|disabled|<a>)|"
    + _HELP_ACTIVE_WARN_RE.pattern
)

STRICT_ORIGINALS_ERROR_RE = re.compile(
    r"(?:ORIGINAL_NOT_FOUND|"
    r"未找到[^\n]{0,30}?原图|找不到[^\n]{0,30}?原图|原图未找到|解析原图失败|获取失败|下载失败|"
    r"严格模式[^\n]{0,30}?(?:未找到|找不到|失败|跳过|not\s+found|fail|skip)[^\n]{0,30}?原图|"
    r"strict[^\n]{0,30}?(?:not\s+found|fail|skip|missing)[^\n]{0,30}?original|"
    r"originals/[^\n]{0,40}?(?:not\s+found|未找到|找不到|(?<![a-z0-9_])failed(?![a-z0-9_])|(?<![a-z0-9_/.])missing(?![a-z0-9_/.])|(?<!\d)(?:403|404)(?!\d))|"
    r"(?:not\s+found|未找到|找不到|(?<![a-z0-9_])failed(?![a-z0-9_])|(?<![a-z0-9_/.])missing(?![a-z0-9_/.])|(?<!\d)(?:403|404)(?!\d))[^\n]{0,40}?originals/|"
    r"(?<![a-z0-9_])not\s+found(?![a-z0-9_])|(?<![a-z0-9_])invalid\s+original(?![a-z0-9_]))",
    re.I,
)
_ZH_ORIG_PAIR_RE = re.compile(r"(?:未找到|找不到)[^\n]{0,30}?原图")
_STRICT_HTTP_STATUS_RE = re.compile(r"(?<!\d)(?:403|404)(?!\d)")
_STRICT_ZERO_OBJ_ZH_RE = re.compile(r"(?:^|[^\d/_a-z])0+(?:\s*[个条项张])?\s*原图")
_STRICT_ZERO_OBJ_EN_RE = re.compile(r"(?:^|[^\d/_a-z])0+\s+originals?(?![a-z0-9_])")
_STRICT_EN_INNER_CUE_RE = re.compile(
    r"(?<![a-z0-9_])(?:not\s+found|missing|skipped|skip|fail|failed)(?![a-z0-9_])"
)
_BARE_STRICT_LABELS = _BARE_FAIL_LABELS | frozenset((
    "original_not_found", "原图未找到", "original not found", "解析原图失败", "not found", "invalid original",
))


def _clean_lines(text: str) -> List[str]:
    """Split into non-empty original-case lines with NBSP/fullwidth/horizontal whitespace collapsed."""
    if "\u00a0" in text or "\u3000" in text:
        text = text.replace("\u00a0", " ").replace("\u3000", " ")
    out: List[str] = []
    for raw in text.splitlines():
        norm = " ".join(raw.split())
        if norm:
            out.append(norm)
    return out


def _norm_lines(text: str) -> List[str]:
    """Split into non-empty lowercase lines with NBSP/fullwidth/horizontal whitespace collapsed in O(n)."""
    return [ln.lower() for ln in _clean_lines(text)]


def _changed_after_indices(before_lows: List[str], after_lows: List[str]) -> Set[int]:
    """Return 0-based indices in `after_lows` touched by SequenceMatcher insert/replace opcodes."""
    blen = len(before_lows)
    alen = len(after_lows)
    p = 0
    while p < blen and p < alen and before_lows[p] == after_lows[p]:
        p += 1
    bs = blen
    as_ = alen
    while bs > p and as_ > p and before_lows[bs - 1] == after_lows[as_ - 1]:
        bs -= 1
        as_ -= 1
    if bs == p and as_ == p:
        return set()
    if bs == p:
        return set(range(p, as_))
    sm = difflib.SequenceMatcher(None, before_lows[p:bs], after_lows[p:as_], autojunk=False)
    changed: Set[int] = set()
    for tag, _i1, _i2, j1, j2 in sm.get_opcodes():
        if tag in ("insert", "replace"):
            changed.update(range(p + j1, p + j2))
    return changed


def diff_added_text(before_text: str, after_text: str) -> str:
    """Return newly inserted/replaced original-case lines from `after_text` via SequenceMatcher."""
    before_lows = _norm_lines(before_text)
    after_clean = _clean_lines(after_text)
    after_lows = [ln.lower() for ln in after_clean]
    changed = _changed_after_indices(before_lows, after_lows)
    if not changed:
        return ""
    return "\n".join(after_clean[i] for i in sorted(changed))


def _is_ascii_word_char(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("0" <= ch <= "9") or ch == "_"


def _has_pair_within(s: str, left: str, right: str, max_gap: int) -> bool:
    """Monotone two-pointer check: `left` precedes `right` by at most `max_gap` chars in O(n)."""
    llen = len(left)
    lpos = s.find(left)
    if lpos < 0:
        return False
    rpos = s.find(right, lpos + llen)
    while lpos >= 0 and rpos >= 0:
        gap = rpos - (lpos + llen)
        if 0 <= gap <= max_gap:
            return True
        if gap > max_gap:
            lpos = s.find(left, lpos + 1)
        else:
            rpos = s.find(right, lpos + llen)
    return False


def _prev_short_word(low: str, end_exclusive: int, max_len: int = 16) -> Tuple[str, int]:
    """O(1) bounded extraction of the ASCII word (len <= max_len) immediately before end_exclusive."""
    j = end_exclusive - 1 if end_exclusive > 0 and low[end_exclusive - 1] == " " else end_exclusive
    if j <= 0 or not _is_ascii_word_char(low[j - 1]):
        return "", j
    floor = j - max_len - 1 if j > max_len + 1 else 0
    k = j
    while k > floor and _is_ascii_word_char(low[k - 1]):
        k -= 1
    return ("", j) if j - k > max_len else (low[k:j], k)


def _ends_with_zero_count(low: str, end_exclusive: int) -> bool:
    """Strictly O(n) amortized check: walks backward strictly over '0' chars only."""
    j = end_exclusive - 1 if end_exclusive > 0 and low[end_exclusive - 1] == " " else end_exclusive
    if j <= 0 or low[j - 1] != "0":
        return False
    k = j
    while k > 0 and low[k - 1] == "0":
        k -= 1
    if k == 0:
        return True
    ch = low[k - 1]
    return not ch.isdigit() and ch != "/" and ch != "_" and not ("a" <= ch <= "z")


def _ends_with_zero_ratio(low: str, end_exclusive: int) -> bool:
    """Strictly O(n) amortized check: True if text before end_exclusive ends with `0+/<digits>`."""
    j = end_exclusive - 1 if end_exclusive > 0 and low[end_exclusive - 1] == " " else end_exclusive
    if j <= 0 or not low[j - 1].isdigit():
        return False
    k = j
    while k > 0 and low[k - 1].isdigit():
        k -= 1
    if k == j or k == 0 or low[k - 1] != "/":
        return False
    return _ends_with_zero_count(low, k - 1)


def _starts_with_zero_count(low: str, n: int, start: int) -> bool:
    """Strictly O(n) amortized check: stops at the very first non-'0' char."""
    j = start
    if j < n and low[j] == " ":
        j += 1
    if j < n and low[j] in _ZERO_DELIMS:
        j += 1
        if j < n and low[j] == " ":
            j += 1
    if j < n and low[j] in "(（[":
        j += 1
        if j < n and low[j] == " ":
            j += 1
    if j >= n or low[j] != "0":
        return False
    k = j + 1
    if k < n and low[k] == "0":
        m = _NON_ZERO_RE.search(low, k)
        k = n if m is None else m.start()
    if k == n:
        return True
    nxt = low[k]
    if nxt == "/":
        d_start = k + 1
        d_end = d_start
        while d_end < n and low[d_end].isdigit():
            d_end += 1
        return d_end > d_start and (
            d_end == n or (not _is_ascii_word_char(low[d_end]) and low[d_end] != "/")
        )
    if nxt in "%:_" or nxt.isdigit() or ("a" <= nxt <= "z"):
        return False
    if nxt in ")）],，;；。|·•":
        return True
    if nxt == " ":
        k += 1
        if k == n or low[k] in ")）],，;；。|·•":
            return True
        if low.startswith(("items", "item"), k):
            u_end = k + (5 if low.startswith("items", k) else 4)
            if u_end != n and _is_ascii_word_char(low[u_end]):
                return False
            rest = low[u_end:u_end + 16].lstrip(" ")
            return not rest.startswith(_EN_COUNT_EXCLUSIONS)
        if low[k] in _ZH_UNITS:
            rest = low[k + 1:k + 8].lstrip(" ")
            return not rest.startswith(_ZH_COUNT_EXCLUSIONS)
        return False
    if nxt in _ZH_UNITS:
        rest = low[k + 1:k + 8].lstrip(" ")
        return not rest.startswith(_ZH_COUNT_EXCLUSIONS)
    return False


def _is_standalone_zero(low: str) -> bool:
    s = low.lstrip(" :：-–—·•")
    if len(s) >= 2 and s[0] in "(（[" and s[-1] in ")）]":
        s = s[1:-1].strip()
    return bool(s) and s[0] == "0" and s.lstrip("0").strip() in ("", "item", "items", "个", "条", "项", "张")


def _is_positive_count(low: str) -> bool:
    s = low.lstrip(" :：-–—·•")
    if len(s) >= 2 and s[0] in "(（[" and s[-1] in ")）]":
        s = s[1:-1].strip()
    if not s or not s[0].isdigit():
        return False
    j = 0
    slen = len(s)
    while j < slen and s[j].isdigit():
        j += 1
    if not s[:j].lstrip("0"):
        return False
    return s[j:].strip() in ("", "item", "items", "个", "条", "项", "张")


def _label_matches_bare(prev_lbl: str, labels: frozenset[str]) -> bool:
    if prev_lbl in labels:
        return True
    for lbl in labels:
        if prev_lbl.endswith(lbl):
            pos = len(prev_lbl) - len(lbl)
            if pos > 0 and not _is_ascii_word_char(prev_lbl[pos - 1]):
                return True
    return False


def _is_q_no_suffix(low: str, end: int) -> bool:
    n = len(low)
    j = end + 1 if end < n and low[end] == " " else end
    if j >= n:
        return False
    ch = low[j]
    if ch == "?":
        if low.startswith("? no", j):
            e = j + 4
            return e == n or not _is_ascii_word_char(low[e])
        return low.startswith(("?否", "? 否"), j)
    if ch == "？":
        return low.startswith(("？否", "？ 否"), j)
    return False


def _has_paren_zero_fail(low: str, n: int, end: int) -> bool:
    j = end + 1 if end < n and low[end] == " " else end
    if j >= n or low[j] not in ("（", "("):
        return False
    after_p = low[j + 1:j + 9].lstrip(" ")
    if after_p.startswith("失败"):
        p_idx = low.find("失败", j + 1, j + 10)
        return p_idx >= 0 and _starts_with_zero_count(low, n, p_idx + 2)
    if after_p.startswith("failed"):
        p_idx = low.find("failed", j + 1, j + 14)
        return p_idx >= 0 and _starts_with_zero_count(low, n, p_idx + 6)
    return False


def _is_en_neg_before_noun(low: str, noun_start: int) -> bool:
    p1, p1_start = _prev_short_word(low, noun_start)
    if p1 in ("no", "none", "zero"):
        return True
    if p1 == "of":
        return _prev_short_word(low, p1_start)[0] in ("none", "zero")
    if p1 == "the":
        p2, p2_start = _prev_short_word(low, p1_start)
        if p2 == "of":
            return _prev_short_word(low, p2_start)[0] in ("none", "zero")
    return False


def _is_zero_count_label_line(low: str, kw_start: int, kw_end: int) -> bool:
    if low[kw_end:].strip(" :：·•-–—"):
        return False
    before = low[:kw_start].strip(" ·•-–—")
    if before and before[-1] in _ZH_FAIL_PFX_LAST:
        for pfx in _ZH_FAIL_PREFIXES:
            if before.endswith(pfx):
                before = before[:-len(pfx)].strip(" ·•-–—")
                break
    return not before or any(m in before for m in _SUMMARY_MARKERS)


def _is_split_control_line(prev_low: str, low: str, prev2_low: str = "", next_low: str = "") -> bool:
    if prev_low in ("retry", "重试"):
        if low.startswith("failed"):
            rest = low[6:].strip(" ()（）")
            if not rest and _is_positive_count(next_low):
                return False
            return not rest or (rest.isdigit() and rest.lstrip("0") not in _RETRY_HTTP_CODES)
        if low.startswith("失败"):
            rest = low[2:].strip(" ()（）")
            if not rest and _is_positive_count(next_low):
                return False
            return not rest or (rest.isdigit() and rest.lstrip("0") not in _RETRY_HTTP_CODES)
        return False
    if prev_low == "复制":
        return low == "失败" or (
            low.startswith(("失败，", "失败,", "失败。"))
            and "403" not in low
            and "404" not in low
        )
    if prev_low == "copy":
        return low == "failed" or (
            (
                low.startswith(("failed,", "failed to copy"))
                or (low.startswith(("failed:", "failed：")) and ("copy manually" in low or "手动复制" in low))
            )
            and "403" not in low
            and "404" not in low
        )
    if prev_low == "no":
        return low in ("failed", "failed item", "failed items")
    if low == "failed" and prev_low in _EN_FAIL_NOUNS and (prev2_low == "no" or _is_standalone_zero(prev2_low)):
        return True
    if prev_low.startswith("no ") and prev_low[3:].strip() in _EN_FAIL_NOUNS and low == "failed":
        return True
    if prev_low in ("nothing", "none") and low == "failed":
        return True
    if prev_low in _NON_FAIL_PREV_LINES:
        return low == ("failed" if prev_low in ("copy", "import", "not", "never") else "失败")
    if (
        prev_low.startswith("if ")
        and len(prev_low) <= 32
        and not any(ch in _CLAUSE_BREAKS for ch in prev_low)
        and low == "failed"
    ):
        return True
    if low in ("failed", "失败") and _is_standalone_zero(prev_low):
        if not next_low or _is_standalone_zero(next_low) or any(m in next_low for m in _SUMMARY_MARKERS):
            return True
    return False


def _is_excluded_zh_fail(low: str, n: int, idx: int, has_zero: bool, next_low: str) -> bool:
    end = idx + 2
    if idx > 0:
        p_end = idx - 1 if low[idx - 1] == " " else idx
        if p_end > 0 and low[p_end - 1] in _ZH_FAIL_PFX_LAST:
            for pfx in _ZH_FAIL_PREFIXES:
                plen = len(pfx)
                if p_end >= plen and low[p_end - plen:p_end] == pfx:
                    p_end -= plen
                    if p_end > 0 and low[p_end - 1] == " ":
                        p_end -= 1
                    break
        if p_end >= 2 and low[p_end - 2:p_end] in ("重试", "复制", "导入", "没有"):
            return True
        if p_end >= 1 and low[p_end - 1] in ("未", "无"):
            return True
        if has_zero and p_end > 0:
            pc = low[p_end - 1]
            if pc == "0":
                if _ends_with_zero_count(low, p_end):
                    return True
            elif pc in _ZH_UNITS:
                if _ends_with_zero_count(low, p_end - 1):
                    return True
            elif "1" <= pc <= "9":
                if _ends_with_zero_ratio(low, p_end):
                    return True
    if end < n:
        if _is_q_no_suffix(low, end):
            return True
        if has_zero and _starts_with_zero_count(low, n, end):
            return True
    return bool(next_low) and _is_standalone_zero(next_low) and _is_zero_count_label_line(low, idx, end)


def _is_excluded_en_fail(low: str, n: int, idx: int, has_zero: bool, next_low: str) -> bool:
    end = idx + 6
    w1, w1_start = _prev_short_word(low, idx)
    if w1 in _EN_FAIL_VERBS:
        return True
    if w1 in _EN_NO_NEG_SUBJECTS:
        if w1 in ("nothing", "none"):
            return True
        if _is_en_neg_before_noun(low, w1_start):
            return True
    if has_zero:
        z_end = w1_start if w1 in _EN_FAIL_NOUNS else idx
        if _ends_with_zero_count(low, z_end) or _ends_with_zero_ratio(low, idx):
            return True
    win_start = idx - 32 if idx > 32 else 0
    if "if" in low[win_start:idx]:
        clause_start = win_start
        for k in range(idx - 1, win_start - 1, -1):
            if low[k] in _CLAUSE_BREAKS:
                clause_start = k + 1
                break
        if _IF_WORD_RE.search(low[clause_start:idx]):
            return True
    if end < n:
        if _is_q_no_suffix(low, end):
            return True
        ch = low[end]
        if ch == " ":
            if low.startswith(" to import", end):
                e = end + 10
                if e == n or not _is_ascii_word_char(low[e]):
                    return True
            elif low.startswith(" to parse", end):
                e = end + 9
                if e == n or not _is_ascii_word_char(low[e]):
                    return True
            elif has_zero:
                for metric in ("items", "item", "count"):
                    if low.startswith(" " + metric, end):
                        m_end = end + 1 + len(metric)
                        if (m_end == n or not _is_ascii_word_char(low[m_end])) and _starts_with_zero_count(low, n, m_end):
                            return True
        if has_zero and _starts_with_zero_count(low, n, end):
            return True
    return bool(next_low) and _is_standalone_zero(next_low) and _is_zero_count_label_line(low, idx, end)


def _is_excluded_flat_kw(
    low: str, n: int, start: int, end: int, kw: str, has_zero: bool, next_low: str
) -> bool:
    if has_zero and (_starts_with_zero_count(low, n, end) or _has_paren_zero_fail(low, n, end)):
        return True
    if end < n and _is_q_no_suffix(low, end):
        return True
    if kw.startswith("原图"):
        if start > 0:
            p_end = start - 1 if low[start - 1] == " " else start
            if p_end >= 2 and low[p_end - 2:p_end] == "没有":
                return True
            if p_end >= 1 and low[p_end - 1] in ("未", "无"):
                return True
            if has_zero:
                j = p_end - 1 if p_end > 0 and low[p_end - 1] in _ZH_UNITS else p_end
                if _ends_with_zero_count(low, j):
                    return True
        return bool(next_low) and _is_standalone_zero(next_low) and _is_zero_count_label_line(low, start, end)
    w1, w1_start = _prev_short_word(low, start)
    if w1 in ("not", "never", "zero", "no", "none", "nothing"):
        return True
    if w1 in (_EN_FAIL_NOUNS | _ORIGINAL_NOUNS):
        if _is_en_neg_before_noun(low, w1_start):
            return True
    if has_zero:
        z_end = w1_start if w1 in (_EN_FAIL_NOUNS | _ORIGINAL_NOUNS) else start
        if _ends_with_zero_count(low, z_end) or _ends_with_zero_ratio(low, start):
            return True
    return bool(next_low) and _is_standalone_zero(next_low) and _is_zero_count_label_line(low, start, end)


def _line_has_fail_status(lows: List[str], i: int) -> bool:
    count = len(lows)
    low = lows[i]
    n = len(low)
    if n < 2:
        return False
    prev2_low = lows[i - 2] if i >= 2 else ""
    prev_low = lows[i - 1] if i > 0 else ""
    next_low = lows[i + 1] if i + 1 < count else ""
    if _is_split_control_line(prev_low, low, prev2_low, next_low):
        return False
    has_zero = "0" in low
    for m in _FLAT_FAIL_KW_RE.finditer(low):
        if not _is_excluded_flat_kw(low, n, m.start(), m.end(), m.group(0), has_zero, next_low):
            return True
    if "原图" in low and ("未找到" in low or "找不到" in low):
        for m in _ZH_ORIG_PAIR_RE.finditer(low):
            if not _is_strict_match_excluded(low, n, m.start(), m.end(), m.group(0), has_zero, next_low):
                return True
    pos = low.find("失败")
    while pos >= 0:
        if not _is_excluded_zh_fail(low, n, pos, has_zero, next_low):
            return True
        pos = low.find("失败", pos + 2)
    pos = low.find("failed")
    while pos >= 0:
        end = pos + 6
        if (
            (pos == 0 or not _is_ascii_word_char(low[pos - 1]))
            and (end == n or not _is_ascii_word_char(low[end]))
            and not _is_excluded_en_fail(low, n, pos, has_zero, next_low)
        ):
            return True
        pos = low.find("failed", end)
    return False


def has_fail_status(text: str) -> bool:
    """Strictly O(n) failure-status detector excluding UI controls and zero counts."""
    lows = _norm_lines(text)
    return any(_line_has_fail_status(lows, i) for i in range(len(lows)))


def diff_has_fail_status(before_text: str, after_text: str, pid: Optional[str] = None) -> bool:
    """Context-preserving delta fail detector evaluating changed lines with full `after` neighbors."""
    before_lows = _norm_lines(before_text)
    after_lows = _norm_lines(after_text)
    changed = _changed_after_indices(before_lows, after_lows)
    if not changed:
        return False
    check_indices = set(changed)
    for i in changed:
        if i > 0 and _is_positive_count(after_lows[i]):
            if _label_matches_bare(after_lows[i - 1].strip(" :：·•-–—"), _BARE_FAIL_LABELS):
                check_indices.add(i - 1)
    if pid is not None:
        pid_low = pid.lower()
        if not any(pid_low in after_lows[i] for i in check_indices):
            return False
    return any(_line_has_fail_status(after_lows, i) for i in sorted(check_indices))


def _has_unnegated_tail_cue(low: str, n: int, start_pos: int) -> bool:
    tail_end = min(n, start_pos + 40)
    for k in range(start_pos, tail_end):
        if low[k] in ",;:|·•!?！？；，。":
            tail_end = k
            break
    if tail_end <= start_pos:
        return False
    tail = low[start_pos:tail_end]
    for sm in _STRICT_HTTP_STATUS_RE.finditer(tail):
        if _prev_short_word(low, start_pos + sm.start())[0] not in ("no", "none", "zero"):
            return True
    has_zero = "0" in tail
    for cm in _STRICT_EN_INNER_CUE_RE.finditer(tail):
        c_idx = start_pos + cm.start()
        c_end = start_pos + cm.end()
        if (c_idx > 0 and low[c_idx - 1] in "/.") or (c_end < n and low[c_end] in "/."):
            continue
        w1, w1_start = _prev_short_word(low, c_idx)
        if w1 in ("no", "none", "zero", "not", "never"):
            continue
        if w1 in (_EN_FAIL_NOUNS | _ORIGINAL_NOUNS) and _is_en_neg_before_noun(low, w1_start):
            continue
        if has_zero and _ends_with_zero_count(
            low, w1_start if w1 in (_EN_FAIL_NOUNS | _ORIGINAL_NOUNS) else c_idx
        ):
            continue
        return True
    return False


def _is_strict_match_excluded(
    low: str, n: int, start: int, end: int, span: str, has_zero: bool, next_low: str
) -> bool:
    if span == "original_not_found":
        return _is_excluded_flat_kw(low, n, start, end, span, has_zero, next_low)
    if span in ("解析原图失败", "获取失败", "下载失败"):
        return _is_excluded_zh_fail(low, n, end - 2, has_zero, next_low)
    if "originals/" not in span and (
        span == "原图未找到" or span.startswith(("not found", "invalid original"))
    ):
        return _is_excluded_flat_kw(low, n, start, end, span, has_zero, next_low)
    if "originals/" in span:
        status_matches = list(_STRICT_HTTP_STATUS_RE.finditer(span))
        if status_matches:
            if all(
                _prev_short_word(low, start + sm.start())[0] in ("no", "none", "zero")
                for sm in status_matches
            ):
                if span.endswith("originals/") and _has_unnegated_tail_cue(low, n, end):
                    return False
                return True
            return False
    if has_zero and (_starts_with_zero_count(low, n, end) or _has_paren_zero_fail(low, n, end)):
        return True
    if end < n and _is_q_no_suffix(low, end):
        return True
    if start > 0:
        if span[0] in ("未", "找", "原", "严"):
            p_end = start - 1 if low[start - 1] == " " else start
            if p_end >= 2 and low[p_end - 2:p_end] == "没有":
                return True
            if p_end >= 1 and low[p_end - 1] in ("未", "无"):
                return True
            if has_zero:
                j = p_end - 1 if p_end > 0 and low[p_end - 1] in _ZH_UNITS else p_end
                if _ends_with_zero_count(low, j):
                    return True
        else:
            w1, w1_start = _prev_short_word(low, start)
            if w1 in ("not", "never", "zero", "no", "none", "nothing"):
                return True
            if has_zero:
                z_end = w1_start if w1 in (_EN_FAIL_NOUNS | _ORIGINAL_NOUNS) else start
                if _ends_with_zero_count(low, z_end) or _ends_with_zero_ratio(low, start):
                    return True
    if has_zero and (_STRICT_ZERO_OBJ_ZH_RE.search(span) or _STRICT_ZERO_OBJ_EN_RE.search(span)):
        return True
    if "失败" in span:
        if _is_excluded_zh_fail(low, n, start + span.rfind("失败"), has_zero, next_low):
            return True
    if "failed" in span:
        f_idx = start + span.rfind("failed")
        if _is_excluded_en_fail(low, n, f_idx, has_zero, next_low):
            return True
        w1, w1_start = _prev_short_word(low, f_idx)
        if w1 in _ORIGINAL_NOUNS:
            if _is_en_neg_before_noun(low, w1_start) or (
                has_zero and _ends_with_zero_count(low, w1_start)
            ):
                return True
    if "未找到" in span and not span.startswith("未找到"):
        u_idx = start + span.find("未找到")
        p_end = u_idx - 1 if u_idx > 0 and low[u_idx - 1] == " " else u_idx
        if (p_end >= 2 and low[p_end - 2:p_end] == "没有") or (
            p_end >= 1 and low[p_end - 1] in ("无", "未")
        ):
            return True
        if has_zero:
            j = p_end - 1 if p_end > 0 and low[p_end - 1] in _ZH_UNITS else p_end
            if _ends_with_zero_count(low, j):
                return True
    for cm in _STRICT_EN_INNER_CUE_RE.finditer(span):
        c_idx = start + cm.start()
        w1, w1_start = _prev_short_word(low, c_idx)
        if w1 in ("no", "none", "zero", "not", "never"):
            return True
        if has_zero and _ends_with_zero_count(
            low, w1_start if w1 in (_EN_FAIL_NOUNS | _ORIGINAL_NOUNS) else c_idx
        ):
            return True
    return bool(next_low) and _is_standalone_zero(next_low) and _is_zero_count_label_line(low, start, end)


def _line_has_strict_originals_error(lows: List[str], i: int) -> bool:
    count = len(lows)
    low = lows[i]
    n = len(low)
    if n < 2:
        return False
    prev2_low = lows[i - 2] if i >= 2 else ""
    prev_low = lows[i - 1] if i > 0 else ""
    next_low = lows[i + 1] if i + 1 < count else ""
    if _is_split_control_line(prev_low, low, prev2_low, next_low):
        return False
    has_zero = "0" in low
    for m in STRICT_ORIGINALS_ERROR_RE.finditer(low):
        if not _is_strict_match_excluded(low, n, m.start(), m.end(), m.group(0), has_zero, next_low):
            return True
    return False


def has_strict_originals_error(text: str) -> bool:
    """Strictly O(n) strict-originals error detector guarding matches against zero counts and negations."""
    lows = _norm_lines(text)
    return any(_line_has_strict_originals_error(lows, i) for i in range(len(lows)))


def diff_has_strict_originals_error(
    before_text: str, after_text: str, pid: Optional[str] = None
) -> bool:
    """Context-preserving delta strict-originals error detector."""
    before_lows = _norm_lines(before_text)
    after_lows = _norm_lines(after_text)
    changed = _changed_after_indices(before_lows, after_lows)
    if not changed:
        return False
    check_indices = set(changed)
    for i in changed:
        if i > 0 and _is_positive_count(after_lows[i]):
            if _label_matches_bare(after_lows[i - 1].strip(" :：·•-–—"), _BARE_STRICT_LABELS):
                check_indices.add(i - 1)
    if pid is not None:
        pid_low = pid.lower()
        if not any(pid_low in after_lows[i] for i in check_indices):
            return False
    return any(_line_has_strict_originals_error(after_lows, i) for i in sorted(check_indices))


def _is_negated_at(low: str, idx: int, end: int, *, is_replace: bool = False) -> bool:
    sent_start = max(0, idx - 96)
    for sep in (".", "!", "?", ";", "。", "！", "？", "；"):
        sp = low.rfind(sep, sent_start, idx)
        if sp >= 0:
            sent_start = sp + 1
    sentence_head = low[sent_start:idx]
    if _COND_PREFIX_RE.search(sentence_head):
        return True
    prefix = low[max(sent_start, idx - 32):idx]
    if _FLATTEN_NEG_RE.search(prefix):
        return True
    if low[idx:end].startswith("扁平") and idx > 0 and low[idx - 1] == "不":
        return True
    chk_end = end
    if low.startswith("ed", chk_end):
        chk_end += 2
    elif low.startswith("ing", chk_end):
        chk_end += 3
    elif low.startswith("s", chk_end):
        chk_end += 1
    elif low.startswith("化", chk_end):
        chk_end += 1
    if _is_q_no_suffix(low, chk_end):
        return True
    if is_replace:
        if _CHAR_SANITIZE_RE.search(prefix):
            return True
        if low[end:end + 12].lstrip(" ").startswith("nothing"):
            return True
    return False


def _is_generic_browser_help(block_low: str) -> bool:
    if _ACTIVE_FLATTEN_RE.search(block_low):
        return False
    if _GENERIC_BAPI_RE.search(block_low) and _GENERIC_REQ_RE.search(block_low):
        return True
    return (
        ("native 或" in block_low or "native or" in block_low)
        and ("<a>" in block_low or "回退" in block_low or "fallback" in block_low)
        and not _HELP_ACTIVE_WARN_RE.search(block_low)
    )


def _is_browser_negated(blk: str) -> bool:
    m = _BROWSER_NEG_RE.search(blk)
    while m:
        prefix = blk[max(0, m.start() - 24):m.start()]
        if not _BROWSER_NEG_GUARD_RE.search(prefix):
            return True
        m = _BROWSER_NEG_RE.search(blk, m.end())
    return False


def _help_state_update(
    state: Tuple[bool, bool, bool, bool, bool, bool],
    prev: str,
    nxt: str,
) -> Tuple[bool, bool, bool, bool, bool, bool]:
    has_active, has_bapi, has_req, has_nat_or, has_fb, has_warn = state
    if not has_active:
        has_active = bool(_ACTIVE_FLATTEN_RE.search(nxt))
        if not has_active and prev:
            has_active = bool(_ACTIVE_FLATTEN_RE.search(f"{prev[-64:]} {nxt[:64]}"))
    if not has_bapi:
        has_bapi = bool(_GENERIC_BAPI_RE.search(nxt))
        if not has_bapi and prev:
            has_bapi = bool(_GENERIC_BAPI_RE.search(f"{prev[-20:]} {nxt[:20]}"))
    if not has_req:
        has_req = bool(_GENERIC_REQ_RE.search(nxt))
        if not has_req and prev:
            has_req = bool(_GENERIC_REQ_RE.search(f"{prev[-6:]} {nxt[:2]}"))
    if not has_nat_or:
        has_nat_or = "native 或" in nxt or "native or" in nxt
        if not has_nat_or and prev:
            boundary = f"{prev[-12:]} {nxt[:12]}"
            has_nat_or = "native 或" in boundary or "native or" in boundary
    if not has_fb:
        has_fb = "<a>" in nxt or "回退" in nxt or "fallback" in nxt
    if not has_warn:
        has_warn = bool(_HELP_ACTIVE_WARN_RE.search(nxt))
        if not has_warn and prev:
            has_warn = bool(_HELP_ACTIVE_WARN_RE.search(f"{prev[-20:]} {nxt[:20]}"))
    return (has_active, has_bapi, has_req, has_nat_or, has_fb, has_warn)


def _help_state_is_generic(state: Tuple[bool, bool, bool, bool, bool, bool]) -> bool:
    has_active, has_bapi, has_req, has_nat_or, has_fb, has_warn = state
    if has_active:
        return False
    return (has_bapi and has_req) or (has_nat_or and has_fb and not has_warn)


def _build_flatten_blocks(lows: List[str]) -> List[Tuple[List[int], str]]:
    if not lows:
        return []
    blocks: List[Tuple[List[int], str]] = []
    cur_idxs: List[int] = [0]
    cur_parts: List[str] = [lows[0]]
    checked_upto = 0
    cur_state = (False, False, False, False, False, False)
    for i in range(1, len(lows)):
        nxt = lows[i]
        prev = cur_parts[-1]
        is_bare_browser = prev[0] in ("d", "下") and _BARE_BROWSER_MODE_RE.match(prev) is not None
        is_slash_cont = prev == "/" or prev.endswith(_HELP_SLASH_CONT_END)
        prev_ends_sentence = prev.endswith(_SENTENCE_END_CHARS)
        is_stopped = (
            prev_ends_sentence
            or nxt.startswith(_HELP_STOP_STARTS)
            or (nxt.startswith("扁平化为") and not is_slash_cont)
        )
        if not is_stopped and not is_bare_browser:
            prev_cont = prev.endswith(_HELP_END_CONTS)
            if prev_cont:
                if prev.endswith("native"):
                    prev_cont = nxt == "or" or nxt.startswith(_HELP_NATIVE_OK_NEXT)
                elif prev.endswith("fallback"):
                    prev_cont = nxt.startswith(_HELP_FALLBACK_OK_NEXT)
                elif prev.endswith(("回退", "否则回退")):
                    prev_cont = nxt.startswith(_HELP_ZH_FALLBACK_OK_NEXT)
                elif prev.endswith("<a>"):
                    prev_cont = not _HELP_AMBIG_WARN_RE.search(nxt)
            can_merge = (
                prev_cont
                or nxt.startswith(_HELP_START_CONTS)
                or (is_slash_cont and nxt.startswith(("扁平", "flatten")))
            )
            if can_merge and _HELP_AMBIG_WARN_RE.search(nxt):
                while checked_upto < len(cur_parts):
                    p_prev = cur_parts[checked_upto - 1] if checked_upto > 0 else ""
                    cur_state = _help_state_update(cur_state, p_prev, cur_parts[checked_upto])
                    checked_upto += 1
                if _help_state_is_generic(cur_state):
                    can_merge = False
        else:
            can_merge = False
        if can_merge:
            cur_idxs.append(i)
            cur_parts.append(nxt)
        else:
            blocks.append((cur_idxs, " ".join(cur_parts)))
            cur_idxs = [i]
            cur_parts = [nxt]
            checked_upto = 0
            cur_state = (False, False, False, False, False, False)
    blocks.append((cur_idxs, " ".join(cur_parts)))
    return blocks


def _has_flatten_in_lows(lows: List[str], changed: Optional[Set[int]] = None) -> bool:
    if not lows:
        return False
    for i, low in enumerate(lows):
        if changed is not None and i not in changed:
            continue
        if len(low) < 2:
            continue
        m = _ACTIVE_FLATTEN_RE.search(low)
        while m:
            if not _is_negated_at(low, m.start(), m.end()):
                return True
            m = _ACTIVE_FLATTEN_RE.search(low, m.end())
    for blk_idxs, blk in _build_flatten_blocks(lows):
        if changed is not None and not any(idx in changed for idx in blk_idxs):
            continue
        if len(blk) < 2:
            continue
        if _is_generic_browser_help(blk) or _is_browser_negated(blk):
            continue
        m = _FLATTEN_SIG_RE.search(blk)
        while m:
            if not _is_negated_at(blk, m.start(), m.end()):
                return True
            m = _FLATTEN_SIG_RE.search(blk, m.end())
        if _PATH_CTX_RE.search(blk):
            m = _REPLACE_SIG_RE.search(blk)
            while m:
                if not _is_negated_at(blk, m.start(), m.end(), is_replace=True):
                    return True
                m = _REPLACE_SIG_RE.search(blk, m.end())
    return False


def has_flatten_notice(text: str) -> bool:
    """Strictly O(n) flatten/native notice detector handling split DOM & same-line S3+S2."""
    return _has_flatten_in_lows(_norm_lines(text))


def diff_has_flatten_notice(before_text: str, after_text: str) -> bool:
    """Context-preserving delta flatten detector checking changed blocks with full `after` context."""
    before_lows = _norm_lines(before_text)
    after_lows = _norm_lines(after_text)
    changed = _changed_after_indices(before_lows, after_lows)
    if not changed:
        return False
    return _has_flatten_in_lows(after_lows, changed=changed)


def has_subfolder_notice(text: str) -> bool:
    """Strictly O(n) subfolder/flatten notice detector (no O(n^3) `仅.*浏览器`)."""
    lows = _norm_lines(text)
    if _has_flatten_in_lows(lows):
        return True
    for low in lows:
        if len(low) < 2:
            continue
        if _SUBFOLDER_EXTRA_RE.search(low):
            return True
        if ("浏览器" in low and "模式" in low) and any(k in low for k in ("仅", "需", "须", "请")):
            if _has_pair_within(low, "浏览器", "模式", 20):
                return True
    return False


def _text_has_import_error(low: str, prev_low: str = "") -> bool:
    n = len(low)
    has_zero = "0" in low
    m = _IMPORT_ERR_RE.search(low)
    while m:
        start, end = m.start(), m.end()
        kw = m.group(0)
        excluded = False
        if "a" <= kw[0] <= "z":
            if start > 0 and _is_ascii_word_char(low[start - 1]):
                excluded = True
            elif kw in _IMPORT_ERR_TRAILING_BOUNDARY and end < n and _is_ascii_word_char(low[end]):
                excluded = True
        if not excluded and end < n:
            if _is_q_no_suffix(low, end):
                excluded = True
            elif has_zero and _starts_with_zero_count(low, n, end):
                excluded = True
        if not excluded and kw == "无效":
            if start > 0:
                p_end = start - 1 if low[start - 1] == " " else start
                if p_end >= 2 and low[p_end - 2:p_end] in ("没有", "无 "):
                    excluded = True
                elif p_end >= 1 and low[p_end - 1] in ("无", "非"):
                    excluded = True
                elif has_zero:
                    j = p_end - 1 if p_end > 0 and low[p_end - 1] in _ZH_UNITS else p_end
                    if _ends_with_zero_count(low, j):
                        excluded = True
            elif prev_low:
                p_end = len(prev_low)
                if prev_low.endswith(("没有", "无", "非")):
                    excluded = True
                elif "0" in prev_low:
                    j = p_end - 1 if prev_low[-1] in _ZH_UNITS else p_end
                    if _ends_with_zero_count(prev_low, j):
                        excluded = True
        elif not excluded and kw != "not valid json":
            if start > 0:
                w1, _w1_s = _prev_short_word(low, start)
                if w1 in ("no", "none", "never", "zero"):
                    excluded = True
                elif has_zero and _ends_with_zero_count(low, start):
                    excluded = True
            elif prev_low and (
                prev_low in ("no", "none", "never", "zero") or _is_standalone_zero(prev_low)
            ):
                excluded = True
        if not excluded:
            return True
        m = _IMPORT_ERR_RE.search(low, end)
    return False


def _line_has_import_error(lows: List[str], i: int) -> bool:
    low = lows[i]
    prev_low = lows[i - 1] if i > 0 else ""
    if _text_has_import_error(low, prev_low):
        return True
    if i + 1 < len(lows):
        nxt = lows[i + 1]
        if any(low.endswith(h) for h in _IMPORT_PAIR_HEADS) and any(nxt.startswith(t) for t in _IMPORT_PAIR_TAILS):
            if _text_has_import_error(f"{low} {nxt}", prev_low):
                return True
    return False


def has_import_error(text: str) -> bool:
    """Strictly O(n) import/schema error detector."""
    lows = _norm_lines(text)
    return any(_line_has_import_error(lows, i) for i in range(len(lows)))


def diff_has_import_error(before_text: str, after_text: str) -> bool:
    """Context-preserving delta import error detector handling split `Invalid\\nJSON` updates."""
    before_lows = _norm_lines(before_text)
    after_lows = _norm_lines(after_text)
    changed = _changed_after_indices(before_lows, after_lows)
    if not changed:
        return False
    check = set(changed)
    for i in changed:
        if i > 0:
            check.add(i - 1)
    return any(
        _line_has_import_error(after_lows, i)
        for i in sorted(check)
        if i in changed or (
            i + 1 in changed
            and any(after_lows[i].endswith(h) for h in _IMPORT_PAIR_HEADS)
            and any(after_lows[i + 1].startswith(t) for t in _IMPORT_PAIR_TAILS)
        )
    )


def _has_non_select_kw(low: str, low_nosp: str, camel_low: Optional[str] = None) -> bool:
    return bool(
        _NON_SELECT_ZH_RE.search(low_nosp)
        or _NON_SELECT_EN_RE.search(camel_low if camel_low is not None else low)
    )


def _match_explicit_selected(low: str, sel_s: str, tot_s: str, keyword: str, is_ascii: bool) -> bool:
    klen = len(keyword)
    n = len(low)
    pos = low.find(keyword)
    while pos >= 0:
        if is_ascii and (
            not (
                (pos == 0 or not _is_ascii_word_char(low[pos - 1]))
                and (pos + klen == n or not _is_ascii_word_char(low[pos + klen]))
            )
            or _prev_short_word(low, pos)[0] == "not"
        ):
            pos = low.find(keyword, pos + 1)
            continue
        j = pos + klen
        if j < n and low[j] == " ":
            j += 1
        if j < n and low[j] in ":：-(（":
            j += 1
            if j < n and low[j] == " ":
                j += 1
        if low.startswith(sel_s, j):
            after_sel = j + len(sel_s)
            if after_sel == n or not low[after_sel].isdigit():
                t_pos = low.find(tot_s, after_sel + 1, after_sel + 12 + len(tot_s))
                if t_pos >= 0:
                    after_tot = t_pos + len(tot_s)
                    sep = low[after_sel:t_pos]
                    if (
                        (after_tot == n or not low[after_tot].isdigit())
                        and not any(ch.isdigit() for ch in sep)
                        and not _SELECT_SEP_BAD_RE.search(sep)
                    ):
                        if "已加载" in sep or "loaded" in sep:
                            return True
                        tail = low[after_tot:after_tot + 16].lstrip(" ")
                        if not tail or not _SELECT_SEP_BAD_RE.match(tail):
                            return True
        pos = low.find(keyword, pos + klen)
    return False


def _has_pct_suffix(low: str, end: int) -> bool:
    tail = low[end:end + 16]
    j = 0
    tlen = len(tail)
    while j < tlen and tail[j] in " )）(（-–—·•:,=":
        j += 1
    d_start = j
    saw_dot = False
    while j < tlen:
        ch = tail[j]
        if ch.isdigit():
            j += 1
        elif ch == "." and not saw_dot and j > d_start:
            saw_dot = True
            j += 1
        else:
            break
    if j == d_start:
        return False
    while j < tlen and tail[j] == " ":
        j += 1
    return j < tlen and tail[j] == "%"


def has_batch_count(text: str, selected: int, total: int) -> bool:
    """Strictly O(n) line-aware batch selection counter matcher."""
    sel_s, tot_s = str(selected), str(total)
    forms = (f"{sel_s}/{tot_s}", f"{sel_s} / {tot_s}")
    standalone = (forms[0], forms[1], f"{sel_s} of {tot_s}")
    raw_lines = _clean_lines(text)
    lows = [ln.lower() for ln in raw_lines]
    # Split camelCase tokens (e.g. `itemQueued` -> `item queued`) so raw `.textContent`
    # concatenation still hits alpha-only `_NON_SELECT_EN_RE` boundaries.
    camel_lows = [
        _CAMEL_SPLIT_RE.sub(r"\1 \2", ln).lower() if not ln.islower() else lows[idx]
        for idx, ln in enumerate(raw_lines)
    ]
    count = len(lows)
    for i, low in enumerate(lows):
        if "已选" in low and _match_explicit_selected(low, sel_s, tot_s, "已选", False):
            return True
        if "selected" in low and _match_explicit_selected(low, sel_s, tot_s, "selected", True):
            return True
        low_nosp = low.replace(" ", "") if " " in low else low
        if _has_non_select_kw(low, low_nosp, camel_lows[i]) or (
            not raw_lines[i].islower() and _NON_SELECT_ALLCAPS_RE.search(raw_lines[i])
        ):
            continue
        s = low[1:-1].strip() if len(low) >= 2 and low[0] in "(（" and low[-1] in ")）" else low
        if s in standalone:
            prev_explicit = False
            if i > 0:
                prev_low = lows[i - 1]
                prev_nosp = prev_low.replace(" ", "") if " " in prev_low else prev_low
                prev_explicit = bool(_EXPLICIT_SELECT_RE.search(prev_low))
                if not prev_explicit and (
                    _has_non_select_kw(prev_low, prev_nosp, camel_lows[i - 1])
                    or (not raw_lines[i - 1].islower() and _NON_SELECT_ALLCAPS_RE.search(raw_lines[i - 1]))
                    or (not _SELECTED_OR_BATCH_RE.search(prev_low) and _DATE_YMD_RE.search(prev_low))
                ):
                    continue
                if i >= 2 and not prev_explicit and not _SELECTED_OR_BATCH_RE.search(prev_low):
                    prev2_low = lows[i - 2]
                    prev2_nosp = prev2_low.replace(" ", "") if " " in prev2_low else prev2_low
                    if not _EXPLICIT_SELECT_RE.search(prev2_low) and _has_non_select_kw(
                        prev2_low, prev2_nosp, camel_lows[i - 2]
                    ):
                        continue
            if i + 1 < count:
                next_low = lows[i + 1]
                next_nosp = next_low.replace(" ", "") if " " in next_low else next_low
                if _has_pct_suffix(next_low, 0):
                    continue
                if not prev_explicit and _has_non_select_kw(next_low, next_nosp, camel_lows[i + 1]):
                    continue
            return True
        n = len(low)
        for form in forms:
            flen = len(form)
            pos = low.find(form)
            while pos >= 0:
                end = pos + flen
                lc = low[pos - 1] if pos > 0 else ""
                rc = low[end] if end < n else ""
                if (
                    (not lc or (not lc.isdigit() and lc not in "/.:" and not ("a" <= lc <= "z")))
                    and (not rc or (not rc.isdigit() and rc not in "/." and not ("a" <= rc <= "z")))
                ):
                    if lc in "-–—" and pos >= 2 and low[pos - 2].isdigit():
                        pos = low.find(form, pos + 1)
                        continue
                    lp = pos - 2 if pos >= 2 and low[pos - 1] == " " else pos - 1
                    rp = end + 1 if end < n and low[end] == " " else end
                    if lp >= 0 and low[lp] == "第" and rp < n and low[rp] == "页":
                        pos = low.find(form, pos + 1)
                        continue
                    if lp >= 0 and low[lp] in "(（":
                        if not _EXPLICIT_SELECT_RE.search(low[:lp]) and _DATE_YMD_RE.search(low[:lp]):
                            pos = low.find(form, pos + 1)
                            continue
                        if rp < n and low[rp] not in ")）":
                            close_idx = low.find(")", end, end + 16)
                            if close_idx < 0:
                                close_idx = low.find("）", end, end + 16)
                            if close_idx < 0 or low[end:close_idx].strip() not in _PAREN_COUNT_LABELS:
                                pos = low.find(form, pos + 1)
                                continue
                        elif rp >= n:
                            pos = low.find(form, pos + 1)
                            continue
                    if not _has_pct_suffix(low, end):
                        return True
                pos = low.find(form, pos + 1)
    return False


def _decode_url_passes(url: str, passes: int = 3) -> str:
    decoded = url
    for _ in range(passes):
        nxt = unquote(decoded)
        if nxt == decoded:
            break
        decoded = nxt
    return decoded


def is_trap_xhr_url(xhr_url: str, bad_url: str) -> bool:
    """Return True if a GM_xmlhttpRequest hit a raw or normalized forbidden trap URL."""
    raw_low = xhr_url.lower()
    dec_low = _decode_url_passes(xhr_url).lower()
    bad_low = bad_url.lower()
    if raw_low == bad_low or dec_low == bad_low:
        return True
    if raw_low.startswith("http://") or dec_low.startswith("http://"):
        return True
    if "evil.example.com" in raw_low or "evil.example.com" in dec_low:
        return True
    return any(
        seg.lower() in raw_low or seg.lower() in dec_low
        for seg in THUMBNAIL_SEGMENTS
    )


def e2e_meta(test_id: str, tier: str, features: Tuple[str, ...] | List[str] = ()):
    """Attach structured test metadata consumed by ``run_e2e.py --list``."""
    feat_tuple = tuple(features)

    def _decorator(fn: Callable[..., Any]) -> Callable[..., Any]:
        fn._e2e_meta = {  # type: ignore[attr-defined]
            "test_id": test_id,
            "tier": tier,
            "features": feat_tuple,
        }
        return fn

    return _decorator


def require_userscript(path: Path) -> str:
    """Read and validate userscript file existence and non-empty content."""
    if not path.exists() or not path.is_file():
        raise FileNotFoundError(
            f"Userscript artifact not found: {path}. "
            f"Build dist/pinterest-saver.user.js first or pass --userscript <path>."
        )
    text = path.read_text(encoding="utf-8")
    if not text.strip():
        raise ValueError(f"Userscript artifact is empty: {path}")
    return text


@dataclass(frozen=True)
class UserscriptHeader:
    starts_at_byte_zero: bool
    raw_block: str
    entries: Tuple[Tuple[str, str], ...]

    def get_all(self, key: str) -> List[str]:
        return [v for k, v in self.entries if k == key]

    def get(self, key: str, default: Optional[str] = None) -> Optional[str]:
        vals = self.get_all(key)
        return vals[0] if vals else default


def parse_userscript_header(text: str) -> UserscriptHeader:
    """Parse ``// ==UserScript==`` .. ``// ==/UserScript==`` metadata block."""
    starts_at_zero = text.startswith("// ==UserScript==")
    m = re.search(
        r"^// ==UserScript==\r?\n(.*?)^// ==/UserScript==",
        text,
        flags=re.MULTILINE | re.DOTALL,
    )
    if not m:
        raise ValueError("Missing valid // ==UserScript== ... // ==/UserScript== header block")
    block = m.group(0)
    entries: List[Tuple[str, str]] = []
    for line in m.group(1).splitlines():
        lm = re.match(r"^//\s*@([A-Za-z0-9_-]+)(?:\s+(.*?))?\s*$", line)
        if lm:
            entries.append((lm.group(1), lm.group(2) or ""))
    return UserscriptHeader(
        starts_at_byte_zero=starts_at_zero,
        raw_block=block,
        entries=tuple(entries),
    )


def _match_pattern(pattern: str, url: str) -> bool:
    """Evaluate a Chrome MV3 / Tampermonkey ``@match`` or ``@exclude-match`` pattern."""
    if any(ch in url for ch in ("\r", "\n", "\t")):
        return False
    m = re.match(r"\A(\*|https?)://([^/]+)(/.*)\Z", pattern)
    if not m:
        return False
    scheme_pat, host_pat, path_pat = m.groups()
    try:
        parsed = urlparse(url)
        _ = parsed.port
    except ValueError:
        return False
    scheme = parsed.scheme.lower()
    if scheme_pat == "*":
        if scheme not in ("http", "https"):
            return False
    elif scheme != scheme_pat.lower():
        return False

    host = (parsed.hostname or "").lower()
    host_pat = host_pat.lower()
    if host_pat.startswith("*."):
        suffix = host_pat[2:]
        if host != suffix and not host.endswith("." + suffix):
            return False
    elif host_pat != "*" and host != host_pat:
        return False

    before_frag = url.split("#", 1)[0]
    if parsed.query:
        req_path = f"{parsed.path or '/'}?{parsed.query}"
    elif before_frag.endswith("?"):
        req_path = f"{parsed.path or '/'}?"
    else:
        req_path = parsed.path or "/"
    path_regex = r"\A" + re.escape(path_pat).replace(r"\*", ".*") + r"\Z"
    return re.match(path_regex, req_path) is not None


def matches_userscript(url: str, header: UserscriptHeader) -> bool:
    """Return True iff ``url`` matches ``@match`` and is not excluded by ``@exclude-match``."""
    matched = any(_match_pattern(pat, url) for pat in header.get_all("match"))
    if not matched:
        return False
    if any(_match_pattern(pat, url) for pat in header.get_all("exclude-match")):
        return False
    return True


def decode_download_bytes(record: Dict[str, Any]) -> bytes:
    return base64.b64decode(record.get("bytesB64") or "")


def verify_image_bytes(
    raw: bytes,
    expected_fmt: str,
    expected_size: Optional[Tuple[int, int]] = None,
    check_white_corners: bool = False,
    jpeg_tolerance: int = 5,
) -> Image.Image:
    """Open ``raw`` via Pillow and strictly verify format, dimensions, and optional JPG corners."""
    import io

    img = Image.open(io.BytesIO(raw))
    img.load()
    actual_fmt = (img.format or "").upper()
    want_fmt = expected_fmt.upper()
    if want_fmt == "JPG":
        want_fmt = "JPEG"
    if actual_fmt != want_fmt:
        raise AssertionError(f"Expected image format {want_fmt}, got {actual_fmt}")
    if expected_size is not None and img.size != expected_size:
        raise AssertionError(f"Expected image size {expected_size}, got {img.size}")
    if check_white_corners:
        rgb = img.convert("RGB")
        w, h = rgb.size
        for cx, cy in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)):
            r, g, b = rgb.getpixel((cx, cy))
            if r < 255 - jpeg_tolerance or g < 255 - jpeg_tolerance or b < 255 - jpeg_tolerance:
                raise AssertionError(
                    f"Expected white-flattened corner at ({cx},{cy}), got RGB=({r},{g},{b})"
                )
    return img


def verify_animated_gif(raw: bytes, min_frames: int = 2) -> int:
    import io

    if raw[:6] not in (b"GIF87a", b"GIF89a"):
        raise AssertionError(f"Invalid GIF magic header: {raw[:6]!r}")
    img = Image.open(io.BytesIO(raw))
    frames = int(getattr(img, "n_frames", 1))
    if frames < min_frames:
        raise AssertionError(f"Expected animated GIF with >= {min_frames} frames, got {frames}")
    return frames


def verify_animated_webp(raw: bytes, expected_duration_ms: Optional[int] = None) -> int:
    if not is_animated_webp(raw):
        raise AssertionError(
            f"Expected animated WebP (VP8X + bit 0x02 + ANIM/ANMF), got chunk0={raw[12:16]!r}"
        )
    frames = get_webp_frame_count(raw)
    if frames < 2:
        raise AssertionError(f"Expected animated WebP with >= 2 ANMF frames, got {frames}")
    if expected_duration_ms is not None:
        dur = get_webp_anmf_duration_ms(raw)
        if dur != expected_duration_ms:
            raise AssertionError(
                f"Expected animated WebP ANMF duration {expected_duration_ms}ms, got {dur!r}"
            )
    return frames


def verify_mp4_bytes(raw: bytes, expected_sha256: Optional[str] = None) -> None:
    if len(raw) < 16 or raw[4:8] != b"ftyp":
        raise AssertionError(f"Invalid MP4 ftyp header: {raw[:16]!r}")
    pos = 0
    total = len(raw)
    boxes: List[bytes] = []
    has_mvhd = False
    while pos < total:
        if pos + 8 > total:
            raise AssertionError(f"Truncated MP4 box header at offset {pos}/{total}")
        box_size, box_type = struct.unpack_from(">I4s", raw, pos)
        if box_size == 1:
            if pos + 16 > total:
                raise AssertionError(f"Truncated MP4 largesize box header at offset {pos}/{total}")
            box_size = struct.unpack_from(">Q", raw, pos + 8)[0]
            header_len = 16
        elif box_size == 0:
            if box_type != b"mdat":
                raise AssertionError(
                    f"Invalid MP4 box size 0 for {box_type!r} at offset {pos}/{total}"
                )
            box_size = total - pos
            header_len = 8
        else:
            header_len = 8
        if box_size < header_len or pos + box_size > total:
            raise AssertionError(
                f"Invalid MP4 box size {box_size} for {box_type!r} at offset {pos}/{total}"
            )
        if box_type == b"ftyp":
            payload_len = box_size - header_len
            if payload_len < 8 or (payload_len - 8) % 4 != 0:
                raise AssertionError(
                    f"Invalid MP4 ftyp payload length {payload_len} (must be >= 8 and 8 + 4*n)"
                )
        elif box_type == b"moov":
            sub_pos = pos + header_len
            moov_end = pos + box_size
            while sub_pos < moov_end:
                if sub_pos + 8 > moov_end:
                    raise AssertionError(
                        f"Truncated MP4 child box header inside moov at offset {sub_pos}/{moov_end}"
                    )
                sub_size, sub_type = struct.unpack_from(">I4s", raw, sub_pos)
                if sub_size == 1:
                    if sub_pos + 16 > moov_end:
                        raise AssertionError(
                            f"Truncated MP4 largesize child box inside moov at offset {sub_pos}/{moov_end}"
                        )
                    sub_size = struct.unpack_from(">Q", raw, sub_pos + 8)[0]
                    sub_hdr = 16
                else:
                    sub_hdr = 8
                if sub_size < sub_hdr or sub_pos + sub_size > moov_end:
                    raise AssertionError(
                        f"Invalid MP4 child box size {sub_size} for {sub_type!r} inside moov"
                    )
                if sub_type == b"mvhd":
                    has_mvhd = True
                sub_pos += sub_size
            if sub_pos != moov_end:
                raise AssertionError(f"MP4 moov trailing bytes: walked {sub_pos} of {moov_end}")
        boxes.append(box_type)
        pos += box_size
    if pos != total:
        raise AssertionError(f"MP4 trailing bytes: walked {pos} of {total}")
    if not boxes or boxes[0] != b"ftyp":
        raise AssertionError(f"MP4 first box must be ftyp, got {boxes[:1]!r}")
    if b"moov" not in boxes:
        raise AssertionError(f"MP4 missing required 'moov' box; found {boxes!r}")
    if not has_mvhd:
        raise AssertionError("MP4 'moov' box missing required 'mvhd' child box")
    if expected_sha256 is not None:
        actual = sha256_hex(raw)
        if actual != expected_sha256:
            raise AssertionError(f"MP4 SHA-256 mismatch: expected {expected_sha256}, got {actual}")


def verify_zip_bytes(raw: bytes) -> Dict[str, bytes]:
    return verify_store_zip(raw)


def assert_no_thumbnail_bytes(
    downloads: List[Dict[str, Any]],
    fixtures: Optional[MediaFixtures] = None,
) -> None:
    """Assert zero downloaded payloads match any thumbnail fixture or sized URL."""
    fx = fixtures or get_fixtures()
    for dl in downloads:
        if dl.get("errorEmitted"):
            continue
        raw = decode_download_bytes(dl)
        digest = sha256_hex(raw)
        if digest in fx.thumbnail_sha256s:
            raise AssertionError(
                f"Thumbnail bytes leaked into download {dl.get('name')!r} (sha256={digest})"
            )
        url = str(dl.get("url") or "")
        url_low = url.lower()
        decoded_low = _decode_url_passes(url).lower()
        for seg in THUMBNAIL_SEGMENTS:
            seg_low = seg.lower()
            if seg_low in url_low or seg_low in decoded_low:
                raise AssertionError(
                    f"Download {dl.get('name')!r} sourced from forbidden thumbnail URL {url!r}"
                )


class SharedBrowser:
    """Process-wide headless Chromium lifecycle shared across E2E tests."""

    _pw: Optional[Playwright] = None
    _browser: Optional[Browser] = None

    @classmethod
    def get(cls) -> Browser:
        if cls._browser is None:
            cls._pw = sync_playwright().start()
            cls._browser = cls._pw.chromium.launch(
                headless=True,
                args=["--no-sandbox"],
            )
        return cls._browser

    @classmethod
    def close(cls) -> None:
        if cls._browser is not None:
            cls._browser.close()
            cls._browser = None
        if cls._pw is not None:
            cls._pw.stop()
            cls._pw = None


class E2ESession:
    """Isolated BrowserContext + mock routes + Tampermonkey 5.x runtime session."""

    def __init__(
        self,
        userscript_text: Optional[str] = None,
        *,
        download_mode: str = "browser",
        csp_mode: str = "default",
        respect_matches: bool = True,
        enforce_connect: bool = True,
        initial_storage: Optional[Dict[str, Any]] = None,
        failure_rules: Optional[List[DownloadFailureRule]] = None,
    ) -> None:
        self.fx = get_fixtures()
        self.userscript_text = userscript_text
        self.header: Optional[UserscriptHeader] = None
        if userscript_text:
            if userscript_text.startswith("\ufeff"):
                if respect_matches:
                    raise ValueError("Userscript artifact starts with unexpected UTF-8 BOM")
            elif userscript_text.lstrip().startswith("// ==UserScript=="):
                self.header = parse_userscript_header(userscript_text)
            elif respect_matches:
                raise ValueError(
                    "Missing valid // ==UserScript== header block when respect_matches=True"
                )
        self.respect_matches = respect_matches
        self.routes = PinterestRoutes(csp_mode=csp_mode)
        self.gm = GmShimState(
            download_mode=download_mode,
            enforce_connect=enforce_connect,
            storage=dict(initial_storage or {}),
            download_failure_rules=list(failure_rules or []),
        )
        self.console_errors: List[str] = []
        self.page_errors: List[str] = []
        self.playwright_downloads: List[Dict[str, Any]] = []
        self.browser = SharedBrowser.get()
        self.context: BrowserContext = self.browser.new_context(
            accept_downloads=True,
            permissions=["clipboard-read", "clipboard-write"],
            viewport={"width": 1280, "height": 900},
        )
        self.page: Optional[Page] = None

    def _attach_page_listeners(self, page: Page) -> None:
        def _on_console(msg: Any) -> None:
            if msg.type == "error":
                self.console_errors.append(msg.text)

        def _on_pageerror(err: Any) -> None:
            self.page_errors.append(str(err))

        def _on_download(dl: Any) -> None:
            try:
                dl_path = dl.path()
                raw = Path(dl_path).read_bytes() if dl_path else b""
            except Exception:
                raw = b""
            self.playwright_downloads.append(
                {
                    "suggested_filename": dl.suggested_filename,
                    "bytes": raw,
                    "sha256": sha256_hex(raw),
                }
            )

        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)
        page.on("download", _on_download)

    def _should_inject(self, url: str) -> bool:
        if not self.userscript_text:
            return False
        if not self.respect_matches:
            return True
        if self.header is None:
            return False
        return matches_userscript(url, self.header)

    def _create_seeded_page(self, target_url: str) -> Page:
        page = self.context.new_page()
        self._attach_page_listeners(page)
        install_gm_bridges(
            page,
            self.gm,
            self.routes.handle_gm_xhr,
            self.routes.resolve_download_url,
        )
        page.add_init_script(script=build_gm_shim_js(self.gm))
        if self._should_inject(target_url):
            page.add_init_script(script=self.userscript_text or "")
        page.route("**/*", self.routes.handle_playwright_route)
        return page

    def open(self, url: str, wait_until: str = "domcontentloaded", settle_ms: int = 120) -> Page:
        """Open ``url`` in a fresh seeded page (closing any prior page in this session)."""
        old = self.page
        if old is not None:
            try:
                old.evaluate("() => window.__psE2E && window.__psE2E.flush()")
            except Exception:
                pass
            old.close()
        self.gm.clear_menu_state()
        page = self._create_seeded_page(url)
        self.page = page
        page.goto(url, wait_until=wait_until)
        if settle_ms > 0:
            page.wait_for_timeout(settle_ms)
        return page

    def reload(self, url: Optional[str] = None, settle_ms: int = 150) -> Page:
        """Flush GM storage mirror and reopen in a clean page seeded from Python state."""
        self.flush()
        target = url or (self.page.url if self.page else "https://www.pinterest.com/")
        return self.open(target, settle_ms=settle_ms)

    reopen_page = reload

    def flush(self) -> None:
        if self.page is None:
            return
        self.page.evaluate("() => window.__psE2E ? window.__psE2E.flush() : undefined")
        finalize_anchor_revoke_delays(self.gm, self.page)

    def close(self) -> None:
        try:
            self.context.close()
        except Exception:
            pass

    @property
    def downloads(self) -> List[Dict[str, Any]]:
        """Unified completed downloads (excluding injected GM_download failures)."""
        return [d for d in self.gm.all_downloads() if not d.get("errorEmitted")]

    @property
    def all_download_attempts(self) -> List[Dict[str, Any]]:
        return self.gm.all_downloads()

    def clear_download_logs(self) -> None:
        self.gm.gm_downloads.clear()
        self.gm.anchor_downloads.clear()
        self.playwright_downloads.clear()

    def wait_for_downloads(self, expected_count: int, timeout_ms: int = 6000) -> List[Dict[str, Any]]:
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        while time.monotonic() < deadline:
            self.flush()
            dls = self.downloads
            if len(dls) >= expected_count:
                return dls
            assert self.page is not None
            self.page.wait_for_timeout(60)
        self.flush()
        return self.downloads

    def wait_until(self, predicate: Callable[[], bool], timeout_ms: int = 5000, step_ms: int = 60) -> bool:
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        while time.monotonic() < deadline:
            self.flush()
            if predicate():
                return True
            assert self.page is not None
            self.page.wait_for_timeout(step_ms)
        self.flush()
        return bool(predicate())

    # ── Shadow DOM piercing & resilient UI helpers (PROJECT.md § 2) ──────────

    def host_exists(self) -> bool:
        assert self.page is not None
        return bool(
            self.page.evaluate(
                """() => {
                  const el = document.querySelector('#pinterest-saver-root[data-ps-host="true"]');
                  return Boolean(el && el.shadowRoot && el.shadowRoot.mode === 'open');
                }"""
            )
        )

    def wait_for_host(self, timeout_ms: int = 5000) -> None:
        assert self.page is not None
        self.page.wait_for_function(
            """() => {
              const el = document.querySelector('#pinterest-saver-root[data-ps-host="true"]');
              return Boolean(el && el.shadowRoot && el.shadowRoot.mode === 'open');
            }""",
            timeout=timeout_ms,
        )

    _SHADOW_TEXT_JS = r"""(opts) => {
      const host = document.querySelector('#pinterest-saver-root');
      if (!host || !host.shadowRoot) return '';
      const excludeControls = Boolean(opts && opts.excludeControls);
      const visibleOnly = Boolean(opts && opts.visibleOnly);
      const skipTags = excludeControls
        ? new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'])
        : new Set(['SCRIPT', 'STYLE', 'TEMPLATE']);
      const blockTags = new Set([
        'DIV', 'P', 'LI', 'TR', 'BR', 'HR',
        'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'MAIN',
        'BUTTON', 'FIELDSET', 'FORM', 'UL', 'OL',
        'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'DL', 'DT', 'DD',
        'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY',
        'OPTION', 'OPTGROUP',
      ]);
      const blockDisplays = new Set([
        'block', 'flex', 'grid', 'list-item',
        'table', 'table-row', 'table-row-group', 'table-header-group',
        'table-footer-group', 'table-caption', 'flow-root',
      ]);
      const inlineSepDisplays = new Set([
        'inline-block', 'inline-flex', 'inline-grid', 'table-cell',
      ]);
      const noSpaceBefore = /^[,.;:!?%)\]\}，。；：！？、）】》」』”’]/;
      const noSpaceAfter = /[([\{（【《「『“‘]$/;

      const lines = [];
      let cur = '';
      let pendingSpace = false;

      function flush() {
        const trimmed = cur.trim();
        if (trimmed) lines.push(trimmed);
        cur = '';
        pendingSpace = false;
      }

      function appendChunk(chunk) {
        if (!chunk) return;
        if (!cur) {
          cur = chunk;
          pendingSpace = false;
          return;
        }
        if (pendingSpace) {
          cur += ' ' + chunk;
          pendingSpace = false;
        } else if (noSpaceAfter.test(cur) || noSpaceBefore.test(chunk)) {
          cur += chunk;
        } else {
          cur += ' ' + chunk;
        }
      }

      function appendText(raw, preserveNl) {
        if (!raw) return;
        if (preserveNl) {
          const segs = raw.replace(/\r\n?/g, '\n').split('\n');
          for (let i = 0; i < segs.length; i++) {
            if (i > 0) flush();
            appendText(segs[i], false);
          }
          return;
        }
        const leadWs = /^\s/.test(raw);
        const trailWs = /\s$/.test(raw);
        const collapsed = raw.replace(/\s+/g, ' ').trim();
        if (!collapsed) {
          if (cur) pendingSpace = true;
          return;
        }
        if (cur && leadWs) pendingSpace = true;
        appendChunk(collapsed);
        if (trailWs) pendingSpace = true;
      }

      function walk(node, preserveNl) {
        if (node.nodeType === Node.TEXT_NODE) {
          appendText(node.textContent || '', preserveNl);
          return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
        let nextPreserve = preserveNl;
        let blk = false;
        let inlSep = false;
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (skipTags.has(node.tagName)) return;
          if (excludeControls && (
            node.hasAttribute('data-ps-action')
            || node.hasAttribute('data-ps-tab')
            || node.hasAttribute('data-ps-format')
            || node.hasAttribute('data-ps-delivery')
          )) return;
          const cs = window.getComputedStyle(node);
          if (visibleOnly && (node.hidden || cs.display === 'none' || cs.visibility === 'hidden')) return;
          if (node.tagName === 'BR' || node.tagName === 'HR') {
            flush();
            return;
          }
          nextPreserve = (
            cs.whiteSpace === 'pre'
            || cs.whiteSpace === 'pre-wrap'
            || cs.whiteSpace === 'pre-line'
            || cs.whiteSpace === 'break-spaces'
          );
          if (cs.display !== 'contents') {
            blk = blockTags.has(node.tagName) || blockDisplays.has(cs.display);
            if (!blk) {
              inlSep = node.tagName === 'TD' || node.tagName === 'TH' || inlineSepDisplays.has(cs.display);
            }
          }
        }
        if (blk) flush();
        else if (inlSep && cur) pendingSpace = true;
        for (const child of node.childNodes) walk(child, nextPreserve);
        if (blk) flush();
        else if (inlSep && cur) pendingSpace = true;
      }

      walk(host.shadowRoot, false);
      flush();
      return lines.join('\n');
    }"""

    def host_shadow_text(self) -> str:
        """Return block-aware Shadow DOM text (excluding script/style/template)."""
        assert self.page is not None
        return str(self.page.evaluate(self._SHADOW_TEXT_JS, {"excludeControls": False, "visibleOnly": False}))

    def host_shadow_non_button_text(self, *, visible_only: bool = True) -> str:
        """Return block-aware Shadow DOM text excluding buttons, action/tab controls, styles, and hidden subtrees."""
        assert self.page is not None
        return str(self.page.evaluate(self._SHADOW_TEXT_JS, {"excludeControls": True, "visibleOnly": visible_only}))

    def host_locator(self, selector: str):
        assert self.page is not None
        return self.page.locator(f"#pinterest-saver-root >> {selector}")

    def is_panel_open(self) -> bool:
        assert self.page is not None
        loc = self.host_locator('[data-ps-tab="actions"]')
        return loc.count() > 0 and loc.first.is_visible()

    def open_panel(self) -> None:
        self.wait_for_host()
        if not self.is_panel_open():
            self.host_locator('[data-ps-action="toggle-panel"]').first.click()
            self.host_locator('[data-ps-tab="actions"]').first.wait_for(state="visible", timeout=3000)

    def close_panel(self) -> None:
        if self.is_panel_open():
            self.host_locator('[data-ps-action="toggle-panel"]').first.click()

    def select_tab(self, tab: str) -> None:
        self.open_panel()
        self.host_locator(f'[data-ps-tab="{tab}"]').first.click()
        assert self.page is not None
        self.page.wait_for_timeout(50)

    def click_action(self, action: str) -> None:
        self.open_panel()
        self.host_locator(f'[data-ps-action="{action}"]').first.click()

    def set_format(self, fmt: str) -> None:
        assert fmt in ("original", "png", "jpg")
        self.select_tab("actions")
        self.host_locator(f'[data-ps-format="{fmt}"]').first.click()

    def set_delivery(self, mode: str) -> None:
        assert mode in ("sequential", "zip")
        self.select_tab("actions")
        self.host_locator(f'[data-ps-delivery="{mode}"]').first.click()

    def set_language(self, lang: str) -> None:
        assert lang in ("zh-CN", "en")
        self.select_tab("settings")
        self.host_locator(f'[data-ps-lang="{lang}"]').first.click()
        assert self.page is not None
        self.page.wait_for_timeout(50)

    def set_template(self, template: str) -> None:
        self.select_tab("settings")
        inp = self.host_locator('[data-ps-input="template"]').first
        inp.fill(template)
        inp.dispatch_event("input")
        inp.dispatch_event("change")

    _CARD_SELECTOR_JS = (
        '[data-test-id="pinWrapper"], [data-test-id="gated-pin-rep"], .struct-card'
    )
    _HREF_MATCHES_PIN_ID_JS = """
      function hrefMatchesPinId(href, pinId) {
        if (!href || !pinId) return false;
        let path = href;
        try { path = new URL(href, 'https://www.pinterest.com').pathname; } catch {}
        const m = /^\\/pin\\/([^/]+)(?:\\/|$)/.exec(path);
        if (!m) return false;
        let seg = m[1];
        try { seg = decodeURIComponent(seg); } catch {}
        if (seg === pinId) return true;
        if (/^e1_[A-Za-z0-9_-]+$/.test(seg)) return seg === pinId;
        const lastDash = seg.lastIndexOf('--');
        if (lastDash >= 0) {
          const tail = seg.slice(lastDash + 2);
          if (/^\\d+$/.test(tail) || /^e1_[A-Za-z0-9_-]+$/.test(tail)) return tail === pinId;
          const e1Idx = seg.lastIndexOf('--e1_');
          if (e1Idx >= 0) {
            const e1Tail = seg.slice(e1Idx + 2);
            if (/^e1_[A-Za-z0-9_-]+$/.test(e1Tail)) return e1Tail === pinId;
          }
        }
        return false;
      }
      function cardMatchesPinId(card, pinId) {
        if (Array.from(card.querySelectorAll('a[href*="/pin/"]')).some((a) =>
          hrefMatchesPinId(a.getAttribute('href') || '', pinId)
        )) {
          return true;
        }
        return (
          card.getAttribute('data-pin-id') === pinId ||
          card.getAttribute('data-test-pin-id') === pinId ||
          Array.from(card.querySelectorAll('[data-pin-id], [data-test-pin-id]')).some((el) =>
            el.getAttribute('data-pin-id') === pinId || el.getAttribute('data-test-pin-id') === pinId
          )
        );
      }
    """

    def card_locator(self, pin_id: str, index: int = 0):
        assert self.page is not None
        dom_index = self.page.evaluate(
            f"""([pinId, idx, cardSelector]) => {{
              {self._HREF_MATCHES_PIN_ID_JS}
              const all = Array.from(document.querySelectorAll(cardSelector));
              let seen = 0;
              for (let i = 0; i < all.length; i++) {{
                if (cardMatchesPinId(all[i], pinId)) {{
                  if (seen === idx) return i;
                  seen += 1;
                }}
              }}
              return -1;
            }}""",
            [pin_id, index, self._CARD_SELECTOR_JS],
        )
        if dom_index < 0:
            return self.page.locator('[data-ps-e2e-missing-card="true"]')
        return self.page.locator(self._CARD_SELECTOR_JS).nth(dom_index)

    def hover_card(self, pin_id: str, index: int = 0) -> None:
        assert self.page is not None
        card = self.card_locator(pin_id, index=index)
        card.scroll_into_view_if_needed()
        box = card.bounding_box()
        if box:
            self.page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        else:
            card.hover()
        self.page.evaluate(
            "() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
        )

    def card_overlay_state(self, pin_id: str, index: int = 0) -> Dict[str, Any]:
        """Inspect overlay buttons/badges across light DOM, per-card ShadowRoots, and host ShadowRoot."""
        assert self.page is not None
        return self.page.evaluate(
            """([pinId, idx, cardSelector]) => {
"""
            + self._HREF_MATCHES_PIN_ID_JS
            + """
              const cards = Array.from(document.querySelectorAll(cardSelector)).filter((c) =>
                cardMatchesPinId(c, pinId)
              );
              const card = cards[idx] || null;
              // PROJECT.md § 2 permits card overlay controls/badges inside per-card open ShadowRoots
              // while data-ps-pin-id sits on the overlay host; match exact attribute values, exclude
              // detail-page save-detail buttons, and collapse nested same-pinId descendants per host.
              function isOverlayRoot(el) {
                return Boolean(
                  el &&
                    el.nodeType === 1 &&
                    el.getAttribute('data-ps-pin-id') === pinId &&
                    el.getAttribute('data-ps-action') !== 'save-detail'
                );
              }
              function findOverlayRoots(root, out = []) {
                if (!root) return out;
                if (isOverlayRoot(root)) {
                  if (!out.includes(root)) out.push(root);
                  return out;
                }
                if (root.shadowRoot) {
                  findOverlayRoots(root.shadowRoot, out);
                }
                if (root.children) {
                  for (const child of root.children) {
                    findOverlayRoots(child, out);
                  }
                }
                return out;
              }
              function queryAllInOverlay(root, selector, out = [], isEntry = true) {
                if (!root) return out;
                if (!isEntry && root.nodeType === 1) {
                  const nodePinId = root.getAttribute('data-ps-pin-id');
                  if (nodePinId !== null && nodePinId !== pinId) {
                    return out;
                  }
                }
                if (root.matches && root.matches(selector) && !out.includes(root)) {
                  out.push(root);
                }
                if (root.shadowRoot) {
                  queryAllInOverlay(root.shadowRoot, selector, out, false);
                }
                if (root.children) {
                  for (const child of root.children) {
                    queryAllInOverlay(child, selector, out, false);
                  }
                }
                return out;
              }
              function isHiddenWithin(el, boundary) {
                let cur = el;
                while (cur && cur !== boundary) {
                  if (cur.nodeType === 1 && (cur.hidden === true || cur.hasAttribute('hidden'))) {
                    return true;
                  }
                  cur = cur.parentNode || cur.host || null;
                }
                return Boolean(
                  boundary &&
                    boundary.nodeType === 1 &&
                    (boundary.hidden === true || boundary.hasAttribute('hidden'))
                );
              }
              const roots = [];
              if (card) {
                findOverlayRoots(card, roots);
              }
              if (roots.length === 0) {
                const globalRoots = [];
                const host = document.querySelector('#pinterest-saver-root');
                if (host && host.shadowRoot) {
                  findOverlayRoots(host.shadowRoot, globalRoots);
                }
                findOverlayRoots(document, globalRoots);
                if (idx >= 0 && idx < globalRoots.length) {
                  roots.push(globalRoots[idx]);
                }
              }
              let saved = false;
              let partial = false;
              let partialText = '';
              let checked = false;
              let hasSaveBtn = false;
              let hasCheckbox = false;
              for (const container of roots) {
                const checkBadge = (el) => {
                  const b = el.getAttribute('data-ps-badge');
                  if (b === 'saved') saved = true;
                  if (b === 'partial') {
                    partial = true;
                    partialText = (el.textContent || '').trim();
                  }
                };
                for (const badge of queryAllInOverlay(container, '[data-ps-badge]', [])) {
                  if (isHiddenWithin(badge, container)) continue;
                  checkBadge(badge);
                }
                if (queryAllInOverlay(container, '[data-ps-action="save-pin"]', []).length > 0) {
                  hasSaveBtn = true;
                }
                const cb = queryAllInOverlay(container, '[data-ps-action="select-pin"]', [])[0] || null;
                if (cb) {
                  hasCheckbox = true;
                  const aria = cb.getAttribute('aria-checked') || cb.getAttribute('aria-pressed');
                  const dataSel = cb.getAttribute('data-selected') || cb.getAttribute('data-checked');
                  if (cb.checked === true || aria === 'true' || dataSel === 'true' || container.getAttribute('data-selected') === 'true') {
                    checked = true;
                  }
                }
              }
              return {
                cardCount: cards.length,
                overlayCount: roots.length,
                saved,
                partial,
                partialText,
                checked,
                hasSaveBtn,
                hasCheckbox,
              };
            }""",
            [pin_id, index, self._CARD_SELECTOR_JS],
        )

    def _click_card_action(self, pin_id: str, action: str, index: int = 0) -> None:
        assert self.page is not None
        self.hover_card(pin_id, index=index)
        handle = self.page.evaluate_handle(
            f"""([pinId, action, idx, cardSelector]) => {{
              {self._HREF_MATCHES_PIN_ID_JS}
              const cards = Array.from(document.querySelectorAll(cardSelector)).filter((c) =>
                cardMatchesPinId(c, pinId)
              );
              const card = cards[idx];
              function hasMatchingAncestorPin(el, boundary) {{
                let cur = el;
                while (cur && cur !== boundary) {{
                  if (cur.nodeType === 1 && cur.getAttribute('data-ps-pin-id') === pinId) {{
                    return true;
                  }}
                  cur = cur.parentNode || cur.host || null;
                }}
                return Boolean(boundary && boundary.nodeType === 1 && boundary.getAttribute('data-ps-pin-id') === pinId);
              }}
              function findAllBtns(root, out, boundary) {{
                if (!root) return out;
                const nodes = root.querySelectorAll ? Array.from(root.querySelectorAll('[data-ps-action]')) : [];
                for (const el of nodes) {{
                  if (
                    el.getAttribute('data-ps-action') === action &&
                    (el.getAttribute('data-ps-pin-id') === pinId || hasMatchingAncestorPin(el, boundary)) &&
                    !out.includes(el)
                  ) {{
                    out.push(el);
                  }}
                }}
                const allEls = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
                for (const el of allEls) {{
                  if (el.shadowRoot) findAllBtns(el.shadowRoot, out, boundary);
                }}
                return out;
              }}
              let btn = findAllBtns(card, [], card)[0] || null;
              if (!btn && card) {{
                for (const el of card.querySelectorAll('*')) {{
                  if (el.shadowRoot) {{
                    const inner = Array.from(el.shadowRoot.querySelectorAll('[data-ps-action]')).find(
                      (node) => node.getAttribute('data-ps-action') === action
                    );
                    if (inner) {{ btn = inner; break; }}
                  }}
                }}
                if (!btn) {{
                  btn = Array.from(card.querySelectorAll('[data-ps-action]')).find(
                    (node) => node.getAttribute('data-ps-action') === action
                  ) || null;
                }}
              }}
              if (!btn) {{
                const host = document.querySelector('#pinterest-saver-root');
                const globalBtns = findAllBtns(host && host.shadowRoot, [], host && host.shadowRoot);
                if (globalBtns.length === 0) findAllBtns(document, globalBtns, document);
                btn = globalBtns[idx] || null;
              }}
              return btn;
            }}""",
            [pin_id, action, index, self._CARD_SELECTOR_JS],
        )
        try:
            elem = handle.as_element()
            if elem is None:
                raise AssertionError(
                    f"Could not find [data-ps-action={action!r}] for pin {pin_id!r}"
                )
            # Use real Playwright click() so CSS pointer-events / z-index occlusion bugs are caught
            elem.click(timeout=3000)
        finally:
            handle.dispose()

    def save_card(self, pin_id: str, index: int = 0) -> None:
        self._click_card_action(pin_id, "save-pin", index=index)

    def select_card(self, pin_id: str, index: int = 0) -> None:
        self._click_card_action(pin_id, "select-pin", index=index)

    def find_detail_button_info(self, timeout_ms: int = 4000) -> Dict[str, Any]:
        assert self.page is not None
        self.page.wait_for_function(
            """() => {
              function find(root) {
                if (!root) return null;
                const hit = root.querySelector('[data-ps-action="save-detail"]');
                if (hit) return hit;
                for (const el of root.querySelectorAll('*')) {
                  if (el.shadowRoot) {
                    const inner = find(el.shadowRoot);
                    if (inner) return inner;
                  }
                }
                return null;
              }
              return Boolean(find(document));
            }""",
            timeout=timeout_ms,
        )
        return self.page.evaluate(
            """() => {
              function find(root) {
                if (!root) return null;
                const hit = root.querySelector('[data-ps-action="save-detail"]');
                if (hit) return hit;
                for (const el of root.querySelectorAll('*')) {
                  if (el.shadowRoot) {
                    const inner = find(el.shadowRoot);
                    if (inner) return inner;
                  }
                }
                return null;
              }
              const btn = find(document);
              const root = btn ? btn.getRootNode() : null;
              const badge = root && root.querySelector ? root.querySelector('[data-ps-badge]') : null;
              return {
                pinId: btn ? (btn.getAttribute('data-ps-pin-id') || '') : '',
                text: btn ? (btn.textContent || '').trim() : '',
                ariaLabel: btn ? (btn.getAttribute('aria-label') || '') : '',
                badge: badge ? (badge.getAttribute('data-ps-badge') || '') : (btn ? (btn.getAttribute('data-ps-badge') || '') : ''),
                badgeText: badge ? (badge.textContent || '').trim() : '',
                count: (() => {
                  let n = 0;
                  function countAll(r) {
                    if (!r) return;
                    n += r.querySelectorAll('[data-ps-action="save-detail"]').length;
                    r.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) countAll(el.shadowRoot); });
                  }
                  countAll(document);
                  return n;
                })(),
              };
            }"""
        )

    def click_save_detail(self, timeout_ms: int = 4000) -> None:
        self.find_detail_button_info(timeout_ms=timeout_ms)
        assert self.page is not None
        ok = self.page.evaluate(
            """() => {
              function find(root) {
                if (!root) return null;
                const hit = root.querySelector('[data-ps-action="save-detail"]');
                if (hit) return hit;
                for (const el of root.querySelectorAll('*')) {
                  if (el.shadowRoot) {
                    const inner = find(el.shadowRoot);
                    if (inner) return inner;
                  }
                }
                return null;
              }
              const btn = find(document);
              if (!btn) return false;
              btn.click();
              return true;
            }"""
        )
        if not ok:
            raise AssertionError("Detail save button [data-ps-action='save-detail'] not found")

    def get_toasts(self) -> List[Dict[str, str]]:
        assert self.page is not None
        return self.page.evaluate(
            """() => {
              const host = document.querySelector('#pinterest-saver-root');
              if (!host || !host.shadowRoot) return [];
              return Array.from(host.shadowRoot.querySelectorAll('[data-ps-toast]')).map((el) => ({
                kind: el.getAttribute('data-ps-toast') || '',
                text: (el.textContent || '').trim(),
              }));
            }"""
        )

    def click_toast_copy(self) -> bool:
        assert self.page is not None
        return bool(
            self.page.evaluate(
                """() => {
                  const host = document.querySelector('#pinterest-saver-root');
                  if (!host || !host.shadowRoot) return false;
                  const toasts = host.shadowRoot.querySelectorAll('[data-ps-toast]');
                  for (const toast of toasts) {
                    const explicit = toast.querySelector('[data-ps-action="copy-url"]');
                    if (explicit) { explicit.click(); return true; }
                    for (const btn of toast.querySelectorAll('button')) {
                      if (/复制|Copy/i.test(btn.textContent || btn.getAttribute('aria-label') || '')) {
                        btn.click();
                        return true;
                      }
                    }
                  }
                  return false;
                }"""
            )
        )

    def clear_history(self, confirm: bool = True) -> bool:
        """Click Clear History handling BOTH native dialog and Shadow DOM confirmation."""
        assert self.page is not None
        self.select_tab("settings")
        dialog_fired = {"yes": False}

        def _handle_dialog(dlg: Any) -> None:
            dialog_fired["yes"] = True
            if confirm:
                dlg.accept()
            else:
                dlg.dismiss()

        self.page.once("dialog", _handle_dialog)
        try:
            self.host_locator('[data-ps-action="clear-history"]').first.click()
            self.page.wait_for_timeout(250)
        finally:
            if not dialog_fired["yes"]:
                self.page.remove_listener("dialog", _handle_dialog)
        if dialog_fired["yes"]:
            return True

        # Fallback: Shadow DOM confirmation modal / two-step button (visible only, no clear-select/clear-log)
        return bool(
            self.page.evaluate(
                """(shouldConfirm) => {
                  const host = document.querySelector('#pinterest-saver-root');
                  if (!host || !host.shadowRoot) return false;
                  const root = host.shadowRoot;
                  const excluded = new Set(['clear-history', 'clear-select', 'clear-log']);
                  const isVisible = (el) => {
                    const r = el.getBoundingClientRect();
                    if (r.width <= 0 || r.height <= 0) return false;
                    const cs = window.getComputedStyle(el);
                    return cs.display !== 'none' && cs.visibility !== 'hidden';
                  };
                  const btns = Array.from(root.querySelectorAll('button')).filter(
                    (b) => !excluded.has(b.getAttribute('data-ps-action') || '') && isVisible(b)
                  );
                  if (shouldConfirm) {
                    const explicit = root.querySelector('[data-ps-action="confirm-clear-history"]');
                    if (explicit && isVisible(explicit)) { explicit.click(); return true; }
                    const strong = btns.find((b) => /确认|确定|Confirm/i.test(b.textContent || ''));
                    if (strong) { strong.click(); return true; }
                    const fallback = btns.find((b) => /清空|Clear/i.test(b.textContent || ''));
                    if (fallback) { fallback.click(); return true; }
                  } else {
                    const explicit = root.querySelector('[data-ps-action="cancel-clear-history"]');
                    if (explicit && isVisible(explicit)) { explicit.click(); return true; }
                    const match = btns.find((b) => /取消|Cancel/i.test(b.textContent || ''));
                    if (match) { match.click(); return true; }
                  }
                  return false;
                }""",
                confirm,
            )
        )

    def import_history(self, json_text: str, mode: str = "merge") -> None:
        """Import history JSON handling either ``<input type=file>`` or file chooser button."""
        assert self.page is not None
        assert mode in ("merge", "replace")
        self.select_tab("settings")

        # Try setting import mode control if already present in Settings
        self._select_import_mode_if_present(mode)

        with tempfile.NamedTemporaryFile(
            "w", suffix=".json", encoding="utf-8", delete=False
        ) as tmp:
            tmp.write(json_text)
            tmp_path = Path(tmp.name)

        try:
            imp = self.host_locator('[data-ps-action="import-history"]').first
            tag = imp.evaluate("(el) => (el.tagName || '').toLowerCase() + ':' + (el.type || '')")
            if tag == "input:file":
                imp.set_input_files(str(tmp_path))
            else:
                try:
                    with self.page.expect_file_chooser(timeout=1500) as fc_info:
                        imp.click()
                    fc_info.value.set_files(str(tmp_path))
                except Exception:
                    file_inp = self.host_locator('input[type="file"]').first
                    file_inp.set_input_files(str(tmp_path))
            self.page.wait_for_timeout(150)
            # In case merge/replace mode picker appears in a post-file modal
            self._select_import_mode_if_present(mode, click_confirm=True)
            self.page.wait_for_timeout(150)
        finally:
            tmp_path.unlink(missing_ok=True)

    def _select_import_mode_if_present(self, mode: str, click_confirm: bool = False) -> None:
        assert self.page is not None
        self.page.evaluate(
            """([mode, clickConfirm]) => {
              const host = document.querySelector('#pinterest-saver-root');
              if (!host || !host.shadowRoot) return;
              const root = host.shadowRoot;
              const explicit = root.querySelector(`[data-ps-import-mode="${mode}"]`);
              if (explicit) { explicit.click(); return; }
              const re = mode === 'merge' ? /合并|merge/i : /替换|覆盖|replace/i;
              const sel = root.querySelector('select[data-ps-input="import-mode"], select[data-ps-import-mode]');
              if (sel) {
                for (const opt of sel.options) {
                  if (re.test(opt.value) || re.test(opt.textContent || '')) {
                    sel.value = opt.value;
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                    return;
                  }
                }
              }
              for (const inp of root.querySelectorAll('input[type="radio"]')) {
                const label = (inp.closest('label') && inp.closest('label').textContent) || inp.value || '';
                if (re.test(label)) {
                  inp.click();
                  inp.dispatchEvent(new Event('change', { bubbles: true }));
                  return;
                }
              }
              if (clickConfirm) {
                for (const btn of root.querySelectorAll('button')) {
                  if (re.test(btn.textContent || '')) {
                    btn.click();
                    return;
                  }
                }
              }
            }""",
            [mode, click_confirm],
        )

    def get_menu_commands(self) -> List[Dict[str, Any]]:
        assert self.page is not None
        return list(self.page.evaluate("() => window.__psE2E ? window.__psE2E.getMenuCommands() : []"))

    def invoke_menu_command(self, id_or_regex: Any) -> str:
        """Invoke a GM menu command by exact ID, ``{"index": n}``, or regex caption."""
        assert self.page is not None
        name = str(
            self.page.evaluate(
                "(arg) => window.__psE2E.invokeMenuCommand(arg)", id_or_regex
            )
        )
        self.flush()
        return name

    def emit_urlchange(self, url: Optional[str] = None) -> None:
        assert self.page is not None
        self.page.evaluate("(u) => window.__psE2E.emitUrlChange(u)", url)
        self.page.wait_for_timeout(120)

    def check_xhr_timeout_invariants(self) -> None:
        """Assert Chrome MV3 TM 5.x timeout quirk: no fetch/anonymous/redirect with timeout."""
        for rec in self.gm.xhr_log:
            if float(rec.get("timeout") or 0) > 0:
                if rec.get("fetch") is True:
                    raise AssertionError(
                        f"GM_xmlhttpRequest with timeout={rec['timeout']} sets fetch:true on {rec['url']}"
                    )
                if rec.get("anonymous") is True:
                    raise AssertionError(
                        f"GM_xmlhttpRequest with timeout={rec['timeout']} sets anonymous:true on {rec['url']}"
                    )
                if rec.get("hasRedirect") and rec.get("redirect") is not None:
                    raise AssertionError(
                        f"GM_xmlhttpRequest with timeout={rec['timeout']} sets redirect={rec['redirect']!r} on {rec['url']}"
                    )

    def check_download_invariants(self) -> None:
        """Assert GM_download avoids unsafe headers and uses safe conflictAction."""
        forbidden = {"referer", "user-agent"}
        for dl in self.gm.gm_downloads:
            hdrs = {k.lower() for k in (dl.get("headers") or {}).keys()}
            bad = hdrs & forbidden
            if bad:
                raise AssertionError(f"GM_download sends unsafe headers {sorted(bad)} on {dl.get('name')!r}")
            ca = dl.get("conflictAction")
            if ca == "overwrite":
                raise AssertionError(f"GM_download uses unsafe conflictAction='overwrite' on {dl.get('name')!r}")

    def assert_zero_leaks(self) -> None:
        if self.routes.unmocked_requests:
            raise AssertionError(f"Unmocked/external requests leaked: {self.routes.unmocked_requests}")

    def assert_no_page_errors(self) -> None:
        if self.page_errors:
            raise AssertionError(f"Uncaught pageerror(s): {self.page_errors}")

    def assert_no_bridge_errors(self) -> None:
        if self.gm.bridge_errors:
            raise AssertionError(f"GM bridge error(s): {self.gm.bridge_errors}")


# ── Configured artifact path (set by run_e2e.py) ─────────────────────────────

import os
import unittest

_DEFAULT_USERSCRIPT_PATH = Path(__file__).resolve().parents[2] / "dist" / "pinterest-saver.user.js"
_USERSCRIPT_PATH: Path = Path(os.environ.get("PS_E2E_USERSCRIPT", str(_DEFAULT_USERSCRIPT_PATH)))


def set_userscript_path(path: Path) -> None:
    global _USERSCRIPT_PATH
    _USERSCRIPT_PATH = Path(path).resolve()


def get_userscript_path() -> Path:
    return _USERSCRIPT_PATH


def get_userscript_text() -> str:
    return require_userscript(_USERSCRIPT_PATH)


class E2ETestCase(unittest.TestCase):
    """Base ``unittest.TestCase`` managing isolated Playwright E2E sessions."""

    def setUp(self) -> None:
        super().setUp()
        self._sessions: List[E2ESession] = []

    def make_session(
        self,
        userscript_text: Optional[str] = None,
        *,
        use_artifact: bool = True,
        download_mode: str = "browser",
        csp_mode: str = "default",
        respect_matches: bool = True,
        enforce_connect: bool = True,
        initial_storage: Optional[Dict[str, Any]] = None,
        failure_rules: Optional[List[DownloadFailureRule]] = None,
        check_leaks_on_teardown: bool = True,
    ) -> E2ESession:
        script = userscript_text if userscript_text is not None else (
            get_userscript_text() if use_artifact else None
        )
        sess = E2ESession(
            script,
            download_mode=download_mode,
            csp_mode=csp_mode,
            respect_matches=respect_matches,
            enforce_connect=enforce_connect,
            initial_storage=initial_storage,
            failure_rules=failure_rules,
        )
        sess._check_leaks_on_teardown = check_leaks_on_teardown  # type: ignore[attr-defined]
        self._sessions.append(sess)
        return sess

    def tearDown(self) -> None:
        leak_errors: List[str] = []
        for sess in reversed(self._sessions):
            try:
                if getattr(sess, "_check_leaks_on_teardown", True):
                    if sess.routes.unmocked_requests:
                        leak_errors.append(str(sess.routes.unmocked_requests))
            finally:
                sess.close()
        self._sessions.clear()
        super().tearDown()
        if leak_errors:
            self.fail(f"Unmocked/external requests leaked during test: {leak_errors}")


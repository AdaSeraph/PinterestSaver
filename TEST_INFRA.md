# PinterestSaver E2E Test Infrastructure (`tests/e2e/`)

Opaque-box end-to-end verification suite targeting the built Tampermonkey artifact `dist/pinterest-saver.user.js`. Imports **zero** modules from `src/`, commits **zero** binary fixtures, and blocks **zero-leak** external network traffic via an offline route kill switch.

---

## 1. Runtime Stack (Zero Extra Installs)

| Component | Version / Path |
|---|---|
| Python | `3.12.16` stdlib (`unittest`, `zipfile`, `ast`, `struct`, `base64`) |
| Playwright | `1.65.2` (`/opt/ms-playwright/chromium-1255`, headless Chromium) |
| Pillow | `13.0.0` (`JPEG`, `PNG`, `GIF`, `WEBP`, `AVIF`) |
| `pytest` | Not used / not required |

---

## 2. CLI Runner Usage (`tests/e2e/run_e2e.py`)

Runs from any working directory (`sys.path` is anchored to `tests/e2e/`).

```bash
# List all 99 tests (12 self-checks + 87 Tier 1–4) with F-* tags (no Chromium, no dist/)
python3 tests/e2e/run_e2e.py --list

# Pre-M5 harness self-checks (12 tests; no dist/ required)
python3 tests/e2e/run_e2e.py --self-test -v

# Run full opaque-box suite against built userscript
python3 tests/e2e/run_e2e.py --tier all --userscript dist/pinterest-saver.user.js -v

# Run a single tier with fail-fast
python3 tests/e2e/run_e2e.py --tier 1 --fail-fast -v
python3 tests/e2e/run_e2e.py --tier 2 -v
python3 tests/e2e/run_e2e.py --tier 3 -v
python3 tests/e2e/run_e2e.py --tier 4 -v
```

### Exit Codes

| Code | Meaning |
|---:|---|
| `0` | All executed tests passed (`testsRun > 0`, zero failures, zero errors, zero unexpected skips) |
| `1` | Test failure, error, unexpected skip, or zero tests collected |
| `2` | Missing/empty `--userscript` artifact when running Tiers `1`–`4` or `all`, or conflicting `--self-test` + `--tier` flags |

---

## 3. Architecture

### Two-Channel Tampermonkey 5.x Runtime Shim (`gm_shim.py`)

1. **Page / Same-Origin Network (`pinterest_routes.py` + `page.route('**/*')`)**:
   - Serves mock Pinterest HTML pages (`pages.py`), `/736x/`–`/236x/` preview thumbnails, and same-origin `/resource/*` JSON endpoints.
   - **Zero-leak kill switch**: any `http://` or `https://` request outside `MOCK_HOSTS` calls `route.abort()` and appends to `routes.unmocked_requests`; every `E2ETestCase.tearDown()` fails if `unmocked_requests` is non-empty.
   - Unknown paths under known mock hosts (`i.pinimg.com`, etc.) return HTTP `404` so extension probing (`.jpg` → `404` → `.png` → `200`) works naturally without false leak alarms.
   - `/favicon.ico` returns `204 No Content`.

2. **Userscript Privilege Bridge (`page.expose_function()` + `add_init_script()`)**:
   - Executes at true `@run-at document-start` (`readyState === 'loading'`) before the userscript.
   - **`GM_xmlhttpRequest`**: routed strictly through Python `expose_function` (never `fetch()` + `page.route()`), bypassing page CSP (`default-src 'none'` / `connect-src 'self'`) and CORS, preserving forbidden headers (`X-Requested-With`, `X-CSRFToken`, `X-Pinterest-PWS-Handler`), avoiding pollution of the userscript's passive `fetch`/`XHR` interceptor, enforcing simulated `@connect` (`pinimg.com`, `*.pinimg.com`, `self`) on both initial requests and every redirect hop, decoding RFC 2397 `data:` URLs (MIME params, case-insensitive `;base64` with `validate=True` after whitespace stripping, strict percent-encoding and UTF-8 validation), and delaying completion via JS `setTimeout(delayMs)` (zero `time.sleep()` in Python) with real `timeoutTimer` and `{ abort() }` suppression. Records `fetch`, `anonymous`, `redirect`, `timeout`, `startedAt`, `completedAt`, and peak concurrency.
   - **`GM_download` + `<a download>` Fallback**: accepts both `(url, name)` and `(details)` signatures and all 4 TM input types (`Blob`/`File`, `blob:` URL via wrapped `URL.createObjectURL` registry, RFC 2397 `data:` URL with malformed-`%` error reporting, `https:` URL logged under `channel: "gm_download"` with `@connect` enforcement on initial URL and redirect hops, failing closed when `page_url=""`). Allocates monotonic session-global download IDs in Python paired with per-document `docNavId` abort guards, checks `downloadMode == "disabled"` before `_clientError`, re-checks `abort()` after `onprogress` and before `onload`, supports injectable `onerror` rules (`not_whitelisted`, `not_enabled`, `not_supported`, `not_succeeded`), unknown `blob:` error logging, and `GM_info.downloadMode` (`browser` | `native` | `disabled`). Wraps `URL.revokeObjectURL` and `HTMLAnchorElement.prototype.click` to record fallback bytes and `revokeDelayMs = revokedAt - dispatchedAt` (`T1-32` polls up to `timeout_ms=65000` with no unfrozen upper bound) while preserving real Playwright download events.
   - **`GM_getValue` / `GM_setValue` / `GM_deleteValue` / `GM_listValues`**: synchronous JSON-validated deep-cloned JS in-memory map mirrored asynchronously to Python (never pollutes `localStorage` or `sessionStorage`; serialization runs before mutating `store` so circular/non-JSON values never poison state). `E2ESession.reload()` flushes the mirror and opens a clean page seeded from Python's latest snapshot. Bridge promise rejections (including anchor `data:` decode failures) flow through an awaited `reportBridgeError()` helper into `state.bridge_errors` / `getBridgeErrors()` before `flush()` resolves.
   - **`GM_registerMenuCommand` / `GM_unregisterMenuCommand`**: incrementing IDs, active registry, `unregisterLog`, string `accessKey` and `{id, title, autoClose}` options, plus strict `invokeMenuCommand()` (exact ID, integer `{"index": n}`, or regex caption; never falls back to positional indexing for unregistered/missing numeric IDs) and `invokeMenuCommandByIndex(n)` (`Number.isInteger` validated).
   - **`GM_setClipboard`**, **`unsafeWindow`**, **`GM_info`**, and **`window.onurlchange`** (both property assignment and `window.addEventListener('urlchange', (e) => e.url)` with `lastUrl` deduplication across `pushState`/`replaceState`/`popstate`/`hashchange`).

### Strict CSP Modes
- Default mock pages omit CSP so Shadow DOM inline `<style>` renders cleanly.
- `csp_mode="strict_api_only"` serves `default-src 'self'; connect-src 'self'; img-src 'self' https://i.pinimg.com; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'` on `/pin/100000000000000007/` (used by `T3-11`).
- `/__e2e_csp_none__/` serves `default-src 'none'` exclusively for self-check `SC-03`.

---

## 4. In-Memory Media Fixtures (`media_fixtures.py`)

Deterministic 32-hex hashes sharded as `aa/bb/cc/<32hex>` with disjoint SHA-256 digests between originals and thumbnails:

- **Images**: `jpg_orig` (`160×120`, q=92), `jpg_exif6` (`120×80` top red/bottom blue, EXIF tag `274=6` → `80×120` rotated), `png_opaque` (`180×100`), `png_diff_hash` (`190×110`), `png_alpha` (`100×100` RGBA transparent border), `webp_static` (RGB lossless `VP8L`), `webp_static_rgba` (RGBA lossless `VP8L`, transparent border, `byte[20]=0x2f`), `webp_anim` (2-frame lossless `VP8X` `byte[20]=0x02`, `ANIM`, `ANMF`, `120ms`), `gif_anim` (3-frame `GIF89a`, `100ms`), `avif_static` (`96×64`), carousel slides `slide_1`/`slide_2`/`slide_3`.
- **Thumbnails (forbidden fallbacks)**: `thumb_1200`, `thumb_736`, `thumb_564`, `thumb_474`, `thumb_236` (`40×30` distinct grays with marker pixels).
- **Video / HLS**: pure-Python ISO BMFF containers (`ftyp` + `moov`/`mvhd` + unique `free` tag) for `mp4_480p`, `mp4_720p`, `mp4_1080p`, `mp4_gif_loop`; UTF-8 `#EXTM3U` playlist `hls_m3u8`.
- **Error traps**: `err_xml_denied`, `err_html_200`, `err_json_200`, `err_corrupt`, `err_empty`.
- **WebP helpers**:
  - `is_animated_webp(raw)` checks `raw[12:16] == b'VP8X'` **before** `raw[20] & 0x02` (plus `ANIM`/`ANMF` chunk walk) to avoid the static `VP8L` `0x2f` byte-20 false positive.
  - `get_webp_anmf_duration_ms(raw)` reads the 3-byte LE duration directly from the `ANMF` chunk payload at `offset + 8 + 12` (working around Pillow 13.0.0 returning `info['duration'] is None`).

---

## 5. File Inventory (`tests/e2e/`)

| File | Tests | Requires `dist/` | Purpose |
|---|---:|:---:|---|
| `run_e2e.py` | — | Only for Tiers 1–4 | Standalone CLI entry point |
| `media_fixtures.py` | — | No | Deterministic media & error payload generator + WebP/ZIP helpers |
| `gm_shim.py` | — | No | Tampermonkey 5.x two-channel runtime shim |
| `pinterest_routes.py` | — | No | Offline route table, dynamic controls, header audit, kill switch |
| `pages.py` | — | No | Mock Pinterest HTML builders & canonical IDs |
| `harness.py` | — | No | Browser pool, header audit, media verifiers, Shadow DOM helpers, `E2ETestCase` |
| `test_self_check.py` | **12** | No | Pre-M5 harness & hardening self-checks (`SC-01`–`SC-12`, incl. cross-nav download IDs/`navId`, awaited `bridge_errors`, `onprogress` abort, empty `page_url` `@connect`, invalid ports/IPv6/control-char URLs, `data:` parity, CSP dedup, MP4/ZIP/WebP bounds, `%37%33%36x`, slashless `/get?`, recipe dims) |
| `test_tier1_features.py` | **46** | Yes | Full feature matrix (`T1-01`–`T1-42`, split `11a/b`, `14a/b`, `15a/b`, `35a/b`) |
| `test_tier2_boundaries.py` | **22** | Yes | Boundaries, sanitization, errors, hotkeys, guards (`T2-01`–`T2-22`) |
| `test_tier3_combinations.py` | **12** | Yes | Pairwise cross-feature interactions (`T3-01`–`T3-12`) |
| `test_tier4_scenarios.py` | **7** | Yes | Multi-step real-world journeys (`T4-01`–`T4-07`) |
| **Total** | **99** | | **87 Tiers 1–4 + 12 Self-Checks** |

---

## 6. Feature Traceability (`F-01`–`F-42`)

| Feature | Tier 1 | Tier 2 | Tier 3 | Tier 4 |
|---|---|---|---|---|
| F-01 Card hover save | T1-01 | — | — | — |
| F-02 Detail fixed save | T1-02 | — | T3-07 | T4-03 |
| F-03 Batch multi-select | T1-03 | — | — | — |
| F-04 Selection helpers | T1-04 | — | T3-10 | T4-05 |
| F-05 One-click batch | T1-05 | T2-20 | T3-03 | T4-01 |
| F-06 Strictly 3 formats | T1-06 | — | — | T4-02 |
| F-07 Native transcode / EXIF / alpha | T1-07 | T2-13 | T3-01, T3-02, T3-12 | T4-02 |
| F-08 Animated preservation | T1-08 | T2-12 | T3-01, T3-02 | T4-02 |
| F-09 Video protection | T1-09 | — | T3-01 | — |
| F-10 Strict `originals/` validator | T1-10 | T2-07, T2-08 | — | — |
| F-11 Probe waterfall / zero double-fetch | T1-11a, T1-11b | T2-03, T2-04, T2-05 | T3-11 | T4-01 |
| F-12 Hard strict error & skip | T1-12 | T2-03..T2-06 | T3-08 | T4-01, T4-04 |
| F-13 Static formats / AVIF / magic bytes | T1-13 | — | — | — |
| F-14 GIF & video-GIF loop | T1-14a, T1-14b | — | — | T4-03 |
| F-15 Carousel multi-image | T1-15a, T1-15b | T2-09, T2-10 | T3-02 | T4-01 |
| F-16 Story / Idea Pins | T1-16 | T2-11 | — | T4-07 |
| F-17 Video MP4 picker | T1-17 | — | — | T4-03 |
| F-18 HLS-only notice & copy | T1-18 | — | T3-10 | T4-03 |
| F-19 Sequential concurrency & pacing | T1-19 | — | T3-06 | T4-04 |
| F-20 `fflate` STORE ZIP | T1-20 | T2-16, T2-17 | T3-01, T3-02, T3-10 | T4-01 |
| F-21 Delivery mode switcher | T1-21 | — | T3-04 | — |
| F-22 Filename template engine | T1-22 | T2-01, T2-02 | T3-12 | — |
| F-23 Presets / preview / notice | T1-23 | — | T3-01, T3-06, T3-12 | T4-01, T4-05 |
| F-24 Per-media dedup store | T1-24 | T2-09 | T3-03, T3-05, T3-09 | T4-01, T4-02, T4-07 |
| F-25 Saved badge & skip toggle | T1-25 | — | T3-03, T3-07, T3-09 | T4-04 |
| F-26 History export/clear/import | T1-26 | T2-14, T2-15 | T3-09 | T4-04 |
| F-27 Collapsible floating ball | T1-27 | — | — | — |
| F-28 Queue & error log controls | T1-28 | — | T3-08 | T4-04 |
| F-29 Toast notifications | T1-29 | — | — | T4-03 |
| F-30 Tampermonkey menu sync | T1-30 | — | T3-04 | — |
| F-31 Hover `S` hotkey | T1-31 | T2-18 | T3-05 | T4-02, T4-03 |
| F-32 Resilient downloader & fallback | T1-32 | T2-19, T2-22 | T3-06 | T4-05 |
| F-33 Single Vite 7 bundle | T1-33 | — | — | — |
| F-34 Unit + E2E suites | T1-34 | — | — | — |
| F-35 45-domain `@match` & guards | T1-35a, T1-35b | T2-21 | — | T4-06 |
| F-36 Typed i18n (`zh-CN` / `en`) | T1-36 | — | T3-04, T3-12 | T4-01 |
| F-37 Passive JSON interception | T1-37 | — | T3-05 | T4-06 |
| F-38 Obfuscated `e1_` Pin IDs | T1-38 | — | T3-05 | T4-05 |
| F-39 Same-origin `PinResource` API | T1-39 | T2-22 | T3-11 | — |
| F-40 Board `"More Ideas"` exclusion | T1-40 | — | T3-04 | T4-01 |
| F-41 Gated/structural DOM fallback | T1-41 | — | T3-10 | T4-07 |
| F-42 Soft-404 & `window.onurlchange` | T1-42 | T2-20 | T3-07 | T4-03 |

---

## 7. `PROJECT.md § 2` Locator Resilience Notes

- **Open Shadow DOM piercing**: `#pinterest-saver-root >> ...` pierces the host root natively; card overlay helpers scan light DOM `[data-ps-pin-id]`, per-card `.shadowRoot`, and `#pinterest-saver-root.shadowRoot [data-ps-pin-id]`. Notice/status assertions use `host_shadow_non_button_text(visible_only=True)` (skipping `<button>`, form controls, `[data-ps-action]`/`[data-ps-tab]`/`[data-ps-format]`/`[data-ps-delivery]`, styles, and hidden subtrees) so static button/tab labels can never self-match.
- **Hover `S` hotkey**: `hover_card()` moves the real pointer to the card center and waits two `requestAnimationFrame` ticks before pressing `s`.
- **Clear History confirmation**: attaches `page.once('dialog', ...)` inside `try/finally` (removing the listener if no native dialog fired so Shadow DOM modals never leak stale handlers), then falls back within 250ms to visible Shadow DOM `[data-ps-action="confirm-clear-history"]` / `[data-ps-action="cancel-clear-history"]` or visible bilingual confirm/cancel buttons (excluding `clear-history`, `clear-select`, and `clear-log`; preferring `/确认|确定|Confirm/i` over `/清空|Clear/i`).
- **Import History**: handles `<input type="file">` directly via `set_input_files()` or button click via `expect_file_chooser()`, and selects `merge`/`replace` via `[data-ps-import-mode]`, `select[data-ps-input="import-mode"]`/`select[data-ps-import-mode]`, radio label, or modal confirm button.
- **`partial` badge**: checks `[data-ps-badge="partial"]` plus CJK-safe regex `(?<!\d){k}\s*/\s*{n}(?!\d)` (polled via `wait_until()`).
- **Toast Copy button**: searches inside `[data-ps-toast]` for `[data-ps-action="copy-url"]` then button matching `/复制|Copy/i`.
- **GM Menu labels**: checks uniqueness, non-empty diff on state changes, and `unregisterLog`; invokes semantically via bilingual regex.
- **Detail button mount**: searches `#pinterest-saver-root.shadowRoot`, any other `.shadowRoot`, and light DOM for `[data-ps-action="save-detail"]`.
- **Card action hit-testing**: `_click_card_action()` resolves the target button element handle and calls real Playwright `elem.click(timeout=3000)` to catch CSS `pointer-events` / z-index occlusion bugs.
- **Excluded hosts & fail-closed header parsing**: header `@exclude-match` covers the 5 `.com` subdomains (`respect_matches=True`, rejecting leading UTF-8 BOM or missing header block), while `respect_matches=False` verifies the runtime hostname-prefix guard on non-`.com` TLDs. `ALLOWED_GRANTS` / `REQUIRED_GRANTS` match the exact 9 grants in `PROJECT.md § 3` (`GM_deleteValue` and `GM_listValues` excluded from the grant allowlist, though the shim keeps both helpers for optional calls).

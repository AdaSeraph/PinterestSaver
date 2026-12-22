"""Tier 1 opaque-box E2E tests covering all 42 features (F-01 through F-42)."""

from __future__ import annotations

import ast
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote

from gm_shim import DownloadFailureRule
from harness import (
    ALLOWED_GRANTS,
    CANCELLED_STATUS_RE,
    EXPECTED_45_MATCHES,
    EXPECTED_CONNECTS,
    EXPECTED_EXCLUDES,
    REQUIRED_GRANTS,
    E2ETestCase,
    assert_no_thumbnail_bytes,
    decode_download_bytes,
    diff_added_text,
    diff_has_fail_status,
    diff_has_strict_originals_error,
    e2e_meta,
    get_userscript_path,
    get_userscript_text,
    has_batch_count,
    has_subfolder_notice,
    is_trap_xhr_url,
    parse_userscript_header,
    verify_animated_gif,
    verify_animated_webp,
    verify_image_bytes,
    verify_mp4_bytes,
    verify_zip_bytes,
)
from media_fixtures import get_fixtures, sha256_hex
import pages


E2E_DIR = Path(__file__).resolve().parent


def _insert_synthetic_record(data, pin_id: str):
    synthetic = {
        "pinId": pin_id,
        "savedAt": 1700000000000,
        "totalMedia": 1,
        "savedMediaKeys": ["0"],
    }

    def _walk_container(obj):
        if isinstance(obj, dict):
            # Flat map keyed by pin ID
            if pages.PIN_BOARD_JPG in obj:
                obj[pin_id] = synthetic
                return True
            for key in ("records", "pins", "items", "entries", "history", "data"):
                if key in obj:
                    if _walk_container(obj[key]):
                        return True
        elif isinstance(obj, list):
            for el in obj:
                if isinstance(el, dict) and str(el.get("pinId") or el.get("id") or "") == pages.PIN_BOARD_JPG:
                    obj.append(synthetic)
                    return True
        return False

    if not _walk_container(data):
        raise AssertionError(
            f"Could not locate exported history record container containing {pages.PIN_BOARD_JPG}: {data!r}"
        )
    return data


_URL_AUTHORITY_RE = re.compile(
    r"(?:https?:\\?/\\?/|(?:(?<=[\"'`])\\\/\\\/)|//)((?:\\[@.:]|[^/\s\"'`\\,;()\[\]{}<>=|&?#])+)",
    re.I,
)
_MULTI_DOT_RE = re.compile(r"\.+")

_EXTERNAL_CDN_DOMAINS: tuple[str, ...] = (
    "jsdelivr.net",
    "unpkg.com",
    "jspm.io",
    "esm.sh",
    "cdnjs.cloudflare.com",
    "ajax.googleapis.com",
    "ajax.aspnetcdn.com",
    "npm.elemecdn.com",
    "code.jquery.com",
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "lib.baomitu.com",
)
_EXTERNAL_CDN_RE = re.compile(
    r"(?:^|\.)(?:" + "|".join(re.escape(d) for d in _EXTERNAL_CDN_DOMAINS) + r")(?:\.|$)"
)


def _host_is_domain(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def find_external_cdn_hosts(text: str) -> list[str]:
    """Return external CDN (or spoofed pinimg.com) authorities found in JS text in O(n)."""
    hits: list[str] = []
    for m in _URL_AUTHORITY_RE.finditer(text):
        # Only skip protocol-relative `//` when preceded by an ODD count of backslashes
        # (e.g. JS regex literal `/https?:\/\//i`); even count (`\\//`) is NOT escaped.
        if m.group(0).startswith("//"):
            bs = 0
            p = m.start() - 1
            while p >= 0 and text[p] == "\\":
                bs += 1
                p -= 1
            if bs % 2 == 1:
                continue
        authority_raw = m.group(1)
        authority = (
            authority_raw.replace(r"\@", "@").replace(r"\.", ".").replace(r"\:", ":")
            if "\\" in authority_raw
            else authority_raw
        )
        if "%" in authority:
            authority = unquote(authority)
        auth_low = authority.lower()
        host = auth_low.rsplit("@", 1)[-1].split(":", 1)[0]
        has_bad_dots = host.startswith(".") or ".." in host
        host_norm = host[:-1] if host.endswith(".") and not host.endswith("..") else host
        host_stripped = host_norm.rstrip(".")
        if (
            not has_bad_dots
            and "@" not in auth_low
            and host_norm
            and _host_is_domain(host_norm, "pinimg.com")
        ):
            continue
        # Runs BEFORE single-label host skip: catches cdn.pinimg.com@localhost,
        # cdn.pinimg.com@foo:80, .pinimg.com, cdn.pinimg.com.., evil-pinimg.com, %2e spoofs.
        if "pinimg.com" in auth_low:
            hits.append(authority_raw)
            continue
        if not host_stripped or "." not in host_stripped:
            continue
        host_chk = _MULTI_DOT_RE.sub(".", host_stripped) if ".." in host_stripped else host_stripped
        if _EXTERNAL_CDN_RE.search(host_chk):
            hits.append(host_stripped)
            continue
        if "cdn" in host_stripped and any("cdn" in label for label in host_stripped.split(".")):
            hits.append(host_stripped)
    return hits


class TestTier1Features(E2ETestCase):
    """46 feature tests mapping 1-to-1 to PROJECT.md F-01 through F-42."""

    @e2e_meta("T1-01", "1", ("F-01",))
    def test_t1_01_card_hover_save(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.save_card(pages.PIN_HOME_JPG)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        raw = decode_download_bytes(dls[0])
        self.assertEqual(raw[:3], b"\xff\xd8\xff")
        verify_image_bytes(raw, "JPEG", (160, 120))
        self.assertEqual(sha256_hex(raw), fx["jpg_orig"].sha256)
        assert_no_thumbnail_bytes(dls, fx)
        self.assertTrue(
            sess.wait_until(lambda: sess.card_overlay_state(pages.PIN_HOME_JPG)["saved"])
        )
        sess.assert_no_page_errors()

    @e2e_meta("T1-02", "1", ("F-02",))
    def test_t1_02_detail_fixed_save(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        info = sess.find_detail_button_info()
        self.assertEqual(info["pinId"], pages.PIN_DETAIL_STATIC)
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        raw = decode_download_bytes(dls[0])
        self.assertEqual(sha256_hex(raw), fx["jpg_orig"].sha256)
        assert_no_thumbnail_bytes(dls, fx)
        self.assertTrue(
            sess.wait_until(
                lambda: sess.find_detail_button_info()["badge"] == "saved"
            )
        )
        sess.assert_no_page_errors()

    @e2e_meta("T1-03", "1", ("F-03",))
    def test_t1_03_batch_multi_select(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.open_panel()
        sess.click_action("toggle-batch-select")
        sess.select_card(pages.PIN_HOME_JPG)
        sess.select_card(pages.PIN_HOME_WEBP_STATIC)
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_JPG)["checked"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_WEBP_STATIC)["checked"])
        self.assertFalse(sess.card_overlay_state(pages.PIN_HOME_GIF)["checked"])
        sess.click_action("download-selected")
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        got = {sha256_hex(decode_download_bytes(d)) for d in dls}
        self.assertEqual(got, {fx["jpg_orig"].sha256, fx["webp_static"].sha256})
        assert_no_thumbnail_bytes(dls, fx)

    @e2e_meta("T1-04", "1", ("F-04",))
    def test_t1_04_batch_selection_helpers(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.open_panel()
        sess.click_action("toggle-batch-select")

        sess.click_action("select-all")
        text = sess.host_shadow_text()
        self.assertTrue(has_batch_count(text, 6, 6), f"Expected batch count 6/6 in {text!r}")
        for pid in (
            pages.PIN_HOME_JPG,
            pages.PIN_HOME_PNG_ALPHA,
            pages.PIN_HOME_GIF,
            pages.PIN_HOME_WEBP_STATIC,
            pages.PIN_HOME_WEBP_ANIM,
            pages.PIN_HOME_EXIF6,
        ):
            self.assertTrue(sess.card_overlay_state(pid)["checked"])

        sess.click_action("clear-select")
        text = sess.host_shadow_text()
        self.assertTrue(has_batch_count(text, 0, 6), f"Expected batch count 0/6 in {text!r}")

        sess.select_card(pages.PIN_HOME_JPG)
        sess.select_card(pages.PIN_HOME_GIF)
        text = sess.host_shadow_text()
        self.assertTrue(has_batch_count(text, 2, 6), f"Expected batch count 2/6 in {text!r}")

        sess.click_action("invert-select")
        text = sess.host_shadow_text()
        self.assertTrue(has_batch_count(text, 4, 6), f"Expected batch count 4/6 in {text!r}")
        self.assertFalse(sess.card_overlay_state(pages.PIN_HOME_JPG)["checked"])
        self.assertFalse(sess.card_overlay_state(pages.PIN_HOME_GIF)["checked"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_PNG_ALPHA)["checked"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_EXIF6)["checked"])

    @e2e_meta("T1-05", "1", ("F-05",))
    def test_t1_05_one_click_batch_save_board(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.open_panel()
        sess.click_action("download-loaded")
        # Board has 4 saved pins: 1 jpg + 1 diff-hash png + 3 carousel slides + 1 403 fail = 5 valid files
        dls = sess.wait_for_downloads(5, timeout_ms=10000)
        self.assertEqual(len(dls), 5)
        got_shas = {sha256_hex(decode_download_bytes(d)) for d in dls}
        self.assertEqual(
            got_shas,
            {
                fx["jpg_orig"].sha256,
                fx["png_diff_hash"].sha256,
                fx["slide_1"].sha256,
                fx["slide_2"].sha256,
                fx["slide_3"].sha256,
            },
        )
        names = " ".join(d["name"] for d in dls)
        self.assertNotIn(pages.PIN_MORE_IDEAS_1, names)
        self.assertNotIn(pages.PIN_MORE_IDEAS_2, names)
        self.assertNotIn(pages.PIN_BOARD_403, names)
        assert_no_thumbnail_bytes(dls, fx)
        sess.select_tab("queue")
        self.assertTrue(
            sess.wait_until(lambda: pages.PIN_BOARD_403 in sess.host_shadow_text(), timeout_ms=3000)
        )

    @e2e_meta("T1-06", "1", ("F-06",))
    def test_t1_06_strictly_three_format_options(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.select_tab("actions")
        zh = sess.page.evaluate(
            """() => {
              const host = document.querySelector('#pinterest-saver-root');
              return Array.from(host.shadowRoot.querySelectorAll('[data-ps-format]')).map((el) => ({
                val: el.getAttribute('data-ps-format'),
                text: (el.textContent || '').trim(),
              }));
            }"""
        )
        self.assertEqual(len(zh), 3)
        self.assertEqual([x["val"] for x in zh], ["original", "png", "jpg"])
        self.assertEqual([x["text"] for x in zh], ["原格式", "PNG", "JPG (100%)"])

        sess.set_language("en")
        sess.select_tab("actions")
        en = sess.page.evaluate(
            """() => {
              const host = document.querySelector('#pinterest-saver-root');
              return Array.from(host.shadowRoot.querySelectorAll('[data-ps-format]')).map((el) => ({
                val: el.getAttribute('data-ps-format'),
                text: (el.textContent || '').trim(),
              }));
            }"""
        )
        self.assertEqual(len(en), 3)
        self.assertEqual([x["val"] for x in en], ["original", "png", "jpg"])
        self.assertEqual([x["text"] for x in en], ["Original", "PNG", "JPG (100%)"])

    @e2e_meta("T1-07", "1", ("F-07",))
    def test_t1_07_native_res_transcode_alpha_exif_passthrough(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")

        # (a) PNG alpha -> JPG 100% with #FFFFFF background flattening
        sess.set_format("jpg")
        sess.save_card(pages.PIN_HOME_PNG_ALPHA)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        jpg_bytes = decode_download_bytes(dls[0])
        self.assertTrue(dls[0]["name"].lower().endswith((".jpg", ".jpeg")))
        jpg_img = verify_image_bytes(jpg_bytes, "JPEG", (100, 100), check_white_corners=True)
        center = jpg_img.convert("RGB").getpixel((50, 50))
        self.assertGreater(center[0], 200)
        self.assertLess(center[1], 45)

        # (b) EXIF orientation-6 JPEG (120x80 top red/bottom blue) -> PNG (80x120 left blue/right red)
        sess.clear_download_logs()
        sess.set_format("png")
        sess.save_card(pages.PIN_HOME_EXIF6)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        png_bytes = decode_download_bytes(dls[0])
        self.assertTrue(dls[0]["name"].lower().endswith(".png"))
        rot_img = verify_image_bytes(png_bytes, "PNG", (80, 120)).convert("RGB")
        left_px = rot_img.getpixel((15, 60))
        right_px = rot_img.getpixel((65, 60))
        self.assertGreater(left_px[2], left_px[0])  # blue on left
        self.assertGreater(right_px[0], right_px[2])  # red on right

        # (c) Matching static PNG -> PNG pass-through (byte-identical)
        sess.clear_download_logs()
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": "100000000000000031",
                        "title": "Opaque PNG",
                        "board": {"name": "Home Feed"},
                        "images": {
                            "orig": {
                                "url": fx["png_opaque"].url("originals"),
                                "width": 180,
                                "height": 100,
                            },
                            "736x": {
                                "url": f"https://i.pinimg.com/736x/{fx['png_opaque'].sharded_path}.jpg",
                                "width": 40,
                                "height": 30,
                            },
                        },
                    }
                ]
            ),
        )
        sess.reload(f"{pages.BASE_COM}/")
        sess.set_format("png")
        sess.save_card("100000000000000031")
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["png_opaque"].sha256)

    @e2e_meta("T1-08", "1", ("F-08",))
    def test_t1_08_animated_images_never_transcoded(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        for fmt in ("png", "jpg"):
            sess.clear_download_logs()
            sess.set_format(fmt)
            sess.save_card(pages.PIN_HOME_GIF)
            dls = sess.wait_for_downloads(1)
            self.assertEqual(len(dls), 1)
            raw_gif = decode_download_bytes(dls[0])
            self.assertTrue(dls[0]["name"].lower().endswith(".gif"))
            self.assertEqual(verify_animated_gif(raw_gif, min_frames=3), 3)
            self.assertEqual(sha256_hex(raw_gif), fx["gif_anim"].sha256)

            sess.clear_download_logs()
            sess.save_card(pages.PIN_HOME_WEBP_ANIM)
            dls = sess.wait_for_downloads(1)
            self.assertEqual(len(dls), 1)
            raw_webp = decode_download_bytes(dls[0])
            self.assertTrue(dls[0]["name"].lower().endswith(".webp"))
            verify_animated_webp(raw_webp, expected_duration_ms=120)
            self.assertEqual(sha256_hex(raw_webp), fx["webp_anim"].sha256)

    @e2e_meta("T1-09", "1", ("F-09",))
    def test_t1_09_video_never_transcoded_in_png_mode(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_VIDEO_MP4}/")
        sess.set_format("png")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".mp4"))
        verify_mp4_bytes(decode_download_bytes(dls[0]), fx["mp4_1080p"].sha256)

    @e2e_meta("T1-10", "1", ("F-10",))
    def test_t1_10_strict_originals_validator_rejects_non_originals(self) -> None:
        fx = get_fixtures()
        bad_urls = [
            fx["thumb_1200"].url("1200x"),
            fx["thumb_736"].url("736x"),
            fx["thumb_564"].url("564x"),
            fx["thumb_474"].url("474x"),
            fx["thumb_236"].url("236x"),
            f"https://i.pinimg.com/75x75_RS/{fx['thumb_236'].sharded_path}.jpg",
            f"https://i.pinimg.com/vwebp/{fx['thumb_736'].sharded_path}.webp",
            f"https://i.pinimg.com/736x/{fx['thumb_736'].sharded_path}.jpg?x=/originals/fake.jpg",
            f"http://i.pinimg.com/originals/{fx['thumb_736'].sharded_path}.jpg",
            f"https://i.pinimg.com/originals/../736x/{fx['thumb_736'].sharded_path}.jpg",
        ]
        for idx, bad_url in enumerate(bad_urls):
            sess = self.make_session()
            pid = f"10000000000000800{idx}"
            url = f"{pages.BASE_COM}/pin/{pid}/"
            sess.routes.set_html(
                url,
                pages.pin_detail_static_html(
                    pin_id=pid,
                    title=f"Trap {idx}",
                    orig_url=bad_url,
                    thumb_url=fx["thumb_736"].url("736x"),
                ),
            )
            sess.open(url)
            sess.select_tab("queue")
            before_text = sess.host_shadow_non_button_text()
            self.assertFalse(
                any(t["kind"] == "error" for t in sess.get_toasts()),
                f"Unexpected pre-existing error toast before saving trap URL {bad_url!r}",
            )
            sess.close_panel()
            sess.click_save_detail()
            sess.select_tab("queue")

            def _saw_strict_failure() -> bool:
                if any(t["kind"] == "error" and t["text"].strip() for t in sess.get_toasts()):
                    return True
                after_text = sess.host_shadow_non_button_text()
                if diff_has_strict_originals_error(before_text, after_text):
                    return True
                return diff_has_fail_status(before_text, after_text, pid=pid)

            failed_shown = sess.wait_until(_saw_strict_failure, timeout_ms=3000)
            sess.flush()
            self.assertTrue(
                failed_shown,
                f"Expected strict failure text for {bad_url!r}, got {sess.host_shadow_non_button_text()!r}",
            )
            self.assertEqual(len(sess.downloads), 0, f"Unexpected download for trap URL {bad_url!r}")
            assert_no_thumbnail_bytes(sess.downloads, fx)
            bad_hits = [r for r in sess.gm.xhr_log if is_trap_xhr_url(r["url"], bad_url)]
            self.assertEqual(bad_hits, [], f"Validator allowed GM_xmlhttpRequest to trap URL {bad_url!r}: {bad_hits}")
            sess.close()
            self._sessions.remove(sess)

    @e2e_meta("T1-11a", "1", ("F-11",))
    def test_t1_11a_probe_waterfall_png_and_zero_double_fetch(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        stem = fx["png_opaque"].sharded_path
        pid = "100000000000001101"
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": pid,
                        "title": "Probe PNG",
                        "board": {"name": "Home Feed"},
                        "images": {
                            "736x": {
                                "url": f"https://i.pinimg.com/736x/{stem}.jpg",
                                "width": 40,
                                "height": 30,
                            }
                        },
                    }
                ]
            ),
        )
        sess.routes.set_status(
            f"https://i.pinimg.com/originals/{stem}.jpg", 404, body=b"Not Found", content_type="text/plain"
        )
        sess.open(f"{pages.BASE_COM}/")
        sess.save_card(pid)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".png"))
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["png_opaque"].sha256)
        # Zero double-fetch on winning /originals/...png URL
        png_hits = [
            r
            for r in sess.gm.xhr_log
            if r["url"] == f"https://i.pinimg.com/originals/{stem}.png" and r["method"] == "GET"
        ]
        self.assertEqual(len(png_hits), 1)
        assert_no_thumbnail_bytes(dls, fx)

    @e2e_meta("T1-11b", "1", ("F-11",))
    def test_t1_11b_prefers_json_different_hash_original(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_DIFF_HASH)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".png"))
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["png_diff_hash"].sha256)
        orig_url = fx["png_diff_hash"].url("originals")
        hits = [r for r in sess.gm.xhr_log if r["url"] == orig_url and r["method"] == "GET"]
        self.assertEqual(len(hits), 1)
        assert_no_thumbnail_bytes(dls, fx)

    @e2e_meta("T1-12", "1", ("F-12",))
    def test_t1_12_hard_strict_error_403_no_fallback_no_saved_badge(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.select_tab("queue")
        before_text = sess.host_shadow_non_button_text()
        self.assertFalse(
            any(t["kind"] == "error" for t in sess.get_toasts()),
            "Unexpected pre-existing error toast before saving 403 pin",
        )
        sess.close_panel()
        sess.save_card(pages.PIN_BOARD_403)
        sess.select_tab("queue")
        self.assertTrue(
            sess.wait_until(
                lambda: "403" in diff_added_text(before_text, sess.host_shadow_non_button_text()),
                timeout_ms=3000,
            )
        )
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        assert_no_thumbnail_bytes(sess.downloads, fx)
        self.assertFalse(sess.card_overlay_state(pages.PIN_BOARD_403)["saved"])
        qtext = sess.host_shadow_non_button_text()
        added = diff_added_text(before_text, qtext)
        self.assertIn("403", added)
        has_error_toast = any(t["kind"] == "error" and t["text"].strip() for t in sess.get_toasts())
        self.assertTrue(
            has_error_toast or diff_has_fail_status(before_text, qtext),
            f"Expected failure status notice for 403 pin, got added={added!r}",
        )

    @e2e_meta("T1-13", "1", ("F-13",))
    def test_t1_13_static_formats_magic_byte_truth_including_avif(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/search/pins/?q=minimal")
        self.assertTrue(
            sess.wait_until(
                lambda: len(
                    [r for r in sess.routes.request_log if r["channel"] == "browser" and "/resource/" in r["url"]]
                )
                >= 2,
                timeout_ms=3000,
            )
        )
        sess.page.wait_for_timeout(80)

        # WebP (.webp)
        sess.save_card(pages.PIN_SEARCH_SEO)
        dls = sess.wait_for_downloads(1)
        self.assertTrue(dls[0]["name"].lower().endswith(".webp"))
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["webp_static"].sha256)

        # AVIF (.avif)
        sess.clear_download_logs()
        sess.save_card(pages.PIN_SEARCH_SENT)
        dls = sess.wait_for_downloads(1)
        self.assertTrue(dls[0]["name"].lower().endswith(".avif"))
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["avif_static"].sha256)

        # Mislabeled .jpg URL serving PNG magic bytes MUST be saved as .png
        sess.clear_download_logs()
        sess.save_card(pages.PIN_SEARCH_MISLABELED)
        dls = sess.wait_for_downloads(1)
        self.assertTrue(dls[0]["name"].lower().endswith(".png"))
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["png_opaque"].sha256)

    @e2e_meta("T1-14a", "1", ("F-14",))
    def test_t1_14a_true_gif_original_preserved(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.set_format("original")
        sess.save_card(pages.PIN_HOME_GIF)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        raw = decode_download_bytes(dls[0])
        self.assertTrue(dls[0]["name"].lower().endswith(".gif"))
        self.assertEqual(verify_animated_gif(raw, min_frames=3), 3)
        self.assertEqual(sha256_hex(raw), fx["gif_anim"].sha256)
        assert_no_thumbnail_bytes(dls, fx)

    @e2e_meta("T1-14b", "1", ("F-14",))
    def test_t1_14b_video_gif_loop_mp4_not_poster(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_VIDEO_GIF}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".mp4"))
        verify_mp4_bytes(decode_download_bytes(dls[0]), fx["mp4_gif_loop"].sha256)
        assert_no_thumbnail_bytes(dls, fx)
        sess.select_tab("queue")
        self.assertTrue(
            sess.wait_until(
                lambda: re.search(r"MP4|mp4", sess.host_shadow_non_button_text()) is not None,
                timeout_ms=3000,
            ),
            "Expected MP4 label in Queue after saving GIF-loop video pin",
        )

    @e2e_meta("T1-15a", "1", ("F-15",))
    def test_t1_15a_carousel_slots_indexed_downloads(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_CAROUSEL}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(3, timeout_ms=8000)
        self.assertEqual(len(dls), 3)
        expected = [
            ("01", fx["slide_1"].sha256),
            ("02", fx["slide_2"].sha256),
            ("03", fx["slide_3"].sha256),
        ]
        for idx_str, want_sha in expected:
            hit = [d for d in dls if re.search(rf"(?:^|[_/\s-]){idx_str}(?:[_.\s-]|$)", d["name"])]
            self.assertEqual(len(hit), 1, f"Missing index {idx_str} in {[d['name'] for d in dls]}")
            self.assertEqual(sha256_hex(decode_download_bytes(hit[0])), want_sha)

    @e2e_meta("T1-15b", "1", ("F-15",))
    def test_t1_15b_carousel_defensive_slots_and_items_variants(self) -> None:
        fx = get_fixtures()
        expected = [
            ("01", fx["slide_1"].sha256),
            ("02", fx["slide_2"].sha256),
            ("03", fx["slide_3"].sha256),
        ]
        for variant in ("slots", "items"):
            sess = self.make_session()
            url = f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_CAROUSEL}/"
            sess.routes.set_html(url, pages.pin_detail_carousel_html(variant=variant))
            sess.open(url)
            sess.click_save_detail()
            dls = sess.wait_for_downloads(3, timeout_ms=8000)
            self.assertEqual(len(dls), 3, f"Variant {variant} downloaded {len(dls)} instead of 3")
            for idx_str, want_sha in expected:
                hit = [d for d in dls if re.search(rf"(?:^|[_/\s-]){idx_str}(?:[_.\s-]|$)", d["name"])]
                self.assertEqual(
                    len(hit),
                    1,
                    f"Variant {variant} missing index {idx_str} in {[d['name'] for d in dls]}",
                )
                self.assertEqual(sha256_hex(decode_download_bytes(hit[0])), want_sha)
            sess.close()
            self._sessions.remove(sess)

    @e2e_meta("T1-16", "1", ("F-16",))
    def test_t1_16_story_pin_mixed_partial(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STORY}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        got = {sha256_hex(decode_download_bytes(d)) for d in dls}
        self.assertEqual(got, {fx["slide_2"].sha256, fx["mp4_720p"].sha256})
        assert_no_thumbnail_bytes(dls, fx)
        self.assertTrue(
            sess.wait_until(
                lambda: (
                    sess.find_detail_button_info()["badge"] == "partial"
                    and re.search(r"(?<!\d)2\s*/\s*4(?!\d)", sess.find_detail_button_info()["badgeText"]) is not None
                ),
                timeout_ms=5000,
            )
        )
        sess.select_tab("queue")
        self.assertTrue(
            sess.wait_until(
                lambda: ".m3u8" in sess.host_shadow_text() and "403" in sess.host_shadow_text(),
                timeout_ms=3000,
            )
        )

    @e2e_meta("T1-17", "1", ("F-17",))
    def test_t1_17_video_mp4_key_agnostic_highest_res(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_VIDEO_MP4}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        verify_mp4_bytes(decode_download_bytes(dls[0]), fx["mp4_1080p"].sha256)

    @e2e_meta("T1-18", "1", ("F-18",))
    def test_t1_18_hls_only_notice_and_copy(self) -> None:
        fx = get_fixtures()
        hls_url = fx["hls_m3u8"].url("videos/mc/hls", host="v1.pinimg.com")
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_HLS_ONLY}/")
        sess.click_save_detail()
        self.assertTrue(
            sess.wait_until(
                lambda: any(hls_url in t["text"] for t in sess.get_toasts()),
                timeout_ms=3000,
            ),
            "Expected sticky HLS toast containing .m3u8 URL",
        )
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)

        toasts = sess.get_toasts()
        combined_toasts = " ".join(t["text"] for t in toasts)
        self.assertIn(hls_url, combined_toasts)
        self.assertRegex(combined_toasts, r"ffmpeg|yt-dlp")

        sess.select_tab("queue")
        qtext = sess.host_shadow_text()
        self.assertIn(hls_url, qtext)
        self.assertRegex(qtext, r"ffmpeg|yt-dlp")
        # Scope copy-url click strictly to the queue item (never a sticky toast button)
        clicked = sess.page.evaluate(
            """() => {
              const host = document.querySelector('#pinterest-saver-root');
              if (!host || !host.shadowRoot) return false;
              const btns = Array.from(host.shadowRoot.querySelectorAll('[data-ps-action="copy-url"]'));
              const qbtn = btns.find((el) => !el.closest('[data-ps-toast]'));
              if (!qbtn) return false;
              qbtn.click();
              return true;
            }"""
        )
        self.assertTrue(clicked, "Expected queue item [data-ps-action='copy-url'] button")
        sess.flush()
        self.assertTrue(sess.gm.clipboard_log)
        self.assertEqual(sess.gm.clipboard_log[-1]["text"], hls_url)

    @e2e_meta("T1-19", "1", ("F-19",))
    def test_t1_19_sequential_batch_concurrency_and_pacing(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        for key in ("jpg_orig", "png_alpha", "gif_anim", "webp_static", "webp_anim", "jpg_exif6"):
            sess.routes.set_delay(fx[key].url("originals"), 150)
        sess.open(f"{pages.BASE_COM}/")
        sess.open_panel()
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(6, timeout_ms=12000)
        self.assertEqual(len(dls), 6)
        self.assertLessEqual(sess.gm.peak_xhr_concurrency, 2)
        gaps = [
            dls[i]["dispatchedAt"] - dls[i - 1]["dispatchedAt"]
            for i in range(1, len(dls))
        ]
        for idx, gap in enumerate(gaps):
            self.assertGreaterEqual(gap, 145.0, f"Save gap[{idx}] too small: {gap:.1f}ms ({gaps})")

    @e2e_meta("T1-20", "1", ("F-20",))
    def test_t1_20_zip_packaging_store_mode_nested_folders(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.set_template("{board}/{title}_{pinId}")
        sess.set_delivery("zip")
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(1, timeout_ms=12000)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".zip"))
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertEqual(len(entries), 5)
        self.assertTrue(all(re.match(r"^Architecture[\s_]+Refs/", path) for path in entries))
        got_shas = {sha256_hex(b) for b in entries.values()}
        self.assertEqual(
            got_shas,
            {
                fx["jpg_orig"].sha256,
                fx["png_diff_hash"].sha256,
                fx["slide_1"].sha256,
                fx["slide_2"].sha256,
                fx["slide_3"].sha256,
            },
        )
        self.assertTrue(all(pages.PIN_BOARD_403 not in p for p in entries))
        self.assertTrue(all(pages.PIN_MORE_IDEAS_1 not in p for p in entries))

    @e2e_meta("T1-21", "1", ("F-21",))
    def test_t1_21_delivery_mode_switcher_syncs_with_gm_menu(self) -> None:
        # Batch ZIP vs sequential semantics per ORIGINAL_REQUEST.md § 5
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.flush()
        menus_before = " | ".join(m["name"] for m in sess.get_menu_commands())
        sess.set_delivery("zip")
        sess.flush()
        menus_zip = " | ".join(m["name"] for m in sess.get_menu_commands())
        self.assertRegex(menus_zip, r"ZIP|zip")
        self.assertTrue(
            menus_zip != menus_before or len(sess.gm.unregister_log) > 0,
            f"Expected GM menu to re-sync on delivery change (before={menus_before!r}, after={menus_zip!r})",
        )

        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(1, timeout_ms=10000)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".zip"))
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertEqual(len(entries), 6)

        sess2 = self.make_session()
        sess2.open(f"{pages.BASE_COM}/")
        sess2.set_delivery("sequential")
        sess2.flush()
        sess2.click_action("download-loaded")
        dls2 = sess2.wait_for_downloads(6, timeout_ms=12000)
        self.assertEqual(len(dls2), 6)
        self.assertTrue(all(not d["name"].lower().endswith(".zip") for d in dls2))

    @e2e_meta("T1-22", "1", ("F-22",))
    def test_t1_22_filename_template_default_and_multi_media_index(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_JPG)
        dls = sess.wait_for_downloads(1)
        self.assertRegex(
            dls[0]["name"],
            rf"^Architecture[\s_]+Refs_Concrete[\s_]+Villa_{pages.PIN_BOARD_JPG}\.jpg$",
        )

        sess.clear_download_logs()
        sess.save_card(pages.PIN_BOARD_CAROUSEL)
        dls = sess.wait_for_downloads(3, timeout_ms=8000)
        names = sorted(d["name"] for d in dls)
        self.assertTrue(any("_01." in n for n in names))
        self.assertTrue(any("_02." in n for n in names))
        self.assertTrue(any("_03." in n for n in names))

    @e2e_meta("T1-23", "1", ("F-23",))
    def test_t1_23_template_presets_chips_preview_and_subfolder_notice(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.select_tab("settings")
        expected_presets = [
            "{board}_{title}_{pinId}",
            "{board}/{title}_{pinId}",
            "{pinId}_{title}",
            "{board}/{pinId}",
        ]
        for idx, want in enumerate(expected_presets):
            sess.host_locator(f'[data-ps-preset="{idx}"]').first.click()
            val = sess.host_locator('[data-ps-input="template"]').first.input_value()
            self.assertEqual(val, want)
            single_prev = sess.host_locator('[data-ps-preview="single"]').first.inner_text()
            carousel_prev = sess.host_locator('[data-ps-preview="carousel"]').first.inner_text()
            self.assertTrue(single_prev.strip())
            self.assertIn("01", carousel_prev)
            if "/" in want:
                notice_text = sess.host_shadow_non_button_text()
                self.assertTrue(
                    has_subfolder_notice(notice_text),
                    f"Expected subfolder notice for template {want!r}, got {notice_text!r}",
                )

        # Click a token chip and verify the template input updates with that token
        sess.set_template("{pinId}")
        chip_token = sess.page.evaluate(
            """() => {
              const host = document.querySelector('#pinterest-saver-root');
              if (!host || !host.shadowRoot) return null;
              const btns = Array.from(host.shadowRoot.querySelectorAll('button'));
              const chip = btns.find((b) => /^\\{[a-zA-Z]+\\}$/.test((b.textContent || '').trim()) && (b.textContent || '').trim() !== '{pinId}');
              if (!chip) return null;
              const tok = chip.textContent.trim();
              chip.click();
              return tok;
            }"""
        )
        self.assertIsNotNone(chip_token, "Expected clickable template token chip button in Settings")
        self.assertIn(chip_token, sess.host_locator('[data-ps-input="template"]').first.input_value())

        sess.set_template("custom_{pinId}")
        self.assertIn(".", sess.host_locator('[data-ps-preview="single"]').first.inner_text())

    @e2e_meta("T1-24", "1", ("F-24",))
    def test_t1_24_per_media_dedup_partial_persists_across_reload(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        s2_url = fx["slide_2"].url("originals")
        sess.routes.set_status(s2_url, 403, body=fx["err_xml_denied"].data, content_type="application/xml")
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_CAROUSEL}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        self.assertTrue(
            sess.wait_until(
                lambda: (
                    sess.find_detail_button_info()["badge"] == "partial"
                    and re.search(r"(?<!\d)2\s*/\s*3(?!\d)", sess.find_detail_button_info()["badgeText"]) is not None
                ),
                timeout_ms=5000,
            )
        )

        sess.reload()
        info_after = sess.find_detail_button_info()
        self.assertEqual(info_after["badge"], "partial")
        self.assertRegex(info_after["badgeText"], r"(?<!\d)2\s*/\s*3(?!\d)")

        # Restore slide 2 -> save again -> slide_2 actually downloads & complete persists across reload
        sess.routes.set_status(s2_url, 200, body=fx["slide_2"].data, content_type="image/png")
        sess.clear_download_logs()
        sess.click_save_detail()
        self.assertTrue(
            sess.wait_until(lambda: sess.find_detail_button_info()["badge"] == "saved", timeout_ms=8000)
        )
        sess.flush()
        retry_dls = sess.downloads
        self.assertGreaterEqual(len(retry_dls), 1)
        retry_shas = {sha256_hex(decode_download_bytes(d)) for d in retry_dls}
        self.assertIn(fx["slide_2"].sha256, retry_shas)
        sess.reload()
        self.assertEqual(sess.find_detail_button_info()["badge"], "saved")

    @e2e_meta("T1-25", "1", ("F-25",))
    def test_t1_25_skip_saved_toggle(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_JPG)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        self.assertTrue(sess.wait_until(lambda: sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))

        # Default skip-saved ON -> 4 files (diff-hash + 3 carousel slides; board JPG skipped, 403 fails)
        sess.clear_download_logs()
        sess.click_action("download-loaded")
        dls1 = sess.wait_for_downloads(4, timeout_ms=10000)
        self.assertEqual(len(dls1), 4)
        self.assertTrue(all(pages.PIN_BOARD_JPG not in d["name"] for d in dls1))

        # Toggle skip-saved OFF -> re-downloads all 5 valid files including already saved board JPG
        sess.clear_download_logs()
        sess.click_action("toggle-skip-saved")
        sess.click_action("download-loaded")
        dls2 = sess.wait_for_downloads(5, timeout_ms=10000)
        self.assertEqual(len(dls2), 5)
        self.assertTrue(any(pages.PIN_BOARD_JPG in d["name"] for d in dls2))

    @e2e_meta("T1-26", "1", ("F-26",))
    def test_t1_26_saved_history_export_clear_import(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_JPG)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        sess.clear_download_logs()
        sess.save_card(pages.PIN_BOARD_DIFF_HASH)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)

        sess.select_tab("settings")
        self.assertRegex(
            sess.host_shadow_non_button_text(),
            r"(?i)(?:(?:已保存(?:[ \t]*(?:记录数?|数|历史|Pin[ \t]*数?))?|已记录|Saved(?:[ \t]*(?:Records?|Count|Pins?|Items?|History))?|记录数?|Records?|Count|Total|共)[ \t:：(（]{0,4}(?<!\d)2(?!\d)|(?<!\d)2[ \t]+(?:Pins?[ \t]+recorded|saved\b|条已保存))",
        )

        # Export JSON
        sess.clear_download_logs()
        sess.host_locator('[data-ps-action="export-history"]').first.click()
        exp_dls = sess.wait_for_downloads(1)
        exported_text = decode_download_bytes(exp_dls[0]).decode("utf-8")
        exported_data = json.loads(exported_text)
        self.assertIn(pages.PIN_BOARD_JPG, exported_text)
        self.assertIn(pages.PIN_BOARD_DIFF_HASH, exported_text)
        self.assertIsInstance(exported_data, (dict, list))

        # Clear (confirm)
        self.assertTrue(sess.clear_history(confirm=True))
        self.assertTrue(sess.wait_until(lambda: not sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))

        # Import replace with exported JSON -> both pins restored
        sess.import_history(exported_text, mode="replace")
        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_DIFF_HASH)["saved"])

        # Import merge with 1 synthetic extra record inside detected container
        extra_record = _insert_synthetic_record(json.loads(exported_text), pages.PIN_BOARD_403)
        merge_payload = json.dumps(extra_record)

        sess.import_history(merge_payload, mode="merge")
        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_403)["saved"])

    @e2e_meta("T1-27", "1", ("F-27",))
    def test_t1_27_collapsible_floating_ball_and_tabs(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        self.assertTrue(sess.host_exists())
        self.assertFalse(sess.is_panel_open())
        sess.open_panel()
        for tab in ("actions", "queue", "settings"):
            sess.select_tab(tab)
            self.assertTrue(sess.host_locator(f'[data-ps-tab="{tab}"]').first.is_visible())
        sess.close_panel()
        self.assertFalse(sess.is_panel_open())

    @e2e_meta("T1-28", "1", ("F-28",))
    def test_t1_28_queue_controls_pause_resume_cancel_retry_clear(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        for key in ("jpg_orig", "png_alpha", "gif_anim", "webp_static", "webp_anim", "jpg_exif6"):
            sess.routes.set_delay(fx[key].url("originals"), 250)
        sess.open(f"{pages.BASE_COM}/")
        sess.select_tab("actions")
        sess.click_action("download-loaded")
        sess.select_tab("queue")

        # Wait until 1 item finishes so queue is actively mid-batch, then pause
        self.assertTrue(sess.wait_until(lambda: len(sess.downloads) >= 1, timeout_ms=3000))
        sess.host_locator('[data-ps-action="pause-queue"]').first.click()
        sess.flush()
        paused_count = len(sess.downloads)
        # Hold pause for 1200ms: unpaused batch would finish >=3 more items under 250ms delay
        sess.page.wait_for_timeout(1200)
        sess.flush()
        after_pause = len(sess.downloads)
        # Under fetchConcurrency=2, up to two in-flight workers can finish before checking paused
        self.assertLessEqual(
            after_pause,
            paused_count + 2,
            f"Pause failed: downloads jumped from {paused_count} to {after_pause} while paused",
        )
        self.assertLess(after_pause, 6, "Pause did not halt remaining batch items")

        # Resume -> verify forward progress -> Cancel remaining & verify halted + cancelled label
        sess.host_locator('[data-ps-action="resume-queue"]').first.click()
        self.assertTrue(
            sess.wait_until(lambda: len(sess.downloads) > after_pause, timeout_ms=4000),
            "Resume did not advance queued downloads",
        )
        self.assertIsNone(
            CANCELLED_STATUS_RE.search(sess.host_shadow_non_button_text()),
            "Unexpected cancelled status present before clicking cancel-queue",
        )
        sess.host_locator('[data-ps-action="cancel-queue"]').first.click()
        self.assertTrue(
            sess.wait_until(
                lambda: CANCELLED_STATUS_RE.search(sess.host_shadow_non_button_text()) is not None,
                timeout_ms=3000,
            ),
            "Expected cancelled status text in Queue after cancel-queue",
        )
        sess.page.wait_for_timeout(500)
        sess.flush()
        after_cancel = len(sess.downloads)
        self.assertLess(after_cancel, 6)
        sess.page.wait_for_timeout(450)
        sess.flush()
        self.assertEqual(len(sess.downloads), after_cancel, "Downloads continued after cancel-queue")

        # Retry failed after adding a failed item (403 -> 200)
        sess.clear_download_logs()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_403)
        sess.select_tab("queue")
        self.assertTrue(sess.wait_until(lambda: "403" in sess.host_shadow_text(), timeout_ms=3000))
        fail_url = f"https://i.pinimg.com/originals/{pages.FAIL_403_PATH}.jpg"
        sess.routes.set_status(fail_url, 200, body=fx["jpg_orig"].data, content_type="image/jpeg")
        sess.host_locator('[data-ps-action="retry-failed"]').first.click()
        dls = sess.wait_for_downloads(1, timeout_ms=5000)
        self.assertEqual(len(dls), 1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)

        # Clear log (verify PIN_BOARD_403 is actually present first so clearing isn't vacuous)
        self.assertIn(pages.PIN_BOARD_403, sess.host_shadow_text())
        sess.host_locator('[data-ps-action="clear-log"]').first.click()
        self.assertTrue(
            sess.wait_until(lambda: pages.PIN_BOARD_403 not in sess.host_shadow_text(), timeout_ms=3000)
        )

    @e2e_meta("T1-29", "1", ("F-29",))
    def test_t1_29_toast_notifications_auto_dismiss_and_sticky_hls(self) -> None:
        fx = get_fixtures()
        hls_url = fx["hls_m3u8"].url("videos/mc/hls", host="v1.pinimg.com")
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        sess.click_save_detail()
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        self.assertTrue(sess.wait_until(lambda: len(sess.get_toasts()) > 0, timeout_ms=3000))
        # Success/info toast should auto-dismiss
        self.assertTrue(
            sess.wait_until(lambda: len(sess.get_toasts()) == 0, timeout_ms=7000)
        )

        # HLS sticky toast stays visible with Copy action
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_HLS_ONLY}/")
        sess.click_save_detail()
        self.assertTrue(
            sess.wait_until(lambda: len(sess.get_toasts()) > 0, timeout_ms=3000),
            "Expected HLS sticky toast to appear within 3000ms",
        )
        sess.page.wait_for_timeout(5500)
        toasts = sess.get_toasts()
        self.assertTrue(toasts, "Expected HLS error/warning toast to remain sticky")
        self.assertTrue(sess.click_toast_copy())
        sess.flush()
        self.assertEqual(sess.gm.clipboard_log[-1]["text"], hls_url)

    @e2e_meta("T1-30", "1", ("F-30",))
    def test_t1_30_tampermonkey_menu_live_resync(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.flush()
        initial = sess.get_menu_commands()
        self.assertGreater(len(initial), 0)
        names0 = [m["name"] for m in initial]
        self.assertEqual(len(names0), len(set(names0)), "Duplicate GM menu captions detected")

        sess.set_format("png")
        sess.set_delivery("zip")
        sess.click_action("toggle-skip-saved")
        sess.set_language("en")
        sess.select_tab("actions")
        self.assertNotIn("原格式", sess.host_shadow_text())
        sess.flush()
        updated = sess.get_menu_commands()
        names1 = [m["name"] for m in updated]
        self.assertEqual(len(names1), len(set(names1)), "Duplicate GM menu captions after re-sync")
        self.assertNotEqual(names0, names1)
        self.assertGreater(len(sess.gm.unregister_log), 0)

        # Invoke language toggle/item via GM menu (prefer explicit 中文 if separate commands exist)
        if any("中文" in m["name"] for m in updated):
            sess.invoke_menu_command(r"中文")
        else:
            sess.invoke_menu_command(r"English|Language|语言")
        sess.select_tab("actions")
        self.assertIn("原格式", sess.host_shadow_text())

    @e2e_meta("T1-31", "1", ("F-31",))
    def test_t1_31_hover_s_hotkey_card_and_detail(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.hover_card(pages.PIN_HOME_JPG)
        sess.page.keyboard.press("s")
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)

        sess.clear_download_logs()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        sess.find_detail_button_info()
        sess.page.keyboard.press("s")
        dls2 = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls2[0])), fx["jpg_orig"].sha256)

    @e2e_meta("T1-32", "1", ("F-32",))
    def test_t1_32_gm_download_fallback_flatten_and_revoke_delay(self) -> None:
        fx = get_fixtures()
        sess = self.make_session(
            failure_rules=[DownloadFailureRule(error="not_whitelisted", all_requests=True)]
        )
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.set_template("{board}/{title}_{pinId}")
        sess.save_card(pages.PIN_BOARD_JPG)
        dls = sess.wait_for_downloads(1, timeout_ms=6000)
        self.assertEqual(len(dls), 1)
        sess.check_download_invariants()
        self.assertTrue(sess.gm.gm_downloads, "Expected GM_download primary attempt")
        self.assertEqual(sess.gm.gm_downloads[0]["conflictAction"], "uniquify")
        self.assertEqual(sess.gm.gm_downloads[0]["errorEmitted"], "not_whitelisted")

        # Fallback <a download> blob with flattened '/' and delayed revokeObjectURL
        self.assertEqual(dls[0]["via"], "anchor_blob")
        self.assertNotIn("/", dls[0]["name"])
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)
        # Wait past 5000ms with generous ceiling (no unfrozen upper bound) to prove no premature revoke and no leak
        revoked = sess.wait_until(
            lambda: sess.downloads[0].get("revokeDelayMs") is not None,
            timeout_ms=65000,
            step_ms=120,
        )
        self.assertTrue(revoked, "Blob URL was never revoked via URL.revokeObjectURL (leak)")
        rd = sess.downloads[0].get("revokeDelayMs")
        self.assertIsNotNone(rd)
        self.assertGreaterEqual(rd, 5000.0, f"Premature revokeObjectURL delay: {rd}ms")

    @e2e_meta("T1-33", "1", ("F-33",))
    def test_t1_33_single_self_contained_vite_bundle(self) -> None:
        path = get_userscript_path()
        text = get_userscript_text()
        self.assertTrue(path.exists())
        self.assertGreater(len(text), 1000)
        siblings = sorted(p.name for p in path.parent.iterdir() if p.is_file())
        self.assertEqual(siblings, [path.name], f"Unexpected stray files in dist/: {siblings}")
        self.assertNotRegex(text, r"^//\s*@(require|resource)\s+", re.MULTILINE)
        cdn_hits = find_external_cdn_hosts(text)
        self.assertEqual(
            cdn_hits,
            [],
            f"External CDN URL detected inside single-file userscript bundle: {cdn_hits}",
        )
        # Readable unminified sanity check (newlines & reasonable average line length)
        line_count = text.count("\n")
        self.assertGreater(line_count, 50)
        self.assertLess(len(text) / max(line_count, 1), 300.0)
        # Loads cleanly in Chromium without SyntaxError/pageerror
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.assert_no_page_errors()
        self.assertTrue(sess.host_exists())

    @e2e_meta("T1-34", "1", ("F-34",))
    def test_t1_34_suite_coverage_and_opaque_box_purity(self) -> None:
        # 1. Zero src/ or pytest imports and zero skip/expectedFailure decorators across tests/e2e/**/*.py
        forbidden_skip_names = {"skip", "skipIf", "skipUnless", "expectedFailure", "skipTest"}
        for py_file in sorted(E2E_DIR.rglob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.assertFalse(
                            alias.name == "src" or alias.name.startswith("src."),
                            f"Forbidden src/ import in {py_file.name}: {alias.name}",
                        )
                        self.assertFalse(
                            alias.name == "pytest" or alias.name.startswith("pytest."),
                            f"Forbidden pytest import in {py_file.name}: {alias.name}",
                        )
                elif isinstance(node, ast.ImportFrom) and node.module:
                    self.assertFalse(
                        node.module == "src" or node.module.startswith("src."),
                        f"Forbidden src/ import in {py_file.name}: {node.module}",
                    )
                    self.assertFalse(
                        node.module == "pytest" or node.module.startswith("pytest."),
                        f"Forbidden pytest import in {py_file.name}: {node.module}",
                    )
                elif isinstance(node, ast.Attribute) and node.attr in forbidden_skip_names:
                    self.fail(f"Forbidden skip/expectedFailure attribute {node.attr!r} in {py_file.name}")
                elif isinstance(node, ast.Name) and node.id in forbidden_skip_names:
                    self.fail(f"Forbidden skip/expectedFailure symbol {node.id!r} in {py_file.name}")
        # 2. TEST_INFRA.md present and Tier 1-4 --list output covers every F-01..F-42 (excluding SC-*)
        self.assertTrue((E2E_DIR.parents[1] / "TEST_INFRA.md").is_file())
        proc = subprocess.run(
            [sys.executable, str(E2E_DIR / "run_e2e.py"), "--list"],
            capture_output=True,
            text=True,
            check=True,
        )
        tier14_lines = "\n".join(
            line for line in proc.stdout.splitlines() if not line.startswith("SC-")
        )
        for n in range(1, 43):
            self.assertIn(f"F-{n:02d}", tier14_lines)

    @e2e_meta("T1-35a", "1", ("F-35",))
    def test_t1_35a_header_45_match_excludes_connect_grants(self) -> None:
        text = get_userscript_text()
        hdr = parse_userscript_header(text)
        self.assertTrue(hdr.starts_at_byte_zero, "Header must start at byte 0")
        matches = hdr.get_all("match")
        self.assertEqual(len(matches), 45)
        self.assertEqual(set(matches), set(EXPECTED_45_MATCHES))
        self.assertNotIn("*://*.pinterest.*/*", matches)
        self.assertEqual(hdr.get_all("include"), [])
        self.assertEqual(set(hdr.get_all("exclude-match")), set(EXPECTED_EXCLUDES))
        connects = hdr.get_all("connect")
        self.assertEqual(set(connects), set(EXPECTED_CONNECTS))
        self.assertNotIn("*.pinimg.com", connects)
        self.assertEqual(hdr.get_all("require"), [])
        self.assertEqual(hdr.get_all("resource"), [])
        self.assertEqual(hdr.get("run-at"), "document-start")
        grants = set(hdr.get_all("grant"))
        self.assertNotIn("GM_webRequest", grants)
        self.assertTrue(grants.issubset(ALLOWED_GRANTS), f"Unexpected grants: {grants - ALLOWED_GRANTS}")
        self.assertTrue(REQUIRED_GRANTS.issubset(grants), f"Missing required grants: {REQUIRED_GRANTS - grants}")

    @e2e_meta("T1-35b", "1", ("F-35",))
    def test_t1_35b_regional_jp_apex_active_and_accounts_excluded(self) -> None:
        fx = get_fixtures()
        # www.pinterest.jp active & saves via passive intercept
        sess_jp = self.make_session()
        sess_jp.open(f"{pages.BASE_JP}/")
        self.assertTrue(sess_jp.host_exists())
        self.assertTrue(
            sess_jp.wait_until(
                lambda: any(
                    r["channel"] == "browser" and "/resource/HomefeedResource/get/" in r["url"]
                    for r in sess_jp.routes.request_log
                ),
                timeout_ms=3000,
            )
        )
        sess_jp.page.wait_for_timeout(80)
        sess_jp.save_card(pages.PIN_REGIONAL_JP)
        dls = sess_jp.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)

        # apex pinterest.com active
        sess_apex = self.make_session()
        sess_apex.open(f"{pages.BASE_APEX}/")
        self.assertTrue(sess_apex.host_exists())

        # accounts.pinterest.com excluded by header AND inert if forced
        sess_ex = self.make_session(respect_matches=True)
        sess_ex.open("https://accounts.pinterest.com/")
        self.assertFalse(sess_ex.host_exists())
        self.assertEqual(len(sess_ex.get_menu_commands()), 0)

        sess_forced = self.make_session(respect_matches=False)
        sess_forced.open("https://accounts.pinterest.com/")
        self.assertFalse(sess_forced.host_exists())
        self.assertEqual(len(sess_forced.get_menu_commands()), 0)

    @e2e_meta("T1-36", "1", ("F-36",))
    def test_t1_36_i18n_default_zh_cn_and_live_en_switch(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        sess.select_tab("actions")
        self.assertIn("原格式", sess.host_shadow_text())
        detail_zh = sess.find_detail_button_info()["text"]
        self.assertRegex(detail_zh, r"保存|原图")

        sess.flush()
        menus_zh = " | ".join(m["name"] for m in sess.get_menu_commands())

        sess.set_language("en")
        sess.select_tab("actions")
        en_text = sess.host_shadow_text()
        self.assertIn("Original", en_text)
        self.assertNotIn("原格式", en_text)
        detail_en = sess.find_detail_button_info()["text"]
        self.assertRegex(detail_en, r"Save|Original")
        sess.flush()
        en_menu_names = [m["name"] for m in sess.get_menu_commands()]
        menus_en = " | ".join(en_menu_names)
        self.assertNotEqual(menus_en, menus_zh)
        non_lang_en = " | ".join(
            name for name in en_menu_names if not re.search(r"语言|language|中文", name, re.I)
        )
        self.assertRegex(non_lang_en, r"Original|Sequential|Skip|Download|Save|Batch|Format|Delivery")

        sess.set_language("zh-CN")
        sess.select_tab("actions")
        self.assertIn("原格式", sess.host_shadow_text())

    @e2e_meta("T1-37", "1", ("F-37",))
    def test_t1_37_passive_fetch_xhr_intercept_avoids_extra_api_call(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/search/pins/?q=minimal")
        self.assertTrue(
            sess.wait_until(
                lambda: len(
                    [r for r in sess.routes.request_log if r["channel"] == "browser" and "/resource/" in r["url"]]
                )
                >= 2,
                timeout_ms=3000,
            )
        )
        sess.page.wait_for_timeout(80)
        # Host page's own fetch/XHR requests succeeded cleanly
        browser_res = [
            r["url"] for r in sess.routes.request_log if r["channel"] == "browser" and "/resource/" in r["url"]
        ]
        self.assertGreaterEqual(len(browser_res), 2)

        # fetch-sourced pin (PIN_SEARCH_SEO) AND XHR-sourced pin (PIN_SEARCH_SENT)
        sess.save_card(pages.PIN_SEARCH_SEO)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["webp_static"].sha256)

        sess.clear_download_logs()
        sess.save_card(pages.PIN_SEARCH_SENT)
        dls2 = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls2[0])), fx["avif_static"].sha256)

        extra_api = [
            r
            for r in sess.gm.xhr_log
            if "/resource/PinResource/get/" in r["url"]
        ]
        self.assertEqual(len(extra_api), 0)

    @e2e_meta("T1-38", "1", ("F-38",))
    def test_t1_38_obfuscated_e1_seo_slug_and_sent_pin_ids(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/search/pins/?q=minimal")
        self.assertTrue(
            sess.wait_until(
                lambda: len(
                    [r for r in sess.routes.request_log if r["channel"] == "browser" and "/resource/" in r["url"]]
                )
                >= 2,
                timeout_ms=3000,
            )
        )
        sess.page.wait_for_timeout(80)

        for pid, want_sha in (
            (pages.PIN_SEARCH_OBFUSCATED, fx["jpg_orig"].sha256),
            (pages.PIN_SEARCH_SEO, fx["webp_static"].sha256),
            (pages.PIN_SEARCH_SENT, fx["avif_static"].sha256),
        ):
            sess.clear_download_logs()
            sess.save_card(pid)
            dls = sess.wait_for_downloads(1)
            self.assertEqual(len(dls), 1)
            self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), want_sha)

        # Zero numeric PinResource call issued for e1_ obfuscated ID
        e1_api = [
            r
            for r in sess.gm.xhr_log
            if "/resource/PinResource/get/" in r["url"] and pages.PIN_SEARCH_OBFUSCATED in r["url"]
        ]
        self.assertEqual(len(e1_api), 0)

        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_SEARCH_OBFUSCATED)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_SEARCH_SEO)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_SEARCH_SENT)["saved"])

    @e2e_meta("T1-39", "1", ("F-39",))
    def test_t1_39_same_origin_pinresource_api_headers_and_timeout_safety(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_API_ONLY}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1, timeout_ms=8000)
        self.assertEqual(len(dls), 1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["png_diff_hash"].sha256)
        sess.routes.assert_resource_headers("/resource/PinResource/get/")
        sess.check_xhr_timeout_invariants()

    @e2e_meta("T1-40", "1", ("F-40",))
    def test_t1_40_board_more_ideas_excluded(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.open_panel()
        sess.click_action("toggle-batch-select")
        sess.click_action("select-all")
        text = sess.host_shadow_text()
        self.assertTrue(has_batch_count(text, 4, 4), f"Expected batch count 4/4 in {text!r}")
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(5, timeout_ms=10000)
        self.assertEqual(len(dls), 5)
        names = " ".join(d["name"] for d in dls)
        self.assertNotIn(pages.PIN_MORE_IDEAS_1, names)
        self.assertNotIn(pages.PIN_MORE_IDEAS_2, names)

    @e2e_meta("T1-41", "1", ("F-41",))
    def test_t1_41_gated_structural_discovery_and_duplicate_sync(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/search/pins/?q=gated")
        sess.open_panel()
        sess.click_action("toggle-batch-select")
        sess.click_action("select-all")
        # 4 unique Pins: DUP, STRUCT, STORY, HLS_ONLY
        text = sess.host_shadow_text()
        self.assertTrue(has_batch_count(text, 4, 4), f"Expected batch count 4/4 in {text!r}")
        sess.click_action("clear-select")

        # Selecting card copy A syncs card copy B
        sess.select_card(pages.PIN_GATED_DUP, index=0)
        self.assertTrue(sess.card_overlay_state(pages.PIN_GATED_DUP, index=0)["checked"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_GATED_DUP, index=1)["checked"])

        # Saving card copy A syncs saved badge on copy B
        sess.save_card(pages.PIN_GATED_DUP, index=0)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        self.assertTrue(
            sess.wait_until(
                lambda: sess.card_overlay_state(pages.PIN_GATED_DUP, index=0)["saved"]
                and sess.card_overlay_state(pages.PIN_GATED_DUP, index=1)["saved"]
            )
        )

        # Structural fallback card discovers & saves cleanly
        sess.clear_download_logs()
        sess.save_card(pages.PIN_GATED_STRUCT)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), get_fixtures()["png_opaque"].sha256)

    @e2e_meta("T1-42", "1", ("F-42",))
    def test_t1_42_spa_navigation_urlchange_and_soft404(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        info1 = sess.find_detail_button_info()
        self.assertEqual(info1["pinId"], pages.PIN_DETAIL_STATIC)
        self.assertEqual(info1["count"], 1)

        # Navigate SPA to soft-404 shell via pushState without wiping #pinterest-saver-root
        sess.page.evaluate(
            f"""() => {{
              history.pushState({{}}, '', '/pin/{pages.PIN_DETAIL_SOFT404}/');
              const detail = document.querySelector('[data-test-id="CloseupDetails"]');
              const shell = document.createElement('main');
              shell.setAttribute('data-test-id', 'empty-pin-shell');
              shell.innerHTML = '<p>Not found</p>';
              if (detail) detail.replaceWith(shell);
              else document.body.prepend(shell);
            }}"""
        )
        # Stale detail save button must be removed on soft-404
        self.assertTrue(
            sess.wait_until(
                lambda: bool(
                    sess.page.evaluate(
                        """() => {
                          let n = 0;
                          function walk(r) {
                            if (!r) return;
                            n += r.querySelectorAll('[data-ps-action="save-detail"]').length;
                            r.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) walk(el.shadowRoot); });
                          }
                          walk(document);
                          return n === 0;
                        }"""
                    )
                ),
                timeout_ms=3000,
            ),
            "Stale detail save button was not removed after SPA navigation to soft-404",
        )
        sess.assert_no_page_errors()
        self.assertEqual(len(sess.downloads), 0)

        # Navigate SPA to board DOM and fire urlchange event explicitly
        sess.page.evaluate(
            f"""() => {{
              const shell = document.querySelector('[data-test-id="empty-pin-shell"]');
              const wrap = document.createElement('section');
              wrap.setAttribute('data-test-id', 'board-feed');
              wrap.innerHTML = '<div class="grid"><div data-test-id="pinWrapper"><div data-test-id="pin"><a href="/pin/{pages.PIN_BOARD_JPG}/"><img src="https://i.pinimg.com/736x/{pages.BOARD_JPG_PATH}.jpg" alt="Concrete Villa"></a></div></div></div>';
              if (shell) shell.replaceWith(wrap);
              else document.body.prepend(wrap);
            }}"""
        )
        sess.emit_urlchange(f"{pages.BASE_COM}/alice/architecture-refs/")
        host_count = sess.page.locator('#pinterest-saver-root[data-ps-host="true"]').count()
        self.assertEqual(host_count, 1)
        self.assertTrue(
            sess.wait_until(
                lambda: sess.card_overlay_state(pages.PIN_BOARD_JPG)["overlayCount"] >= 1,
                timeout_ms=3000,
            ),
            "Expected board card overlay to mount after emit_urlchange",
        )
        sess.assert_no_page_errors()

"""Tier 2 opaque-box E2E boundary & corner-case suite (T2-01 through T2-22)."""

from __future__ import annotations

import re

from harness import (
    E2ETestCase,
    assert_no_thumbnail_bytes,
    decode_download_bytes,
    diff_has_fail_status,
    diff_has_flatten_notice,
    diff_has_import_error,
    diff_has_strict_originals_error,
    e2e_meta,
    has_flatten_notice,
    is_trap_xhr_url,
    verify_animated_webp,
    verify_image_bytes,
    verify_zip_bytes,
)
from media_fixtures import get_fixtures, sha256_hex
import pages


class TestTier2Boundaries(E2ETestCase):
    """22 boundary, sanitization, error-payload, suppression, and safety tests."""

    @e2e_meta("T2-01", "2", ("F-22",))
    def test_t2_01_missing_title_and_board_fallback_separator_collapse(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        pid = "100000000000020101"
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": pid,
                        "title": "",
                        "grid_title": "",
                        "board": {"name": ""},
                        "images": {
                            "orig": {"url": fx["jpg_orig"].url("originals"), "width": 160, "height": 120},
                            "736x": {"url": fx["jpg_orig"].url("736x"), "width": 40, "height": 30},
                        },
                    }
                ]
            ),
        )
        sess.open(f"{pages.BASE_COM}/")
        sess.save_card(pid)
        dls = sess.wait_for_downloads(1)
        name = dls[0]["name"]
        self.assertTrue(name.endswith(".jpg"))
        self.assertIn(pid, name)
        self.assertNotIn("undefined", name.lower())
        self.assertNotIn("null", name.lower())
        self.assertNotIn("__", name)
        self.assertFalse(name.startswith("_"))
        self.assertGreater(len(name.rsplit(".", 1)[0]), 0)

    @e2e_meta("T2-02", "2", ("F-22",))
    def test_t2_02_long_cjk_emoji_illegal_chars_traversal_windows_reserved(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        pid = "100000000000020201"
        nasty_title = '../CON/NUL:COM1*?"<>|\\' + ("画板测试🎨" * 40) + "...   "
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": pid,
                        "title": nasty_title,
                        "grid_title": nasty_title,
                        "board": {"name": "CON"},
                        "images": {
                            "orig": {"url": fx["jpg_orig"].url("originals"), "width": 160, "height": 120},
                            "736x": {"url": fx["jpg_orig"].url("736x"), "width": 40, "height": 30},
                        },
                    }
                ]
            ),
        )
        sess.open(f"{pages.BASE_COM}/")
        sess.save_card(pid)
        dls = sess.wait_for_downloads(1)
        name = dls[0]["name"]
        self.assertNotIn("..", name)
        self.assertNotIn("/", name, "Title traversal slashes must be sanitized when template has no '/'")
        for bad in (":", "*", "?", '"', "<", ">", "|", "\\"):
            self.assertNotIn(bad, name)
        stem = name.rsplit(".", 1)[0]
        self.assertFalse(stem.endswith((".", " ")))
        self.assertLessEqual(len(name.encode("utf-8")), 255)
        self.assertLessEqual(len(name.split("/")[-1].encode("utf-8")), 255)
        # Ensure valid UTF-8 with no unpaired surrogates
        name.encode("utf-8").decode("utf-8")
        # Windows reserved bare device names must be neutralized
        for part in name.split("/"):
            base = part.split(".")[0].upper()
            self.assertNotIn(base, {"CON", "NUL", "COM1"})

    @e2e_meta("T2-03", "2", ("F-11", "F-12"))
    def test_t2_03_zero_byte_200_rejected(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        orig_url = fx["jpg_orig"].url("originals")
        sess.routes.set_status(orig_url, 200, body=b"", content_type="image/jpeg")
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        sess.click_save_detail()
        self.assertTrue(
            sess.wait_until(lambda: any(r["url"] == orig_url for r in sess.gm.xhr_log), timeout_ms=3000),
            f"Expected GM_xmlhttpRequest fetch to {orig_url}",
        )
        sess.page.wait_for_timeout(350)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        assert_no_thumbnail_bytes(sess.downloads, fx)

    @e2e_meta("T2-04", "2", ("F-11", "F-12"))
    def test_t2_04_http_200_html_disguised_as_jpeg_rejected(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        orig_url = fx["jpg_orig"].url("originals")
        sess.routes.set_status(orig_url, 200, body=fx["err_html_200"].data, content_type="image/jpeg")
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        sess.click_save_detail()
        self.assertTrue(
            sess.wait_until(lambda: any(r["url"] == orig_url for r in sess.gm.xhr_log), timeout_ms=3000),
            f"Expected GM_xmlhttpRequest fetch to {orig_url}",
        )
        sess.page.wait_for_timeout(350)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        assert_no_thumbnail_bytes(sess.downloads, fx)

    @e2e_meta("T2-05", "2", ("F-11", "F-12"))
    def test_t2_05_xml_json_corrupt_200_payloads_rejected(self) -> None:
        fx = get_fixtures()
        for err_key in ("err_xml_denied", "err_json_200", "err_corrupt"):
            sess = self.make_session()
            orig_url = fx["jpg_orig"].url("originals")
            sess.routes.set_status(
                orig_url, 200, body=fx[err_key].data, content_type="image/jpeg"
            )
            sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
            sess.click_save_detail()
            self.assertTrue(
                sess.wait_until(lambda: any(r["url"] == orig_url for r in sess.gm.xhr_log), timeout_ms=3000),
                f"Expected GM_xmlhttpRequest fetch to {orig_url} for {err_key}",
            )
            sess.page.wait_for_timeout(350)
            sess.flush()
            self.assertEqual(len(sess.downloads), 0, f"Fake payload {err_key} must be rejected")
            assert_no_thumbnail_bytes(sess.downloads, fx)
            sess.close()
            self._sessions.remove(sess)

    @e2e_meta("T2-06", "2", ("F-12",))
    def test_t2_06_403_originals_bounded_requests_no_infinite_retry(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        fail_url = f"https://i.pinimg.com/originals/{pages.FAIL_403_PATH}.jpg"
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_403)
        self.assertTrue(
            sess.wait_until(lambda: any(r["url"] == fail_url for r in sess.gm.xhr_log), timeout_ms=3000),
            f"Expected GM_xmlhttpRequest fetch to {fail_url}",
        )
        sess.page.wait_for_timeout(500)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        hits = [r for r in sess.gm.xhr_log if r["url"] == fail_url]
        self.assertGreaterEqual(len(hits), 1, f"Expected at least 1 attempt on 403 URL, got {len(hits)}")
        self.assertLessEqual(len(hits), 2, f"Expected <=2 attempts on 403 URL, got {len(hits)}")
        assert_no_thumbnail_bytes(sess.downloads, fx)

    @e2e_meta("T2-07", "2", ("F-10",))
    def test_t2_07_redirect_302_outside_originals_rejected(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        orig_url = fx["jpg_orig"].url("originals")
        sess.routes.set_status(orig_url, 302, redirect_to=fx["thumb_736"].url("736x"))
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        sess.click_save_detail()
        self.assertTrue(
            sess.wait_until(lambda: any(r["url"] == orig_url for r in sess.gm.xhr_log), timeout_ms=3000),
            f"Expected GM_xmlhttpRequest fetch to {orig_url}",
        )
        sess.page.wait_for_timeout(350)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        assert_no_thumbnail_bytes(sess.downloads, fx)

    @e2e_meta("T2-08", "2", ("F-10",))
    def test_t2_08_spoofed_and_evil_host_originals_rejected(self) -> None:
        fx = get_fixtures()
        spoofs = [
            f"https://i.pinimg.com/736x/{fx['jpg_orig'].sharded_path}.jpg?x=/originals/a.jpg",
            f"https://i.pinimg.com/vwebp/{fx['jpg_orig'].sharded_path}.webp",
            f"https://i.pinimg.com/75x75_RS/{fx['jpg_orig'].sharded_path}.jpg",
            f"https://evil.example.com/originals/{fx['jpg_orig'].sharded_path}.jpg",
        ]
        for idx, spoof_url in enumerate(spoofs):
            sess = self.make_session(check_leaks_on_teardown=False)
            pid = f"10000000000002080{idx}"
            page_url = f"{pages.BASE_COM}/pin/{pid}/"
            sess.routes.set_html(
                page_url,
                pages.pin_detail_static_html(
                    pin_id=pid,
                    title=f"Spoof {idx}",
                    orig_url=spoof_url,
                    thumb_url=fx["thumb_736"].url("736x"),
                ),
            )
            sess.open(page_url)
            sess.select_tab("queue")
            before_text = sess.host_shadow_non_button_text()
            self.assertFalse(
                any(t["kind"] == "error" for t in sess.get_toasts()),
                f"Unexpected pre-existing error toast before saving spoof URL {spoof_url!r}",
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

            self.assertTrue(
                sess.wait_until(_saw_strict_failure, timeout_ms=3000),
                f"Expected strict failure notice for spoof URL {spoof_url!r}, got {sess.host_shadow_non_button_text()!r}",
            )
            sess.flush()
            self.assertEqual(len(sess.downloads), 0, f"Spoof URL accepted: {spoof_url}")
            bad_hits = [r for r in sess.gm.xhr_log if is_trap_xhr_url(r["url"], spoof_url)]
            self.assertEqual(
                bad_hits,
                [],
                f"Validator allowed GM_xmlhttpRequest to spoof URL {spoof_url}: {bad_hits}",
            )
            # Userscript MUST validate host before even issuing GM_xmlhttpRequest to evil.example.com
            self.assertEqual(sess.routes.unmocked_requests, [], f"Script contacted spoofed host: {spoof_url}")
            sess.close()
            self._sessions.remove(sess)

    @e2e_meta("T2-09", "2", ("F-15", "F-24"))
    def test_t2_09_carousel_slide2_403_partial_and_indexed(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.routes.set_status(
            fx["slide_2"].url("originals"),
            403,
            body=fx["err_xml_denied"].data,
            content_type="application/xml",
        )
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_CAROUSEL}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        names = sorted(d["name"] for d in dls)
        self.assertTrue(any("_01." in n for n in names))
        self.assertFalse(any("_02." in n for n in names))
        self.assertTrue(any("_03." in n for n in names))
        assert_no_thumbnail_bytes(dls, fx)
        self.assertTrue(
            sess.wait_until(
                lambda: (
                    sess.find_detail_button_info()["badge"] == "partial"
                    and re.search(r"(?<!\d)2\s*/\s*3(?!\d)", sess.find_detail_button_info()["badgeText"]) is not None
                ),
                timeout_ms=5000,
            )
        )

    @e2e_meta("T2-10", "2", ("F-15",))
    def test_t2_10_carousel_dom_only_fallback(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        url = f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_CAROUSEL}/"
        sess.routes.set_html(url, pages.pin_detail_carousel_html(variant="dom_only"))
        sess.open(url)
        sess.click_save_detail()
        dls = sess.wait_for_downloads(3, timeout_ms=8000)
        self.assertEqual(len(dls), 3)
        got = {sha256_hex(decode_download_bytes(d)) for d in dls}
        self.assertEqual(
            got,
            {fx["slide_1"].sha256, fx["slide_2"].sha256, fx["slide_3"].sha256},
        )
        sess.assert_no_page_errors()

    @e2e_meta("T2-11", "2", ("F-16",))
    def test_t2_11_story_mixed_preserves_order_and_partial_status(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STORY}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        # Page 1 is PNG (index 01), Page 2 is MP4 (index 02); match by index under concurrency
        for idx_str, want_sha in (("01", fx["slide_2"].sha256), ("02", fx["mp4_720p"].sha256)):
            hit = [d for d in dls if re.search(rf"(?:^|[_/\s-]){idx_str}(?:[_.\s-]|$)", d["name"])]
            self.assertEqual(len(hit), 1, f"Missing index {idx_str} in {[d['name'] for d in dls]}")
            self.assertEqual(sha256_hex(decode_download_bytes(hit[0])), want_sha)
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

    @e2e_meta("T2-12", "2", ("F-08",))
    def test_t2_12_animated_webp_preserved_in_png_and_jpg_modes(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        for fmt in ("png", "jpg"):
            sess.clear_download_logs()
            sess.set_format(fmt)
            sess.save_card(pages.PIN_HOME_WEBP_ANIM)
            dls = sess.wait_for_downloads(1)
            self.assertTrue(dls[0]["name"].lower().endswith(".webp"))
            raw = decode_download_bytes(dls[0])
            verify_animated_webp(raw, expected_duration_ms=120)
            self.assertEqual(sha256_hex(raw), fx["webp_anim"].sha256)

    @e2e_meta("T2-13", "2", ("F-07",))
    def test_t2_13_static_webp_rgba_to_jpg_white_and_jpg_passthrough(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        pid_webp = "100000000000021301"
        pid_jpg = "100000000000021302"
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": pid_webp,
                        "title": "RGBA WebP",
                        "board": {"name": "Home"},
                        "images": {
                            "orig": {"url": fx["webp_static_rgba"].url("originals"), "width": 100, "height": 80},
                            "736x": {"url": f"https://i.pinimg.com/736x/{fx['webp_static_rgba'].sharded_path}.jpg", "width": 40, "height": 30},
                        },
                    },
                    {
                        "id": pid_jpg,
                        "title": "Native JPG",
                        "board": {"name": "Home"},
                        "images": {
                            "orig": {"url": fx["jpg_orig"].url("originals"), "width": 160, "height": 120},
                            "736x": {"url": fx["jpg_orig"].url("736x"), "width": 40, "height": 30},
                        },
                    },
                ]
            ),
        )
        sess.open(f"{pages.BASE_COM}/")
        sess.set_format("jpg")

        # Static RGBA WebP (VP8L with byte[20]==0x2f!) MUST transcode to white-flattened JPG
        sess.save_card(pid_webp)
        dls = sess.wait_for_downloads(1)
        self.assertTrue(dls[0]["name"].lower().endswith((".jpg", ".jpeg")))
        jpg_img = verify_image_bytes(
            decode_download_bytes(dls[0]), "JPEG", (100, 80), check_white_corners=True
        )
        center = jpg_img.convert("RGB").getpixel((50, 40))
        # Fixture center fill is cyan-blue (40, 180, 220) — verify preserved non-white center
        self.assertGreater(center[2], center[0] + 100)
        self.assertGreater(center[1], center[0] + 80)

        # Static JPEG -> JPG MUST pass through byte-identical
        sess.clear_download_logs()
        sess.save_card(pid_jpg)
        dls2 = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls2[0])), fx["jpg_orig"].sha256)

    @e2e_meta("T2-14", "2", ("F-26",))
    def test_t2_14_malformed_import_json_rejected_cleanly(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_JPG)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        self.assertTrue(sess.wait_until(lambda: sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))

        for bad in ("{bad json", '{"foo": 1}', '{"schemaVersion":1,"records":"nope"}'):
            sess.reload()  # clears transient toasts & prior inline errors; also confirms persistence
            sess.select_tab("settings")
            before_text = sess.host_shadow_non_button_text()
            self.assertFalse(
                any(t["kind"] in ("error", "warning") for t in sess.get_toasts()),
                "Unexpected pre-existing error/warning toast before malformed import",
            )
            sess.import_history(bad, mode="replace")

            def _saw_import_error() -> bool:
                if any(t["kind"] in ("error", "warning") and t["text"].strip() for t in sess.get_toasts()):
                    return True
                return diff_has_import_error(before_text, sess.host_shadow_non_button_text())

            notice_seen = sess.wait_until(_saw_import_error, timeout_ms=3000)
            self.assertTrue(
                notice_seen,
                f"Expected error/warning toast or inline error for malformed import {bad!r}",
            )
            self.assertTrue(
                sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"],
                f"Existing history wiped by invalid import {bad!r}",
            )
            sess.assert_no_page_errors()

    @e2e_meta("T2-15", "2", ("F-26",))
    def test_t2_15_clear_history_cancel_keeps_confirm_clears(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_JPG)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        self.assertTrue(sess.wait_until(lambda: sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))

        sess.clear_history(confirm=False)
        sess.page.wait_for_timeout(150)
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])

        sess.clear_history(confirm=True)
        self.assertTrue(sess.wait_until(lambda: not sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))

    @e2e_meta("T2-16", "2", ("F-20",))
    def test_t2_16_zip_zero_success_suppresses_empty_archive(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": pages.PIN_BOARD_403,
                        "title": "Broken",
                        "board": {"name": "Broken"},
                        "images": {
                            "orig": {"url": f"https://i.pinimg.com/originals/{pages.FAIL_403_PATH}.jpg", "width": 100, "height": 100},
                            "736x": {"url": f"https://i.pinimg.com/736x/{pages.FAIL_403_PATH}.jpg", "width": 40, "height": 30},
                        },
                    }
                ]
            ),
        )
        sess.open(f"{pages.BASE_COM}/")
        sess.set_delivery("zip")
        sess.click_action("download-loaded")
        sess.select_tab("queue")
        self.assertTrue(
            sess.wait_until(lambda: "403" in sess.host_shadow_non_button_text(), timeout_ms=3000),
            "Expected 403 error in Queue for zero-success ZIP batch",
        )
        sess.flush()
        self.assertEqual(len(sess.downloads), 0, "Empty ZIP archive must never be downloaded")
        assert_no_thumbnail_bytes(sess.downloads, fx)

    @e2e_meta("T2-17", "2", ("F-20",))
    def test_t2_17_zip_case_insensitive_collision_dedup(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        p1, p2 = "100000000000021701", "100000000000021702"
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": p1,
                        "title": "Item",
                        "board": {"name": "Board"},
                        "images": {
                            "orig": {"url": fx["jpg_orig"].url("originals"), "width": 160, "height": 120},
                            "736x": {"url": fx["jpg_orig"].url("736x"), "width": 40, "height": 30},
                        },
                    },
                    {
                        "id": p2,
                        "title": "item",
                        "board": {"name": "board"},
                        "images": {
                            "orig": {"url": fx["slide_1"].url("originals"), "width": 160, "height": 100},
                            "736x": {"url": fx["slide_1"].url("736x"), "width": 40, "height": 30},
                        },
                    },
                ]
            ),
        )
        sess.open(f"{pages.BASE_COM}/")
        # Template omits pinId so both resolve to identical case-insensitive path!
        sess.set_template("{board}/{title}")
        sess.set_delivery("zip")
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(1, timeout_ms=8000)
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertEqual(len(entries), 2)
        lowered = [k.lower() for k in entries.keys()]
        self.assertEqual(len(set(lowered)), 2)
        self.assertTrue(any("(2)" in k or "_2" in k or "-2" in k for k in entries.keys()))

    @e2e_meta("T2-18", "2", ("F-31",))
    def test_t2_18_s_hotkey_suppression_matrix(self) -> None:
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
        sess.hover_card(pages.PIN_SEARCH_OBFUSCATED)

        # 1. Light-DOM inputs: search input, textarea, select, contentEditable
        sess.page.evaluate(
            """() => {
              const box = document.createElement('div');
              box.innerHTML = '<textarea id="e2e-ta"></textarea><select id="e2e-sel"><option>a</option></select><div id="e2e-ce" contenteditable="true">hi</div>';
              document.body.appendChild(box);
            }"""
        )
        for sel in ('input[name="searchBoxInput"]', "#e2e-ta", "#e2e-sel", "#e2e-ce"):
            sess.page.locator(sel).focus()
            sess.page.keyboard.press("s")

        # Blur #e2e-ce so modifier/IME/repeat checks test hotkey filtering, not editable-focus suppression
        sess.page.evaluate("() => document.activeElement && document.activeElement.blur && document.activeElement.blur()")
        still_editable = sess.page.evaluate(
            """() => {
              const el = document.activeElement;
              return Boolean(el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)));
            }"""
        )
        self.assertFalse(still_editable, "Expected active element to be blurred before modifier/IME/repeat checks")

        # 2. Modifiers, IME composing, keyCode 229, repeat (dispatched on document.body so both document & window listeners fire)
        sess.hover_card(pages.PIN_SEARCH_OBFUSCATED)
        for mod in ("Control+s", "Meta+s", "Alt+s", "Shift+s"):
            sess.page.keyboard.press(mod)

        sess.page.evaluate(
            """() => {
              document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', isComposing: true, bubbles: true, cancelable: true }));
              const ev229 = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', bubbles: true, cancelable: true });
              Object.defineProperty(ev229, 'keyCode', { value: 229 });
              document.body.dispatchEvent(ev229);
              document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', repeat: true, bubbles: true, cancelable: true }));
            }"""
        )
        sess.page.wait_for_timeout(250)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)

        # 3. Shadow DOM input suppression on a /pin/<id>/ detail page (no hover needed so missing composedPath() FAILS!)
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/")
        sess.find_detail_button_info()
        sess.select_tab("settings")
        sess.host_locator('[data-ps-input="template"]').first.focus()
        sess.page.keyboard.press("s")
        # 4. Hotkey toggle OFF also suppresses plain 's' on detail page
        sess.host_locator('[data-ps-toggle="hotkey-enabled"]').first.click()
        sess.close_panel()
        sess.page.keyboard.press("s")
        sess.page.wait_for_timeout(250)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)

        # 5. Positive control: re-enable hotkey, blur outside input, press plain 's' -> saves detail Pin!
        sess.select_tab("settings")
        sess.host_locator('[data-ps-toggle="hotkey-enabled"]').first.click()
        sess.close_panel()
        sess.page.evaluate("() => document.activeElement && document.activeElement.blur && document.activeElement.blur()")
        sess.page.keyboard.press("s")
        dls = sess.wait_for_downloads(1, timeout_ms=5000)
        self.assertEqual(len(dls), 1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)

    @e2e_meta("T2-19", "2", ("F-32",))
    def test_t2_19_download_mode_native_and_disabled(self) -> None:
        fx = get_fixtures()
        # 1. native mode + subfolder template shows native/flatten notice
        sess_nat = self.make_session(download_mode="native")
        sess_nat.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess_nat.select_tab("settings")
        before_text = sess_nat.host_shadow_non_button_text()
        before_toasts = {(t["kind"], t["text"]) for t in sess_nat.get_toasts()}
        sess_nat.set_template("{board}/{title}_{pinId}")

        def _saw_nat_flatten_notice() -> bool:
            if diff_has_flatten_notice(before_text, sess_nat.host_shadow_non_button_text()):
                return True
            return any(
                (t["kind"], t["text"]) not in before_toasts
                and has_flatten_notice(t["text"])
                for t in sess_nat.get_toasts()
            )

        self.assertTrue(
            sess_nat.wait_until(_saw_nat_flatten_notice, timeout_ms=3000),
            "Expected native/flattening notice after selecting a '/' template in native downloadMode",
        )
        sess_nat.close()
        self._sessions.remove(sess_nat)

        # 2. disabled mode falls back to <a> blob download flattening '/'
        sess_dis = self.make_session(download_mode="disabled")
        sess_dis.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess_dis.set_template("{board}/{title}_{pinId}")
        sess_dis.save_card(pages.PIN_BOARD_JPG)
        dls = sess_dis.wait_for_downloads(1, timeout_ms=6000)
        self.assertEqual(len(dls), 1)
        self.assertEqual(dls[0]["via"], "anchor_blob")
        self.assertNotIn("/", dls[0]["name"])
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)

    @e2e_meta("T2-20", "2", ("F-42", "F-05"))
    def test_t2_20_empty_board_and_soft404_graceful(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/empty-board/")
        sess.open_panel()
        dl_loaded = sess.host_locator('[data-ps-action="download-loaded"]').first
        self.assertTrue(
            dl_loaded.is_disabled(),
            "download-loaded button must be disabled when 0 Pins are loaded",
        )
        self.assertIn("(0)", dl_loaded.text_content() or "")
        sess.page.wait_for_timeout(250)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        sess.assert_no_page_errors()

        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_SOFT404}/")
        sess.page.wait_for_timeout(250)
        sess.flush()
        detail_btn_count = sess.page.evaluate(
            """() => {
              let n = 0;
              function walk(r) {
                if (!r) return;
                n += r.querySelectorAll('[data-ps-action="save-detail"]').length;
                r.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) walk(el.shadowRoot); });
              }
              walk(document);
              return n;
            }"""
        )
        self.assertEqual(detail_btn_count, 0, "Detail save button must not mount on soft-404 Pin page")
        self.assertEqual(len(sess.downloads), 0)
        sess.assert_no_page_errors()

    @e2e_meta("T2-21", "2", ("F-35",))
    def test_t2_21_runtime_hostname_prefix_guard_all_non_com_tlds(self) -> None:
        excluded_hosts = (
            "accounts.pinterest.jp",
            "business.pinterest.de",
            "developers.pinterest.fr",
            "policy.pinterest.co.uk",
            "help.pinterest.jp",
        )
        for host in excluded_hosts:
            sess = self.make_session(respect_matches=False)
            sess.open(f"https://{host}/")
            self.assertFalse(
                sess.host_exists(),
                f"Userscript mounted on excluded host {host!r} despite runtime guard",
            )
            self.assertEqual(
                len(sess.get_menu_commands()),
                0,
                f"GM menu registered on excluded host {host!r}",
            )
            sess.assert_no_page_errors()
            sess.close()
            self._sessions.remove(sess)

    @e2e_meta("T2-22", "2", ("F-39", "F-32"))
    def test_t2_22_request_and_download_contract_safety_audit(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_API_ONLY}/")
        sess.click_save_detail()
        dls1 = sess.wait_for_downloads(1, timeout_ms=8000)
        self.assertEqual(len(dls1), 1)
        self.assertGreater(len(sess.gm.xhr_log), 0)
        self.assertGreater(len(sess.gm.gm_downloads), 0)
        sess.check_xhr_timeout_invariants()
        sess.check_download_invariants()

        sess.open(f"{pages.BASE_COM}/")
        sess.save_card(pages.PIN_HOME_JPG)
        dls2 = sess.wait_for_downloads(2, timeout_ms=6000)
        self.assertEqual(len(dls2), 2)
        sess.check_xhr_timeout_invariants()
        sess.check_download_invariants()

"""Tier 4 multi-step real-world E2E user journey tests (T4-01 through T4-07)."""

from __future__ import annotations

import re

from gm_shim import DownloadFailureRule
from harness import (
    EXPECTED_45_MATCHES,
    E2ETestCase,
    assert_no_thumbnail_bytes,
    decode_download_bytes,
    diff_has_flatten_notice,
    e2e_meta,
    get_userscript_text,
    has_batch_count,
    has_flatten_notice,
    parse_userscript_header,
    verify_animated_gif,
    verify_image_bytes,
    verify_mp4_bytes,
    verify_zip_bytes,
)
from media_fixtures import get_fixtures, sha256_hex
import pages


class TestTier4Scenarios(E2ETestCase):
    """7 complete end-to-end user journeys validating full workflows."""

    @e2e_meta("T4-01", "4", ("F-05", "F-11", "F-12", "F-15", "F-20", "F-23", "F-24", "F-36", "F-40"))
    def test_t4_01_board_archivist_journey(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.set_language("en")
        sess.select_tab("settings")
        sess.host_locator('[data-ps-preset="1"]').first.click()
        self.assertEqual(
            sess.host_locator('[data-ps-input="template"]').first.input_value(),
            "{board}/{title}_{pinId}",
        )
        sess.set_delivery("zip")
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(1, timeout_ms=12000)
        self.assertEqual(len(dls), 1)
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertEqual(len(entries), 5)
        self.assertTrue(all(re.match(r"^Architecture[\s_]+Refs/", p) for p in entries))
        self.assertTrue(all(pages.PIN_MORE_IDEAS_1 not in p for p in entries))
        self.assertTrue(all(pages.PIN_MORE_IDEAS_2 not in p for p in entries))
        self.assertTrue(all(pages.PIN_BOARD_403 not in p for p in entries))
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
        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_DIFF_HASH)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_CAROUSEL)["saved"])
        self.assertFalse(sess.card_overlay_state(pages.PIN_BOARD_403)["saved"])
        sess.assert_no_page_errors()

    @e2e_meta("T4-02", "4", ("F-06", "F-07", "F-08", "F-24", "F-31"))
    def test_t4_02_designer_png_to_jpg_and_transparency_journey(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.set_format("jpg")
        sess.close_panel()

        # Hotkey S on alpha PNG -> white-flattened JPG
        sess.hover_card(pages.PIN_HOME_PNG_ALPHA)
        sess.page.keyboard.press("s")
        dls = sess.wait_for_downloads(1)
        verify_image_bytes(decode_download_bytes(dls[0]), "JPEG", (100, 100), check_white_corners=True)

        # Hover save GIF -> untouched GIF89a (3 frames)
        sess.clear_download_logs()
        sess.save_card(pages.PIN_HOME_GIF)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(verify_animated_gif(decode_download_bytes(dls[0]), min_frames=3), 3)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["gif_anim"].sha256)

        # Hover save static JPEG -> byte-identical pass-through
        sess.clear_download_logs()
        sess.save_card(pages.PIN_HOME_JPG)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)

        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_PNG_ALPHA)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_GIF)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_JPG)["saved"])
        sess.assert_no_page_errors()

    @e2e_meta("T4-03", "4", ("F-02", "F-14", "F-17", "F-18", "F-29", "F-31", "F-42"))
    def test_t4_03_video_and_hls_creator_journey(self) -> None:
        fx = get_fixtures()
        hls_url = fx["hls_m3u8"].url("videos/mc/hls", host="v1.pinimg.com")
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_VIDEO_MP4}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1)
        verify_mp4_bytes(decode_download_bytes(dls[0]), fx["mp4_1080p"].sha256)

        # Navigate to silent looping GIF-MP4 detail page
        sess.clear_download_logs()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_VIDEO_GIF}/")
        sess.find_detail_button_info()
        sess.page.keyboard.press("s")
        dls = sess.wait_for_downloads(1)
        verify_mp4_bytes(decode_download_bytes(dls[0]), fx["mp4_gif_loop"].sha256)
        assert_no_thumbnail_bytes(dls, fx)

        # Navigate to HLS-only pin -> sticky toast + queue + Copy URL
        sess.clear_download_logs()
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_HLS_ONLY}/")
        sess.click_save_detail()
        self.assertTrue(
            sess.wait_until(
                lambda: any(hls_url in t["text"] for t in sess.get_toasts()),
                timeout_ms=3000,
            ),
            "Expected sticky HLS toast containing .m3u8 URL",
        )
        self.assertEqual(len(sess.downloads), 0)
        toasts = " ".join(t["text"] for t in sess.get_toasts())
        self.assertIn(hls_url, toasts)
        self.assertRegex(toasts, r"ffmpeg|yt-dlp")
        self.assertTrue(sess.click_toast_copy())
        sess.flush()
        self.assertEqual(sess.gm.clipboard_log[-1]["text"], hls_url)
        sess.assert_no_page_errors()

    @e2e_meta("T4-04", "4", ("F-12", "F-19", "F-25", "F-26", "F-28"))
    def test_t4_04_resilient_recovery_and_history_portability_journey(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        transient_url = f"https://i.pinimg.com/originals/{pages.BOARD_JPG_PATH}.jpg"
        sess.routes.set_status(transient_url, 503, body=b"Busy", content_type="text/plain")
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.open_panel()
        sess.click_action("download-loaded")
        # Diff-hash PNG + 3 carousel slides = 4 succeeded; board JPG (503) & board 403 failed
        dls = sess.wait_for_downloads(4, timeout_ms=10000)
        self.assertEqual(len(dls), 4)
        assert_no_thumbnail_bytes(dls, fx)

        # Restore transient 503 -> 200, retry failed -> transient recovers, 403 remains failed
        sess.routes.set_status(transient_url, 200, body=fx["jpg_orig"].data, content_type="image/jpeg")
        sess.clear_download_logs()
        sess.select_tab("queue")
        sess.host_locator('[data-ps-action="retry-failed"]').first.click()
        dls_retry = sess.wait_for_downloads(1, timeout_ms=6000)
        self.assertEqual(len(dls_retry), 1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls_retry[0])), fx["jpg_orig"].sha256)
        self.assertFalse(sess.card_overlay_state(pages.PIN_BOARD_403)["saved"])

        # Export -> Clear cancel keeps -> Clear confirm empties -> reload -> Import replace -> skip-saved batch skips restored
        sess.clear_download_logs()
        sess.select_tab("settings")
        sess.host_locator('[data-ps-action="export-history"]').first.click()
        exported = decode_download_bytes(sess.wait_for_downloads(1)[0]).decode("utf-8")
        sess.clear_history(confirm=False)
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        sess.clear_history(confirm=True)
        self.assertTrue(sess.wait_until(lambda: not sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))
        sess.reload()
        self.assertFalse(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        sess.import_history(exported, mode="replace")
        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_DIFF_HASH)["saved"])

        sess.clear_download_logs()
        sess.click_action("download-loaded")
        sess.page.wait_for_timeout(500)
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        sess.assert_no_page_errors()

    @e2e_meta("T4-05", "4", ("F-04", "F-23", "F-32", "F-38"))
    def test_t4_05_restricted_native_download_mode_journey(self) -> None:
        fx = get_fixtures()
        sess = self.make_session(
            download_mode="native",
            failure_rules=[DownloadFailureRule(error="not_whitelisted", ext=".webp")],
        )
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
        sess.select_tab("settings")
        before_text = sess.host_shadow_non_button_text()
        before_toasts = {(t["kind"], t["text"]) for t in sess.get_toasts()}
        sess.set_template("{board}/{title}_{pinId}")

        def _saw_flatten_notice() -> bool:
            if diff_has_flatten_notice(before_text, sess.host_shadow_non_button_text()):
                return True
            return any(
                (t["kind"], t["text"]) not in before_toasts
                and has_flatten_notice(t["text"])
                for t in sess.get_toasts()
            )

        self.assertTrue(
            sess.wait_until(_saw_flatten_notice, timeout_ms=3000),
            "Expected native/flattening notice after selecting a '/' template in native downloadMode",
        )
        sess.select_tab("actions")
        sess.click_action("toggle-batch-select")
        sess.select_card(pages.PIN_SEARCH_MISLABELED)
        sess.select_card(pages.PIN_SEARCH_SENT)
        sess.click_action("invert-select")
        # Now e1_ (JPG) + SEO (WebP) are selected
        sess.click_action("download-selected")
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        sess.flush()
        webp_dl = [d for d in sess.downloads if d["name"].lower().endswith(".webp")][0]
        self.assertEqual(webp_dl["via"], "anchor_blob")
        self.assertNotIn("/", webp_dl["name"])
        self.assertEqual(sha256_hex(decode_download_bytes(webp_dl)), fx["webp_static"].sha256)
        rd = webp_dl.get("revokeDelayMs")
        # Note: T1-32 waits past 5000ms to assert revokeDelayMs is not None and >= 5000.0
        self.assertTrue(rd is None or rd >= 5000.0, f"Premature revokeObjectURL delay: {rd}ms")
        e1_api = [
            r
            for r in sess.gm.xhr_log
            if "/resource/PinResource/get/" in r["url"] and pages.PIN_SEARCH_OBFUSCATED in r["url"]
        ]
        self.assertEqual(len(e1_api), 0)
        sess.assert_no_page_errors()

    @e2e_meta("T4-06", "4", ("F-35", "F-37"))
    def test_t4_06_multi_tld_and_subdomain_safety_journey(self) -> None:
        fx = get_fixtures()
        hdr = parse_userscript_header(get_userscript_text())
        self.assertEqual(set(hdr.get_all("match")), set(EXPECTED_45_MATCHES))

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
        self.assertEqual(
            sha256_hex(decode_download_bytes(sess_jp.wait_for_downloads(1)[0])),
            fx["jpg_orig"].sha256,
        )
        sess_jp.assert_no_page_errors()

        sess_apex = self.make_session()
        sess_apex.open(f"{pages.BASE_APEX}/")
        self.assertTrue(sess_apex.host_exists())
        sess_apex.assert_no_page_errors()

        for host in ("accounts.pinterest.com", "accounts.pinterest.jp", "business.pinterest.de"):
            sess_ex = self.make_session(respect_matches=False)
            sess_ex.open(f"https://{host}/")
            self.assertFalse(sess_ex.host_exists())
            self.assertEqual(len(sess_ex.get_menu_commands()), 0)
            sess_ex.assert_no_page_errors()
            sess_ex.close()
            self._sessions.remove(sess_ex)

    @e2e_meta("T4-07", "4", ("F-16", "F-24", "F-41"))
    def test_t4_07_gated_discovery_and_story_pin_journey(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/search/pins/?q=gated")
        sess.open_panel()
        sess.click_action("toggle-batch-select")
        sess.click_action("select-all")
        text = sess.host_shadow_text()
        self.assertTrue(
            has_batch_count(text, 4, 4),
            f"Expected batch count 4/4 in {text!r}",
        )
        sess.click_action("clear-select")

        # Duplicate checkbox sync
        sess.select_card(pages.PIN_GATED_DUP, index=0)
        self.assertTrue(sess.card_overlay_state(pages.PIN_GATED_DUP, index=1)["checked"])

        # Save Story Pin -> 2/4 partial (PNG + MP4 valid, HLS flagged, 403 skipped)
        sess.save_card(pages.PIN_DETAIL_STORY)
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        got = {sha256_hex(decode_download_bytes(d)) for d in dls}
        self.assertEqual(got, {fx["slide_2"].sha256, fx["mp4_720p"].sha256})
        assert_no_thumbnail_bytes(dls, fx)
        self.assertTrue(
            sess.wait_until(
                lambda: (
                    sess.card_overlay_state(pages.PIN_DETAIL_STORY)["partial"]
                    and re.search(r"(?<!\d)2\s*/\s*4(?!\d)", sess.card_overlay_state(pages.PIN_DETAIL_STORY)["partialText"]) is not None
                ),
                timeout_ms=5000,
            )
        )
        sess.assert_no_page_errors()

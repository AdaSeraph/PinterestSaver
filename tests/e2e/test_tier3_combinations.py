"""Tier 3 opaque-box pairwise cross-feature combination tests (T3-01 through T3-12)."""

from __future__ import annotations

import re

from gm_shim import DownloadFailureRule
from harness import (
    E2ETestCase,
    decode_download_bytes,
    e2e_meta,
    verify_animated_gif,
    verify_image_bytes,
    verify_mp4_bytes,
    verify_zip_bytes,
)
from media_fixtures import get_fixtures, sha256_hex
import pages


class TestTier3Combinations(E2ETestCase):
    """12 pairwise combinations exercising interactions across layers."""

    @e2e_meta("T3-01", "3", ("F-07", "F-08", "F-09", "F-20", "F-23"))
    def test_t3_01_jpg_zip_subfolder_mixed_media(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        p_png, p_gif, p_jpg, p_vid = (
            "100000000000030101",
            "100000000000030102",
            "100000000000030103",
            "100000000000030104",
        )
        vid_rec = pages.make_video_mp4_record(p_vid)
        vid_rec["board"] = {"name": "Mixed"}
        sess.routes.set_html(
            f"{pages.BASE_COM}/",
            pages.home_feed_html(
                [
                    {
                        "id": p_png,
                        "title": "Alpha",
                        "board": {"name": "Mixed"},
                        "images": {
                            "orig": {"url": fx["png_alpha"].url("originals"), "width": 100, "height": 100},
                            "736x": {"url": f"https://i.pinimg.com/736x/{fx['png_alpha'].sharded_path}.jpg", "width": 40, "height": 30},
                        },
                    },
                    {
                        "id": p_gif,
                        "title": "Anim",
                        "board": {"name": "Mixed"},
                        "is_gif": True,
                        "images": {
                            "orig": {"url": fx["gif_anim"].url("originals"), "width": 48, "height": 48},
                            "736x": {"url": f"https://i.pinimg.com/736x/{fx['gif_anim'].sharded_path}.jpg", "width": 40, "height": 30},
                        },
                    },
                    {
                        "id": p_jpg,
                        "title": "Native",
                        "board": {"name": "Mixed"},
                        "images": {
                            "orig": {"url": fx["jpg_orig"].url("originals"), "width": 160, "height": 120},
                            "736x": {"url": fx["jpg_orig"].url("736x"), "width": 40, "height": 30},
                        },
                    },
                    vid_rec,
                ]
            ),
        )
        sess.open(f"{pages.BASE_COM}/")
        sess.set_template("{board}/{title}_{pinId}")
        sess.set_format("jpg")
        sess.set_delivery("zip")
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(1, timeout_ms=10000)
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertEqual(len(entries), 4)
        self.assertTrue(all(p.startswith("Mixed/") for p in entries))

        by_id = {k: v for k, v in entries.items()}
        png_out = [v for k, v in by_id.items() if p_png in k][0]
        gif_out = [v for k, v in by_id.items() if p_gif in k][0]
        jpg_out = [v for k, v in by_id.items() if p_jpg in k][0]
        vid_out = [v for k, v in by_id.items() if p_vid in k][0]

        verify_image_bytes(png_out, "JPEG", (100, 100), check_white_corners=True)
        self.assertEqual(verify_animated_gif(gif_out, min_frames=3), 3)
        self.assertEqual(sha256_hex(jpg_out), fx["jpg_orig"].sha256)
        verify_mp4_bytes(vid_out, fx["mp4_1080p"].sha256)

    @e2e_meta("T3-02", "3", ("F-07", "F-08", "F-15", "F-20"))
    def test_t3_02_png_carousel_zip(self) -> None:
        # Use board batch multi-select on PIN_BOARD_CAROUSEL (slide_1 JPG + slide_2 PNG + slide_3 GIF)
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.set_format("png")
        sess.set_delivery("zip")
        sess.click_action("toggle-batch-select")
        sess.select_card(pages.PIN_BOARD_CAROUSEL)
        sess.click_action("download-selected")
        dls = sess.wait_for_downloads(1, timeout_ms=10000)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".zip"))
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertEqual(len(entries), 3)

        s1 = [v for k, v in entries.items() if "_01." in k and k.lower().endswith(".png")][0]
        s2 = [v for k, v in entries.items() if "_02." in k and k.lower().endswith(".png")][0]
        s3 = [v for k, v in entries.items() if "_03." in k and k.lower().endswith(".gif")][0]
        verify_image_bytes(s1, "PNG", (160, 100))
        self.assertEqual(sha256_hex(s2), fx["slide_2"].sha256)
        self.assertEqual(verify_animated_gif(s3, min_frames=2), 2)

    @e2e_meta("T3-03", "3", ("F-05", "F-24", "F-25"))
    def test_t3_03_skip_saved_skips_complete_but_retries_partial_carousel(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        s2_url = fx["slide_2"].url("originals")
        sess.routes.set_status(s2_url, 403, body=fx["err_xml_denied"].data, content_type="application/xml")
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")

        # Complete board JPG + partial carousel (2/3)
        sess.save_card(pages.PIN_BOARD_JPG)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        sess.clear_download_logs()
        sess.save_card(pages.PIN_BOARD_CAROUSEL)
        self.assertEqual(len(sess.wait_for_downloads(2, timeout_ms=8000)), 2)
        self.assertTrue(sess.wait_until(lambda: sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))
        self.assertTrue(
            sess.wait_until(
                lambda: sess.card_overlay_state(pages.PIN_BOARD_CAROUSEL)["partial"],
                timeout_ms=5000,
            )
        )

        # Restore slide 2 and run batch with Skip Saved ON (default)
        sess.routes.set_status(s2_url, 200, body=fx["slide_2"].data, content_type="image/png")
        sess.clear_download_logs()
        sess.click_action("download-loaded")
        self.assertTrue(
            sess.wait_until(
                lambda: (
                    sess.card_overlay_state(pages.PIN_BOARD_CAROUSEL)["saved"]
                    and sess.card_overlay_state(pages.PIN_BOARD_DIFF_HASH)["saved"]
                ),
                timeout_ms=10000,
            )
        )
        sess.flush()
        dls = sess.downloads
        self.assertGreaterEqual(len(dls), 2)
        names = " ".join(d["name"] for d in dls)
        got_shas = {sha256_hex(decode_download_bytes(d)) for d in dls}
        self.assertNotIn(pages.PIN_BOARD_JPG, names)
        self.assertIn(pages.PIN_BOARD_CAROUSEL, names)
        self.assertIn(pages.PIN_BOARD_DIFF_HASH, names)
        self.assertIn(fx["slide_2"].sha256, got_shas)
        self.assertIn(fx["png_diff_hash"].sha256, got_shas)
        self.assertFalse(sess.card_overlay_state(pages.PIN_BOARD_403)["saved"])

    @e2e_meta("T3-04", "3", ("F-21", "F-30", "F-36", "F-40"))
    def test_t3_04_en_gm_menu_zip_excludes_more_ideas(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.set_language("en")
        sess.flush()
        cmds = sess.get_menu_commands()
        menus = " | ".join(m["name"] for m in cmds)
        self.assertRegex(menus, r"ZIP|Sequential|Delivery")
        # Prefer an explicit ZIP menu command if separate commands exist; otherwise toggle delivery
        if any(re.search(r"\bZIP\b", m["name"], re.I) for m in cmds):
            sess.invoke_menu_command(r"\bZIP\b")
        else:
            sess.invoke_menu_command(r"Sequential|Delivery")
        sess.select_tab("actions")
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(1, timeout_ms=10000)
        self.assertEqual(len(dls), 1)
        self.assertTrue(dls[0]["name"].lower().endswith(".zip"))
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertTrue(all(pages.PIN_MORE_IDEAS_1 not in k for k in entries))
        self.assertTrue(all(pages.PIN_MORE_IDEAS_2 not in k for k in entries))
        self.assertEqual(len(entries), 5)

    @e2e_meta("T3-05", "3", ("F-24", "F-31", "F-37", "F-38"))
    def test_t3_05_hotkey_e1_card_passive_xhr_persists_reload(self) -> None:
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
        sess.hover_card(pages.PIN_SEARCH_OBFUSCATED)
        sess.page.keyboard.press("s")
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)
        e1_calls = [
            r
            for r in sess.gm.xhr_log
            if "/resource/PinResource/get/" in r["url"] and pages.PIN_SEARCH_OBFUSCATED in r["url"]
        ]
        self.assertEqual(len(e1_calls), 0)
        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_SEARCH_OBFUSCATED)["saved"])

    @e2e_meta("T3-06", "3", ("F-19", "F-23", "F-32"))
    def test_t3_06_not_whitelisted_subfolder_sequential_batch_pacing(self) -> None:
        sess = self.make_session(
            failure_rules=[DownloadFailureRule(error="not_whitelisted", all_requests=True)]
        )
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.set_template("{board}/{title}_{pinId}")
        sess.select_tab("actions")
        sess.click_action("toggle-batch-select")
        sess.select_card(pages.PIN_BOARD_JPG)
        sess.select_card(pages.PIN_BOARD_DIFF_HASH)
        sess.click_action("download-selected")
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertEqual(len(dls), 2)
        sess.flush()
        for dl in sess.downloads:
            self.assertEqual(dl["via"], "anchor_blob")
            self.assertNotIn("/", dl["name"])
            rd = dl.get("revokeDelayMs")
            # Note: T1-32 waits past 5000ms to assert revokeDelayMs is not None and >= 5000.0
            self.assertTrue(rd is None or rd >= 5000.0, f"Premature revokeObjectURL delay: {rd}ms")
        gap = sess.downloads[1]["dispatchedAt"] - sess.downloads[0]["dispatchedAt"]
        self.assertGreaterEqual(gap, 145.0)

    @e2e_meta("T3-07", "3", ("F-02", "F-25", "F-42"))
    def test_t3_07_spa_board_to_detail_save_and_back_syncs_badge(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        # Simulate SPA navigation to board pin detail
        sess.page.evaluate(
            f"""() => {{
              const board = document.querySelector('header[data-test-id="board-header"]');
              const main = document.querySelector('section[data-test-id="board-feed"]');
              const more = document.querySelector('section[data-test-id="more-ideas-section"]');
              window.__savedDom = [board.outerHTML, main.outerHTML, more.outerHTML];
              board.style.display = 'none';
              main.style.display = 'none';
              more.style.display = 'none';
              const detail = document.createElement('div');
              detail.id = 'spa-detail';
              detail.setAttribute('data-test-id', 'CloseupDetails');
              detail.innerHTML = '<h1>Concrete Villa</h1><div data-test-id="pin-closeup-image"><img src="https://i.pinimg.com/736x/{pages.BOARD_JPG_PATH}.jpg"></div>';
              document.body.appendChild(detail);
              history.pushState({{}}, '', '/pin/{pages.PIN_BOARD_JPG}/');
            }}"""
        )
        sess.page.wait_for_timeout(150)
        self.assertEqual(sess.find_detail_button_info()["pinId"], pages.PIN_BOARD_JPG)
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1)
        self.assertEqual(len(dls), 1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)

        # Return to board via popstate + urlchange
        sess.page.evaluate(
            """() => {
              const d = document.getElementById('spa-detail');
              if (d) d.remove();
              document.querySelector('header[data-test-id="board-header"]').style.display = '';
              document.querySelector('section[data-test-id="board-feed"]').style.display = '';
              document.querySelector('section[data-test-id="more-ideas-section"]').style.display = '';
              history.back();
            }"""
        )
        sess.emit_urlchange(f"{pages.BASE_COM}/alice/architecture-refs/")
        self.assertEqual(
            sess.page.locator('#pinterest-saver-root[data-ps-host="true"]').count(), 1
        )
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
            "Detail save button remained mounted after returning to board",
        )
        self.assertTrue(
            sess.wait_until(lambda: sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        )

    @e2e_meta("T3-08", "3", ("F-12", "F-28"))
    def test_t3_08_transient_503_retry_failed_recovers(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        target = f"https://i.pinimg.com/originals/{pages.BOARD_JPG_PATH}.jpg"
        sess.routes.set_status(target, 503, body=b"Service Unavailable", content_type="text/plain")
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_JPG)
        sess.select_tab("queue")
        self.assertTrue(sess.wait_until(lambda: "503" in sess.host_shadow_text(), timeout_ms=3000))
        sess.flush()
        self.assertEqual(len(sess.downloads), 0)
        self.assertFalse(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])

        sess.routes.set_status(target, 200, body=fx["jpg_orig"].data, content_type="image/jpeg")
        sess.host_locator('[data-ps-action="retry-failed"]').first.click()
        dls = sess.wait_for_downloads(1, timeout_ms=5000)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)
        self.assertTrue(sess.wait_until(lambda: sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))

    @e2e_meta("T3-09", "3", ("F-24", "F-25", "F-26"))
    def test_t3_09_history_export_clear_import_honors_skip_saved(self) -> None:
        fx = get_fixtures()
        s2_url = fx["slide_2"].url("originals")
        sess = self.make_session()
        sess.routes.set_status(
            s2_url, 403, body=fx["err_xml_denied"].data, content_type="application/xml"
        )
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.save_card(pages.PIN_BOARD_JPG)
        self.assertEqual(len(sess.wait_for_downloads(1)), 1)
        sess.clear_download_logs()
        sess.save_card(pages.PIN_BOARD_CAROUSEL)
        self.assertEqual(len(sess.wait_for_downloads(2, timeout_ms=8000)), 2)

        sess.clear_download_logs()
        sess.select_tab("settings")
        sess.host_locator('[data-ps-action="export-history"]').first.click()
        exp_text = decode_download_bytes(sess.wait_for_downloads(1)[0]).decode("utf-8")

        sess.clear_history(confirm=True)
        self.assertTrue(sess.wait_until(lambda: not sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"]))
        sess.import_history(exp_text, mode="replace")
        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_JPG)["saved"])
        self.assertTrue(sess.card_overlay_state(pages.PIN_BOARD_CAROUSEL)["partial"])

        # Restore slide 2, then with skip-saved ON: board JPG skipped, diff-hash downloaded & carousel retried
        sess.routes.set_status(s2_url, 200, body=fx["slide_2"].data, content_type="image/png")
        sess.clear_download_logs()
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(2, timeout_ms=8000)
        self.assertGreaterEqual(len(dls), 2)
        self.assertTrue(
            sess.wait_until(
                lambda: (
                    sess.card_overlay_state(pages.PIN_BOARD_CAROUSEL)["saved"]
                    and sess.card_overlay_state(pages.PIN_BOARD_DIFF_HASH)["saved"]
                ),
                timeout_ms=8000,
            )
        )
        sess.flush()
        dls = sess.downloads
        names = " ".join(d["name"] for d in dls)
        got_shas = {sha256_hex(decode_download_bytes(d)) for d in dls}
        self.assertNotIn(pages.PIN_BOARD_JPG, names)
        self.assertIn(pages.PIN_BOARD_DIFF_HASH, names)
        self.assertIn(pages.PIN_BOARD_CAROUSEL, names)
        self.assertIn(fx["png_diff_hash"].sha256, got_shas)
        self.assertIn(fx["slide_2"].sha256, got_shas)

    @e2e_meta("T3-10", "3", ("F-04", "F-18", "F-20", "F-41"))
    def test_t3_10_gated_invert_selection_zip_excludes_hls_only(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/search/pins/?q=gated")
        sess.open_panel()
        sess.set_delivery("zip")
        sess.click_action("toggle-batch-select")
        sess.select_card(pages.PIN_GATED_DUP, index=0)
        sess.select_card(pages.PIN_DETAIL_STORY)
        sess.click_action("invert-select")
        # Inverted selection should contain GATED_STRUCT + HLS_ONLY
        sess.click_action("download-selected")
        dls = sess.wait_for_downloads(1, timeout_ms=8000)
        self.assertEqual(len(dls), 1)
        entries = verify_zip_bytes(decode_download_bytes(dls[0]))
        self.assertEqual(len(entries), 1)
        self.assertEqual(sha256_hex(next(iter(entries.values()))), fx["png_opaque"].sha256)
        sess.select_tab("queue")
        self.assertTrue(
            sess.wait_until(lambda: ".m3u8" in sess.host_shadow_text(), timeout_ms=3000)
        )

    @e2e_meta("T3-11", "3", ("F-11", "F-39"))
    def test_t3_11_api_only_strict_csp_connect_self_bypasses_via_gm_xhr(self) -> None:
        fx = get_fixtures()
        sess = self.make_session(csp_mode="strict_api_only")
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_API_ONLY}/")
        sess.click_save_detail()
        dls = sess.wait_for_downloads(1, timeout_ms=8000)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["png_diff_hash"].sha256)
        sess.routes.assert_resource_headers("/resource/PinResource/get/")
        sess.check_xhr_timeout_invariants()
        hits = [
            r
            for r in sess.gm.xhr_log
            if r["url"] == fx["png_diff_hash"].url("originals") and r["method"] == "GET"
        ]
        self.assertEqual(len(hits), 1)

    @e2e_meta("T3-12", "3", ("F-07", "F-22", "F-23", "F-36"))
    def test_t3_12_exif_png_custom_template_en_preview_matches_filename(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.set_language("en")
        sess.set_template("{author}_{pinId}_{title}")
        prev = sess.host_locator('[data-ps-preview="single"]').first.inner_text().strip()
        prev_stem = prev.rsplit(".", 1)[0]
        prev_parts = prev_stem.split("_")
        self.assertGreaterEqual(len(prev_parts), 3, f"Preview does not reflect 3-token template: {prev!r}")
        self.assertRegex(prev_parts[1], r"^\d+$", f"Expected numeric sample pinId in middle token of {prev!r}")
        sess.set_format("png")
        sess.save_card(pages.PIN_HOME_EXIF6)
        dls = sess.wait_for_downloads(1)
        fname = dls[0]["name"]
        self.assertRegex(fname, rf"^Alice_{pages.PIN_HOME_EXIF6}_Rotated[\s_]+Photo\.png$")
        verify_image_bytes(decode_download_bytes(dls[0]), "PNG", (80, 120))

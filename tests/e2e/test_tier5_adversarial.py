"""Tier 5 white-box-informed adversarial opaque-box E2E tests (T5-01 through T5-13)."""

from __future__ import annotations

import io
import json
import zipfile

from harness import (
    E2ETestCase,
    decode_download_bytes,
    e2e_meta,
    verify_zip_bytes,
)
from media_fixtures import get_fixtures, sha256_hex
import pages


def _make_og_head(og_urls: list[str], og_image: str | None = None) -> str:
    tags = [
        f'<meta property="og:url" content="{u}">'
        for u in og_urls
    ]
    if og_image is not None:
        tags.append(f'<meta property="og:image" content="{og_image}">')
    return "\n  ".join(tags)


def _has_lone_surrogate(text: str) -> bool:
    return any(0xD800 <= ord(ch) <= 0xDFFF for ch in text)


class TestTier5Adversarial(E2ETestCase):
    """13 adversarial E2E regressions validating M6 Phase 2 hardening fixes."""

    @e2e_meta("T5-01", "5", ("F-27", "F-28", "F-29"))
    def test_t5_01_responsive_drawer_vs_sticky_toasts_matrix(self) -> None:
        fx = get_fixtures()
        hls_pins = [pages.make_hls_only_record(f"51000000000000000{i}") for i in range(1, 6)]
        err_pins = [
            pages._image_record(
                f"52000000000000000{i}",
                f"Missing Orig {i}",
                f"https://i.pinimg.com/originals/52/00/00/5200000000000000000000000000000{i}.jpg",
                f"https://i.pinimg.com/736x/52/00/00/5200000000000000000000000000000{i}.jpg",
                100,
                100,
            )
            for i in range(1, 6)
        ]

        cards_hls = "".join(
            pages._pin_card(
                p["id"],
                f"/pin/{p['id']}/",
                fx["thumb_736"].url("736x"),
                f"HLS {idx}",
            )
            for idx, p in enumerate(hls_pins, start=1)
        )
        cards_err = "".join(
            pages._pin_card(
                p["id"],
                f"/pin/{p['id']}/",
                p["images"]["736x"]["url"],
                f"Err {idx}",
            )
            for idx, p in enumerate(err_pins, start=1)
        )
        hls_url = f"{pages.BASE_COM}/__t5_toasts_hls__/"
        err_url = f"{pages.BASE_COM}/__t5_toasts_err__/"

        viewports = [
            (1280, 900),
            (768, 600),
            (760, 600),
            (740, 844),
            (641, 844),
            (640, 500),
            (640, 360),
            (390, 844),
            (390, 568),
            (390, 380),
        ]

        for label, url, html_cards, records in [
            ("hls", hls_url, cards_hls, hls_pins),
            ("error", err_url, cards_err, err_pins),
        ]:
            sess = self.make_session()
            sess.routes.set_html(
                url,
                pages._doc_shell(
                    f"T5 Toasts {label}",
                    f'<div class="grid">{html_cards}</div>',
                    body_scripts=pages._json_script("__PWS_DATA__", {"pins": records}),
                ),
            )
            if label == "error":
                for p in records:
                    for ext in ("jpg", "png", "gif", "webp"):
                        orig = p["images"]["orig"]["url"].rsplit(".", 1)[0] + f".{ext}"
                        sess.routes.set_status(orig, 404, b"Not Found", "text/plain")
            sess.open(url)
            sess.open_panel()
            sess.click_action("download-loaded")
            self.assertTrue(
                sess.wait_until(lambda: len(sess.get_toasts()) >= 5, timeout_ms=8000),
                f"Expected 5 sticky {label} toasts",
            )

            for vw, vh in viewports:
                sess.page.set_viewport_size({"width": vw, "height": vh})
                for tab in ("actions", "queue", "settings"):
                    sess.select_tab(tab)
                    sess.page.evaluate(
                        "() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))"
                    )
                    probe = sess.page.evaluate(
                        """() => {
                          const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
                          const reg = sr.querySelector('.ps-toast-region');
                          const drw = sr.querySelector('.ps-drawer');
                          const regRect = reg.getBoundingClientRect();
                          const drwRect = drw.getBoundingClientRect();
                          const intersects = !(
                            regRect.right <= drwRect.left + 0.5 ||
                            drwRect.right <= regRect.left + 0.5 ||
                            regRect.bottom <= drwRect.top + 0.5 ||
                            drwRect.bottom <= regRect.top + 0.5
                          );
                          const hitSelf = (el) => {
                            if (!el) return 'MISSING';
                            const r = el.getBoundingClientRect();
                            if (r.width === 0 || r.height === 0) return 'HIDDEN';
                            const cx = r.left + r.width / 2;
                            const cy = r.top + r.height / 2;
                            const hit = sr.elementFromPoint(cx, cy);
                            if (hit === el || (hit && el.contains(hit))) return 'SELF';
                            return hit ? (hit.className || hit.tagName) : 'NULL';
                          };
                          const closeBtn = drw.querySelector('.ps-drawer-header .ps-btn');
                          const activeTab = drw.querySelector('.ps-tab[aria-selected="true"]');
                          const toasts = Array.from(reg.querySelectorAll('.ps-toast'));
                          const newestToast = toasts[toasts.length - 1];
                          const toastX = newestToast ? newestToast.querySelector('.ps-toast-head .ps-btn') : null;
                          return {
                            intersects,
                            drwH: Math.round(drwRect.height),
                            closeHit: hitSelf(closeBtn),
                            tabHit: hitSelf(activeTab),
                            xHit: hitSelf(toastX),
                          };
                        }"""
                    )
                    ctx = f"{label} {vw}x{vh} tab={tab} probe={probe}"
                    self.assertFalse(probe["intersects"], f"Toast overlaps drawer: {ctx}")
                    self.assertEqual(probe["closeHit"], "SELF", f"Close button occluded: {ctx}")
                    self.assertEqual(probe["tabHit"], "SELF", f"Active tab occluded: {ctx}")
                    self.assertEqual(probe["xHit"], "SELF", f"Newest toast X occluded: {ctx}")

            # At 390x568 dismissing all toasts restores drawer max-height
            sess.page.set_viewport_size({"width": 390, "height": 568})
            sess.select_tab("settings")
            dismissed = sess.page.evaluate(
                """() => {
                  const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
                  const btns = Array.from(sr.querySelectorAll('.ps-toast-head .ps-btn'));
                  btns.forEach((b) => b.click());
                  return btns.length;
                }"""
            )
            self.assertGreaterEqual(dismissed, 5)
            sess.page.evaluate(
                "() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))"
            )
            restored_h = sess.page.evaluate(
                """() => {
                  const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
                  return sr.querySelector('.ps-drawer').getBoundingClientRect().height;
                }"""
            )
            self.assertGreaterEqual(restored_h, 450, f"{label}: drawer height did not restore: {restored_h}")
            sess.assert_no_page_errors()
            sess.close()

    @e2e_meta("T5-02", "5", ("F-26", "F-27"))
    def test_t5_02_clear_history_modal_width_focus_trap_and_escape(self) -> None:
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        sess.page.set_viewport_size({"width": 320, "height": 568})
        sess.open_panel()
        sess.select_tab("settings")
        sess.host_locator('[data-ps-action="clear-history"]').first.click()

        modal_info = sess.page.evaluate(
            """() => {
              const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
              const modal = sr.querySelector('.ps-modal');
              return {
                width: Math.round(modal.getBoundingClientRect().width),
                activeInside: modal.contains(sr.activeElement),
              };
            }"""
        )
        self.assertEqual(modal_info["width"], 288, f"Expected 288px modal on 320px viewport: {modal_info}")
        self.assertTrue(modal_info["activeInside"])

        # Tab and Shift+Tab remain trapped inside [role="dialog"]
        for _ in range(4):
            sess.page.keyboard.press("Tab")
            inside = sess.page.evaluate(
                """() => {
                  const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
                  return sr.querySelector('[role="dialog"]').contains(sr.activeElement);
                }"""
            )
            self.assertTrue(inside, "Focus escaped modal on Tab")
        sess.page.keyboard.press("Shift+Tab")
        inside_shift = sess.page.evaluate(
            """() => {
              const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
              return sr.querySelector('[role="dialog"]').contains(sr.activeElement);
            }"""
        )
        self.assertTrue(inside_shift, "Focus escaped modal on Shift+Tab")

        # Escape closes only the modal, keeping drawer open
        sess.page.keyboard.press("Escape")
        state = sess.page.evaluate(
            """() => {
              const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
              const backdrop = sr.querySelector('.ps-modal-backdrop');
              return { modalHidden: backdrop ? backdrop.hidden : true };
            }"""
        )
        self.assertTrue(state["modalHidden"])
        self.assertTrue(sess.is_panel_open())
        sess.assert_no_page_errors()

    @e2e_meta("T5-03", "5", ("F-02", "F-10", "F-12", "F-42"))
    def test_t5_03_body_og_spoof_and_invalid_head_og_url(self) -> None:
        hash_b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        spoof_img = f"https://i.pinimg.com/736x/bb/bb/{hash_b}.jpg"

        cases = [
            (
                "body_og_image",
                _make_og_head(["https://www.pinterest.com/pin/530001/"]),
                f'<meta property="og:image" content="{spoof_img}">',
            ),
            (
                "head_match_plus_evil",
                _make_og_head(
                    ["https://www.pinterest.com/pin/530001/", "https://evil.com/pin/999999/"],
                    spoof_img,
                ),
                "",
            ),
            (
                "head_match_plus_board",
                _make_og_head(
                    ["https://www.pinterest.com/pin/530001/", "/alice/board/"],
                    spoof_img,
                ),
                "",
            ),
            (
                "head_empty_og_url",
                _make_og_head(["   "], spoof_img),
                "",
            ),
        ]

        sess = self.make_session()
        sess.routes.set_status(
            f"{pages.BASE_COM}/resource/PinResource/get/", 404, b"{}", "application/json"
        )
        for name, head_extra, body_extra in cases:
            url = f"{pages.BASE_COM}/pin/530001/"
            sess.routes.set_html(
                url,
                pages._doc_shell(
                    f"Soft 404 {name}",
                    f"<main><p>Pin not found</p>{body_extra}</main>",
                    head_extra=head_extra,
                ),
            )
            sess.routes.clear_logs()
            sess.open(url)
            visible = sess.page.evaluate(
                """() => {
                  const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
                  return Boolean(sr.querySelector('[data-ps-action="save-detail"]'));
                }"""
            )
            self.assertFalse(visible, f"save-detail should stay hidden for {name}")
            probed_b = [r["url"] for r in sess.routes.request_log if hash_b in r["url"]]
            self.assertEqual(probed_b, [], f"Spoofed HASH_B was probed in {name}: {probed_b}")
        sess.assert_no_page_errors()

    @e2e_meta("T5-04", "5", ("F-02", "F-10", "F-42"))
    def test_t5_04_spa_pushstate_stale_og_url_and_lagging_og_image(self) -> None:
        hash_a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        hash_b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        img_a = f"https://i.pinimg.com/736x/aa/aa/{hash_a}.jpg"
        img_b = f"https://i.pinimg.com/736x/bb/bb/{hash_b}.jpg"

        sess = self.make_session()
        sess.routes.set_html(
            f"{pages.BASE_COM}/pin/540111/",
            pages._doc_shell(
                "SPA Pin A",
                "<main><p>Pin A</p></main>",
                head_extra=_make_og_head(["https://www.pinterest.com/pin/540111/"], img_a),
            ),
        )

        # Variant (a): A -> B (og:url stays 540111, og:image mutates to B) -> A
        sess.routes.clear_logs()
        sess.open(f"{pages.BASE_COM}/pin/540111/")
        sess.page.evaluate(
            """(imgB) => {
              history.pushState({}, '', '/pin/540222/');
              document.head.querySelector('meta[property="og:image"]').setAttribute('content', imgB);
            }""",
            img_b,
        )
        sess.page.wait_for_timeout(120)
        sess.page.evaluate("() => history.pushState({}, '', '/pin/540111/')")
        sess.page.wait_for_timeout(120)
        visible_a = sess.page.evaluate(
            """() => {
              const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
              return Boolean(sr.querySelector('[data-ps-action="save-detail"]'));
            }"""
        )
        self.assertFalse(visible_a, "Variant (a) leaked stale og:url back on Pin A")
        self.assertEqual(
            [r["url"] for r in sess.routes.request_log if hash_b in r["url"]],
            [],
        )

        # Variant (b): A -> B (og:url=540222, og:image=B) -> A (og:url=540111 early, og:image lags at B)
        sess.routes.clear_logs()
        sess.open(f"{pages.BASE_COM}/pin/540111/")
        sess.page.evaluate(
            """(imgB) => {
              history.pushState({}, '', '/pin/540222/');
              document.head.querySelector('meta[property="og:url"]').setAttribute('content', 'https://www.pinterest.com/pin/540222/');
              document.head.querySelector('meta[property="og:image"]').setAttribute('content', imgB);
            }""",
            img_b,
        )
        sess.page.wait_for_timeout(120)
        sess.page.evaluate(
            """() => {
              history.pushState({}, '', '/pin/540111/');
              document.head.querySelector('meta[property="og:url"]').setAttribute('content', 'https://www.pinterest.com/pin/540111/');
            }"""
        )
        sess.page.wait_for_timeout(120)
        visible_b = sess.page.evaluate(
            """() => {
              const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
              return Boolean(sr.querySelector('[data-ps-action="save-detail"]'));
            }"""
        )
        self.assertFalse(visible_b, "Variant (b) leaked lagging og:image back on Pin A")
        self.assertEqual(
            [r["url"] for r in sess.routes.request_log if hash_b in r["url"]],
            [],
        )
        sess.assert_no_page_errors()

    @e2e_meta("T5-05", "5", ("F-02", "F-42"))
    def test_t5_05_detail_button_encoded_blob_relative_soft404(self) -> None:
        url = f"{pages.BASE_COM}/pin/550111/"
        sess = self.make_session()
        sess.routes.set_html(
            url,
            pages._doc_shell(
                "Soft 404 detail resilience",
                '<main><div data-test-id="CloseupDetails">'
                '<img src="https://i.pinimg.com/736x/%2577ebapp/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg">'
                '<video src="blob:https://evil.example.com/1234-5678"></video>'
                '<video src="https://v.pinimg.com/videos/err.html"></video>'
                '<a href="../999999/"><img src="https://i.pinimg.com/736x/aa/bb/cccccccccccccccccccccccccccccccc.jpg"></a>'
                '<a href="/PIN/888888/"><img src="https://i.pinimg.com/736x/dd/ee/dddddddddddddddddddddddddddddddd.jpg"></a>'
                "</div></main>",
            ),
        )
        sess.open(url)
        visible = sess.page.evaluate(
            """() => {
              const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
              return Boolean(sr.querySelector('[data-ps-action="save-detail"]'));
            }"""
        )
        self.assertFalse(visible, "save-detail must remain hidden for encoded/blob/relative soft-404 media")
        sess.assert_no_page_errors()

    @e2e_meta("T5-06", "5", ("F-19", "F-20", "F-21"))
    def test_t5_06_overlapping_batches_delivery_mode_isolation(self) -> None:
        fx = get_fixtures()
        p1 = pages._image_record(
            "560001",
            "Zip One",
            fx["png_opaque"].url("originals"),
            fx["png_opaque"].url("736x"),
            fx["png_opaque"].width,
            fx["png_opaque"].height,
        )
        p2 = pages._image_record(
            "560002",
            "Zip Two",
            fx["jpg_orig"].url("originals"),
            fx["jpg_orig"].url("736x"),
            fx["jpg_orig"].width,
            fx["jpg_orig"].height,
        )
        p3 = pages._image_record(
            "560003",
            "Seq Three",
            fx["webp_static"].url("originals"),
            fx["webp_static"].url("736x"),
            fx["webp_static"].width,
            fx["webp_static"].height,
        )
        url = f"{pages.BASE_COM}/__t5_overlap__/"
        sess = self.make_session()
        cards = "".join(
            pages._pin_card(p["id"], f"/pin/{p['id']}/", p["images"]["736x"]["url"], p["title"])
            for p in (p1, p2, p3)
        )
        sess.routes.set_html(
            url,
            pages._doc_shell(
                "Overlap Batches",
                f'<div class="grid">{cards}</div>',
                body_scripts=pages._json_script("__PWS_DATA__", {"pins": [p1, p2, p3]}),
            ),
        )
        sess.routes.set_delay(fx["jpg_orig"].url("originals"), 700)
        sess.open(url)
        sess.open_panel()
        sess.set_delivery("zip")
        sess.select_card("560001")
        sess.select_card("560002")
        sess.click_action("download-selected")
        sess.page.wait_for_timeout(120)

        # Switch to sequential and trigger overlapping single save while ZIP batch is still active
        sess.set_delivery("sequential")
        sess.save_card("560003")

        dls = sess.wait_for_downloads(2, timeout_ms=12000)
        zip_dls = [d for d in dls if d["name"].lower().endswith(".zip")]
        seq_dls = [d for d in dls if not d["name"].lower().endswith(".zip")]
        self.assertEqual(len(zip_dls), 1, f"Expected 1 ZIP download: {[d['name'] for d in dls]}")
        self.assertEqual(len(seq_dls), 1, f"Expected 1 sequential download: {[d['name'] for d in dls]}")

        zip_entries = verify_zip_bytes(decode_download_bytes(zip_dls[0]))
        self.assertEqual(len(zip_entries), 2)
        self.assertEqual(
            {sha256_hex(b) for b in zip_entries.values()},
            {fx["png_opaque"].sha256, fx["jpg_orig"].sha256},
        )
        self.assertEqual(sha256_hex(decode_download_bytes(seq_dls[0])), fx["webp_static"].sha256)
        sess.assert_no_page_errors()

    @e2e_meta("T5-07", "5", ("F-01", "F-22", "F-24", "F-31", "F-38"))
    def test_t5_07_obfuscated_e1_ids_with_double_dash(self) -> None:
        fx = get_fixtures()
        id_a = "e1_abc--def"
        id_b = "e1_abc--12345"
        rec_a = pages._image_record(
            id_a,
            "Dash Obf A",
            fx["png_opaque"].url("originals"),
            fx["png_opaque"].url("736x"),
            fx["png_opaque"].width,
            fx["png_opaque"].height,
        )
        rec_b = pages._image_record(
            id_b,
            "Dash Obf B",
            fx["jpg_orig"].url("originals"),
            fx["jpg_orig"].url("736x"),
            fx["jpg_orig"].width,
            fx["jpg_orig"].height,
        )
        url = f"{pages.BASE_COM}/__t5_e1_dash__/"
        sess = self.make_session()
        card_a = pages._pin_card(
            id_a,
            f"/pin/seo-slug--{id_a}/",
            rec_a["images"]["736x"]["url"],
            rec_a["title"],
            extra_attr=f' data-pin-id="{id_a}"',
        )
        card_b = pages._pin_card(
            id_b,
            f"/pin/{id_b}/",
            rec_b["images"]["736x"]["url"],
            rec_b["title"],
        )
        sess.routes.set_html(
            url,
            pages._doc_shell(
                "E1 Double Dash",
                f'<div class="grid">{card_a}{card_b}</div>',
                body_scripts=pages._json_script("__PWS_DATA__", {"pins": [rec_a, rec_b]}),
            ),
        )
        sess.routes.clear_logs()
        sess.open(url)

        # Hover save card A
        sess.save_card(id_a)
        dls_a = sess.wait_for_downloads(1)
        self.assertIn(id_a, dls_a[0]["name"])
        self.assertEqual(sha256_hex(decode_download_bytes(dls_a[0])), fx["png_opaque"].sha256)

        # Hotkey S on card B
        sess.clear_download_logs()
        sess.hover_card(id_b)
        sess.page.keyboard.press("s")
        dls_b = sess.wait_for_downloads(1)
        self.assertIn(id_b, dls_b[0]["name"])
        self.assertEqual(sha256_hex(decode_download_bytes(dls_b[0])), fx["jpg_orig"].sha256)

        # Zero numeric PinResource API calls made for e1_ IDs
        api_calls = [r["url"] for r in sess.routes.request_log if "/resource/PinResource/get/" in r["url"]]
        self.assertEqual(api_calls, [], f"Unexpected PinResource call for e1_ IDs: {api_calls}")

        sess.reload()
        self.assertTrue(sess.card_overlay_state(id_a)["saved"])
        self.assertTrue(sess.card_overlay_state(id_b)["saved"])
        sess.assert_no_page_errors()

    @e2e_meta("T5-08", "5", ("F-10", "F-12"))
    def test_t5_08_strict_originals_url_bypass_gauntlet(self) -> None:
        h = "58000000000000000000000000000001"
        h_userinfo = "58000000000000000000000000000002"
        h_port = "58000000000000000000000000000003"
        base = f"https://i.pinimg.com/originals/58/00/00/{h}.jpg"
        thumb = f"https://i.pinimg.com/736x/58/00/00/{h}.jpg"
        bypass_urls = [
            f"{base}?resize_w=236",
            f"{base}?ext=webp",
            f"{base}?f=avif",
            f"{base}?.736x",
            f"https://i.pinimg.com/originals/aa;736x/{h}.jpg",
            f"https://i.pinimg.com/originals/aa%252fbb/{h}.jpg",
            f"https://i.pinimg.com/originals/../736x/{h}.jpg",
            f"https://i.pinimg.com/originals/58\\00/{h}.jpg",
            f"https://user:pass@i.pinimg.com/originals/58/00/00/{h_userinfo}.jpg",
            f"http://i.pinimg.com/originals/58/00/00/{h}.jpg",
            f"https://i.pinimg.com:443/originals/58/00/00/{h_port}.jpg",
            f"https://i.pinimg.com/vwebp/736x/58/00/00/{h}.webp",
            f"https://i.pinimg.com/1200x/58/00/00/{h}.jpg",
            thumb,
            f"https://i.pinimg.com/75x75_RS/58/00/00/{h}.jpg",
            f"https://i.pinimg.com/originals/58/00/00/58000000000000000000000000000099.jpg",
        ]
        pins = []
        for idx, bad_url in enumerate(bypass_urls, start=1):
            pid = f"5800000000000001{idx:02d}"
            pins.append(
                {
                    "id": pid,
                    "title": f"Bypass {idx}",
                    "images": {
                        "orig": {"url": bad_url},
                        "736x": {"url": f"https://i.pinimg.com/736x/58/00/00/580000000000000000000000000001{idx:02d}.jpg"},
                    },
                }
            )
        url = f"{pages.BASE_COM}/__t5_bypass__/"
        sess = self.make_session()
        trap_bytes = get_fixtures()["thumb_736"].data
        # Register HTTP 200 image-byte trap mocks for all non-redirect bypass URLs so a
        # validator regression fails via actual download or request_log assertion rather than 404.
        non_redirect_bypass_urls = bypass_urls[:-1]
        for bad_url in non_redirect_bypass_urls:
            sess.routes.set_status(bad_url, 200, trap_bytes, "image/jpeg")
        # Register redirect-to-736x for the last candidate (distinct hash 99, tested via
        # post-redirect rejection against real HTTP 200 image bytes so thumb `h` stays untouched)
        redir_target = (
            "https://i.pinimg.com/736x/58/00/00/58000000000000000000000000000099.jpg"
        )
        sess.routes.set_status(redir_target, 200, trap_bytes, "image/jpeg")
        sess.routes.set_status(
            "https://i.pinimg.com/originals/58/00/00/58000000000000000000000000000099.jpg",
            302,
            redirect_to=redir_target,
        )
        for ext in ("jpg", "png", "gif", "webp"):
            sess.routes.set_status(
                f"https://i.pinimg.com/originals/58/00/00/{h}.{ext}",
                404,
                b"Not Found",
                "text/plain",
            )
        for idx in range(1, len(bypass_urls) + 1):
            for ext in ("jpg", "png", "gif", "webp"):
                sess.routes.set_status(
                    f"https://i.pinimg.com/originals/58/00/00/580000000000000000000000000001{idx:02d}.{ext}",
                    404,
                    b"Not Found",
                    "text/plain",
                )
        cards = "".join(
            pages._pin_card(p["id"], f"/pin/{p['id']}/", p["images"]["736x"]["url"], p["title"])
            for p in pins
        )
        sess.routes.set_html(
            url,
            pages._doc_shell(
                "Bypass Gauntlet",
                f'<div class="grid">{cards}</div>',
                body_scripts=pages._json_script("__PWS_DATA__", {"pins": pins}),
            ),
        )
        sess.open(url)
        sess.open_panel()
        sess.click_action("download-loaded")
        self.assertTrue(
            sess.wait_until(
                lambda: len(sess.host_locator('[data-ps-queue-status="failed"]').all()) >= len(pins)
                if hasattr(sess.host_locator('[data-ps-queue-status="failed"]'), "all")
                else False,
                timeout_ms=10000,
            ),
            "Expected all bypass pins to fail",
        )
        self.assertEqual(len(sess.downloads), 0)
        requested_urls = {rec["url"] for rec in sess.routes.request_log}
        for bad_url in non_redirect_bypass_urls:
            self.assertNotIn(
                bad_url,
                requested_urls,
                f"Bypass URL must never be requested: {bad_url}",
            )
        for p in pins:
            self.assertFalse(sess.card_overlay_state(p["id"])["saved"])
        sess.assert_no_page_errors()

    @e2e_meta("T5-09", "5", ("F-11", "F-37"))
    def test_t5_09_stale_feed_stub_vs_fresh_intercepted_pinresource(self) -> None:
        fx = get_fixtures()
        pid = "590001"
        stale_orig = "https://i.pinimg.com/originals/59/00/00/59000000000000000000000000000001.jpg"
        fresh_orig = fx["png_diff_hash"].url("originals")
        stub = {
            "id": pid,
            "title": "Stale Stub",
            "images": {
                "orig": {"url": stale_orig},
                "736x": {"url": fx["thumb_736"].url("736x")},
            },
        }
        fresh = {
            "resource_response": {
                "data": {
                    "id": pid,
                    "title": "Fresh Intercepted",
                    "images": {
                        "orig": {"url": fresh_orig, "width": fx["png_diff_hash"].width, "height": fx["png_diff_hash"].height},
                        "736x": {"url": fx["thumb_736"].url("736x")},
                    },
                }
            }
        }
        page_url = f"{pages.BASE_COM}/__t5_fresh_intercept__/"
        fresh_api_url = f"{pages.BASE_COM}/resource/PinResource/get/?__t5=fresh"
        sess = self.make_session()
        sess.routes.set_status(stale_orig, 404, b"Gone", "text/plain")
        sess.routes.set_status(
            fresh_api_url,
            200,
            json.dumps(fresh).encode("utf-8"),
            "application/json; charset=utf-8",
        )
        sess.routes.set_html(
            page_url,
            pages._doc_shell(
                "Fresh Intercept",
                f'<div class="grid">{pages._pin_card(pid, f"/pin/{pid}/", fx["thumb_736"].url("736x"), "Stub")}</div>',
                body_scripts=pages._json_script("__PWS_DATA__", {"pins": [stub]}),
            ),
        )
        sess.open(page_url)
        # Trigger real page fetch so document-start passive interceptor caches fresh payload
        sess.page.evaluate(
            "(u) => fetch(u).then(r => r.json())",
            fresh_api_url,
        )
        sess.page.wait_for_timeout(120)
        sess.save_card(pid)
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["png_diff_hash"].sha256)
        sess.assert_no_page_errors()

    @e2e_meta("T5-10", "5", ("F-24", "F-26"))
    def test_t5_10_corrupt_and_adversarial_dedup_import(self) -> None:
        fx = get_fixtures()
        sess = self.make_session()
        sess.open(f"{pages.BASE_COM}/")
        # Save one legitimate pin first
        sess.save_card(pages.PIN_HOME_JPG)
        sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(sess.downloads[0])), fx["jpg_orig"].sha256)
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_JPG)["saved"])

        bad_payloads = [
            ('{"schemaVersion":1,"records":{"__proto__":{"pinId":"__proto__","savedAt":1,"totalMedia":1,"savedMediaKeys":["a"]}}}', "merge"),
            ('{"schemaVersion":1,"records":{"constructor":{"pinId":"constructor","savedAt":1,"totalMedia":1,"savedMediaKeys":["a"]}}}', "merge"),
            json.dumps({"schemaVersion": 1, "records": {"x1": {"pinId": "x1", "savedAt": 1, "totalMedia": 1e308, "savedMediaKeys": ["a"]}}}),
            json.dumps({"schemaVersion": 1, "records": {"x2": {"pinId": "x2", "savedAt": 1, "totalMedia": -1, "savedMediaKeys": ["a"]}}}),
            json.dumps({"schemaVersion": 1, "records": {"x3": {"pinId": "x3", "savedAt": 1, "totalMedia": 1.5, "savedMediaKeys": ["a"]}}}),
            json.dumps({"schemaVersion": 1, "records": {"x4": {"pinId": "x4", "savedAt": -5, "totalMedia": 1, "savedMediaKeys": ["a"]}}}),
            json.dumps({"schemaVersion": 1, "records": {"x5": {"pinId": "x5", "savedAt": 1, "totalMedia": 1, "savedMediaKeys": [123]}}}),
            json.dumps({"schemaVersion": 1, "records": {"ok": {"pinId": "ok", "savedAt": 1, "totalMedia": 1, "savedMediaKeys": ["a"]}, "bad": {"pinId": "bad", "savedAt": 1, "totalMedia": 0, "savedMediaKeys": ["a"]}}}),
        ]
        for item in bad_payloads:
            payload, mode = item if isinstance(item, tuple) else (item, "replace")
            sess.import_history(payload, mode=mode)
            err_present = sess.page.evaluate(
                """() => {
                  const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
                  const alerts = Array.from(sr.querySelectorAll('#ps-panel-settings [role="alert"]'));
                  return alerts.some((el) => !el.hidden && (el.textContent || '').trim().length > 0);
                }"""
            )
            self.assertTrue(err_present, f"Expected import rejection for payload={payload[:80]}")

        self.assertFalse(sess.page.evaluate("() => ({}).polluted === true"))
        sess.reload()
        self.assertTrue(sess.card_overlay_state(pages.PIN_HOME_JPG)["saved"])
        self.assertFalse(sess.card_overlay_state(pages.PIN_HOME_PNG_ALPHA)["saved"])
        sess.assert_no_page_errors()

    @e2e_meta("T5-11", "5", ("F-20", "F-22"))
    def test_t5_11_case_insensitive_zip_collision_reserved_and_unicode(self) -> None:
        fx = get_fixtures()
        long_title = "你好世界👨‍👩‍👧‍👦🎉" * 20
        pins = [
            pages._image_record("610001", "Img", fx["jpg_orig"].url("originals"), fx["jpg_orig"].url("736x"), 100, 100, board_name="Folder"),
            pages._image_record("610002", "img", fx["jpg_orig"].url("originals"), fx["jpg_orig"].url("736x"), 100, 100, board_name="folder"),
            pages._image_record("610003", "CON", fx["webp_static"].url("originals"), fx["webp_static"].url("736x"), 100, 100, board_name="../evil"),
            pages._image_record("610004", "LPT1", fx["png_opaque"].url("originals"), fx["png_opaque"].url("736x"), 100, 100, board_name="LPT1"),
            pages._image_record("610005", long_title, fx["gif_anim"].url("originals"), fx["gif_anim"].url("736x"), 48, 48, board_name="画板", is_gif=True),
        ]
        url = f"{pages.BASE_COM}/__t5_zip_names__/"
        sess = self.make_session()
        cards = "".join(
            pages._pin_card(p["id"], f"/pin/{p['id']}/", p["images"]["736x"]["url"], p["title"])
            for p in pins
        )
        sess.routes.set_html(
            url,
            pages._doc_shell(
                "ZIP Names",
                f'<div class="grid">{cards}</div>',
                body_scripts=pages._json_script("__PWS_DATA__", {"pins": pins}),
            ),
        )
        sess.open(url)
        sess.open_panel()
        sess.set_template("{board}/{title}")
        sess.set_delivery("zip")
        sess.click_action("download-loaded")
        dls = sess.wait_for_downloads(1, timeout_ms=12000)
        raw_zip = decode_download_bytes(dls[0])
        entries = verify_zip_bytes(raw_zip)
        self.assertEqual(len(entries), 5)

        lower_seen: set[str] = set()
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            for info in zf.infolist():
                name = info.filename
                self.assertEqual(info.compress_type, zipfile.ZIP_STORED)
                self.assertNotIn("..", name)
                self.assertFalse(_has_lone_surrogate(name), f"Lone surrogate in {name!r}")
                self.assertNotIn(name.lower(), lower_seen, f"Case-insensitive collision in {name!r}")
                lower_seen.add(name.lower())
                if any(ord(ch) > 127 for ch in name):
                    self.assertTrue(info.flag_bits & 0x800, f"Missing UTF-8 flag for {name!r}")

        names = list(entries.keys())
        self.assertTrue(any("(2).jpg" in n for n in names), f"Missing collision suffix: {names}")
        self.assertTrue(any("/_CON." in n or n.startswith("_CON.") for n in names), f"CON not prefixed: {names}")
        self.assertTrue(any("_LPT1" in n for n in names), f"LPT1 not prefixed: {names}")
        sess.assert_no_page_errors()

    @e2e_meta("T5-12", "5", ("F-01", "F-24"))
    def test_t5_12_exact_pin_id_matching_12345_before_123(self) -> None:
        fx = get_fixtures()
        p_long = pages._image_record(
            "12345",
            "Pin 12345",
            fx["png_opaque"].url("originals"),
            fx["png_opaque"].url("736x"),
            100,
            100,
        )
        p_short = pages._image_record(
            "123",
            "Pin 123",
            fx["jpg_orig"].url("originals"),
            fx["jpg_orig"].url("736x"),
            100,
            100,
        )
        url = f"{pages.BASE_COM}/__t5_exact_id__/"
        sess = self.make_session()
        cards = (
            pages._pin_card("12345", "/pin/12345/", p_long["images"]["736x"]["url"], "Pin 12345")
            + pages._pin_card("123", "/pin/123/", p_short["images"]["736x"]["url"], "Pin 123")
        )
        sess.routes.set_html(
            url,
            pages._doc_shell(
                "Exact ID Matching",
                f'<div class="grid">{cards}</div>',
                body_scripts=pages._json_script("__PWS_DATA__", {"pins": [p_long, p_short]}),
            ),
        )
        sess.open(url)
        sess.save_card("123")
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)
        self.assertTrue(sess.card_overlay_state("123")["saved"])
        self.assertFalse(sess.card_overlay_state("12345")["saved"])
        sess.assert_no_page_errors()

    @e2e_meta("T5-13", "5", ("F-28", "F-29"))
    def test_t5_13_sticky_error_toast_cleanup_and_whitespace_suppression(self) -> None:
        fx = get_fixtures()
        pid_retry = "630001"
        pid_clear = "630002"
        retry_orig = f"https://i.pinimg.com/originals/63/00/00/63000000000000000000000000000001.jpg"
        clear_orig = f"https://i.pinimg.com/originals/63/00/00/63000000000000000000000000000002.jpg"
        rec_retry = pages._image_record(
            pid_retry,
            "Retry Pin",
            retry_orig,
            f"https://i.pinimg.com/736x/63/00/00/63000000000000000000000000000001.jpg",
            100,
            100,
        )
        rec_clear = pages._image_record(
            pid_clear,
            "Clear Pin",
            clear_orig,
            f"https://i.pinimg.com/736x/63/00/00/63000000000000000000000000000002.jpg",
            100,
            100,
        )
        url = f"{pages.BASE_COM}/__t5_toast_cleanup__/"
        sess = self.make_session()
        for ext in ("jpg", "png", "gif", "webp"):
            sess.routes.set_status(
                retry_orig.rsplit(".", 1)[0] + f".{ext}", 503, b"   ", "text/plain"
            )
            sess.routes.set_status(
                clear_orig.rsplit(".", 1)[0] + f".{ext}", 404, b"   ", "text/plain"
            )
        sess.routes.set_html(
            url,
            pages._doc_shell(
                "Toast Cleanup",
                '<div class="grid">'
                + pages._pin_card(pid_retry, f"/pin/{pid_retry}/", rec_retry["images"]["736x"]["url"], "Retry Pin")
                + pages._pin_card(pid_clear, f"/pin/{pid_clear}/", rec_clear["images"]["736x"]["url"], "Clear Pin")
                + "</div>",
                body_scripts=pages._json_script("__PWS_DATA__", {"pins": [rec_retry, rec_clear]}),
            ),
        )
        sess.open(url)
        sess.open_panel()

        # Fail pid_retry via transient 503 -> sticky error toast has NO blank .ps-toast-detail
        sess.save_card(pid_retry)
        self.assertTrue(
            sess.wait_until(lambda: any(t["kind"] == "error" for t in sess.get_toasts()), timeout_ms=6000)
        )
        blank_details = sess.page.evaluate(
            """() => {
              const sr = document.querySelector('#pinterest-saver-root').shadowRoot;
              return Array.from(sr.querySelectorAll('.ps-toast-detail'))
                .filter((el) => (el.textContent || '').trim().length === 0).length;
            }"""
        )
        self.assertEqual(blank_details, 0)

        # Restore 200 and Retry -> sticky error toast is auto-dismissed
        sess.routes.set_status(retry_orig, 200, fx["jpg_orig"].data, fx["jpg_orig"].content_type)
        sess.select_tab("queue")
        sess.click_action("retry-failed")
        dls = sess.wait_for_downloads(1)
        self.assertEqual(sha256_hex(decode_download_bytes(dls[0])), fx["jpg_orig"].sha256)
        self.assertTrue(
            sess.wait_until(lambda: not any(t["kind"] == "error" for t in sess.get_toasts()), timeout_ms=4000)
        )

        # Fail pid_clear -> Clear Log auto-dismisses sticky error toast
        sess.save_card(pid_clear)
        self.assertTrue(
            sess.wait_until(lambda: any(t["kind"] == "error" for t in sess.get_toasts()), timeout_ms=6000)
        )
        sess.click_action("clear-log")
        self.assertTrue(
            sess.wait_until(lambda: not any(t["kind"] == "error" for t in sess.get_toasts()), timeout_ms=4000)
        )
        sess.assert_no_page_errors()

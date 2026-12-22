"""Pre-M5 E2E harness self-checks (SC-01 through SC-12; no dist/ artifact required)."""

from __future__ import annotations

import base64
import io
import json
import re
import struct
import subprocess
import sys
import warnings
import zipfile
from pathlib import Path
from urllib.parse import urlparse

from gm_shim import DownloadFailureRule, GmShimState
from harness import (
    ALLOWED_GRANTS,
    E2ESession,
    E2ETestCase,
    _match_pattern,
    assert_no_thumbnail_bytes,
    decode_download_bytes,
    e2e_meta,
    matches_userscript,
    parse_userscript_header,
    verify_animated_gif,
    verify_animated_webp,
    verify_image_bytes,
    verify_mp4_bytes,
    verify_zip_bytes,
)
from media_fixtures import (
    build_store_zip,
    get_fixtures,
    get_webp_anmf_duration_ms,
    get_webp_frame_count,
    is_animated_webp,
)
import pages
from pinterest_routes import MOCK_HOSTS, PinterestRoutes


E2E_DIR = Path(__file__).resolve().parent


class TestSelfCheck(E2ETestCase):
    """Verify fixture encoding, Tampermonkey shim, routes, CSP bypass, and CLI fail-fast."""

    @e2e_meta("SC-01", "self", ("F-07", "F-08", "F-13", "F-20"))
    def test_sc01_media_fixtures_integrity_and_webp_guard(self) -> None:
        fx = get_fixtures()

        # Static images
        verify_image_bytes(fx["jpg_orig"].data, "JPEG", (160, 120))
        exif_img = verify_image_bytes(fx["jpg_exif6"].data, "JPEG", (120, 80))
        self.assertEqual(exif_img.getexif().get(274), 6)
        verify_image_bytes(fx["png_opaque"].data, "PNG", (180, 100))
        alpha_img = verify_image_bytes(fx["png_alpha"].data, "PNG", (100, 100))
        self.assertEqual(alpha_img.mode, "RGBA")
        self.assertEqual(alpha_img.getpixel((0, 0))[3], 0)
        self.assertEqual(alpha_img.getpixel((50, 50))[3], 255)
        verify_image_bytes(fx["avif_static"].data, "AVIF", (96, 64))

        # Static WebP RGB & RGBA false-positive guard (VP8L signature byte[20] == 0x2f!)
        rgb_webp = fx["webp_static"].data
        rgba_webp = fx["webp_static_rgba"].data
        self.assertEqual(rgb_webp[12:16], b"VP8L")
        self.assertFalse(is_animated_webp(rgb_webp))
        self.assertEqual(rgba_webp[12:16], b"VP8L")
        self.assertEqual(rgba_webp[20], 0x2F)
        self.assertTrue(bool(rgba_webp[20] & 0x02))  # proves raw byte-20 check would false-positive
        self.assertFalse(is_animated_webp(rgba_webp))

        # Animated WebP (VP8X + 0x02 + ANIM + ANMF duration == 120ms)
        anim_webp = fx["webp_anim"].data
        self.assertEqual(anim_webp[12:16], b"VP8X")
        self.assertEqual(anim_webp[20] & 0x02, 0x02)
        self.assertEqual(get_webp_anmf_duration_ms(anim_webp), 120)
        verify_animated_webp(anim_webp, expected_duration_ms=120)

        # Animated GIF89a
        self.assertEqual(verify_animated_gif(fx["gif_anim"].data, min_frames=3), 3)

        # MP4 boxes + unique SHA-256 per quality
        mp4_shas = set()
        for key in ("mp4_480p", "mp4_720p", "mp4_1080p", "mp4_gif_loop"):
            verify_mp4_bytes(fx[key].data)
            mp4_shas.add(fx[key].sha256)
        self.assertEqual(len(mp4_shas), 4)

        # HLS & error payloads
        self.assertTrue(fx["hls_m3u8"].data.startswith(b"#EXTM3U"))
        self.assertIn(b"AccessDenied", fx["err_xml_denied"].data)
        self.assertIn(b"<!doctype html>", fx["err_html_200"].data.lower())
        self.assertEqual(json.loads(fx["err_json_200"].data.decode()), {"error": "not_found"})
        self.assertEqual(fx["err_empty"].data, b"")
        self.assertTrue(len(fx["err_corrupt"].data) > 0)

        # All thumbnail SHA-256s strictly disjoint from all originals
        self.assertEqual(len(fx.thumbnail_sha256s), 5)
        self.assertTrue(fx.thumbnail_sha256s.isdisjoint(fx.original_sha256s))

        # STORE ZIP round-trip helper
        zbytes = build_store_zip({"board/a.png": fx["png_opaque"].data, "board/b.gif": fx["gif_anim"].data})
        extracted = verify_zip_bytes(zbytes)
        self.assertEqual(extracted["board/a.png"], fx["png_opaque"].data)
        self.assertEqual(extracted["board/b.gif"], fx["gif_anim"].data)

    @e2e_meta("SC-02", "self", ("F-24", "F-30", "F-36", "F-42"))
    def test_sc02_gm_shim_storage_menu_clipboard_urlchange(self) -> None:
        probe = """
        window.__probe = { events: [], menuClicks: [] };
        window.onurlchange = (e) => window.__probe.events.push({ kind: 'prop', url: e.url });
        window.addEventListener('urlchange', (e) => window.__probe.events.push({ kind: 'ev', url: e.url }));
        """
        sess = self.make_session(userscript_text=probe, use_artifact=False, respect_matches=False)
        sess.open(f"{pages.BASE_COM}/")

        # Storage: sync get/set + deep clone + delete + zero localStorage pollution + reload persistence
        res = sess.page.evaluate(
            """() => {
              const obj = { nested: { count: 1 } };
              GM_setValue('alpha', obj);
              obj.nested.count = 999;
              const read1 = GM_getValue('alpha', null);
              read1.nested.count = 555;
              const read2 = GM_getValue('alpha', null);
              GM_setValue('temp_key', 'bye');
              GM_deleteValue('temp_key');
              return {
                val: read2.nested.count,
                deleted: GM_getValue('temp_key', 'MISSING'),
                lsLen: localStorage.length,
                ssLen: sessionStorage.length,
                hasUnsafe: window.unsafeWindow === window && globalThis.unsafeWindow === window,
                handler: GM_info.scriptHandler,
                ver: GM_info.version,
              };
            }"""
        )
        self.assertEqual(res["val"], 1)
        self.assertEqual(res["deleted"], "MISSING")
        self.assertEqual(res["lsLen"], 0)
        self.assertEqual(res["ssLen"], 0)
        self.assertTrue(res["hasUnsafe"])
        self.assertEqual(res["handler"], "Tampermonkey")
        self.assertEqual(res["ver"], "5.3.3")

        sess.reload()
        persisted = sess.page.evaluate("() => GM_getValue('alpha', null)")
        self.assertEqual(persisted, {"nested": {"count": 1}})
        self.assertEqual(sess.page.evaluate("() => localStorage.length"), 0)

        # Menu register (string accessKey & options object) + invoke + unregister
        ids = sess.page.evaluate(
            """() => {
              const id1 = GM_registerMenuCommand('Save All', () => window.__probe.menuClicks.push('all'), 's');
              const id2 = GM_registerMenuCommand('Toggle Mode', () => window.__probe.menuClicks.push('mode'), { title: 'Switch', autoClose: false });
              return [id1, id2];
            }"""
        )
        self.assertEqual(ids, [1, 2])
        sess.flush()
        self.assertEqual(len(sess.gm.menu_commands), 2)
        self.assertEqual(sess.invoke_menu_command("Toggle Mode"), "Toggle Mode")
        sess.page.evaluate("(id) => GM_unregisterMenuCommand(id)", ids[0])
        sess.flush()
        self.assertEqual(sess.page.evaluate("() => window.__probe.menuClicks"), ["mode"])
        self.assertEqual(len(sess.gm.menu_commands), 1)
        self.assertEqual(len(sess.gm.unregister_log), 1)
        self.assertTrue(sess.gm.unregister_log[0]["existed"])

        # Clipboard
        sess.page.evaluate("() => GM_setClipboard('https://v1.pinimg.com/test.m3u8', 'text')")
        sess.flush()
        self.assertEqual(sess.gm.clipboard_log[-1]["text"], "https://v1.pinimg.com/test.m3u8")

        # urlchange (pushState, replaceState dedup, popstate, both handlers receive ev.url)
        sess.page.evaluate(
            """() => {
              history.pushState({}, '', '/pin/100000000000000001/');
              history.replaceState({}, '', '/pin/100000000000000001/'); // duplicate URL -> suppressed
              history.replaceState({}, '', '/pin/100000000000000002/');
            }"""
        )
        events = sess.page.evaluate("() => window.__probe.events")
        prop_urls = [e["url"] for e in events if e["kind"] == "prop"]
        ev_urls = [e["url"] for e in events if e["kind"] == "ev"]
        expected = [
            f"{pages.BASE_COM}/pin/100000000000000001/",
            f"{pages.BASE_COM}/pin/100000000000000002/",
        ]
        self.assertEqual(prop_urls, expected)
        self.assertEqual(ev_urls, expected)
        sess.assert_no_page_errors()

    @e2e_meta("SC-03", "self", ("F-11", "F-39"))
    def test_sc03_gm_xhr_csp_none_binary_redirect_timeout_abort(self) -> None:
        fx = get_fixtures()
        sess = self.make_session(use_artifact=False, respect_matches=False)
        orig_url = fx["png_opaque"].url("originals")
        redir_url = "https://i.pinimg.com/originals/99/88/77/99887700000000000000000000000001.jpg"
        slow_url = "https://i.pinimg.com/originals/99/88/77/99887700000000000000000000000002.jpg"
        sess.routes.set_status(redir_url, 302, redirect_to=fx["thumb_736"].url("736x"))
        sess.routes.set_status(slow_url, 200, body=fx["jpg_orig"].data, content_type="image/jpeg", delay_ms=400)

        sess.open(f"{pages.BASE_COM}/__e2e_csp_none__/")

        # Confirm page fetch() IS blocked by default-src 'none', proving GM_xmlhttpRequest bypasses CSP
        fetch_blocked = sess.page.evaluate(
            """async (url) => {
              try {
                await fetch(url);
                return false;
              } catch (_e) {
                return true;
              }
            }""",
            orig_url,
        )
        self.assertTrue(fetch_blocked)

        results = sess.page.evaluate(
            """async ([origUrl, redirUrl, slowUrl]) => {
              function xhr(opts) {
                return new Promise((resolve) => {
                  let handle;
                  handle = GM_xmlhttpRequest({
                    ...opts,
                    onload: (r) => resolve({ event: 'load', status: r.status, finalUrl: r.finalUrl, headers: r.responseHeaders, res: r.response, text: r.responseText }),
                    onerror: (r) => resolve({ event: 'error', status: r.status }),
                    ontimeout: (r) => resolve({ event: 'timeout', status: r.status }),
                    onabort: (r) => resolve({ event: 'abort', status: r.status }),
                  });
                  if (opts._abortAfterMs !== undefined) {
                    setTimeout(() => handle.abort(), opts._abortAfterMs);
                  }
                });
              }

              const abRes = await xhr({ url: origUrl, responseType: 'arraybuffer' });
              const abBytes = Array.from(new Uint8Array(abRes.res));

              const blobRes = await xhr({ url: origUrl, responseType: 'blob' });
              const blobBytes = Array.from(new Uint8Array(await blobRes.res.arrayBuffer()));

              const headRes = await xhr({ method: 'HEAD', url: origUrl });
              const redirRes = await xhr({ url: redirUrl, responseType: 'arraybuffer' });

              const t0 = performance.now();
              const timeoutRes = await xhr({ url: slowUrl, timeout: 60, responseType: 'arraybuffer' });
              const timeoutElapsed = performance.now() - t0;

              const abortRes = await xhr({ url: slowUrl, responseType: 'arraybuffer', _abortAfterMs: 30 });

              // Verify onload does NOT fire after abort
              let lateLoad = false;
              await new Promise((done) => {
                const h = GM_xmlhttpRequest({
                  url: slowUrl,
                  onload: () => { lateLoad = true; },
                  onerror: () => { lateLoad = true; },
                });
                setTimeout(() => h.abort(), 20);
                setTimeout(done, 520);
              });

              return {
                abBytes,
                abByteLen: abRes.res.byteLength,
                abHeaders: abRes.headers,
                blobBytes,
                blobType: blobRes.res.type,
                headStatus: headRes.status,
                headLen: headRes.text.length,
                redirFinalUrl: redirRes.finalUrl,
                timeoutEvent: timeoutRes.event,
                timeoutElapsed,
                abortEvent: abortRes.event,
                lateLoad,
              };
            }""",
            [orig_url, redir_url, slow_url],
        )

        self.assertEqual(bytes(results["abBytes"]), fx["png_opaque"].data)
        self.assertEqual(results["abByteLen"], len(fx["png_opaque"].data))
        self.assertIn("Content-Type: image/png", results["abHeaders"])
        self.assertEqual(bytes(results["blobBytes"]), fx["png_opaque"].data)
        self.assertEqual(results["blobType"], "image/png")
        self.assertEqual(results["headStatus"], 200)
        self.assertEqual(results["headLen"], 0)
        self.assertEqual(results["redirFinalUrl"], fx["thumb_736"].url("736x"))
        self.assertEqual(results["timeoutEvent"], "timeout")
        self.assertLess(results["timeoutElapsed"], 300)
        self.assertEqual(results["abortEvent"], "abort")
        self.assertFalse(results["lateLoad"])

    @e2e_meta("SC-04", "self", ("F-19", "F-32"))
    def test_sc04_gm_download_all_inputs_fallback_and_revoke_timing(self) -> None:
        fx = get_fixtures()
        png_b64 = base64.b64encode(fx["png_opaque"].data).decode("ascii")
        https_url = fx["jpg_orig"].url("originals")

        # 1. All 4 GM_download input types + both signatures
        sess = self.make_session(
            use_artifact=False,
            respect_matches=False,
            download_mode="browser",
        )
        sess.open(f"{pages.BASE_COM}/")
        sess.page.evaluate(
            """async ([pngB64, httpsUrl]) => {
              const bin = atob(pngB64);
              const u8 = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
              const blob = new Blob([u8], { type: 'image/png' });
              const blobUrl = URL.createObjectURL(blob);
              const dataUrl = 'data:image/png;base64,' + pngB64;

              await new Promise((res) => GM_download({ url: blob, name: 'from_blob.png', conflictAction: 'uniquify', onload: res }));
              await new Promise((res) => GM_download({ url: blobUrl, name: 'from_blob_url.png', conflictAction: 'uniquify', onload: res }));
              await new Promise((res) => GM_download({ url: dataUrl, name: 'from_data.png', onload: res }));
              await new Promise((res) => { GM_download(httpsUrl, 'from_https.jpg'); setTimeout(res, 120); });
              URL.revokeObjectURL(blobUrl);
            }""",
            [png_b64, https_url],
        )
        sess.flush()
        dls = {d["name"]: decode_download_bytes(d) for d in sess.gm.gm_downloads}
        self.assertEqual(dls["from_blob.png"], fx["png_opaque"].data)
        self.assertEqual(dls["from_blob_url.png"], fx["png_opaque"].data)
        self.assertEqual(dls["from_data.png"], fx["png_opaque"].data)
        self.assertEqual(dls["from_https.jpg"], fx["jpg_orig"].data)

        # 2. not_whitelisted rule + <a download> fallback with expect_download() + revokeDelayMs timing
        sess2 = self.make_session(
            use_artifact=False,
            respect_matches=False,
            download_mode="native",
            failure_rules=[DownloadFailureRule(error="not_whitelisted", ext=".webp")],
        )
        sess2.open(f"{pages.BASE_COM}/")
        webp_b64 = base64.b64encode(fx["webp_static"].data).decode("ascii")
        with sess2.page.expect_download() as dl_info:
            err_code = sess2.page.evaluate(
                """async (b64) => {
                  const bin = atob(b64);
                  const u8 = new Uint8Array(bin.length);
                  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                  const blob = new Blob([u8], { type: 'image/webp' });
                  const err = await new Promise((res) => GM_download({
                    url: blob,
                    name: 'test.webp',
                    onerror: (e) => res(e.error),
                    onload: () => res(null),
                  }));
                  const a = document.createElement('a');
                  const burl = URL.createObjectURL(blob);
                  a.href = burl;
                  a.download = 'fallback_test.webp';
                  document.body.appendChild(a);
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(burl), 120);
                  return err;
                }""",
                webp_b64,
            )
        pw_dl = dl_info.value
        self.assertEqual(err_code, "not_whitelisted")
        self.assertEqual(pw_dl.suggested_filename, "fallback_test.webp")
        self.assertEqual(Path(pw_dl.path()).read_bytes(), fx["webp_static"].data)
        sess2.page.wait_for_timeout(180)
        sess2.flush()
        self.assertEqual(len(sess2.gm.anchor_downloads), 1)
        ad = sess2.gm.anchor_downloads[0]
        self.assertEqual(decode_download_bytes(ad), fx["webp_static"].data)
        self.assertIsNotNone(ad["revokeDelayMs"])
        self.assertGreaterEqual(ad["revokeDelayMs"], 100)
        self.assertLess(ad["revokeDelayMs"], 400)

        # 3. downloadMode='disabled' emits not_enabled
        sess3 = self.make_session(use_artifact=False, respect_matches=False, download_mode="disabled")
        sess3.open(f"{pages.BASE_COM}/")
        disabled_err = sess3.page.evaluate(
            """() => new Promise((res) => GM_download({
              url: 'data:text/plain,hello',
              name: 'x.txt',
              onerror: (e) => res(e.error),
              onload: () => res(null),
            }))"""
        )
        self.assertEqual(disabled_err, "not_enabled")

    @e2e_meta("SC-05", "self", ("F-34", "F-35"))
    def test_sc05_unmocked_network_kill_switch(self) -> None:
        sess = self.make_session(
            use_artifact=False,
            respect_matches=False,
            check_leaks_on_teardown=False,
        )
        sess.open(f"{pages.BASE_COM}/")
        res = sess.page.evaluate(
            """async () => {
              let fetchFailed = false;
              try {
                await fetch('https://evil.example.com/pixel.png');
              } catch (_e) {
                fetchFailed = true;
              }
              const xhrEvent = await new Promise((resolve) => {
                GM_xmlhttpRequest({
                  url: 'https://evil.example.com/secret',
                  onload: () => resolve('load'),
                  onerror: () => resolve('error'),
                });
              });
              const crossTld = await new Promise((resolve) => {
                GM_xmlhttpRequest({
                  url: 'https://www.pinterest.jp/',
                  onload: () => resolve('load'),
                  onerror: () => resolve('error'),
                });
              });
              return { fetchFailed, xhrEvent, crossTld };
            }"""
        )
        self.assertTrue(res["fetchFailed"])
        self.assertEqual(res["xhrEvent"], "error")
        self.assertEqual(res["crossTld"], "error")
        urls = [r["url"] for r in sess.routes.unmocked_requests]
        self.assertIn("https://evil.example.com/pixel.png", urls)
        self.assertIn("https://evil.example.com/secret", urls)
        self.assertIn("https://www.pinterest.jp/", urls)

    @e2e_meta("SC-06", "self", ("F-12", "F-28", "F-39"))
    def test_sc06_pinterest_routes_dynamic_controls_and_headers(self) -> None:
        fx = get_fixtures()
        sess = self.make_session(use_artifact=False, respect_matches=False)
        target_url = fx["jpg_orig"].url("originals")
        sess.routes.set_status(target_url, 503, body=b"Busy", content_type="text/plain")
        sess.open(f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_API_ONLY}/")

        s1 = sess.page.evaluate(
            """(url) => new Promise((res) => GM_xmlhttpRequest({
              url,
              onload: (r) => res(r.status),
              onerror: () => res(0),
            }))""",
            target_url,
        )
        self.assertEqual(s1, 503)

        # Flip 503 -> 200 with JS-side delay
        sess.routes.set_status(
            target_url,
            200,
            body=fx["jpg_orig"].data,
            content_type="image/jpeg",
            delay_ms=120,
        )
        t_res = sess.page.evaluate(
            """(url) => new Promise((res) => {
              const t0 = performance.now();
              GM_xmlhttpRequest({
                url,
                responseType: 'arraybuffer',
                onload: (r) => res({ status: r.status, dt: performance.now() - t0, len: r.response.byteLength }),
              });
            })""",
            target_url,
        )
        self.assertEqual(t_res["status"], 200)
        self.assertGreaterEqual(t_res["dt"], 90)
        self.assertEqual(t_res["len"], len(fx["jpg_orig"].data))

        # Resource header audit
        api_url = (
            f"{pages.BASE_COM}/resource/PinResource/get/"
            f'?data={{"options":{{"id":"{pages.PIN_DETAIL_API_ONLY}"}}}}'
        )
        api_resp = sess.page.evaluate(
            """(url) => new Promise((res) => GM_xmlhttpRequest({
              url,
              responseType: 'json',
              headers: {
                'X-Requested-With': 'XMLHttpRequest',
                'X-CSRFToken': 'mock_csrf_123',
                'X-Pinterest-PWS-Handler': 'www/pin/[id].js',
              },
              onload: (r) => res({ status: r.status, orig: r.response.resource_response.data.images.orig.url }),
            }))""",
            api_url,
        )
        self.assertEqual(api_resp["status"], 200)
        self.assertEqual(api_resp["orig"], fx["png_diff_hash"].url("originals"))
        hdrs = sess.routes.assert_resource_headers("/resource/PinResource/get/")
        self.assertEqual(hdrs["x-pinterest-pws-handler"], "www/pin/[id].js")

    @e2e_meta("SC-07", "self", ("F-34",))
    def test_sc07_pages_valid_ssr_json_and_zero_external_urls(self) -> None:
        all_pages = {
            "home_feed": pages.home_feed_html(),
            "board_page": pages.board_page_html(),
            "board_empty": pages.board_empty_html(),
            "search_page": pages.search_page_html(),
            "pin_detail_static": pages.pin_detail_static_html(),
            "pin_detail_recipe": pages.pin_detail_recipe_html(),
            "pin_detail_carousel_slots": pages.pin_detail_carousel_html("carousel_slots"),
            "pin_detail_slots": pages.pin_detail_carousel_html("slots"),
            "pin_detail_items": pages.pin_detail_carousel_html("items"),
            "pin_detail_dom_only": pages.pin_detail_carousel_html("dom_only"),
            "pin_detail_story": pages.pin_detail_story_html(),
            "pin_detail_video_mp4": pages.pin_detail_video_mp4_html(),
            "pin_detail_video_gif": pages.pin_detail_video_gif_html(),
            "pin_detail_hls_only": pages.pin_detail_hls_only_html(),
            "pin_detail_api_only": pages.pin_detail_api_only_html(),
            "pin_detail_soft404": pages.pin_detail_soft404_html(),
            "gated_page": pages.gated_page_html(),
            "regional_jp": pages.regional_page_html(pages.PIN_REGIONAL_JP, "Kyoto", pages.REGIONAL_JP_PATH),
            "apex_com": pages.regional_page_html(pages.PIN_APEX_COM, "Apex", pages.APEX_COM_PATH),
            "excluded_host": pages.excluded_host_html("accounts.pinterest.com"),
            "strict_csp_none": pages.strict_csp_none_html(),
        }
        allowed_external = set(MOCK_HOSTS) | {"schema.org"}
        script_re = re.compile(
            r'<script(?:\s+id="([^"]+)")?\s+type="(application/(?:json|ld\+json))">(.*?)</script>',
            re.DOTALL,
        )
        url_re = re.compile(r'https?://[^\s"\'<>\\]+')
        for name, html_str in all_pages.items():
            for match in script_re.finditer(html_str):
                sid, stype, body = match.groups()
                try:
                    parsed = json.loads(body)
                except json.JSONDecodeError as exc:
                    self.fail(f"Invalid JSON in {name} script id={sid!r} type={stype!r}: {exc}")
                self.assertIsInstance(parsed, dict)
            for u in url_re.findall(html_str):
                host = (urlparse(u).hostname or "").lower()
                self.assertIn(
                    host,
                    allowed_external,
                    f"Unexpected external URL {u!r} in page builder {name!r}",
                )

    @e2e_meta("SC-08", "self", ("F-34",))
    def test_sc08_runner_missing_userscript_exits_two(self) -> None:
        missing = "/tmp/nonexistent-ps-e2e.user.js"
        proc = subprocess.run(
            [
                sys.executable,
                str(E2E_DIR / "run_e2e.py"),
                "--tier",
                "1",
                "--userscript",
                missing,
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 2, f"stdout={proc.stdout!r} stderr={proc.stderr!r}")
        self.assertIn("not found", proc.stderr.lower())
        self.assertIn("nonexistent-ps-e2e.user.js", proc.stderr)

    @e2e_meta("SC-09", "self", ("F-10", "F-32", "F-35", "F-39"))
    def test_sc09_connect_redirects_and_gm_download_channel(self) -> None:
        fx = get_fixtures()
        sess = self.make_session(
            use_artifact=False,
            respect_matches=False,
            check_leaks_on_teardown=False,
        )
        redir_cross = "https://i.pinimg.com/originals/44/44/44/44444444444444444444444444444444.jpg"
        sess.routes.set_status(redir_cross, 302, redirect_to="https://www.pinterest.jp/")
        valid_orig = fx["jpg_orig"].url("originals")
        sess.open(f"{pages.BASE_COM}/")

        res = sess.page.evaluate(
            """async ([redirCross, validOrig]) => {
              const xhrRedir = await new Promise((resolve) => GM_xmlhttpRequest({
                url: redirCross,
                onload: (r) => resolve({ ev: 'load', status: r.status, finalUrl: r.finalUrl }),
                onerror: (e) => resolve({ ev: 'error', error: e.error }),
              }));
              const dlCross = await new Promise((resolve) => GM_download({
                url: 'https://www.pinterest.jp/',
                name: 'cross.html',
                onload: () => resolve({ ev: 'load' }),
                onerror: (e) => resolve({ ev: 'error', error: e.error }),
              }));
              const dlRedir = await new Promise((resolve) => GM_download({
                url: redirCross,
                name: 'redir_cross.html',
                onload: () => resolve({ ev: 'load' }),
                onerror: (e) => resolve({ ev: 'error', error: e.error }),
              }));
              const dlOk = await new Promise((resolve) => GM_download({
                url: validOrig,
                name: 'ok.jpg',
                onload: () => resolve({ ev: 'load' }),
                onerror: (e) => resolve({ ev: 'error', error: e.error }),
              }));
              return { xhrRedir, dlCross, dlRedir, dlOk };
            }""",
            [redir_cross, valid_orig],
        )
        sess.flush()
        self.assertEqual(res["xhrRedir"]["ev"], "error")
        self.assertEqual(res["dlCross"]["ev"], "error")
        self.assertEqual(res["dlCross"]["error"], "not_succeeded")
        self.assertEqual(res["dlRedir"]["ev"], "error")
        self.assertEqual(res["dlRedir"]["error"], "not_succeeded")
        self.assertEqual(res["dlOk"]["ev"], "load")

        # Valid GM_download(https_url) logs under channel='gm_download', NOT 'gm_xhr'
        valid_logs = [r for r in sess.routes.request_log if r["url"] == valid_orig]
        self.assertEqual(len(valid_logs), 1)
        self.assertEqual(valid_logs[0]["channel"], "gm_download")
        denied = [r for r in sess.routes.unmocked_requests if r["reason"] == "connect_denied"]
        self.assertGreaterEqual(len(denied), 3)

        # N-4: resolve_download_url(..., enforce_connect=True) with empty page_url fails closed for non-pinimg hosts
        before_denied = len(denied)
        empty_page_deny = sess.routes.resolve_download_url("https://www.pinterest.jp/", enforce_connect=True)
        self.assertIn("@connect denied", empty_page_deny.get("error", ""))
        after_denied = [r for r in sess.routes.unmocked_requests if r["reason"] == "connect_denied"]
        self.assertEqual(len(after_denied), before_denied + 1)
        self.assertEqual(after_denied[-1]["channel"], "gm_download")
        empty_page_ok = sess.routes.resolve_download_url(valid_orig, enforce_connect=True)
        self.assertIn("bodyB64", empty_page_ok)
        self.assertTrue(empty_page_ok["bodyB64"])
        sess.assert_no_bridge_errors()

    @e2e_meta("SC-10", "self", ("F-24", "F-30", "F-32"))
    def test_sc10_data_urls_menu_ids_abort_and_circular_setvalue(self) -> None:
        fx = get_fixtures()
        png_b64 = base64.b64encode(fx["png_opaque"].data).decode("ascii")
        https_url = fx["jpg_orig"].url("originals")
        sess = self.make_session(use_artifact=False, respect_matches=False)
        sess.open(f"{pages.BASE_COM}/")

        res = sess.page.evaluate(
            """async ([pngB64, httpsUrl]) => {
              const dl = (opts) => new Promise((resolve) => {
                let done = false;
                const finish = (v) => { if (!done) { done = true; resolve(v); } };
                const t = setTimeout(() => finish({ ev: 'timeout' }), 500);
                GM_download({
                  ...opts,
                  onload: () => { clearTimeout(t); finish({ ev: 'load' }); },
                  onerror: (e) => { clearTimeout(t); finish({ ev: 'error', error: e.error }); },
                });
              });

              const rPct = await dl({ url: 'data:text/plain;charset=utf-8,hello%20world', name: 'pct.txt' });
              const rB64 = await dl({ url: 'data:image/png;CHARSET=UTF-8;BASE64,' + pngB64, name: 'cs.png' });
              const rBad = await dl({ url: 'data:text/plain,100%', name: 'bad_pct.txt' });
              const rUnknownBlob = await dl({ url: 'blob:https://www.pinterest.com/missing-id', name: 'missing.bin' });

              // Anchor parameterized data: download
              const a = document.createElement('a');
              a.href = 'data:text/plain;charset=utf-8,hello%20world';
              a.download = 'anchor_pct.txt';
              document.body.appendChild(a);
              a.click();

              // GM_xmlhttpRequest percent-decoded & case-insensitive BASE64 data: URLs
              const xhrPct = await new Promise((resolve) => GM_xmlhttpRequest({
                url: 'data:text/plain;charset=utf-8,hello%20world%21',
                onload: (r) => resolve(r.responseText),
              }));
              const xhrB64 = await new Promise((resolve) => GM_xmlhttpRequest({
                url: 'data:text/plain;charset=utf-8;BASE64,aGVsbG8=',
                onload: (r) => resolve(r.responseText),
              }));

              // D-4: invokeMenuCommand(removedNumericId) must throw instead of clicking another command
              const id1 = GM_registerMenuCommand('Cmd One', () => {}, 'a');
              GM_registerMenuCommand('Cmd Three', () => {}, { id: 10 });
              GM_unregisterMenuCommand(id1);
              let removedThrew = false;
              try {
                window.__psE2E.invokeMenuCommand(id1);
              } catch (err) {
                removedThrew = /not found/i.test(String(err));
              }

              // D-5: synchronous GM_download().abort() must NOT record completed downloads
              const h1 = GM_download({ url: httpsUrl, name: 'aborted_200.jpg' });
              h1.abort();
              const h2 = GM_download({ url: new Blob(['abc'], { type: 'text/plain' }), name: 'aborted_blob.txt' });
              h2.abort();

              // D-7: circular GM_setValue throws TypeError without poisoning store
              const circ = { ok: true };
              circ.self = circ;
              let circThrew = false;
              try {
                GM_setValue('circ', circ);
              } catch (err) {
                circThrew = err instanceof TypeError;
              }
              const circStored = GM_getValue('circ', 'ABSENT');

              return {
                rPct, rB64, rBad, rUnknownBlob, xhrPct, xhrB64, removedThrew, circThrew, circStored,
              };
            }""",
            [png_b64, https_url],
        )
        sess.flush()

        self.assertEqual(res["rPct"]["ev"], "load")
        self.assertEqual(res["rB64"]["ev"], "load")
        self.assertEqual(res["rBad"]["ev"], "error")
        self.assertEqual(res["rBad"]["error"], "not_succeeded")
        self.assertEqual(res["rUnknownBlob"]["ev"], "error")
        self.assertEqual(res["rUnknownBlob"]["error"], "not_succeeded")
        self.assertEqual(res["xhrPct"], "hello world!")
        self.assertEqual(res["xhrB64"], "hello")
        self.assertTrue(res["removedThrew"])
        self.assertTrue(res["circThrew"])
        self.assertEqual(res["circStored"], "ABSENT")

        by_name = {d["name"]: d for d in sess.gm.gm_downloads}
        self.assertEqual(decode_download_bytes(by_name["pct.txt"]), b"hello world")
        self.assertEqual(decode_download_bytes(by_name["cs.png"]), fx["png_opaque"].data)
        self.assertEqual(by_name["bad_pct.txt"]["errorEmitted"], "not_succeeded")
        self.assertEqual(by_name["missing.bin"]["errorEmitted"], "not_succeeded")
        self.assertNotIn("aborted_200.jpg", by_name)
        self.assertNotIn("aborted_blob.txt", by_name)
        anchor_by_name = {d["name"]: decode_download_bytes(d) for d in sess.gm.anchor_downloads}
        self.assertEqual(anchor_by_name["anchor_pct.txt"], b"hello world")

        # N-5.1: non-integer menu indices throw Range/out-of-range Error (not TypeError)
        idx_checks = sess.page.evaluate(
            """() => {
              const out = {};
              for (const [k, fn] of [
                ['float', () => window.__psE2E.invokeMenuCommandByIndex(1.5)],
                ['nan', () => window.__psE2E.invokeMenuCommand({ index: NaN })],
              ]) {
                try { fn(); out[k] = 'no_throw'; }
                catch (e) { out[k] = e.constructor.name + ':' + e.message; }
              }
              return out;
            }"""
        )
        for key in ("float", "nan"):
            self.assertNotIn("TypeError", idx_checks[key])
            self.assertRegex(idx_checks[key], r"out of range")

        # N-3: abort() inside details.onprogress suppresses onload and removes record
        onprog_evs = sess.page.evaluate(
            """async () => {
              const evs = [];
              let handle;
              await new Promise((resolve) => {
                handle = GM_download({
                  url: new Blob(['abort-in-progress'], { type: 'text/plain' }),
                  name: 'abort_in_progress.txt',
                  onprogress: () => { evs.push('prog'); handle.abort(); },
                  onload: () => { evs.push('load'); resolve(); },
                  onerror: () => { evs.push('error'); resolve(); },
                });
                setTimeout(resolve, 150);
              });
              return evs;
            }"""
        )
        sess.flush()
        self.assertEqual(onprog_evs, ["prog"])
        self.assertNotIn("abort_in_progress.txt", {d["name"] for d in sess.gm.gm_downloads})

        # N-1: cross-navigation GM_download ID monotonicity & navId-guarded in-flight abort
        sess.page.evaluate(
            """async () => {
              await new Promise((resolve, reject) => GM_download({
                url: new Blob(['page1'], { type: 'text/plain' }),
                name: 'page1_keep.txt',
                onload: () => resolve(),
                onerror: (e) => reject(new Error(e.error)),
              }));
            }"""
        )
        sess.flush()
        p1_rec = [d for d in sess.gm.gm_downloads if d["name"] == "page1_keep.txt"][0]
        sess.open(f"{pages.BASE_COM}/alice/architecture-refs/")
        sess.page.evaluate(
            """async () => {
              const origBridge = window.__psE2E_bridge_download;
              let markEntered;
              let releaseGate;
              const entered = new Promise((r) => { markEntered = r; });
              const gate = new Promise((r) => { releaseGate = r; });
              window.__psE2E_bridge_download = async (payload) => {
                markEntered();
                await gate;
                return origBridge(payload);
              };
              const h = GM_download({
                url: new Blob(['page2-abort'], { type: 'text/plain' }),
                name: 'page2_abort.txt',
              });
              await entered;
              h.abort();
              releaseGate();
              window.__psE2E_bridge_download = origBridge;
              await window.__psE2E.flush();
              await new Promise((resolve, reject) => GM_download({
                url: new Blob(['page2-keep'], { type: 'text/plain' }),
                name: 'page2_keep.txt',
                onload: () => resolve(),
                onerror: (e) => reject(new Error(e.error)),
              }));
              await window.__psE2E.flush();
            }"""
        )
        sess.flush()
        dl_by_name = {d["name"]: d for d in sess.gm.gm_downloads}
        self.assertIn("page1_keep.txt", dl_by_name)
        self.assertNotIn("page2_abort.txt", dl_by_name)
        self.assertIn("page2_keep.txt", dl_by_name)
        self.assertIsInstance(p1_rec["id"], int)
        self.assertIsInstance(dl_by_name["page2_keep.txt"]["id"], int)
        self.assertNotEqual(p1_rec["id"], dl_by_name["page2_keep.txt"]["id"])
        sess.assert_no_bridge_errors()

        # N-2: anchor data: decode failure & delayed __psE2E_bridge_error awaited by flush()
        sess_err = self.make_session(use_artifact=False, respect_matches=False)
        sess_err.open(f"{pages.BASE_COM}/")
        sess_err.page.evaluate(
            """async () => {
              const a = document.createElement('a');
              a.href = 'data:text/plain,100%';
              a.download = 'bad.txt';
              document.body.appendChild(a);
              a.click();
              await window.__psE2E.flush();
            }"""
        )
        self.assertTrue(
            any("anchor data: decode failed" in e for e in sess_err.gm.bridge_errors),
            f"Expected anchor decode error in Python bridge_errors, got {sess_err.gm.bridge_errors}",
        )
        sess_err.page.evaluate(
            """async () => {
              const origErr = window.__psE2E_bridge_error;
              window.__psE2E_bridge_error = (msg) =>
                new Promise((resolve) => setTimeout(() => resolve(origErr(msg)), 120));
              window.__psE2E_bridge_storeSet = () => Promise.reject(new Error('delayed_bridge_err'));
              GM_setValue('k', 'v');
              await window.__psE2E.flush();
              window.__psE2E_bridge_error = origErr;
            }"""
        )
        # Immediately observable in Python without a second sess_err.flush() call!
        self.assertTrue(
            any("delayed_bridge_err" in e for e in sess_err.gm.bridge_errors),
            f"Expected delayed_bridge_err immediately after JS flush(), got {sess_err.gm.bridge_errors}",
        )
        sess_err.close()
        self._sessions.remove(sess_err)

        # N-5.4: download_mode="disabled" takes precedence over _clientError and returns not_enabled
        sess_dis = self.make_session(use_artifact=False, respect_matches=False, download_mode="disabled")
        sess_dis.open(f"{pages.BASE_COM}/")
        dis_res = sess_dis.page.evaluate(
            """() => new Promise((resolve) => GM_download({
              url: 'data:text/plain,100%',
              name: 'bad.txt',
              onload: () => resolve({ ev: 'load' }),
              onerror: (e) => resolve({ ev: 'error', error: e.error }),
            }))"""
        )
        sess_dis.flush()
        self.assertEqual(dis_res, {"ev": "error", "error": "not_enabled"})
        self.assertEqual(sess_dis.gm.gm_downloads[0]["errorEmitted"], "not_enabled")
        sess_dis.assert_no_bridge_errors()
        sess_dis.close()
        self._sessions.remove(sess_dis)

    @e2e_meta("SC-11", "self", ("F-08", "F-20", "F-35"))
    def test_sc11_bom_match_header_mp4_zip_webp_and_thumb_guards(self) -> None:
        # D-6: UTF-8 BOM with respect_matches=True MUST fail closed
        bom = "\ufeff// ==UserScript==\n// @name X\n// @match *://*.pinterest.com/*\n// ==/UserScript==\n"
        with self.assertRaises(ValueError):
            E2ESession(userscript_text=bom, respect_matches=True)

        # Valueless directive (@noframes) + literal '?' in @match path
        hdr = parse_userscript_header(
            "// ==UserScript==\n"
            "// @name T\n"
            "// @match *://*.pinterest.com/a?b/*\n"
            "// @noframes\n"
            "// ==/UserScript==\n"
        )
        self.assertEqual(hdr.get_all("noframes"), [""])
        self.assertTrue(matches_userscript("https://www.pinterest.com/a?b/x", hdr))
        self.assertFalse(matches_userscript("https://www.pinterest.com/axb/x", hdr))

        # ALLOWED_GRANTS excludes GM_deleteValue (exact 9 grants from PROJECT.md § 3)
        self.assertNotIn("GM_deleteValue", ALLOWED_GRANTS)
        self.assertEqual(len(ALLOWED_GRANTS), 9)

        # verify_mp4_bytes rejects truncated ftyp, missing moov, size-8 ftyp, and empty moov
        with self.assertRaises(AssertionError):
            verify_mp4_bytes(b"\x00\x00\x00\x00ftypXXXX")
        with self.assertRaises(AssertionError):
            verify_mp4_bytes(struct.pack(">I4s", 16, b"ftyp") + b"isom1234")
        with self.assertRaises(AssertionError):
            verify_mp4_bytes(b"\x00\x00\x00\x08ftyp\x00\x00\x00\x08moov")
        with self.assertRaises(AssertionError):
            verify_mp4_bytes(
                struct.pack(">I4s", 16, b"ftyp") + b"isom\x00\x00\x02\x00" + struct.pack(">I4s", 8, b"moov")
            )

        # N-5.2: _match_pattern rejects trailing \n and preserves trailing '?'
        self.assertFalse(_match_pattern("*://*.pinterest.com/foo", "https://www.pinterest.com/foo\n"))
        self.assertTrue(_match_pattern("*://*.pinterest.com/a?", "https://www.pinterest.com/a?"))
        self.assertFalse(_match_pattern("*://*.pinterest.com/a?", "https://www.pinterest.com/a"))

        # verify_store_zip rejects duplicate names (silence expected ZipFile duplicate UserWarning)
        dup_buf = io.BytesIO()
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(dup_buf, "w", compression=zipfile.ZIP_STORED) as zf:
                zf.writestr("dup.bin", b"first")
                zf.writestr("dup.bin", b"second")
        with self.assertRaises(AssertionError):
            verify_zip_bytes(dup_buf.getvalue())

        # verify_store_zip rejects local-file-header-only CRC corruption & trailing bytes after EOCD
        good_zip_bytes = build_store_zip({"a.bin": b"hello world"})
        good_zip = bytearray(good_zip_bytes)
        self.assertEqual(good_zip[0:4], b"PK\x03\x04")
        good_zip[14] ^= 0xFF
        with self.assertRaises(AssertionError):
            verify_zip_bytes(bytes(good_zip))
        with self.assertRaises(AssertionError):
            verify_zip_bytes(good_zip_bytes + b"GARBAGE")

        # Streaming 0x0808 ZIP with data descriptor: valid passes, corrupted DD size & truncated DD fail
        def _build_dd_zip(payload: bytes, *, dd_csize: int, dd_usize: int, truncate_dd: bool = False) -> bytes:
            import zlib as _zlib

            name = b"s.bin"
            crc = _zlib.crc32(payload) & 0xFFFFFFFF
            lfh = struct.pack("<4sHHHHHIIIHH", b"PK\x03\x04", 20, 0x0808, 0, 0, 0, 0, 0, 0, len(name), 0) + name
            dd = struct.pack("<4sIII", b"PK\x07\x08", crc, dd_csize, dd_usize)
            if truncate_dd:
                cd = struct.pack(
                    "<4sHHHHHHIIIHHHHHII",
                    b"PK\x01\x02", 20, 20, 0x0808, 0, 0, 0, crc, len(payload), len(payload),
                    len(name), 0, 0, 0, 0, 0, 0,
                ) + name
                # Place LFH near the end (after CD) with zero bytes remaining for DD -> dd_start + 12 > len(raw)
                cd_off = 0
                lfh_off = len(cd) + 22
                cd = struct.pack(
                    "<4sHHHHHHIIIHHHHHII",
                    b"PK\x01\x02", 20, 20, 0x0808, 0, 0, 0, crc, len(payload), len(payload),
                    len(name), 0, 0, 0, 0, 0, lfh_off,
                ) + name
                eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, len(cd), cd_off, 0)
                return cd + eocd + lfh + payload + b"PK\x07\x08"
            cd_off = len(lfh) + len(payload) + len(dd)
            cd = struct.pack(
                "<4sHHHHHHIIIHHHHHII",
                b"PK\x01\x02", 20, 20, 0x0808, 0, 0, 0, crc, len(payload), len(payload),
                len(name), 0, 0, 0, 0, 0, 0,
            ) + name
            eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 1, 1, len(cd), cd_off, 0)
            return lfh + payload + dd + cd + eocd

        self.assertEqual(
            verify_zip_bytes(_build_dd_zip(b"stream", dd_csize=6, dd_usize=6)),
            {"s.bin": b"stream"},
        )
        with self.assertRaises(AssertionError):
            verify_zip_bytes(_build_dd_zip(b"stream", dd_csize=5, dd_usize=6))
        with self.assertRaises(AssertionError):
            verify_zip_bytes(_build_dd_zip(b"stream", dd_csize=6, dd_usize=6, truncate_dd=True))

        # WebP truncated ANMF chunk boundary, header-only frame count, & RIFF declared-size bound
        trunc_anmf = (
            b"RIFF\x24\x00\x00\x00WEBP"
            + b"ANMF" + struct.pack("<I", 4) + b"\x00\x00\x00\x00"
            + b"JUNK" + struct.pack("<I", 12) + b"\x00" * 4 + b"\x78\x00\x00" + b"\x00" * 5
        )
        self.assertIsNone(get_webp_anmf_duration_ms(trunc_anmf))
        self.assertEqual(get_webp_frame_count(b"RIFF\x04\x00\x00\x00WEBP"), 0)
        past_riff_anmf = b"ANMF" + struct.pack("<I", 16) + b"\x00" * 12 + b"\x78\x00\x00\x00"
        self.assertIsNone(get_webp_anmf_duration_ms(b"RIFF\x04\x00\x00\x00WEBP" + past_riff_anmf))
        self.assertEqual(get_webp_frame_count(b"RIFF\x04\x00\x00\x00WEBP" + past_riff_anmf), 0)

        # Case-insensitive, /vwebp/, and percent-encoded thumbnail URL rejection
        for bad_url in (
            "https://i.pinimg.com/736X/aa/bb/cc/aabbcc.jpg",
            "https://i.pinimg.com/vwebp/aa/bb/cc/aabbcc.webp",
            "https://i.pinimg.com/%37%33%36x/aa/bb/cc/aabbcc.jpg",
        ):
            with self.assertRaises(AssertionError):
                assert_no_thumbnail_bytes(
                    [{"name": "bad.jpg", "url": bad_url, "bytesB64": base64.b64encode(b"x").decode()}]
                )

    @e2e_meta("SC-12", "self", ("F-26", "F-34", "F-39"))
    def test_sc12_routes_hardening_clear_history_dialog_and_cli_conflict(self) -> None:
        r = PinterestRoutes()
        # Non-dict PinResource JSON returns 404 without AttributeError
        for payload in ("null", "[]", "123", '"hello"', '{"options":null}', '{"options":[]}', '{"options":"x"}'):
            resp = r.handle_gm_xhr(
                {"method": "GET", "url": f"https://www.pinterest.com/resource/PinResource/get/?data={payload}"}
            )
            self.assertEqual(resp["status"], 404, f"Unexpected status for payload={payload}")

        # URL normalization cases
        for url in (
            f"https://I.PINIMG.COM/originals/{get_fixtures()['jpg_orig'].sharded_path}.jpg",
            "https://WWW.PINTEREST.COM/alice/architecture-refs/",
            "https://www.pinterest.com/alice/architecture-refs",
            "https://www.pinterest.com:443/",
            "https://www.pinterest.com/alice/architecture-refs/#top",
            "https://www.pinterest.com/search/pins/?foo=1&q=minimal",
            f'https://www.pinterest.com/resource/PinResource/get?data={{"options":{{"id":"{pages.PIN_DETAIL_API_ONLY}"}}}}',
            f'https://www.pinterest.com/resource/PinResource/get//?data={{"options":{{"id":"{pages.PIN_DETAIL_API_ONLY}"}}}}',
        ):
            res = r.handle_gm_xhr({"method": "GET", "url": url})
            self.assertEqual(res["status"], 200, f"Expected 200 for normalized URL {url}")

        # Invalid ports, IPv6 brackets, trailing \n, and data: decode parity (N-5.3)
        self.assertFalse(r.is_mock_host("https://www.pinterest.com:abc/"))
        self.assertFalse(r.is_mock_host("https://www.pinterest.com:99999/"))
        self.assertIn("networkError", r.handle_gm_xhr({"method": "GET", "url": "https://i.pinimg.com:abc/x.jpg"}))
        bad_redir = "https://i.pinimg.com/originals/66/66/66/66666666666666666666666666666666.jpg"
        r.set_status(bad_redir, 302, redirect_to="https://i.pinimg.com:abc/x.jpg")
        self.assertIn("networkError", r.handle_gm_xhr({"method": "GET", "url": bad_redir}))
        self.assertEqual(r._normalize_url("http://[::1]:8080/test"), "http://[::1]:8080/test")
        nl_resp = r.handle_gm_xhr(
            {
                "method": "GET",
                "url": f'https://www.pinterest.com/resource/PinResource/get/\n?data={{"options":{{"id":"{pages.PIN_DETAIL_API_ONLY}"}}}}',
            }
        )
        self.assertEqual(nl_resp["status"], 404)
        for bad_data in (
            "data:text/plain,100%",
            "data:text/plain,%FF",
            "data:image/png;base64,aGVsbG8%20d29ybGQ=",
        ):
            self.assertIn("networkError", r.handle_gm_xhr({"method": "GET", "url": bad_data}), bad_data)

        # set_status preserves existing headers & deduplicates Content-Security-Policy case-insensitively
        r.set_status("https://www.pinterest.com/csp-test/", 200, body=b"ok", csp="default-src 'self'")
        r.set_status("https://www.pinterest.com/csp-test/", 503)
        self.assertEqual(
            r._lookup("https://www.pinterest.com/csp-test/").headers.get("Content-Security-Policy"),
            "default-src 'self'",
        )
        r.set_status(
            "https://www.pinterest.com/csp-dedup/",
            200,
            body=b"ok",
            headers={"content-security-policy": "default-src 'self'"},
            csp="default-src 'none'",
        )
        dedup_hdrs = r._lookup("https://www.pinterest.com/csp-dedup/").headers
        csp_keys = [k for k in dedup_hdrs if k.lower() == "content-security-policy"]
        self.assertEqual(csp_keys, ["Content-Security-Policy"])
        self.assertEqual(dedup_hdrs["Content-Security-Policy"], "default-src 'none'")

        # 204 /favicon.ico omits Content-Length
        fav = r._lookup("https://www.pinterest.com/favicon.ico")
        self.assertEqual(fav.status, 204)
        self.assertFalse(any(k.lower() == "content-length" for k in fav.effective_headers()))

        # headers["Location"] redirect followed & non-http(s) is_mock_host False
        src_loc = "https://i.pinimg.com/originals/55/55/55/55555555555555555555555555555555.jpg"
        dst_loc = get_fixtures()["jpg_orig"].url("originals")
        r.set_status(src_loc, 302, headers={"Location": dst_loc})
        loc_res = r.handle_gm_xhr({"method": "GET", "url": src_loc})
        self.assertEqual(loc_res["status"], 200)
        self.assertEqual(loc_res["finalUrl"], dst_loc)
        self.assertFalse(r.is_mock_host("ftp://i.pinimg.com/a.jpg"))

        # assert_resource_headers validates ALL matching calls (including slashless /get?)
        r.clear_logs()
        r.request_log.append(
            {"url": "https://www.pinterest.com/resource/PinResource/get/?a=1", "headers": {}}
        )
        r.request_log.append(
            {
                "url": "https://www.pinterest.com/resource/PinResource/get/?a=2",
                "headers": {
                    "X-Requested-With": "XMLHttpRequest",
                    "X-CSRFToken": "mock_csrf_123",
                    "X-Pinterest-PWS-Handler": "www/pin/[id].js",
                },
            }
        )
        with self.assertRaises(AssertionError):
            r.assert_resource_headers("/resource/PinResource/get/")
        r.clear_logs()
        r.request_log.append(
            {"url": "https://www.pinterest.com/resource/PinResource/get?data=1", "headers": {}}
        )
        with self.assertRaises(AssertionError):
            r.assert_resource_headers("/resource/PinResource/get/")

        # pin_detail_recipe_html & pin_detail_static_html emit served asset dimensions
        pws_re = re.compile(r'<script id="__PWS_DATA__" type="application/json">(.*?)</script>', re.S)
        recipe_data = json.loads(pws_re.search(pages.pin_detail_recipe_html()).group(1))
        recipe_orig = recipe_data["props"]["initialReduxState"]["pins"][pages.PIN_DETAIL_RECIPE]["images"]["orig"]
        self.assertEqual((recipe_orig["width"], recipe_orig["height"]), (180, 100))
        webp_html = pages.pin_detail_static_html(orig_url=get_fixtures()["webp_static"].url("originals"))
        webp_data = json.loads(pws_re.search(webp_html).group(1))
        webp_orig = webp_data["props"]["initialReduxState"]["pins"][pages.PIN_DETAIL_STATIC]["images"]["orig"]
        self.assertEqual((webp_orig["width"], webp_orig["height"]), (140, 90))

        # Zero 404s for all SSR-JSON image URLs across recipe, board, and gated pages
        url_re = re.compile(r'https://i\.pinimg\.com/[^\s"\'<>\\]+')
        for pname, markup in (
            ("recipe", pages.pin_detail_recipe_html()),
            ("board", pages.board_page_html()),
            ("gated", pages.gated_page_html()),
        ):
            for img_url in url_re.findall(markup):
                if "/originals/" in img_url and (
                    pages.FAIL_403_PATH in img_url or pages.STORY_403_PATH in img_url
                ):
                    continue
                self.assertEqual(
                    r._lookup(img_url).status,
                    200,
                    f"Missing route (non-200) on {pname}: {img_url}",
                )

        # clear_history cleans up dialog listener when Shadow DOM modal is used (no double-handle error)
        sess = self.make_session(use_artifact=False, respect_matches=False)
        sess.open(f"{pages.BASE_COM}/")
        sess.page.evaluate(
            """() => {
              const host = document.createElement('div');
              host.id = 'pinterest-saver-root';
              host.setAttribute('data-ps-host', 'true');
              const sr = host.attachShadow({ mode: 'open' });
              sr.innerHTML = `
                <button data-ps-tab="actions">Actions</button>
                <button data-ps-tab="settings">Settings</button>
                <button data-ps-action="clear-select" style="display:none">Clear</button>
                <button data-ps-action="clear-log">Clear Log</button>
                <button data-ps-action="clear-history">Clear History</button>
                <div id="modal" style="display:none">
                  <button id="ok">确认</button>
                  <button id="no">取消</button>
                </div>`;
              sr.querySelector('[data-ps-action="clear-history"]').addEventListener('click', () => {
                sr.getElementById('modal').style.display = 'block';
              });
              sr.getElementById('ok').addEventListener('click', () => {
                window.__confirmed = true;
                sr.getElementById('modal').style.display = 'none';
              });
              sr.getElementById('no').addEventListener('click', () => {
                window.__cancelled = true;
                sr.getElementById('modal').style.display = 'none';
              });
              document.body.appendChild(host);
            }"""
        )
        self.assertTrue(sess.clear_history(confirm=False))
        self.assertTrue(sess.clear_history(confirm=True))
        self.assertTrue(sess.page.evaluate("() => Boolean(window.__cancelled && window.__confirmed)"))
        # Fire a subsequent native dialog; if stale dismiss listener leaked, accept would fail!
        accepted = {"val": None}
        sess.page.once("dialog", lambda d: (accepted.update(val=True), d.accept()))
        dlg_ret = sess.page.evaluate("() => confirm('next?')")
        self.assertTrue(dlg_ret)
        self.assertTrue(accepted["val"])

        # Malformed unclosed IPv6 URLs must fail closed with zero ValueError (R5 B-1 / C5 I-1)
        class _FakeReq:
            def __init__(self, url: str) -> None:
                self.url = url
                self.method = "GET"
                self.headers: dict[str, str] = {}

        class _FakeRoute:
            def __init__(self, url: str) -> None:
                self.request = _FakeReq(url)
                self.aborted = False

            def abort(self) -> None:
                self.aborted = True

            def continue_(self) -> None:
                raise AssertionError("Malformed IPv6 route must abort, not continue")

            def fulfill(self, **kwargs: object) -> None:
                raise AssertionError(f"Malformed IPv6 route must abort, not fulfill: {kwargs}")

        for bad_v6 in ("https://[::1/", "https://[::1/bad"):
            r.clear_logs()
            self.assertIsNone(r._lookup(bad_v6))
            fr = _FakeRoute(bad_v6)
            r.handle_playwright_route(fr)
            self.assertTrue(fr.aborted)
            self.assertEqual(r.unmocked_requests[-1]["reason"], "unmocked_host")
            r.clear_logs()
            self.assertIn("networkError", r.handle_gm_xhr({"method": "GET", "url": bad_v6}))
            self.assertEqual(r.unmocked_requests[-1]["reason"], "unmocked_host")
            r.clear_logs()
            redir_src = "https://www.pinterest.com/r-bad-ipv6"
            r.set_status(redir_src, 302, redirect_to=bad_v6)
            self.assertIn("networkError", r.handle_gm_xhr({"method": "GET", "url": redir_src}))
            self.assertEqual(r.unmocked_requests[-1]["reason"], "unmocked_redirect_target")
            r.clear_logs()
            self.assertIn("error", r.resolve_download_url(bad_v6, enforce_connect=False))

        # Invalid page_url port fails closed (C5 L-3)
        r.clear_logs()
        self.assertIn(
            "error",
            r.resolve_download_url(
                "https://www.pinterest.com/",
                page_url="https://www.pinterest.com:abc/",
                enforce_connect=True,
            ),
        )
        ord_state = GmShimState()
        self.assertFalse(
            ord_state.check_connect_allowed(
                "https://www.pinterest.com/",
                "https://www.pinterest.com:abc/",
            )
        )

        # all_downloads() preserves chronological cross-nav order even when dispatchedAt resets (C5 L-1)
        ord_state.gm_downloads.append(
            {"id": 1, "_seq": ord_state.alloc_download_seq(), "name": "p1.txt", "dispatchedAt": 162.8}
        )
        ord_state.anchor_downloads.append(
            {"id": 1, "_seq": ord_state.alloc_download_seq(), "name": "p2.txt", "dispatchedAt": 152.2}
        )
        self.assertEqual([d["name"] for d in ord_state.all_downloads()], ["p1.txt", "p2.txt"])

        # GM_download must fire onerror (never hang) on 302->malformed IPv6 and bridge rejection (C5 I-1 / L-2)
        sess.routes.set_status("https://www.pinterest.com/r-ipv6-dl", 302, redirect_to="https://[::1/")
        dl_ipv6 = sess.page.evaluate(
            """() => new Promise((resolve) => {
              const timer = setTimeout(() => resolve({ timeout: true }), 1500);
              window.GM_download({
                url: 'https://www.pinterest.com/r-ipv6-dl',
                name: 'bad_ipv6.bin',
                onload: () => { clearTimeout(timer); resolve({ ok: true }); },
                onerror: (e) => { clearTimeout(timer); resolve({ ok: false, error: e.error, details: e.details }); },
              });
            })"""
        )
        self.assertFalse(dl_ipv6.get("timeout"), f"GM_download hung on malformed IPv6 redirect: {dl_ipv6}")
        self.assertFalse(dl_ipv6.get("ok"))
        self.assertEqual(dl_ipv6.get("error"), "not_succeeded")
        self.assertTrue(
            any(u["reason"] == "unmocked_redirect_target" for u in sess.routes.unmocked_requests),
            f"Expected unmocked_redirect_target in {sess.routes.unmocked_requests}",
        )
        sess.routes.unmocked_requests.clear()

        dl_reject = sess.page.evaluate(
            """() => new Promise((resolve) => {
              const origDl = window.__psE2E_bridge_download;
              window.__psE2E_bridge_download = () => Promise.reject(new Error('synthetic_dl_boom'));
              const timer = setTimeout(() => {
                window.__psE2E_bridge_download = origDl;
                resolve({ timeout: true });
              }, 1500);
              window.GM_download({
                url: 'data:text/plain,hello',
                name: 'reject.txt',
                onload: () => { clearTimeout(timer); window.__psE2E_bridge_download = origDl; resolve({ ok: true }); },
                onerror: (e) => { clearTimeout(timer); window.__psE2E_bridge_download = origDl; resolve({ ok: false, error: e.error, details: e.details }); },
              });
            })"""
        )
        sess.flush()
        self.assertFalse(dl_reject.get("timeout"), f"GM_download hung on bridge rejection: {dl_reject}")
        self.assertEqual(dl_reject.get("error"), "not_succeeded")
        self.assertIn("synthetic_dl_boom", dl_reject.get("details", ""))
        self.assertTrue(any("synthetic_dl_boom" in e for e in sess.gm.bridge_errors))

        # Sync-throwing __psE2E_bridge_error must not throw synchronously out of GM_download (C5 L-2)
        dl_sync_err = sess.page.evaluate(
            """() => new Promise((resolve) => {
              const origDl = window.__psE2E_bridge_download;
              const origErr = window.__psE2E_bridge_error;
              window.__psE2E_bridge_download = () => Promise.reject(new Error('dl_fail_with_sync_err'));
              window.__psE2E_bridge_error = () => { throw new Error('sync_err_boom'); };
              const timer = setTimeout(() => {
                window.__psE2E_bridge_download = origDl;
                window.__psE2E_bridge_error = origErr;
                resolve({ timeout: true });
              }, 1500);
              window.GM_download({
                url: 'data:text/plain,hello',
                name: 'sync_err.txt',
                onload: () => { clearTimeout(timer); window.__psE2E_bridge_download = origDl; window.__psE2E_bridge_error = origErr; resolve({ ok: true }); },
                onerror: (e) => { clearTimeout(timer); window.__psE2E_bridge_download = origDl; window.__psE2E_bridge_error = origErr; resolve({ ok: false, error: e.error, details: e.details }); },
              });
            })"""
        )
        self.assertFalse(dl_sync_err.get("timeout"), f"GM_download hung when bridge_error threw sync: {dl_sync_err}")
        self.assertEqual(dl_sync_err.get("error"), "not_succeeded")
        self.assertIn("dl_fail_with_sync_err", dl_sync_err.get("details", ""))
        sess.gm.bridge_errors.clear()

        # CLI conflict: --self-test --tier 1 exits 2
        proc = subprocess.run(
            [sys.executable, str(E2E_DIR / "run_e2e.py"), "--self-test", "--tier", "1"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 2, f"stdout={proc.stdout!r} stderr={proc.stderr!r}")
        self.assertIn("--self-test", proc.stderr)

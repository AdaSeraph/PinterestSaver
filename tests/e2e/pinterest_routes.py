"""Offline route table, SSR/API payloads, dynamic controls, and zero-leak kill switch."""

from __future__ import annotations

import base64
import json
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import parse_qs, unquote_to_bytes, urljoin, urlparse, urlunparse

from media_fixtures import get_fixtures
import pages


MOCK_HOSTS = frozenset(
    {
        "www.pinterest.com",
        "pinterest.com",
        "www.pinterest.jp",
        "accounts.pinterest.com",
        "accounts.pinterest.jp",
        "business.pinterest.de",
        "developers.pinterest.fr",
        "policy.pinterest.co.uk",
        "help.pinterest.jp",
        "i.pinimg.com",
        "v.pinimg.com",
        "v1.pinimg.com",
        "s.pinimg.com",
    }
)


@dataclass
class RouteResponse:
    status: int = 200
    body: bytes = b""
    content_type: str = "application/octet-stream"
    headers: Dict[str, str] = field(default_factory=dict)
    redirect_to: Optional[str] = None
    delay_ms: int = 0
    status_text: str = ""

    def effective_headers(self) -> Dict[str, str]:
        hdrs = dict(self.headers)
        if not any(k.lower() == "content-type" for k in hdrs) and self.content_type:
            hdrs["Content-Type"] = self.content_type
        if self.redirect_to and not any(k.lower() == "location" for k in hdrs):
            hdrs["Location"] = self.redirect_to
        if self.status != 204 and not any(k.lower() == "content-length" for k in hdrs):
            hdrs["Content-Length"] = str(len(self.body))
        return hdrs


def _default_status_text(status: int) -> str:
    return {
        200: "OK",
        204: "No Content",
        301: "Moved Permanently",
        302: "Found",
        307: "Temporary Redirect",
        400: "Bad Request",
        403: "Forbidden",
        404: "Not Found",
        500: "Internal Server Error",
        503: "Service Unavailable",
    }.get(status, "")


class PinterestRoutes:
    """In-memory route controller shared by Playwright ``page.route`` and GM XHR bridge."""

    def __init__(self, csp_mode: str = "default") -> None:
        self.fx = get_fixtures()
        self.csp_mode = csp_mode  # 'default' | 'strict_api_only' (/__e2e_csp_none__/ always uses STRICT_CSP_NONE)
        self._exact_routes: Dict[str, RouteResponse] = {}
        self.request_log: List[Dict[str, Any]] = []
        self.unmocked_requests: List[Dict[str, Any]] = []
        self._build_default_routes()

    def _html_resp(self, markup: str, csp: Optional[str] = None) -> RouteResponse:
        headers: Dict[str, str] = {}
        if csp:
            headers["Content-Security-Policy"] = csp
        return RouteResponse(
            status=200,
            body=markup.encode("utf-8"),
            content_type="text/html; charset=utf-8",
            headers=headers,
        )

    def _json_resp(self, payload: Any, status: int = 200) -> RouteResponse:
        return RouteResponse(
            status=status,
            body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            content_type="application/json; charset=utf-8",
        )

    def _media_resp(self, asset_key: str) -> RouteResponse:
        asset = self.fx[asset_key]
        return RouteResponse(
            status=200,
            body=asset.data,
            content_type=asset.content_type,
        )

    def _register_virtual_thumbs(
        self,
        path_stem: str,
        host: str = "i.pinimg.com",
        *,
        thumb_736_key: str = "thumb_736",
        extra_exts: tuple[str, ...] = (),
    ) -> None:
        exts = ("jpg",) + tuple(e for e in extra_exts if e != "jpg")
        for ext in exts:
            self._exact_routes[f"https://{host}/736x/{path_stem}.{ext}"] = self._media_resp(
                thumb_736_key
            )
            self._exact_routes[f"https://{host}/564x/{path_stem}.{ext}"] = self._media_resp(
                "thumb_564"
            )
            self._exact_routes[f"https://{host}/474x/{path_stem}.{ext}"] = self._media_resp(
                "thumb_474"
            )
            self._exact_routes[f"https://{host}/236x/{path_stem}.{ext}"] = self._media_resp(
                "thumb_236"
            )
            self._exact_routes[f"https://{host}/1200x/{path_stem}.{ext}"] = self._media_resp(
                "thumb_1200"
            )

    def _register_asset_all_sizes(self, asset_key: str, host: str = "i.pinimg.com") -> None:
        asset = self.fx[asset_key]
        self._exact_routes[asset.url("originals", host=host)] = self._media_resp(asset_key)
        # Previews on /736x/, /564x/, /474x/, /236x/, /1200x/ ALWAYS serve distinct thumb
        # bytes (for both .jpg and native ext) so any accidental fallback fails SHA-256 verification.
        self._register_virtual_thumbs(
            asset.sharded_path,
            host=host,
            thumb_736_key="thumb_736",
            extra_exts=(asset.ext,),
        )

    def _build_default_routes(self) -> None:
        # 1. Media assets
        for key in (
            "jpg_orig",
            "jpg_exif6",
            "png_opaque",
            "png_alpha",
            "webp_static",
            "webp_static_rgba",
            "webp_anim",
            "gif_anim",
            "avif_static",
            "png_diff_hash",
            "slide_1",
            "slide_2",
            "slide_3",
        ):
            self._register_asset_all_sizes(key)

        # Thumbnails accessed by their own paths
        for key, prefix in (
            ("thumb_1200", "1200x"),
            ("thumb_736", "736x"),
            ("thumb_564", "564x"),
            ("thumb_474", "474x"),
            ("thumb_236", "236x"),
        ):
            t = self.fx[key]
            self._exact_routes[t.url(prefix)] = self._media_resp(key)

        # Videos & HLS
        self._exact_routes[self.fx["mp4_480p"].url("videos/mc/480p", host="v1.pinimg.com")] = (
            self._media_resp("mp4_480p")
        )
        self._exact_routes[self.fx["mp4_720p"].url("videos/mc/720p", host="v1.pinimg.com")] = (
            self._media_resp("mp4_720p")
        )
        self._exact_routes[self.fx["mp4_1080p"].url("videos/mc/exp7", host="v1.pinimg.com")] = (
            self._media_resp("mp4_1080p")
        )
        self._exact_routes[self.fx["mp4_gif_loop"].url("videos/mc/720p", host="v1.pinimg.com")] = (
            self._media_resp("mp4_gif_loop")
        )
        self._exact_routes[self.fx["hls_m3u8"].url("videos/mc/hls", host="v1.pinimg.com")] = (
            self._media_resp("hls_m3u8")
        )

        # Special board / gated / API-only / mislabeled assets (all sized thumb routes registered)
        self._register_virtual_thumbs(pages.BOARD_JPG_PATH)
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.BOARD_JPG_PATH}.jpg"] = (
            self._media_resp("jpg_orig")
        )
        self._register_virtual_thumbs(pages.DIFF_HASH_PREVIEW_PATH)
        self._register_virtual_thumbs(pages.FAIL_403_PATH)
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.FAIL_403_PATH}.jpg"] = (
            RouteResponse(
                status=403,
                body=self.fx["err_xml_denied"].data,
                content_type="application/xml",
            )
        )
        self._register_virtual_thumbs(pages.STORY_403_PATH)
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.STORY_403_PATH}.jpg"] = (
            RouteResponse(
                status=403,
                body=self.fx["err_xml_denied"].data,
                content_type="application/xml",
            )
        )
        self._register_virtual_thumbs(pages.MISLABELED_JPG_PATH)
        # Intentionally serve PNG magic bytes under a .jpg URL with misleading Content-Type
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.MISLABELED_JPG_PATH}.jpg"] = (
            RouteResponse(
                status=200,
                body=self.fx["png_opaque"].data,
                content_type="image/jpeg",
            )
        )
        self._register_virtual_thumbs(pages.MORE_IDEAS_1_PATH, thumb_736_key="thumb_564")
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.MORE_IDEAS_1_PATH}.jpg"] = (
            self._media_resp("jpg_orig")
        )
        self._register_virtual_thumbs(pages.MORE_IDEAS_2_PATH, thumb_736_key="thumb_474")
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.MORE_IDEAS_2_PATH}.jpg"] = (
            self._media_resp("png_opaque")
        )
        self._register_virtual_thumbs(pages.GATED_1_PATH)
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.GATED_1_PATH}.jpg"] = (
            self._media_resp("jpg_orig")
        )
        self._register_virtual_thumbs(pages.GATED_2_PATH, extra_exts=("png",))
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.GATED_2_PATH}.png"] = (
            self._media_resp("png_opaque")
        )
        self._register_virtual_thumbs(pages.API_PREVIEW_PATH)
        self._register_virtual_thumbs(pages.REGIONAL_JP_PATH)
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.REGIONAL_JP_PATH}.jpg"] = (
            self._media_resp("jpg_orig")
        )
        self._register_virtual_thumbs(pages.APEX_COM_PATH)
        self._exact_routes[f"https://i.pinimg.com/originals/{pages.APEX_COM_PATH}.jpg"] = (
            self._media_resp("jpg_orig")
        )

        # HTTP 200 trap mocks for strict-validator tests (T1-10 / T2-08) so a buggy
        # validator accepting 75x75_RS, /vwebp/, query spoofs, http://, or .. gets caught
        self._exact_routes[
            f"https://i.pinimg.com/75x75_RS/{self.fx['thumb_236'].sharded_path}.jpg"
        ] = self._media_resp("thumb_236")
        self._exact_routes[
            f"https://i.pinimg.com/75x75_RS/{self.fx['jpg_orig'].sharded_path}.jpg"
        ] = self._media_resp("thumb_236")
        self._exact_routes[
            f"https://i.pinimg.com/vwebp/{self.fx['thumb_736'].sharded_path}.webp"
        ] = self._media_resp("thumb_736")
        self._exact_routes[
            f"https://i.pinimg.com/vwebp/{self.fx['jpg_orig'].sharded_path}.webp"
        ] = self._media_resp("thumb_736")
        self._exact_routes[
            f"https://i.pinimg.com/736x/{self.fx['thumb_736'].sharded_path}.jpg?x=/originals/fake.jpg"
        ] = self._media_resp("thumb_736")
        self._exact_routes[
            f"https://i.pinimg.com/736x/{self.fx['jpg_orig'].sharded_path}.jpg?x=/originals/a.jpg"
        ] = self._media_resp("thumb_736")
        self._exact_routes[
            f"http://i.pinimg.com/originals/{self.fx['thumb_736'].sharded_path}.jpg"
        ] = self._media_resp("thumb_736")
        self._exact_routes[
            f"https://i.pinimg.com/originals/../736x/{self.fx['thumb_736'].sharded_path}.jpg"
        ] = self._media_resp("thumb_736")

        # 2. Mock Pinterest HTML pages
        self._exact_routes[f"{pages.BASE_COM}/"] = self._html_resp(pages.home_feed_html())
        self._exact_routes[f"{pages.BASE_COM}/alice/architecture-refs/"] = self._html_resp(
            pages.board_page_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/alice/empty-board/"] = self._html_resp(
            pages.board_empty_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/search/pins/?q=minimal"] = self._html_resp(
            pages.search_page_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/search/pins/?q=gated"] = self._html_resp(
            pages.gated_page_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STATIC}/"] = self._html_resp(
            pages.pin_detail_static_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_RECIPE}/"] = self._html_resp(
            pages.pin_detail_recipe_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_CAROUSEL}/"] = self._html_resp(
            pages.pin_detail_carousel_html("carousel_slots")
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_STORY}/"] = self._html_resp(
            pages.pin_detail_story_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_VIDEO_MP4}/"] = self._html_resp(
            pages.pin_detail_video_mp4_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_VIDEO_GIF}/"] = self._html_resp(
            pages.pin_detail_video_gif_html()
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_HLS_ONLY}/"] = self._html_resp(
            pages.pin_detail_hls_only_html()
        )
        api_csp = pages.STRICT_CSP_API_ONLY if self.csp_mode == "strict_api_only" else None
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_API_ONLY}/"] = self._html_resp(
            pages.pin_detail_api_only_html(),
            csp=api_csp,
        )
        self._exact_routes[f"{pages.BASE_COM}/pin/{pages.PIN_DETAIL_SOFT404}/"] = self._html_resp(
            pages.pin_detail_soft404_html()
        )
        self._exact_routes[f"{pages.BASE_JP}/"] = self._html_resp(
            pages.regional_page_html(pages.PIN_REGIONAL_JP, "Kyoto Temple", pages.REGIONAL_JP_PATH)
        )
        self._exact_routes[f"{pages.BASE_APEX}/"] = self._html_resp(
            pages.regional_page_html(pages.PIN_APEX_COM, "Apex Sunset", pages.APEX_COM_PATH)
        )
        for excluded_host in (
            "accounts.pinterest.com",
            "accounts.pinterest.jp",
            "business.pinterest.de",
            "developers.pinterest.fr",
            "policy.pinterest.co.uk",
            "help.pinterest.jp",
        ):
            self._exact_routes[f"https://{excluded_host}/"] = self._html_resp(
                pages.excluded_host_html(excluded_host)
            )
        # Strict default-src 'none' page for self-check SC-03
        self._exact_routes[f"{pages.BASE_COM}/__e2e_csp_none__/"] = self._html_resp(
            pages.strict_csp_none_html(),
            csp=pages.STRICT_CSP_NONE,
        )

    @staticmethod
    def _normalize_url(url: str) -> str:
        try:
            parsed = urlparse(url)
            scheme = parsed.scheme.lower()
            if scheme not in ("http", "https"):
                return url
            host = (parsed.hostname or "").lower()
            port = parsed.port
        except ValueError:
            return url
        host_fmt = f"[{host}]" if ":" in host else host
        if port is None or (scheme == "https" and port == 443) or (scheme == "http" and port == 80):
            netloc = host_fmt
        else:
            netloc = f"{host_fmt}:{port}"
        path = parsed.path or "/"
        # Normalize missing or duplicate trailing slashes on /resource/<name>/get endpoints
        if re.match(r"\A/resource/[^/]+/get/*\Z", path):
            path = re.sub(r"/+\Z", "", path) + "/"
        return urlunparse((scheme, netloc, path, parsed.params, parsed.query, ""))

    def set_html(self, url: str, markup: str, csp: Optional[str] = None) -> None:
        self._exact_routes[self._normalize_url(url)] = self._html_resp(markup, csp=csp)

    def set_status(
        self,
        url: str,
        status: int,
        body: Optional[bytes] = None,
        content_type: Optional[str] = None,
        redirect_to: Optional[str] = None,
        delay_ms: int = 0,
        headers: Optional[Dict[str, str]] = None,
        csp: Optional[str] = None,
    ) -> None:
        norm = self._normalize_url(url)
        existing = self._exact_routes.get(norm)
        eff_body = body if body is not None else (existing.body if existing else b"")
        eff_ct = (
            content_type
            if content_type is not None
            else (existing.content_type if existing else "application/octet-stream")
        )
        # Preserve existing headers (e.g. CSP) unless caller explicitly passes a dict
        eff_hdrs = dict(headers) if headers is not None else (dict(existing.headers) if existing else {})
        if csp:
            eff_hdrs = {k: v for k, v in eff_hdrs.items() if k.lower() != "content-security-policy"}
            eff_hdrs["Content-Security-Policy"] = csp
        self._exact_routes[norm] = RouteResponse(
            status=status,
            body=eff_body,
            content_type=eff_ct,
            headers=eff_hdrs,
            redirect_to=redirect_to,
            delay_ms=delay_ms,
        )

    def set_delay(self, url: str, delay_ms: int) -> None:
        norm = self._normalize_url(url)
        existing = self._exact_routes.get(norm)
        if existing is None:
            raise KeyError(f"Cannot set delay on unregistered URL: {url}")
        existing.delay_ms = delay_ms

    def clear_logs(self) -> None:
        self.request_log.clear()
        self.unmocked_requests.clear()

    def _dynamic_resource_response(self, url: str) -> Optional[RouteResponse]:
        parsed = urlparse(url)
        path = parsed.path
        if re.match(r"\A/resource/[^/]+/get/*\Z", path):
            path = re.sub(r"/+\Z", "", path) + "/"
        if path == "/favicon.ico":
            return RouteResponse(status=204, body=b"", content_type="image/x-icon")

        if path == "/oembed.json":
            return self._json_resp({"error": "Not found"}, status=400)

        if path == "/resource/BoardFeedResource/get/":
            fx = get_fixtures()
            return self._json_resp(
                {
                    "resource_response": {
                        "status": "success",
                        "data": [
                            {
                                "id": pages.PIN_SEARCH_OBFUSCATED,
                                "title": "Minimal Lamp",
                                "board": {"name": "Search Minimal"},
                                "images": {
                                    "orig": {
                                        "url": fx["jpg_orig"].url("originals"),
                                        "width": 160,
                                        "height": 120,
                                    },
                                    "736x": {
                                        "url": f"https://i.pinimg.com/736x/{fx['jpg_orig'].sharded_path}.jpg",
                                        "width": 40,
                                        "height": 30,
                                    },
                                },
                            },
                            {
                                "id": pages.PIN_SEARCH_SEO,
                                "title": "Ceramic Mug",
                                "board": {"name": "Search Minimal"},
                                "images": {
                                    "orig": {
                                        "url": fx["webp_static"].url("originals"),
                                        "width": 140,
                                        "height": 90,
                                    },
                                    "736x": {
                                        "url": f"https://i.pinimg.com/736x/{fx['webp_static'].sharded_path}.jpg",
                                        "width": 40,
                                        "height": 30,
                                    },
                                },
                            },
                        ],
                    }
                }
            )

        if path == "/resource/BaseSearchResource/get/":
            fx = get_fixtures()
            return self._json_resp(
                {
                    "resource_response": {
                        "status": "success",
                        "data": {
                            "results": [
                                {
                                    "id": pages.PIN_SEARCH_SENT,
                                    "title": "Amber Vase",
                                    "board": {"name": "Search Minimal"},
                                    "images": {
                                        "orig": {
                                            "url": fx["avif_static"].url("originals"),
                                            "width": 96,
                                            "height": 64,
                                        }
                                    },
                                },
                                {
                                    "id": pages.PIN_SEARCH_MISLABELED,
                                    "title": "PNG As JPG",
                                    "board": {"name": "Search Minimal"},
                                    "images": {
                                        "orig": {
                                            "url": f"https://i.pinimg.com/originals/{pages.MISLABELED_JPG_PATH}.jpg",
                                            "width": 180,
                                            "height": 100,
                                        }
                                    },
                                },
                            ]
                        },
                    }
                }
            )

        if path == "/resource/HomefeedResource/get/":
            host = (parsed.hostname or "").lower()
            if host == "www.pinterest.jp":
                pin_id, title, stem = pages.PIN_REGIONAL_JP, "Kyoto Temple", pages.REGIONAL_JP_PATH
            else:
                pin_id, title, stem = pages.PIN_APEX_COM, "Apex Sunset", pages.APEX_COM_PATH
            return self._json_resp(
                {
                    "resource_response": {
                        "status": "success",
                        "data": [
                            {
                                "id": pin_id,
                                "title": title,
                                "board": {"name": "Regional Feed"},
                                "images": {
                                    "orig": {
                                        "url": f"https://i.pinimg.com/originals/{stem}.jpg",
                                        "width": 160,
                                        "height": 120,
                                    },
                                    "736x": {
                                        "url": f"https://i.pinimg.com/736x/{stem}.jpg",
                                        "width": 40,
                                        "height": 30,
                                    },
                                },
                            }
                        ],
                    }
                }
            )

        if path == "/resource/PinResource/get/":
            qs = parse_qs(parsed.query)
            pin_id = ""
            raw_data = qs.get("data", [""])[0]
            if raw_data:
                try:
                    parsed_data = json.loads(raw_data)
                    if isinstance(parsed_data, dict):
                        opts = parsed_data.get("options")
                        if isinstance(opts, dict) and opts.get("id") is not None:
                            pin_id = str(opts.get("id"))
                except json.JSONDecodeError:
                    pin_id = ""
            if pin_id == pages.PIN_DETAIL_API_ONLY:
                diff = self.fx["png_diff_hash"]
                return self._json_resp(
                    {
                        "resource_response": {
                            "status": "success",
                            "data": {
                                "id": pages.PIN_DETAIL_API_ONLY,
                                "title": "API Only Original",
                                "board": {"name": "API Board"},
                                "pinner": {"full_name": "Alice"},
                                "images": {
                                    "orig": {
                                        "url": diff.url("originals"),
                                        "width": diff.width,
                                        "height": diff.height,
                                    },
                                    "736x": {
                                        "url": f"https://i.pinimg.com/736x/{pages.API_PREVIEW_PATH}.jpg",
                                        "width": 40,
                                        "height": 30,
                                    },
                                },
                            },
                        }
                    }
                )
            if pin_id == pages.PIN_DETAIL_SOFT404:
                return self._json_resp(
                    {"resource_response": {"status": "failure", "data": None}},
                    status=404,
                )
            return self._json_resp(
                {"resource_response": {"status": "failure", "data": None}},
                status=404,
            )

        return None

    def _lookup(self, url: str) -> Optional[RouteResponse]:
        if any(ch in url for ch in ("\r", "\n", "\t")):
            if self.is_mock_host(url):
                return RouteResponse(
                    status=404,
                    body=b"Not Found",
                    content_type="text/plain; charset=utf-8",
                )
            return None
        norm = self._normalize_url(url)
        if norm in self._exact_routes:
            return self._exact_routes[norm]
        try:
            parsed = urlparse(norm)
            _ = parsed.port
        except ValueError:
            return None
        if not parsed.query:
            alt_path = parsed.path.rstrip("/") if parsed.path.endswith("/") and parsed.path != "/" else (parsed.path + "/")
            alt_url = urlunparse((parsed.scheme, parsed.netloc, alt_path, parsed.params, "", ""))
            if alt_url in self._exact_routes:
                return self._exact_routes[alt_url]
        elif parsed.path in ("/search/pins", "/search/pins/"):
            q_vals = parse_qs(parsed.query).get("q", [])
            if q_vals:
                canon = urlunparse((parsed.scheme, parsed.netloc, "/search/pins/", "", f"q={q_vals[0]}", ""))
                if canon in self._exact_routes:
                    return self._exact_routes[canon]
        dyn = self._dynamic_resource_response(norm)
        if dyn is not None:
            return dyn
        # Unknown paths on known mock Pinterest / pinimg hosts return 404 (needed for
        # extension probing like .jpg -> 404 -> .png -> 200) without triggering kill switch.
        if self.is_mock_host(norm):
            return RouteResponse(
                status=404,
                body=b"Not Found",
                content_type="text/plain; charset=utf-8",
            )
        return None

    def is_mock_host(self, url: str) -> bool:
        try:
            parsed = urlparse(url)
            if parsed.scheme.lower() not in ("http", "https"):
                return False
            _ = parsed.port  # reject non-numeric / out-of-range ports
            host = (parsed.hostname or "").lower()
        except ValueError:
            return False
        return host in MOCK_HOSTS

    def handle_playwright_route(self, route: Any) -> None:
        req = route.request
        url = req.url
        try:
            parsed = urlparse(url)
        except ValueError:
            self.unmocked_requests.append(
                {"channel": "browser", "method": req.method, "url": url, "reason": "unmocked_host"}
            )
            route.abort()
            return
        if parsed.scheme.lower() not in ("http", "https"):
            route.continue_()
            return

        if not self.is_mock_host(url):
            self.unmocked_requests.append(
                {"channel": "browser", "method": req.method, "url": url, "reason": "unmocked_host"}
            )
            route.abort()
            return

        resp = self._lookup(url)
        assert resp is not None  # is_mock_host guarantees _lookup returns a RouteResponse or 404

        self.request_log.append(
            {
                "channel": "browser",
                "method": req.method,
                "url": url,
                "headers": dict(req.headers),
                "status": resp.status,
                "bytes": len(resp.body),
            }
        )
        route.fulfill(
            status=resp.status,
            headers=resp.effective_headers(),
            body=resp.body if req.method != "HEAD" else b"",
        )

    def handle_gm_xhr(self, req: Dict[str, Any]) -> Dict[str, Any]:
        method = str(req.get("method", "GET")).upper()
        url = str(req.get("url", ""))
        headers = dict(req.get("headers") or {})
        channel = str(req.get("_channel") or "gm_xhr")
        check_connect: Optional[Callable[[str], bool]] = req.get("_checkConnect")

        if req.get("_connectDenied") or (check_connect is not None and not check_connect(url)):
            self.unmocked_requests.append(
                {
                    "channel": channel,
                    "method": method,
                    "url": url,
                    "reason": "connect_denied",
                }
            )
            return {"networkError": f"@connect denied for {url}"}

        try:
            parsed = urlparse(url)
        except ValueError:
            self.unmocked_requests.append(
                {
                    "channel": channel,
                    "method": method,
                    "url": url,
                    "reason": "unmocked_host",
                }
            )
            return {"networkError": f"Unmocked external request blocked: {url}"}
        if parsed.scheme.lower() == "data":
            if "," not in url:
                return {"networkError": f"Malformed data URL: {url}"}
            head, raw_payload = url.split(",", 1)
            meta = head[5:]
            parts = meta.split(";")
            mime = (parts[0] or "").strip() or "application/octet-stream"
            is_b64 = len(parts) > 1 and parts[-1].strip().lower() == "base64"
            if is_b64:
                compact = re.sub(r"\s+", "", raw_payload)
                try:
                    body_bytes = base64.b64decode(compact, validate=True)
                except Exception as exc:
                    return {"networkError": f"Invalid base64 data URL: {exc}"}
            else:
                if re.search(r"%(?![0-9A-Fa-f]{2})", raw_payload):
                    return {"networkError": f"Malformed percent-encoding in data URL: {url}"}
                body_bytes = unquote_to_bytes(raw_payload)
                try:
                    body_bytes.decode("utf-8")
                except UnicodeDecodeError as exc:
                    return {"networkError": f"Invalid UTF-8 in data URL: {exc}"}
            return {
                "status": 200,
                "statusText": "OK",
                "finalUrl": url,
                "responseHeaders": f"Content-Type: {mime}\r\n",
                "bodyB64": base64.b64encode(body_bytes).decode("ascii"),
                "delayMs": 0,
            }

        if not self.is_mock_host(url):
            self.unmocked_requests.append(
                {
                    "channel": channel,
                    "method": method,
                    "url": url,
                    "reason": "unmocked_host",
                }
            )
            return {"networkError": f"Unmocked external request blocked: {url}"}

        current_url = url
        total_delay = 0
        hops = 0
        final_resp: Optional[RouteResponse] = None
        while hops < 5:
            hops += 1
            resp = self._lookup(current_url)
            if resp is None:
                self.unmocked_requests.append(
                    {
                        "channel": channel,
                        "method": method,
                        "url": current_url,
                        "reason": "unmocked_redirect_target",
                    }
                )
                return {"networkError": f"Unmocked redirect target blocked: {current_url}"}

            total_delay += int(resp.delay_ms or 0)
            self.request_log.append(
                {
                    "channel": channel,
                    "method": method,
                    "url": current_url,
                    "headers": headers,
                    "status": resp.status,
                    "bytes": len(resp.body),
                    "timeout": req.get("timeout", 0),
                    "hasFetch": req.get("hasFetch", False),
                    "fetch": req.get("fetch"),
                    "hasAnonymous": req.get("hasAnonymous", False),
                    "anonymous": req.get("anonymous"),
                    "hasRedirect": req.get("hasRedirect", False),
                    "redirect": req.get("redirect"),
                }
            )

            loc = resp.redirect_to
            if not loc:
                for hk, hv in resp.headers.items():
                    if hk.lower() == "location":
                        loc = hv
                        break

            if resp.status in (301, 302, 303, 307, 308) and loc:
                try:
                    next_url = urljoin(current_url, loc)
                except ValueError:
                    self.unmocked_requests.append(
                        {
                            "channel": channel,
                            "method": method,
                            "url": loc,
                            "reason": "unmocked_redirect_target",
                        }
                    )
                    return {"networkError": f"Unmocked redirect target blocked: {loc}"}
                if not self.is_mock_host(next_url):
                    self.unmocked_requests.append(
                        {
                            "channel": channel,
                            "method": method,
                            "url": next_url,
                            "reason": "unmocked_redirect_target",
                        }
                    )
                    return {"networkError": f"Unmocked redirect target blocked: {next_url}"}
                if check_connect is not None and not check_connect(next_url):
                    self.unmocked_requests.append(
                        {
                            "channel": channel,
                            "method": method,
                            "url": next_url,
                            "reason": "connect_denied",
                        }
                    )
                    return {"networkError": f"@connect denied for redirect target {next_url}"}
                current_url = next_url
                continue

            final_resp = resp
            break

        if final_resp is None:
            return {"networkError": "Too many redirects"}

        hdr_lines = [f"{k}: {v}" for k, v in final_resp.effective_headers().items()]
        raw_body = b"" if method == "HEAD" else final_resp.body
        return {
            "status": final_resp.status,
            "statusText": final_resp.status_text or _default_status_text(final_resp.status),
            "finalUrl": current_url,
            "responseHeaders": "\r\n".join(hdr_lines) + ("\r\n" if hdr_lines else ""),
            "bodyB64": base64.b64encode(raw_body).decode("ascii"),
            "delayMs": total_delay,
        }

    def resolve_download_url(
        self,
        url: str,
        page_url: str = "",
        check_connect: Optional[Callable[[str], bool]] = None,
        enforce_connect: bool = True,
    ) -> Dict[str, Any]:
        eff_check = check_connect
        if eff_check is None and enforce_connect:
            try:
                pp = urlparse(page_url)
                if page_url:
                    _ = pp.port  # reject invalid ports safely
                page_host = (pp.hostname or "").lower()
            except ValueError:
                page_host = ""

            def eff_check(target: str) -> bool:
                try:
                    tp = urlparse(target)
                    scheme = tp.scheme.lower()
                    if scheme in ("data", "blob"):
                        return True
                    if scheme not in ("http", "https"):
                        return False
                    _ = tp.port  # reject invalid ports safely
                    th = (tp.hostname or "").lower()
                except ValueError:
                    return False
                if th == "pinimg.com" or th.endswith(".pinimg.com"):
                    return True
                return bool(page_host and th == page_host)

        connect_denied = bool(eff_check is not None and not eff_check(url))
        res = self.handle_gm_xhr(
            {
                "method": "GET",
                "url": url,
                "_channel": "gm_download",
                "_connectDenied": connect_denied,
                "_checkConnect": eff_check,
            }
        )
        if res.get("networkError"):
            return {"error": res["networkError"]}
        if int(res.get("status", 0)) >= 400:
            return {"error": f"HTTP {res['status']}"}
        ct = ""
        for line in res.get("responseHeaders", "").splitlines():
            if line.lower().startswith("content-type:"):
                ct = line.split(":", 1)[1].strip()
                break
        return {"bodyB64": res.get("bodyB64", ""), "mime": ct}

    def assert_resource_headers(self, path_substr: str = "/resource/PinResource/get/") -> Dict[str, str]:
        """Assert required same-origin Pinterest Resource headers were sent on every matching call."""
        matches = [
            rec
            for rec in self.request_log
            if path_substr in rec["url"] or path_substr in self._normalize_url(rec["url"])
        ]
        if not matches:
            raise AssertionError(f"Expected request matching {path_substr!r}, found none")
        last_hdrs: Dict[str, str] = {}
        for idx, rec in enumerate(matches):
            hdrs = {k.lower(): str(v) for k, v in (rec.get("headers") or {}).items()}
            if hdrs.get("x-requested-with") != "XMLHttpRequest":
                raise AssertionError(
                    f"Request[{idx}] {rec['url']} expected X-Requested-With: XMLHttpRequest, "
                    f"got {hdrs.get('x-requested-with')!r}"
                )
            if hdrs.get("x-csrftoken") != "mock_csrf_123":
                raise AssertionError(
                    f"Request[{idx}] {rec['url']} expected X-CSRFToken: mock_csrf_123, "
                    f"got {hdrs.get('x-csrftoken')!r}"
                )
            if not hdrs.get("x-pinterest-pws-handler"):
                raise AssertionError(
                    f"Request[{idx}] {rec['url']} expected non-empty X-Pinterest-PWS-Handler header"
                )
            last_hdrs = hdrs
        return last_hdrs

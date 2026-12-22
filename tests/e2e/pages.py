"""Mock Pinterest HTML page builders and canonical fixture metadata.

Zero external URLs, fonts, scripts, or CDN links anywhere — every asset points
at virtual mock hosts served strictly by ``pinterest_routes.py``.
"""

from __future__ import annotations

import html
import json
from typing import Any, Dict, List, Optional

from media_fixtures import get_fixtures


# Canonical mock URLs & Pin IDs shared by pages.py, pinterest_routes.py, and tests.
BASE_COM = "https://www.pinterest.com"
BASE_APEX = "https://pinterest.com"
BASE_JP = "https://www.pinterest.jp"

PIN_HOME_JPG = "100000000000000001"
PIN_HOME_PNG_ALPHA = "100000000000000011"
PIN_HOME_GIF = "100000000000000012"
PIN_HOME_WEBP_STATIC = "100000000000000013"
PIN_HOME_WEBP_ANIM = "100000000000000014"
PIN_HOME_EXIF6 = "100000000000000015"

PIN_BOARD_JPG = "100000000000000021"
PIN_BOARD_DIFF_HASH = "100000000000000022"
PIN_BOARD_CAROUSEL = "100000000000000023"
PIN_BOARD_403 = "100000000000000024"
PIN_MORE_IDEAS_1 = "100000000000000091"
PIN_MORE_IDEAS_2 = "100000000000000092"

PIN_DETAIL_STATIC = "100000000000000001"
PIN_DETAIL_CAROUSEL = "100000000000000002"
PIN_DETAIL_STORY = "100000000000000003"
PIN_DETAIL_VIDEO_MP4 = "100000000000000004"
PIN_DETAIL_VIDEO_GIF = "100000000000000005"
PIN_DETAIL_HLS_ONLY = "100000000000000006"
PIN_DETAIL_API_ONLY = "100000000000000007"
PIN_DETAIL_RECIPE = "100000000000000009"
PIN_DETAIL_SOFT404 = "999999999999999999"

PIN_SEARCH_OBFUSCATED = "e1_AbCdEf1234567890"
PIN_SEARCH_SEO = "15762667477554823"
PIN_SEARCH_SENT = "200000000000000001"
PIN_SEARCH_MISLABELED = "200000000000000002"

PIN_GATED_DUP = "300000000000000001"
PIN_GATED_STRUCT = "300000000000000002"

PIN_REGIONAL_JP = "400000000000000001"
PIN_APEX_COM = "400000000000000002"

# Virtual paths for special edge-case assets
DIFF_HASH_PREVIEW_PATH = "22/22/22/2222222222222222222222222222220a"
FAIL_403_PATH = "22/22/22/22222222222222222222222222222204"
STORY_403_PATH = "33/33/33/33333333333333333333333333333304"
MISLABELED_JPG_PATH = "77/77/77/77777777777777777777777777777701"
MORE_IDEAS_1_PATH = "88/88/88/88888888888888888888888888888801"
MORE_IDEAS_2_PATH = "88/88/88/88888888888888888888888888888802"
GATED_1_PATH = "aa/aa/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01"
GATED_2_PATH = "aa/aa/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa02"
BOARD_JPG_PATH = "bb/bb/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb01"
API_PREVIEW_PATH = "cc/cc/cc/cccccccccccccccccccccccccccccc01"
REGIONAL_JP_PATH = "dd/dd/dd/dddddddddddddddddddddddddddddd01"
APEX_COM_PATH = "dd/dd/dd/dddddddddddddddddddddddddddddd02"

STRICT_CSP_API_ONLY = (
    "default-src 'self'; connect-src 'self'; "
    "img-src 'self' https://i.pinimg.com; script-src 'self' 'unsafe-inline'; "
    "style-src 'self' 'unsafe-inline'"
)
STRICT_CSP_NONE = "default-src 'none'"


def _json_script(script_id: Optional[str], data: Any, script_type: str = "application/json") -> str:
    # Escape closing script tags safely while keeping valid JSON
    raw = json.dumps(data, ensure_ascii=False).replace("</", "<\\/")
    id_attr = f' id="{html.escape(script_id)}"' if script_id else ""
    return f'<script{id_attr} type="{html.escape(script_type)}">{raw}</script>'


def _doc_shell(
    title: str,
    body_html: str,
    head_extra: str = "",
    body_scripts: str = "",
) -> str:
    return (
        "<!doctype html>\n"
        '<html lang="en">\n'
        "<head>\n"
        '  <meta charset="utf-8">\n'
        f"  <title>{html.escape(title)}</title>\n"
        "  <style>\n"
        "    body { font-family: sans-serif; margin: 16px; background: #fff; color: #111; }\n"
        "    .grid { display: flex; flex-wrap: wrap; gap: 16px; }\n"
        "    [data-test-id='pinWrapper'], [data-test-id='gated-pin-rep'], .struct-card {\n"
        "      position: relative; width: 220px; min-height: 180px; border: 1px solid #ddd;\n"
        "      padding: 8px; box-sizing: border-box; }\n"
        "    [data-test-id='pinWrapper'] img, [data-test-id='gated-pin-rep'] img,\n"
        "    .struct-card img { width: 100%; height: 140px; object-fit: cover; display: block; }\n"
        "  </style>\n"
        f"  {head_extra}\n"
        "</head>\n"
        "<body>\n"
        f"  {body_html}\n"
        f"  {body_scripts}\n"
        "</body>\n"
        "</html>\n"
    )


def _pin_card(
    pin_id: str,
    href: str,
    thumb_url: str,
    alt: str,
    test_id: str = "pinWrapper",
    extra_attr: str = "",
) -> str:
    del pin_id
    tid_attr = f' data-test-id="{html.escape(test_id)}"' if test_id else ' class="struct-card"'
    srcset = f"{thumb_url} 1x"
    return (
        f'<div{tid_attr}{extra_attr}>'
        f'<div data-test-id="pin">' if test_id == "pinWrapper" else f"<div{tid_attr}{extra_attr}>"
    ) + (
        f'<a href="{html.escape(href)}">'
        f'<img src="{html.escape(thumb_url)}" srcset="{html.escape(srcset)}" '
        f'alt="{html.escape(alt)}" width="200" height="140">'
        "</a>"
        f'<div class="pin-title">{html.escape(alt)}</div>'
        + ("</div></div>" if test_id == "pinWrapper" else "</div>")
    )


def _image_record(
    pin_id: str,
    title: str,
    orig_url: str,
    thumb_url: str,
    width: int,
    height: int,
    board_name: str = "Home Feed",
    author: str = "Alice",
    is_gif: bool = False,
) -> Dict[str, Any]:
    return {
        "id": pin_id,
        "title": title,
        "grid_title": title,
        "description": f"Description for {title}",
        "alt_text": title,
        "board": {"name": board_name, "url": f"/alice/{board_name.lower().replace(' ', '-')}/"},
        "pinner": {"username": author.lower(), "full_name": author},
        "is_gif": is_gif,
        "images": {
            "orig": {"url": orig_url, "width": width, "height": height},
            "736x": {"url": thumb_url, "width": 40, "height": 30},
            "564x": {"url": thumb_url.replace("/736x/", "/564x/"), "width": 40, "height": 30},
            "236x": {"url": thumb_url.replace("/736x/", "/236x/"), "width": 40, "height": 30},
        },
    }


def make_carousel_pin_record(pin_id: str, variant: str = "carousel_slots", board_name: str = "Architecture Refs") -> Dict[str, Any]:
    fx = get_fixtures()
    s1, s2, s3 = fx["slide_1"], fx["slide_2"], fx["slide_3"]
    slides = [
        {
            "id": f"{pin_id}_s1",
            "title": "Carousel Slide 1",
            "images": {
                "orig": {"url": s1.url("originals"), "width": s1.width, "height": s1.height},
                "736x": {"url": s1.url("736x"), "width": 40, "height": 30},
            },
        },
        {
            "id": f"{pin_id}_s2",
            "title": "Carousel Slide 2",
            "images": {
                "orig": {"url": s2.url("originals"), "width": s2.width, "height": s2.height},
                "736x": {"url": s2.url("736x"), "width": 40, "height": 30},
            },
        },
        {
            "id": f"{pin_id}_s3",
            "title": "Carousel Slide 3",
            "images": {
                "orig": {"url": s3.url("originals"), "width": s3.width, "height": s3.height},
                "736x": {"url": s3.url("736x"), "width": 40, "height": 30},
            },
        },
    ]
    rec: Dict[str, Any] = {
        "id": pin_id,
        "title": "Modular Carousel",
        "grid_title": "Modular Carousel",
        "board": {"name": board_name, "url": "/alice/architecture-refs/"},
        "pinner": {"username": "alice", "full_name": "Alice"},
        "images": {
            "orig": {"url": s1.url("originals"), "width": s1.width, "height": s1.height},
            "736x": {"url": s1.url("736x"), "width": 40, "height": 30},
        },
    }
    if variant in ("carousel_slots", "slots", "items"):
        rec["carousel_data"] = {variant: slides}
    return rec


def make_story_pin_record(pin_id: str = PIN_DETAIL_STORY) -> Dict[str, Any]:
    fx = get_fixtures()
    s2 = fx["slide_2"]
    mp4 = fx["mp4_720p"]
    hls = fx["hls_m3u8"]
    fail_img_url = f"https://i.pinimg.com/originals/{STORY_403_PATH}.jpg"
    fail_thumb_url = f"https://i.pinimg.com/736x/{STORY_403_PATH}.jpg"
    return {
        "id": pin_id,
        "title": "Mixed Story Idea",
        "grid_title": "Mixed Story Idea",
        "board": {"name": "Stories", "url": "/alice/stories/"},
        "pinner": {"username": "alice", "full_name": "Alice"},
        "images": {
            "orig": {"url": s2.url("originals"), "width": s2.width, "height": s2.height},
            "736x": {"url": s2.url("736x"), "width": 40, "height": 30},
        },
        "story_pin_data": {
            "pages": [
                {
                    "id": "p1",
                    "blocks": [
                        {
                            "block_type": 2,
                            "image": {
                                "images": {
                                    "orig": {
                                        "url": s2.url("originals"),
                                        "width": s2.width,
                                        "height": s2.height,
                                    }
                                }
                            },
                        }
                    ],
                },
                {
                    "id": "p2",
                    "blocks": [
                        {
                            "block_type": 3,
                            "video": {
                                "video_list": {
                                    "V_720P": {
                                        "url": mp4.url("videos/mc/720p", host="v1.pinimg.com"),
                                        "width": 1280,
                                        "height": 720,
                                        "duration": 4000,
                                    }
                                }
                            },
                        }
                    ],
                },
                {
                    "id": "p3",
                    "blocks": [
                        {
                            "block_type": 3,
                            "video": {
                                "video_list": {
                                    "V_HLSV4": {
                                        "url": hls.url("videos/mc/hls", host="v1.pinimg.com"),
                                        "width": 720,
                                        "height": 1280,
                                        "duration": 4000,
                                    }
                                }
                            },
                        }
                    ],
                },
                {
                    "id": "p4",
                    "blocks": [
                        {
                            "block_type": 2,
                            "image": {
                                "images": {
                                    "orig": {"url": fail_img_url, "width": 800, "height": 600},
                                    "736x": {"url": fail_thumb_url, "width": 40, "height": 30},
                                }
                            },
                        }
                    ],
                },
            ]
        },
    }


def make_video_mp4_record(pin_id: str = PIN_DETAIL_VIDEO_MP4) -> Dict[str, Any]:
    fx = get_fixtures()
    m480, m720, m1080, hls = fx["mp4_480p"], fx["mp4_720p"], fx["mp4_1080p"], fx["hls_m3u8"]
    poster = fx["thumb_736"]
    return {
        "id": pin_id,
        "title": "Cinema Drone Shot",
        "grid_title": "Cinema Drone Shot",
        "board": {"name": "Motion", "url": "/alice/motion/"},
        "pinner": {"username": "alice", "full_name": "Alice"},
        "images": {
            "736x": {"url": poster.url("736x"), "width": 40, "height": 30},
        },
        "videos": {
            "video_list": {
                "V_480P": {
                    "url": m480.url("videos/mc/480p", host="v1.pinimg.com"),
                    "width": 854,
                    "height": 480,
                    "duration": 4000,
                },
                "V_720P": {
                    "url": m720.url("videos/mc/720p", host="v1.pinimg.com"),
                    "width": 1280,
                    "height": 720,
                    "duration": 4000,
                },
                "V_EXP7": {
                    "url": m1080.url("videos/mc/exp7", host="v1.pinimg.com"),
                    "width": 1920,
                    "height": 1080,
                    "duration": 4000,
                },
                "V_HLSV4": {
                    "url": hls.url("videos/mc/hls", host="v1.pinimg.com"),
                    "width": 1920,
                    "height": 1080,
                    "duration": 4000,
                },
            }
        },
    }


def make_video_gif_record(pin_id: str = PIN_DETAIL_VIDEO_GIF) -> Dict[str, Any]:
    fx = get_fixtures()
    loop_mp4 = fx["mp4_gif_loop"]
    poster = fx["thumb_736"]
    return {
        "id": pin_id,
        "title": "Silent Looping GIF",
        "grid_title": "Silent Looping GIF",
        "board": {"name": "Loops", "url": "/alice/loops/"},
        "pinner": {"username": "alice", "full_name": "Alice"},
        "is_gif": True,
        "images": {
            "736x": {"url": poster.url("736x"), "width": 40, "height": 30},
        },
        "videos": {
            "video_list": {
                "V_720P": {
                    "url": loop_mp4.url("videos/mc/720p", host="v1.pinimg.com"),
                    "width": 480,
                    "height": 480,
                    "duration": 2500,
                }
            }
        },
    }


def make_hls_only_record(pin_id: str = PIN_DETAIL_HLS_ONLY) -> Dict[str, Any]:
    fx = get_fixtures()
    hls = fx["hls_m3u8"]
    poster = fx["thumb_736"]
    return {
        "id": pin_id,
        "title": "HLS Stream Clip",
        "grid_title": "HLS Stream Clip",
        "board": {"name": "Streams", "url": "/alice/streams/"},
        "pinner": {"username": "alice", "full_name": "Alice"},
        "images": {
            "736x": {"url": poster.url("736x"), "width": 40, "height": 30},
        },
        "videos": {
            "video_list": {
                "V_HLSV4": {
                    "url": hls.url("videos/mc/hls", host="v1.pinimg.com"),
                    "width": 720,
                    "height": 1280,
                    "duration": 4000,
                }
            }
        },
    }


def home_feed_html(pins_override: Optional[List[Dict[str, Any]]] = None) -> str:
    fx = get_fixtures()
    entries = [
        (PIN_HOME_JPG, "Blue Horizon", fx["jpg_orig"]),
        (PIN_HOME_PNG_ALPHA, "Alpha Badge", fx["png_alpha"]),
        (PIN_HOME_GIF, "Looping Colors", fx["gif_anim"]),
        (PIN_HOME_WEBP_STATIC, "Static WebP", fx["webp_static"]),
        (PIN_HOME_WEBP_ANIM, "Animated WebP", fx["webp_anim"]),
        (PIN_HOME_EXIF6, "Rotated Photo", fx["jpg_exif6"]),
    ]
    if pins_override is not None:
        pin_map = {str(p["id"]): p for p in pins_override}
        cards_html = "".join(
            _pin_card(
                str(p["id"]),
                f"/pin/{p['id']}/",
                p["images"]["736x"]["url"],
                p.get("title", ""),
            )
            for p in pins_override
        )
    else:
        pin_map = {
            pid: _image_record(
                pid,
                title,
                asset.url("originals"),
                f"https://i.pinimg.com/736x/{asset.sharded_path}.jpg",
                asset.width or 100,
                asset.height or 100,
                board_name="Home Feed",
                is_gif=(asset.key == "gif_anim"),
            )
            for pid, title, asset in entries
        }
        cards_html = "".join(
            _pin_card(
                pid,
                f"/pin/{pid}/",
                f"https://i.pinimg.com/736x/{asset.sharded_path}.jpg",
                title,
            )
            for pid, title, asset in entries
        )

    pws = {
        "initialReduxState": {
            "resources": {
                "PinResource": {
                    f'["id":"{pid}"]': {"data": rec} for pid, rec in pin_map.items()
                }
            },
            "pins": pin_map,
        }
    }
    return _doc_shell(
        "Pinterest Home",
        f'<main><div class="grid" data-test-id="feed">{cards_html}</div></main>',
        head_extra=_json_script("__PWS_INITIAL_PROPS__", pws),
    )


def board_page_html(more_ideas_heading: str = "More Ideas") -> str:
    fx = get_fixtures()
    jpg_asset = fx["jpg_orig"]
    png_asset = fx["png_opaque"]
    diff_png = fx["png_diff_hash"]

    board_pins = {
        PIN_BOARD_JPG: _image_record(
            PIN_BOARD_JPG,
            "Concrete Villa",
            f"https://i.pinimg.com/originals/{BOARD_JPG_PATH}.jpg",
            f"https://i.pinimg.com/736x/{BOARD_JPG_PATH}.jpg",
            jpg_asset.width or 160,
            jpg_asset.height or 120,
            board_name="Architecture Refs",
        ),
        PIN_BOARD_DIFF_HASH: _image_record(
            PIN_BOARD_DIFF_HASH,
            "Glass Atrium",
            diff_png.url("originals"),
            f"https://i.pinimg.com/736x/{DIFF_HASH_PREVIEW_PATH}.jpg",
            diff_png.width or 190,
            diff_png.height or 110,
            board_name="Architecture Refs",
        ),
        PIN_BOARD_CAROUSEL: make_carousel_pin_record(PIN_BOARD_CAROUSEL, "carousel_slots", "Architecture Refs"),
        PIN_BOARD_403: _image_record(
            PIN_BOARD_403,
            "Locked Blueprint",
            f"https://i.pinimg.com/originals/{FAIL_403_PATH}.jpg",
            f"https://i.pinimg.com/736x/{FAIL_403_PATH}.jpg",
            800,
            600,
            board_name="Architecture Refs",
        ),
    }
    more_ideas_pins = {
        PIN_MORE_IDEAS_1: _image_record(
            PIN_MORE_IDEAS_1,
            "Suggested Bridge",
            f"https://i.pinimg.com/originals/{MORE_IDEAS_1_PATH}.jpg",
            f"https://i.pinimg.com/736x/{MORE_IDEAS_1_PATH}.jpg",
            jpg_asset.width or 160,
            jpg_asset.height or 120,
            board_name="More Ideas",
        ),
        PIN_MORE_IDEAS_2: _image_record(
            PIN_MORE_IDEAS_2,
            "Suggested Tower",
            f"https://i.pinimg.com/originals/{MORE_IDEAS_2_PATH}.jpg",
            f"https://i.pinimg.com/736x/{MORE_IDEAS_2_PATH}.jpg",
            png_asset.width or 180,
            png_asset.height or 100,
            board_name="More Ideas",
        ),
    }
    all_pins = {**board_pins, **more_ideas_pins}
    saved_cards = "".join(
        _pin_card(pid, f"/pin/{pid}/", rec["images"]["736x"]["url"], rec["title"])
        for pid, rec in board_pins.items()
    )
    idea_cards = "".join(
        _pin_card(pid, f"/pin/{pid}/", rec["images"]["736x"]["url"], rec["title"])
        for pid, rec in more_ideas_pins.items()
    )
    pws = {
        "initialReduxState": {
            "boards": {
                "b1": {"name": "Architecture Refs", "url": "/alice/architecture-refs/"}
            },
            "resources": {
                "BoardFeedResource": {"b1": {"data": list(board_pins.values())}},
                "PinResource": {f'["id":"{pid}"]': {"data": rec} for pid, rec in all_pins.items()},
            },
            "pins": all_pins,
        }
    }
    body = (
        '<header data-test-id="board-header"><h1>Architecture Refs</h1></header>'
        f'<section data-test-id="board-feed"><div class="grid">{saved_cards}</div></section>'
        '<section data-test-id="more-ideas-section">'
        f'<h2>{html.escape(more_ideas_heading)}</h2>'
        f'<div class="grid">{idea_cards}</div>'
        "</section>"
    )
    return _doc_shell(
        "Architecture Refs | Pinterest",
        body,
        head_extra=_json_script("__PWS_INITIAL_PROPS__", pws),
    )


def board_empty_html() -> str:
    pws = {
        "initialReduxState": {
            "boards": {"empty": {"name": "Empty Board", "url": "/alice/empty-board/"}},
            "resources": {"BoardFeedResource": {"empty": {"data": []}}},
            "pins": {},
        }
    }
    body = (
        '<header data-test-id="board-header"><h1>Empty Board</h1></header>'
        '<section data-test-id="board-feed"><p>No Pins yet</p></section>'
    )
    return _doc_shell(
        "Empty Board | Pinterest",
        body,
        head_extra=_json_script("__PWS_INITIAL_PROPS__", pws),
    )


def search_page_html() -> str:
    fx = get_fixtures()
    webp_s = fx["webp_static"]
    avif_s = fx["avif_static"]
    jpg_s = fx["jpg_orig"]
    cards = [
        _pin_card(
            PIN_SEARCH_OBFUSCATED,
            f"/pin/{PIN_SEARCH_OBFUSCATED}/",
            f"https://i.pinimg.com/736x/{jpg_s.sharded_path}.jpg",
            "Minimal Lamp",
        ),
        _pin_card(
            PIN_SEARCH_SEO,
            f"/pin/ceramic-mug--{PIN_SEARCH_SEO}/",
            f"https://i.pinimg.com/736x/{webp_s.sharded_path}.jpg",
            "Ceramic Mug",
        ),
        _pin_card(
            PIN_SEARCH_SENT,
            f"/pin/{PIN_SEARCH_SENT}/sent/?invite_code=xyz",
            f"https://i.pinimg.com/736x/{avif_s.sharded_path}.jpg",
            "Amber Vase",
        ),
        _pin_card(
            PIN_SEARCH_MISLABELED,
            f"/pin/{PIN_SEARCH_MISLABELED}/",
            f"https://i.pinimg.com/736x/{MISLABELED_JPG_PATH}.jpg",
            "PNG As JPG",
        ),
    ]
    # Intentionally omit SSR Pin JSON for e1_ & SEO cards so passive fetch/XHR intercept hydrates them
    body = (
        '<header><input type="search" name="searchBoxInput" value="minimal"></header>'
        f'<main><div class="grid" data-test-id="search-feed">{"".join(cards)}</div></main>'
    )
    scripts = (
        "<script>\n"
        "setTimeout(() => {\n"
        "  fetch('/resource/BoardFeedResource/get/?source_url=%2Fsearch%2Fpins%2F%3Fq%3Dminimal').catch(() => {});\n"
        "  const xhr = new XMLHttpRequest();\n"
        "  xhr.open('GET', '/resource/BaseSearchResource/get/?q=minimal', true);\n"
        "  xhr.send();\n"
        "}, 80);\n"
        "</script>"
    )
    return _doc_shell("minimal - Pinterest Search", body, body_scripts=scripts)


def pin_detail_static_html(
    pin_id: str = PIN_DETAIL_STATIC,
    title: str = "Blue Horizon",
    orig_url: Optional[str] = None,
    thumb_url: Optional[str] = None,
    include_pws_orig: bool = True,
    ld_json_override: Optional[Dict[str, Any]] = None,
    orig_width: Optional[int] = None,
    orig_height: Optional[int] = None,
) -> str:
    fx = get_fixtures()
    asset = fx["jpg_orig"]
    real_orig = orig_url if orig_url is not None else asset.url("originals")
    real_thumb = thumb_url if thumb_url is not None else asset.url("736x")

    images: Dict[str, Any] = {
        "736x": {"url": real_thumb, "width": 40, "height": 30},
        "564x": {"url": real_thumb.replace("/736x/", "/564x/"), "width": 40, "height": 30},
    }
    if include_pws_orig and real_orig:
        matched_asset = next(
            (a for a in fx.assets.values() if a.url("originals") == real_orig),
            asset,
        )
        images["orig"] = {
            "url": real_orig,
            "width": orig_width if orig_width is not None else matched_asset.width,
            "height": orig_height if orig_height is not None else matched_asset.height,
        }

    pws_data = {
        "props": {
            "initialReduxState": {
                "pins": {
                    pin_id: {
                        "id": pin_id,
                        "title": title,
                        "grid_title": title,
                        "board": {"name": "Design", "url": "/alice/design/"},
                        "pinner": {"username": "alice", "full_name": "Alice"},
                        "images": images,
                    }
                }
            }
        }
    }
    ld = ld_json_override or {
        "@context": "https://schema.org",
        "@type": "SocialMediaPosting",
        "headline": title,
        "author": {"@type": "Person", "name": "Alice"},
        "image": real_thumb,
    }
    head_extra = (
        f'<meta property="og:image" content="{html.escape(real_thumb)}">'
        + _json_script("__PWS_DATA__", pws_data)
        + _json_script(None, ld, script_type="application/ld+json")
    )
    body = (
        '<div data-test-id="CloseupDetails">'
        f'<h1 data-test-id="pin-title">{html.escape(title)}</h1>'
        '<div data-test-id="creator-profile-name">Alice</div>'
        f'<div data-test-id="pin-closeup-image"><img src="{html.escape(real_thumb)}" alt="{html.escape(title)}"></div>'
        "</div>"
    )
    return _doc_shell(f"{title} | Pinterest", body, head_extra=head_extra)


def pin_detail_recipe_html() -> str:
    fx = get_fixtures()
    asset = fx["png_opaque"]
    ld = {
        "@context": "https://schema.org",
        "@type": "Recipe",
        "name": "Matcha Tart",
        "description": "Silky green tea tart recipe",
        "author": {"@type": "Person", "name": "ChefLin"},
        "image": asset.url("736x"),
    }
    return pin_detail_static_html(
        pin_id=PIN_DETAIL_RECIPE,
        title="Matcha Tart",
        orig_url=asset.url("originals"),
        thumb_url=asset.url("736x"),
        ld_json_override=ld,
        orig_width=asset.width,
        orig_height=asset.height,
    )


def pin_detail_carousel_html(variant: str = "carousel_slots") -> str:
    fx = get_fixtures()
    s1, s2, s3 = fx["slide_1"], fx["slide_2"], fx["slide_3"]
    rec = make_carousel_pin_record(PIN_DETAIL_CAROUSEL, variant=variant)
    head_extra = ""
    if variant != "dom_only":
        pws_data = {"props": {"initialReduxState": {"pins": {PIN_DETAIL_CAROUSEL: rec}}}}
        head_extra = _json_script("__PWS_DATA__", pws_data)
    slides_html = (
        f'<div data-test-id="closeup-carousel">'
        f'<img src="{html.escape(s1.url("736x"))}" alt="Slide 1">'
        f'<img src="{html.escape(s2.url("736x"))}" alt="Slide 2">'
        f'<img src="{html.escape(s3.url("736x"))}" alt="Slide 3">'
        "</div>"
    )
    body = (
        '<div data-test-id="CloseupDetails">'
        "<h1>Modular Carousel</h1>"
        '<div data-test-id="creator-profile-name">Alice</div>'
        f'<div data-test-id="pin-closeup-image">{slides_html}</div>'
        "</div>"
    )
    return _doc_shell("Modular Carousel | Pinterest", body, head_extra=head_extra)


def pin_detail_story_html() -> str:
    rec = make_story_pin_record(PIN_DETAIL_STORY)
    pws_data = {"props": {"initialReduxState": {"pins": {PIN_DETAIL_STORY: rec}}}}
    thumb = rec["images"]["736x"]["url"]
    body = (
        '<div data-test-id="CloseupDetails">'
        "<h1>Mixed Story Idea</h1>"
        '<div data-test-id="creator-profile-name">Alice</div>'
        f'<div data-test-id="pin-closeup-image"><img src="{html.escape(thumb)}" alt="Mixed Story Idea"></div>'
        "</div>"
    )
    return _doc_shell(
        "Mixed Story Idea | Pinterest",
        body,
        head_extra=_json_script("__PWS_DATA__", pws_data),
    )


def pin_detail_video_mp4_html() -> str:
    rec = make_video_mp4_record(PIN_DETAIL_VIDEO_MP4)
    pws_data = {"props": {"initialReduxState": {"pins": {PIN_DETAIL_VIDEO_MP4: rec}}}}
    poster = rec["images"]["736x"]["url"]
    body = (
        '<div data-test-id="CloseupDetails">'
        "<h1>Cinema Drone Shot</h1>"
        '<div data-test-id="creator-profile-name">Alice</div>'
        f'<div data-test-id="pin-closeup-image"><video poster="{html.escape(poster)}" controls></video></div>'
        "</div>"
    )
    return _doc_shell(
        "Cinema Drone Shot | Pinterest",
        body,
        head_extra=_json_script("__PWS_DATA__", pws_data),
    )


def pin_detail_video_gif_html() -> str:
    rec = make_video_gif_record(PIN_DETAIL_VIDEO_GIF)
    pws_data = {"props": {"initialReduxState": {"pins": {PIN_DETAIL_VIDEO_GIF: rec}}}}
    poster = rec["images"]["736x"]["url"]
    body = (
        '<div data-test-id="CloseupDetails">'
        "<h1>Silent Looping GIF</h1>"
        '<div data-test-id="creator-profile-name">Alice</div>'
        f'<div data-test-id="pin-closeup-image"><video poster="{html.escape(poster)}" loop muted autoplay></video></div>'
        "</div>"
    )
    return _doc_shell(
        "Silent Looping GIF | Pinterest",
        body,
        head_extra=_json_script("__PWS_DATA__", pws_data),
    )


def pin_detail_hls_only_html() -> str:
    rec = make_hls_only_record(PIN_DETAIL_HLS_ONLY)
    pws_data = {"props": {"initialReduxState": {"pins": {PIN_DETAIL_HLS_ONLY: rec}}}}
    poster = rec["images"]["736x"]["url"]
    body = (
        '<div data-test-id="CloseupDetails">'
        "<h1>HLS Stream Clip</h1>"
        '<div data-test-id="creator-profile-name">Alice</div>'
        f'<div data-test-id="pin-closeup-image"><video poster="{html.escape(poster)}" controls></video></div>'
        "</div>"
    )
    return _doc_shell(
        "HLS Stream Clip | Pinterest",
        body,
        head_extra=_json_script("__PWS_DATA__", pws_data),
    )


def pin_detail_api_only_html() -> str:
    thumb = f"https://i.pinimg.com/736x/{API_PREVIEW_PATH}.jpg"
    body = (
        '<div data-test-id="CloseupDetails">'
        "<h1>API Only Original</h1>"
        '<div data-test-id="creator-profile-name">Alice</div>'
        f'<div data-test-id="pin-closeup-image"><img src="{html.escape(thumb)}" alt="API Only Original"></div>'
        "</div>"
    )
    scripts = '<script>document.cookie = "csrftoken=mock_csrf_123; path=/";</script>'
    return _doc_shell("API Only Original | Pinterest", body, body_scripts=scripts)


def pin_detail_soft404_html() -> str:
    return _doc_shell(
        "Pinterest",
        '<main data-test-id="empty-pin-shell"><p>Sorry, we could not find that Pin.</p></main>',
    )


def gated_page_html() -> str:
    fx = get_fixtures()
    jpg_asset = fx["jpg_orig"]
    png_asset = fx["png_opaque"]
    story_rec = make_story_pin_record(PIN_DETAIL_STORY)
    hls_rec = make_hls_only_record(PIN_DETAIL_HLS_ONLY)

    pws = {
        "initialReduxState": {
            "pins": {
                PIN_GATED_DUP: _image_record(
                    PIN_GATED_DUP,
                    "Gated Chair",
                    f"https://i.pinimg.com/originals/{GATED_1_PATH}.jpg",
                    f"https://i.pinimg.com/736x/{GATED_1_PATH}.jpg",
                    jpg_asset.width or 160,
                    jpg_asset.height or 120,
                    board_name="Gated",
                ),
                PIN_GATED_STRUCT: _image_record(
                    PIN_GATED_STRUCT,
                    "Structural Desk",
                    f"https://i.pinimg.com/originals/{GATED_2_PATH}.png",
                    f"https://i.pinimg.com/736x/{GATED_2_PATH}.jpg",
                    png_asset.width or 180,
                    png_asset.height or 100,
                    board_name="Gated",
                ),
                PIN_DETAIL_STORY: story_rec,
                PIN_DETAIL_HLS_ONLY: hls_rec,
            }
        }
    }
    cards = [
        _pin_card(
            PIN_GATED_DUP,
            f"/pin/{PIN_GATED_DUP}/",
            f"https://i.pinimg.com/736x/{GATED_1_PATH}.jpg",
            "Gated Chair (A)",
            test_id="gated-pin-rep",
            extra_attr=' data-card-copy="a"',
        ),
        _pin_card(
            PIN_GATED_DUP,
            f"/pin/{PIN_GATED_DUP}/",
            f"https://i.pinimg.com/736x/{GATED_1_PATH}.jpg",
            "Gated Chair (B)",
            test_id="gated-pin-rep",
            extra_attr=' data-card-copy="b"',
        ),
        _pin_card(
            PIN_GATED_STRUCT,
            f"/pin/{PIN_GATED_STRUCT}/",
            f"https://i.pinimg.com/736x/{GATED_2_PATH}.jpg",
            "Structural Desk",
            test_id="",
        ),
        _pin_card(
            PIN_DETAIL_STORY,
            f"/pin/{PIN_DETAIL_STORY}/",
            story_rec["images"]["736x"]["url"],
            "Mixed Story Idea",
            test_id="gated-pin-rep",
        ),
        _pin_card(
            PIN_DETAIL_HLS_ONLY,
            f"/pin/{PIN_DETAIL_HLS_ONLY}/",
            hls_rec["images"]["736x"]["url"],
            "HLS Stream Clip",
            test_id="gated-pin-rep",
        ),
    ]
    return _doc_shell(
        "gated - Pinterest Search",
        f'<main><div class="grid">{"".join(cards)}</div></main>',
        head_extra=_json_script("__PWS_INITIAL_PROPS__", pws),
    )


def regional_page_html(pin_id: str, title: str, path_stem: str) -> str:
    thumb = f"https://i.pinimg.com/736x/{path_stem}.jpg"
    body = (
        f'<main><div class="grid" data-test-id="feed">'
        + _pin_card(pin_id, f"/pin/{pin_id}/", thumb, title)
        + "</div></main>"
    )
    scripts = (
        "<script>\n"
        "setTimeout(() => {\n"
        "  fetch('/resource/HomefeedResource/get/').catch(() => {});\n"
        "}, 60);\n"
        "</script>"
    )
    return _doc_shell(f"{title} | Pinterest", body, body_scripts=scripts)


def excluded_host_html(hostname: str) -> str:
    return _doc_shell(
        f"Auth - {hostname}",
        f'<main><form><label>Host: {html.escape(hostname)}</label>'
        '<input type="email" name="id"><button type="submit">Log in</button></form></main>',
    )


def strict_csp_none_html() -> str:
    """Minimal page used strictly by self-check SC-03 under ``default-src 'none'``."""
    return (
        "<!doctype html><html><head><meta charset='utf-8'><title>CSP None</title></head>"
        "<body><main>Strict CSP probe page</main></body></html>"
    )

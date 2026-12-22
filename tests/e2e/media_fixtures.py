"""Deterministic in-memory media and error payload fixtures for E2E tests.

Generates every binary asset programmatically via Pillow 13.0.0 and pure-Python
ISO BMFF builders — zero binary files committed under ``tests/e2e/``.
"""

from __future__ import annotations

import hashlib
import io
import struct
import zipfile
import zlib
from dataclasses import dataclass
from typing import Dict, Mapping, Optional, Tuple

from PIL import Image, ImageDraw


def shard_hash(hex32: str) -> str:
    """Format a 32-character hex digest into Pinterest's 2/2/2/full path."""
    h = hex32.lower()
    if len(h) != 32 or any(c not in "0123456789abcdef" for c in h):
        raise ValueError(f"Expected 32-char lowercase hex hash, got {hex32!r}")
    return f"{h[0:2]}/{h[2:4]}/{h[4:6]}/{h}"


def sha256_hex(data: bytes) -> str:
    """Return lowercase SHA-256 hex digest of ``data``."""
    return hashlib.sha256(data).hexdigest()


def is_animated_webp(raw: bytes) -> bool:
    """Return True iff ``raw`` is a genuinely animated WebP container.

    Checks ``raw[12:16] == b'VP8X'`` *before* inspecting ``raw[20] & 0x02`` so
    static lossless ``VP8L`` files (whose signature byte at offset 20 is
    ``0x2f``, which happens to have bit ``0x02`` set) never trigger false
    positives. Also requires an ``ANIM`` or ``ANMF`` chunk inside the RIFF walk.
    """
    if len(raw) < 21 or raw[:4] != b"RIFF" or raw[8:12] != b"WEBP":
        return False
    if raw[12:16] != b"VP8X":
        return False
    if not (raw[20] & 0x02):
        return False
    chunk_types = {cid for cid, _, _ in _iter_webp_chunks(raw)}
    return b"ANIM" in chunk_types or b"ANMF" in chunk_types


def _iter_webp_chunks(raw: bytes):
    """Yield ``(fourcc, payload_offset, chunk_size)`` tuples from a RIFF WEBP buffer."""
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WEBP":
        return
    pos = 12
    riff_size = struct.unpack_from("<I", raw, 4)[0]
    total = min(len(raw), 8 + riff_size)
    while pos + 8 <= total:
        cid = raw[pos : pos + 4]
        csize = struct.unpack_from("<I", raw, pos + 4)[0]
        payload_start = pos + 8
        if payload_start + csize > total:
            break
        yield cid, payload_start, csize
        pos = payload_start + csize + (csize & 1)


def get_webp_anmf_duration_ms(raw: bytes) -> Optional[int]:
    """Read the first ``ANMF`` frame duration (3-byte LE at offset +8+12).

    Pillow 13.0.0 reports ``info.get('duration') is None`` for animated WebP,
    so E2E assertions read the container chunk directly.
    """
    if len(raw) < 21 or raw[:4] != b"RIFF" or raw[8:12] != b"WEBP":
        return None
    for cid, payload_start, csize in _iter_webp_chunks(raw):
        if cid == b"ANMF" and csize >= 15 and payload_start + 15 <= len(raw):
            return int.from_bytes(raw[payload_start + 12 : payload_start + 15], "little")
    return None


def get_webp_frame_count(raw: bytes) -> int:
    """Count ``ANMF`` chunks inside an animated WebP, 1 for static WebP, or 0 if empty/invalid."""
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WEBP":
        return 0
    chunks = list(_iter_webp_chunks(raw))
    if not chunks:
        return 0
    anmf = sum(1 for cid, _, _ in chunks if cid == b"ANMF")
    if anmf > 0:
        return anmf
    has_image = any(cid in (b"VP8 ", b"VP8L") for cid, _, _ in chunks)
    return 1 if has_image else 0


def build_store_zip(entries: Mapping[str, bytes]) -> bytes:
    """Build an uncompressed (ZIP_STORED) ZIP archive in memory."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        for arcname, payload in entries.items():
            zf.writestr(arcname, payload)
    return buf.getvalue()


def verify_store_zip(raw: bytes) -> Dict[str, bytes]:
    """Validate ZIP integrity, unique names, local/descriptor CRCs, and ``ZIP_STORED`` mode."""
    with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
        bad_member = zf.testzip()
        if bad_member is not None:
            raise AssertionError(f"ZIP CRC failure at member {bad_member!r}")

        infos = zf.infolist()
        seen: set[str] = set()
        duplicates: list[str] = []
        for info in infos:
            if info.filename in seen:
                duplicates.append(info.filename)
            seen.add(info.filename)
        if duplicates:
            raise AssertionError(f"ZIP contains duplicate entry name(s): {duplicates}")

        out: Dict[str, bytes] = {}
        for info in infos:
            if info.compress_type != zipfile.ZIP_STORED:
                raise AssertionError(
                    f"ZIP member {info.filename!r} uses compress_type={info.compress_type}, "
                    f"expected ZIP_STORED (0)"
                )
            payload = zf.read(info.filename)
            actual_crc = zlib.crc32(payload) & 0xFFFFFFFF
            if info.CRC != actual_crc:
                raise AssertionError(
                    f"ZIP central-directory CRC mismatch for {info.filename!r}: "
                    f"cd={info.CRC:#010x} payload={actual_crc:#010x}"
                )

            lfh_off = info.header_offset
            if lfh_off + 30 > len(raw) or raw[lfh_off : lfh_off + 4] != b"PK\x03\x04":
                raise AssertionError(
                    f"Invalid ZIP local file header signature for {info.filename!r} at {lfh_off}"
                )
            (
                _ver,
                lfh_flags,
                lfh_comp,
                _mtime,
                _mdate,
                lfh_crc,
                lfh_csize,
                lfh_usize,
                fname_len,
                extra_len,
            ) = struct.unpack_from("<HHHHHIIIHH", raw, lfh_off + 4)
            if lfh_comp != zipfile.ZIP_STORED:
                raise AssertionError(
                    f"ZIP local file header for {info.filename!r} uses compress_type={lfh_comp}, "
                    f"expected ZIP_STORED (0)"
                )
            if (lfh_flags & 0x08) == 0:
                if lfh_crc != actual_crc:
                    raise AssertionError(
                        f"ZIP local header CRC mismatch for {info.filename!r}: "
                        f"lfh={lfh_crc:#010x} payload={actual_crc:#010x}"
                    )
                if lfh_csize != len(payload) or lfh_usize != len(payload):
                    raise AssertionError(
                        f"ZIP local header size mismatch for {info.filename!r}: "
                        f"csize={lfh_csize} usize={lfh_usize} payload={len(payload)}"
                    )
            else:
                dd_off = lfh_off + 30 + fname_len + extra_len + info.compress_size
                has_sig = raw[dd_off : dd_off + 4] == b"PK\x07\x08"
                dd_start = dd_off + (4 if has_sig else 0)
                if dd_start + 12 > len(raw):
                    raise AssertionError(
                        f"Truncated ZIP data descriptor for {info.filename!r}"
                    )
                dd_crc, dd_csize, dd_usize = struct.unpack_from("<III", raw, dd_start)
                if dd_crc != actual_crc:
                    raise AssertionError(
                        f"ZIP data descriptor CRC mismatch for {info.filename!r}: "
                        f"dd={dd_crc:#010x} payload={actual_crc:#010x}"
                    )
                if dd_csize != len(payload) or dd_usize != len(payload):
                    raise AssertionError(
                        f"ZIP data descriptor size mismatch for {info.filename!r}: "
                        f"csize={dd_csize} usize={dd_usize} payload={len(payload)}"
                    )
            out[info.filename] = payload
        eocd_off = len(raw) - 22 - len(zf.comment)
        if eocd_off < 0 or raw[eocd_off : eocd_off + 4] != b"PK\x05\x06":
            raise AssertionError("ZIP missing valid EOCD record (trailing bytes detected)")
        comment_len = struct.unpack_from("<H", raw, eocd_off + 20)[0]
        if comment_len != len(zf.comment):
            raise AssertionError(
                f"ZIP EOCD comment length mismatch: eocd={comment_len} actual={len(zf.comment)}"
            )
        cd_size, cd_off = struct.unpack_from("<II", raw, eocd_off + 12)
        if cd_off + cd_size != eocd_off:
            raise AssertionError(
                f"ZIP central directory does not end at EOCD: cd_off={cd_off} cd_size={cd_size} eocd_off={eocd_off}"
            )
        return out


def _mp4_box(box_type: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), box_type) + payload


def _build_minimal_mp4(tag: str, width: int, height: int, duration_ms: int = 4000) -> bytes:
    """Build a minimal valid ISO BMFF MP4 container (``ftyp`` + ``moov``/``mvhd`` + ``free``).

    Bundled Playwright ffmpeg lacks an MP4 muxer, so minimal boxes provide
    deterministic, unique-SHA256 MP4 binaries with valid ``ftyp`` magic bytes.
    """
    ftyp_payload = b"isom" + struct.pack(">I", 0x00000200) + b"isomiso2mp41"
    ftyp = _mp4_box(b"ftyp", ftyp_payload)

    timescale = 1000
    mvhd_payload = (
        struct.pack(">I", 0)  # version=0, flags=0
        + struct.pack(">IIII", 0, 0, timescale, duration_ms)
        + struct.pack(">I", 0x00010000)  # rate = 1.0
        + struct.pack(">H", 0x0100)  # volume = 1.0
        + b"\x00" * 10  # reserved
        + struct.pack(
            ">9I",
            0x00010000,
            0,
            0,
            0,
            0x00010000,
            0,
            0,
            0,
            0x40000000,
        )  # unity matrix
        + b"\x00" * 24  # pre_defined
        + struct.pack(">I", 2)  # next_track_ID
    )
    mvhd = _mp4_box(b"mvhd", mvhd_payload)
    moov = _mp4_box(b"moov", mvhd)

    marker = f"ps-e2e:{tag}:{width}x{height}:{duration_ms}".encode("ascii")
    free = _mp4_box(b"free", marker)
    return ftyp + moov + free


def _encode_image(img: Image.Image, fmt: str, **kwargs) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format=fmt, **kwargs)
    return buf.getvalue()


def _make_jpg_orig() -> bytes:
    img = Image.new("RGB", (160, 120), (30, 90, 168))
    draw = ImageDraw.Draw(img)
    draw.rectangle([10, 10, 149, 109], outline=(240, 220, 90), width=4)
    return _encode_image(img, "JPEG", quality=92)


def _make_jpg_exif6() -> bytes:
    """Create 120x80 JPEG (top red, bottom blue) with EXIF Orientation 274=6.

    When decoded with ``image-orientation: from-image`` (90 deg CW), the
    resulting image is ``80x120`` with left half blue and right half red.
    """
    img = Image.new("RGB", (120, 80), (224, 32, 32))
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 40, 119, 79], fill=(32, 64, 224))
    exif = Image.Exif()
    exif[274] = 6  # Rotate 90 CW
    return _encode_image(img, "JPEG", quality=95, exif=exif.tobytes())


def _make_png_opaque() -> bytes:
    img = Image.new("RGB", (180, 100), (46, 139, 87))
    draw = ImageDraw.Draw(img)
    draw.ellipse([60, 20, 120, 80], fill=(255, 215, 0))
    return _encode_image(img, "PNG")


def _make_png_diff_hash() -> bytes:
    img = Image.new("RGB", (190, 110), (22, 160, 133))
    draw = ImageDraw.Draw(img)
    draw.rectangle([20, 20, 170, 90], fill=(231, 76, 60))
    return _encode_image(img, "PNG")


def _make_png_alpha() -> bytes:
    """Create 100x100 RGBA PNG with transparent border and opaque red center."""
    img = Image.new("RGBA", (100, 100), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rectangle([20, 20, 79, 79], fill=(220, 20, 60, 255))
    return _encode_image(img, "PNG")


def _make_webp_static_rgb() -> bytes:
    img = Image.new("RGB", (140, 90), (153, 51, 204))
    draw = ImageDraw.Draw(img)
    draw.rectangle([10, 10, 129, 79], outline=(255, 255, 255), width=3)
    return _encode_image(img, "WEBP", lossless=True)


def _make_webp_static_rgba() -> bytes:
    """Create RGBA lossless static WebP (``VP8L`` chunk, byte 20 == ``0x2f``)."""
    img = Image.new("RGBA", (100, 80), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rectangle([16, 16, 83, 63], fill=(40, 180, 220, 255))
    return _encode_image(img, "WEBP", lossless=True)


def _make_webp_anim() -> bytes:
    f1 = Image.new("RGB", (64, 48), (255, 0, 0))
    f2 = Image.new("RGB", (64, 48), (0, 0, 255))
    return _encode_image(
        f1,
        "WEBP",
        save_all=True,
        append_images=[f2],
        duration=120,
        loop=0,
        lossless=True,
    )


def _make_gif_anim(frames: int = 3, size: Tuple[int, int] = (48, 48), duration: int = 100) -> bytes:
    palette = [
        (255, 0, 0),
        (0, 180, 0),
        (0, 80, 255),
    ]
    imgs = [Image.new("RGB", size, palette[i % len(palette)]) for i in range(frames)]
    return _encode_image(
        imgs[0],
        "GIF",
        save_all=True,
        append_images=imgs[1:],
        duration=duration,
        loop=0,
    )


def _make_avif_static() -> bytes:
    img = Image.new("RGB", (96, 64), (255, 136, 0))
    draw = ImageDraw.Draw(img)
    draw.rectangle([12, 12, 84, 52], fill=(40, 40, 40))
    return _encode_image(img, "AVIF")


def _make_thumb(gray: int, marker: Tuple[int, int, int]) -> bytes:
    img = Image.new("RGB", (40, 30), (gray, gray, gray))
    img.putpixel((0, 0), marker)
    img.putpixel((39, 29), (255 - gray, marker[1], gray))
    return _encode_image(img, "JPEG", quality=85)


def _make_slide_jpg() -> bytes:
    img = Image.new("RGB", (160, 100), (192, 57, 43))
    draw = ImageDraw.Draw(img)
    draw.rectangle([15, 15, 45, 85], fill=(255, 255, 255))
    return _encode_image(img, "JPEG", quality=92)


def _make_slide_png() -> bytes:
    img = Image.new("RGB", (150, 110), (39, 174, 96))
    draw = ImageDraw.Draw(img)
    draw.polygon([(75, 15), (130, 95), (20, 95)], fill=(241, 196, 15))
    return _encode_image(img, "PNG")


@dataclass(frozen=True)
class MediaAsset:
    key: str
    hex32: str
    ext: str
    content_type: str
    data: bytes
    is_thumbnail: bool = False
    width: Optional[int] = None
    height: Optional[int] = None

    @property
    def sha256(self) -> str:
        return sha256_hex(self.data)

    @property
    def sharded_path(self) -> str:
        return shard_hash(self.hex32)

    def url(self, prefix: str = "originals", host: str = "i.pinimg.com") -> str:
        return f"https://{host}/{prefix}/{self.sharded_path}.{self.ext}"


class MediaFixtures:
    """Container holding all deterministic E2E fixtures and hash lookups."""

    def __init__(self) -> None:
        self.assets: Dict[str, MediaAsset] = {
            # Original static / animated images
            "jpg_orig": MediaAsset(
                "jpg_orig",
                "11111111111111111111111111111101",
                "jpg",
                "image/jpeg",
                _make_jpg_orig(),
                width=160,
                height=120,
            ),
            "jpg_exif6": MediaAsset(
                "jpg_exif6",
                "11111111111111111111111111111102",
                "jpg",
                "image/jpeg",
                _make_jpg_exif6(),
                width=120,
                height=80,
            ),
            "png_opaque": MediaAsset(
                "png_opaque",
                "11111111111111111111111111111103",
                "png",
                "image/png",
                _make_png_opaque(),
                width=180,
                height=100,
            ),
            "png_alpha": MediaAsset(
                "png_alpha",
                "11111111111111111111111111111104",
                "png",
                "image/png",
                _make_png_alpha(),
                width=100,
                height=100,
            ),
            "webp_static": MediaAsset(
                "webp_static",
                "11111111111111111111111111111105",
                "webp",
                "image/webp",
                _make_webp_static_rgb(),
                width=140,
                height=90,
            ),
            "webp_static_rgba": MediaAsset(
                "webp_static_rgba",
                "11111111111111111111111111111106",
                "webp",
                "image/webp",
                _make_webp_static_rgba(),
                width=100,
                height=80,
            ),
            "webp_anim": MediaAsset(
                "webp_anim",
                "11111111111111111111111111111107",
                "webp",
                "image/webp",
                _make_webp_anim(),
                width=64,
                height=48,
            ),
            "gif_anim": MediaAsset(
                "gif_anim",
                "11111111111111111111111111111108",
                "gif",
                "image/gif",
                _make_gif_anim(frames=3, size=(48, 48), duration=100),
                width=48,
                height=48,
            ),
            "avif_static": MediaAsset(
                "avif_static",
                "11111111111111111111111111111109",
                "avif",
                "image/avif",
                _make_avif_static(),
                width=96,
                height=64,
            ),
            "png_diff_hash": MediaAsset(
                "png_diff_hash",
                "2222222222222222222222222222220b",
                "png",
                "image/png",
                _make_png_diff_hash(),
                width=190,
                height=110,
            ),
            # Carousel / Story slides
            "slide_1": MediaAsset(
                "slide_1",
                "33333333333333333333333333333301",
                "jpg",
                "image/jpeg",
                _make_slide_jpg(),
                width=160,
                height=100,
            ),
            "slide_2": MediaAsset(
                "slide_2",
                "33333333333333333333333333333302",
                "png",
                "image/png",
                _make_slide_png(),
                width=150,
                height=110,
            ),
            "slide_3": MediaAsset(
                "slide_3",
                "33333333333333333333333333333303",
                "gif",
                "image/gif",
                _make_gif_anim(frames=2, size=(64, 64), duration=120),
                width=64,
                height=64,
            ),
            # Distinct thumbnail trap assets (MUST NEVER be saved as output)
            "thumb_1200": MediaAsset(
                "thumb_1200",
                "99999999999999999999999999999901",
                "jpg",
                "image/jpeg",
                _make_thumb(20, (250, 10, 10)),
                is_thumbnail=True,
                width=40,
                height=30,
            ),
            "thumb_736": MediaAsset(
                "thumb_736",
                "99999999999999999999999999999902",
                "jpg",
                "image/jpeg",
                _make_thumb(60, (10, 250, 10)),
                is_thumbnail=True,
                width=40,
                height=30,
            ),
            "thumb_564": MediaAsset(
                "thumb_564",
                "99999999999999999999999999999903",
                "jpg",
                "image/jpeg",
                _make_thumb(100, (10, 10, 250)),
                is_thumbnail=True,
                width=40,
                height=30,
            ),
            "thumb_474": MediaAsset(
                "thumb_474",
                "99999999999999999999999999999904",
                "jpg",
                "image/jpeg",
                _make_thumb(140, (240, 240, 10)),
                is_thumbnail=True,
                width=40,
                height=30,
            ),
            "thumb_236": MediaAsset(
                "thumb_236",
                "99999999999999999999999999999905",
                "jpg",
                "image/jpeg",
                _make_thumb(180, (240, 10, 240)),
                is_thumbnail=True,
                width=40,
                height=30,
            ),
            # Video / HLS assets
            "mp4_480p": MediaAsset(
                "mp4_480p",
                "44444444444444444444444444444401",
                "mp4",
                "video/mp4",
                _build_minimal_mp4("480p", 854, 480, 4000),
                width=854,
                height=480,
            ),
            "mp4_720p": MediaAsset(
                "mp4_720p",
                "44444444444444444444444444444402",
                "mp4",
                "video/mp4",
                _build_minimal_mp4("720p", 1280, 720, 4000),
                width=1280,
                height=720,
            ),
            "mp4_1080p": MediaAsset(
                "mp4_1080p",
                "44444444444444444444444444444403",
                "mp4",
                "video/mp4",
                _build_minimal_mp4("1080p", 1920, 1080, 4000),
                width=1920,
                height=1080,
            ),
            "mp4_gif_loop": MediaAsset(
                "mp4_gif_loop",
                "55555555555555555555555555555501",
                "mp4",
                "video/mp4",
                _build_minimal_mp4("gif_loop", 480, 480, 2500),
                width=480,
                height=480,
            ),
            "hls_m3u8": MediaAsset(
                "hls_m3u8",
                "66666666666666666666666666666601",
                "m3u8",
                "application/vnd.apple.mpegurl",
                (
                    "#EXTM3U\n"
                    "#EXT-X-VERSION:3\n"
                    "#EXT-X-TARGETDURATION:4\n"
                    "#EXTINF:4.0,\n"
                    "seg0.ts\n"
                    "#EXT-X-ENDLIST\n"
                ).encode("utf-8"),
            ),
            # Error / corrupt payload traps
            "err_xml_denied": MediaAsset(
                "err_xml_denied",
                "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee01",
                "xml",
                "application/xml",
                b'<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code></Error>',
            ),
            "err_html_200": MediaAsset(
                "err_html_200",
                "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee02",
                "html",
                "text/html; charset=utf-8",
                b"<!doctype html><html><body>Forbidden</body></html>",
            ),
            "err_json_200": MediaAsset(
                "err_json_200",
                "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee03",
                "json",
                "application/json",
                b'{"error":"not_found"}',
            ),
            "err_corrupt": MediaAsset(
                "err_corrupt",
                "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee04",
                "jpg",
                "image/jpeg",
                b"\x00\x01\x02\x03INVALID" * 8,
            ),
            "err_empty": MediaAsset(
                "err_empty",
                "eeeeeeeeeeeeeeeeeeeeeeeeeeeeee05",
                "jpg",
                "image/jpeg",
                b"",
            ),
        }

        self.thumbnail_sha256s = {
            asset.sha256 for asset in self.assets.values() if asset.is_thumbnail
        }
        self.original_sha256s = {
            asset.sha256
            for key, asset in self.assets.items()
            if not asset.is_thumbnail and not key.startswith("err_") and key != "hls_m3u8"
        }

    def __getitem__(self, key: str) -> MediaAsset:
        return self.assets[key]

    def get(self, key: str) -> Optional[MediaAsset]:
        return self.assets.get(key)


_SINGLETON: Optional[MediaFixtures] = None


def get_fixtures() -> MediaFixtures:
    """Return process-wide cached deterministic fixture collection."""
    global _SINGLETON
    if _SINGLETON is None:
        _SINGLETON = MediaFixtures()
    return _SINGLETON

import type { SniffedMime } from './types';

export type SniffedExt = 'jpg' | 'png' | 'gif' | 'webp' | 'avif' | 'mp4' | 'm3u8' | 'unknown';

export interface SniffResult {
  mime: SniffedMime;
  ext: SniffedExt;
  isAnimated: boolean;
  isErrorPayload: boolean;
  isImage: boolean;
  isVideo: boolean;
  isHls: boolean;
}

const MAX_LEADING_WS = 4096;
const MAX_JSON_WS = 4096;
const MAX_COMPAT_BRANDS = 256;

const HLS_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
]);

const ERROR_EXACT_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'image/svg+xml',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
]);

const HEIC_MAJOR_BRANDS: ReadonlySet<string> = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
]);

const AVIF_CONTAINER_MAJOR_BRANDS: ReadonlySet<string> = new Set(['mif1', 'msf1', 'miaf']);

const MP4_BRANDS: ReadonlySet<string> = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'M4V ',
  'avc1',
  'dash',
  'f4v ',
]);

const EXPLICIT_VIDEO_BRANDS: ReadonlySet<string> = new Set(['avc1', 'M4V ', 'f4v ']);

const AUDIO_ONLY_BRANDS: ReadonlySet<string> = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);

const HTML_TAG_PREFIXES: readonly string[] = [
  '<html',
  '<head',
  '<body',
  '<script',
  '<title',
  '<meta',
  '<div',
  '<style',
  '<svg',
  '<error',
  '<accessdenied',
];

function unknownResult(isErrorPayload: boolean): SniffResult {
  return {
    mime: 'unknown',
    ext: 'unknown',
    isAnimated: false,
    isErrorPayload,
    isImage: false,
    isVideo: false,
    isHls: false,
  };
}

function imageResult(
  mime: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | 'image/avif',
  ext: 'jpg' | 'png' | 'gif' | 'webp' | 'avif',
  isAnimated: boolean,
): SniffResult {
  return {
    mime,
    ext,
    isAnimated,
    isErrorPayload: false,
    isImage: true,
    isVideo: false,
    isHls: false,
  };
}

function videoResult(): SniffResult {
  return {
    mime: 'video/mp4',
    ext: 'mp4',
    isAnimated: false,
    isErrorPayload: false,
    isImage: false,
    isVideo: true,
    isHls: false,
  };
}

function hlsResult(): SniffResult {
  return {
    mime: 'application/x-mpegurl',
    ext: 'm3u8',
    isAnimated: false,
    isErrorPayload: false,
    isImage: false,
    isVideo: false,
    isHls: true,
  };
}

function isAsciiWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function skipOptionalBomAndWhitespace(view: DataView): number {
  const len = view.byteLength;
  let pos = 0;
  // Skip at most one leading UTF-8 BOM (EF BB BF).
  if (
    len >= 3 &&
    view.getUint8(0) === 0xef &&
    view.getUint8(1) === 0xbb &&
    view.getUint8(2) === 0xbf
  ) {
    pos = 3;
  }
  const limit = Math.min(len, pos + MAX_LEADING_WS);
  while (pos < limit && isAsciiWhitespace(view.getUint8(pos))) {
    pos += 1;
  }
  return pos;
}

function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

function matchAsciiPrefixCaseInsensitive(view: DataView, offset: number, target: string): boolean {
  if (offset + target.length > view.byteLength) {
    return false;
  }
  for (let i = 0; i < target.length; i += 1) {
    let b = view.getUint8(offset + i);
    if (b >= 0x41 && b <= 0x5a) {
      b += 0x20;
    }
    if (b !== target.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function matchAsciiExact(view: DataView, offset: number, target: string): boolean {
  if (offset + target.length > view.byteLength) {
    return false;
  }
  for (let i = 0; i < target.length; i += 1) {
    if (view.getUint8(offset + i) !== target.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function isTagBoundary(view: DataView, index: number): boolean {
  if (index >= view.byteLength) {
    return true;
  }
  const b = view.getUint8(index);
  return isAsciiWhitespace(b) || b === 0x3e || b === 0x2f; // '>' or '/'
}

function hasAnyBrand(brands: ReadonlySet<string>, candidates: ReadonlySet<string>): boolean {
  for (const brand of brands) {
    if (candidates.has(brand)) {
      return true;
    }
  }
  return false;
}

function checkHls(view: DataView, startOffset: number): boolean {
  if (!matchAsciiExact(view, startOffset, '#EXTM3U')) {
    return false;
  }
  let pos = startOffset + 7;
  // RFC 8216 §4.3.1.1: allow optional horizontal whitespace (SP/HTAB) only before CR, LF, or EOF.
  while (pos < view.byteLength) {
    const b = view.getUint8(pos);
    if (b === 0x20 || b === 0x09) {
      pos += 1;
      continue;
    }
    return b === 0x0a || b === 0x0d;
  }
  return true;
}

function checkPng(view: DataView): boolean {
  return (
    view.byteLength >= 8 &&
    view.getUint8(0) === 0x89 &&
    view.getUint8(1) === 0x50 &&
    view.getUint8(2) === 0x4e &&
    view.getUint8(3) === 0x47 &&
    view.getUint8(4) === 0x0d &&
    view.getUint8(5) === 0x0a &&
    view.getUint8(6) === 0x1a &&
    view.getUint8(7) === 0x0a
  );
}

function checkJpeg(view: DataView): boolean {
  if (view.byteLength < 4) {
    return false;
  }
  const b3 = view.getUint8(3);
  return (
    view.getUint8(0) === 0xff &&
    view.getUint8(1) === 0xd8 &&
    view.getUint8(2) === 0xff &&
    b3 !== 0x00 &&
    b3 !== 0xff
  );
}

function checkGif(view: DataView): boolean {
  return matchAsciiExact(view, 0, 'GIF87a') || matchAsciiExact(view, 0, 'GIF89a');
}

function sniffWebp(view: DataView): SniffResult | null {
  const len = view.byteLength;
  if (len < 12) {
    return null;
  }
  if (!matchAsciiExact(view, 0, 'RIFF') || !matchAsciiExact(view, 8, 'WEBP')) {
    return null;
  }
  const riffSize = view.getUint32(4, true);
  if (riffSize < 4) {
    return null;
  }

  // Clamp chunk traversal to both actual buffer length and RIFF declared size.
  const declaredEnd = 8 + riffSize;
  const containerEnd = Math.min(len, declaredEnd);

  let isAnimated = false;
  let offset = 12;
  while (offset + 8 <= containerEnd) {
    const fourCC = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkPayloadStart = offset + 8;
    const chunkPayloadEnd = chunkPayloadStart + chunkSize;

    // Per RFC 9649 §2.7.1, VP8X is valid only as the first chunk with size 10; bit 0x02 marks animation.
    if (
      offset === 12 &&
      fourCC === 'VP8X' &&
      chunkSize === 10 &&
      chunkPayloadEnd <= declaredEnd &&
      chunkPayloadStart < containerEnd &&
      (view.getUint8(20) & 0x02) !== 0
    ) {
      isAnimated = true;
      break;
    }

    if (fourCC === 'ANIM' && chunkSize >= 6 && chunkPayloadEnd <= containerEnd) {
      isAnimated = true;
      break;
    }

    if (fourCC === 'ANMF' && chunkSize >= 16 && chunkPayloadEnd <= containerEnd) {
      isAnimated = true;
      break;
    }

    const paddedSize = chunkSize % 2 === 1 ? chunkSize + 1 : chunkSize;
    const nextOffset = chunkPayloadStart + paddedSize;
    if (nextOffset <= offset || nextOffset > containerEnd) {
      break;
    }
    offset = nextOffset;
  }

  return imageResult('image/webp', 'webp', isAnimated);
}

function sniffIsoBmff(view: DataView): SniffResult | null {
  const len = view.byteLength;
  if (len < 16 || !matchAsciiExact(view, 4, 'ftyp')) {
    return null;
  }

  const boxSize32 = view.getUint32(0, false);
  let headerSize = 8;
  let boxEnd = len;

  if (boxSize32 === 0) {
    headerSize = 8;
    boxEnd = len;
  } else if (boxSize32 === 1) {
    if (len < 24) {
      return null;
    }
    const high = view.getUint32(8, false);
    const low = view.getUint32(12, false);
    if (high === 0 && low < 24) {
      return null;
    }
    headerSize = 16;
    boxEnd = high > 0 ? len : Math.min(len, low);
  } else if (boxSize32 < 16) {
    return null;
  } else {
    headerSize = 8;
    boxEnd = Math.min(len, boxSize32);
  }

  if (headerSize + 8 > boxEnd) {
    return null;
  }

  const majorBrand = readAscii(view, headerSize, 4);
  if (HEIC_MAJOR_BRANDS.has(majorBrand)) {
    return null;
  }

  const compatBrands = new Set<string>();
  let pos = headerSize + 8;
  let brandCount = 0;
  while (pos + 4 <= boxEnd && brandCount < MAX_COMPAT_BRANDS) {
    compatBrands.add(readAscii(view, pos, 4));
    pos += 4;
    brandCount += 1;
  }

  if (majorBrand === 'avis') {
    return imageResult('image/avif', 'avif', true);
  }
  if (majorBrand === 'avif') {
    return imageResult('image/avif', 'avif', compatBrands.has('avis'));
  }
  if (AVIF_CONTAINER_MAJOR_BRANDS.has(majorBrand)) {
    if (compatBrands.has('avis')) {
      return imageResult('image/avif', 'avif', true);
    }
    if (compatBrands.has('avif')) {
      return imageResult('image/avif', 'avif', false);
    }
    return null;
  }

  const hasAudioOnly =
    AUDIO_ONLY_BRANDS.has(majorBrand) || hasAnyBrand(compatBrands, AUDIO_ONLY_BRANDS);
  const hasExplicitVideo =
    EXPLICIT_VIDEO_BRANDS.has(majorBrand) || hasAnyBrand(compatBrands, EXPLICIT_VIDEO_BRANDS);
  const hasMp4Brand = MP4_BRANDS.has(majorBrand) || hasAnyBrand(compatBrands, MP4_BRANDS);

  // Audio-only M4A/M4B files commonly list isom/iso2/mp42 as compatible brands.
  if (hasAudioOnly && !hasExplicitVideo) {
    return null;
  }
  if (hasMp4Brand) {
    return videoResult();
  }

  return null;
}

function isTextErrorPayload(view: DataView, startOffset: number, normalizedCt: string): boolean {
  const len = view.byteLength;
  if (startOffset >= len) {
    return false;
  }

  if (matchAsciiPrefixCaseInsensitive(view, startOffset, '<!--')) {
    return true;
  }

  if (matchAsciiPrefixCaseInsensitive(view, startOffset, '<!doctype')) {
    const after = startOffset + 9;
    return after >= len || isAsciiWhitespace(view.getUint8(after)) || view.getUint8(after) === 0x3e;
  }

  if (matchAsciiPrefixCaseInsensitive(view, startOffset, '<?xml')) {
    const after = startOffset + 5;
    if (after >= len) {
      return true;
    }
    const next = view.getUint8(after);
    return isAsciiWhitespace(next) || next === 0x3f || next === 0x2d; // '?' or '-'
  }

  for (const prefix of HTML_TAG_PREFIXES) {
    if (
      matchAsciiPrefixCaseInsensitive(view, startOffset, prefix) &&
      isTagBoundary(view, startOffset + prefix.length)
    ) {
      return true;
    }
  }

  const first = view.getUint8(startOffset);
  if (first === 0x7b || first === 0x5b) {
    if (isErrorContentType(normalizedCt)) {
      return true;
    }
    let pos = startOffset + 1;
    const limit = Math.min(len, pos + MAX_JSON_WS);
    while (pos < limit && isAsciiWhitespace(view.getUint8(pos))) {
      pos += 1;
    }
    if (pos >= len) {
      return false;
    }
    const next = view.getUint8(pos);
    if (first === 0x7b) {
      return next === 0x22 || next === 0x7d; // '"' or '}'
    }
    return (
      next === 0x22 || // '"'
      next === 0x7b || // '{'
      next === 0x5b || // '['
      next === 0x5d || // ']'
      next === 0x2d || // '-'
      (next >= 0x30 && next <= 0x39) || // '0'..'9'
      next === 0x74 || // 't'
      next === 0x66 || // 'f'
      next === 0x6e // 'n'
    );
  }

  return false;
}

/**
 * Strips parameters (e.g. `; charset=utf-8`), trims whitespace, and lowercases.
 * Returns '' for undefined, empty, or non-string input.
 */
export function normalizeContentType(header?: string): string {
  if (typeof header !== 'string') {
    return '';
  }
  const semiIdx = header.indexOf(';');
  const mimePart = semiIdx >= 0 ? header.slice(0, semiIdx) : header;
  return mimePart.trim().toLowerCase();
}

/**
 * True for standard HLS playlist MIME types (case-insensitive).
 */
export function isHlsContentType(header?: string): boolean {
  const normalized = normalizeContentType(header);
  return normalized !== '' && HLS_CONTENT_TYPES.has(normalized);
}

/**
 * True for Content-Types representing non-media error/text/document responses.
 * Returns false for empty/missing headers and HLS playlist Content-Types.
 */
export function isErrorContentType(header?: string): boolean {
  const normalized = normalizeContentType(header);
  if (normalized === '' || HLS_CONTENT_TYPES.has(normalized)) {
    return false;
  }
  if (normalized.startsWith('text/')) {
    return true;
  }
  if (ERROR_EXACT_CONTENT_TYPES.has(normalized)) {
    return true;
  }
  return normalized.endsWith('+json') || normalized.endsWith('+xml');
}

/**
 * Sniffs true media type from leading bytes (and optional Content-Type hint for
 * error-payload fallback). Pure: zero DOM/GM/Node globals.
 */
export function sniffMedia(bytes: Uint8Array, contentTypeHeader?: string): SniffResult {
  const ct = normalizeContentType(contentTypeHeader);
  if (bytes.byteLength === 0) {
    return unknownResult(isErrorContentType(ct));
  }

  // Always slice via byteOffset/byteLength so subarrays into larger buffers are safe.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const textStart = skipOptionalBomAndWhitespace(view);

  // Check HLS before isErrorContentType so text/plain .m3u8 playlists remain mutually exclusive.
  if (checkHls(view, textStart)) {
    return hlsResult();
  }

  if (checkPng(view)) {
    return imageResult('image/png', 'png', false);
  }

  if (checkJpeg(view)) {
    return imageResult('image/jpeg', 'jpg', false);
  }

  if (checkGif(view)) {
    // All GIFs report isAnimated: true so Canvas transcoding never freezes or drops frames.
    return imageResult('image/gif', 'gif', true);
  }

  const webp = sniffWebp(view);
  if (webp) {
    return webp;
  }

  const isobmff = sniffIsoBmff(view);
  if (isobmff) {
    return isobmff;
  }

  if (isTextErrorPayload(view, textStart, ct)) {
    return unknownResult(true);
  }

  if (isErrorContentType(ct)) {
    return unknownResult(true);
  }

  return unknownResult(false);
}

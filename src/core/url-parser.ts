import type { ParsedPinUrl } from './types';

/**
 * Canonical 45 regional Pinterest domain suffixes (exact parity with PROJECT.md).
 * Shared with build-time src/userscript.meta.ts so metadata strings never leak into runtime.
 */
export const PINTEREST_TLDS = [
  'com',
  'fr',
  'de',
  'ch',
  'jp',
  'cl',
  'ca',
  'it',
  'co.uk',
  'uk',
  'nz',
  'co.nz',
  'ru',
  'com.au',
  'at',
  'co.at',
  'pt',
  'co.kr',
  'kr',
  'es',
  'com.mx',
  'mx',
  'dk',
  'ph',
  'th',
  'com.uy',
  'co',
  'nl',
  'info',
  'ie',
  'vn',
  'com.vn',
  'ec',
  'com.ec',
  'in',
  'co.in',
  'pe',
  'com.pe',
  'hu',
  'id',
  'com.py',
  'tw',
  'be',
  'com.bo',
  'se',
] as const;

export const EXCLUDED_PINTEREST_SUBDOMAINS = [
  'accounts',
  'business',
  'developers',
  'policy',
  'help',
] as const;

export interface ParsedPinimgUrl {
  isOriginal: boolean;
  variant: string;
  shardPath: string;
  hash: string;
  ext: string;
  normalizedUrl: string;
}

export interface ExtractedBoard {
  username: string;
  boardSlug: string;
  sectionSlug?: string;
}

const PINTEREST_TLD_SET: ReadonlySet<string> = new Set(PINTEREST_TLDS);
const EXCLUDED_SUBDOMAIN_SET: ReadonlySet<string> = new Set(EXCLUDED_PINTEREST_SUBDOMAINS);

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PINIMG_SUBDOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+pinimg\.com$/;
const NON_IMAGE_PINIMG_HOST_RE = /^(?:[a-z0-9-]+\.)*[vs]\d*\.pinimg\.com$/;
const MAX_DECODE_PASSES = 6;
const PERCENT_ENCODED_RE = /%[0-9a-f]{2}/i;

function isAllowedImagePinimgHost(host: string): boolean {
  const lower = host.toLowerCase();
  return PINIMG_SUBDOMAIN_RE.test(lower) && !NON_IMAGE_PINIMG_HOST_RE.test(lower);
}

function isInvisibleOrBidiCode(code: number): boolean {
  return (
    code === 0x00ad || // SHY
    code === 0x061c || // ALM
    (code >= 0x200b && code <= 0x200f) || // ZWSP, ZWNJ, ZWJ, LRM, RLM
    (code >= 0x2028 && code <= 0x202e) || // LS, PS, bidi embeddings/overrides
    code === 0x2060 || // WJ
    (code >= 0x2066 && code <= 0x2069) || // bidi isolates
    code === 0xfeff // BOM / ZWNBSP
  );
}

function hasControlChar(value: string, rejectWhitespace: boolean, rejectBackslash = true): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (rejectBackslash && code === 0x5c)) {
      return true;
    }
    if (isInvisibleOrBidiCode(code)) {
      return true;
    }
    if (rejectWhitespace && /\s/.test(value[i] ?? '')) {
      return true;
    }
  }
  return false;
}

function hasNonPrintableAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      return true;
    }
  }
  return false;
}

const ENCODED_TRAVERSAL_OR_SEP_RE = /%(?:25)*(?:2e|2f|5c|00)/i;
const ENCODED_NULL_RE = /%(?:25)*00/i;

const NUMERIC_ID_RE = /^\d{1,32}$/;
const OBFUSCATED_ID_RE = /^e1_[A-Za-z0-9_-]{1,512}$/;
const PIN_NON_ID_SEGMENTS: ReadonlySet<string> = new Set([
  'edit',
  'create',
  'settings',
  'builder',
  'find',
  'search',
  'ideas',
  'today',
  'explore',
]);

const VALID_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif)$/i;
const DIR_SIZE_SEGMENT_RE = /^\d+x\d*(?:[^a-z0-9].*)?$/i;
const PROPORTIONAL_WIDTH_VARIANT_RE = /^[1-9]\d*x$/i;
// Stem uses 2+ leading digits so tiny valid fixtures like `2x2_alpha.png` remain accepted.
// Match any non-alphanumeric delimiter (superset of [._:\-+~!()[\]]) without blocking bare `_rs`/`-rs`.
const STEM_SIZE_VARIANT_RE = /(?:^|[^a-z0-9])\d{2,}x\d*(?:[^a-z0-9]|$)/i;

const BANNED_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  'vwebp',
  'avatars',
  'avatar',
  'videos',
  'video',
  'hls',
  'iht',
  'thumb',
  'thumbnails',
  'thumbnail',
  'crop',
  'cropped',
  'resize',
  'resized',
  'scaled',
  'preview',
  'previews',
]);

const BLOCKED_QUERY_KEYS: ReadonlySet<string> = new Set([
  'w',
  'h',
  'width',
  'height',
  'maxwidth',
  'maxheight',
  'max-width',
  'max-height',
  'size',
  'resize',
  'resize_w',
  'resize_h',
  'res',
  'scale',
  'crop',
  'fit',
  'quality',
  'q',
  'format',
  'fmt',
  'fm',
  'ext',
  'f',
  'auto',
  'dpr',
  'thumb',
  'thumbnail',
  'transform',
  'orig',
  'original',
  'url',
  'src',
  'path',
  'redirect',
  'dest',
  'target',
  'img',
  'image',
  'webp',
  'vwebp',
  'variant',
  'op',
  'mode',
  'downsize',
  's',
]);

const BLOCKED_QUERY_VALUE_RE =
  /(?:^|[^a-z0-9])(?:originals|vwebp|avatars|videos|thumbnail|thumb|resize|crop|\d{2,}x\d*)(?:$|[^a-z0-9])/i;
const EXTERNAL_URL_VALUE_RE =
  /(?:https?:\/\/|\/\/|(?:^|[^a-z0-9])(?:data|javascript|vbscript|blob|file):)/i;
const SMUGGLED_PARAM_RE = /(?:^|[&;?#])([^=&;#?]+)=/g;

function hasBlockedQueryKeyInDecoded(text: string): boolean {
  SMUGGLED_PARAM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SMUGGLED_PARAM_RE.exec(text)) !== null) {
    const candidateKey = (match[1] ?? '').trim().toLowerCase();
    if (BLOCKED_QUERY_KEYS.has(candidateKey)) {
      return true;
    }
  }
  return false;
}

const RESERVED_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  'pin',
  'search',
  'ideas',
  'today',
  'settings',
  'business',
  'about',
  'explore',
  'categories',
  'topics',
  'resource',
  'api',
  'login',
  'logout',
  'password',
  'email',
  'help',
  'policy',
  'terms',
  'privacy',
  'legal',
  'developers',
  'careers',
  'newsroom',
  'shopping',
  'shop',
  'videos',
  'watch',
  'news_hub',
  'notifications',
  'messages',
  'inbox',
  'invite',
  'invites',
  'homefeed',
  'following',
  'followers',
  'boards',
  'pins',
  'created',
  'saved',
  'all-pins',
  'builder',
  'tool',
  'pw',
  'source',
  'me',
  'discover',
  'convert',
  'ads',
  'analytics',
  'verified-merchant',
  'oauth',
  'account',
  'accounts',
  'report',
  'safety',
  'copyright',
  'trademark',
  '_saved',
  '_created',
  '_tools',
  '_quick_saves',
  '_profile',
  '_shop',
  '_feed',
]);

const RESERVED_SECOND_SEGMENTS: ReadonlySet<string> = new Set([
  '_saved',
  '_created',
  '_tools',
  '_quick_saves',
  '_profile',
  '_shop',
  '_feed',
  '_boards',
  '_pins',
  '_collages',
  'saved',
  'created',
  'pins',
  'boards',
  'followers',
  'following',
  'activity',
  'tried',
  'tries',
  'likes',
  'collages',
  'settings',
  'edit',
  'profile',
  'analytics',
  'tagged',
  'reposts',
  'community',
  'more-ideas',
  'more_ideas',
]);

const RESERVED_THIRD_SEGMENTS: ReadonlySet<string> = new Set([
  'more-ideas',
  'more_ideas',
  'edit',
  'settings',
  'analytics',
  'followers',
  'collaborators',
  'archive',
  'organize',
  'invite',
  'share',
  'feed',
]);

function decodeQueryComponentFully(raw: string): string | null {
  let current = raw.replace(/\+/g, ' ');
  if (hasControlChar(current, false, true)) {
    return null;
  }
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    if (pass > 0 && !PERCENT_ENCODED_RE.test(current)) {
      break;
    }
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (hasControlChar(next, false, true)) {
      return null;
    }
    if (next === current) {
      break;
    }
    current = next;
  }
  if (PERCENT_ENCODED_RE.test(current)) {
    return null;
  }
  return current;
}

function decodePageSegment(rawSeg: string): string | null {
  if (!rawSeg || hasControlChar(rawSeg, false)) {
    return null;
  }
  let current = rawSeg;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    if (pass > 0 && !PERCENT_ENCODED_RE.test(current)) {
      break;
    }
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (hasControlChar(next, false) || next.includes('/')) {
      return null;
    }
    if (next === current) {
      break;
    }
    current = next;
  }
  if (PERCENT_ENCODED_RE.test(current)) {
    return null;
  }
  const trimmed = current.trim();
  if (!trimmed || /^\.+$/.test(trimmed)) {
    return null;
  }
  return current;
}

function extractRawAuthority(raw: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw);
  return match ? (match[1] ?? null) : null;
}

function parsePinterestHost(
  hostname: string,
  allowTrailingDot: boolean,
): { subdomains: string[]; tld: string } | null {
  if (typeof hostname !== 'string' || !hostname) {
    return null;
  }
  const trimmed = hostname.trim();
  if (!trimmed || hasControlChar(trimmed, true)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('..')) {
    return null;
  }
  const normalized = allowTrailingDot ? lower.replace(/\.$/, '') : lower;
  if (!normalized || normalized.startsWith('.') || normalized.endsWith('.')) {
    return null;
  }
  const parts = normalized.split('.');
  if (parts.length < 2) {
    return null;
  }
  if (!parts.every((label) => DNS_LABEL_RE.test(label))) {
    return null;
  }

  // Match 2-label ccTLD first (e.g. co.uk, com.au), then 1-label TLD (e.g. com, uk).
  if (parts.length >= 3 && parts[parts.length - 3] === 'pinterest') {
    const last2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (PINTEREST_TLD_SET.has(last2)) {
      return { subdomains: parts.slice(0, -3), tld: last2 };
    }
  }
  if (parts[parts.length - 2] === 'pinterest') {
    const last1 = parts[parts.length - 1];
    if (last1 && PINTEREST_TLD_SET.has(last1)) {
      return { subdomains: parts.slice(0, -2), tld: last1 };
    }
  }
  return null;
}

function parsePinterestPageUrl(url: string): { parsed: URL; raw: string } | null {
  if (typeof url !== 'string') {
    return null;
  }
  const raw = url.trim();
  if (!raw || hasControlChar(raw, false)) {
    return null;
  }

  let parsed: URL;
  let rawPath: string;
  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) {
      return null;
    }
    rawPath = raw.split(/[?#]/, 1)[0] ?? '';
    try {
      parsed = new URL(raw, 'https://www.pinterest.com');
    } catch {
      return null;
    }
  } else if (/^https?:\/\//i.test(raw)) {
    const rawAuthority = extractRawAuthority(raw);
    if (!rawAuthority || rawAuthority.includes('@') || rawAuthority.includes(':')) {
      return null;
    }
    rawPath = raw.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0] ?? '';
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (
    rawPath.includes('//') ||
    ENCODED_TRAVERSAL_OR_SEP_RE.test(rawPath) ||
    rawPath.split('/').some((seg) => seg === '.' || seg === '..')
  ) {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return null;
  }
  if (parsePinterestHost(parsed.hostname, true) === null) {
    return null;
  }
  if (isExcludedPinterestHost(parsed.hostname)) {
    return null;
  }
  return { parsed, raw };
}

function decodeSegmentVariants(rawSeg: string): string[] | null {
  if (hasControlChar(rawSeg, true)) {
    return null;
  }
  const variants: string[] = [rawSeg];
  let current = rawSeg;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    if (pass > 0 && !PERCENT_ENCODED_RE.test(current)) {
      break;
    }
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) {
      break;
    }
    if (hasControlChar(next, true) || next.includes('/') || next === '.' || next === '..') {
      return null;
    }
    variants.push(next);
    current = next;
  }
  // Fail closed if percent-encoding persists after max decode passes.
  if (PERCENT_ENCODED_RE.test(current)) {
    return null;
  }
  return variants;
}

function hasValidOriginalPath(pathStr: string): boolean {
  if (!pathStr.startsWith('/originals/')) {
    return false;
  }
  if (pathStr.includes('//') || pathStr.endsWith('/')) {
    return false;
  }
  if (ENCODED_TRAVERSAL_OR_SEP_RE.test(pathStr)) {
    return false;
  }

  const segs = pathStr.slice(1).split('/');
  if (segs[0] !== 'originals' || segs.length < 2) {
    return false;
  }

  for (let i = 1; i < segs.length; i++) {
    const rawSeg = segs[i];
    if (!rawSeg || rawSeg === '.' || rawSeg === '..') {
      return false;
    }
    const variants = decodeSegmentVariants(rawSeg);
    if (!variants) {
      return false;
    }
    const isLast = i === segs.length - 1;

    for (const seg of variants) {
      if (BANNED_PATH_SEGMENTS.has(seg.toLowerCase())) {
        return false;
      }
      if (!isLast) {
        if (
          seg.includes(';') ||
          seg.toLowerCase() === 'originals' ||
          DIR_SIZE_SEGMENT_RE.test(seg)
        ) {
          return false;
        }
      } else {
        if (!VALID_IMAGE_EXT_RE.test(seg)) {
          return false;
        }
        const stem = seg.slice(0, seg.lastIndexOf('.'));
        if (!stem || stem.startsWith('.') || stem.endsWith('.')) {
          return false;
        }
        if (STEM_SIZE_VARIANT_RE.test(stem)) {
          return false;
        }
      }
    }
  }

  return true;
}

export function isPinterestHost(hostname: string): boolean {
  return parsePinterestHost(hostname, true) !== null;
}

/**
 * Runtime guard complementing @exclude-match across all 45 regional Pinterest TLDs.
 * Returns true for excluded non-content subdomains (accounts/business/developers/policy/help).
 */
export function isExcludedPinterestHost(hostname: string): boolean {
  const parsed = parsePinterestHost(hostname, true);
  if (!parsed) {
    return false;
  }
  return parsed.subdomains.some((sub) => EXCLUDED_SUBDOMAIN_SET.has(sub));
}

export function parsePinUrl(url: string): ParsedPinUrl | null {
  const checked = parsePinterestPageUrl(url);
  if (!checked) {
    return null;
  }
  const { parsed, raw } = checked;

  const pathMatch = /^\/pin\/([^/]+)(?:\/.*)?$/.exec(parsed.pathname);
  if (!pathMatch) {
    return null;
  }
  const segment = pathMatch[1];
  if (!segment || ENCODED_TRAVERSAL_OR_SEP_RE.test(segment)) {
    return null;
  }

  // Check standalone obfuscated e1_ IDs before lastIndexOf('--') so e1_abc--def / e1_abc--12345 / e1_abc--e1_def stay intact.
  if (OBFUSCATED_ID_RE.test(segment)) {
    return { kind: 'obfuscated', id: segment, rawUrl: raw };
  }

  const dashIdx = segment.lastIndexOf('--');
  if (dashIdx >= 0) {
    const rawSlug = segment.slice(0, dashIdx);
    const candidateId = segment.slice(dashIdx + 2);
    const decodedSlug = decodePageSegment(rawSlug);
    if (decodedSlug) {
      if (NUMERIC_ID_RE.test(candidateId)) {
        return { kind: 'numeric', id: candidateId, slug: decodedSlug, rawUrl: raw };
      }
      if (OBFUSCATED_ID_RE.test(candidateId)) {
        return { kind: 'obfuscated', id: candidateId, slug: decodedSlug, rawUrl: raw };
      }
    }
    // Fallback for slug-prefixed obfuscated IDs containing internal '--' (e.g. seo-slug--e1_abc--def).
    // Running lastIndexOf('--') first preserves numeric SEO slug compatibility (e.g. my--e1_shirt--12345).
    const e1Idx = segment.lastIndexOf('--e1_');
    if (e1Idx >= 0) {
      const e1Slug = decodePageSegment(segment.slice(0, e1Idx));
      const e1Candidate = segment.slice(e1Idx + 2);
      if (e1Slug && OBFUSCATED_ID_RE.test(e1Candidate)) {
        return { kind: 'obfuscated', id: e1Candidate, slug: e1Slug, rawUrl: raw };
      }
    }
    return null;
  }

  if (PIN_NON_ID_SEGMENTS.has(segment.toLowerCase())) {
    return null;
  }
  if (NUMERIC_ID_RE.test(segment)) {
    return { kind: 'numeric', id: segment, rawUrl: raw };
  }
  if (OBFUSCATED_ID_RE.test(segment)) {
    return { kind: 'obfuscated', id: segment, rawUrl: raw };
  }
  return null;
}

export function isGenuineOriginalImageUrl(url: string): boolean {
  if (typeof url !== 'string' || !url || hasControlChar(url, true)) {
    return false;
  }

  const rawMatch = /^https:\/\/([^/?#]+)(\/[^?#]*)(\?[^#]*)?(?:#.*)?$/i.exec(url);
  if (!rawMatch) {
    return false;
  }
  const rawHost = rawMatch[1];
  const rawPath = rawMatch[2];
  const rawQuery = rawMatch[3] ?? '';
  if (!rawHost || !rawPath) {
    return false;
  }

  if (
    rawHost.includes('@') ||
    rawHost.includes(':') ||
    rawHost.includes('%') ||
    hasNonPrintableAscii(rawHost)
  ) {
    return false;
  }
  if (!isAllowedImagePinimgHost(rawHost)) {
    return false;
  }

  if (!hasValidOriginalPath(rawPath)) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return false;
  }
  if (!isAllowedImagePinimgHost(parsed.hostname)) {
    return false;
  }

  if (!hasValidOriginalPath(parsed.pathname)) {
    return false;
  }

  if (rawQuery.length > 1) {
    if (ENCODED_NULL_RE.test(rawQuery)) {
      return false;
    }
    const pairs = rawQuery.slice(1).split('&');
    for (const pair of pairs) {
      if (!pair) {
        continue;
      }
      const eqIdx = pair.indexOf('=');
      const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
      const rawVal = eqIdx >= 0 ? pair.slice(eqIdx + 1) : '';
      const key = decodeQueryComponentFully(rawKey);
      const value = decodeQueryComponentFully(rawVal);
      if (key === null || value === null) {
        return false;
      }
      if (BLOCKED_QUERY_KEYS.has(key.trim().toLowerCase())) {
        return false;
      }
      const reconstructed = eqIdx >= 0 ? `${key}=${value}` : key;
      if (
        hasBlockedQueryKeyInDecoded(reconstructed) ||
        BLOCKED_QUERY_VALUE_RE.test(key) ||
        BLOCKED_QUERY_VALUE_RE.test(value) ||
        EXTERNAL_URL_VALUE_RE.test(value) ||
        EXTERNAL_URL_VALUE_RE.test(key)
      ) {
        return false;
      }
    }
  }

  return true;
}

export function parsePinimgUrl(url: string): ParsedPinimgUrl | null {
  if (typeof url !== 'string' || !url || hasControlChar(url, true)) {
    return null;
  }

  const rawMatch = /^https?:\/\/([^/?#]+)(\/[^?#]*)(?:\?[^#]*)?(?:#.*)?$/i.exec(url);
  if (!rawMatch) {
    return null;
  }
  const rawHost = rawMatch[1];
  const rawPath = rawMatch[2];
  if (!rawHost || !rawPath) {
    return null;
  }
  if (
    rawHost.includes('@') ||
    rawHost.includes(':') ||
    rawHost.includes('%') ||
    hasNonPrintableAscii(rawHost)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return null;
  }
  if (!PINIMG_SUBDOMAIN_RE.test(parsed.hostname.toLowerCase())) {
    return null;
  }

  for (const pathCandidate of [rawPath, parsed.pathname]) {
    if (
      !pathCandidate.startsWith('/') ||
      pathCandidate.includes('//') ||
      pathCandidate.endsWith('/') ||
      ENCODED_TRAVERSAL_OR_SEP_RE.test(pathCandidate)
    ) {
      return null;
    }
    const candidateSegs = pathCandidate.slice(1).split('/');
    if (candidateSegs.some((seg) => !seg || seg === '.' || seg === '..')) {
      return null;
    }
  }

  const segs = parsed.pathname.slice(1).split('/');
  if (segs.length < 2) {
    return null;
  }

  const filename = segs[segs.length - 1];
  if (!filename || !VALID_IMAGE_EXT_RE.test(filename)) {
    return null;
  }

  const dotIdx = filename.lastIndexOf('.');
  const hash = filename.slice(0, dotIdx);
  const ext = filename.slice(dotIdx + 1).toLowerCase();
  if (!hash || hash.startsWith('.')) {
    return null;
  }

  const first = segs[0] ?? '';
  const second = segs[1];
  let variant: string;
  let shardPath: string;
  if (
    first === 'originals' &&
    segs.length > 2 &&
    second !== undefined &&
    (DIR_SIZE_SEGMENT_RE.test(second) || BANNED_PATH_SEGMENTS.has(second.toLowerCase()))
  ) {
    variant = `${first}/${second}`;
    shardPath = segs.slice(2, -1).join('/');
  } else if (
    first === 'vwebp' &&
    segs.length > 2 &&
    second !== undefined &&
    DIR_SIZE_SEGMENT_RE.test(second)
  ) {
    variant = 'vwebp';
    shardPath = segs.slice(2, -1).join('/');
  } else {
    variant = first;
    shardPath = segs.slice(1, -1).join('/');
  }

  return {
    isOriginal: isGenuineOriginalImageUrl(url),
    variant,
    shardPath,
    hash,
    ext,
    normalizedUrl: `${parsed.origin}${parsed.pathname}${parsed.search}`,
  };
}

export function deriveOriginalCandidates(thumbUrl: string): string[] {
  const parsedInfo = parsePinimgUrl(thumbUrl);
  if (!parsedInfo) {
    return [];
  }

  let host: string;
  try {
    host = new URL(thumbUrl).hostname.toLowerCase();
  } catch {
    return [];
  }

  if (!isAllowedImagePinimgHost(host)) {
    return [];
  }
  if (parsedInfo.variant === 'originals' && !parsedInfo.isOriginal) {
    return [];
  }
  if (
    parsedInfo.variant !== 'originals' &&
    !PROPORTIONAL_WIDTH_VARIANT_RE.test(parsedInfo.variant)
  ) {
    return [];
  }
  if (STEM_SIZE_VARIANT_RE.test(parsedInfo.hash)) {
    return [];
  }

  if (parsedInfo.shardPath) {
    for (const seg of parsedInfo.shardPath.split('/')) {
      if (BANNED_PATH_SEGMENTS.has(seg.toLowerCase()) || DIR_SIZE_SEGMENT_RE.test(seg)) {
        return [];
      }
    }
  }

  const firstExt = parsedInfo.ext === 'jpeg' ? 'jpg' : parsedInfo.ext;
  const exts = Array.from(new Set([firstExt, 'png', 'jpg', 'gif', 'webp']));
  const prefix = parsedInfo.shardPath ? `${parsedInfo.shardPath}/` : '';
  const candidates = exts.map(
    (ext) => `https://${host}/originals/${prefix}${parsedInfo.hash}.${ext}`,
  );

  return candidates.filter((candidate) => isGenuineOriginalImageUrl(candidate));
}

export function extractBoardFromUrl(url: string): ExtractedBoard | null {
  const checked = parsePinterestPageUrl(url);
  if (!checked) {
    return null;
  }
  const { parsed } = checked;

  if (!parsed.pathname.startsWith('/') || parsed.pathname.includes('//')) {
    return null;
  }
  if (ENCODED_TRAVERSAL_OR_SEP_RE.test(parsed.pathname)) {
    return null;
  }

  const trimmedPath = parsed.pathname.slice(1).replace(/\/$/, '');
  if (!trimmedPath) {
    return null;
  }
  const segs = trimmedPath.split('/');
  if (segs.some((seg) => !seg)) {
    return null;
  }
  if (segs.length !== 2 && segs.length !== 3) {
    return null;
  }

  const decoded: string[] = [];
  for (const seg of segs) {
    const dec = decodePageSegment(seg);
    if (!dec) {
      return null;
    }
    decoded.push(dec);
  }

  const first = decoded[0];
  const second = decoded[1];
  if (!first || !second) {
    return null;
  }
  if (RESERVED_FIRST_SEGMENTS.has(first.toLowerCase())) {
    return null;
  }
  if (RESERVED_SECOND_SEGMENTS.has(second.toLowerCase())) {
    return null;
  }

  const third = decoded[2];
  if (third && !RESERVED_THIRD_SEGMENTS.has(third.toLowerCase())) {
    return { username: first, boardSlug: second, sectionSlug: third };
  }
  return { username: first, boardSlug: second };
}

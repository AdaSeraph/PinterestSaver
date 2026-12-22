import type { RawVideoEntry } from '../core/types';

export interface SelectedVideo {
  streamType: 'mp4' | 'hls';
  url: string;
  width?: number;
  height?: number;
  durationMs?: number;
  isAnimatedGifVideo?: boolean;
}

export interface ClassifiedVideoUrl {
  streamType: 'mp4' | 'hls';
  url: string;
  isPinimgVideoHost: boolean;
}

export interface StoryVideoContainer {
  video_list?: Record<string, RawVideoEntry | undefined> | null;
  videos?: {
    video_list?: Record<string, RawVideoEntry | undefined> | null;
    [key: string]: unknown;
  } | null;
  url?: string;
  width?: number;
  height?: number;
  duration?: number;
  bitrate?: number;
  is_gif?: boolean | null;
  is_animated_gif?: boolean | null;
  [key: string]: unknown;
}

export type RawVideoListInput =
  | Record<string, RawVideoEntry | undefined>
  | {
      video_list?: Record<string, RawVideoEntry | undefined> | null;
      is_gif?: boolean | null;
      is_animated_gif?: boolean | null;
      [key: string]: unknown;
    }
  | null
  | undefined;

export type StoryVideosInput =
  | StoryVideoContainer
  | ReadonlyArray<
      StoryVideoContainer | Record<string, RawVideoEntry | undefined> | null | undefined
    >
  | Record<string, RawVideoEntry | undefined>
  | null
  | undefined;

export interface SelectBestVideoOptions {
  /** Optional pin-level hint (e.g. from RawPinData.is_gif or summary.mediaHint === 'gif'). */
  isGif?: boolean;
}

interface CandidateVideo {
  streamType: 'mp4' | 'hls';
  url: string;
  parsedPathname: string;
  key: string;
  width?: number;
  height?: number;
  durationMs?: number;
  bitrate: number;
  area: number;
  tierHint: number;
  maxDim: number;
  hostRank: number;
  isAnimatedGifVideo: boolean;
}

const MAX_TRAVERSAL_DEPTH = 4;
const MAX_DECODE_PASSES = 6;
const PERCENT_ENCODED_RE = /%[0-9a-f]{2}/i;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const PINIMG_VIDEO_HOST_RE = /^v\d*\.pinimg\.com$/;
const VALID_DNS_HOSTNAME_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ENCODED_TRAVERSAL_OR_NULL_RE = /%(?:25)*(?:2e|2f|5c|00)/i;
const ENCODED_NULL_RE = /%(?:25)*00/i;
const SMUGGLED_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  'format',
  'fmt',
  'type',
  'mime',
  'ext',
  'playlist',
  'response-content-type',
  'output',
  'codec',
  'stream',
]);
const SMUGGLED_MANIFEST_VAL_RE = /(?:^|[^a-z])(?:m3u8?|hls|mpd|dash|mpegurl)(?:$|[^a-z])/i;
const HLS_EXT_RE = /\.m3u8?$/;
const REJECTED_EXT_RE =
  /\.(?:mpd|f4m|ism|ts|m4s|cmfv|cmfa|jpe?g|png|webp|gif|avif|html?|xml|json|txt|svg)$/;
const REJECTED_MANIFEST_PATH_RE = /(?:\/manifest(?:\/|$)|\.ism\/manifest)/;
const HEX_KEY_RE = /^[0-9a-f]{8,}$/i;
const KEY_TIER_RE = /(?:^|[^0-9])(2160|1440|1080|720|540|480|360|240)[pw]?(?:$|[^0-9])/i;
const DIR_TIER_RE = /^(2160|1440|1080|720|540|480|360|240)[pw]?$/i;
const FILE_TIER_SUFFIX_RE = /(?:^|[^0-9])(2160|1440|1080|720|540|480|360|240)[pw]\.(?:mp4|m3u8?)$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

function hasUnsafeControlOrInvisibleChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x5c || // '\'
      code === 0x00ad ||
      code === 0x061c ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      code === 0x2060 ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

function hasWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (/\s/.test(value[i] ?? '')) {
      return true;
    }
  }
  return false;
}

function decodeSegmentFailClosed(seg: string): string | null {
  let current = seg;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    if (pass > 0 && !PERCENT_ENCODED_RE.test(current)) {
      return current;
    }
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) {
      return PERCENT_ENCODED_RE.test(current) ? null : current;
    }
    current = next;
  }
  return PERCENT_ENCODED_RE.test(current) ? null : current;
}

function safeDecodeQueryComponent(raw: string): string | null {
  let current = raw.replace(/\+/g, ' ');
  for (let i = 0; i < MAX_DECODE_PASSES; i += 1) {
    if (!PERCENT_ENCODED_RE.test(current)) {
      return current;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (decoded === current) {
      return PERCENT_ENCODED_RE.test(current) ? null : current;
    }
    current = decoded;
  }
  return PERCENT_ENCODED_RE.test(current) ? null : current;
}

function hasSmuggledManifestQuery(search: string): boolean {
  if (!search || search.length <= 1) {
    return false;
  }
  if (ENCODED_NULL_RE.test(search)) {
    return true;
  }
  const pairs = search.slice(1).split(/[&;]/);
  for (const pair of pairs) {
    if (!pair) {
      continue;
    }
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
    const rawVal = eqIdx >= 0 ? pair.slice(eqIdx + 1) : '';
    const decodedKey = safeDecodeQueryComponent(rawKey);
    if (decodedKey === null || decodedKey.includes('\0')) {
      return true;
    }
    const key = decodedKey.trim().toLowerCase();
    const decodedVal = safeDecodeQueryComponent(rawVal);
    if (decodedVal === null || decodedVal.includes('\0')) {
      return true;
    }
    if (SMUGGLED_MANIFEST_KEYS.has(key) && SMUGGLED_MANIFEST_VAL_RE.test(decodedVal)) {
      return true;
    }
  }
  return false;
}

function toPositiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function hasGifHint(obj: Record<string, unknown>): boolean {
  try {
    if (obj.is_gif === true || obj.is_animated_gif === true) {
      return true;
    }
    if (typeof obj.format === 'string' && obj.format.trim().toLowerCase() === 'gif') {
      return true;
    }
    if (typeof obj.content_type === 'string') {
      const mime = obj.content_type.trim().toLowerCase().split(';')[0]?.trim() ?? '';
      if (mime === 'image/gif') {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function extractTierHint(key: string, parsedPathname: string): number {
  if (!HEX_KEY_RE.test(key)) {
    const keyMatch = KEY_TIER_RE.exec(key);
    if (keyMatch && keyMatch[1]) {
      return Number(keyMatch[1]);
    }
  }

  const segs = parsedPathname.split('/').filter((s) => s.length > 0);
  if (segs.length > 1) {
    for (let i = segs.length - 2; i >= 0; i -= 1) {
      const seg = segs[i];
      if (!seg) {
        continue;
      }
      const dirMatch = DIR_TIER_RE.exec(seg);
      if (dirMatch && dirMatch[1]) {
        return Number(dirMatch[1]);
      }
    }
  }

  const filename = segs[segs.length - 1] ?? '';
  const suffixMatch = FILE_TIER_SUFFIX_RE.exec(filename);
  if (suffixMatch && suffixMatch[1]) {
    return Number(suffixMatch[1]);
  }

  return 0;
}

function parseCandidateUrl(
  rawUrl: string,
): { classified: ClassifiedVideoUrl; parsedPathname: string } | null {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl !== rawUrl.trim() ||
    hasUnsafeControlOrInvisibleChar(rawUrl)
  ) {
    return null;
  }
  const trimmed = rawUrl;
  if (hasWhitespace(trimmed) || !/^https:\/\//i.test(trimmed)) {
    return null;
  }

  const authorityMatch = /^https:\/\/([^/?#]*)/i.exec(trimmed);
  const rawAuthority = authorityMatch?.[1];
  if (
    !rawAuthority ||
    rawAuthority.includes('@') ||
    rawAuthority.includes(':') ||
    rawAuthority.includes('%')
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    return null;
  }

  const rawPathMatch = /^https:\/\/[^/?#]+(\/[^?#]*)?/i.exec(trimmed);
  const rawPath = rawPathMatch?.[1] ?? '/';
  const decodedPaths: string[] = [];
  for (const pathCandidate of [rawPath, parsed.pathname]) {
    if (
      !pathCandidate.startsWith('/') ||
      pathCandidate.includes('//') ||
      pathCandidate.endsWith('/') ||
      ENCODED_TRAVERSAL_OR_NULL_RE.test(pathCandidate)
    ) {
      return null;
    }
    const segs = pathCandidate.slice(1).split('/');
    const decodedSegs: string[] = [];
    for (const seg of segs) {
      if (!seg || seg === '.' || seg === '..') {
        return null;
      }
      const decoded = decodeSegmentFailClosed(seg);
      if (
        decoded === null ||
        hasUnsafeControlOrInvisibleChar(decoded) ||
        decoded !== decoded.trim() ||
        decoded.includes('/') ||
        decoded === '.' ||
        decoded === '..'
      ) {
        return null;
      }
      decodedSegs.push(decoded);
    }
    const joined = `/${decodedSegs.join('/')}`;
    if (joined.trim() !== joined) {
      return null;
    }
    decodedPaths.push(joined.toLowerCase());
  }

  if (hasSmuggledManifestQuery(parsed.search)) {
    return null;
  }

  const lowerHost = parsed.hostname.toLowerCase();
  if (lowerHost.endsWith('.') || !VALID_DNS_HOSTNAME_RE.test(lowerHost)) {
    return null;
  }
  const isPinimgVideoHost = PINIMG_VIDEO_HOST_RE.test(lowerHost);
  const cleanUrl = `${parsed.origin}${parsed.pathname}${parsed.search}`;

  for (const lowerDecodedPath of decodedPaths) {
    if (
      REJECTED_EXT_RE.test(lowerDecodedPath) ||
      REJECTED_MANIFEST_PATH_RE.test(lowerDecodedPath)
    ) {
      return null;
    }
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (HLS_EXT_RE.test(lowerPath)) {
    return {
      classified: { streamType: 'hls', url: cleanUrl, isPinimgVideoHost },
      parsedPathname: parsed.pathname,
    };
  }

  if (lowerPath.includes('/hls/') && !lowerPath.endsWith('.mp4')) {
    return {
      classified: { streamType: 'hls', url: cleanUrl, isPinimgVideoHost },
      parsedPathname: parsed.pathname,
    };
  }

  if (lowerPath.endsWith('.mp4')) {
    return {
      classified: { streamType: 'mp4', url: cleanUrl, isPinimgVideoHost },
      parsedPathname: parsed.pathname,
    };
  }

  return null;
}

function addCandidate(
  key: string,
  entry: Record<string, unknown>,
  inheritedGif: boolean,
  mp4Out: CandidateVideo[],
  hlsOut: CandidateVideo[],
): void {
  let rawUrl: unknown;
  let rawWidth: unknown;
  let rawHeight: unknown;
  let rawBitrate: unknown;
  let rawDuration: unknown;
  let rawDurationMs: unknown;
  let entryGif = false;
  try {
    rawUrl = entry.url;
    if (typeof rawUrl !== 'string') {
      return;
    }
    rawWidth = entry.width;
    rawHeight = entry.height;
    rawBitrate = entry.bitrate;
    rawDuration = entry.duration;
    rawDurationMs = entry.duration_ms;
    entryGif = hasGifHint(entry);
  } catch {
    return;
  }

  const parsedInfo = parseCandidateUrl(rawUrl);
  if (!parsedInfo) {
    return;
  }

  const width = toPositiveFinite(rawWidth);
  const height = toPositiveFinite(rawHeight);
  const bitrate = toPositiveFinite(rawBitrate) ?? 0;
  const durationMs = toPositiveFinite(rawDuration) ?? toPositiveFinite(rawDurationMs);
  const area = width !== undefined && height !== undefined ? width * height : 0;
  const maxDim = Math.max(width ?? 0, height ?? 0);
  const tierHint = extractTierHint(key, parsedInfo.parsedPathname);
  const candidate: CandidateVideo = {
    streamType: parsedInfo.classified.streamType,
    url: parsedInfo.classified.url,
    parsedPathname: parsedInfo.parsedPathname,
    key,
    width,
    height,
    durationMs,
    bitrate,
    area,
    tierHint,
    maxDim,
    hostRank: parsedInfo.classified.isPinimgVideoHost ? 1 : 0,
    isAnimatedGifVideo: inheritedGif || entryGif,
  };

  if (candidate.streamType === 'mp4') {
    mp4Out.push(candidate);
  } else {
    hlsOut.push(candidate);
  }
}

function collectMapCandidates(
  map: Record<string, unknown>,
  inheritedGif: boolean,
  mp4Out: CandidateVideo[],
  hlsOut: CandidateVideo[],
): void {
  let keys: string[];
  try {
    keys = Object.keys(map);
  } catch {
    return;
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    let value: unknown;
    try {
      value = map[key];
    } catch {
      continue;
    }
    if (!isPlainObject(value)) {
      continue;
    }
    addCandidate(key, value, inheritedGif, mp4Out, hlsOut);
  }
}

function collectFromInput(
  input: unknown,
  inheritedGif: boolean,
  mp4Out: CandidateVideo[],
  hlsOut: CandidateVideo[],
  visited: WeakSet<object>,
  depth: number,
): void {
  if (depth > MAX_TRAVERSAL_DEPTH || input === null || typeof input !== 'object') {
    return;
  }
  if (visited.has(input)) {
    return;
  }
  visited.add(input);

  let isArr = false;
  try {
    isArr = Array.isArray(input);
  } catch {
    return;
  }
  if (isArr) {
    let keys: string[];
    try {
      keys = Object.keys(input);
    } catch {
      return;
    }
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      let item: unknown;
      try {
        item = (input as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      collectFromInput(item, inheritedGif, mp4Out, hlsOut, visited, depth + 1);
    }
    return;
  }

  if (!isPlainObject(input)) {
    return;
  }

  const containerGif = inheritedGif || hasGifHint(input);
  let sawStructuredField = false;

  try {
    if (isPlainObject(input.video_list)) {
      sawStructuredField = true;
      collectMapCandidates(input.video_list, containerGif, mp4Out, hlsOut);
    }
  } catch {
    // Ignore hostile video_list getter.
  }

  try {
    if (isPlainObject(input.videos)) {
      sawStructuredField = true;
      collectFromInput(input.videos, containerGif, mp4Out, hlsOut, visited, depth + 1);
    }
  } catch {
    // Ignore hostile videos getter.
  }

  try {
    if (typeof input.url === 'string') {
      sawStructuredField = true;
      addCandidate('', input, containerGif, mp4Out, hlsOut);
    }
  } catch {
    // Ignore hostile url getter.
  }

  if (!sawStructuredField) {
    collectMapCandidates(input, containerGif, mp4Out, hlsOut);
  }
}

function compareCandidates(a: CandidateVideo, b: CandidateVideo): number {
  if (a.area !== b.area) {
    return b.area - a.area;
  }
  if (a.bitrate !== b.bitrate) {
    return b.bitrate - a.bitrate;
  }
  if (a.tierHint !== b.tierHint) {
    return b.tierHint - a.tierHint;
  }
  if (a.maxDim !== b.maxDim) {
    return b.maxDim - a.maxDim;
  }
  if (a.hostRank !== b.hostRank) {
    return b.hostRank - a.hostRank;
  }
  if (a.key !== b.key) {
    return a.key < b.key ? -1 : 1;
  }
  if (a.url !== b.url) {
    return a.url < b.url ? -1 : 1;
  }
  return 0;
}

function toSelectedVideo(candidate: CandidateVideo): SelectedVideo {
  const result: SelectedVideo = {
    streamType: candidate.streamType,
    url: candidate.url,
  };
  if (candidate.width !== undefined) {
    result.width = candidate.width;
  }
  if (candidate.height !== undefined) {
    result.height = candidate.height;
  }
  if (candidate.durationMs !== undefined) {
    result.durationMs = candidate.durationMs;
  }
  if (candidate.isAnimatedGifVideo) {
    result.isAnimatedGifVideo = true;
  }
  return result;
}

/**
 * Validates and classifies a direct video URL as progressive MP4 or HLS playlist.
 * Pure: rejects non-HTTPS, userinfo, ports, traversal, non-HLS manifests, segments, and images.
 */
export function classifyVideoUrl(rawUrl: string): ClassifiedVideoUrl | null {
  return parseCandidateUrl(rawUrl)?.classified ?? null;
}

/**
 * Key-agnostically selects the highest-quality direct MP4 across both videoList and
 * storyVideos. Falls back to HLS strictly when zero valid MP4 candidates exist, and
 * never fabricates derived /720p/*.mp4 URLs.
 */
export function selectBestVideo(
  videoList?: RawVideoListInput,
  storyVideos?: StoryVideosInput,
  options?: SelectBestVideoOptions,
): SelectedVideo | null {
  const mp4Candidates: CandidateVideo[] = [];
  const hlsCandidates: CandidateVideo[] = [];
  const visited = new WeakSet<object>();
  const initialGif = Boolean(options?.isGif);

  collectFromInput(videoList, initialGif, mp4Candidates, hlsCandidates, visited, 0);
  collectFromInput(storyVideos, initialGif, mp4Candidates, hlsCandidates, visited, 0);

  if (mp4Candidates.length > 0) {
    mp4Candidates.sort(compareCandidates);
    const best = mp4Candidates[0];
    return best ? toSelectedVideo(best) : null;
  }

  if (hlsCandidates.length > 0) {
    hlsCandidates.sort(compareCandidates);
    const best = hlsCandidates[0];
    return best ? toSelectedVideo(best) : null;
  }

  return null;
}

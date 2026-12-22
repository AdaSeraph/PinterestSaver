import {
  isErrorContentType,
  isHlsContentType,
  normalizeContentType,
  sniffMedia,
} from './magic-bytes';
import {
  type AttemptRecord,
  type HttpClient,
  type ImageExtension,
  type PinSummary,
  type PinType,
  type RawBoardRef,
  type RawCarouselData,
  type RawCarouselSlot,
  type RawEmbedData,
  type RawImageVariant,
  type RawPinData,
  type RawStoryBlock,
  type RawStoryPage,
  type RawStoryPinData,
  type RawUserRef,
  type RawVideoEntry,
  type ResolvedImageAsset,
  type ResolvedMediaAsset,
  type ResolvedPin,
  type ResolvedVideoAsset,
  SaverError,
  type SaverErrorCode,
  type SniffedMime,
} from './types';
import { deriveOriginalCandidates, isGenuineOriginalImageUrl, parsePinimgUrl } from './url-parser';

export interface MediaSlotError {
  mediaIndex: number;
  totalMedia: number;
  mediaKey: string;
  kind: 'image' | 'video';
  code: SaverErrorCode;
  message: string;
  attempts: AttemptRecord[];
  hlsUrl?: string;
}

export interface ResolvedPinWithErrors extends ResolvedPin {
  slotErrors?: MediaSlotError[];
}

export interface ResolvedVideoAssetWithMeta extends ResolvedVideoAsset {
  isGifVideo?: boolean;
  /** Records failed .gif image attempts when falling back to Pinterest's animated MP4. */
  fallbackAttempts?: AttemptRecord[];
}

export interface SelectedVideo {
  streamType: 'mp4' | 'hls';
  url: string;
  width?: number;
  height?: number;
  durationMs?: number;
  isAnimatedGifVideo?: boolean;
}

export type VideoSelectorFn = (
  videoList: Record<string, RawVideoEntry | undefined> | null | undefined,
  storyVideos?: ReadonlyArray<Record<string, RawVideoEntry | undefined> | null | undefined>,
  options?: { isGif?: boolean },
) => SelectedVideo | null;

export interface PageMetaHint {
  title?: string;
  boardName?: string;
  author?: string;
  isSoft404Candidate?: boolean;
  /** Supplemental hint for /originals/ hash derivation ONLY; never fetched directly. */
  ogImageUrl?: string;
}

export interface MediaResolverDeps {
  http: HttpClient;
  getCachedPin: (pinId: string) => RawPinData | undefined;
  getCachedByImageHash?: (hash: string) => RawPinData | undefined;
  apiClient?: {
    fetchPin(pinId: string, sourcePath?: string, signal?: AbortSignal): Promise<RawPinData | null>;
  } | null;
  extractPagePin?: (pinId: string) => RawPinData | null | undefined;
  getPageMeta?: (pinId: string) => PageMetaHint | null | undefined;
  selectVideo?: VideoSelectorFn;
  getSourcePath?: (summary: PinSummary) => string | undefined;
  sniff?: (
    bytes: Uint8Array,
    contentTypeHeader?: string,
  ) => { mime: SniffedMime; ext: string; isAnimated: boolean; isErrorPayload: boolean };
}

export interface MediaResolver {
  resolvePin(summary: PinSummary, signal?: AbortSignal): Promise<ResolvedPinWithErrors>;
}

export type RawMediaDescriptor =
  | {
      kind: 'image';
      mediaIndex: number;
      totalMedia: number;
      mediaKey: string;
      sourceHint: 'orig' | 'sized' | 'carousel' | 'story' | 'embed';
      origUrl?: string;
      candidateUrls: string[];
      thumbnailUrl?: string;
      width?: number;
      height?: number;
      isGifHint?: boolean;
      fallbackVideoList?: Record<string, RawVideoEntry | undefined>;
    }
  | {
      kind: 'video';
      mediaIndex: number;
      totalMedia: number;
      mediaKey: string;
      sourceHint: 'video' | 'story' | 'gif_video';
      videoList: Record<string, RawVideoEntry | undefined>;
      isGifVideo?: boolean;
      width?: number;
      height?: number;
      durationMs?: number;
    };

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const NUMERIC_ID_RE = /^\d{1,32}$/;
const OBFUSCATED_ID_RE = /^e1_[A-Za-z0-9_-]{1,512}$/;
const HEX32_RE = /^[0-9a-f]{32}$/i;
const PROPORTIONAL_WIDTH_VARIANT_RE = /^[1-9]\d*x$/i;
const NON_IMAGE_PINIMG_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:v|s)\d*\.pinimg\.com$/i;
const PINIMG_VIDEO_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+pinimg\.com$/i;
const MAX_DECODE_PASSES = 6;
const PERCENT_ENCODED_RE = /%[0-9a-f]{2}/i;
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
const REJECTED_VIDEO_EXT_RE =
  /\.(?:mpd|f4m|ism|ts|m4s|cmfv|cmfa|jpe?g|png|webp|gif|avif|html?|xml|json|txt|svg)$/;
const REJECTED_MANIFEST_PATH_RE = /(?:\/manifest(?:\/|$)|\.ism\/manifest)/i;
const DIR_SIZE_SEGMENT_RE = /^\d+x\d*(?:[^a-z0-9].*)?$/i;
const BANNED_SHARD_SEGMENTS: ReadonlySet<string> = new Set([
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
const PREFERRED_SIZED_KEYS: readonly string[] = ['1200x', '736x', '564x', '474x', '236x', '170x'];
const THUMBNAIL_KEY_ORDER: readonly string[] = [
  '736x',
  '1200x',
  '564x',
  '474x',
  '236x',
  'orig',
  'originals',
];
const NON_IMAGE_MEDIA_CT_RE = /^(?:video|audio|multipart)\//i;

const MIME_TO_EXT: ReadonlyMap<SniffedMime, ImageExtension> = new Map<SniffedMime, ImageExtension>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/avif', 'avif'],
]);

const SCALAR_PIN_KEYS: readonly string[] = [
  'title',
  'grid_title',
  'seo_title',
  'description',
  'description_html',
  'grid_description',
  'seo_description',
  'alt_text',
  'auto_alt_text',
  'closeup_unified_description',
  'dominant_color',
  'image_signature',
  'link',
  'domain',
  'created_at',
  'is_gif',
  'is_video',
];

const RESERVED_SPECIAL_MERGE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'board',
  'pinner',
  'native_creator',
  'embed',
  'images',
  'videos',
  'video_list',
  'carousel_data',
  'story_pin_data',
  ...SCALAR_PIN_KEYS,
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getSafeProp(obj: unknown, key: string): unknown {
  try {
    return isPlainObject(obj) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function hasOwnSafe(obj: unknown, key: string): boolean {
  try {
    return isPlainObject(obj) && hasOwn(obj, key);
  } catch {
    return false;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toPositiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function hasUnsafeControlOrInvisibleChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x5c ||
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

function splitContentTypeValues(header: string): string[] | null {
  const out: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(header.slice(start, i));
      start = i + 1;
    }
  }
  if (inQuotes || escaped) {
    return null;
  }
  out.push(header.slice(start));
  return out;
}

function findRejectedImageContentType(rawCt: string): string | null {
  if (!rawCt || rawCt.trim().length === 0) {
    return null;
  }
  if (/[\r\n]/.test(rawCt)) {
    return normalizeContentType(rawCt) || 'invalid';
  }
  const parts = splitContentTypeValues(rawCt);
  if (!parts) {
    return normalizeContentType(rawCt) || 'invalid';
  }
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const norm = normalizeContentType(trimmed);
    if (
      norm !== '' &&
      (isErrorContentType(trimmed) || isHlsContentType(trimmed) || NON_IMAGE_MEDIA_CT_RE.test(norm))
    ) {
      return norm;
    }
  }
  return null;
}

function isValidPinIdString(candidate: string): boolean {
  return NUMERIC_ID_RE.test(candidate) || OBFUSCATED_ID_RE.test(candidate);
}

function coercePinIdValue(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return isValidPinIdString(trimmed) ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    const str = String(value);
    return NUMERIC_ID_RE.test(str) ? str : null;
  }
  return null;
}

/**
 * Resolves a validated numeric or `e1_...` Pin ID from a candidate raw JSON object.
 * Checks `id` first, then falls back to `entityId` (for Relay/GraphQL payloads).
 */
export function resolvePinId(obj: Record<string, unknown>): string | null {
  if (hasOwnSafe(obj, 'id')) {
    const fromId = coercePinIdValue(getSafeProp(obj, 'id'));
    if (fromId) {
      return fromId;
    }
  }
  if (hasOwnSafe(obj, 'entityId')) {
    const fromEntity = coercePinIdValue(getSafeProp(obj, 'entityId'));
    if (fromEntity) {
      return fromEntity;
    }
  }
  return null;
}

/**
 * True only for `originals` or proportional width variants (`1200x`, `736x`, `236x`, etc.).
 * Rejects avatars/square crops (`75x75_RS`, `140x140_RS`, `60x60`) and `vwebp`.
 */
export function isIndexableImageVariant(variant: string): boolean {
  if (typeof variant !== 'string') {
    return false;
  }
  return variant === 'originals' || PROPORTIONAL_WIDTH_VARIANT_RE.test(variant);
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

function isAllowedImageShardPath(shardPath: string): boolean {
  if (!shardPath) {
    return true;
  }
  for (const seg of shardPath.split('/')) {
    const decoded = decodeSegmentFailClosed(seg);
    if (decoded === null || decoded.includes('%') || hasUnsafeControlOrInvisibleChar(decoded)) {
      return false;
    }
    for (const part of decoded.split('/')) {
      if (BANNED_SHARD_SEGMENTS.has(part.toLowerCase()) || DIR_SIZE_SEGMENT_RE.test(part)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Validates that a URL is a pinimg.com image URL on an allowed image host (rejects v/s hosts
 * while keeping s-media-cache-ak0.pinimg.com allowed) with no banned/sized shard segments.
 */
export function isAllowedPinimgImageUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') {
    return false;
  }
  const parsed = parsePinimgUrl(rawUrl);
  if (!parsed || !isAllowedImageShardPath(parsed.shardPath)) {
    return false;
  }
  const rawVariantSegs = parsed.variant.split('/');
  for (let i = 0; i < rawVariantSegs.length; i += 1) {
    const rawSeg = rawVariantSegs[i] ?? '';
    const decodedSeg = decodeSegmentFailClosed(rawSeg);
    if (
      decodedSeg === null ||
      decodedSeg.includes('%') ||
      hasUnsafeControlOrInvisibleChar(decodedSeg)
    ) {
      return false;
    }
    const decodedParts = decodedSeg.split('/');
    const wasEncoded = decodedSeg !== rawSeg;
    const multiPartVariant = rawVariantSegs.length > 1 || decodedParts.length > 1;
    for (let j = 0; j < decodedParts.length; j += 1) {
      const part = decodedParts[j] ?? '';
      const lowerPart = part.toLowerCase();
      if (i === 0 && j === 0 && lowerPart === 'originals' && multiPartVariant) {
        return false;
      }
      if (BANNED_SHARD_SEGMENTS.has(lowerPart)) {
        return false;
      }
      if ((multiPartVariant || wasEncoded) && DIR_SIZE_SEGMENT_RE.test(lowerPart)) {
        return false;
      }
    }
  }
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (NON_IMAGE_PINIMG_HOST_RE.test(host)) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function isAllowedOriginalFetchUrl(rawUrl: string): boolean {
  if (!isGenuineOriginalImageUrl(rawUrl)) {
    return false;
  }
  const parsed = parsePinimgUrl(rawUrl);
  return parsed !== null && isAllowedImageShardPath(parsed.shardPath);
}

function extractIndexableHashFromUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const parsed = parsePinimgUrl(rawUrl);
  if (!parsed || !isIndexableImageVariant(parsed.variant)) {
    return null;
  }
  if (!isAllowedImageShardPath(parsed.shardPath)) {
    return null;
  }
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (NON_IMAGE_PINIMG_HOST_RE.test(host)) {
      return null;
    }
  } catch {
    return null;
  }
  const lowerHash = parsed.hash.toLowerCase();
  return HEX32_RE.test(lowerHash) ? lowerHash : null;
}

function collectHashesFromImagesMap(images: unknown, out: Set<string>): void {
  if (!isPlainObject(images)) {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(images);
  } catch {
    return;
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    const variant = getSafeProp(images, key);
    if (!isPlainObject(variant)) {
      continue;
    }
    const hash = extractIndexableHashFromUrl(getSafeProp(variant, 'url'));
    if (hash) {
      out.add(hash);
    }
  }
}

function getCarouselSlots(carouselData: RawCarouselData | null | undefined): RawCarouselSlot[] {
  if (!isPlainObject(carouselData)) {
    return [];
  }
  for (const key of ['carousel_slots', 'slots', 'items'] as const) {
    const candidate = getSafeProp(carouselData, key);
    if (Array.isArray(candidate) && candidate.length > 0) {
      try {
        return candidate.filter((item): item is RawCarouselSlot => isPlainObject(item));
      } catch {
        continue;
      }
    }
  }
  return [];
}

function getStoryPages(storyData: RawStoryPinData | null | undefined): RawStoryPage[] {
  if (!isPlainObject(storyData)) {
    return [];
  }
  const pages = getSafeProp(storyData, 'pages');
  if (!Array.isArray(pages) || pages.length === 0) {
    return [];
  }
  try {
    return pages.filter((item): item is RawStoryPage => isPlainObject(item));
  } catch {
    return [];
  }
}

/**
 * Extracts all lowercased 32-hex content hashes from a Pin's signature, indexable
 * image variants, carousel slots, and story pages (skipping avatars, square crops, and vwebp).
 */
export function extractImageHashesFromPin(pin: RawPinData): string[] {
  const out = new Set<string>();

  const pinSig = getSafeProp(pin, 'image_signature');
  if (typeof pinSig === 'string') {
    const sig = pinSig.trim().toLowerCase();
    if (HEX32_RE.test(sig)) {
      out.add(sig);
    }
  }

  collectHashesFromImagesMap(getSafeProp(pin, 'images'), out);

  const slots = getCarouselSlots(getSafeProp(pin, 'carousel_data') as RawPinData['carousel_data']);
  for (const slot of slots) {
    const slotSig = getSafeProp(slot, 'image_signature');
    if (typeof slotSig === 'string') {
      const sig = slotSig.trim().toLowerCase();
      if (HEX32_RE.test(sig)) {
        out.add(sig);
      }
    }
    collectHashesFromImagesMap(getSafeProp(slot, 'images'), out);
  }

  const pages = getStoryPages(getSafeProp(pin, 'story_pin_data') as RawPinData['story_pin_data']);
  for (const page of pages) {
    const pageImage = getSafeProp(page, 'image');
    if (isPlainObject(pageImage)) {
      collectHashesFromImagesMap(getSafeProp(pageImage, 'images'), out);
    }
    collectHashesFromImagesMap(getSafeProp(page, 'images'), out);
    const pageBlocks = getSafeProp(page, 'blocks');
    if (Array.isArray(pageBlocks)) {
      for (const block of pageBlocks) {
        if (!isPlainObject(block)) {
          continue;
        }
        const blockImage = getSafeProp(block, 'image');
        if (isPlainObject(blockImage)) {
          collectHashesFromImagesMap(getSafeProp(blockImage, 'images'), out);
        }
        collectHashesFromImagesMap(getSafeProp(block, 'images'), out);
      }
    }
  }

  return Array.from(out);
}

function mergeRecordFields<T extends Record<string, unknown>>(
  primary: T | null | undefined,
  secondary: T | null | undefined,
): T | undefined {
  const hasPrimary = isPlainObject(primary);
  const hasSecondary = isPlainObject(secondary);
  if (!hasPrimary && !hasSecondary) {
    return undefined;
  }
  const result: Record<string, unknown> = {};
  if (hasSecondary) {
    let secondaryKeys: string[] = [];
    try {
      secondaryKeys = Object.keys(secondary);
    } catch {
      secondaryKeys = [];
    }
    for (const key of secondaryKeys) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      let val: unknown;
      try {
        val = secondary[key];
      } catch {
        continue;
      }
      if (val !== undefined && val !== null) {
        result[key] = val;
      }
    }
  }
  if (hasPrimary) {
    let primaryKeys: string[] = [];
    try {
      primaryKeys = Object.keys(primary);
    } catch {
      primaryKeys = [];
    }
    for (const key of primaryKeys) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      let val: unknown;
      try {
        val = primary[key];
      } catch {
        continue;
      }
      if (val === undefined || val === null) {
        continue;
      }
      if (typeof val === 'string' && val.trim().length === 0 && typeof result[key] === 'string') {
        continue;
      }
      result[key] = val;
    }
  }
  return result as T;
}

function mergeBoard(
  primary: RawBoardRef | null | undefined,
  secondary: RawBoardRef | null | undefined,
): RawBoardRef | undefined {
  const merged = mergeRecordFields(
    primary as Record<string, unknown> | null | undefined,
    secondary as Record<string, unknown> | null | undefined,
  ) as RawBoardRef | undefined;
  if (!merged) {
    return undefined;
  }
  const mergedSection = mergeRecordFields(
    getSafeProp(primary, 'section') as Record<string, unknown> | null | undefined,
    getSafeProp(secondary, 'section') as Record<string, unknown> | null | undefined,
  );
  if (mergedSection) {
    merged.section = mergedSection as RawBoardRef['section'];
  }
  return merged;
}

function mergeImageVariant(
  key: string,
  primary: RawImageVariant | undefined,
  secondary: RawImageVariant | undefined,
): RawImageVariant | undefined {
  const p = isPlainObject(primary) ? primary : undefined;
  const s = isPlainObject(secondary) ? secondary : undefined;
  if (!p && !s) {
    return undefined;
  }

  const pUrl = nonEmptyString(getSafeProp(p, 'url'));
  const sUrl = nonEmptyString(getSafeProp(s, 'url'));

  let chosenUrl: string | undefined;
  let preferSecondaryDims = false;
  if (key === 'orig' || key === 'originals') {
    const pGenuine = pUrl !== undefined && isAllowedOriginalFetchUrl(pUrl);
    const sGenuine = sUrl !== undefined && isAllowedOriginalFetchUrl(sUrl);
    if (pGenuine) {
      chosenUrl = pUrl;
    } else if (sGenuine) {
      chosenUrl = sUrl;
      preferSecondaryDims = true;
    } else {
      chosenUrl = pUrl ?? sUrl;
    }
  } else {
    chosenUrl = pUrl ?? sUrl;
  }

  const width = preferSecondaryDims
    ? (toPositiveFinite(getSafeProp(s, 'width')) ?? toPositiveFinite(getSafeProp(p, 'width')))
    : (toPositiveFinite(getSafeProp(p, 'width')) ?? toPositiveFinite(getSafeProp(s, 'width')));
  const height = preferSecondaryDims
    ? (toPositiveFinite(getSafeProp(s, 'height')) ?? toPositiveFinite(getSafeProp(p, 'height')))
    : (toPositiveFinite(getSafeProp(p, 'height')) ?? toPositiveFinite(getSafeProp(s, 'height')));

  const out: RawImageVariant = {};
  if (chosenUrl !== undefined) {
    out.url = chosenUrl;
  }
  if (width !== undefined) {
    out.width = width;
  }
  if (height !== undefined) {
    out.height = height;
  }
  return out;
}

function mergeImagesMap(
  primary: RawPinData['images'],
  secondary: RawPinData['images'],
): Record<string, RawImageVariant | undefined> | undefined {
  const hasPrimary = isPlainObject(primary);
  const hasSecondary = isPlainObject(secondary);
  if (!hasPrimary && !hasSecondary) {
    return undefined;
  }

  const keys = new Set<string>();
  if (hasPrimary) {
    try {
      for (const key of Object.keys(primary)) {
        if (!FORBIDDEN_KEYS.has(key)) {
          keys.add(key);
        }
      }
    } catch {
      // Ignore hostile proxy keys.
    }
  }
  if (hasSecondary) {
    try {
      for (const key of Object.keys(secondary)) {
        if (!FORBIDDEN_KEYS.has(key)) {
          keys.add(key);
        }
      }
    } catch {
      // Ignore hostile proxy keys.
    }
  }

  const out: Record<string, RawImageVariant | undefined> = {};
  for (const key of keys) {
    const merged = mergeImageVariant(
      key,
      hasPrimary ? (getSafeProp(primary, key) as RawImageVariant | undefined) : undefined,
      hasSecondary ? (getSafeProp(secondary, key) as RawImageVariant | undefined) : undefined,
    );
    if (merged) {
      out[key] = merged;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergeVideoListMaps(
  lists: Array<Record<string, RawVideoEntry | undefined> | null | undefined>,
): Record<string, RawVideoEntry | undefined> | undefined {
  const out: Record<string, RawVideoEntry | undefined> = {};
  // Iterate from highest priority (index 0) to lowest priority.
  for (const list of lists) {
    if (!isPlainObject(list)) {
      continue;
    }
    let keys: string[];
    try {
      keys = Object.keys(list);
    } catch {
      continue;
    }
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      let entry: unknown;
      try {
        entry = list[key];
      } catch {
        continue;
      }
      if (!isPlainObject(entry)) {
        continue;
      }
      const existing = out[key];
      if (!existing) {
        out[key] = (mergeRecordFields(entry, undefined) ?? {}) as RawVideoEntry;
        continue;
      }
      let existingHasUrl = false;
      let incomingHasUrl = false;
      try {
        existingHasUrl = nonEmptyString(existing.url) !== undefined;
      } catch {
        existingHasUrl = false;
      }
      try {
        incomingHasUrl = nonEmptyString(entry.url) !== undefined;
      } catch {
        incomingHasUrl = false;
      }
      if (!existingHasUrl && incomingHasUrl) {
        out[key] = mergeRecordFields(entry, existing) as RawVideoEntry;
      } else {
        out[key] = mergeRecordFields(existing, entry) as RawVideoEntry;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function getCarouselArrayKey(
  carouselData: RawCarouselData | null | undefined,
): 'carousel_slots' | 'slots' | 'items' {
  if (isPlainObject(carouselData)) {
    for (const key of ['carousel_slots', 'slots', 'items'] as const) {
      const candidate = getSafeProp(carouselData, key);
      if (Array.isArray(candidate) && candidate.length > 0) {
        return key;
      }
    }
  }
  return 'carousel_slots';
}

function asVideoList(raw: unknown): Record<string, RawVideoEntry | undefined> | null | undefined {
  return isPlainObject(raw) ? (raw as Record<string, RawVideoEntry | undefined>) : undefined;
}

function getSlotVideoList(
  videos: unknown,
): Record<string, RawVideoEntry | undefined> | null | undefined {
  return isPlainObject(videos) ? asVideoList(getSafeProp(videos, 'video_list')) : undefined;
}

function mergeCarouselSlot(
  primary: RawCarouselSlot,
  secondary: RawCarouselSlot,
  preferPrimary = false,
): RawCarouselSlot {
  const merged = (mergeRecordFields(
    primary as Record<string, unknown>,
    secondary as Record<string, unknown>,
  ) ?? {}) as RawCarouselSlot;

  const pImages = getSafeProp(primary, 'images');
  const images = mergeImagesMap(
    pImages as RawPinData['images'],
    getSafeProp(secondary, 'images') as RawPinData['images'],
  );
  if (images) {
    merged.images = images;
  }

  const pVideos = getSafeProp(primary, 'videos');
  const sVideos = getSafeProp(secondary, 'videos');
  const pVideoListRaw = getSafeProp(primary, 'video_list');
  const sVideoListRaw = getSafeProp(secondary, 'video_list');
  const pVideosList = getSlotVideoList(pVideos);
  const sVideosList = getSlotVideoList(sVideos);
  const pVideoList = asVideoList(pVideoListRaw);
  const sVideoList = asVideoList(sVideoListRaw);

  let primaryHasExplicitEmptyVideoList = false;
  let primaryHasNonEmptyVideoList = false;
  let primaryHasValidVideoList = false;
  let primaryHasInvalidOnlyVideoList = false;
  let primaryHasVideoMetaWithoutList = false;
  let primaryHasImage = false;
  if (preferPrimary) {
    primaryHasExplicitEmptyVideoList =
      (hasOwnSafe(primary, 'video_list') &&
        isPlainObject(pVideoListRaw) &&
        extractNonEmptyVideoList(pVideoListRaw) === undefined) ||
      (hasOwnSafe(primary, 'videos') && hasExplicitEmptyVideoList(pVideos));
    primaryHasNonEmptyVideoList =
      extractNonEmptyVideoList(pVideosList) !== undefined ||
      extractNonEmptyVideoList(pVideoList) !== undefined;
    primaryHasValidVideoList =
      hasValidPinimgVideoList(pVideosList) || hasValidPinimgVideoList(pVideoList);
    primaryHasInvalidOnlyVideoList =
      (hasOwnSafe(primary, 'videos') || hasOwnSafe(primary, 'video_list')) &&
      primaryHasNonEmptyVideoList &&
      !primaryHasValidVideoList;
    if (
      isPlainObject(pVideos) &&
      !hasOwnSafe(pVideos, 'video_list') &&
      !hasOwnSafe(primary, 'video_list')
    ) {
      try {
        primaryHasVideoMetaWithoutList = Object.keys(pVideos).length > 0;
      } catch {
        primaryHasVideoMetaWithoutList = false;
      }
    }
    if (!primaryHasValidVideoList) {
      primaryHasImage = hasGenuineOrDerivablePageImage(pImages);
    }
  }
  const dropInvalidPrimaryVideo =
    preferPrimary && primaryHasImage && primaryHasInvalidOnlyVideoList && !primaryHasValidVideoList;
  const suppressSecondaryVideo =
    preferPrimary &&
    (primaryHasValidVideoList ||
      (primaryHasImage &&
        (primaryHasExplicitEmptyVideoList ||
          primaryHasInvalidOnlyVideoList ||
          !primaryHasVideoMetaWithoutList)));

  const mergedVideoList = suppressSecondaryVideo
    ? primaryHasValidVideoList
      ? mergeVideoListMaps([pVideosList, pVideoList])
      : undefined
    : mergeVideoListMaps([pVideosList, pVideoList, sVideosList, sVideoList]);

  if (mergedVideoList) {
    if (suppressSecondaryVideo) {
      if (isPlainObject(pVideos)) {
        const videoMeta = mergeRecordFields(pVideos as Record<string, unknown>, undefined);
        merged.videos = {
          ...(videoMeta ?? {}),
          video_list: mergedVideoList,
        };
      } else {
        delete merged.videos;
      }
      if (isPlainObject(pVideoListRaw) || !isPlainObject(pVideos)) {
        merged.video_list = mergedVideoList;
      } else {
        delete merged.video_list;
      }
    } else {
      if (isPlainObject(pVideos) || isPlainObject(sVideos)) {
        const videoMeta = mergeRecordFields(
          pVideos as Record<string, unknown> | null | undefined,
          sVideos as Record<string, unknown> | null | undefined,
        );
        merged.videos = {
          ...(videoMeta ?? {}),
          video_list: mergedVideoList,
        };
      }
      if (
        isPlainObject(pVideoList) ||
        isPlainObject(sVideoList) ||
        (!isPlainObject(pVideos) && !isPlainObject(sVideos))
      ) {
        merged.video_list = mergedVideoList;
      }
    }
  } else if (suppressSecondaryVideo) {
    delete merged.videos;
    delete merged.video_list;
    if (isPlainObject(pVideos)) {
      const videoMeta = mergeRecordFields(pVideos as Record<string, unknown>, undefined);
      if (videoMeta) {
        if (dropInvalidPrimaryVideo) {
          delete videoMeta.video_list;
        } else if (hasOwnSafe(pVideos, 'video_list') && isPlainObject(pVideosList)) {
          videoMeta.video_list = {};
        }
        if (Object.keys(videoMeta).length > 0) {
          merged.videos = videoMeta as NonNullable<RawCarouselSlot['videos']>;
        }
      }
    }
    if (
      primaryHasExplicitEmptyVideoList &&
      hasOwnSafe(primary, 'video_list') &&
      isPlainObject(pVideoListRaw)
    ) {
      merged.video_list = {};
    }
  } else if (isPlainObject(pVideos) || isPlainObject(sVideos)) {
    const videoMeta = mergeRecordFields(
      pVideos as Record<string, unknown> | null | undefined,
      sVideos as Record<string, unknown> | null | undefined,
    );
    if (videoMeta) {
      merged.videos = videoMeta as NonNullable<RawCarouselSlot['videos']>;
    }
  }

  return merged;
}

function hasGenuineOrigInImages(images: unknown): boolean {
  try {
    if (!isPlainObject(images)) {
      return false;
    }
    for (const key of ['orig', 'originals'] as const) {
      const variant = images[key];
      if (isPlainObject(variant)) {
        const url = nonEmptyString(variant.url);
        if (url && isAllowedOriginalFetchUrl(url)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function hasGenuineOrDerivablePageImage(images: unknown): boolean {
  try {
    if (!isPlainObject(images)) {
      return false;
    }
    const info = buildImageCandidatesFromMap(images as RawPinData['images']);
    return (
      info.candidateUrls.length > 0 ||
      (info.origUrl !== undefined && isAllowedOriginalFetchUrl(info.origUrl))
    );
  } catch {
    return false;
  }
}

function hasValidPinimgVideoList(raw: unknown): boolean {
  const list = extractNonEmptyVideoList(raw);
  if (!list) {
    return false;
  }
  return Object.keys(filterPinimgVideoList(list).filtered).length > 0;
}

function hasExplicitEmptyVideoList(obj: unknown): boolean {
  try {
    if (!isPlainObject(obj) || !hasOwn(obj, 'video_list')) {
      return false;
    }
    const vl = obj.video_list;
    return isPlainObject(vl) && extractNonEmptyVideoList(vl) === undefined;
  } catch {
    return false;
  }
}

function scoreCarouselSlots(slots: readonly RawCarouselSlot[]): number {
  let score = 0;
  for (const slot of slots) {
    try {
      if (
        hasGenuineOrigInImages(getSafeProp(slot, 'images')) ||
        hasValidPinimgVideoList(getSafeProp(slot, 'video_list')) ||
        hasValidPinimgVideoList(getSafeProp(getSafeProp(slot, 'videos'), 'video_list'))
      ) {
        score += 1;
      }
    } catch {
      // Ignore hostile getters when scoring carousel slots.
    }
  }
  return score;
}

function sanitizeCarouselData(
  carousel: RawCarouselData | null | undefined,
): RawCarouselData | undefined {
  if (!isPlainObject(carousel)) {
    return undefined;
  }
  const meta = (mergeRecordFields(carousel as Record<string, unknown>, undefined) ?? {}) as Record<
    string,
    unknown
  >;
  delete meta.carousel_slots;
  delete meta.slots;
  delete meta.items;
  const slots = getCarouselSlots(carousel);
  if (slots.length > 0) {
    const targetKey = getCarouselArrayKey(carousel);
    return {
      ...(meta as RawCarouselData),
      [targetKey]: slots.map((slot) => mergeCarouselSlot(slot, {})),
    };
  }
  return meta as RawCarouselData;
}

function mergeCarouselData(
  primary: RawCarouselData | null | undefined,
  secondary: RawCarouselData | null | undefined,
  preferPrimaryOnShorter = false,
): RawCarouselData | undefined {
  const pSlots = getCarouselSlots(primary);
  const sSlots = getCarouselSlots(secondary);
  if (pSlots.length > 0 && pSlots.length === sSlots.length) {
    const rawMeta = (mergeRecordFields(
      primary as Record<string, unknown> | null | undefined,
      secondary as Record<string, unknown> | null | undefined,
    ) ?? {}) as Record<string, unknown>;
    delete rawMeta.carousel_slots;
    delete rawMeta.slots;
    delete rawMeta.items;
    const targetKey = getCarouselArrayKey(primary);
    const mergedSlots = pSlots.map((pSlot, idx) => {
      const sSlot = sSlots[idx];
      return sSlot
        ? mergeCarouselSlot(pSlot, sSlot, preferPrimaryOnShorter)
        : mergeCarouselSlot(pSlot, {}, preferPrimaryOnShorter);
    });
    return {
      ...(rawMeta as RawCarouselData),
      [targetKey]: mergedSlots,
    };
  }
  if (pSlots.length > 0 || sSlots.length > 0) {
    if (preferPrimaryOnShorter && pSlots.length > 0 && scoreCarouselSlots(pSlots) > 0) {
      return sanitizeCarouselData(primary);
    }
    return sanitizeCarouselData(pSlots.length > sSlots.length ? primary : secondary);
  }
  if (primary !== undefined && primary !== null) {
    return sanitizeCarouselData(primary);
  }
  if (secondary !== undefined && secondary !== null) {
    return sanitizeCarouselData(secondary);
  }
  return undefined;
}

function mergeVideoContainerField(
  primary:
    | { video_list?: Record<string, RawVideoEntry | undefined> | null; [key: string]: unknown }
    | null
    | undefined,
  secondary:
    | { video_list?: Record<string, RawVideoEntry | undefined> | null; [key: string]: unknown }
    | null
    | undefined,
  skipSecondaryVideoList = false,
): Record<string, unknown> | undefined {
  if (!isPlainObject(primary) && !isPlainObject(secondary)) {
    return undefined;
  }
  const meta: Record<string, unknown> = mergeRecordFields(primary, secondary) ?? {};
  const pVideoList = asVideoList(getSafeProp(primary, 'video_list'));
  const sVideoList = asVideoList(getSafeProp(secondary, 'video_list'));
  const mergedList = skipSecondaryVideoList
    ? mergeVideoListMaps([pVideoList])
    : mergeVideoListMaps([pVideoList, sVideoList]);
  if (mergedList) {
    meta.video_list = mergedList;
  } else if (skipSecondaryVideoList && hasExplicitEmptyVideoList(primary)) {
    meta.video_list = {};
  } else if (skipSecondaryVideoList && !isPlainObject(pVideoList)) {
    delete meta.video_list;
  }
  return meta;
}

function mergeImageContainerField(
  primary:
    | { images?: Record<string, RawImageVariant | undefined> | null; [key: string]: unknown }
    | null
    | undefined,
  secondary:
    | { images?: Record<string, RawImageVariant | undefined> | null; [key: string]: unknown }
    | null
    | undefined,
): Record<string, unknown> | undefined {
  if (!isPlainObject(primary) && !isPlainObject(secondary)) {
    return undefined;
  }
  const meta: Record<string, unknown> = mergeRecordFields(primary, secondary) ?? {};
  const mergedImages = mergeImagesMap(
    getSafeProp(primary, 'images') as RawPinData['images'],
    getSafeProp(secondary, 'images') as RawPinData['images'],
  );
  if (mergedImages) {
    meta.images = mergedImages;
  }
  return meta;
}

function mergeStoryBlock(
  primary: RawStoryBlock,
  secondary: RawStoryBlock,
  preferPrimary = false,
): RawStoryBlock {
  const merged = (mergeRecordFields(
    primary as Record<string, unknown>,
    secondary as Record<string, unknown>,
  ) ?? {}) as RawStoryBlock;

  const images = mergeImagesMap(
    getSafeProp(primary, 'images') as RawPinData['images'],
    getSafeProp(secondary, 'images') as RawPinData['images'],
  );
  if (images) {
    merged.images = images;
  }
  const image = mergeImageContainerField(
    getSafeProp(primary, 'image') as
      | { images?: Record<string, RawImageVariant | undefined> | null; [key: string]: unknown }
      | null
      | undefined,
    getSafeProp(secondary, 'image') as
      | { images?: Record<string, RawImageVariant | undefined> | null; [key: string]: unknown }
      | null
      | undefined,
  );
  if (image) {
    merged.image = image as RawStoryBlock['image'];
  }

  const pImages = getSafeProp(primary, 'images');
  const pImage = getSafeProp(primary, 'image');
  const pVideo = getSafeProp(primary, 'video');
  const sVideo = getSafeProp(secondary, 'video');
  const pVideos = getSafeProp(primary, 'videos');
  const sVideos = getSafeProp(secondary, 'videos');
  const pVideoList = asVideoList(getSafeProp(primary, 'video_list'));
  const sVideoList = asVideoList(getSafeProp(secondary, 'video_list'));

  const primaryHasExplicitEmptyVideoList =
    hasExplicitEmptyVideoList(primary) ||
    (hasOwnSafe(primary, 'video') && hasExplicitEmptyVideoList(pVideo)) ||
    (hasOwnSafe(primary, 'videos') && hasExplicitEmptyVideoList(pVideos));
  let primaryHasValidBlockVideo = false;
  let primaryHasNonEmptyBlockVideo = false;
  if (preferPrimary) {
    try {
      primaryHasValidBlockVideo =
        hasValidPinimgVideoList(getSafeProp(pVideo, 'video_list')) ||
        hasValidPinimgVideoList(getSafeProp(pVideos, 'video_list')) ||
        hasValidPinimgVideoList(pVideoList);
      primaryHasNonEmptyBlockVideo =
        extractNonEmptyVideoList(getSafeProp(pVideo, 'video_list')) !== undefined ||
        extractNonEmptyVideoList(getSafeProp(pVideos, 'video_list')) !== undefined ||
        extractNonEmptyVideoList(pVideoList) !== undefined;
    } catch {
      primaryHasValidBlockVideo = false;
      primaryHasNonEmptyBlockVideo = false;
    }
  }
  const primaryHasDerivableBlockImage =
    preferPrimary &&
    primaryHasNonEmptyBlockVideo &&
    !primaryHasValidBlockVideo &&
    (hasGenuineOrDerivablePageImage(pImages) ||
      hasGenuineOrDerivablePageImage(getSafeProp(pImage, 'images')));
  const dropInvalidPrimaryBlockVideo =
    preferPrimary &&
    primaryHasDerivableBlockImage &&
    !primaryHasValidBlockVideo &&
    primaryHasNonEmptyBlockVideo;
  const suppressSecondaryVideoList =
    preferPrimary && (primaryHasExplicitEmptyVideoList || dropInvalidPrimaryBlockVideo);

  if (dropInvalidPrimaryBlockVideo) {
    delete merged.video;
    delete merged.videos;
    delete merged.video_list;
  } else {
    const video = mergeVideoContainerField(
      pVideo as
        | { video_list?: Record<string, RawVideoEntry | undefined> | null; [key: string]: unknown }
        | null
        | undefined,
      suppressSecondaryVideoList
        ? undefined
        : (sVideo as
            | {
                video_list?: Record<string, RawVideoEntry | undefined> | null;
                [key: string]: unknown;
              }
            | null
            | undefined),
      suppressSecondaryVideoList,
    );
    if (video) {
      merged.video = video as RawStoryBlock['video'];
    } else if (suppressSecondaryVideoList) {
      delete merged.video;
    }
    const videos = mergeVideoContainerField(
      pVideos as
        | { video_list?: Record<string, RawVideoEntry | undefined> | null; [key: string]: unknown }
        | null
        | undefined,
      suppressSecondaryVideoList
        ? undefined
        : (sVideos as
            | {
                video_list?: Record<string, RawVideoEntry | undefined> | null;
                [key: string]: unknown;
              }
            | null
            | undefined),
      suppressSecondaryVideoList,
    );
    if (videos) {
      merged.videos = videos as RawStoryBlock['videos'];
    } else if (suppressSecondaryVideoList) {
      delete merged.videos;
    }
    const directVideoList = suppressSecondaryVideoList
      ? mergeVideoListMaps([pVideoList])
      : mergeVideoListMaps([pVideoList, sVideoList]);
    if (directVideoList) {
      merged.video_list = directVideoList;
    } else if (suppressSecondaryVideoList) {
      if (hasExplicitEmptyVideoList(primary)) {
        merged.video_list = {};
      } else {
        delete merged.video_list;
      }
    }
  }
  return merged;
}

function scoreStoryBlocks(blocks: readonly RawStoryBlock[]): number {
  let score = 0;
  for (const block of blocks) {
    try {
      if (!isPlainObject(block)) {
        continue;
      }
      if (
        hasGenuineOrigInImages(getSafeProp(block, 'images')) ||
        hasGenuineOrigInImages(getSafeProp(getSafeProp(block, 'image'), 'images')) ||
        hasValidPinimgVideoList(getBlockVideoList(block))
      ) {
        score += 1;
      }
    } catch {
      // Ignore hostile getters when scoring story blocks.
    }
  }
  return score;
}

function mergeStoryPage(
  primary: RawStoryPage,
  secondary: RawStoryPage,
  preferPrimary = false,
): RawStoryPage {
  const merged = (mergeRecordFields(
    primary as Record<string, unknown>,
    secondary as Record<string, unknown>,
  ) ?? {}) as RawStoryPage;

  const pImages = getSafeProp(primary, 'images');
  const sImages = getSafeProp(secondary, 'images');
  const pImage = getSafeProp(primary, 'image');
  const sImage = getSafeProp(secondary, 'image');
  const pVideo = getSafeProp(primary, 'video');
  const sVideo = getSafeProp(secondary, 'video');
  const pVideos = getSafeProp(primary, 'videos');
  const sVideos = getSafeProp(secondary, 'videos');
  const pVideoList = asVideoList(getSafeProp(primary, 'video_list'));
  const sVideoList = asVideoList(getSafeProp(secondary, 'video_list'));

  let pBlocks: RawStoryBlock[] = [];
  try {
    const pBlocksRaw = getSafeProp(primary, 'blocks');
    pBlocks = Array.isArray(pBlocksRaw)
      ? pBlocksRaw.filter((b): b is RawStoryBlock => isPlainObject(b))
      : [];
  } catch {
    pBlocks = [];
  }
  let sBlocks: RawStoryBlock[] = [];
  try {
    const sBlocksRaw = getSafeProp(secondary, 'blocks');
    sBlocks = Array.isArray(sBlocksRaw)
      ? sBlocksRaw.filter((b): b is RawStoryBlock => isPlainObject(b))
      : [];
  } catch {
    sBlocks = [];
  }

  let primaryHasValidPageVideo = false;
  try {
    primaryHasValidPageVideo =
      hasValidPinimgVideoList(getSafeProp(pVideo, 'video_list')) ||
      hasValidPinimgVideoList(getSafeProp(pVideos, 'video_list')) ||
      hasValidPinimgVideoList(pVideoList);
  } catch {
    primaryHasValidPageVideo = false;
  }
  const primaryHasUsableBlocks = pBlocks.length > 0 && scoreStoryBlocks(pBlocks) > 0;
  let primaryHasGenuinePageImage = false;
  try {
    primaryHasGenuinePageImage =
      hasGenuineOrigInImages(pImages) || hasGenuineOrigInImages(getSafeProp(pImage, 'images'));
  } catch {
    primaryHasGenuinePageImage = false;
  }
  let primaryHasNonEmptyPageVideo = false;
  try {
    primaryHasNonEmptyPageVideo =
      extractNonEmptyVideoList(getSafeProp(pVideo, 'video_list')) !== undefined ||
      extractNonEmptyVideoList(getSafeProp(pVideos, 'video_list')) !== undefined ||
      extractNonEmptyVideoList(pVideoList) !== undefined;
  } catch {
    primaryHasNonEmptyPageVideo = false;
  }
  const primaryHasExplicitEmptyPageVideo =
    hasExplicitEmptyVideoList(primary) ||
    (hasOwnSafe(primary, 'video') && hasExplicitEmptyVideoList(pVideo)) ||
    (hasOwnSafe(primary, 'videos') && hasExplicitEmptyVideoList(pVideos));
  let primaryHasDerivablePageImage = primaryHasGenuinePageImage;
  if (
    !primaryHasDerivablePageImage &&
    preferPrimary &&
    (primaryHasNonEmptyPageVideo || primaryHasExplicitEmptyPageVideo)
  ) {
    try {
      primaryHasDerivablePageImage =
        hasGenuineOrDerivablePageImage(pImages) ||
        hasGenuineOrDerivablePageImage(getSafeProp(pImage, 'images'));
    } catch {
      primaryHasDerivablePageImage = false;
    }
  }
  const dropInvalidPrimaryPageVideo =
    preferPrimary &&
    primaryHasDerivablePageImage &&
    !primaryHasValidPageVideo &&
    primaryHasNonEmptyPageVideo;
  const suppressSecondaryPageVideo =
    preferPrimary &&
    primaryHasDerivablePageImage &&
    !primaryHasValidPageVideo &&
    primaryHasExplicitEmptyPageVideo;
  const primaryHasUsableMedia =
    primaryHasValidPageVideo || primaryHasUsableBlocks || primaryHasGenuinePageImage;

  if (preferPrimary && primaryHasUsableMedia) {
    // Primary owns all media fields of this page so stale cached media can never shadow fresh API data.
    const sanitizedImages = mergeImagesMap(pImages as RawPinData['images'], undefined);
    if (sanitizedImages) {
      merged.images = sanitizedImages;
    } else {
      delete merged.images;
    }
    const sanitizedImage = mergeImageContainerField(
      pImage as
        | { images?: Record<string, RawImageVariant | undefined> | null; [key: string]: unknown }
        | null
        | undefined,
      undefined,
    );
    if (sanitizedImage) {
      merged.image = sanitizedImage as RawStoryPage['image'];
    } else {
      delete merged.image;
    }
    if (dropInvalidPrimaryPageVideo) {
      delete merged.video;
      delete merged.videos;
      delete merged.video_list;
    } else {
      const sanitizedVideo = mergeVideoContainerField(
        pVideo as
          | {
              video_list?: Record<string, RawVideoEntry | undefined> | null;
              [key: string]: unknown;
            }
          | null
          | undefined,
        undefined,
        true,
      );
      if (sanitizedVideo) {
        merged.video = sanitizedVideo as RawStoryPage['video'];
      } else {
        delete merged.video;
      }
      const sanitizedVideos = mergeVideoContainerField(
        pVideos as
          | {
              video_list?: Record<string, RawVideoEntry | undefined> | null;
              [key: string]: unknown;
            }
          | null
          | undefined,
        undefined,
        true,
      );
      if (sanitizedVideos) {
        merged.videos = sanitizedVideos as RawStoryPage['videos'];
      } else {
        delete merged.videos;
      }
      const sanitizedVideoList = mergeVideoListMaps([pVideoList]);
      if (sanitizedVideoList) {
        merged.video_list = sanitizedVideoList;
      } else if (hasExplicitEmptyVideoList(primary)) {
        merged.video_list = {};
      } else {
        delete merged.video_list;
      }
    }
    if (pBlocks.length > 0) {
      merged.blocks = pBlocks.map((b) => mergeStoryBlock(b, {}, true));
    } else {
      delete merged.blocks;
    }
    return merged;
  }

  const images = mergeImagesMap(pImages as RawPinData['images'], sImages as RawPinData['images']);
  if (images) {
    merged.images = images;
  }
  const image = mergeImageContainerField(
    pImage as
      | { images?: Record<string, RawImageVariant | undefined> | null; [key: string]: unknown }
      | null
      | undefined,
    sImage as
      | { images?: Record<string, RawImageVariant | undefined> | null; [key: string]: unknown }
      | null
      | undefined,
  );
  if (image) {
    merged.image = image as RawStoryPage['image'];
  }
  if (dropInvalidPrimaryPageVideo) {
    delete merged.video;
    delete merged.videos;
    delete merged.video_list;
  } else {
    const video = mergeVideoContainerField(
      pVideo as
        | { video_list?: Record<string, RawVideoEntry | undefined> | null; [key: string]: unknown }
        | null
        | undefined,
      suppressSecondaryPageVideo
        ? undefined
        : (sVideo as
            | {
                video_list?: Record<string, RawVideoEntry | undefined> | null;
                [key: string]: unknown;
              }
            | null
            | undefined),
      suppressSecondaryPageVideo,
    );
    if (video) {
      merged.video = video as RawStoryPage['video'];
    } else if (suppressSecondaryPageVideo) {
      delete merged.video;
    }
    const videos = mergeVideoContainerField(
      pVideos as
        | { video_list?: Record<string, RawVideoEntry | undefined> | null; [key: string]: unknown }
        | null
        | undefined,
      suppressSecondaryPageVideo
        ? undefined
        : (sVideos as
            | {
                video_list?: Record<string, RawVideoEntry | undefined> | null;
                [key: string]: unknown;
              }
            | null
            | undefined),
      suppressSecondaryPageVideo,
    );
    if (videos) {
      merged.videos = videos as RawStoryPage['videos'];
    } else if (suppressSecondaryPageVideo) {
      delete merged.videos;
    }
    const directVideoList = suppressSecondaryPageVideo
      ? mergeVideoListMaps([pVideoList])
      : mergeVideoListMaps([pVideoList, sVideoList]);
    if (directVideoList) {
      merged.video_list = directVideoList;
    } else if (suppressSecondaryPageVideo) {
      if (hasExplicitEmptyVideoList(primary)) {
        merged.video_list = {};
      } else {
        delete merged.video_list;
      }
    }
  }

  const suppressInheritedBlocks =
    primaryHasValidPageVideo || dropInvalidPrimaryPageVideo || suppressSecondaryPageVideo;
  if (pBlocks.length > 0 && pBlocks.length === sBlocks.length && !suppressInheritedBlocks) {
    merged.blocks = pBlocks.map((pb, idx) => {
      const sb = sBlocks[idx];
      return sb ? mergeStoryBlock(pb, sb, preferPrimary) : mergeStoryBlock(pb, {}, preferPrimary);
    });
  } else if (sBlocks.length > pBlocks.length && !suppressInheritedBlocks) {
    merged.blocks = sBlocks.map((sb) => mergeStoryBlock(sb, {}, false));
  } else if (pBlocks.length > 0) {
    merged.blocks = pBlocks.map((pb) => mergeStoryBlock(pb, {}, preferPrimary));
  } else if (suppressInheritedBlocks) {
    delete merged.blocks;
  }

  return merged;
}

function scoreStoryPages(pages: readonly RawStoryPage[]): number {
  let score = 0;
  for (const page of pages) {
    try {
      let pageHasMedia =
        hasGenuineOrigInImages(getSafeProp(page, 'images')) ||
        hasGenuineOrigInImages(getSafeProp(getSafeProp(page, 'image'), 'images')) ||
        hasValidPinimgVideoList(getSafeProp(page, 'video_list')) ||
        hasValidPinimgVideoList(getSafeProp(getSafeProp(page, 'video'), 'video_list')) ||
        hasValidPinimgVideoList(getSafeProp(getSafeProp(page, 'videos'), 'video_list'));
      const blocks = getSafeProp(page, 'blocks');
      if (!pageHasMedia && Array.isArray(blocks)) {
        pageHasMedia = scoreStoryBlocks(blocks as readonly RawStoryBlock[]) > 0;
      }
      if (pageHasMedia) {
        score += 1;
      }
    } catch {
      // Ignore hostile getters when scoring story pages.
    }
  }
  return score;
}

function sanitizeStoryPinData(
  storyData: RawStoryPinData | null | undefined,
  preferPrimary = false,
): RawStoryPinData | undefined {
  if (!isPlainObject(storyData)) {
    return undefined;
  }
  const meta = (mergeRecordFields(storyData as Record<string, unknown>, undefined) ??
    {}) as RawStoryPinData;
  const pages = getStoryPages(storyData);
  if (pages.length > 0) {
    return {
      ...meta,
      pages: pages.map((page) => mergeStoryPage(page, {}, preferPrimary)),
    };
  }
  return meta;
}

function mergeStoryPinData(
  primary: RawStoryPinData | null | undefined,
  secondary: RawStoryPinData | null | undefined,
  preferPrimaryOnShorter = false,
): RawStoryPinData | undefined {
  const pPages = getStoryPages(primary);
  const sPages = getStoryPages(secondary);
  if (pPages.length > 0 && pPages.length === sPages.length) {
    const meta = (mergeRecordFields(
      primary as Record<string, unknown> | null | undefined,
      secondary as Record<string, unknown> | null | undefined,
    ) ?? {}) as RawStoryPinData;
    const mergedPages = pPages.map((pp, idx) => {
      const sp = sPages[idx];
      return sp
        ? mergeStoryPage(pp, sp, preferPrimaryOnShorter)
        : mergeStoryPage(pp, {}, preferPrimaryOnShorter);
    });
    return {
      ...meta,
      pages: mergedPages,
    };
  }
  if (pPages.length > 0 || sPages.length > 0) {
    if (preferPrimaryOnShorter && pPages.length > 0 && scoreStoryPages(pPages) > 0) {
      return sanitizeStoryPinData(primary, true);
    }
    return pPages.length > sPages.length
      ? sanitizeStoryPinData(primary, preferPrimaryOnShorter)
      : sanitizeStoryPinData(secondary, false);
  }
  if (primary !== undefined && primary !== null) {
    return sanitizeStoryPinData(primary, preferPrimaryOnShorter);
  }
  if (secondary !== undefined && secondary !== null) {
    return sanitizeStoryPinData(secondary, false);
  }
  return undefined;
}

export interface MergeRawPinDataOptions {
  /** Prefer a shorter non-empty primary carousel/story when it contains usable media (e.g. fresh API). */
  preferPrimaryOnShorter?: boolean;
}

/**
 * Non-mutating field-level merge of two RawPinData records.
 * Keeps richer media structures, prefers numeric Pin IDs over obfuscated IDs,
 * and strips forbidden prototype keys.
 */
export function mergeRawPinData(
  primary: RawPinData,
  secondary: RawPinData,
  options?: MergeRawPinDataOptions,
): RawPinData {
  const preferPrimaryOnShorter = Boolean(options?.preferPrimaryOnShorter);
  const merged: RawPinData = {};

  let secondaryKeys: string[] = [];
  try {
    secondaryKeys = Object.keys(secondary);
  } catch {
    secondaryKeys = [];
  }
  for (const key of secondaryKeys) {
    if (FORBIDDEN_KEYS.has(key) || RESERVED_SPECIAL_MERGE_KEYS.has(key)) {
      continue;
    }
    const val = getSafeProp(secondary, key);
    if (val !== undefined && val !== null) {
      merged[key] = val;
    }
  }
  let primaryKeys: string[] = [];
  try {
    primaryKeys = Object.keys(primary);
  } catch {
    primaryKeys = [];
  }
  for (const key of primaryKeys) {
    if (FORBIDDEN_KEYS.has(key) || RESERVED_SPECIAL_MERGE_KEYS.has(key)) {
      continue;
    }
    const val = getSafeProp(primary, key);
    if (val !== undefined && val !== null) {
      merged[key] = val;
    }
  }

  const pId = resolvePinId(primary);
  const sId = resolvePinId(secondary);
  const pRawId = getSafeProp(primary, 'id');
  const sRawId = getSafeProp(secondary, 'id');
  if (pId && NUMERIC_ID_RE.test(pId)) {
    merged.id = pId;
  } else if (sId && NUMERIC_ID_RE.test(sId)) {
    merged.id = sId;
  } else if (pId) {
    merged.id = pId;
  } else if (sId) {
    merged.id = sId;
  } else if (pRawId !== undefined && pRawId !== null) {
    merged.id = pRawId as RawPinData['id'];
  } else if (sRawId !== undefined && sRawId !== null) {
    merged.id = sRawId as RawPinData['id'];
  }

  for (const key of SCALAR_PIN_KEYS) {
    const pVal = getSafeProp(primary, key);
    const sVal = getSafeProp(secondary, key);
    if (typeof pVal === 'string') {
      if (pVal.trim().length > 0) {
        merged[key] = pVal;
      } else if (sVal !== undefined && sVal !== null) {
        merged[key] = sVal;
      }
    } else if (pVal !== undefined && pVal !== null) {
      merged[key] = pVal;
    } else if (sVal !== undefined && sVal !== null) {
      merged[key] = sVal;
    }
  }

  const board = mergeBoard(
    getSafeProp(primary, 'board') as RawPinData['board'],
    getSafeProp(secondary, 'board') as RawPinData['board'],
  );
  if (board) {
    merged.board = board;
  }

  const pinner = mergeRecordFields(
    getSafeProp(primary, 'pinner') as Record<string, unknown> | null | undefined,
    getSafeProp(secondary, 'pinner') as Record<string, unknown> | null | undefined,
  );
  if (pinner) {
    merged.pinner = pinner as RawUserRef;
  }

  const nativeCreator = mergeRecordFields(
    getSafeProp(primary, 'native_creator') as Record<string, unknown> | null | undefined,
    getSafeProp(secondary, 'native_creator') as Record<string, unknown> | null | undefined,
  );
  if (nativeCreator) {
    merged.native_creator = nativeCreator as RawUserRef;
  }

  const embed = mergeRecordFields(
    getSafeProp(primary, 'embed') as Record<string, unknown> | null | undefined,
    getSafeProp(secondary, 'embed') as Record<string, unknown> | null | undefined,
  );
  if (embed) {
    merged.embed = embed as RawEmbedData;
  }

  const pImages = getSafeProp(primary, 'images');
  const images = mergeImagesMap(
    pImages as RawPinData['images'],
    getSafeProp(secondary, 'images') as RawPinData['images'],
  );
  if (images) {
    merged.images = images;
  }

  const pVideos = getSafeProp(primary, 'videos');
  const sVideos = getSafeProp(secondary, 'videos');
  const pVideoListRaw = getSafeProp(primary, 'video_list');
  const sVideoListRaw = getSafeProp(secondary, 'video_list');
  const pVideosList = asVideoList(getSafeProp(pVideos, 'video_list'));
  const sVideosList = asVideoList(getSafeProp(sVideos, 'video_list'));
  const pVideoList = asVideoList(pVideoListRaw);
  const sVideoList = asVideoList(sVideoListRaw);

  const primaryHasExplicitEmptyVideoList =
    (hasOwnSafe(primary, 'video_list') &&
      isPlainObject(pVideoListRaw) &&
      extractNonEmptyVideoList(pVideoListRaw) === undefined) ||
    (hasOwnSafe(primary, 'videos') && hasExplicitEmptyVideoList(pVideos));
  const primaryHasNonEmptyVideoList =
    extractNonEmptyVideoList(pVideosList) !== undefined ||
    extractNonEmptyVideoList(pVideoList) !== undefined;
  const primaryHasValidVideoList =
    hasValidPinimgVideoList(pVideosList) || hasValidPinimgVideoList(pVideoList);
  const primaryHasInvalidOnlyVideoWithGenuineImage =
    (hasOwnSafe(primary, 'videos') || hasOwnSafe(primary, 'video_list')) &&
    primaryHasNonEmptyVideoList &&
    !primaryHasValidVideoList &&
    hasGenuineOrDerivablePageImage(pImages);
  const suppressSecondaryTopVideo =
    preferPrimaryOnShorter &&
    (primaryHasExplicitEmptyVideoList ||
      primaryHasInvalidOnlyVideoWithGenuineImage ||
      primaryHasValidVideoList);

  const mergedVideoList = suppressSecondaryTopVideo
    ? primaryHasValidVideoList
      ? mergeVideoListMaps([pVideosList, pVideoList])
      : undefined
    : mergeVideoListMaps([pVideosList, pVideoList, sVideosList, sVideoList]);
  if (mergedVideoList) {
    const videoMeta = mergeRecordFields(
      pVideos as Record<string, unknown> | null | undefined,
      suppressSecondaryTopVideo
        ? undefined
        : (sVideos as Record<string, unknown> | null | undefined),
    );
    merged.videos = {
      ...(videoMeta ?? {}),
      video_list: mergedVideoList,
    };
    if (
      isPlainObject(pVideoListRaw) ||
      (!suppressSecondaryTopVideo && isPlainObject(sVideoListRaw))
    ) {
      merged.video_list = mergedVideoList;
    }
  } else if (suppressSecondaryTopVideo) {
    if (isPlainObject(pVideos)) {
      const videoMeta = mergeRecordFields(pVideos, undefined);
      if (videoMeta) {
        if (primaryHasInvalidOnlyVideoWithGenuineImage) {
          delete videoMeta.video_list;
        } else if (hasOwnSafe(pVideos, 'video_list') && isPlainObject(pVideosList)) {
          videoMeta.video_list = {};
        }
        if (Object.keys(videoMeta).length > 0) {
          merged.videos = videoMeta as NonNullable<RawPinData['videos']>;
        }
      }
    }
    if (
      primaryHasExplicitEmptyVideoList &&
      hasOwnSafe(primary, 'video_list') &&
      isPlainObject(pVideoListRaw)
    ) {
      merged.video_list = {};
    }
  } else if (isPlainObject(pVideos) || isPlainObject(sVideos)) {
    const videoMeta = mergeRecordFields(
      pVideos as Record<string, unknown> | null | undefined,
      sVideos as Record<string, unknown> | null | undefined,
    );
    if (videoMeta) {
      merged.videos = videoMeta as NonNullable<RawPinData['videos']>;
    }
  }

  const carouselData = mergeCarouselData(
    getSafeProp(primary, 'carousel_data') as RawPinData['carousel_data'],
    getSafeProp(secondary, 'carousel_data') as RawPinData['carousel_data'],
    preferPrimaryOnShorter,
  );
  if (carouselData !== undefined) {
    merged.carousel_data = carouselData;
  }

  const storyData = mergeStoryPinData(
    getSafeProp(primary, 'story_pin_data') as RawPinData['story_pin_data'],
    getSafeProp(secondary, 'story_pin_data') as RawPinData['story_pin_data'],
    preferPrimaryOnShorter,
  );
  if (storyData !== undefined) {
    merged.story_pin_data = storyData;
  }

  return merged;
}

function extractNonEmptyVideoList(
  raw: unknown,
): Record<string, RawVideoEntry | undefined> | undefined {
  try {
    if (!isPlainObject(raw)) {
      return undefined;
    }
    const out: Record<string, RawVideoEntry | undefined> = {};
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      let entry: unknown;
      try {
        entry = raw[key];
      } catch {
        continue;
      }
      try {
        if (isPlainObject(entry) && nonEmptyString(entry.url) !== undefined) {
          out[key] = entry as RawVideoEntry;
        }
      } catch {
        continue;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function pickThumbnailUrl(
  images: Record<string, RawImageVariant | undefined> | null | undefined,
): string | undefined {
  if (!isPlainObject(images)) {
    return undefined;
  }
  for (const key of THUMBNAIL_KEY_ORDER) {
    const url = nonEmptyString(getSafeProp(getSafeProp(images, key), 'url'));
    if (url) {
      return url;
    }
  }
  let keys: string[];
  try {
    keys = Object.keys(images);
  } catch {
    return undefined;
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key) || !isIndexableImageVariant(key)) {
      continue;
    }
    const url = nonEmptyString(getSafeProp(getSafeProp(images, key), 'url'));
    if (url) {
      return url;
    }
  }
  return undefined;
}

function pushUniqueUrl(target: string[], seen: Set<string>, url: string): void {
  if (!seen.has(url) && isAllowedOriginalFetchUrl(url)) {
    seen.add(url);
    target.push(url);
  }
}

function buildImageCandidatesFromMap(
  images: Record<string, RawImageVariant | undefined> | null | undefined,
): {
  origUrl?: string;
  candidateUrls: string[];
  thumbnailUrl?: string;
  width?: number;
  height?: number;
} {
  const candidateUrls: string[] = [];
  const seen = new Set<string>();
  if (!isPlainObject(images)) {
    return { candidateUrls };
  }

  const origProp = getSafeProp(images, 'orig');
  const originalsProp = getSafeProp(images, 'originals');
  const origCandidates = [
    isPlainObject(origProp) ? (origProp as RawImageVariant) : undefined,
    isPlainObject(originalsProp) ? (originalsProp as RawImageVariant) : undefined,
  ];
  let origEntry: RawImageVariant | undefined;
  let origUrl: string | undefined;
  for (const candidate of origCandidates) {
    if (!candidate) {
      continue;
    }
    const candidateUrl = nonEmptyString(getSafeProp(candidate, 'url'));
    if (candidateUrl && isAllowedOriginalFetchUrl(candidateUrl)) {
      origEntry = candidate;
      origUrl = candidateUrl;
      break;
    }
  }
  if (!origUrl) {
    for (const candidate of origCandidates) {
      if (!candidate) {
        continue;
      }
      const candidateUrl = nonEmptyString(getSafeProp(candidate, 'url'));
      if (candidateUrl) {
        origEntry = candidate;
        origUrl = candidateUrl;
        break;
      }
    }
  }
  if (!origEntry) {
    origEntry = origCandidates[0] ?? origCandidates[1];
  }

  // Prefer verified images.orig.url first to handle mismatched PNG/JPG hashes (gallery-dl#8597).
  if (origUrl && isAllowedOriginalFetchUrl(origUrl)) {
    pushUniqueUrl(candidateUrls, seen, origUrl);
    for (const derived of deriveOriginalCandidates(origUrl)) {
      pushUniqueUrl(candidateUrls, seen, derived);
    }
  }

  for (const key of PREFERRED_SIZED_KEYS) {
    const variantUrl = nonEmptyString(getSafeProp(getSafeProp(images, key), 'url'));
    if (variantUrl) {
      for (const derived of deriveOriginalCandidates(variantUrl)) {
        pushUniqueUrl(candidateUrls, seen, derived);
      }
    }
  }

  let keys: string[];
  try {
    keys = Object.keys(images);
  } catch {
    keys = [];
  }
  for (const key of keys) {
    if (
      FORBIDDEN_KEYS.has(key) ||
      key === 'orig' ||
      key === 'originals' ||
      PREFERRED_SIZED_KEYS.includes(key) ||
      !PROPORTIONAL_WIDTH_VARIANT_RE.test(key)
    ) {
      continue;
    }
    const variantUrl = nonEmptyString(getSafeProp(getSafeProp(images, key), 'url'));
    if (variantUrl) {
      for (const derived of deriveOriginalCandidates(variantUrl)) {
        pushUniqueUrl(candidateUrls, seen, derived);
      }
    }
  }

  const width = toPositiveFinite(getSafeProp(origEntry, 'width'));
  const height = toPositiveFinite(getSafeProp(origEntry, 'height'));
  const thumbnailUrl = pickThumbnailUrl(images);

  const result: {
    origUrl?: string;
    candidateUrls: string[];
    thumbnailUrl?: string;
    width?: number;
    height?: number;
  } = { candidateUrls };
  if (origUrl !== undefined) {
    result.origUrl = origUrl;
  }
  if (thumbnailUrl !== undefined) {
    result.thumbnailUrl = thumbnailUrl;
  }
  if (width !== undefined) {
    result.width = width;
  }
  if (height !== undefined) {
    result.height = height;
  }
  return result;
}

function pickPreferredVideoList(
  candidates: readonly unknown[],
): Record<string, RawVideoEntry | undefined> | undefined {
  let firstNonEmpty: Record<string, RawVideoEntry | undefined> | undefined;
  for (const raw of candidates) {
    const candidate = extractNonEmptyVideoList(raw);
    if (!candidate) {
      continue;
    }
    if (hasValidPinimgVideoList(candidate)) {
      return candidate;
    }
    if (!firstNonEmpty) {
      firstNonEmpty = candidate;
    }
  }
  return firstNonEmpty;
}

function getBlockVideoList(
  block: RawStoryBlock,
): Record<string, RawVideoEntry | undefined> | undefined {
  return pickPreferredVideoList([
    getSafeProp(getSafeProp(block, 'video'), 'video_list'),
    getSafeProp(getSafeProp(block, 'videos'), 'video_list'),
    getSafeProp(block, 'video_list'),
  ]);
}

function isVideoStoryBlock(block: RawStoryBlock): boolean {
  return getBlockVideoList(block) !== undefined;
}

function isDeclaredVideoStoryBlock(block: RawStoryBlock): boolean {
  const rawType = getSafeProp(block, 'type');
  const typeStr = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (typeStr === 'video' || typeStr === 'story_pin_video_block') {
    return true;
  }
  const blockType = getSafeProp(block, 'block_type');
  return blockType === 3 || blockType === '3';
}

function hasAnyImageUrl(images: Record<string, RawImageVariant | undefined>): boolean {
  let keys: string[];
  try {
    keys = Object.keys(images);
  } catch {
    return false;
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    const variant = getSafeProp(images, key);
    if (isPlainObject(variant) && nonEmptyString(getSafeProp(variant, 'url')) !== undefined) {
      return true;
    }
  }
  return false;
}

function collectPosterIdentity(
  images: Record<string, RawImageVariant | undefined> | null | undefined,
  urls: Set<string>,
  hashes: Set<string>,
): void {
  if (!isPlainObject(images)) {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(images);
  } catch {
    return;
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    const url = nonEmptyString(getSafeProp(getSafeProp(images, key), 'url'));
    if (!url) {
      continue;
    }
    urls.add(url);
    const hash = extractIndexableHashFromUrl(url);
    if (hash) {
      hashes.add(hash);
    }
  }
}

function getImagesFromStoryNode(node: {
  image?: { images?: Record<string, RawImageVariant | undefined> | null } | null;
  images?: Record<string, RawImageVariant | undefined> | null;
}): Record<string, RawImageVariant | undefined> | null | undefined {
  const nodeImage = getSafeProp(node, 'image');
  const nestedImages = getSafeProp(nodeImage, 'images');
  if (isPlainObject(nestedImages)) {
    return nestedImages as Record<string, RawImageVariant | undefined>;
  }
  const directImages = getSafeProp(node, 'images');
  if (isPlainObject(directImages)) {
    return directImages as Record<string, RawImageVariant | undefined>;
  }
  return undefined;
}

function matchesAnyPoster(
  images: Record<string, RawImageVariant | undefined>,
  posterUrls: ReadonlySet<string>,
  posterHashes: ReadonlySet<string>,
): boolean {
  let sawAny = false;
  let keys: string[];
  try {
    keys = Object.keys(images);
  } catch {
    return true;
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    const url = nonEmptyString(getSafeProp(getSafeProp(images, key), 'url'));
    if (!url) {
      continue;
    }
    sawAny = true;
    if (posterUrls.has(url)) {
      return true;
    }
    const hash = extractIndexableHashFromUrl(url);
    if (hash && posterHashes.has(hash)) {
      return true;
    }
  }
  return !sawAny;
}

function finalizeDescriptors(items: RawMediaDescriptor[]): RawMediaDescriptor[] {
  const total = items.length;
  for (let i = 0; i < total; i += 1) {
    const item = items[i];
    if (item) {
      item.mediaIndex = i;
      item.totalMedia = total;
    }
  }
  return items;
}

/**
 * Extracts ordered media descriptors from RawPinData across carousel, story, GIF,
 * video, and single-image branches while deduplicating video posters.
 */
export function extractMediaDescriptors(pin: RawPinData): RawMediaDescriptor[] {
  const descriptors: RawMediaDescriptor[] = [];

  // 1. Carousel branch
  const slots = getCarouselSlots(getSafeProp(pin, 'carousel_data') as RawPinData['carousel_data']);
  if (slots.length > 0) {
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (!slot) {
        continue;
      }
      const imgInfo = buildImageCandidatesFromMap(
        getSafeProp(slot, 'images') as RawCarouselSlot['images'],
      );
      const slotVideoList = pickPreferredVideoList([
        getSafeProp(slot, 'video_list'),
        getSafeProp(getSafeProp(slot, 'videos'), 'video_list'),
      ]);

      const origIsGif =
        imgInfo.origUrl !== undefined &&
        isAllowedOriginalFetchUrl(imgInfo.origUrl) &&
        parsePinimgUrl(imgInfo.origUrl)?.ext === 'gif';
      const slotIsGif = getSafeProp(slot, 'is_gif') === true;
      if (slotVideoList && !origIsGif) {
        descriptors.push({
          kind: 'video',
          mediaIndex: i,
          totalMedia: slots.length,
          mediaKey: `carousel:${i}`,
          sourceHint: 'video',
          videoList: slotVideoList,
          ...(slotIsGif ? { isGifVideo: true } : {}),
        });
      } else {
        descriptors.push({
          kind: 'image',
          mediaIndex: i,
          totalMedia: slots.length,
          mediaKey: `carousel:${i}`,
          sourceHint: 'carousel',
          ...(imgInfo.origUrl !== undefined ? { origUrl: imgInfo.origUrl } : {}),
          candidateUrls: imgInfo.candidateUrls,
          ...(imgInfo.thumbnailUrl !== undefined ? { thumbnailUrl: imgInfo.thumbnailUrl } : {}),
          ...(imgInfo.width !== undefined ? { width: imgInfo.width } : {}),
          ...(imgInfo.height !== undefined ? { height: imgInfo.height } : {}),
          ...(slotIsGif || origIsGif ? { isGifHint: true } : {}),
          ...(slotVideoList && origIsGif ? { fallbackVideoList: slotVideoList } : {}),
        });
      }
    }
    return finalizeDescriptors(descriptors);
  }

  // 2. Story / Idea Pin branch
  const pages = getStoryPages(getSafeProp(pin, 'story_pin_data') as RawPinData['story_pin_data']);
  if (pages.length > 0) {
    for (let pageIdx = 0; pageIdx < pages.length; pageIdx += 1) {
      const page = pages[pageIdx];
      if (!page) {
        continue;
      }
      const beforeCount = descriptors.length;
      const pagePosterUrls = new Set<string>();
      const pagePosterHashes = new Set<string>();
      const pageEmittedHashes = new Set<string>();
      const pageEmittedUrls = new Set<string>();

      const pageVideoList = pickPreferredVideoList([
        getSafeProp(getSafeProp(page, 'video'), 'video_list'),
        getSafeProp(getSafeProp(page, 'videos'), 'video_list'),
        getSafeProp(page, 'video_list'),
      ]);

      let pageEmittedVideo = false;
      let pageHasRealVideoBlock = false;
      const pageBlocksRaw = getSafeProp(page, 'blocks');
      let pageBlocks: RawStoryBlock[] = [];
      if (Array.isArray(pageBlocksRaw)) {
        try {
          pageBlocks = pageBlocksRaw.filter((b): b is RawStoryBlock => isPlainObject(b));
        } catch {
          pageBlocks = [];
        }
      }
      if (pageBlocks.length > 0) {
        // Pass 1: collect poster URLs/hashes from video blocks to avoid duplicate poster saves.
        for (const block of pageBlocks) {
          if (!isPlainObject(block)) {
            continue;
          }
          const isRealVideo = isVideoStoryBlock(block);
          if (isRealVideo) {
            pageHasRealVideoBlock = true;
          }
          const isEmptyDeclaredVideo = !isRealVideo && isDeclaredVideoStoryBlock(block);
          if (!isRealVideo && !(isEmptyDeclaredVideo && pageVideoList)) {
            continue;
          }
          const blockVideoList = getBlockVideoList(block);
          if (blockVideoList) {
            let blockVideoKeys: string[];
            try {
              blockVideoKeys = Object.keys(blockVideoList);
            } catch {
              blockVideoKeys = [];
            }
            for (const key of blockVideoKeys) {
              const thumb = nonEmptyString(
                getSafeProp(getSafeProp(blockVideoList, key), 'thumbnail'),
              );
              if (thumb) {
                pagePosterUrls.add(thumb);
                const hash = extractIndexableHashFromUrl(thumb);
                if (hash) {
                  pagePosterHashes.add(hash);
                }
              }
            }
          }
          collectPosterIdentity(getImagesFromStoryNode(block), pagePosterUrls, pagePosterHashes);
        }

        // Pass 2: emit descriptors in original block order.
        for (let blockIdx = 0; blockIdx < pageBlocks.length; blockIdx += 1) {
          const block = pageBlocks[blockIdx];
          if (!isPlainObject(block)) {
            continue;
          }
          if (isVideoStoryBlock(block)) {
            const blockVideoList = getBlockVideoList(block);
            descriptors.push({
              kind: 'video',
              mediaIndex: 0,
              totalMedia: 0,
              mediaKey: `story:${pageIdx}:block:${blockIdx}`,
              sourceHint: 'story',
              videoList: blockVideoList ?? {},
            });
            pageEmittedVideo = true;
            continue;
          }
          if (isDeclaredVideoStoryBlock(block)) {
            // Do not let an empty video_list: {} block shadow a valid page.video.video_list.
            if (pageVideoList) {
              if (!pageHasRealVideoBlock && !pageEmittedVideo) {
                descriptors.push({
                  kind: 'video',
                  mediaIndex: 0,
                  totalMedia: 0,
                  mediaKey: `story:${pageIdx}:video`,
                  sourceHint: 'story',
                  videoList: pageVideoList,
                });
                pageEmittedVideo = true;
              }
              continue;
            }
            descriptors.push({
              kind: 'video',
              mediaIndex: 0,
              totalMedia: 0,
              mediaKey: `story:${pageIdx}:block:${blockIdx}`,
              sourceHint: 'story',
              videoList: {},
            });
            pageEmittedVideo = true;
            continue;
          }
          const blockImages = getImagesFromStoryNode(block);
          if (!blockImages) {
            continue;
          }
          if (
            matchesAnyPoster(blockImages, pagePosterUrls, pagePosterHashes) ||
            matchesAnyPoster(blockImages, pageEmittedUrls, pageEmittedHashes)
          ) {
            continue;
          }
          const imgInfo = buildImageCandidatesFromMap(blockImages);
          if (imgInfo.candidateUrls.length === 0 && !imgInfo.origUrl) {
            if (!hasAnyImageUrl(blockImages)) {
              continue;
            }
            // Emit a failing slot for /vwebp/-only blocks so partial stories never report complete.
          }
          collectPosterIdentity(blockImages, pageEmittedUrls, pageEmittedHashes);
          descriptors.push({
            kind: 'image',
            mediaIndex: 0,
            totalMedia: 0,
            mediaKey: `story:${pageIdx}:block:${blockIdx}`,
            sourceHint: 'story',
            ...(imgInfo.origUrl !== undefined ? { origUrl: imgInfo.origUrl } : {}),
            candidateUrls: imgInfo.candidateUrls,
            ...(imgInfo.thumbnailUrl !== undefined ? { thumbnailUrl: imgInfo.thumbnailUrl } : {}),
            ...(imgInfo.width !== undefined ? { width: imgInfo.width } : {}),
            ...(imgInfo.height !== undefined ? { height: imgInfo.height } : {}),
          });
        }
      }

      if (descriptors.length === beforeCount) {
        const pageImages = getImagesFromStoryNode(page);
        const pageImgInfo = pageImages ? buildImageCandidatesFromMap(pageImages) : undefined;
        const pageHasGenuineOrDerivableImage =
          pageImgInfo !== undefined &&
          (pageImgInfo.candidateUrls.length > 0 ||
            (pageImgInfo.origUrl !== undefined && isAllowedOriginalFetchUrl(pageImgInfo.origUrl)));
        const pageHasUsableVideo =
          pageVideoList !== undefined && hasValidPinimgVideoList(pageVideoList);

        if (
          pageVideoList &&
          !pageEmittedVideo &&
          (pageHasUsableVideo || !pageHasGenuineOrDerivableImage)
        ) {
          descriptors.push({
            kind: 'video',
            mediaIndex: 0,
            totalMedia: 0,
            mediaKey: `story:${pageIdx}:video`,
            sourceHint: 'story',
            videoList: pageVideoList,
          });
          pageEmittedVideo = true;
        } else if (
          pageImages &&
          pageImgInfo &&
          (pageImgInfo.candidateUrls.length > 0 ||
            pageImgInfo.origUrl ||
            hasAnyImageUrl(pageImages))
        ) {
          descriptors.push({
            kind: 'image',
            mediaIndex: 0,
            totalMedia: 0,
            mediaKey: `story:${pageIdx}:image`,
            sourceHint: 'story',
            ...(pageImgInfo.origUrl !== undefined ? { origUrl: pageImgInfo.origUrl } : {}),
            candidateUrls: pageImgInfo.candidateUrls,
            ...(pageImgInfo.thumbnailUrl !== undefined
              ? { thumbnailUrl: pageImgInfo.thumbnailUrl }
              : {}),
            ...(pageImgInfo.width !== undefined ? { width: pageImgInfo.width } : {}),
            ...(pageImgInfo.height !== undefined ? { height: pageImgInfo.height } : {}),
          });
        }
      }
    }
    if (descriptors.length > 0) {
      return finalizeDescriptors(descriptors);
    }
  }

  const videoList = pickPreferredVideoList([
    getSafeProp(getSafeProp(pin, 'videos'), 'video_list'),
    getSafeProp(pin, 'video_list'),
  ]);
  const imgInfo = buildImageCandidatesFromMap(getSafeProp(pin, 'images') as RawPinData['images']);
  const embedProp = getSafeProp(pin, 'embed');
  const embedSrc = nonEmptyString(getSafeProp(embedProp, 'src'));
  const rawEmbedType = getSafeProp(embedProp, 'type');
  const embedType = typeof rawEmbedType === 'string' ? rawEmbedType.trim().toLowerCase() : '';
  const origIsGif =
    imgInfo.origUrl !== undefined &&
    isAllowedOriginalFetchUrl(imgInfo.origUrl) &&
    parsePinimgUrl(imgInfo.origUrl)?.ext === 'gif';
  const embedIsGifOriginal =
    embedSrc !== undefined &&
    isAllowedOriginalFetchUrl(embedSrc) &&
    parsePinimgUrl(embedSrc)?.ext === 'gif';
  const isGifPin = getSafeProp(pin, 'is_gif') === true || embedType === 'gif' || origIsGif;

  // 3. GIF Pin branch
  if (isGifPin) {
    if (origIsGif || embedIsGifOriginal) {
      const candidateUrls: string[] = [];
      const seen = new Set<string>();
      if (origIsGif && imgInfo.origUrl) {
        pushUniqueUrl(candidateUrls, seen, imgInfo.origUrl);
      }
      if (embedIsGifOriginal && embedSrc) {
        pushUniqueUrl(candidateUrls, seen, embedSrc);
      }
      for (const existing of imgInfo.candidateUrls) {
        pushUniqueUrl(candidateUrls, seen, existing);
      }
      descriptors.push({
        kind: 'image',
        mediaIndex: 0,
        totalMedia: 1,
        mediaKey: 'image:0',
        sourceHint: origIsGif ? 'orig' : 'embed',
        ...(imgInfo.origUrl !== undefined
          ? { origUrl: imgInfo.origUrl }
          : embedIsGifOriginal && embedSrc
            ? { origUrl: embedSrc }
            : {}),
        candidateUrls,
        ...(imgInfo.thumbnailUrl !== undefined ? { thumbnailUrl: imgInfo.thumbnailUrl } : {}),
        ...(imgInfo.width !== undefined ? { width: imgInfo.width } : {}),
        ...(imgInfo.height !== undefined ? { height: imgInfo.height } : {}),
        isGifHint: true,
        ...(videoList ? { fallbackVideoList: videoList } : {}),
      });
      return finalizeDescriptors(descriptors);
    }

    if (videoList) {
      // Never emit frozen images.orig.jpg poster when Pinterest converted the GIF to silent MP4.
      descriptors.push({
        kind: 'video',
        mediaIndex: 0,
        totalMedia: 1,
        mediaKey: 'video:0',
        sourceHint: 'gif_video',
        videoList,
        isGifVideo: true,
      });
      return finalizeDescriptors(descriptors);
    }

    if (imgInfo.candidateUrls.length > 0 || imgInfo.origUrl) {
      descriptors.push({
        kind: 'image',
        mediaIndex: 0,
        totalMedia: 1,
        mediaKey: 'image:0',
        sourceHint: imgInfo.origUrl ? 'orig' : 'sized',
        ...(imgInfo.origUrl !== undefined ? { origUrl: imgInfo.origUrl } : {}),
        candidateUrls: imgInfo.candidateUrls,
        ...(imgInfo.thumbnailUrl !== undefined ? { thumbnailUrl: imgInfo.thumbnailUrl } : {}),
        ...(imgInfo.width !== undefined ? { width: imgInfo.width } : {}),
        ...(imgInfo.height !== undefined ? { height: imgInfo.height } : {}),
        isGifHint: true,
      });
      return finalizeDescriptors(descriptors);
    }
  }

  // 4. Standard Video Pin branch
  if (videoList) {
    descriptors.push({
      kind: 'video',
      mediaIndex: 0,
      totalMedia: 1,
      mediaKey: 'video:0',
      sourceHint: 'video',
      videoList,
    });
    return finalizeDescriptors(descriptors);
  }

  // 5. Single Image Pin branch
  if (imgInfo.candidateUrls.length > 0 || imgInfo.origUrl) {
    descriptors.push({
      kind: 'image',
      mediaIndex: 0,
      totalMedia: 1,
      mediaKey: 'image:0',
      sourceHint: imgInfo.origUrl ? 'orig' : 'sized',
      ...(imgInfo.origUrl !== undefined ? { origUrl: imgInfo.origUrl } : {}),
      candidateUrls: imgInfo.candidateUrls,
      ...(imgInfo.thumbnailUrl !== undefined ? { thumbnailUrl: imgInfo.thumbnailUrl } : {}),
      ...(imgInfo.width !== undefined ? { width: imgInfo.width } : {}),
      ...(imgInfo.height !== undefined ? { height: imgInfo.height } : {}),
    });
    return finalizeDescriptors(descriptors);
  }

  return descriptors;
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

function isValidPinimgVideoUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || hasUnsafeControlOrInvisibleChar(rawUrl)) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed !== rawUrl || !/^https:\/\//i.test(trimmed)) {
    return false;
  }
  const authorityMatch = /^https:\/\/([^/?#]*)/i.exec(trimmed);
  const rawAuthority = authorityMatch?.[1];
  if (
    !rawAuthority ||
    rawAuthority.includes('@') ||
    rawAuthority.includes(':') ||
    rawAuthority.includes('%')
  ) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    return false;
  }
  if (!PINIMG_VIDEO_HOST_RE.test(parsed.hostname.toLowerCase())) {
    return false;
  }
  const rawPathMatch = /^https:\/\/[^/?#]+(\/[^?#]*)?/i.exec(trimmed);
  const rawPath = rawPathMatch?.[1] ?? '/';
  const decodedPaths: string[] = [];
  for (const pathCandidate of [rawPath, parsed.pathname]) {
    if (
      !pathCandidate.startsWith('/') ||
      pathCandidate.includes('//') ||
      pathCandidate.endsWith('/') ||
      /%(?:25)*(?:2e|2f|5c|00)/i.test(pathCandidate)
    ) {
      return false;
    }
    const segs = pathCandidate.slice(1).split('/');
    const decodedSegs: string[] = [];
    for (const seg of segs) {
      if (!seg || seg === '.' || seg === '..') {
        return false;
      }
      const decoded = decodeSegmentFailClosed(seg);
      if (
        decoded === null ||
        hasUnsafeControlOrInvisibleChar(decoded) ||
        decoded !== decoded.trim()
      ) {
        return false;
      }
      if (decoded.includes('/') || decoded === '.' || decoded === '..') {
        return false;
      }
      decodedSegs.push(decoded);
    }
    const joined = `/${decodedSegs.join('/')}`;
    if (joined.trim() !== joined) {
      return false;
    }
    decodedPaths.push(joined.toLowerCase());
  }
  for (const lowerPath of decodedPaths) {
    if (REJECTED_MANIFEST_PATH_RE.test(lowerPath)) {
      return false;
    }
    const isAllowedVideoPath =
      lowerPath.endsWith('.mp4') ||
      /\.m3u8?$/.test(lowerPath) ||
      (lowerPath.includes('/hls/') && !REJECTED_VIDEO_EXT_RE.test(lowerPath));
    if (!isAllowedVideoPath) {
      return false;
    }
  }
  if (hasSmuggledManifestQuery(parsed.search)) {
    return false;
  }
  return true;
}

function isVideoStreamTypeConsistent(streamType: 'mp4' | 'hls', rawUrl: string): boolean {
  if (streamType !== 'mp4' && streamType !== 'hls') {
    return false;
  }
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    return false;
  }
  const segs = pathname.slice(1).split('/');
  const decodedSegs: string[] = [];
  for (const seg of segs) {
    const decoded = decodeSegmentFailClosed(seg);
    if (decoded === null || decoded !== decoded.trim()) {
      return false;
    }
    decodedSegs.push(decoded);
  }
  const lowerPath = `/${decodedSegs.join('/')}`.toLowerCase();
  const isHlsExt = /\.m3u8?$/.test(lowerPath);
  const isMp4Ext = lowerPath.endsWith('.mp4');
  if (streamType === 'mp4') {
    if (isHlsExt || (lowerPath.includes('/hls/') && !isMp4Ext)) {
      return false;
    }
  } else if (isMp4Ext) {
    return false;
  }
  return true;
}

function filterPinimgVideoList(videoList: Record<string, RawVideoEntry | undefined>): {
  filtered: Record<string, RawVideoEntry | undefined>;
  rejectedUrls: string[];
} {
  const filtered: Record<string, RawVideoEntry | undefined> = {};
  const rejectedUrls: string[] = [];
  let keys: string[];
  try {
    keys = Object.keys(videoList);
  } catch {
    return { filtered, rejectedUrls };
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    let entry: unknown;
    let rawUrl: unknown;
    try {
      entry = videoList[key];
      if (!isPlainObject(entry)) {
        continue;
      }
      rawUrl = entry.url;
    } catch {
      continue;
    }
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
      continue;
    }
    if (isValidPinimgVideoUrl(rawUrl)) {
      filtered[key] = entry as RawVideoEntry;
    } else {
      rejectedUrls.push(rawUrl);
    }
  }
  return { filtered, rejectedUrls };
}

function selectValidFallbackMp4(
  fallbackVideoList: Record<string, RawVideoEntry | undefined> | undefined,
  selectVideo: VideoSelectorFn | undefined,
): SelectedVideo | null {
  if (!fallbackVideoList || !selectVideo) {
    return null;
  }
  const { filtered } = filterPinimgVideoList(fallbackVideoList);
  if (Object.keys(filtered).length === 0) {
    return null;
  }
  const selected = selectVideo(filtered, undefined, { isGif: true });
  if (
    selected &&
    selected.streamType === 'mp4' &&
    isValidPinimgVideoUrl(selected.url) &&
    isVideoStreamTypeConsistent(selected.streamType, selected.url)
  ) {
    return selected;
  }
  return null;
}

function isGifOriginalUrl(url: string): boolean {
  return parsePinimgUrl(url)?.ext === 'gif';
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string {
  const lower = name.toLowerCase();
  if (hasOwn(headers, lower)) {
    return headers[lower] ?? '';
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      return headers[key] ?? '';
    }
  }
  return '';
}

function isAbortedError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err instanceof SaverError && err.code === 'ABORTED');
}

function needsEagerApi(pinData: RawPinData | null, summary: PinSummary): boolean {
  if (!pinData) {
    return true;
  }
  const hasCarousel = getCarouselSlots(pinData.carousel_data).length > 0;
  const hasStory = getStoryPages(pinData.story_pin_data).length > 0;
  const hasVideo =
    extractNonEmptyVideoList(pinData.videos?.video_list) !== undefined ||
    extractNonEmptyVideoList(pinData.video_list) !== undefined;
  const origUrl =
    nonEmptyString(pinData.images?.orig?.url) ?? nonEmptyString(pinData.images?.originals?.url);
  const hasGenuineOrig = origUrl !== undefined && isAllowedOriginalFetchUrl(origUrl);

  if (summary.mediaHint === 'carousel' && !hasCarousel) {
    return true;
  }
  if (summary.mediaHint === 'story' && !hasStory) {
    return true;
  }
  if (summary.mediaHint === 'video' && !hasVideo) {
    return true;
  }
  if (
    summary.mediaHint === 'gif' &&
    !hasVideo &&
    !(hasGenuineOrig && parsePinimgUrl(origUrl)?.ext === 'gif')
  ) {
    return true;
  }
  if (!hasCarousel && !hasStory && !hasVideo && !hasGenuineOrig) {
    return true;
  }
  return false;
}

function extractTitle(
  pinData: RawPinData | null,
  pageMeta: PageMetaHint | null,
  summary: PinSummary,
): string | undefined {
  if (pinData) {
    for (const key of [
      'title',
      'grid_title',
      'seo_title',
      'description',
      'alt_text',
      'auto_alt_text',
      'closeup_unified_description',
    ] as const) {
      const value = nonEmptyString(pinData[key]);
      if (value) {
        return value;
      }
    }
  }
  return nonEmptyString(pageMeta?.title) ?? nonEmptyString(summary.title);
}

function extractAuthor(
  pinData: RawPinData | null,
  pageMeta: PageMetaHint | null,
  summary: PinSummary,
): string | undefined {
  if (pinData) {
    const val =
      nonEmptyString(pinData.pinner?.full_name) ??
      nonEmptyString(pinData.pinner?.username) ??
      nonEmptyString(pinData.native_creator?.full_name) ??
      nonEmptyString(pinData.native_creator?.username);
    if (val) {
      return val;
    }
  }
  return nonEmptyString(pageMeta?.author) ?? nonEmptyString(summary.author);
}

function inferPinType(
  pinData: RawPinData | null,
  assets: readonly ResolvedMediaAsset[],
  hasCarouselOrStorySource: 'carousel' | 'story' | null,
  isGifFallbackOrVideo: boolean,
): PinType {
  if (hasCarouselOrStorySource === 'carousel') {
    return 'carousel';
  }
  if (hasCarouselOrStorySource === 'story') {
    return 'story';
  }
  if (pinData && getCarouselSlots(pinData.carousel_data).length > 0) {
    return 'carousel';
  }
  if (pinData && getStoryPages(pinData.story_pin_data).length > 0) {
    return 'story';
  }
  const first = assets[0];
  if (assets.length === 1 && first) {
    if (isGifFallbackOrVideo || first.kind === 'gif') {
      return 'gif';
    }
    if (first.kind === 'video') {
      return 'video';
    }
  }
  return 'image';
}

function collectFallbackHashes(summary: PinSummary, pinData: RawPinData | null): string[] {
  const hashes = new Set<string>();
  const thumbHash = extractIndexableHashFromUrl(summary.thumbnailUrl);
  if (thumbHash) {
    hashes.add(thumbHash);
  }
  if (pinData) {
    const hasRichMedia =
      getCarouselSlots(pinData.carousel_data).length > 0 ||
      getStoryPages(pinData.story_pin_data).length > 0 ||
      extractNonEmptyVideoList(pinData.videos?.video_list) !== undefined ||
      extractNonEmptyVideoList(pinData.video_list) !== undefined;
    const origUrl =
      nonEmptyString(pinData.images?.orig?.url) ?? nonEmptyString(pinData.images?.originals?.url);
    const hasGenuineOrig = origUrl !== undefined && isAllowedOriginalFetchUrl(origUrl);
    if (!hasRichMedia && !hasGenuineOrig) {
      collectHashesFromImagesMap(pinData.images, hashes);
    }
  }
  return Array.from(hashes);
}

function buildHintDescriptor(
  summary: PinSummary,
  pageMeta: PageMetaHint | null,
): RawMediaDescriptor | null {
  const candidateUrls: string[] = [];
  const seen = new Set<string>();
  for (const hintUrl of [summary.thumbnailUrl, pageMeta?.ogImageUrl]) {
    if (!hintUrl) {
      continue;
    }
    for (const derived of deriveOriginalCandidates(hintUrl)) {
      pushUniqueUrl(candidateUrls, seen, derived);
    }
  }
  if (candidateUrls.length === 0) {
    return null;
  }
  return {
    kind: 'image',
    mediaIndex: 0,
    totalMedia: 1,
    mediaKey: 'image:0',
    sourceHint: 'sized',
    candidateUrls,
    ...(summary.thumbnailUrl ? { thumbnailUrl: summary.thumbnailUrl } : {}),
    ...(summary.mediaHint === 'gif' ? { isGifHint: true } : {}),
  };
}

/**
 * Creates a strict originals-only MediaResolver backed by injected cache, SSR, API,
 * HTTP, sniff, and video-selector dependencies. Zero DOM/GM/Node globals.
 */
export function createMediaResolver(deps: MediaResolverDeps): MediaResolver {
  const sniff = deps.sniff ?? sniffMedia;

  return {
    async resolvePin(summary: PinSummary, signal?: AbortSignal): Promise<ResolvedPinWithErrors> {
      if (signal?.aborted) {
        throw new SaverError('ABORTED', 'Resolution aborted');
      }

      const pinDataRef: { current: RawPinData | null } = { current: null };
      const absorb = (incoming: RawPinData | null | undefined, preferIncoming = false): void => {
        if (!incoming || !isPlainObject(incoming)) {
          return;
        }
        const current = pinDataRef.current;
        if (!current) {
          pinDataRef.current = mergeRawPinData(incoming, {});
        } else if (preferIncoming) {
          pinDataRef.current = mergeRawPinData(incoming, current, { preferPrimaryOnShorter: true });
        } else {
          pinDataRef.current = mergeRawPinData(current, incoming);
        }
      };

      // Tier 1a: cached pin by exact ID (supports both numeric and e1_... IDs).
      absorb(deps.getCachedPin(summary.pinId));

      // Tier 1b: SSR page pin extraction.
      absorb(deps.extractPagePin?.(summary.pinId));

      // Tier 1c: cached pin by lowercased 32-hex content hash.
      if (deps.getCachedByImageHash) {
        for (const hash of collectFallbackHashes(summary, pinDataRef.current)) {
          absorb(deps.getCachedByImageHash(hash));
        }
      }

      const resolveNumericPinId = (): string | null => {
        if (summary.pinIdKind === 'numeric' && /^\d+$/.test(summary.pinId)) {
          return summary.pinId;
        }
        const current = pinDataRef.current;
        if (current) {
          const fromData = resolvePinId(current);
          if (fromData && /^\d+$/.test(fromData)) {
            return fromData;
          }
        }
        return null;
      };

      const sourcePath = deps.getSourcePath?.(summary);
      let apiCalled = false;
      const tryApiFetch = async (): Promise<boolean> => {
        const numericId = resolveNumericPinId();
        if (!deps.apiClient || !numericId || apiCalled) {
          return false;
        }
        apiCalled = true;
        if (signal?.aborted) {
          throw new SaverError('ABORTED', 'Resolution aborted');
        }
        let fetched: RawPinData | null = null;
        try {
          fetched = await deps.apiClient.fetchPin(numericId, sourcePath, signal);
        } catch (err) {
          if (isAbortedError(err, signal)) {
            throw err instanceof SaverError && err.code === 'ABORTED'
              ? err
              : new SaverError('ABORTED', 'Resolution aborted', { cause: err });
          }
          fetched = null;
        }
        if (fetched) {
          // Fresh API data overrides stale cached fields (e.g. expired orig.url) while preserving extras.
          absorb(fetched, true);
          return true;
        }
        return false;
      };

      // Tier 2: eager numeric-only API call when cached/SSR data is absent or incomplete.
      if (deps.apiClient && resolveNumericPinId() && needsEagerApi(pinDataRef.current, summary)) {
        await tryApiFetch();
        if (signal?.aborted) {
          throw new SaverError('ABORTED', 'Resolution aborted');
        }
      }

      // Tier 3: metadata & soft-404 hints.
      const pageMeta = deps.getPageMeta?.(summary.pinId) ?? null;

      let descriptors = pinDataRef.current ? extractMediaDescriptors(pinDataRef.current) : [];
      if (descriptors.length === 0) {
        const hintDesc = buildHintDescriptor(summary, pageMeta);
        if (hintDesc) {
          descriptors = [hintDesc];
        }
      }

      if (descriptors.length === 0) {
        const message = pageMeta?.isSoft404Candidate
          ? `Pin ${summary.pinId} appears unavailable (soft-404 / no media data)`
          : `No original media descriptors found for pin ${summary.pinId}`;
        throw new SaverError('ORIGINAL_NOT_FOUND', message, { attempts: [] });
      }

      interface VerifiedImagePayload {
        url: string;
        mime: SniffedMime;
        ext: ImageExtension;
        isAnimated: boolean;
        bytes: Uint8Array;
      }

      const succeededByUrl = new Map<string, VerifiedImagePayload>();
      const failedAttemptByUrl = new Map<string, AttemptRecord>();
      const animatedRejectedByUrl = new Map<string, AttemptRecord>();

      const isAnimatedMedia = (mime: SniffedMime, isAnimated: boolean): boolean =>
        mime === 'image/gif' || (mime === 'image/webp' && isAnimated);

      const recordAttempt = (
        slotAttempts: AttemptRecord[],
        url: string,
        attempt: AttemptRecord,
        conditionalAnimatedOnly = false,
      ): void => {
        slotAttempts.push(attempt);
        if (conditionalAnimatedOnly) {
          animatedRejectedByUrl.set(url, attempt);
        } else {
          failedAttemptByUrl.set(url, attempt);
        }
      };

      const tryFetchImageCandidates = async (
        candidates: readonly string[],
        slotAttempts: AttemptRecord[],
        options?: { requireAnimated?: boolean },
      ): Promise<VerifiedImagePayload | null> => {
        const requireAnimated = Boolean(options?.requireAnimated);
        for (const candidateUrl of candidates) {
          const cachedOk = succeededByUrl.get(candidateUrl);
          if (cachedOk) {
            if (requireAnimated && !isAnimatedMedia(cachedOk.mime, cachedOk.isAnimated)) {
              const animReject: AttemptRecord = {
                url: cachedOk.url,
                status: 200,
                contentType: cachedOk.mime,
                reason: 'rejected_static_poster_for_gif',
              };
              animatedRejectedByUrl.set(candidateUrl, animReject);
              if (
                !slotAttempts.some(
                  (a) => a.url === animReject.url && a.reason === animReject.reason,
                )
              ) {
                slotAttempts.push(animReject);
              }
              continue;
            }
            return cachedOk;
          }

          const cachedFail = failedAttemptByUrl.get(candidateUrl);
          if (cachedFail) {
            if (!slotAttempts.some((a) => a.url === cachedFail.url)) {
              slotAttempts.push(cachedFail);
            }
            continue;
          }

          if (requireAnimated) {
            const cachedAnimReject = animatedRejectedByUrl.get(candidateUrl);
            if (cachedAnimReject) {
              if (!slotAttempts.some((a) => a.url === cachedAnimReject.url)) {
                slotAttempts.push(cachedAnimReject);
              }
              continue;
            }
          }

          if (signal?.aborted) {
            throw new SaverError('ABORTED', 'Resolution aborted');
          }

          if (!isAllowedOriginalFetchUrl(candidateUrl)) {
            recordAttempt(slotAttempts, candidateUrl, {
              url: candidateUrl,
              reason: 'rejected_non_original_url',
            });
            continue;
          }

          let resp;
          try {
            resp = await deps.http.getBytes(candidateUrl, signal);
          } catch (err) {
            if (isAbortedError(err, signal)) {
              throw err instanceof SaverError && err.code === 'ABORTED'
                ? err
                : new SaverError('ABORTED', 'Resolution aborted', { cause: err });
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            recordAttempt(slotAttempts, candidateUrl, {
              url: candidateUrl,
              reason: `fetch_error: ${errMsg}`,
            });
            continue;
          }

          if (signal?.aborted) {
            throw new SaverError('ABORTED', 'Resolution aborted');
          }

          const finalUrl = resp.url || candidateUrl;
          const rawCt = getHeaderCaseInsensitive(resp.headers, 'content-type');
          const normalizedCt = normalizeContentType(rawCt);

          if (!isAllowedOriginalFetchUrl(finalUrl)) {
            recordAttempt(slotAttempts, candidateUrl, {
              url: finalUrl,
              status: resp.status,
              ...(normalizedCt ? { contentType: normalizedCt } : {}),
              reason: 'rejected_post_redirect_non_original',
            });
            continue;
          }

          if (
            !resp.ok ||
            !Number.isInteger(resp.status) ||
            resp.status < 200 ||
            resp.status >= 300 ||
            resp.status === 204 ||
            resp.status === 205 ||
            resp.status === 206
          ) {
            recordAttempt(slotAttempts, candidateUrl, {
              url: finalUrl,
              status: resp.status,
              ...(normalizedCt ? { contentType: normalizedCt } : {}),
              reason: `http_${resp.status}`,
            });
            continue;
          }

          // Independently reject error, HLS, and non-image media Content-Types on image slots,
          // including comma-joined duplicate headers (e.g. "image/png, text/html").
          const rejectedImageCt = findRejectedImageContentType(rawCt);
          if (rejectedImageCt !== null) {
            recordAttempt(slotAttempts, candidateUrl, {
              url: finalUrl,
              status: resp.status,
              contentType: rejectedImageCt,
              reason: `rejected_content_type:${rejectedImageCt}`,
            });
            continue;
          }

          if (resp.body.byteLength === 0) {
            recordAttempt(slotAttempts, candidateUrl, {
              url: finalUrl,
              status: resp.status,
              ...(normalizedCt ? { contentType: normalizedCt } : {}),
              reason: 'empty_body',
            });
            continue;
          }

          const sniffed = sniff(resp.body, rawCt);
          if (sniffed.isErrorPayload) {
            recordAttempt(slotAttempts, candidateUrl, {
              url: finalUrl,
              status: resp.status,
              ...(normalizedCt ? { contentType: normalizedCt } : {}),
              reason: 'error_payload',
            });
            continue;
          }

          const canonicalExt = MIME_TO_EXT.get(sniffed.mime);
          if (!canonicalExt) {
            recordAttempt(slotAttempts, candidateUrl, {
              url: finalUrl,
              status: resp.status,
              ...(normalizedCt ? { contentType: normalizedCt } : {}),
              reason: `unsupported_mime:${sniffed.mime}`,
            });
            continue;
          }

          const verified: VerifiedImagePayload = {
            url: finalUrl,
            mime: sniffed.mime,
            ext: canonicalExt,
            isAnimated: sniffed.isAnimated,
            bytes: resp.body,
          };
          succeededByUrl.set(candidateUrl, verified);

          if (requireAnimated && !isAnimatedMedia(verified.mime, verified.isAnimated)) {
            recordAttempt(
              slotAttempts,
              candidateUrl,
              {
                url: finalUrl,
                status: resp.status,
                ...(normalizedCt ? { contentType: normalizedCt } : {}),
                reason: 'rejected_static_poster_for_gif',
              },
              true,
            );
            continue;
          }

          return verified;
        }
        return null;
      };

      const resolveImageDescriptor = async (
        desc: Extract<RawMediaDescriptor, { kind: 'image' }>,
      ): Promise<{
        asset?: ResolvedImageAsset | ResolvedVideoAssetWithMeta;
        error?: MediaSlotError;
        gifVideoUsed?: boolean;
        retryWithRefreshedDescriptors?: boolean;
      }> => {
        const slotAttempts: AttemptRecord[] = [];
        const candidates: string[] = [];
        const candidateSeen = new Set<string>();
        const initialFallbackMp4 = desc.isGifHint
          ? selectValidFallbackMp4(desc.fallbackVideoList, deps.selectVideo)
          : null;
        if (signal?.aborted) {
          throw new SaverError('ABORTED', 'Resolution aborted');
        }
        const restrictToGif =
          initialFallbackMp4 !== null ||
          Boolean(
            desc.isGifHint &&
            desc.fallbackVideoList &&
            hasValidPinimgVideoList(desc.fallbackVideoList),
          );

        if (desc.origUrl && !isAllowedOriginalFetchUrl(desc.origUrl)) {
          slotAttempts.push({ url: desc.origUrl, reason: 'rejected_non_original_url' });
        }

        for (const url of desc.candidateUrls) {
          if (!restrictToGif || isGifOriginalUrl(url)) {
            pushUniqueUrl(candidates, candidateSeen, url);
          }
        }
        if (desc.thumbnailUrl) {
          for (const derived of deriveOriginalCandidates(desc.thumbnailUrl)) {
            if (!restrictToGif || isGifOriginalUrl(derived)) {
              pushUniqueUrl(candidates, candidateSeen, derived);
            }
          }
        }

        const hit = await tryFetchImageCandidates(candidates, slotAttempts, {
          requireAnimated: restrictToGif,
        });

        // Second-chance lazy API fetch if initial valid origUrl failed and we haven't queried API yet.
        // Restart cleanly over refreshed descriptors once, reusing URL caches so zero fetches duplicate.
        if (!hit && !apiCalled && deps.apiClient && resolveNumericPinId()) {
          const gotApi = await tryApiFetch();
          if (signal?.aborted) {
            throw new SaverError('ABORTED', 'Resolution aborted');
          }
          if (gotApi && pinDataRef.current) {
            const refreshed = extractMediaDescriptors(pinDataRef.current);
            if (refreshed.length > 0) {
              return { retryWithRefreshedDescriptors: true };
            }
          }
        }

        if (hit) {
          const kind: ResolvedImageAsset['kind'] =
            hit.mime === 'image/gif'
              ? 'gif'
              : hit.mime === 'image/webp' && hit.isAnimated
                ? 'animated_webp'
                : 'image';
          const asset: ResolvedImageAsset = {
            kind,
            mediaIndex: desc.mediaIndex,
            totalMedia: desc.totalMedia,
            mediaKey: desc.mediaKey,
            originalUrl: hit.url,
            ...(desc.width !== undefined ? { width: desc.width } : {}),
            ...(desc.height !== undefined ? { height: desc.height } : {}),
            mime: hit.mime,
            ext: hit.ext,
            bytes: hit.bytes,
          };
          return { asset };
        }

        // GIF pin fallback: if genuine orig.gif failed (or only static poster served) and video_list yields a valid pinimg MP4.
        if (desc.isGifHint && desc.fallbackVideoList && deps.selectVideo) {
          const fallbackMp4 = selectValidFallbackMp4(desc.fallbackVideoList, deps.selectVideo);
          if (signal?.aborted) {
            throw new SaverError('ABORTED', 'Resolution aborted');
          }
          if (fallbackMp4) {
            const videoAsset: ResolvedVideoAssetWithMeta = {
              kind: 'video',
              mediaIndex: desc.mediaIndex,
              totalMedia: desc.totalMedia,
              mediaKey: desc.mediaKey,
              streamType: 'mp4',
              url: fallbackMp4.url,
              ...(fallbackMp4.width !== undefined ? { width: fallbackMp4.width } : {}),
              ...(fallbackMp4.height !== undefined ? { height: fallbackMp4.height } : {}),
              ...(fallbackMp4.durationMs !== undefined
                ? { durationMs: fallbackMp4.durationMs }
                : {}),
              mime: 'video/mp4',
              ext: 'mp4',
              isGifVideo: true,
              ...(slotAttempts.length > 0 ? { fallbackAttempts: slotAttempts } : {}),
            };
            return { asset: videoAsset, gifVideoUsed: true };
          }
        }

        return {
          error: {
            mediaIndex: desc.mediaIndex,
            totalMedia: desc.totalMedia,
            mediaKey: desc.mediaKey,
            kind: 'image',
            code: 'ORIGINAL_NOT_FOUND',
            message: `Original image not found for ${desc.mediaKey}`,
            attempts: slotAttempts,
          },
        };
      };

      const resolveVideoDescriptor = (
        desc: Extract<RawMediaDescriptor, { kind: 'video' }>,
      ): { asset?: ResolvedVideoAssetWithMeta; error?: MediaSlotError; gifVideoUsed?: boolean } => {
        if (!deps.selectVideo) {
          return {
            error: {
              mediaIndex: desc.mediaIndex,
              totalMedia: desc.totalMedia,
              mediaKey: desc.mediaKey,
              kind: 'video',
              code: 'ORIGINAL_NOT_FOUND',
              message: `No video selector configured for ${desc.mediaKey}`,
              attempts: [],
            },
          };
        }

        const { filtered, rejectedUrls } = filterPinimgVideoList(desc.videoList);
        const rejectedAttempts: AttemptRecord[] = rejectedUrls.map((url) => ({
          url,
          reason: 'rejected_video_url',
        }));

        if (Object.keys(filtered).length === 0) {
          return {
            error: {
              mediaIndex: desc.mediaIndex,
              totalMedia: desc.totalMedia,
              mediaKey: desc.mediaKey,
              kind: 'video',
              code: 'ORIGINAL_NOT_FOUND',
              message:
                rejectedAttempts.length > 0
                  ? `Rejected non-pinimg or unsafe video URL for ${desc.mediaKey}`
                  : `No playable video stream found for ${desc.mediaKey}`,
              attempts: rejectedAttempts,
            },
          };
        }

        const selected = deps.selectVideo(
          filtered,
          undefined,
          desc.isGifVideo ? { isGif: true } : undefined,
        );
        if (!selected) {
          return {
            error: {
              mediaIndex: desc.mediaIndex,
              totalMedia: desc.totalMedia,
              mediaKey: desc.mediaKey,
              kind: 'video',
              code: 'ORIGINAL_NOT_FOUND',
              message: `No playable video stream found for ${desc.mediaKey}`,
              attempts: rejectedAttempts,
            },
          };
        }

        if (
          !isValidPinimgVideoUrl(selected.url) ||
          !isVideoStreamTypeConsistent(selected.streamType, selected.url)
        ) {
          return {
            error: {
              mediaIndex: desc.mediaIndex,
              totalMedia: desc.totalMedia,
              mediaKey: desc.mediaKey,
              kind: 'video',
              code: 'ORIGINAL_NOT_FOUND',
              message: `Rejected non-pinimg or unsafe video URL for ${desc.mediaKey}`,
              attempts: [...rejectedAttempts, { url: selected.url, reason: 'rejected_video_url' }],
            },
          };
        }

        const isGifVideo = Boolean(desc.isGifVideo || selected.isAnimatedGifVideo);
        const asset: ResolvedVideoAssetWithMeta = {
          kind: 'video',
          mediaIndex: desc.mediaIndex,
          totalMedia: desc.totalMedia,
          mediaKey: desc.mediaKey,
          streamType: selected.streamType,
          url: selected.url,
          ...(selected.width !== undefined ? { width: selected.width } : {}),
          ...(selected.height !== undefined ? { height: selected.height } : {}),
          ...(selected.durationMs !== undefined ? { durationMs: selected.durationMs } : {}),
          mime: selected.streamType === 'hls' ? 'application/x-mpegurl' : 'video/mp4',
          ext: 'mp4',
          ...(isGifVideo ? { isGifVideo: true } : {}),
        };
        return { asset, gifVideoUsed: isGifVideo && selected.streamType === 'mp4' };
      };

      const runDescriptors = async (
        list: RawMediaDescriptor[],
      ): Promise<{
        assets: ResolvedMediaAsset[];
        slotErrors: MediaSlotError[];
        gifVideoUsed: boolean;
        refreshed?: boolean;
      }> => {
        const activeList = list.map((d) => ({ ...d }));
        const assets: ResolvedMediaAsset[] = [];
        const slotErrors: MediaSlotError[] = [];
        let gifVideoUsed = false;

        for (let i = 0; i < activeList.length; i += 1) {
          const desc = activeList[i];
          if (!desc) {
            continue;
          }
          if (signal?.aborted) {
            throw new SaverError('ABORTED', 'Resolution aborted');
          }
          if (desc.kind === 'image') {
            const res = await resolveImageDescriptor(desc);
            if (res.retryWithRefreshedDescriptors) {
              return { assets: [], slotErrors: [], gifVideoUsed: false, refreshed: true };
            }
            if (res.asset) {
              assets.push(res.asset);
            } else if (res.error) {
              slotErrors.push(res.error);
            }
            if (res.gifVideoUsed) {
              gifVideoUsed = true;
            }
          } else {
            const res = resolveVideoDescriptor(desc);
            if (signal?.aborted) {
              throw new SaverError('ABORTED', 'Resolution aborted');
            }
            if (res.asset) {
              assets.push(res.asset);
            } else if (res.error) {
              slotErrors.push(res.error);
            }
            if (res.gifVideoUsed) {
              gifVideoUsed = true;
            }
          }
        }

        return { assets, slotErrors, gifVideoUsed };
      };

      let outcome = await runDescriptors(descriptors);
      if (outcome.refreshed && pinDataRef.current) {
        const refreshed = extractMediaDescriptors(pinDataRef.current);
        if (refreshed.length > 0) {
          descriptors = refreshed;
          outcome = await runDescriptors(descriptors);
        }
      }

      if (outcome.assets.length === 0) {
        const aggregatedAttempts: AttemptRecord[] = [];
        for (const err of outcome.slotErrors) {
          aggregatedAttempts.push(...err.attempts);
        }
        throw new SaverError(
          'ORIGINAL_NOT_FOUND',
          `Failed to resolve original media for pin ${summary.pinId}`,
          { attempts: aggregatedAttempts },
        );
      }

      const finalPinData = pinDataRef.current;
      const sourceHint0 = descriptors[0]?.sourceHint;
      const carouselOrStorySource =
        sourceHint0 === 'carousel' ? 'carousel' : sourceHint0 === 'story' ? 'story' : null;
      const title = extractTitle(finalPinData, pageMeta, summary);
      const boardName =
        nonEmptyString(finalPinData?.board?.name) ??
        nonEmptyString(summary.boardName) ??
        nonEmptyString(pageMeta?.boardName);
      const author = extractAuthor(finalPinData, pageMeta, summary);
      const pinType = inferPinType(
        finalPinData,
        outcome.assets,
        carouselOrStorySource,
        outcome.gifVideoUsed,
      );

      const resolved: ResolvedPinWithErrors = {
        pinId: summary.pinId,
        pinIdKind: summary.pinIdKind,
        pinType,
        ...(title !== undefined ? { title } : {}),
        ...(boardName !== undefined ? { boardName } : {}),
        ...(author !== undefined ? { author } : {}),
        sourceLabel: summary.sourceLabel,
        assets: outcome.assets,
        ...(outcome.slotErrors.length > 0 ? { slotErrors: outcome.slotErrors } : {}),
      };

      return resolved;
    },
  };
}

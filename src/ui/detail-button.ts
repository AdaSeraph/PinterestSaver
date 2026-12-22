import type { DedupStore } from '../core/dedup';
import type { I18nController, I18nKey } from '../core/i18n';
import { isAllowedPinimgImageUrl } from '../core/media-resolver';
import type { PageContext, PinSummary, RawPinData } from '../core/types';
import { isPinterestHost, parsePinimgUrl, parsePinUrl } from '../core/url-parser';
import { classifyVideoUrl } from '../media/video-selector';
import { extractJsonLdMeta, extractOgMeta } from '../pinterest/json-extractor';
import { createEl } from './shadow-host';

const DETAIL_EXTENSION_SELECTOR =
  '#pinterest-saver-root, [data-ps-host], [data-ps-overlay], [data-ps-toast]';
const AVATAR_ANCESTOR_SELECTOR =
  '[data-test-id*="avatar" i], [data-test-id*="profile-image" i], [data-test-id*="user-avatar" i], [data-test-id*="comment" i], header, nav, footer';
const RELATED_EXCLUDED_ANCESTOR_SELECTOR =
  '[data-test-id*="more-ideas" i], [data-test-id*="related" i], [data-test-id="pinWrapper"]';
const EXPLICIT_DETAIL_CONTAINER_SELECTOR =
  '[data-test-id="CloseupDetails"], [data-test-id="pin-closeup-image"]';

const NON_IMAGE_PINIMG_HOST_RE = /^(?:[a-z0-9-]+\.)*[vs]\d*\.pinimg\.com$/i;
const BANNED_MEDIA_PATH_RE =
  /\/(?:avatars?|webapp|favicon|sprites?|emoji)(?:\/|$)|\/\d+x\d*_rs(?:\/|$)|\/_rs(?:\/|$)/i;
const EXPLICIT_AVATAR_VARIANTS: ReadonlySet<string> = new Set([
  '30x30',
  '50x50',
  '60x60',
  '75x75',
  '140x140',
  '150x150',
  '280x280',
]);
const VARIANT_DIMENSIONS_RE = /^(\d+)x(\d+)(_rs)?$/i;
const VARIANT_WIDTH_RE = /^(\d+)x$/i;
const EXTENSION_SCHEME_RE = /^(?:chrome|moz|safari|edge|opera)-extension:/i;
const GIF_URL_RE = /\.gif(?:[?#]|$)/i;
const MAX_DECODE_PASSES = 6;
const PERCENT_ENCODED_RE = /%[0-9a-f]{2}/i;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function safeDecodePathname(value: string): string | null {
  let current = value;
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
    current = next;
  }
  return PERCENT_ENCODED_RE.test(current) ? null : current;
}

function hasBannedMediaPath(value: string): boolean {
  if (BANNED_MEDIA_PATH_RE.test(value)) {
    return true;
  }
  const decoded = safeDecodePathname(value);
  if (decoded === null) {
    return true;
  }
  return BANNED_MEDIA_PATH_RE.test(decoded);
}

function hasAvatarPathSegment(pathname: string): boolean {
  const decoded = safeDecodePathname(pathname);
  if (decoded === null) {
    return true;
  }
  const segs = decoded.slice(1).split('/').filter(Boolean);
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (EXPLICIT_AVATAR_VARIANTS.has(lower) || lower.endsWith('_rs')) {
      return true;
    }
    const dimMatch = VARIANT_DIMENSIONS_RE.exec(lower);
    if (dimMatch) {
      const w = Number.parseInt(dimMatch[1] ?? '0', 10);
      const h = Number.parseInt(dimMatch[2] ?? '0', 10);
      if (dimMatch[3] || w <= 50 || h <= 50) {
        return true;
      }
    }
    const widthMatch = VARIANT_WIDTH_RE.exec(lower);
    if (widthMatch && Number.parseInt(widthMatch[1] ?? '0', 10) <= 50) {
      return true;
    }
  }
  return false;
}

function getDocOrigin(doc: Document | null | undefined): string {
  const href = doc?.defaultView?.location.href;
  if (!href) {
    return '';
  }
  try {
    const origin = new URL(href).origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

function isPinimgUrl(rawUrl: string): boolean {
  try {
    const urlObj = new URL(rawUrl, 'https://www.pinterest.com');
    const host = urlObj.hostname.toLowerCase();
    return host === 'pinimg.com' || host.endsWith('.pinimg.com');
  } catch {
    return false;
  }
}

function isValidDetailImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || EXTENSION_SCHEME_RE.test(trimmed)) {
    return false;
  }
  if (!isAllowedPinimgImageUrl(trimmed)) {
    return false;
  }
  const parsed = parsePinimgUrl(trimmed);
  if (!parsed) {
    return false;
  }
  let urlObj: URL;
  try {
    urlObj = new URL(parsed.normalizedUrl);
  } catch {
    return false;
  }
  if (NON_IMAGE_PINIMG_HOST_RE.test(urlObj.hostname)) {
    return false;
  }
  if (hasBannedMediaPath(urlObj.pathname) || hasBannedMediaPath(trimmed)) {
    return false;
  }
  if (hasAvatarPathSegment(urlObj.pathname)) {
    return false;
  }
  return true;
}

function isValidDetailVideoUrl(rawUrl: string, allowBlob = false, docOrigin?: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || EXTENSION_SCHEME_RE.test(trimmed)) {
    return false;
  }
  let urlObj: URL;
  try {
    urlObj = new URL(trimmed);
  } catch {
    return false;
  }
  if (urlObj.protocol === 'blob:') {
    if (!allowBlob || !docOrigin || docOrigin === 'null') {
      return false;
    }
    const prefix = `blob:${docOrigin}/`;
    return trimmed.startsWith(prefix) && trimmed.length > prefix.length;
  }
  if (urlObj.protocol !== 'https:' && urlObj.protocol !== 'http:') {
    return false;
  }
  const host = urlObj.hostname.toLowerCase();
  if (host !== 'pinimg.com' && !host.endsWith('.pinimg.com')) {
    return false;
  }
  if (/^(?:[a-z0-9-]+\.)*s\d*\.pinimg\.com$/i.test(host)) {
    return false;
  }
  if (hasBannedMediaPath(urlObj.pathname) || hasBannedMediaPath(trimmed)) {
    return false;
  }
  if (hasAvatarPathSegment(urlObj.pathname)) {
    return false;
  }
  return classifyVideoUrl(trimmed) !== null;
}

function isInsideUnrelatedCardOrSection(el: Element, activePinId?: string): boolean {
  if (el.closest(DETAIL_EXTENSION_SELECTOR)) {
    return true;
  }
  if (el.closest(RELATED_EXCLUDED_ANCESTOR_SELECTOR)) {
    return true;
  }
  if (activePinId) {
    const base =
      el.ownerDocument?.baseURI ||
      el.ownerDocument?.defaultView?.location.href ||
      'https://www.pinterest.com';
    let baseOrigin = 'https://www.pinterest.com';
    try {
      baseOrigin = new URL(base).origin;
    } catch {
      // Keep default origin fallback.
    }
    let anchor: Element | null = el.closest('a[href]');
    while (anchor) {
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (href) {
        try {
          const resolved = new URL(href, base);
          const normalizedPath = resolved.pathname.replace(/^\/pin\//i, '/pin/');
          const candidateUrl =
            resolved.origin === baseOrigin
              ? `https://www.pinterest.com${normalizedPath}${resolved.search}${resolved.hash}`
              : isPinterestHost(resolved.hostname)
                ? `${resolved.origin}${normalizedPath}${resolved.search}${resolved.hash}`
                : resolved.href;
          const parsed = parsePinUrl(candidateUrl);
          if (parsed && parsed.id !== activePinId) {
            return true;
          }
        } catch {
          // Ignore malformed relative href.
        }
      }
      anchor = anchor.parentElement?.closest('a[href]') ?? null;
    }
  }
  return false;
}

function getDetailContainers(doc: Document): Element[] {
  const explicit = [...doc.querySelectorAll(EXPLICIT_DETAIL_CONTAINER_SELECTOR)].filter(
    (el) =>
      !el.closest(DETAIL_EXTENSION_SELECTOR) && !el.closest(RELATED_EXCLUDED_ANCESTOR_SELECTOR),
  );
  if (explicit.length > 0) {
    return explicit;
  }
  return [...doc.querySelectorAll('main')].filter((el) => !el.closest(DETAIL_EXTENSION_SELECTOR));
}

function hasPositiveVideoSource(video: Element): boolean {
  const docOrigin = getDocOrigin(video.ownerDocument);
  const currentSrc =
    'currentSrc' in video && typeof (video as HTMLMediaElement).currentSrc === 'string'
      ? (video as HTMLMediaElement).currentSrc.trim()
      : '';
  if (currentSrc && isValidDetailVideoUrl(currentSrc, true, docOrigin)) {
    return true;
  }
  const srcAttr = video.getAttribute('src')?.trim() ?? '';
  if (srcAttr && isValidDetailVideoUrl(srcAttr, true, docOrigin)) {
    return true;
  }
  const poster = video.getAttribute('poster')?.trim() ?? '';
  if (poster && isValidDetailImageUrl(poster)) {
    return true;
  }
  const sources = video.querySelectorAll('source[src]');
  for (const source of sources) {
    const sUrl = source.getAttribute('src')?.trim() ?? '';
    if (sUrl && isValidDetailVideoUrl(sUrl, true, docOrigin)) {
      return true;
    }
  }
  return false;
}

function getCandidateImageUrl(img: Element): string | null {
  const rawSrc = img.getAttribute('src')?.trim() ?? '';
  const currentSrc =
    'currentSrc' in img && typeof (img as HTMLImageElement).currentSrc === 'string'
      ? (img as HTMLImageElement).currentSrc.trim()
      : '';
  const candidates: string[] = [];
  if (currentSrc) {
    candidates.push(currentSrc);
  }
  if (rawSrc) {
    candidates.push(rawSrc);
  }
  const srcset = img.getAttribute('srcset')?.trim() ?? '';
  if (srcset) {
    const entries = srcset.split(',').map((part) => part.trim().split(/\s+/)[0] ?? '');
    for (let i = entries.length - 1; i >= 0; i--) {
      const url = entries[i];
      if (url) {
        candidates.push(url);
      }
    }
  }
  for (const url of candidates) {
    if (isValidDetailImageUrl(url)) {
      return url;
    }
  }
  return null;
}

function isAvatarOrExtensionElement(el: Element, activePinId?: string): boolean {
  if (isInsideUnrelatedCardOrSection(el, activePinId)) {
    return true;
  }
  if (el.closest(AVATAR_ANCESTOR_SELECTOR)) {
    return true;
  }
  const alt = el.getAttribute('alt')?.trim() ?? '';
  if (/^avatar$/i.test(alt)) {
    return true;
  }
  const src = el.getAttribute('src')?.trim() ?? '';
  if (src) {
    if (EXTENSION_SCHEME_RE.test(src)) {
      return true;
    }
    if (isPinimgUrl(src) && !isValidDetailImageUrl(src)) {
      return true;
    }
  }
  return false;
}

function collectDomCarouselUrls(doc: Document, pinId: string): string[] {
  const containers = getDetailContainers(doc);
  const seenKeys = new Set<string>();
  const urls: string[] = [];

  for (const scope of containers) {
    const imgs = scope.querySelectorAll('[data-test-id*="carousel"] img');
    for (const img of imgs) {
      if (isAvatarOrExtensionElement(img, pinId)) {
        continue;
      }
      const url = getCandidateImageUrl(img);
      if (!url) {
        continue;
      }
      const parsed = parsePinimgUrl(url);
      const dedupeKey = parsed?.hash ?? url;
      if (seenKeys.has(dedupeKey)) {
        continue;
      }
      seenKeys.add(dedupeKey);
      urls.push(url);
    }
  }

  return urls;
}

/**
 * General DOM-only carousel fallback for active `/pin/<pinId>/` routes when hydration
 * JSON contains no entry for `pinId`. Returns strictly a `RawPinData` shape containing
 * discovered `736x` candidate hints so `media-resolver.ts` still strictly probes `/originals/`.
 */
export function extractDomCarouselPin(doc: Document, pinId: string): RawPinData | undefined {
  if (!pinId) {
    return undefined;
  }
  const urls = collectDomCarouselUrls(doc, pinId);
  if (urls.length < 2) {
    return undefined;
  }

  return {
    id: pinId,
    carousel_data: {
      carousel_slots: urls.map((url) => ({
        images: {
          '736x': { url },
        },
      })),
    },
  };
}

function hasValidDomDetailMedia(doc: Document, activePinId?: string): boolean {
  const containers = getDetailContainers(doc);
  for (const container of containers) {
    const videos = container.querySelectorAll('video');
    for (const video of videos) {
      if (!isInsideUnrelatedCardOrSection(video, activePinId) && hasPositiveVideoSource(video)) {
        return true;
      }
    }
    const imgs = container.querySelectorAll('img');
    for (const img of imgs) {
      if (isAvatarOrExtensionElement(img, activePinId)) {
        continue;
      }
      if (getCandidateImageUrl(img)) {
        return true;
      }
    }
  }
  return false;
}

function findBestDetailThumbnail(doc: Document, activePinId?: string): string | undefined {
  const explicitCloseup = [
    ...doc.querySelectorAll('[data-test-id="pin-closeup-image"] img'),
  ].filter((img) => !isAvatarOrExtensionElement(img, activePinId));
  for (const img of explicitCloseup) {
    const url = getCandidateImageUrl(img);
    if (url) {
      return url;
    }
  }

  const containers = getDetailContainers(doc);
  for (const container of containers) {
    const imgs = container.querySelectorAll('img');
    for (const img of imgs) {
      if (isAvatarOrExtensionElement(img, activePinId)) {
        continue;
      }
      const url = getCandidateImageUrl(img);
      if (url) {
        return url;
      }
    }
  }

  for (const container of containers) {
    const videos = container.querySelectorAll('video');
    for (const video of videos) {
      if (isInsideUnrelatedCardOrSection(video, activePinId)) {
        continue;
      }
      const poster = video.getAttribute('poster')?.trim() ?? '';
      if (poster && isValidDetailImageUrl(poster)) {
        return poster;
      }
    }
  }
  return undefined;
}

function getCarouselSlides(rawPin: RawPinData): unknown[] | null {
  const cd = rawPin.carousel_data;
  if (!cd) {
    return null;
  }
  let fallback: unknown[] | null = null;
  for (const key of ['carousel_slots', 'slots', 'items'] as const) {
    const arr = cd[key];
    if (!Array.isArray(arr) || arr.length === 0) {
      continue;
    }
    if (arr.length >= 2) {
      return arr;
    }
    if (!fallback) {
      fallback = arr;
    }
  }
  return fallback;
}

function hasStoryData(pin: RawPinData): boolean {
  return Boolean(pin.story_pin_data?.pages && pin.story_pin_data.pages.length > 0);
}

function isValidCarouselSlotUrl(url: unknown): boolean {
  return typeof url === 'string' && (isValidDetailImageUrl(url) || isValidDetailVideoUrl(url));
}

function carouselSlotHasMedia(slot: unknown): boolean {
  if (!slot || typeof slot !== 'object') {
    return false;
  }
  const rec = slot as Record<string, unknown>;
  if (isValidCarouselSlotUrl(rec.url)) {
    return true;
  }
  const images = rec.images;
  if (images && typeof images === 'object') {
    for (const variant of Object.values(images as Record<string, unknown>)) {
      if (variant && typeof variant === 'object') {
        if (isValidCarouselSlotUrl((variant as Record<string, unknown>).url)) {
          return true;
        }
      }
    }
  }
  const image = rec.image;
  if (image && typeof image === 'object') {
    if (isValidCarouselSlotUrl((image as Record<string, unknown>).url)) {
      return true;
    }
  }
  if (hasVideoListEntryWithUrl(rec.video_list as RawPinData['video_list'])) {
    return true;
  }
  const videos = rec.videos;
  if (videos && typeof videos === 'object') {
    if (
      hasVideoListEntryWithUrl(
        (videos as Record<string, unknown>).video_list as RawPinData['video_list'],
      )
    ) {
      return true;
    }
  }
  return false;
}

function hasCarouselData(pin: RawPinData): boolean {
  const slides = getCarouselSlides(pin);
  if (!slides || slides.length < 2) {
    return false;
  }
  let populated = 0;
  for (const slide of slides) {
    if (carouselSlotHasMedia(slide)) {
      populated += 1;
      if (populated >= 2) {
        return true;
      }
    }
  }
  return false;
}

type VideoListRecord = NonNullable<RawPinData['video_list']>;

function hasVideoListEntryWithUrl(
  videoList: RawPinData['video_list'],
): videoList is VideoListRecord {
  if (!videoList || typeof videoList !== 'object') {
    return false;
  }
  return Object.values(videoList).some(
    (entry) => typeof entry?.url === 'string' && isValidDetailVideoUrl(entry.url),
  );
}

function getPopulatedVideoLists(pin: RawPinData): VideoListRecord[] {
  const lists: VideoListRecord[] = [];
  if (hasVideoListEntryWithUrl(pin.videos?.video_list)) {
    lists.push(pin.videos.video_list);
  }
  if (hasVideoListEntryWithUrl(pin.video_list)) {
    lists.push(pin.video_list);
  }
  return lists;
}

function hasVideoData(pin: RawPinData): boolean {
  return getPopulatedVideoLists(pin).length > 0;
}

function videoListHasMp4(videoList: RawPinData['video_list']): boolean {
  if (!videoList || typeof videoList !== 'object') {
    return false;
  }
  return Object.values(videoList).some(
    (entry) =>
      typeof entry?.url === 'string' &&
      isValidDetailVideoUrl(entry.url) &&
      classifyVideoUrl(entry.url.trim())?.streamType === 'mp4',
  );
}

function hasMp4VideoData(pin: RawPinData): boolean {
  return getPopulatedVideoLists(pin).some((videoList) => videoListHasMp4(videoList));
}

function mergeRawPins(
  cachedPin: RawPinData | undefined,
  pagePin: RawPinData | undefined,
): RawPinData | undefined {
  if (!cachedPin) {
    return pagePin;
  }
  if (!pagePin) {
    return cachedPin;
  }
  const merged: RawPinData = { ...pagePin, ...cachedPin };
  if (!hasStoryData(cachedPin) && hasStoryData(pagePin)) {
    merged.story_pin_data = pagePin.story_pin_data;
  }
  if (!hasCarouselData(cachedPin) && hasCarouselData(pagePin)) {
    merged.carousel_data = pagePin.carousel_data;
  }
  if (
    (!hasVideoData(cachedPin) && hasVideoData(pagePin)) ||
    (!hasMp4VideoData(cachedPin) && hasMp4VideoData(pagePin))
  ) {
    if (videoListHasMp4(pagePin.videos?.video_list)) {
      merged.videos = pagePin.videos;
      if (videoListHasMp4(pagePin.video_list)) {
        merged.video_list = pagePin.video_list;
      } else if (hasVideoListEntryWithUrl(merged.video_list)) {
        merged.video_list = undefined;
      }
    } else if (videoListHasMp4(pagePin.video_list)) {
      merged.video_list = pagePin.video_list;
      if (merged.videos) {
        merged.videos = undefined;
      }
    } else if (hasVideoListEntryWithUrl(pagePin.videos?.video_list)) {
      merged.videos = pagePin.videos;
      if (hasVideoListEntryWithUrl(merged.video_list)) {
        merged.video_list = pagePin.video_list;
      }
    } else if (hasVideoListEntryWithUrl(pagePin.video_list)) {
      merged.video_list = pagePin.video_list;
      if (merged.videos) {
        merged.videos = undefined;
      }
    }
  }
  if (
    !nonEmptyString(cachedPin.images?.orig?.url) &&
    !nonEmptyString(cachedPin.images?.originals?.url) &&
    pagePin.images
  ) {
    merged.images = pagePin.images;
  }
  if (cachedPin.is_gif == null && pagePin.is_gif != null) {
    merged.is_gif = pagePin.is_gif;
  }
  merged.title = nonEmptyString(cachedPin.title) ?? nonEmptyString(pagePin.title);
  merged.grid_title = nonEmptyString(cachedPin.grid_title) ?? nonEmptyString(pagePin.grid_title);
  merged.seo_title = nonEmptyString(cachedPin.seo_title) ?? nonEmptyString(pagePin.seo_title);
  merged.board = nonEmptyString(cachedPin.board?.name)
    ? cachedPin.board
    : nonEmptyString(pagePin.board?.name)
      ? pagePin.board
      : (cachedPin.board ?? pagePin.board);
  merged.pinner =
    nonEmptyString(cachedPin.pinner?.full_name) || nonEmptyString(cachedPin.pinner?.username)
      ? cachedPin.pinner
      : nonEmptyString(pagePin.pinner?.full_name) || nonEmptyString(pagePin.pinner?.username)
        ? pagePin.pinner
        : (cachedPin.pinner ?? pagePin.pinner);
  merged.native_creator =
    nonEmptyString(cachedPin.native_creator?.full_name) ||
    nonEmptyString(cachedPin.native_creator?.username)
      ? cachedPin.native_creator
      : nonEmptyString(pagePin.native_creator?.full_name) ||
          nonEmptyString(pagePin.native_creator?.username)
        ? pagePin.native_creator
        : (cachedPin.native_creator ?? pagePin.native_creator);
  return merged;
}

function detectMediaHint(
  doc: Document,
  rawPin: RawPinData | undefined,
  validOgVideoUrl: string | undefined,
  activePinId?: string,
): { hint: NonNullable<PinSummary['mediaHint']>; isGifMp4: boolean; isHls: boolean } {
  if (rawPin) {
    if (hasStoryData(rawPin)) {
      return { hint: 'story', isGifMp4: false, isHls: false };
    }
    if (hasCarouselData(rawPin)) {
      return { hint: 'carousel', isGifMp4: false, isHls: false };
    }
    const origUrl = nonEmptyString(rawPin.images?.orig?.url);
    const originalsUrl = nonEmptyString(rawPin.images?.originals?.url);
    const hasGenuineGifOrig = Boolean(
      (origUrl && GIF_URL_RE.test(origUrl) && isValidDetailImageUrl(origUrl)) ||
      (originalsUrl && GIF_URL_RE.test(originalsUrl) && isValidDetailImageUrl(originalsUrl)),
    );
    const isGif = Boolean(rawPin.is_gif || hasGenuineGifOrig);
    const videoLists = getPopulatedVideoLists(rawPin);
    if (videoLists.length > 0) {
      const entries = videoLists.flatMap((videoList) => Object.values(videoList));
      const hasMp4 = entries.some(
        (entry) =>
          typeof entry?.url === 'string' &&
          isValidDetailVideoUrl(entry.url) &&
          classifyVideoUrl(entry.url.trim())?.streamType === 'mp4',
      );
      const hasHls = entries.some(
        (entry) =>
          typeof entry?.url === 'string' &&
          isValidDetailVideoUrl(entry.url) &&
          classifyVideoUrl(entry.url.trim())?.streamType === 'hls',
      );
      if (isGif && hasGenuineGifOrig) {
        return { hint: 'gif', isGifMp4: false, isHls: false };
      }
      if (isGif && hasMp4) {
        return { hint: 'gif', isGifMp4: true, isHls: false };
      }
      if (!hasMp4 && hasHls) {
        return { hint: 'video', isGifMp4: false, isHls: true };
      }
      return { hint: 'video', isGifMp4: false, isHls: false };
    }
    if (isGif) {
      return { hint: 'gif', isGifMp4: false, isHls: false };
    }
    if (origUrl || originalsUrl) {
      return { hint: 'image', isGifMp4: false, isHls: false };
    }
  }

  if (activePinId && collectDomCarouselUrls(doc, activePinId).length >= 2) {
    return { hint: 'carousel', isGifMp4: false, isHls: false };
  }
  if (validOgVideoUrl) {
    return {
      hint: 'video',
      isGifMp4: false,
      isHls: classifyVideoUrl(validOgVideoUrl.trim())?.streamType === 'hls',
    };
  }
  const containers = getDetailContainers(doc);
  for (const container of containers) {
    const videos = container.querySelectorAll('video');
    for (const video of videos) {
      if (!isInsideUnrelatedCardOrSection(video, activePinId) && hasPositiveVideoSource(video)) {
        return { hint: 'video', isGifMp4: false, isHls: false };
      }
    }
  }
  return { hint: 'image', isGifMp4: false, isHls: false };
}

function cleanDetailTitle(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || /^pinterest$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export interface DetailButtonOptions {
  shadowRoot: ShadowRoot;
  doc: Document;
  i18n: I18nController;
  dedupStore: Pick<DedupStore, 'getStatus' | 'getRecord'>;
  getCachedPin: (pinId: string) => RawPinData | undefined;
  extractPagePin: (pinId: string) => RawPinData | undefined;
  isHeadMetaTrusted?: (pinId: string) => boolean;
  onSaveDetail: (summary: PinSummary) => void;
}

export interface DetailButtonController {
  element: HTMLDivElement;
  update(context: PageContext): void;
  syncSavedState(): void;
  buildSummary(context: PageContext): PinSummary | null;
  isVisible(): boolean;
  destroy(): void;
}

export function createDetailButton(options: DetailButtonOptions): DetailButtonController {
  const {
    shadowRoot,
    doc,
    i18n,
    dedupStore,
    getCachedPin,
    extractPagePin,
    isHeadMetaTrusted = () => true,
    onSaveDetail,
  } = options;

  const wrap = createEl(doc, 'div', 'ps-detail-wrap');
  wrap.hidden = true;

  const badges = createEl(doc, 'div', 'ps-detail-badges');
  const typeBadge = createEl(doc, 'span', 'ps-detail-type-badge');
  const savedBadge = createEl(doc, 'span', 'ps-badge');
  savedBadge.hidden = true;
  badges.appendChild(typeBadge);
  badges.appendChild(savedBadge);

  let saveBtn: HTMLButtonElement | null = null;
  let currentContext: PageContext | null = null;
  let currentPinId: string | null = null;
  let currentMediaKey: I18nKey = 'media.unknown';

  const ensureButton = (): HTMLButtonElement => {
    if (saveBtn && saveBtn.isConnected) {
      return saveBtn;
    }
    const btn = createEl(doc, 'button', 'ps-detail-btn');
    btn.type = 'button';
    btn.setAttribute('data-ps-action', 'save-detail');
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!currentContext || currentContext.kind !== 'pin' || !currentContext.pinId) {
        return;
      }
      const summary = buildSummary(currentContext);
      if (summary) {
        onSaveDetail(summary);
      }
    });
    wrap.appendChild(btn);
    saveBtn = btn;
    return btn;
  };

  const unmountButton = (): void => {
    if (saveBtn) {
      saveBtn.remove();
      saveBtn = null;
    }
    wrap.hidden = true;
    currentPinId = null;
  };

  const renderBadgesAndButtonText = (): void => {
    if (!currentPinId || !saveBtn) {
      return;
    }
    const typeLabel = i18n.t(currentMediaKey);
    typeBadge.textContent = typeLabel;
    const btnLabel = i18n.t('detail.saveWithType', { type: typeLabel });
    saveBtn.textContent = btnLabel;
    saveBtn.setAttribute('aria-label', btnLabel);
    saveBtn.setAttribute('data-ps-pin-id', currentPinId);

    const status = dedupStore.getStatus(currentPinId);
    if (status === 'complete') {
      const label = i18n.t('detail.saved');
      savedBadge.setAttribute('data-ps-badge', 'saved');
      savedBadge.textContent = label;
      savedBadge.setAttribute('aria-label', label);
      savedBadge.hidden = false;
    } else if (status === 'partial') {
      const rec = dedupStore.getRecord(currentPinId);
      const savedCount = rec?.savedMediaKeys.length ?? 0;
      const totalCount = rec?.totalMedia ?? 0;
      const label = i18n.t('detail.partial', { saved: savedCount, total: totalCount });
      savedBadge.setAttribute('data-ps-badge', 'partial');
      savedBadge.textContent = label;
      savedBadge.setAttribute('aria-label', label);
      savedBadge.hidden = false;
    } else {
      savedBadge.removeAttribute('data-ps-badge');
      savedBadge.textContent = '';
      savedBadge.hidden = true;
    }
  };

  const resolveDetailMeta = (pinId: string) => {
    const cachedPin = getCachedPin(pinId);
    const pagePin = extractPagePin(pinId);
    const rawPin = mergeRawPins(cachedPin, pagePin);
    const trustHeadMeta = isHeadMetaTrusted(pinId);
    const ld = trustHeadMeta ? extractJsonLdMeta(doc) : undefined;
    const og = trustHeadMeta ? extractOgMeta(doc) : undefined;
    const validOgImage =
      og?.imageUrl && isValidDetailImageUrl(og.imageUrl) ? og.imageUrl : undefined;
    const validOgVideo =
      og?.videoUrl && isValidDetailVideoUrl(og.videoUrl) ? og.videoUrl : undefined;
    const validLdImage =
      ld?.imageUrl && isValidDetailImageUrl(ld.imageUrl) ? ld.imageUrl : undefined;
    return { cachedPin, pagePin, rawPin, ld, og, validOgImage, validOgVideo, validLdImage };
  };

  const buildSummary = (context: PageContext): PinSummary | null => {
    if (context.kind !== 'pin' || !context.pinId) {
      return null;
    }
    const pinId = context.pinId;
    const { rawPin, ld, og, validOgImage, validOgVideo, validLdImage } = resolveDetailMeta(pinId);
    const heading = doc.querySelector('[data-test-id="CloseupDetails"] h1, main h1');
    const title =
      cleanDetailTitle(nonEmptyString(rawPin?.title)) ??
      cleanDetailTitle(nonEmptyString(rawPin?.grid_title)) ??
      cleanDetailTitle(nonEmptyString(rawPin?.seo_title)) ??
      cleanDetailTitle(nonEmptyString(ld?.title)) ??
      cleanDetailTitle(nonEmptyString(heading?.textContent)) ??
      cleanDetailTitle(nonEmptyString(og?.title));
    const author =
      nonEmptyString(rawPin?.pinner?.full_name) ??
      nonEmptyString(rawPin?.pinner?.username) ??
      nonEmptyString(rawPin?.native_creator?.full_name) ??
      nonEmptyString(rawPin?.native_creator?.username) ??
      nonEmptyString(ld?.author) ??
      nonEmptyString(og?.author);
    const boardName =
      nonEmptyString(rawPin?.board?.name) ??
      nonEmptyString(og?.boardName) ??
      nonEmptyString(context.boardName);
    const thumbnailUrl = findBestDetailThumbnail(doc, pinId) ?? validOgImage ?? validLdImage;
    const mediaInfo = detectMediaHint(doc, rawPin, validOgVideo, pinId);

    return {
      pinId,
      pinIdKind: context.pinIdKind ?? (pinId.startsWith('e1_') ? 'obfuscated' : 'numeric'),
      sourceLabel: nonEmptyString(context.sourceLabel) ?? 'Pin',
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      ...(boardName ? { boardName } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      mediaHint: mediaInfo.hint,
      detailUrl: doc.defaultView?.location.href,
    };
  };

  const update = (context: PageContext): void => {
    currentContext = context;
    if (context.kind !== 'pin' || !context.pinId) {
      unmountButton();
      return;
    }
    const pinId = context.pinId;
    const { cachedPin, pagePin, rawPin, validOgImage, validOgVideo, validLdImage } =
      resolveDetailMeta(pinId);

    const hasPositiveMediaSignal =
      Boolean(cachedPin) ||
      Boolean(pagePin) ||
      hasValidDomDetailMedia(doc, pinId) ||
      Boolean(validOgImage || validOgVideo || validLdImage);

    if (!hasPositiveMediaSignal) {
      unmountButton();
      return;
    }

    const mediaInfo = detectMediaHint(doc, rawPin, validOgVideo, pinId);
    if (mediaInfo.isGifMp4) {
      currentMediaKey = 'media.gifMp4';
    } else if (mediaInfo.isHls) {
      currentMediaKey = 'media.hls';
    } else if (mediaInfo.hint === 'gif') {
      currentMediaKey = 'media.gif';
    } else if (mediaInfo.hint === 'video') {
      currentMediaKey = 'media.video';
    } else if (mediaInfo.hint === 'carousel') {
      currentMediaKey = 'media.carousel';
    } else if (mediaInfo.hint === 'story') {
      currentMediaKey = 'media.story';
    } else {
      currentMediaKey = 'media.image';
    }

    currentPinId = pinId;
    ensureButton();
    renderBadgesAndButtonText();
    wrap.hidden = false;
  };

  const syncSavedState = (): void => {
    if (currentPinId && saveBtn) {
      renderBadgesAndButtonText();
    }
  };

  wrap.appendChild(badges);
  shadowRoot.appendChild(wrap);

  const unsubI18n = i18n.subscribe(() => {
    if (currentPinId && saveBtn) {
      renderBadgesAndButtonText();
    }
  });

  return {
    element: wrap,
    update,
    syncSavedState,
    buildSummary,
    isVisible: () => !wrap.hidden && saveBtn !== null,
    destroy(): void {
      unsubI18n();
      unmountButton();
      wrap.remove();
    },
  };
}

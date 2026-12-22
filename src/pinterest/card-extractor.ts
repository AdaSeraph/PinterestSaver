import type { PageContext, PinIdKind, PinSummary } from '../core/types';
import {
  isExcludedPinterestHost,
  isPinterestHost,
  parsePinimgUrl,
  parsePinUrl,
} from '../core/url-parser';

export interface ExtractCardOptions {
  inMoreIdeas?: boolean;
}

const EXTENSION_CONTAINER_SELECTOR =
  '#pinterest-saver-root, [data-ps-host], [data-ps-overlay], [data-ps-toast]';

const AVATAR_CONTAINER_TEST_ID_RE =
  /(?:^|[-_])(?:avatar|user[-_]avatar|profile[-_]image|creator[-_](?:avatar|profile|icon|photo)|pinner[-_](?:avatar|profile|icon|photo))(?:-|$|_)/i;
const TITLE_SKIP_TEST_ID_RE =
  /(?:^|[-_])(?:avatar|user[-_]avatar|profile[-_]image|creator[-_](?:avatar|profile|icon|photo)|pinner[-_](?:avatar|profile|icon|photo)|follower|followers|following|save|action|badge|duration|video[-_]time|count)(?:[-_]|$)/i;
const TITLE_STRIP_SELECTOR = `${EXTENSION_CONTAINER_SELECTOR}, [data-ps-badge], [data-ps-action], button, [role="button"], [aria-hidden="true"], time, svg, script, style, noscript`;
const TITLE_STRIP_TEST_ID_RE =
  /(?:^|[-_])(?:avatar|profile[-_]image|user[-_]avatar|creator[-_](?:avatar|profile|icon|photo)|pinner[-_](?:avatar|profile|icon|photo)|count|counts|follower|followers|following|save|actions|badge|badges|duration|video[-_]time|action[-_](?:bar|btn|button|buttons|menu|icon|row|panel|controls?|wrap|wrapper)|(?:more|board|pin|header)[-_]actions?)(?:$|[-_])/i;
const AUTHOR_STRIP_TEST_ID_RE =
  /(?:^|[-_])(?:avatar|user[-_]avatar|profile[-_]image|creator[-_](?:avatar|icon|photo)|pinner[-_](?:avatar|icon|photo)|count|counts|follower|followers|following|save|saved|badge|badges|duration|video[-_]time|actions|action[-_](?:bar|btn|button|buttons|menu|icon|row|panel|controls?|wrap|wrapper)|(?:more|board|pin|header)[-_]actions?)(?:$|[-_])/i;
const CAPTION_TEST_ID_RE =
  /(?:^|[-_])(?:pin[-_]title|pin[-_]rep[-_]title|desc|description|caption)(?:$|[-_])/i;
const VIDEO_BADGE_TEST_ID_RE = /(?:video-time|video-duration|duration|play-button|video-badge)/i;
const GIF_TEST_ID_RE = /(?:^|-)gif(?:-|$)/i;
const CAROUSEL_TEST_ID_RE = /(?:carousel|slide-indicator)/i;
const STORY_TEST_ID_RE = /(?:story-pin|idea-pin)/i;
const NON_IMAGE_PINIMG_HOST_RE = /^(?:[a-z0-9-]+\.)*[vs]\d*\.pinimg\.com$/i;
const BANNED_THUMB_PATH_RE =
  /\/(?:avatars?|webapp|favicon|sprites?|emoji)(?:\/|$)|\/\d+x\d*_rs(?:\/|$)|\/_rs(?:\/|$)/i;
const EXPLICIT_PIXEL_DIM_RE = /^\d+(?:\.\d+)?(?:px)?$/i;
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
const URL_WIDTH_PATH_RE = /\/(\d+)x(?:\d+)?(?:_rs)?\//i;

const HTTP_SCHEME_RE = /^https?:\/\//i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const COLLAPSE_WS_RE = /\s+/g;
const STRIP_WRAPPER_PREFIX_RES: readonly RegExp[] = [
  /^this contains an image of:\s*/i,
  /^pin page:\s*/i,
  /^图钉图片[：:]\s*/,
];
const TRAILING_PUNCT_RE = /[.!…:。！：]+$/;

const DURATION_TEXT_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const SLIDE_COUNTER_RE = /^(\d{1,2})\s*\/\s*(\d{1,2})$/;
const PURE_PUNCT_RE = /^[\s·•.,:;!?|/\\\-_~`'"()[\]{}<>*+#@%^&+=]+$/;
const GIF_BADGE_TEXT_RE = /^(?:GIF|动图)$/i;
const GIF_BADGE_ARIA_RE = /\bGIF\b/;
const VIDEO_BADGE_ARIA_RE = /\b(?:play video|video pin|duration)\b/i;
const VIDEO_BADGE_ARIA_ZH_RE = /视频|播放/;
const CAROUSEL_BADGE_ARIA_RE = /\b(?:carousel|slide \d+ of \d+|carousel pin)\b/i;
const CAROUSEL_BADGE_ARIA_ZH_RE = /轮播|多图/;
const STORY_BADGE_TEXT_RE = /^(?:idea pin|story pin|灵感 pin)$/i;

const NOISE_TITLE_TEXT: ReadonlySet<string> = new Set([
  'pin',
  'pin page',
  'save',
  'saved',
  'save pin',
  'saving',
  'save to board',
  'select board',
  'more',
  'more actions',
  'more options',
  'more ideas',
  'pinterest',
  'image',
  'photo',
  'picture',
  'pin image',
  'video',
  'video pin',
  'gif',
  'carousel',
  'idea pin',
  'story pin',
  'open',
  'view',
  'view pin',
  'share',
  'send',
  'close',
  'download',
  'visit',
  'visit site',
  'follow',
  'following',
  'shop',
  'sponsored',
  'ad',
  'promoted',
  'untitled',
  'thumbnail',
  'created by',
  'promoted by',
  '图钉',
  '保存',
  '已保存',
  '保存图钉',
  '保存中',
  '保存到画板',
  '选择画板',
  '更多',
  '更多操作',
  '更多选项',
  '更多灵感',
  '更多想法',
  '图片',
  '照片',
  '图像',
  '视频',
  '动图',
  'gif 动图',
  '轮播',
  '轮播图',
  '灵感 pin',
  '打开',
  '查看',
  '查看详情',
  '分享',
  '发送',
  '关闭',
  '下载',
  '访问',
  '访问网站',
  '关注',
  '已关注',
  '推广',
  '广告',
  '赞助',
  '未命名',
  '缩略图',
]);

interface PinRef {
  id: string;
  kind: PinIdKind;
  detailUrl: string;
  anchor?: Element;
}

interface RankedAnchorPin extends PinRef {
  rank: readonly [number, number, number, number];
}

interface ThumbnailCandidate {
  normalizedUrl: string;
  img?: Element;
  rank: readonly [number, number, number, number, number];
}

interface ThumbnailInfo {
  thumbnailUrl?: string;
  primaryImg?: Element;
  hasContentImage: boolean;
}

function isControlOrInvisibleCode(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    code === 0x2060 ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

function hasControlOrInvisibleChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (isControlOrInvisibleCode(value.charCodeAt(i))) {
      return true;
    }
  }
  return false;
}

function stripControlAndInvisibleChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else if (!isControlOrInvisibleCode(code)) {
      out += value[i] ?? '';
    }
  }
  return out;
}

function isInsidePluginHost(el: Element): boolean {
  let curr: Element | null = el;
  while (curr) {
    if (
      curr.matches(EXTENSION_CONTAINER_SELECTOR) ||
      curr.hasAttribute('data-ps-action') ||
      curr.hasAttribute('data-ps-badge')
    ) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function toKebabTokens(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2');
}

function isCaptionTestId(el: Element): boolean {
  const testId = el.getAttribute('data-test-id');
  return testId !== null && CAPTION_TEST_ID_RE.test(toKebabTokens(testId));
}

function hasCaptionAncestor(el: Element, cardEl: Element): boolean {
  let curr: Element | null = el;
  while (curr) {
    if (isCaptionTestId(curr)) {
      return true;
    }
    if (curr === cardEl) {
      break;
    }
    curr = curr.parentElement;
  }
  return false;
}

function hasAncestorTestIdMatching(el: Element, pattern: RegExp, stopAt?: Element): boolean {
  let curr: Element | null = el;
  while (curr && curr !== stopAt) {
    const testId = curr.getAttribute('data-test-id');
    if (testId && pattern.test(toKebabTokens(testId))) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function rawLowerHostname(raw: string): string {
  return raw.trim().toLowerCase();
}

function stripTrailingDot(host: string): string {
  return host.replace(/\.$/, '');
}

function getSafePinterestOrigin(doc: Document | null, pageContext: PageContext): string {
  const ctxHost = rawLowerHostname(pageContext.hostname ?? '');
  if (ctxHost && isPinterestHost(ctxHost) && !isExcludedPinterestHost(ctxHost)) {
    return `https://${stripTrailingDot(ctxHost)}`;
  }

  try {
    const baseUri = doc?.baseURI;
    if (typeof baseUri === 'string' && HTTP_SCHEME_RE.test(baseUri)) {
      const parsed = new URL(baseUri);
      const baseHost = rawLowerHostname(parsed.hostname);
      if (
        !parsed.username &&
        !parsed.password &&
        !parsed.port &&
        isPinterestHost(baseHost) &&
        !isExcludedPinterestHost(baseHost)
      ) {
        return `https://${stripTrailingDot(baseHost)}`;
      }
    }
  } catch {
    // Fall back to canonical www.pinterest.com.
  }

  return 'https://www.pinterest.com';
}

function buildNormalizedDetailUrl(
  candidateForParse: string,
  origin: string,
  fallbackId: string,
): { detailUrl: string; isPrimaryPath: boolean } {
  try {
    const parsed = candidateForParse.startsWith('/')
      ? new URL(candidateForParse, origin)
      : new URL(candidateForParse);
    const trimmed = parsed.pathname.slice(1).replace(/\/$/, '');
    const segs = trimmed ? trimmed.split('/') : [];
    const pinSeg = segs[0]?.toLowerCase() === 'pin' ? segs[1] : undefined;
    if (pinSeg) {
      return {
        detailUrl: `${origin}/pin/${pinSeg}/`,
        isPrimaryPath: segs.length === 2,
      };
    }
  } catch {
    // Use fallback ID path.
  }
  return {
    detailUrl: `${origin}/pin/${fallbackId}/`,
    isPrimaryPath: false,
  };
}

function compareTuples(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

function normalizeAnchorHrefForParse(rawHref: string, origin: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || hasControlOrInvisibleChar(trimmed)) {
    return null;
  }
  if (trimmed.includes('\\')) {
    return null;
  }
  if (trimmed.startsWith('//')) {
    if (trimmed.startsWith('///')) {
      return null;
    }
    return `https:${trimmed}`;
  }
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  if (HTTP_SCHEME_RE.test(trimmed)) {
    return trimmed;
  }
  if (ANY_SCHEME_RE.test(trimmed)) {
    return null;
  }
  try {
    return new URL(trimmed, `${origin}/`).href;
  } catch {
    return null;
  }
}

function anchorWrapsMedia(anchor: Element): boolean {
  const mediaEls = anchor.querySelectorAll('img, video');
  for (const el of mediaEls) {
    if (!isInsidePluginHost(el)) {
      return true;
    }
  }
  return false;
}

function collectValidPinAnchors(cardEl: Element): Element[] {
  const anchors: Element[] = [];
  if (cardEl.matches('a[href*="pin/"]') && !isInsidePluginHost(cardEl)) {
    anchors.push(cardEl);
  }
  const descendants = cardEl.querySelectorAll('a[href*="pin/"]');
  for (const anchor of descendants) {
    if (!isInsidePluginHost(anchor)) {
      anchors.push(anchor);
    }
  }
  return anchors;
}

function resolveAnchorPin(
  cardEl: Element,
  origin: string,
): { best: PinRef; allAnchors: Element[] } | null {
  const anchors = collectValidPinAnchors(cardEl);
  let best: RankedAnchorPin | null = null;
  const validAnchors: Element[] = [];

  for (const anchor of anchors) {
    const rawHref = anchor.getAttribute('href');
    if (!rawHref) {
      continue;
    }
    const candidate = normalizeAnchorHrefForParse(rawHref, origin);
    if (!candidate) {
      continue;
    }
    const parsed = parsePinUrl(candidate);
    if (!parsed || parsed.kind === 'unknown') {
      continue;
    }

    validAnchors.push(anchor);
    const { detailUrl, isPrimaryPath } = buildNormalizedDetailUrl(candidate, origin, parsed.id);
    const rank: readonly [number, number, number, number] = [
      parsed.kind === 'numeric' ? 1 : 0,
      anchorWrapsMedia(anchor) ? 1 : 0,
      isPrimaryPath ? 1 : 0,
      cleanTitleText(anchor.getAttribute('aria-label')) ? 1 : 0,
    ];

    if (!best || compareTuples(rank, best.rank) > 0) {
      best = {
        id: parsed.id,
        kind: parsed.kind,
        detailUrl,
        anchor,
        rank,
      };
    }
  }

  if (!best) {
    return null;
  }
  return { best, allAnchors: validAnchors };
}

function resolveAttrPin(cardEl: Element, origin: string): PinRef | null {
  const candidates: Element[] = [];
  if (
    (cardEl.hasAttribute('data-pin-id') || cardEl.hasAttribute('data-test-pin-id')) &&
    !isInsidePluginHost(cardEl)
  ) {
    candidates.push(cardEl);
  }
  const descendants = cardEl.querySelectorAll('[data-pin-id], [data-test-pin-id]');
  for (const el of descendants) {
    if (!isInsidePluginHost(el)) {
      candidates.push(el);
    }
  }

  for (const el of candidates) {
    for (const attr of ['data-pin-id', 'data-test-pin-id']) {
      const raw = el.getAttribute(attr);
      if (!raw) {
        continue;
      }
      const trimmed = raw.trim();
      if (
        !trimmed ||
        (trimmed.includes('--') && !/^e1_[A-Za-z0-9_-]{1,512}$/.test(trimmed)) ||
        trimmed.includes('/') ||
        trimmed.includes('?') ||
        trimmed.includes('#') ||
        /\s/.test(trimmed) ||
        hasControlOrInvisibleChar(trimmed)
      ) {
        continue;
      }
      const parsed = parsePinUrl(`/pin/${trimmed}/`);
      if (parsed && parsed.kind !== 'unknown') {
        return {
          id: parsed.id,
          kind: parsed.kind,
          detailUrl: `${origin}/pin/${parsed.id}/`,
        };
      }
    }
  }
  return null;
}

function parseExplicitPixelDim(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!EXPLICIT_PIXEL_DIM_RE.test(trimmed)) {
    return null;
  }
  const val = Number.parseFloat(trimmed);
  return Number.isFinite(val) ? val : null;
}

function hasTinyExplicitAttr(el: Element): boolean {
  const parsedW = parseExplicitPixelDim(el.getAttribute('width'));
  if (parsedW !== null && parsedW > 0 && parsedW <= 50) {
    return true;
  }
  const parsedH = parseExplicitPixelDim(el.getAttribute('height'));
  if (parsedH !== null && parsedH > 0 && parsedH <= 50) {
    return true;
  }
  return false;
}

function hasTinyNaturalDimensions(el: Element): boolean {
  const maybeImg = el as Partial<HTMLImageElement>;
  if (
    typeof maybeImg.naturalWidth === 'number' &&
    maybeImg.naturalWidth > 0 &&
    maybeImg.naturalWidth <= 50
  ) {
    return true;
  }
  if (
    typeof maybeImg.naturalHeight === 'number' &&
    maybeImg.naturalHeight > 0 &&
    maybeImg.naturalHeight <= 50
  ) {
    return true;
  }
  return false;
}

function isDisallowedVariant(variant: string): boolean {
  const lower = variant.toLowerCase();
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
  if (widthMatch) {
    const w = Number.parseInt(widthMatch[1] ?? '0', 10);
    if (w <= 50) {
      return true;
    }
  }
  return false;
}

function parseAllowedThumbnailUrl(
  rawUrl: string,
): { normalizedUrl: string; isVwebp: boolean } | null {
  const rawTrimmed = rawUrl.trim();
  if (!rawTrimmed || rawTrimmed.startsWith('///')) {
    return null;
  }
  const trimmed = rawTrimmed.startsWith('//') ? `https:${rawTrimmed}` : rawTrimmed;
  if (!HTTP_SCHEME_RE.test(trimmed)) {
    return null;
  }
  const parsed = parsePinimgUrl(trimmed);
  if (!parsed) {
    return null;
  }

  let urlObj: URL;
  try {
    urlObj = new URL(parsed.normalizedUrl);
  } catch {
    return null;
  }
  if (NON_IMAGE_PINIMG_HOST_RE.test(urlObj.hostname)) {
    return null;
  }
  if (BANNED_THUMB_PATH_RE.test(urlObj.pathname)) {
    return null;
  }

  const segs = urlObj.pathname.slice(1).split('/').filter(Boolean);
  for (const seg of segs) {
    if (isDisallowedVariant(seg)) {
      return null;
    }
  }

  const isVwebp =
    parsed.variant.toLowerCase() === 'vwebp' || segs.some((seg) => seg.toLowerCase() === 'vwebp');
  return { normalizedUrl: parsed.normalizedUrl, isVwebp };
}

interface SrcsetEntry {
  url: string;
  width: number;
  density: number;
}

function parseSrcsetCandidates(srcset: string): SrcsetEntry[] {
  const entries: SrcsetEntry[] = [];
  let i = 0;
  const len = srcset.length;

  while (i < len) {
    while (
      i < len &&
      (srcset[i] === ' ' ||
        srcset[i] === '\t' ||
        srcset[i] === '\n' ||
        srcset[i] === '\r' ||
        srcset[i] === ',')
    ) {
      i++;
    }
    if (i >= len) {
      break;
    }

    const urlStart = i;
    while (i < len && !/\s/.test(srcset[i] ?? '')) {
      i++;
    }
    let url = srcset.slice(urlStart, i);
    const endedWithComma = url.endsWith(',');
    while (url.endsWith(',')) {
      url = url.slice(0, -1);
    }

    let width = 0;
    let density = 0;
    if (!endedWithComma) {
      const descStart = i;
      while (i < len && srcset[i] !== ',') {
        i++;
      }
      const desc = srcset.slice(descStart, i).trim();
      if (desc) {
        const match = /^(\d+(?:\.\d+)?)(w|x)$/i.exec(desc);
        if (match) {
          const val = Number.parseFloat(match[1] ?? '0');
          if (Number.isFinite(val) && val > 0) {
            if ((match[2] ?? '').toLowerCase() === 'w') {
              width = val;
            } else {
              density = val;
            }
          }
        }
      }
      if (i < len && srcset[i] === ',') {
        i++;
      }
    }

    if (url) {
      entries.push({ url, width, density });
    }
  }

  return entries;
}

function extractUrlWidthHint(url: string): number {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return 0;
  }
  if (/\/originals\//i.test(pathname)) {
    return 100000;
  }
  const match = URL_WIDTH_PATH_RE.exec(pathname);
  if (match) {
    const val = Number.parseInt(match[1] ?? '0', 10);
    if (Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  return 0;
}

function extractThumbnailInfo(cardEl: Element, primaryAnchor?: Element): ThumbnailInfo {
  const imgs = cardEl.querySelectorAll('img');
  let best: ThumbnailCandidate | null = null;
  let firstContentImg: Element | undefined;

  for (const img of imgs) {
    if (isInsidePluginHost(img)) {
      continue;
    }
    if (hasAncestorTestIdMatching(img, AVATAR_CONTAINER_TEST_ID_RE, cardEl)) {
      continue;
    }
    if (hasTinyExplicitAttr(img)) {
      continue;
    }

    let imgHasAllowedCandidate = false;
    const consider = (
      rawUrl: string | null | undefined,
      widthDesc: number,
      densityDesc: number,
      sourceOrder: number,
    ): void => {
      if (!rawUrl) {
        return;
      }
      const allowed = parseAllowedThumbnailUrl(rawUrl);
      if (!allowed) {
        return;
      }
      imgHasAllowedCandidate = true;
      const inPrimaryBonus = primaryAnchor && primaryAnchor.contains(img) ? 1 : 0;
      const effectiveWidth = Math.max(widthDesc, extractUrlWidthHint(allowed.normalizedUrl));
      const rank: readonly [number, number, number, number, number] = [
        allowed.isVwebp ? 0 : 1,
        effectiveWidth,
        widthDesc,
        densityDesc,
        sourceOrder + inPrimaryBonus * 0.1,
      ];
      if (!best || compareTuples(rank, best.rank) > 0) {
        best = {
          normalizedUrl: allowed.normalizedUrl,
          img,
          rank,
        };
      }
    };

    const srcset = img.getAttribute('srcset');
    if (srcset) {
      for (const entry of parseSrcsetCandidates(srcset)) {
        consider(entry.url, entry.width, entry.density, 3);
      }
    }

    if (!hasTinyNaturalDimensions(img)) {
      const maybeImg = img as Partial<HTMLImageElement>;
      const currentSrc = typeof maybeImg.currentSrc === 'string' ? maybeImg.currentSrc : '';
      if (currentSrc) {
        consider(currentSrc, 0, 0, 2);
      }

      const srcAttr = img.getAttribute('src');
      if (srcAttr) {
        consider(srcAttr, 0, 0, 1);
      } else if (typeof maybeImg.src === 'string' && maybeImg.src) {
        consider(maybeImg.src, 0, 0, 1);
      }
    }

    if (imgHasAllowedCandidate && !firstContentImg) {
      firstContentImg = img;
    }
  }

  if (!best) {
    const videos = cardEl.querySelectorAll('video');
    for (const video of videos) {
      if (isInsidePluginHost(video)) {
        continue;
      }
      const poster = video.getAttribute('poster');
      if (!poster) {
        continue;
      }
      const allowed = parseAllowedThumbnailUrl(poster);
      if (!allowed) {
        continue;
      }
      const rank: readonly [number, number, number, number, number] = [
        allowed.isVwebp ? 0 : 1,
        extractUrlWidthHint(allowed.normalizedUrl),
        0,
        0,
        0,
      ];
      if (!best || compareTuples(rank, best.rank) > 0) {
        best = { normalizedUrl: allowed.normalizedUrl, rank };
      }
    }
  }

  const chosen = best as ThumbnailCandidate | null;
  const info: ThumbnailInfo = {
    hasContentImage: firstContentImg !== undefined,
  };
  if (chosen) {
    info.thumbnailUrl = chosen.normalizedUrl;
    if (chosen.img) {
      info.primaryImg = chosen.img;
    }
  } else if (firstContentImg) {
    info.primaryImg = firstContentImg;
  }
  return info;
}

function cleanTitleText(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  let cleaned = stripControlAndInvisibleChars(raw).replace(COLLAPSE_WS_RE, ' ').trim();
  let prev: string;
  do {
    prev = cleaned;
    for (const prefixRe of STRIP_WRAPPER_PREFIX_RES) {
      cleaned = cleaned.replace(prefixRe, '').trim();
    }
  } while (cleaned !== prev);
  if (!cleaned) {
    return undefined;
  }

  const comparison = cleaned.replace(TRAILING_PUNCT_RE, '').trim().toLowerCase();
  if (!comparison || NOISE_TITLE_TEXT.has(comparison)) {
    return undefined;
  }
  if (
    DURATION_TEXT_RE.test(cleaned) ||
    SLIDE_COUNTER_RE.test(cleaned) ||
    PURE_PUNCT_RE.test(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

function extractStrippedText(el: Element, stripTestIdRe: RegExp): string | undefined {
  if (el.getAttribute('aria-hidden') === 'true') {
    return undefined;
  }
  const clone = el.cloneNode(true);
  if (clone.nodeType !== 1) {
    return undefined;
  }
  const cloneEl = clone as Element;
  const removeNodes = cloneEl.querySelectorAll(`${TITLE_STRIP_SELECTOR}, [data-test-id]`);
  for (const node of removeNodes) {
    if (node.matches(TITLE_STRIP_SELECTOR)) {
      node.remove();
      continue;
    }
    const testId = node.getAttribute('data-test-id');
    if (testId && stripTestIdRe.test(toKebabTokens(testId))) {
      node.remove();
    }
  }
  return cleanTitleText(cloneEl.textContent);
}

function hasAriaHiddenAncestor(el: Element, cardEl: Element): boolean {
  let curr: Element | null = el;
  while (curr) {
    if (curr.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    if (curr === cardEl) {
      break;
    }
    curr = curr.parentElement;
  }
  return false;
}

function isIgnoredForTitle(el: Element, cardEl: Element): boolean {
  if (isInsidePluginHost(el)) {
    return true;
  }
  let curr: Element | null = el;
  while (curr) {
    if (curr.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    if (curr !== cardEl) {
      const tag = curr.tagName.toUpperCase();
      if (
        tag === 'BUTTON' ||
        tag === 'TIME' ||
        tag === 'SVG' ||
        tag === 'SCRIPT' ||
        tag === 'STYLE' ||
        tag === 'NOSCRIPT' ||
        curr.getAttribute('role') === 'button'
      ) {
        return true;
      }
      const testId = curr.getAttribute('data-test-id');
      if (testId && TITLE_SKIP_TEST_ID_RE.test(toKebabTokens(testId))) {
        return true;
      }
    }
    if (curr === cardEl) {
      break;
    }
    curr = curr.parentElement;
  }
  return false;
}

function extractCardTitle(
  cardEl: Element,
  anchorInfo: { best: PinRef; allAnchors: Element[] } | null,
  primaryImg?: Element,
): string | undefined {
  if (anchorInfo?.best.anchor) {
    const label = cleanTitleText(anchorInfo.best.anchor.getAttribute('aria-label'));
    if (label) {
      return label;
    }
  }
  if (anchorInfo) {
    for (const anchor of anchorInfo.allAnchors) {
      const label = cleanTitleText(anchor.getAttribute('aria-label'));
      if (label) {
        return label;
      }
    }
  }

  if (primaryImg && !hasTinyNaturalDimensions(primaryImg)) {
    const alt = cleanTitleText(primaryImg.getAttribute('alt'));
    if (alt) {
      return alt;
    }
  }
  const imgs = cardEl.querySelectorAll('img');
  for (const img of imgs) {
    if (
      isInsidePluginHost(img) ||
      hasAncestorTestIdMatching(img, AVATAR_CONTAINER_TEST_ID_RE, cardEl) ||
      hasTinyExplicitAttr(img) ||
      hasTinyNaturalDimensions(img)
    ) {
      continue;
    }
    const alt = cleanTitleText(img.getAttribute('alt'));
    if (alt) {
      return alt;
    }
  }

  const captionSelectors = [
    '[data-test-id="pin-title"], [data-test-id="pinTitle"], [data-test-id="pinRepTitle"], [data-test-id="desc"]',
    'h2, h3, h4, figcaption',
  ];
  for (const selector of captionSelectors) {
    const els = cardEl.querySelectorAll(selector);
    for (const el of els) {
      if (isIgnoredForTitle(el, cardEl)) {
        continue;
      }
      const text = extractStrippedText(el, TITLE_STRIP_TEST_ID_RE);
      if (text) {
        return text;
      }
    }
  }

  const leafCandidates = cardEl.querySelectorAll('span, p, div');
  for (const el of leafCandidates) {
    if (el.children.length > 0 || isIgnoredForTitle(el, cardEl)) {
      continue;
    }
    const text = cleanTitleText(el.textContent);
    if (text) {
      return text;
    }
  }

  return undefined;
}

function isBadgeAriaCandidate(el: Element, cardEl: Element): boolean {
  if (isInsidePluginHost(el)) {
    return false;
  }
  const tag = el.tagName.toUpperCase();
  if (tag === 'IMG' || tag === 'VIDEO' || (tag === 'A' && el.hasAttribute('href'))) {
    return false;
  }
  if (el.querySelector('a[href*="pin/"], img, video')) {
    return false;
  }
  if (hasCaptionAncestor(el, cardEl)) {
    return false;
  }
  if (hasAncestorTestIdMatching(el, AVATAR_CONTAINER_TEST_ID_RE, cardEl)) {
    return false;
  }
  return true;
}

function hasLeafBadgeText(el: Element, cardEl: Element): string | null {
  if (el.children.length > 0) {
    return null;
  }
  if (el.querySelector('a[href*="pin/"], img, video')) {
    return null;
  }
  if (hasCaptionAncestor(el, cardEl)) {
    return null;
  }
  const text = (el.textContent ?? '').replace(COLLAPSE_WS_RE, ' ').trim();
  return text || null;
}

function detectMediaHint(
  cardEl: Element,
  thumbnailUrl: string | undefined,
  hasContentImage: boolean,
): NonNullable<PinSummary['mediaHint']> {
  const allEls = cardEl.querySelectorAll('*');
  let hasVideoTag = false;
  let hasVideoIndicator = false;
  let hasGifIndicator = false;
  let hasCarouselIndicator = false;
  let hasStoryIndicator = false;

  if (thumbnailUrl && parsePinimgUrl(thumbnailUrl)?.ext === 'gif') {
    hasGifIndicator = true;
  }

  for (const el of allEls) {
    if (isInsidePluginHost(el)) {
      continue;
    }
    const tag = el.tagName.toUpperCase();
    if (tag === 'VIDEO') {
      hasVideoTag = true;
    }

    const testId = el.getAttribute('data-test-id') ?? '';
    if (testId) {
      if (VIDEO_BADGE_TEST_ID_RE.test(testId)) {
        hasVideoIndicator = true;
      }
      if (GIF_TEST_ID_RE.test(testId)) {
        hasGifIndicator = true;
      }
      if (CAROUSEL_TEST_ID_RE.test(testId)) {
        hasCarouselIndicator = true;
      }
      if (STORY_TEST_ID_RE.test(testId)) {
        hasStoryIndicator = true;
      }
    }

    if (el.getAttribute('role') === 'tablist') {
      let tabCount = 0;
      for (const child of el.querySelectorAll('button, [role="tab"]')) {
        if (!isInsidePluginHost(child)) {
          tabCount++;
        }
      }
      if (tabCount >= 2) {
        hasCarouselIndicator = true;
      }
    }

    if ((tag === 'SPAN' || tag === 'DIV' || tag === 'TIME') && !hasCaptionAncestor(el, cardEl)) {
      const badgeText = hasLeafBadgeText(el, cardEl);
      if (badgeText) {
        if (DURATION_TEXT_RE.test(badgeText)) {
          hasVideoIndicator = true;
        }
        if (tag !== 'TIME' && GIF_BADGE_TEXT_RE.test(badgeText)) {
          hasGifIndicator = true;
        }
        if (tag !== 'TIME') {
          const counterMatch = SLIDE_COUNTER_RE.exec(badgeText);
          if (counterMatch) {
            const current = Number.parseInt(counterMatch[1] ?? '0', 10);
            const total = Number.parseInt(counterMatch[2] ?? '0', 10);
            if (total >= 2 && current >= 1 && current <= total) {
              hasCarouselIndicator = true;
            }
          }
          if (STORY_BADGE_TEXT_RE.test(badgeText)) {
            hasStoryIndicator = true;
          }
        }
      }
    }

    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && isBadgeAriaCandidate(el, cardEl)) {
      if (VIDEO_BADGE_ARIA_RE.test(ariaLabel) || VIDEO_BADGE_ARIA_ZH_RE.test(ariaLabel)) {
        hasVideoIndicator = true;
      }
      if (GIF_BADGE_ARIA_RE.test(ariaLabel)) {
        hasGifIndicator = true;
      }
      if (CAROUSEL_BADGE_ARIA_RE.test(ariaLabel) || CAROUSEL_BADGE_ARIA_ZH_RE.test(ariaLabel)) {
        hasCarouselIndicator = true;
      }
    }
  }

  if (hasVideoIndicator) return 'video';
  if (hasGifIndicator) return 'gif';
  if (hasVideoTag) return 'video';
  if (hasCarouselIndicator) return 'carousel';
  if (hasStoryIndicator) return 'story';
  if (thumbnailUrl !== undefined || hasContentImage) return 'image';
  return 'unknown';
}

function extractCardAuthor(cardEl: Element): string | undefined {
  const els = cardEl.querySelectorAll(
    '[data-test-id="creator-profile-name"], [data-test-id="pinner-name"]',
  );
  for (const el of els) {
    if (isInsidePluginHost(el) || hasAriaHiddenAncestor(el, cardEl)) {
      continue;
    }
    const text = extractStrippedText(el, AUTHOR_STRIP_TEST_ID_RE);
    if (text) {
      return text;
    }
  }
  return undefined;
}

export function extractCardSummary(
  cardEl: Element,
  pageContext: PageContext,
  options?: ExtractCardOptions,
): PinSummary | null {
  if (isInsidePluginHost(cardEl)) {
    return null;
  }

  const origin = getSafePinterestOrigin(cardEl.ownerDocument, pageContext);
  const anchorInfo = resolveAnchorPin(cardEl, origin);
  const pinRef = anchorInfo?.best ?? resolveAttrPin(cardEl, origin);
  if (!pinRef) {
    return null;
  }

  const thumbInfo = extractThumbnailInfo(cardEl, pinRef.anchor);
  const title = extractCardTitle(cardEl, anchorInfo, thumbInfo.primaryImg);
  const author = extractCardAuthor(cardEl);
  const mediaHint = detectMediaHint(cardEl, thumbInfo.thumbnailUrl, thumbInfo.hasContentImage);
  const inMoreIdeas = options?.inMoreIdeas === true;

  const summary: PinSummary = {
    pinId: pinRef.id,
    pinIdKind: pinRef.kind,
    sourceLabel: pageContext.sourceLabel,
    mediaHint,
  };

  if (title) summary.title = title;
  if (!inMoreIdeas && pageContext.boardName) summary.boardName = pageContext.boardName;
  if (author) summary.author = author;
  if (thumbInfo.thumbnailUrl) summary.thumbnailUrl = thumbInfo.thumbnailUrl;
  if (pinRef.detailUrl) summary.detailUrl = pinRef.detailUrl;
  if (inMoreIdeas) summary.inMoreIdeas = true;

  return summary;
}

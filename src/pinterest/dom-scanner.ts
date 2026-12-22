import type { PageContext, PinSummary } from '../core/types';
import { parsePinimgUrl, parsePinUrl } from '../core/url-parser';
import { extractCardSummary } from './card-extractor';
import { detectPageContext } from './page-context';

export interface DiscoveredCard {
  element: Element;
  summary: PinSummary;
}

export interface DomScannerCallbacks {
  onCardAdded?: (cardEl: Element, summary: PinSummary) => void;
  onCardRemoved?: (cardEl: Element, prevSummary: PinSummary) => void;
  onCardUpdated?: (cardEl: Element, summary: PinSummary, prevSummary: PinSummary) => void;
}

export interface GetLoadedPinsOptions {
  /** Default false: excludes board "More Ideas" pins when pageContext.kind === 'board'. */
  includeMoreIdeas?: boolean;
}

export type ScannerBatchMode = 'microtask' | 'raf' | 'timeout';

export interface DomScannerOptions {
  /** Defaults to detectPageContext(getDocUrl(doc), doc). */
  pageContext?: PageContext;
  /** Fixed-window coalesce ms (> 0 uses setTimeout without resetting deadline). Default: 0. */
  debounceMs?: number;
  /** Batch scheduler when debounceMs is 0/undefined. Default: 'microtask'. */
  batchMode?: ScannerBatchMode;
  /** Perform an initial synchronous scan inside createDomScanner(). Default: true. */
  scanOnInit?: boolean;
  /** Optional sink for errors thrown by user callbacks (errors are always caught/isolated). */
  onCallbackError?: (error: unknown) => void;
}

export interface DomScanner {
  refresh(): void;
  rescan(pageContext?: PageContext): void;
  getLoadedPins(opts?: GetLoadedPinsOptions): PinSummary[];
  getCardElementsByPinId(pinId: string): Element[];
  getSummaryForElement(el: Element): PinSummary | null;
  findCardForTarget(node: Node | null): DiscoveredCard | null;
  getPageContext(): PageContext;
  destroy(): void;
}

interface TrackedEntry {
  element: Element;
  pinId: string;
  summary: PinSummary;
  fingerprint: string;
  announced: boolean;
}

type PinIdOwnership = { kind: 'none' } | { kind: 'single'; pinId: string } | { kind: 'multiple' };

interface MoreIdeasMarkers {
  sections: Element[];
  dividers: Element[];
}

const EXTENSION_CONTAINER_SELECTOR =
  '#pinterest-saver-root, [data-ps-host], [data-ps-overlay], [data-ps-toast]';
const PRIMARY_CARD_SELECTOR =
  '[data-test-id="pinWrapper"], [data-test-id="pin"], [data-test-id*="gated-pin"]';
const NON_CARD_TAGS: ReadonlySet<string> = new Set([
  'IMG',
  'VIDEO',
  'INPUT',
  'BUTTON',
  'SVG',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
]);
const GATED_EXCLUDED_TEST_ID_RE =
  /(?:^|-)(?:grid|feed|list|section|container|header|footer|toolbar|button|title|label|badge|icon|count|text|link|overlay)(?:-|$)/i;
const FALLBACK_STOP_TAGS: ReadonlySet<string> = new Set([
  'HTML',
  'BODY',
  'MAIN',
  'SECTION',
  'HEADER',
  'FOOTER',
  'NAV',
  'ASIDE',
  'UL',
  'OL',
  'TABLE',
  'TBODY',
  'THEAD',
  'FORM',
]);
const FALLBACK_STOP_ROLES: ReadonlySet<string> = new Set([
  'main',
  'grid',
  'list',
  'feed',
  'region',
]);
const FALLBACK_PROMOTE_TAGS: ReadonlySet<string> = new Set(['ARTICLE', 'LI', 'FIGURE']);
const FALLBACK_PROMOTE_ROLES: ReadonlySet<string> = new Set(['listitem', 'gridcell']);
const FALLBACK_SELF_STOP_TEST_ID_RE =
  /(?:^|[-_])(?:board-header|boardheader|grid|feed|list|section|header|footer|nav|toolbar|results|masonry)(?:$|[-_])/i;
const FALLBACK_DESCENDANT_BLOCK_TEST_ID_RE =
  /(?:^|[-_])(?:board-header|boardheader|grid|feed|results|masonry)(?:$|[-_])/i;
const LAYOUT_CONTAINER_TOKEN_RE =
  /(?:^|[-_])(?:grid|feed|list|board|results|masonry|page|section|main|content)(?:$|[-_])/i;
const SINGLE_CARD_NOUNS: ReadonlySet<string> = new Set([
  'item',
  'card',
  'cell',
  'tile',
  'rep',
  'entry',
]);
const MORE_IDEAS_TEST_ID_RE = /more[-_]?ideas/i;
const MORE_IDEAS_LABEL_RE =
  /^(?:more\s*ideas(?:\s+for\s+(?:this board|your board|you))?|plus\s*d['’]id[eé]es|m[aá]s\s*ideas|mehr\s*ideen|更多灵感|更多想法|更多点子|更多靈感|更多點子)\s*[:：]?$/i;
const MORE_IDEAS_KEYWORD_RE =
  /(?:more\s*ideas|plus\s*d['’]id[eé]es|m[aá]s\s*ideas|mehr\s*ideen|更多灵感|更多想法|更多点子|更多靈感|更多點子)/i;
const EXCLUDED_MORE_IDEAS_CONTROL_TOKEN_RE =
  /(?:^|[-_])(?:tab|button|btn|link|nav|cta|banner|badge|tooltip|icon|empty|modal|toast|promo|popover|chip|pill)(?:[-_]|$)/i;
const EXCLUDED_MORE_IDEAS_PANEL_TOKEN_RE = /(?:^|[-_])panel(?:[-_]|$)/i;
const MORE_IDEAS_DIVIDER_TEST_ID_RE = /(?:^|[-_])(?:divider|header|heading|title)(?:[-_]|$)/i;
const DIVIDER_MEDIA_STOP_TAGS: ReadonlySet<string> = new Set([
  'HTML',
  'BODY',
  'MAIN',
  'SECTION',
  'ARTICLE',
  'UL',
  'OL',
]);
const SCOPED_MORE_IDEAS_CONTAINER_TAGS: ReadonlySet<string> = new Set([
  'SECTION',
  'MAIN',
  'ASIDE',
  'ARTICLE',
  'UL',
  'OL',
]);
const BOARD_HEADER_TEST_ID_RE = /(?:^|[-_])board[-_]?header(?:$|[-_])/i;
const BOARD_DIVIDER_STOP_CONTAINER_RE =
  /(?:^|[-_\s])(?:page|shell|empty[-_]?state|tab[-_]?panel|intro|banner|hero|collage|header)(?:$|[-_\s])/i;
const NEUTRAL_WRAPPER_SUFFIX_TOKENS: ReadonlySet<string> = new Set([
  'wrap',
  'wrapper',
  'inner',
  'outer',
  'box',
]);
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
const INTERACTIVE_TAGS: ReadonlySet<string> = new Set([
  'A',
  'BUTTON',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'LABEL',
]);
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set(['tab', 'button', 'link']);
const SKIP_TEXT_WALK_TAGS: ReadonlySet<string> = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
]);
const HEADING_TAGS: ReadonlySet<string> = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const HTTP_SCHEME_RE = /^https?:\/\//i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const COLLAPSE_WS_RE = /\s+/g;

const OBSERVED_ATTRIBUTES = [
  'href',
  'src',
  'srcset',
  'poster',
  'alt',
  'aria-label',
  'title',
  'data-test-id',
  'data-pin-id',
  'data-test-pin-id',
  'role',
];

function getDocUrl(doc: Document): string {
  try {
    if (doc.location?.href) {
      return doc.location.href;
    }
  } catch {
    // Ignore restricted location.
  }
  try {
    if (doc.defaultView?.location?.href) {
      return doc.defaultView.location.href;
    }
  } catch {
    // Ignore restricted view location.
  }
  return doc.URL || '';
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1;
}

function isExtensionElement(el: Element): boolean {
  if (
    el.matches(EXTENSION_CONTAINER_SELECTOR) ||
    el.hasAttribute('data-ps-action') ||
    el.hasAttribute('data-ps-badge')
  ) {
    return true;
  }
  if (
    el.hasAttribute('data-ps-pin-id') &&
    !el.matches(PRIMARY_CARD_SELECTOR) &&
    !el.querySelector('a[href*="pin/"], img, video')
  ) {
    return true;
  }
  return false;
}

function isInsideExtensionUi(node: Node | null): boolean {
  let curr: Node | null = node;
  while (curr) {
    if (isElementNode(curr) && isExtensionElement(curr)) {
      return true;
    }
    curr = curr.parentNode;
  }
  return false;
}

function isExtensionAttribute(name: string | null): boolean {
  return name !== null && name.startsWith('data-ps-');
}

function getPrimaryRank(el: Element): number {
  const testId = el.getAttribute('data-test-id');
  if (!testId) {
    return 0;
  }
  if (testId === 'pinWrapper') {
    return 3;
  }
  if (testId === 'pin' || testId === 'gated-pin-rep') {
    return 2;
  }
  if (testId.includes('gated-pin')) {
    return GATED_EXCLUDED_TEST_ID_RE.test(testId) ? 0 : 1;
  }
  return 0;
}

function parseAnchorPinId(anchor: Element): string | null {
  const rawHref = anchor.getAttribute('href')?.trim();
  if (!rawHref || rawHref.startsWith('#')) {
    return null;
  }
  let candidate: string;
  if (rawHref.startsWith('//')) {
    if (rawHref.startsWith('///')) {
      return null;
    }
    candidate = `https:${rawHref}`;
  } else if (rawHref.startsWith('/')) {
    candidate = rawHref;
  } else if (HTTP_SCHEME_RE.test(rawHref)) {
    candidate = rawHref;
  } else if (ANY_SCHEME_RE.test(rawHref)) {
    return null;
  } else {
    try {
      candidate = new URL(rawHref, 'https://www.pinterest.com/').href;
    } catch {
      return null;
    }
  }
  const parsed = parsePinUrl(candidate);
  return parsed && parsed.kind !== 'unknown' ? parsed.id : null;
}

function parseAttrPinId(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    (trimmed.includes('--') && !/^e1_[A-Za-z0-9_-]{1,512}$/.test(trimmed)) ||
    trimmed.includes('/') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  const parsed = parsePinUrl(`/pin/${trimmed}/`);
  return parsed && parsed.kind !== 'unknown' ? parsed.id : null;
}

function getPinIdOwnership(el: Element, cache: WeakMap<Element, PinIdOwnership>): PinIdOwnership {
  const cached = cache.get(el);
  if (cached) {
    return cached;
  }

  let foundId: string | null = null;
  const recordId = (id: string | null): boolean => {
    if (!id) {
      return false;
    }
    if (foundId === null) {
      foundId = id;
      return false;
    }
    return foundId !== id;
  };

  if (el.tagName.toUpperCase() === 'A' && !isInsideExtensionUi(el)) {
    if (recordId(parseAnchorPinId(el))) {
      const multi: PinIdOwnership = { kind: 'multiple' };
      cache.set(el, multi);
      return multi;
    }
  }

  const anchors = el.querySelectorAll('a[href*="pin/"]');
  for (const anchor of anchors) {
    if (isInsideExtensionUi(anchor)) {
      continue;
    }
    if (recordId(parseAnchorPinId(anchor))) {
      const multi: PinIdOwnership = { kind: 'multiple' };
      cache.set(el, multi);
      return multi;
    }
  }

  if (
    (el.hasAttribute('data-pin-id') || el.hasAttribute('data-test-pin-id')) &&
    !isInsideExtensionUi(el)
  ) {
    if (
      recordId(parseAttrPinId(el.getAttribute('data-pin-id'))) ||
      recordId(parseAttrPinId(el.getAttribute('data-test-pin-id')))
    ) {
      const multi: PinIdOwnership = { kind: 'multiple' };
      cache.set(el, multi);
      return multi;
    }
  }

  const idEls = el.querySelectorAll('[data-pin-id], [data-test-pin-id]');
  for (const idEl of idEls) {
    if (isInsideExtensionUi(idEl)) {
      continue;
    }
    if (
      recordId(parseAttrPinId(idEl.getAttribute('data-pin-id'))) ||
      recordId(parseAttrPinId(idEl.getAttribute('data-test-pin-id')))
    ) {
      const multi: PinIdOwnership = { kind: 'multiple' };
      cache.set(el, multi);
      return multi;
    }
  }

  const result: PinIdOwnership =
    foundId === null ? { kind: 'none' } : { kind: 'single', pinId: foundId };
  cache.set(el, result);
  return result;
}

function isValidPinimgMediaUrl(rawUrl: string): boolean {
  const rawTrimmed = rawUrl.trim();
  if (!rawTrimmed || rawTrimmed.startsWith('///')) {
    return false;
  }
  const candidate = rawTrimmed.startsWith('//') ? `https:${rawTrimmed}` : rawTrimmed;
  if (!HTTP_SCHEME_RE.test(candidate)) {
    return false;
  }
  const parsed = parsePinimgUrl(candidate);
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
  if (BANNED_MEDIA_PATH_RE.test(urlObj.pathname)) {
    return false;
  }
  const segs = urlObj.pathname.slice(1).split('/').filter(Boolean);
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (EXPLICIT_AVATAR_VARIANTS.has(lower) || lower.endsWith('_rs')) {
      return false;
    }
    const dimMatch = VARIANT_DIMENSIONS_RE.exec(lower);
    if (dimMatch) {
      const w = Number.parseInt(dimMatch[1] ?? '0', 10);
      const h = Number.parseInt(dimMatch[2] ?? '0', 10);
      if (dimMatch[3] || w <= 50 || h <= 50) {
        return false;
      }
    }
    const widthMatch = VARIANT_WIDTH_RE.exec(lower);
    if (widthMatch && Number.parseInt(widthMatch[1] ?? '0', 10) <= 50) {
      return false;
    }
  }
  return true;
}

function extractSrcsetUrls(srcset: string): string[] {
  const urls: string[] = [];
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
    const start = i;
    while (i < len && !/\s/.test(srcset[i] ?? '')) {
      i++;
    }
    let url = srcset.slice(start, i);
    const endedWithComma = url.endsWith(',');
    while (url.endsWith(',')) {
      url = url.slice(0, -1);
    }
    if (url) {
      urls.push(url);
    }
    if (!endedWithComma) {
      while (i < len && srcset[i] !== ',') {
        i++;
      }
      if (i < len && srcset[i] === ',') {
        i++;
      }
    }
  }
  return urls;
}

function isPinimgMediaImg(img: Element): boolean {
  const src = img.getAttribute('src');
  if (src && isValidPinimgMediaUrl(src)) {
    return true;
  }
  const srcset = img.getAttribute('srcset');
  if (srcset) {
    for (const url of extractSrcsetUrls(srcset)) {
      if (isValidPinimgMediaUrl(url)) {
        return true;
      }
    }
  }
  const maybeImg = img as Partial<HTMLImageElement>;
  if (!src && typeof maybeImg.src === 'string' && isValidPinimgMediaUrl(maybeImg.src)) {
    return true;
  }
  if (typeof maybeImg.currentSrc === 'string' && isValidPinimgMediaUrl(maybeImg.currentSrc)) {
    return true;
  }
  return false;
}

function hasPinMedia(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (tag === 'VIDEO' && !isInsideExtensionUi(el)) {
    return true;
  }
  if (tag === 'IMG' && !isInsideExtensionUi(el) && isPinimgMediaImg(el)) {
    return true;
  }
  const videos = el.querySelectorAll('video');
  for (const video of videos) {
    if (!isInsideExtensionUi(video)) {
      return true;
    }
  }
  const imgs = el.querySelectorAll('img');
  for (const img of imgs) {
    if (!isInsideExtensionUi(img) && isPinimgMediaImg(img)) {
      return true;
    }
  }
  return false;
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

function normalizeLabel(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else if (!isControlOrInvisibleCode(code)) {
      out += text[i] ?? '';
    }
  }
  return out.replace(COLLAPSE_WS_RE, ' ').trim();
}

function toKebabTokens(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2');
}

function isBlockedTokenPart(part: string, pattern: RegExp): boolean {
  const tokenized = toKebabTokens(part).toLowerCase();
  const tokens = tokenized.split(/[-_\s]+/).filter(Boolean);
  if (tokens.length === 0) {
    return false;
  }
  if (tokenized.includes('boardheader')) {
    return true;
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === 'board' && tokens[i + 1] === 'header') {
      return true;
    }
  }
  if (!pattern.test(tokenized)) {
    return false;
  }
  if (tokens.includes('header') && tokens.some((token) => SINGLE_CARD_NOUNS.has(token))) {
    return true;
  }
  const lastToken = tokens[tokens.length - 1] ?? '';
  return !SINGLE_CARD_NOUNS.has(lastToken);
}

function isBlockedTokenString(raw: string, pattern: RegExp): boolean {
  if (!raw) {
    return false;
  }
  for (const part of raw.split(/\s+/)) {
    if (part && isBlockedTokenPart(part, pattern)) {
      return true;
    }
  }
  return false;
}

function isFallbackBlockedTestId(testId: string): boolean {
  return isBlockedTokenString(testId, FALLBACK_SELF_STOP_TEST_ID_RE);
}

function isFallbackDescendantBlockedTestId(testId: string): boolean {
  return isBlockedTokenString(testId, FALLBACK_DESCENDANT_BLOCK_TEST_ID_RE);
}

function isMoreIdeasTestId(el: Element): boolean {
  const testId = el.getAttribute('data-test-id');
  return testId !== null && MORE_IDEAS_TEST_ID_RE.test(testId);
}

function isFallbackStopBoundary(el: Element, acceptedAncestorSet: Set<Element>): boolean {
  if (acceptedAncestorSet.has(el)) {
    return true;
  }
  if (FALLBACK_STOP_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }
  const role = el.getAttribute('role');
  if (role && FALLBACK_STOP_ROLES.has(role)) {
    return true;
  }
  const testId = el.getAttribute('data-test-id');
  if (testId && isFallbackBlockedTestId(testId)) {
    return true;
  }
  if (isExtensionElement(el) || isMoreIdeasTestId(el)) {
    return true;
  }
  return false;
}

function containsMoreIdeasMarker(el: Element): boolean {
  if (isMoreIdeasTestId(el)) {
    return true;
  }
  const testIdEls = el.querySelectorAll('[data-test-id]');
  for (const child of testIdEls) {
    if (!isInsideExtensionUi(child) && isMoreIdeasTestId(child)) {
      return true;
    }
  }
  const headings = el.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]');
  for (const heading of headings) {
    if (isInsideExtensionUi(heading)) {
      continue;
    }
    const label = normalizeLabel(heading.textContent ?? '');
    if (MORE_IDEAS_LABEL_RE.test(label)) {
      return true;
    }
  }
  return false;
}

function hasBlockingSectionDescendant(el: Element): boolean {
  if (el.querySelector('h1, h2')) {
    return true;
  }
  const testIdEls = el.querySelectorAll('[data-test-id]');
  for (const child of testIdEls) {
    if (isInsideExtensionUi(child)) {
      continue;
    }
    const testId = child.getAttribute('data-test-id') ?? '';
    if (isFallbackDescendantBlockedTestId(testId)) {
      return true;
    }
  }
  return false;
}

function hasSamePinAnchorSibling(parent: Element, pinId: string, inside: Element): boolean {
  const anchors = parent.querySelectorAll('a[href*="pin/"]');
  for (const anchor of anchors) {
    if (inside.contains(anchor) || isInsideExtensionUi(anchor)) {
      continue;
    }
    if (parseAnchorPinId(anchor) === pinId) {
      return true;
    }
  }
  return false;
}

function countDirectMediaBranches(parent: Element): number {
  let count = 0;
  for (const child of parent.children) {
    if (!isInsideExtensionUi(child) && hasPinMedia(child)) {
      count++;
    }
  }
  return count;
}

function hasNonHeadingMetadataText(parent: Element, excludeChild: Element): boolean {
  for (const child of parent.children) {
    if (child === excludeChild || isInsideExtensionUi(child)) {
      continue;
    }
    if (HEADING_TAGS.has(child.tagName.toUpperCase())) {
      continue;
    }
    const text = normalizeLabel(child.textContent ?? '');
    if (text.length > 0) {
      return true;
    }
  }
  return false;
}

function isLayoutContainerTokenString(raw: string): boolean {
  return isBlockedTokenString(raw, LAYOUT_CONTAINER_TOKEN_RE);
}

function hasLayoutContainerIdentity(el: Element): boolean {
  const className = typeof el.className === 'string' ? el.className : '';
  const id = el.getAttribute('id') ?? '';
  const testId = el.getAttribute('data-test-id') ?? '';
  return (
    isLayoutContainerTokenString(className) ||
    isLayoutContainerTokenString(id) ||
    isLayoutContainerTokenString(testId)
  );
}

function hasBlockDescriptionSibling(parent: Element, excludeChild: Element): boolean {
  for (const child of parent.children) {
    if (child === excludeChild || isInsideExtensionUi(child)) {
      continue;
    }
    const tag = child.tagName.toUpperCase();
    if (tag !== 'P' && tag !== 'DIV') {
      continue;
    }
    const text = normalizeLabel(child.textContent ?? '');
    if (tag === 'P' && text.length >= 60) {
      return true;
    }
    if (tag === 'DIV' && text.length >= 80) {
      return true;
    }
  }
  return false;
}

function shouldPromoteFallbackContainer(
  candidate: Element,
  parent: Element,
  pinId: string,
): boolean {
  const role = parent.getAttribute('role');
  if (
    FALLBACK_PROMOTE_TAGS.has(parent.tagName.toUpperCase()) ||
    (role !== null && FALLBACK_PROMOTE_ROLES.has(role)) ||
    parent.hasAttribute('data-grid-item')
  ) {
    return true;
  }

  if (hasSamePinAnchorSibling(parent, pinId, candidate)) {
    return true;
  }

  const candidateText = normalizeLabel(candidate.textContent ?? '');
  if (
    candidateText.length === 0 &&
    !hasLayoutContainerIdentity(parent) &&
    !hasBlockDescriptionSibling(parent, candidate) &&
    hasNonHeadingMetadataText(parent, candidate) &&
    countDirectMediaBranches(parent) <= 1
  ) {
    return true;
  }

  return false;
}

function hasAcceptedAncestor(el: Element, acceptedCardSet: Set<Element>): boolean {
  let curr: Element | null = el;
  while (curr) {
    if (acceptedCardSet.has(curr)) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function markAcceptedAncestors(el: Element, acceptedAncestorSet: Set<Element>): void {
  let curr: Element | null = el.parentElement;
  while (curr) {
    if (acceptedAncestorSet.has(curr)) {
      break;
    }
    acceptedAncestorSet.add(curr);
    curr = curr.parentElement;
  }
}

interface DiscoveryResult {
  elements: Element[];
  summaryCache: Map<Element, PinSummary>;
}

function summaryHasMedia(summary: PinSummary): boolean {
  return (
    Boolean(summary.thumbnailUrl) ||
    (summary.mediaHint !== undefined && summary.mediaHint !== 'unknown')
  );
}

function discoverCardElements(doc: Document, pageContext: PageContext): DiscoveryResult {
  const accepted: Element[] = [];
  const acceptedCardSet = new Set<Element>();
  const acceptedAncestorSet = new Set<Element>();
  const ownershipCache = new WeakMap<Element, PinIdOwnership>();
  const summaryCache = new Map<Element, PinSummary>();

  const acceptCard = (el: Element): void => {
    accepted.push(el);
    acceptedCardSet.add(el);
    markAcceptedAncestors(el, acceptedAncestorSet);
  };

  // Tier 1: Primary selectors with rank awareness; only valid cards shadow ancestors.
  // Media-less descendants do not shadow media-owning ancestors.
  const primaryNodes = doc.querySelectorAll(PRIMARY_CARD_SELECTOR);
  const validCandidates: Array<{ el: Element; rank: number; hasMedia: boolean }> = [];
  const maxDescendantRank = new Map<Element, number>();
  const maxDescendantMediaRank = new Map<Element, number>();

  for (const el of primaryNodes) {
    if (NON_CARD_TAGS.has(el.tagName.toUpperCase()) || isInsideExtensionUi(el)) {
      continue;
    }
    const rank = getPrimaryRank(el);
    if (rank <= 0) {
      continue;
    }
    const ownership = getPinIdOwnership(el, ownershipCache);
    if (ownership.kind === 'multiple') {
      continue;
    }
    const summary = extractCardSummary(el, pageContext);
    if (summary === null) {
      continue;
    }
    const hasMedia = summaryHasMedia(summary);
    summaryCache.set(el, summary);
    validCandidates.push({ el, rank, hasMedia });
    let ancestor: Element | null = el.parentElement;
    while (ancestor) {
      const prevRank = maxDescendantRank.get(ancestor) ?? 0;
      const prevMediaRank = maxDescendantMediaRank.get(ancestor) ?? 0;
      const updatedRank = rank > prevRank;
      const updatedMediaRank = hasMedia && rank > prevMediaRank;
      if (!updatedRank && !updatedMediaRank) {
        break;
      }
      if (updatedRank) {
        maxDescendantRank.set(ancestor, rank);
      }
      if (updatedMediaRank) {
        maxDescendantMediaRank.set(ancestor, rank);
      }
      ancestor = ancestor.parentElement;
    }
  }

  for (const { el, rank, hasMedia } of validCandidates) {
    if (hasAcceptedAncestor(el, acceptedCardSet)) {
      continue;
    }
    const blockingDescRank = hasMedia
      ? (maxDescendantMediaRank.get(el) ?? 0)
      : (maxDescendantRank.get(el) ?? 0);
    if (blockingDescRank > rank) {
      continue;
    }
    acceptCard(el);
  }

  // Tier 2: Structural fallback for cards without primary data-test-id markers.
  const anchors = doc.querySelectorAll('a[href*="pin/"]');
  for (const anchor of anchors) {
    if (isInsideExtensionUi(anchor) || hasAcceptedAncestor(anchor, acceptedCardSet)) {
      continue;
    }
    const pinId = parseAnchorPinId(anchor);
    if (!pinId) {
      continue;
    }

    let candidate: Element | null = null;
    if (hasPinMedia(anchor)) {
      const parent: Element | null = anchor.parentElement;
      if (
        parent &&
        !isFallbackStopBoundary(parent, acceptedAncestorSet) &&
        !containsMoreIdeasMarker(parent) &&
        !hasBlockingSectionDescendant(parent)
      ) {
        const parentOwnership = getPinIdOwnership(parent, ownershipCache);
        candidate =
          parentOwnership.kind === 'single' && parentOwnership.pinId === pinId ? parent : anchor;
      } else {
        candidate = anchor;
      }
    } else {
      let curr: Element | null = anchor.parentElement;
      while (curr) {
        if (
          isFallbackStopBoundary(curr, acceptedAncestorSet) ||
          containsMoreIdeasMarker(curr) ||
          hasBlockingSectionDescendant(curr)
        ) {
          break;
        }
        const currOwnership = getPinIdOwnership(curr, ownershipCache);
        if (currOwnership.kind !== 'single' || currOwnership.pinId !== pinId) {
          break;
        }
        if (hasPinMedia(curr)) {
          candidate = curr;
          break;
        }
        curr = curr.parentElement;
      }
    }

    if (!candidate) {
      continue;
    }

    let currentCandidate: Element = candidate;
    for (let step = 0; step < 4; step++) {
      const parent: Element | null = currentCandidate.parentElement;
      if (!parent) {
        break;
      }
      if (isFallbackStopBoundary(parent, acceptedAncestorSet) || containsMoreIdeasMarker(parent)) {
        break;
      }
      const parentOwnership = getPinIdOwnership(parent, ownershipCache);
      if (parentOwnership.kind !== 'single' || parentOwnership.pinId !== pinId) {
        break;
      }
      if (hasBlockingSectionDescendant(parent)) {
        break;
      }
      if (!shouldPromoteFallbackContainer(currentCandidate, parent, pinId)) {
        break;
      }
      currentCandidate = parent;
    }

    if (hasAcceptedAncestor(currentCandidate, acceptedCardSet)) {
      continue;
    }
    const summary = extractCardSummary(currentCandidate, pageContext);
    if (summary === null) {
      continue;
    }
    summaryCache.set(currentCandidate, summary);
    acceptCard(currentCandidate);
  }

  const nodeCtor = doc.defaultView?.Node ?? Node;
  const DISCONNECTED = nodeCtor.DOCUMENT_POSITION_DISCONNECTED;
  const PRECEDING = nodeCtor.DOCUMENT_POSITION_PRECEDING;
  const FOLLOWING = nodeCtor.DOCUMENT_POSITION_FOLLOWING;
  accepted.sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    if ((pos & DISCONNECTED) !== 0) return 0;
    if ((pos & FOLLOWING) !== 0) return -1;
    if ((pos & PRECEDING) !== 0) return 1;
    return 0;
  });

  return { elements: accepted, summaryCache };
}

function isInsideHeaderOrNav(el: Element): boolean {
  let curr: Element | null = el;
  while (curr) {
    const tag = curr.tagName.toUpperCase();
    const role = curr.getAttribute('role');
    if (
      tag === 'HEADER' ||
      tag === 'NAV' ||
      role === 'tablist' ||
      role === 'banner' ||
      role === 'navigation' ||
      role === 'dialog' ||
      curr.getAttribute('aria-modal') === 'true'
    ) {
      return true;
    }
    const testId = curr.getAttribute('data-test-id');
    if (testId && BOARD_HEADER_TEST_ID_RE.test(toKebabTokens(testId))) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function hasInteractiveAncestor(el: Element): boolean {
  let curr: Element | null = el;
  while (curr) {
    if (INTERACTIVE_TAGS.has(curr.tagName.toUpperCase())) {
      return true;
    }
    const role = curr.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role)) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function isInsideStructuralExclusion(el: Element, liveCardSet: Set<Element>): boolean {
  return (
    hasAcceptedAncestor(el, liveCardSet) ||
    isInsideExtensionUi(el) ||
    isInsideHeaderOrNav(el) ||
    hasInteractiveAncestor(el)
  );
}

function hasMoreIdeasExcludedToken(testId: string, includePanel: boolean): boolean {
  const tokenized = toKebabTokens(testId);
  if (EXCLUDED_MORE_IDEAS_CONTROL_TOKEN_RE.test(tokenized)) {
    return true;
  }
  return includePanel && EXCLUDED_MORE_IDEAS_PANEL_TOKEN_RE.test(tokenized);
}

function isDividerTestId(testId: string): boolean {
  return MORE_IDEAS_DIVIDER_TEST_ID_RE.test(toKebabTokens(testId));
}

function isExplicitMoreIdeasDividerElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  const role = el.getAttribute('role');
  const testId = el.getAttribute('data-test-id') ?? '';
  return (
    HEADING_TAGS.has(tag) ||
    role === 'heading' ||
    role === 'separator' ||
    (testId.length > 0 && isDividerTestId(testId))
  );
}

function isExcludedMoreIdeasMarker(el: Element, liveCardSet: Set<Element>): boolean {
  if (isInsideStructuralExclusion(el, liveCardSet)) {
    return true;
  }
  const allowPanelToken = isExplicitMoreIdeasDividerElement(el);
  const selfTestId = el.getAttribute('data-test-id');
  if (
    selfTestId &&
    MORE_IDEAS_TEST_ID_RE.test(selfTestId) &&
    hasMoreIdeasExcludedToken(selfTestId, !allowPanelToken)
  ) {
    return true;
  }
  let curr: Element | null = el.parentElement;
  while (curr) {
    const currTestId = curr.getAttribute('data-test-id');
    if (currTestId && MORE_IDEAS_TEST_ID_RE.test(currTestId)) {
      if (hasMoreIdeasExcludedToken(currTestId, false)) {
        return true;
      }
      if (
        !allowPanelToken &&
        !containsAnyLiveCard(curr, liveCardSet) &&
        EXCLUDED_MORE_IDEAS_PANEL_TOKEN_RE.test(toKebabTokens(currTestId))
      ) {
        return true;
      }
    }
    curr = curr.parentElement;
  }
  return false;
}

function isIgnoredDividerMediaNode(el: Element): boolean {
  let curr: Element | null = el;
  while (curr) {
    if (isExtensionElement(curr)) {
      return true;
    }
    const tag = curr.tagName.toUpperCase();
    if (tag === 'HEADER' || tag === 'NAV') {
      return true;
    }
    const role = curr.getAttribute('role');
    if (role === 'tablist' || role === 'banner' || role === 'navigation') {
      return true;
    }
    const testId = curr.getAttribute('data-test-id');
    if (testId && BOARD_HEADER_TEST_ID_RE.test(toKebabTokens(testId))) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function isBoardDividerStopContainerPart(part: string, isTestId: boolean): boolean {
  const tokenized = toKebabTokens(part).toLowerCase();
  const tokens = tokenized.split(/[-_\s]+/).filter(Boolean);
  if (tokens.length === 0 || !BOARD_DIVIDER_STOP_CONTAINER_RE.test(tokenized)) {
    return false;
  }
  const hasBoardHeader =
    isTestId &&
    (tokenized.includes('boardheader') ||
      tokens.some((token, i) => token === 'board' && tokens[i + 1] === 'header'));
  let end = tokens.length - 1;
  while (end > 0 && NEUTRAL_WRAPPER_SUFFIX_TOKENS.has(tokens[end] ?? '')) {
    end--;
  }
  if (!hasBoardHeader && SINGLE_CARD_NOUNS.has(tokens[end] ?? '')) {
    return false;
  }
  return true;
}

function isBoardDividerStopContainer(el: Element): boolean {
  const className = typeof el.className === 'string' ? el.className : '';
  const id = el.getAttribute('id') ?? '';
  const testId = el.getAttribute('data-test-id') ?? '';
  const attrs: Array<[string, boolean]> = [
    [className, false],
    [id, false],
    [testId, true],
  ];
  for (const [attr, isTestId] of attrs) {
    if (!attr) {
      continue;
    }
    for (const part of attr.split(/\s+/)) {
      if (part && isBoardDividerStopContainerPart(part, isTestId)) {
        return true;
      }
    }
  }
  return false;
}

function hasStructuralPageSibling(container: Element, target: Element): boolean {
  const candidates = container.querySelectorAll(
    'header, nav, [role="banner"], [role="navigation"], [role="tabpanel"], h1, [data-test-id]',
  );
  for (const node of candidates) {
    if (
      node === target ||
      node.contains(target) ||
      target.contains(node) ||
      isInsideExtensionUi(node)
    ) {
      continue;
    }
    const tag = node.tagName.toUpperCase();
    if (tag === 'HEADER' || tag === 'NAV' || tag === 'H1') {
      return true;
    }
    const role = node.getAttribute('role');
    if (role === 'banner' || role === 'navigation' || role === 'tabpanel') {
      return true;
    }
    const testId = node.getAttribute('data-test-id');
    if (testId && BOARD_HEADER_TEST_ID_RE.test(toKebabTokens(testId))) {
      return true;
    }
  }
  return false;
}

function containsDisallowedDividerMedia(el: Element): boolean {
  const anchors = el.querySelectorAll('a[href*="pin/"]');
  for (const anchor of anchors) {
    if (!isIgnoredDividerMediaNode(anchor) && parseAnchorPinId(anchor) !== null) {
      return true;
    }
  }
  const videos = el.querySelectorAll('video');
  for (const video of videos) {
    if (!isIgnoredDividerMediaNode(video)) {
      return true;
    }
  }
  const imgs = el.querySelectorAll('img');
  for (const img of imgs) {
    if (!isIgnoredDividerMediaNode(img) && isPinimgMediaImg(img)) {
      return true;
    }
  }
  return false;
}

function hasDisallowedDividerMediaInContext(el: Element, liveCardSet: Set<Element>): boolean {
  if (containsDisallowedDividerMedia(el)) {
    return true;
  }
  let scopeEl: Element = el;
  let curr: Element | null = el.parentElement;
  while (curr) {
    const role = curr.getAttribute('role');
    if (
      DIVIDER_MEDIA_STOP_TAGS.has(curr.tagName.toUpperCase()) ||
      role === 'main' ||
      role === 'tabpanel' ||
      containsAnyLiveCard(curr, liveCardSet)
    ) {
      break;
    }
    const isEnclosingHeadingOrDivider =
      HEADING_TAGS.has(curr.tagName.toUpperCase()) ||
      role === 'heading' ||
      isExplicitMoreIdeasDividerElement(curr) ||
      isMoreIdeasTestId(curr);
    if (isEnclosingHeadingOrDivider) {
      if (containsDisallowedDividerMedia(curr)) {
        return true;
      }
      scopeEl = curr;
      curr = curr.parentElement;
      continue;
    }
    if (hasStructuralPageSibling(curr, scopeEl) || isBoardDividerStopContainer(curr)) {
      break;
    }
    if (containsDisallowedDividerMedia(curr)) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function collectNonInteractiveText(node: Node, parts: string[]): void {
  if (node.nodeType === 3) {
    if (node.nodeValue) {
      parts.push(node.nodeValue);
    }
    return;
  }
  if (!isElementNode(node)) {
    return;
  }
  const tag = node.tagName.toUpperCase();
  if (
    INTERACTIVE_TAGS.has(tag) ||
    SKIP_TEXT_WALK_TAGS.has(tag) ||
    tag === 'SVG' ||
    tag === 'TITLE' ||
    tag === 'DESC'
  ) {
    return;
  }
  const role = node.getAttribute('role');
  if (role && INTERACTIVE_ROLES.has(role)) {
    return;
  }
  for (let i = 0; i < node.childNodes.length; i++) {
    const child = node.childNodes[i];
    if (child) {
      collectNonInteractiveText(child, parts);
    }
  }
}

function getNonInteractiveText(el: Element): string {
  const parts: string[] = [];
  collectNonInteractiveText(el, parts);
  return normalizeLabel(parts.join(''));
}

function isInsideSkippedTextWalkTag(node: Node | null): boolean {
  let curr: Node | null = node;
  while (curr) {
    if (isElementNode(curr)) {
      const tag = curr.tagName.toUpperCase();
      if (SKIP_TEXT_WALK_TAGS.has(tag) || tag === 'SVG' || tag === 'TITLE' || tag === 'DESC') {
        return true;
      }
    }
    curr = curr.parentNode;
  }
  return false;
}

function isInsideAnyElement(target: Element, containers: readonly Element[]): boolean {
  for (const container of containers) {
    if (container === target || container.contains(target)) {
      return true;
    }
  }
  return false;
}

function containsAnyLiveCard(container: Element, liveCardSet: Set<Element>): boolean {
  for (const card of liveCardSet) {
    if (container === card || container.contains(card)) {
      return true;
    }
  }
  return false;
}

function detectMoreIdeasMarkers(doc: Document, liveCardSet: Set<Element>): MoreIdeasMarkers {
  const sections: Element[] = [];
  const dividers: Element[] = [];
  const dividerSet = new Set<Element>();

  const addDivider = (el: Element): void => {
    if (!dividerSet.has(el) && !isInsideAnyElement(el, sections)) {
      dividerSet.add(el);
      dividers.push(el);
    }
  };

  const testIdEls = doc.querySelectorAll('[data-test-id]');
  for (const el of testIdEls) {
    if (!isMoreIdeasTestId(el) || isInsideStructuralExclusion(el, liveCardSet)) {
      continue;
    }
    if (containsAnyLiveCard(el, liveCardSet)) {
      sections.push(el);
      continue;
    }
    if (
      isExcludedMoreIdeasMarker(el, liveCardSet) ||
      SCOPED_MORE_IDEAS_CONTAINER_TAGS.has(el.tagName.toUpperCase())
    ) {
      continue;
    }
    if (hasDisallowedDividerMediaInContext(el, liveCardSet)) {
      continue;
    }
    const rawLabel = normalizeLabel(el.textContent ?? '');
    const nonInteractiveLabel = getNonInteractiveText(el);
    if (
      (rawLabel.length > 0 && nonInteractiveLabel.length === 0) ||
      (MORE_IDEAS_KEYWORD_RE.test(rawLabel) && !MORE_IDEAS_KEYWORD_RE.test(nonInteractiveLabel))
    ) {
      continue;
    }
    const isExplicitDivider = isExplicitMoreIdeasDividerElement(el);
    const matchesExactLabel = MORE_IDEAS_LABEL_RE.test(nonInteractiveLabel);
    if (isExplicitDivider || matchesExactLabel) {
      addDivider(el);
    }
  }

  const labelCandidates = doc.querySelectorAll(
    'h1, h2, h3, h4, h5, h6, [role="heading"], [role="separator"], [data-test-id]',
  );
  for (const el of labelCandidates) {
    if (
      containsAnyLiveCard(el, liveCardSet) ||
      isExcludedMoreIdeasMarker(el, liveCardSet) ||
      !MORE_IDEAS_KEYWORD_RE.test(normalizeLabel(el.textContent ?? ''))
    ) {
      continue;
    }
    const label = getNonInteractiveText(el);
    if (MORE_IDEAS_LABEL_RE.test(label) && !hasDisallowedDividerMediaInContext(el, liveCardSet)) {
      addDivider(el);
    }
  }

  const walkRoot = doc.body ?? doc.documentElement;
  if (walkRoot) {
    const filterObj = doc.defaultView?.NodeFilter ?? NodeFilter;
    const walker = doc.createTreeWalker(walkRoot, filterObj.SHOW_TEXT, {
      acceptNode(node: Node): number {
        const parent = node.parentElement;
        if (!parent) {
          return filterObj.FILTER_REJECT;
        }
        if (
          isInsideSkippedTextWalkTag(parent) ||
          isInsideStructuralExclusion(parent, liveCardSet) ||
          isInsideAnyElement(parent, sections)
        ) {
          return filterObj.FILTER_REJECT;
        }
        const value = normalizeLabel(node.nodeValue ?? '');
        return MORE_IDEAS_KEYWORD_RE.test(value) ? filterObj.FILTER_ACCEPT : filterObj.FILTER_SKIP;
      },
    });

    let current = walker.nextNode();
    while (current) {
      const parent = current.parentElement;
      if (parent && !isExcludedMoreIdeasMarker(parent, liveCardSet)) {
        const label = getNonInteractiveText(parent);
        if (
          MORE_IDEAS_LABEL_RE.test(label) &&
          !hasDisallowedDividerMediaInContext(parent, liveCardSet)
        ) {
          addDivider(parent);
        }
      }
      current = walker.nextNode();
    }
  }

  return { sections, dividers };
}

function isCardInMoreIdeas(cardEl: Element, markers: MoreIdeasMarkers, doc: Document): boolean {
  const nodeCtor = doc.defaultView?.Node ?? Node;
  const DISCONNECTED = nodeCtor.DOCUMENT_POSITION_DISCONNECTED;
  const FOLLOWING = nodeCtor.DOCUMENT_POSITION_FOLLOWING;
  const CONTAINED_BY = nodeCtor.DOCUMENT_POSITION_CONTAINED_BY;

  for (const section of markers.sections) {
    if (section === cardEl) {
      return true;
    }
    const pos = section.compareDocumentPosition(cardEl);
    if ((pos & DISCONNECTED) !== 0) {
      continue;
    }
    if ((pos & CONTAINED_BY) !== 0) {
      return true;
    }
  }

  for (const divider of markers.dividers) {
    if (divider === cardEl) {
      return true;
    }
    const pos = divider.compareDocumentPosition(cardEl);
    if ((pos & DISCONNECTED) !== 0) {
      continue;
    }
    if ((pos & FOLLOWING) !== 0 || (pos & CONTAINED_BY) !== 0) {
      return true;
    }
  }

  return false;
}

function summaryFingerprint(s: PinSummary): string {
  return JSON.stringify([
    s.pinId,
    s.pinIdKind,
    s.title ?? '',
    s.boardName ?? '',
    s.author ?? '',
    s.sourceLabel,
    s.thumbnailUrl ?? '',
    s.mediaHint ?? '',
    s.detailUrl ?? '',
    Boolean(s.inMoreIdeas),
  ]);
}

function mutationListMightAffectCards(
  records: MutationRecord[],
  doc: Document,
  trackedCards: Map<Element, TrackedEntry>,
): boolean {
  for (const record of records) {
    const target = record.target;
    if (doc.head && (target === doc.head || doc.head.contains(target))) {
      continue;
    }
    if (isInsideExtensionUi(target)) {
      continue;
    }

    if (record.type === 'attributes') {
      if (isExtensionAttribute(record.attributeName)) {
        continue;
      }
      return true;
    }

    if (record.type === 'childList') {
      const totalChanged = record.addedNodes.length + record.removedNodes.length;
      if (totalChanged === 0) {
        continue;
      }
      let hasNonExtensionNode = false;
      for (const node of record.addedNodes) {
        if (!isInsideExtensionUi(node)) {
          hasNonExtensionNode = true;
          break;
        }
      }
      if (!hasNonExtensionNode) {
        for (const node of record.removedNodes) {
          if (!isInsideExtensionUi(node)) {
            hasNonExtensionNode = true;
            break;
          }
        }
      }
      if (hasNonExtensionNode) {
        return true;
      }
      continue;
    }

    if (record.type === 'characterData') {
      const parent = target.parentElement;
      const inHeading =
        parent !== null && parent.closest('h1, h2, h3, h4, h5, h6, [role="heading"]') !== null;
      const inTracked = hasTrackedAncestor(parent, trackedCards);
      const matchesKeyword =
        MORE_IDEAS_KEYWORD_RE.test(normalizeLabel(target.nodeValue ?? '')) ||
        MORE_IDEAS_KEYWORD_RE.test(normalizeLabel(record.oldValue ?? ''));
      if (inHeading || inTracked || matchesKeyword) {
        return true;
      }
    }
  }
  return false;
}

function hasTrackedAncestor(el: Element | null, trackedCards: Map<Element, TrackedEntry>): boolean {
  if (trackedCards.size === 0) {
    return false;
  }
  let curr: Element | null = el;
  while (curr) {
    if (trackedCards.has(curr)) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

export function createDomScanner(
  doc: Document,
  callbacks: DomScannerCallbacks = {},
  options: DomScannerOptions = {},
): DomScanner {
  let currentPageContext: PageContext =
    options.pageContext ?? detectPageContext(getDocUrl(doc), doc);
  const debounceMs = options.debounceMs && options.debounceMs > 0 ? options.debounceMs : 0;
  const batchMode: ScannerBatchMode = options.batchMode ?? 'microtask';
  const trackedCards = new Map<Element, TrackedEntry>();
  const pinIdToElements = new Map<string, Set<Element>>();

  let destroyed = false;
  let isScanning = false;
  let rescanRequestedDuringScan = false;
  let scheduledGeneration = 0;
  let pending = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let rafHandle: number | null = null;
  let rafOwner: { cancelAnimationFrame?: (handle: number) => void } | null = null;

  const reportCallbackError = (error: unknown): void => {
    if (options.onCallbackError) {
      try {
        options.onCallbackError(error);
      } catch {
        // Never allow error sink to break scanning.
      }
    }
  };

  const addElementToPinIndex = (pinId: string, el: Element): void => {
    let set = pinIdToElements.get(pinId);
    if (!set) {
      set = new Set<Element>();
      pinIdToElements.set(pinId, set);
    }
    set.add(el);
  };

  const removeElementFromPinIndex = (pinId: string, el: Element): void => {
    const set = pinIdToElements.get(pinId);
    if (!set) {
      return;
    }
    set.delete(el);
    if (set.size === 0) {
      pinIdToElements.delete(pinId);
    }
  };

  const cancelScheduled = (): void => {
    scheduledGeneration++;
    pending = false;
    if (timeoutHandle !== null) {
      const handle = timeoutHandle;
      timeoutHandle = null;
      clearTimeout(handle);
    }
    if (rafHandle !== null) {
      const owner = rafOwner;
      const handle = rafHandle;
      rafOwner = null;
      rafHandle = null;
      if (owner) {
        try {
          if (typeof owner.cancelAnimationFrame === 'function') {
            owner.cancelAnimationFrame(handle);
          }
        } catch {
          // Never allow a throwing cancelAnimationFrame to abort cleanup.
        }
      }
    }
  };

  const performScan = (): void => {
    if (destroyed) {
      return;
    }
    if (isScanning) {
      rescanRequestedDuringScan = true;
      return;
    }

    isScanning = true;
    rescanRequestedDuringScan = false;

    const removedEvents: Array<{ el: Element; prev: PinSummary }> = [];
    const updatedEvents: Array<{ el: Element; next: PinSummary; prev: PinSummary }> = [];
    const addedEvents: Array<{ el: Element; next: PinSummary }> = [];

    try {
      const { elements: discoveredElements, summaryCache } = discoverCardElements(
        doc,
        currentPageContext,
      );
      const discoveredSet = new Set<Element>(discoveredElements);
      const markers =
        currentPageContext.kind === 'board' ? detectMoreIdeasMarkers(doc, discoveredSet) : null;

      const nextEntries = new Map<Element, TrackedEntry>();
      for (const el of discoveredElements) {
        if (!el.isConnected) {
          continue;
        }
        const inMoreIdeas = markers !== null && isCardInMoreIdeas(el, markers, doc);
        const cachedSummary = !inMoreIdeas ? summaryCache.get(el) : undefined;
        const summary =
          cachedSummary ?? extractCardSummary(el, currentPageContext, { inMoreIdeas });
        if (!summary) {
          continue;
        }
        nextEntries.set(el, {
          element: el,
          pinId: summary.pinId,
          summary,
          fingerprint: summaryFingerprint(summary),
          announced: !callbacks.onCardAdded,
        });
      }

      // 1. Removed or disconnected (performScan is the sole owner of pruning & onCardRemoved).
      for (const [el, prev] of Array.from(trackedCards.entries())) {
        if (!el.isConnected || !nextEntries.has(el)) {
          trackedCards.delete(el);
          removeElementFromPinIndex(prev.pinId, el);
          if (prev.announced) {
            removedEvents.push({ el, prev: { ...prev.summary } });
          }
        }
      }

      // 2. Added or updated (including virtualized card recycling).
      for (const [el, next] of nextEntries) {
        const prev = trackedCards.get(el);
        if (!prev) {
          trackedCards.set(el, next);
          addElementToPinIndex(next.pinId, el);
          addedEvents.push({ el, next: { ...next.summary } });
        } else if (!prev.announced && callbacks.onCardAdded) {
          removeElementFromPinIndex(prev.pinId, el);
          addElementToPinIndex(next.pinId, el);
          trackedCards.set(el, next);
          addedEvents.push({ el, next: { ...next.summary } });
        } else if (prev.pinId !== next.pinId) {
          removeElementFromPinIndex(prev.pinId, el);
          addElementToPinIndex(next.pinId, el);
          next.announced = prev.announced;
          trackedCards.set(el, next);
          updatedEvents.push({ el, next: { ...next.summary }, prev: { ...prev.summary } });
        } else if (prev.fingerprint !== next.fingerprint) {
          next.announced = prev.announced;
          trackedCards.set(el, next);
          updatedEvents.push({ el, next: { ...next.summary }, prev: { ...prev.summary } });
        }
      }

      // 3. Dispatch callbacks with post-scan state visible: removed -> updated -> added.
      for (const evt of removedEvents) {
        if (destroyed) return;
        if (callbacks.onCardRemoved) {
          try {
            callbacks.onCardRemoved(evt.el, evt.prev);
          } catch (error) {
            reportCallbackError(error);
          }
        }
      }

      for (const evt of updatedEvents) {
        if (destroyed) return;
        if (!evt.el.isConnected) continue;
        if (callbacks.onCardUpdated) {
          try {
            callbacks.onCardUpdated(evt.el, evt.next, evt.prev);
          } catch (error) {
            reportCallbackError(error);
          }
        }
      }

      for (const evt of addedEvents) {
        if (destroyed) return;
        if (!evt.el.isConnected) continue;
        if (callbacks.onCardAdded) {
          const entry = trackedCards.get(evt.el);
          if (entry) {
            entry.announced = true;
          }
          try {
            callbacks.onCardAdded(evt.el, evt.next);
          } catch (error) {
            reportCallbackError(error);
          }
        }
      }
    } finally {
      isScanning = false;
      if (rescanRequestedDuringScan && !destroyed) {
        rescanRequestedDuringScan = false;
        scheduleScan();
      }
    }
  };

  const runScheduledScan = (generation: number): void => {
    if (destroyed || generation !== scheduledGeneration) {
      return;
    }
    pending = false;
    timeoutHandle = null;
    rafHandle = null;
    rafOwner = null;
    performScan();
  };

  const scheduleScan = (): void => {
    if (destroyed || pending) {
      return;
    }
    pending = true;
    const generation = ++scheduledGeneration;

    if (debounceMs > 0 || batchMode === 'timeout') {
      timeoutHandle = setTimeout(() => {
        runScheduledScan(generation);
      }, debounceMs);
      return;
    }

    if (batchMode === 'raf') {
      const view = doc.defaultView;
      const owner =
        view && typeof view.requestAnimationFrame === 'function'
          ? view
          : typeof globalThis.requestAnimationFrame === 'function'
            ? globalThis
            : null;
      if (owner) {
        rafOwner = owner;
        try {
          const handle = owner.requestAnimationFrame(() => {
            runScheduledScan(generation);
          });
          if (pending && scheduledGeneration === generation) {
            rafHandle = handle;
          }
        } catch (error) {
          if (scheduledGeneration === generation) {
            pending = false;
            rafOwner = null;
            rafHandle = null;
          }
          throw error;
        }
      } else {
        timeoutHandle = setTimeout(() => {
          runScheduledScan(generation);
        }, 16);
      }
      return;
    }

    queueMicrotask(() => {
      runScheduledScan(generation);
    });
  };

  const ObserverCtor = doc.defaultView?.MutationObserver ?? MutationObserver;
  const observer = new ObserverCtor((records: MutationRecord[]) => {
    if (destroyed) {
      return;
    }
    if (mutationListMightAffectCards(records, doc, trackedCards)) {
      scheduleScan();
    }
  });

  const observeRoot: Node = doc.documentElement ?? doc;
  observer.observe(observeRoot, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: OBSERVED_ATTRIBUTES,
    characterData: true,
    characterDataOldValue: true,
  });

  const runSyncScan = (): void => {
    if (destroyed) {
      return;
    }
    cancelScheduled();
    observer.takeRecords();
    performScan();
  };

  if (options.scanOnInit !== false) {
    runSyncScan();
  }

  return {
    refresh(): void {
      runSyncScan();
    },

    rescan(pageContext?: PageContext): void {
      if (destroyed) {
        return;
      }
      currentPageContext = pageContext ?? detectPageContext(getDocUrl(doc), doc);
      runSyncScan();
    },

    getLoadedPins(opts?: GetLoadedPinsOptions): PinSummary[] {
      const includeMoreIdeas = opts?.includeMoreIdeas === true;
      const chosen = new Map<string, PinSummary>();

      for (const entry of trackedCards.values()) {
        if (!entry.element.isConnected) {
          continue;
        }
        const isMoreIdeas = entry.summary.inMoreIdeas === true;
        if (!includeMoreIdeas && isMoreIdeas) {
          continue;
        }
        const existing = chosen.get(entry.pinId);
        if (!existing) {
          chosen.set(entry.pinId, entry.summary);
        } else if (existing.inMoreIdeas === true && !isMoreIdeas) {
          // Prefer first non-More-Ideas summary regardless of DOM order.
          chosen.set(entry.pinId, entry.summary);
        }
      }

      return Array.from(chosen.values(), (summary) => ({ ...summary }));
    },

    getCardElementsByPinId(pinId: string): Element[] {
      const set = pinIdToElements.get(pinId);
      if (!set) {
        return [];
      }
      const connected: Element[] = [];
      for (const el of set) {
        if (el.isConnected) {
          connected.push(el);
        }
      }
      return connected;
    },

    getSummaryForElement(el: Element): PinSummary | null {
      const entry = trackedCards.get(el);
      return entry && el.isConnected ? { ...entry.summary } : null;
    },

    findCardForTarget(node: Node | null): DiscoveredCard | null {
      if (!node || isInsideExtensionUi(node)) {
        return null;
      }
      let curr: Node | null = node;
      while (curr) {
        if (isElementNode(curr)) {
          if (isExtensionElement(curr)) {
            return null;
          }
          const entry = trackedCards.get(curr);
          if (entry && curr.isConnected) {
            return { element: curr, summary: { ...entry.summary } };
          }
        }
        const parent: Node | null = curr.parentNode;
        if (parent) {
          curr = parent;
        } else if ('host' in curr) {
          const hostVal: unknown = (curr as { host?: unknown }).host;
          curr =
            typeof hostVal === 'object' && hostVal !== null && 'nodeType' in hostVal
              ? (hostVal as Node)
              : null;
        } else {
          curr = null;
        }
      }
      return null;
    },

    getPageContext(): PageContext {
      return { ...currentPageContext };
    },

    destroy(): void {
      if (destroyed) {
        return;
      }
      destroyed = true;
      cancelScheduled();
      observer.disconnect();
      trackedCards.clear();
      pinIdToElements.clear();
    },
  };
}

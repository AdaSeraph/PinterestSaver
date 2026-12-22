import type { PageContext, PageKind } from '../core/types';
import {
  type ExtractedBoard,
  extractBoardFromUrl,
  isExcludedPinterestHost,
  isPinterestHost,
  parsePinUrl,
} from '../core/url-parser';

const SOURCE_LABELS: Readonly<Record<PageKind, string>> = {
  home: 'Home',
  board: 'Board',
  search: 'Search',
  profile: 'Profile',
  pin: 'Pin',
  explore: 'Explore',
  unknown: 'Pinterest',
};

const MAX_DECODE_PASSES = 6;
const PERCENT_ENCODED_RE = /%[0-9a-fA-F]{2}/;
const ENCODED_TRAVERSAL_OR_SEP_RE = /%(?:25)*(?:2e|2f|5c|00)/i;
const DOT_ONLY_RE = /^\.+$/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const RAW_AUTHORITY_RE = /^https?:\/\/([^/?#]*)/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const COLLAPSE_WS_RE = /\s+/g;

const MORE_IDEAS_TEST_ID_RE = /more[-_]?ideas/i;
const IGNORED_TEST_ID_RE =
  /(?:^|[-_])(?:login|signup|unauth|auth(?:[-_](?:wall|modal|banner|gate|dialog|prompt))?)(?:[-_]|$)/i;
const STRIP_BOARD_META_TEST_ID_RE =
  /(?:^|[-_])(?:count|counts|follower|followers|following|actions|collaborator|collaborators|pin[-_]count|board[-_]count|follower[-_]count|action[-_](?:bar|btn|button|buttons|menu|icon|row|panel|controls?|wrap|wrapper)|(?:more|board|pin|header)[-_]actions?)(?:$|[-_])/i;
const BADGE_TEST_ID_RE = /(?:^|[-_])(?:badge|count|counts|pin[-_]count)(?:$|[-_])/i;
const NOISY_BREADCRUMB_PREFIX_RE =
  /^(?:(?:back to|return to|view all|see all|all from)\s+|(?:返回[至到]?|查看全部)(?:\s*[:：]\s*|\s*))/i;

/**
 * Local mirror of RESERVED_FIRST_SEGMENTS from src/core/url-parser.ts (lines 236-303),
 * which is module-private in frozen M1.
 */
const NON_PROFILE_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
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

const SELF_PROFILE_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  '_saved',
  '_created',
  '_profile',
  '_quick_saves',
  '_tools',
  '_shop',
  '_feed',
  'me',
  'all-pins',
]);

const PROFILE_SECOND_SEGMENTS: ReadonlySet<string> = new Set([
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
  'tagged',
  'reposts',
  'community',
  'profile',
]);

const EXPLORE_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  'today',
  'ideas',
  'explore',
  'discover',
  'categories',
  'topics',
]);

const BOARD_ADMIN_THIRD_SEGMENTS: ReadonlySet<string> = new Set([
  'edit',
  'settings',
  'analytics',
  'followers',
  'collaborators',
  'archive',
  'organize',
  'invite',
  'share',
]);

const NOISE_HEADER_TEXT: ReadonlySet<string> = new Set([
  'pinterest',
  'home',
  'home feed',
  'explore',
  'ideas',
  'today',
  'search',
  'discover',
  'more ideas',
  'all pins',
  'untitled',
  'log in',
  'login',
  'sign up',
  'signup',
  'sign in',
  'create account',
  'welcome to pinterest',
  'join pinterest',
  'get the app',
  'open app',
  'notifications',
  'messages',
  'inbox',
  'settings',
  'share',
  'more actions',
  'more options',
  'save',
  'saved',
  '登录',
  '注册',
  '登录或注册',
  '首页',
  '发现',
  '探索',
  '搜索',
  '更多灵感',
  '更多想法',
  '全部图钉',
  '未命名',
  '通知',
  '消息',
  '设置',
  '分享',
  '更多操作',
  '保存',
  '已保存',
]);

const NOISE_STAT_UNIT =
  '(?:pins?|followers?|following|sections?|boards?|图钉|粉丝|关注|个图钉|个画板|条收藏|个分区)';
const NOISE_STAT_PART = `\\d(?:[\\d,\\s.]*\\d)?[kmb]?\\+?\\s*${NOISE_STAT_UNIT}`;
const NOISE_STATS_RE = new RegExp(
  `^${NOISE_STAT_PART}(?:\\s*[·•|/,-]\\s*${NOISE_STAT_PART})*$`,
  'i',
);
const PAREN_COUNT_BADGE_RE = /^\(\d[\d,]*\+?\)$/;
const PAREN_YEAR_RE = /^\((?:19|20)\d{2}\)$/;
const METADATA_BADGE_TEXT_RE = new RegExp(
  `^(?:\\d[\\d,]*\\+|${NOISE_STAT_PART}(?:\\s*[·•|/,-]\\s*${NOISE_STAT_PART})*)$`,
  'i',
);
const TRAILING_PUNCT_SEPARATOR_RE = /^[\s·•・|,;:/\\\-_–—｜：]+$/;

const NOISE_HEADER_PATTERNS: readonly RegExp[] = [
  /^(?:\(\d[\d,]*\+?\)\s*)?pinterest(?:\s*\(\d[\d,]*\+?\))?$/i,
  /^(?:log\s*in|sign\s*(?:up|in))\s+to\s+pinterest/i,
  /^sign\s*up\s+to\s+see\s+more/i,
  /^登录以查看更多/i,
  /^continue\s+with\s+(?:google|email|apple|facebook)/i,
  /^\d+\s+new\s+notifications?$/i,
  /^\(\d[\d,]*\+?\)$/,
  /^\d[\d,]*\+$/,
  NOISE_STATS_RE,
  /^[\s·•.,:;!?|/\\\-_]+$/,
];

const EXTENSION_CONTAINER_SELECTOR =
  '#pinterest-saver-root, [data-ps-host], [data-ps-overlay], [data-ps-toast]';
const STRIP_DIRECT_SELECTOR = `button, [role="button"], nav, [aria-hidden="true"], [role="dialog"], [aria-modal="true"], ${EXTENSION_CONTAINER_SELECTOR}`;

interface SafePageUrl {
  hostname: string;
  origin: string;
  canonicalUrl: string;
  segments: string[];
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

function rawLowerHostname(raw: string): string {
  return raw.trim().toLowerCase();
}

function toKebabTokens(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2');
}

function stripTrailingDot(host: string): string {
  return host.replace(/\.$/, '');
}

function decodeSlugSegment(rawSeg: string): string | null {
  if (!rawSeg || ENCODED_TRAVERSAL_OR_SEP_RE.test(rawSeg)) {
    return null;
  }
  if (hasControlOrInvisibleChar(rawSeg) || rawSeg.includes('\\')) {
    return null;
  }

  let current = rawSeg;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    if (!PERCENT_ENCODED_RE.test(current)) {
      break;
    }
    try {
      const next = decodeURIComponent(current);
      if (next === current) {
        break;
      }
      current = next;
    } catch {
      return null;
    }
    if (hasControlOrInvisibleChar(current) || current.includes('/') || current.includes('\\')) {
      return null;
    }
  }

  const trimmed = current.trim();
  if (!trimmed || PERCENT_ENCODED_RE.test(trimmed)) {
    return null;
  }
  if (DOT_ONLY_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function getDocumentHostname(doc: Document): string {
  try {
    const locHost = doc.location?.hostname;
    if (typeof locHost === 'string' && locHost.trim()) {
      return rawLowerHostname(locHost);
    }
  } catch {
    // Ignore restricted location access.
  }

  try {
    const baseUri = doc.baseURI;
    if (typeof baseUri === 'string' && HTTP_SCHEME_RE.test(baseUri)) {
      return rawLowerHostname(new URL(baseUri).hostname);
    }
  } catch {
    // Ignore invalid baseURI (e.g., about:blank).
  }

  return '';
}

function extractRawPath(rawUrl: string): string {
  const withoutSchemeAndAuth = rawUrl.startsWith('/')
    ? rawUrl
    : rawUrl.replace(/^https?:\/\/[^/?#]*/i, '');
  const qIdx = withoutSchemeAndAuth.indexOf('?');
  const hIdx = withoutSchemeAndAuth.indexOf('#');
  let end = withoutSchemeAndAuth.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return withoutSchemeAndAuth.slice(0, end) || '/';
}

function hasInvalidRawPath(rawPath: string): boolean {
  if (!rawPath.startsWith('/') || rawPath.includes('//')) {
    return true;
  }
  if (ENCODED_TRAVERSAL_OR_SEP_RE.test(rawPath)) {
    return true;
  }
  const trimmed = rawPath.slice(1).replace(/\/$/, '');
  if (!trimmed) {
    return false;
  }
  for (const seg of trimmed.split('/')) {
    if (!seg || decodeSlugSegment(seg) === null) {
      return true;
    }
  }
  return false;
}

function parseSafePageUrl(
  url: string,
  doc: Document,
): { ok: true; value: SafePageUrl } | { ok: false; hostname: string } {
  if (typeof url !== 'string') {
    return { ok: false, hostname: '' };
  }
  const raw = url.trim();
  if (!raw || hasControlOrInvisibleChar(raw) || raw.includes('\\')) {
    return { ok: false, hostname: '' };
  }

  let hostname = '';
  let parsed: URL;

  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) {
      return { ok: false, hostname: '' };
    }
    const docHost = getDocumentHostname(doc);
    if (docHost) {
      if (!isPinterestHost(docHost) || isExcludedPinterestHost(docHost)) {
        return { ok: false, hostname: docHost };
      }
      hostname = stripTrailingDot(docHost);
    } else {
      hostname = 'www.pinterest.com';
    }
    if (hasInvalidRawPath(extractRawPath(raw))) {
      return { ok: false, hostname };
    }
    try {
      parsed = new URL(raw, `https://${hostname}`);
    } catch {
      return { ok: false, hostname };
    }
  } else if (HTTP_SCHEME_RE.test(raw)) {
    const authorityMatch = RAW_AUTHORITY_RE.exec(raw);
    const authority = authorityMatch?.[1] ?? '';
    if (
      !authority ||
      authority.includes('@') ||
      authority.includes(':') ||
      authority.includes('%')
    ) {
      return { ok: false, hostname: '' };
    }
    try {
      parsed = new URL(raw);
    } catch {
      return { ok: false, hostname: '' };
    }
    const rawHost = rawLowerHostname(parsed.hostname);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return { ok: false, hostname: rawHost };
    }
    if (!isPinterestHost(rawHost) || isExcludedPinterestHost(rawHost)) {
      return { ok: false, hostname: rawHost };
    }
    hostname = stripTrailingDot(rawHost);
    if (hasInvalidRawPath(extractRawPath(raw))) {
      return { ok: false, hostname };
    }
  } else if (ANY_SCHEME_RE.test(raw)) {
    return { ok: false, hostname: '' };
  } else {
    return { ok: false, hostname: '' };
  }

  if (
    !parsed.pathname.startsWith('/') ||
    parsed.pathname.includes('//') ||
    ENCODED_TRAVERSAL_OR_SEP_RE.test(parsed.pathname)
  ) {
    return { ok: false, hostname };
  }

  const trimmedPath = parsed.pathname.slice(1).replace(/\/$/, '');
  const segments: string[] = [];
  if (trimmedPath) {
    for (const rawSeg of trimmedPath.split('/')) {
      const decoded = decodeSlugSegment(rawSeg);
      if (decoded === null) {
        return { ok: false, hostname };
      }
      segments.push(decoded);
    }
  }

  const origin = `https://${hostname}`;
  const canonicalUrl = `${origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
  return { ok: true, value: { hostname, origin, canonicalUrl, segments } };
}

function unknownContext(hostname: string): PageContext {
  return {
    kind: 'unknown',
    sourceLabel: SOURCE_LABELS.unknown,
    hostname,
  };
}

function isInsideIgnoredContainer(el: Element, options?: { allowNav?: boolean }): boolean {
  const allowNav = options?.allowNav === true;
  let curr: Element | null = el;
  while (curr) {
    if (
      curr.matches(EXTENSION_CONTAINER_SELECTOR) ||
      curr.getAttribute('role') === 'dialog' ||
      curr.getAttribute('aria-modal') === 'true' ||
      curr.getAttribute('aria-hidden') === 'true' ||
      (!allowNav && curr.tagName.toUpperCase() === 'NAV')
    ) {
      return true;
    }
    const testId = curr.getAttribute('data-test-id');
    if (
      testId &&
      (IGNORED_TEST_ID_RE.test(toKebabTokens(testId)) || MORE_IDEAS_TEST_ID_RE.test(testId))
    ) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function cleanHeaderText(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const cleaned = stripControlAndInvisibleChars(raw).replace(COLLAPSE_WS_RE, ' ').trim();
  if (!cleaned) {
    return undefined;
  }
  if (NOISE_HEADER_TEXT.has(cleaned.toLowerCase())) {
    return undefined;
  }
  for (const pattern of NOISE_HEADER_PATTERNS) {
    if (pattern.test(cleaned)) {
      return undefined;
    }
  }
  return cleaned;
}

interface ExtractHeaderTextOptions {
  stripNestedSectionHeader?: boolean;
}

function getVisibleTextExcludingComments(node: Node): string {
  if (node.nodeType === 3) {
    return node.nodeValue ?? '';
  }
  if (node.nodeType !== 1) {
    return '';
  }
  let out = '';
  for (let child = node.firstChild; child; child = child.nextSibling) {
    out += getVisibleTextExcludingComments(child);
  }
  return out;
}

function hasFollowingNonEmptyTextSibling(node: Element, root: Element, skipPunct = false): boolean {
  let curr: Node | null = node;
  while (curr && curr !== root) {
    let sib: Node | null = curr.nextSibling;
    while (sib) {
      if (sib.nodeType === 1 || sib.nodeType === 3) {
        const text = stripControlAndInvisibleChars(getVisibleTextExcludingComments(sib))
          .replace(COLLAPSE_WS_RE, ' ')
          .trim();
        if (text.length > 0 && (!skipPunct || !TRAILING_PUNCT_SEPARATOR_RE.test(text))) {
          return true;
        }
      }
      sib = sib.nextSibling;
    }
    curr = curr.parentNode;
  }
  return false;
}

function trimTrailingEmptyAndPunctNodes(container: Element): void {
  let last: Node | null = container.lastChild;
  while (last) {
    if (last.nodeType === 8 || last.nodeType === 7) {
      last = last.previousSibling;
      continue;
    }
    if (last.nodeType === 1 || last.nodeType === 3) {
      const text = stripControlAndInvisibleChars(getVisibleTextExcludingComments(last))
        .replace(COLLAPSE_WS_RE, ' ')
        .trim();
      if (text.length === 0 || TRAILING_PUNCT_SEPARATOR_RE.test(text)) {
        const prev = last.previousSibling;
        container.removeChild(last);
        last = prev;
        continue;
      }
      if (last.nodeType === 1) {
        const el = last as Element;
        trimTrailingEmptyAndPunctNodes(el);
        const afterText = stripControlAndInvisibleChars(getVisibleTextExcludingComments(el))
          .replace(COLLAPSE_WS_RE, ' ')
          .trim();
        if (afterText.length === 0 || TRAILING_PUNCT_SEPARATOR_RE.test(afterText)) {
          const prev = last.previousSibling;
          container.removeChild(last);
          last = prev;
          continue;
        }
      }
    }
    break;
  }
}

function isInsideDescendantTestId(el: Element, container: Element, testId: string): boolean {
  let curr: Element | null = el;
  while (curr && curr !== container) {
    if (curr.getAttribute('data-test-id') === testId) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function extractStrippedContainerText(
  container: Element,
  options?: ExtractHeaderTextOptions,
): string | undefined {
  if (container.getAttribute('aria-hidden') === 'true') {
    return undefined;
  }
  const clone = container.cloneNode(true);
  if (clone.nodeType !== 1) {
    return undefined;
  }
  const cloneEl = clone as Element;

  let removedBadge = false;
  const removeNodes = cloneEl.querySelectorAll(`${STRIP_DIRECT_SELECTOR}, [data-test-id]`);
  for (const node of removeNodes) {
    if (node.matches(STRIP_DIRECT_SELECTOR)) {
      node.remove();
      removedBadge = true;
      continue;
    }
    const testId = node.getAttribute('data-test-id');
    if (testId) {
      const kebabTestId = toKebabTokens(testId);
      if (
        (options?.stripNestedSectionHeader && testId === 'section-header') ||
        STRIP_BOARD_META_TEST_ID_RE.test(kebabTestId) ||
        IGNORED_TEST_ID_RE.test(kebabTestId) ||
        MORE_IDEAS_TEST_ID_RE.test(testId)
      ) {
        node.remove();
        removedBadge = true;
      }
    }
  }

  // Pass 1: remove unambiguous metadata and badge-tagged paren-count leaf nodes first.
  const leafBadges = cloneEl.querySelectorAll('span, small, sup, sub, div, p, b, i, em, strong');
  const parenCandidates: Element[] = [];
  const punctCandidates: Array<{ node: Element; text: string }> = [];
  for (const node of leafBadges) {
    if (node.children.length > 0) {
      continue;
    }
    const text = stripControlAndInvisibleChars(node.textContent ?? '')
      .replace(COLLAPSE_WS_RE, ' ')
      .trim();
    if (!text) {
      continue;
    }
    const isParenCount = PAREN_COUNT_BADGE_RE.test(text) && !PAREN_YEAR_RE.test(text);
    const hasBadgeTestId = BADGE_TEST_ID_RE.test(
      toKebabTokens(node.getAttribute('data-test-id') ?? ''),
    );
    if (METADATA_BADGE_TEXT_RE.test(text) || (isParenCount && hasBadgeTestId)) {
      node.remove();
      removedBadge = true;
      continue;
    }
    if (isParenCount) {
      parenCandidates.push(node);
    } else if (TRAILING_PUNCT_SEPARATOR_RE.test(text)) {
      punctCandidates.push({ node, text });
    }
  }

  // Pass 2: remove trailing parenthesized counts after metadata, comments, and punctuation separators.
  for (let i = parenCandidates.length - 1; i >= 0; i--) {
    const node = parenCandidates[i];
    if (!node || !cloneEl.contains(node)) {
      continue;
    }
    if (!hasFollowingNonEmptyTextSibling(node, cloneEl, true)) {
      node.remove();
      removedBadge = true;
    }
  }

  // Pass 3: remove trailing separator nodes left behind after metadata/count stripping.
  if (removedBadge) {
    for (let i = punctCandidates.length - 1; i >= 0; i--) {
      const candidate = punctCandidates[i];
      if (!candidate || !cloneEl.contains(candidate.node)) {
        continue;
      }
      if (
        TRAILING_PUNCT_SEPARATOR_RE.test(candidate.text) &&
        !hasFollowingNonEmptyTextSibling(candidate.node, cloneEl, false)
      ) {
        candidate.node.remove();
      }
    }

    trimTrailingEmptyAndPunctNodes(cloneEl);
  }

  return cleanHeaderText(cloneEl.textContent);
}

function extractHeaderElementText(
  container: Element,
  options?: ExtractHeaderTextOptions,
): string | undefined {
  if (isInsideIgnoredContainer(container)) {
    return undefined;
  }

  const headingSelectors = ['h1', 'h2, h3, [role="heading"]'];
  for (const selector of headingSelectors) {
    const headings = container.querySelectorAll(selector);
    for (const heading of headings) {
      if (isInsideIgnoredContainer(heading)) {
        continue;
      }
      if (
        options?.stripNestedSectionHeader &&
        isInsideDescendantTestId(heading, container, 'section-header')
      ) {
        continue;
      }
      const text = extractStrippedContainerText(heading, options);
      if (text) {
        return text;
      }
    }
  }

  return extractStrippedContainerText(container, options);
}

function findHeaderElementText(
  doc: Document,
  selector: string,
  options?: ExtractHeaderTextOptions,
): string | undefined {
  const containers = doc.querySelectorAll(selector);
  for (const container of containers) {
    if (isInsideIgnoredContainer(container)) {
      continue;
    }
    const text = extractHeaderElementText(container, options);
    if (text) {
      return text;
    }
  }
  return undefined;
}

function findFirstValidHeadingText(doc: Document): string | undefined {
  const selectors = ['main h1', '[role="main"] h1', 'h1'];
  for (const selector of selectors) {
    const headings = doc.querySelectorAll(selector);
    for (const heading of headings) {
      if (isInsideIgnoredContainer(heading)) {
        continue;
      }
      const text = extractStrippedContainerText(heading);
      if (text) {
        return text;
      }
    }
  }
  return undefined;
}

function findBoardBreadcrumbName(
  doc: Document,
  board: ExtractedBoard,
  origin: string,
): string | undefined {
  const anchors = doc.querySelectorAll(
    'nav a[href], [role="navigation"] a[href], [data-test-id="board-header"] a[href]',
  );
  const targetUser = board.username.toLowerCase();
  const targetBoard = board.boardSlug.toLowerCase();

  let fallbackNoisy: string | undefined;
  for (const anchor of anchors) {
    if (isInsideIgnoredContainer(anchor, { allowNav: true })) {
      continue;
    }
    const rawHref = anchor.getAttribute('href')?.trim() ?? '';
    if (!rawHref || rawHref.startsWith('#')) {
      continue;
    }

    let candidateUrl: string;
    if (rawHref.startsWith('//')) {
      candidateUrl = `https:${rawHref}`;
    } else if (rawHref.startsWith('/')) {
      candidateUrl = `${origin}${rawHref}`;
    } else if (HTTP_SCHEME_RE.test(rawHref)) {
      candidateUrl = rawHref;
    } else if (!ANY_SCHEME_RE.test(rawHref)) {
      try {
        candidateUrl = new URL(rawHref, `${origin}/`).href;
      } catch {
        continue;
      }
    } else {
      continue;
    }

    const parsed = extractBoardFromUrl(candidateUrl);
    if (!parsed || parsed.sectionSlug) {
      continue;
    }
    if (
      parsed.username.toLowerCase() === targetUser &&
      parsed.boardSlug.toLowerCase() === targetBoard
    ) {
      const text = extractStrippedContainerText(anchor);
      if (text) {
        if (!NOISY_BREADCRUMB_PREFIX_RE.test(text)) {
          return text;
        }
        fallbackNoisy ??= text;
      }
    }
  }

  return fallbackNoisy;
}

function resolveBoardAndSectionNames(
  doc: Document,
  board: ExtractedBoard,
  origin: string,
): { boardName: string; sectionName?: string } {
  const boardNameFromHeader = findHeaderElementText(doc, '[data-test-id="board-header"]', {
    stripNestedSectionHeader: true,
  });
  const fallbackBoardSlug = board.boardSlug.trim();

  if (board.sectionSlug) {
    const fallbackSectionSlug = board.sectionSlug.trim();
    const sectionNameFromHeader = findHeaderElementText(doc, '[data-test-id="section-header"]');
    const breadcrumbName = findBoardBreadcrumbName(doc, board, origin);

    const isNoisyBreadcrumb =
      breadcrumbName !== undefined && NOISY_BREADCRUMB_PREFIX_RE.test(breadcrumbName);

    let resolvedBoardName = boardNameFromHeader;
    if (breadcrumbName) {
      if (!resolvedBoardName) {
        resolvedBoardName = breadcrumbName;
      } else if (
        sectionNameFromHeader &&
        resolvedBoardName.toLowerCase() === sectionNameFromHeader.toLowerCase() &&
        breadcrumbName.toLowerCase() !== sectionNameFromHeader.toLowerCase() &&
        !isNoisyBreadcrumb
      ) {
        resolvedBoardName = breadcrumbName;
      } else if (!sectionNameFromHeader && !isNoisyBreadcrumb) {
        resolvedBoardName = breadcrumbName;
      }
    }
    if (!resolvedBoardName) {
      resolvedBoardName = fallbackBoardSlug;
    }

    let sectionName = sectionNameFromHeader;
    if (!sectionName) {
      const headingText = findFirstValidHeadingText(doc);
      if (headingText && headingText.toLowerCase() !== resolvedBoardName.toLowerCase()) {
        sectionName = headingText;
      } else if (
        breadcrumbName &&
        boardNameFromHeader &&
        boardNameFromHeader.toLowerCase() !== resolvedBoardName.toLowerCase()
      ) {
        sectionName = boardNameFromHeader;
      }
    }

    return {
      boardName: resolvedBoardName,
      sectionName: sectionName ?? fallbackSectionSlug,
    };
  }

  const boardName = boardNameFromHeader ?? findFirstValidHeadingText(doc);
  return { boardName: boardName ?? fallbackBoardSlug };
}

export function detectPageContext(url: string, doc: Document): PageContext {
  const checked = parseSafePageUrl(url, doc);
  if (!checked.ok) {
    return unknownContext(checked.hostname);
  }

  const { hostname, origin, canonicalUrl, segments } = checked.value;
  const first = segments[0];
  const firstLower = first?.toLowerCase() ?? '';
  const second = segments[1];
  const secondLower = second?.toLowerCase() ?? '';
  const thirdLower = segments[2]?.toLowerCase() ?? '';

  if (segments.length === 0 || firstLower === 'homefeed' || firstLower === 'following') {
    return {
      kind: 'home',
      sourceLabel: SOURCE_LABELS.home,
      hostname,
    };
  }

  if (firstLower === 'pin') {
    const parsedPin = parsePinUrl(canonicalUrl);
    if (parsedPin) {
      return {
        kind: 'pin',
        sourceLabel: SOURCE_LABELS.pin,
        pinId: parsedPin.id,
        pinIdKind: parsedPin.kind,
        hostname,
      };
    }
    return unknownContext(hostname);
  }

  if (firstLower === 'search' && segments.length <= 2) {
    return {
      kind: 'search',
      sourceLabel: SOURCE_LABELS.search,
      hostname,
    };
  }

  if (EXPLORE_FIRST_SEGMENTS.has(firstLower)) {
    return {
      kind: 'explore',
      sourceLabel: SOURCE_LABELS.explore,
      hostname,
    };
  }

  const board = extractBoardFromUrl(canonicalUrl);
  if (board) {
    if (segments.length === 3 && BOARD_ADMIN_THIRD_SEGMENTS.has(thirdLower)) {
      return unknownContext(hostname);
    }
    const { boardName, sectionName } = resolveBoardAndSectionNames(doc, board, origin);
    const context: PageContext = {
      kind: 'board',
      sourceLabel: SOURCE_LABELS.board,
      boardName,
      hostname,
    };
    if (sectionName !== undefined) {
      context.sectionName = sectionName;
    }
    return context;
  }

  if (
    segments.length === 2 &&
    !NON_PROFILE_FIRST_SEGMENTS.has(firstLower) &&
    PROFILE_SECOND_SEGMENTS.has(secondLower)
  ) {
    return {
      kind: 'profile',
      sourceLabel: SOURCE_LABELS.profile,
      hostname,
    };
  }

  if (
    segments.length === 1 &&
    (!NON_PROFILE_FIRST_SEGMENTS.has(firstLower) || SELF_PROFILE_FIRST_SEGMENTS.has(firstLower))
  ) {
    return {
      kind: 'profile',
      sourceLabel: SOURCE_LABELS.profile,
      hostname,
    };
  }

  return unknownContext(hostname);
}

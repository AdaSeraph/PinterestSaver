import { loadConfig, saveConfig } from '../core/config';
import { createDedupStore } from '../core/dedup';
import { createI18n, ERROR_I18N_KEYS, formatSaverError } from '../core/i18n';
import {
  createMediaResolver,
  isAllowedPinimgImageUrl,
  type PageMetaHint,
} from '../core/media-resolver';
import {
  createGmStorageAdapter,
  createLocalStorageAdapter,
  createMemoryStorage,
} from '../core/storage';
import {
  type AppConfig,
  type HttpClient,
  type PinSummary,
  type QueueItemStatus,
  type RawPinData,
  SaverError,
  type StorageAdapter,
} from '../core/types';
import { extractBoardFromUrl, parsePinimgUrl, parsePinUrl } from '../core/url-parser';
import {
  createDownloader,
  DEFAULT_REVOKE_DELAY_MS,
  type GmDownloadMode,
} from '../media/downloader';
import { createQueueManager, type QueueSnapshot } from '../media/queue-manager';
import { createBrowserImageTranscoder } from '../media/transcoder';
import { selectBestVideo } from '../media/video-selector';
import { createZipBundler } from '../media/zip-bundler';
import {
  createGmHttpClient,
  createPinApiClient,
  readCsrfTokenFromCookie,
} from '../pinterest/api-client';
import { createDomScanner, type DomScanner } from '../pinterest/dom-scanner';
import {
  extractJsonLdMeta,
  extractOgMeta,
  extractPinsFromDocument,
} from '../pinterest/json-extractor';
import type { NetworkInterceptorStore } from '../pinterest/network-interceptor';
import { detectPageContext } from '../pinterest/page-context';
import { watchRouteChanges } from '../pinterest/route-watcher';
import { createCardOverlayManager } from './card-overlay';
import { createDetailButton, extractDomCarouselPin } from './detail-button';
import { createFloatingPanel } from './floating-panel';
import { createDefaultGmMenuApi, createGmMenuController, type GmMenuApi } from './gm-menu';
import { createHotkeyController } from './hotkey';
import { createQueueView } from './queue-view';
import { createSettingsView, type UiDownloadMode } from './settings-view';
import { mountShadowHost, SHADOW_HOST_ID, splitNoticeTokens } from './shadow-host';
import { createToastManager } from './toast';

export interface AppRuntimeDeps {
  doc?: Document;
  win?: Window;
  pageWindow?: Window;
  interceptor: Pick<NetworkInterceptorStore, 'getPin' | 'getByImageHash'>;
  storage?: StorageAdapter;
  http?: HttpClient;
  gmDownloadMode?: GmDownloadMode;
  gmMenuApi?: GmMenuApi | null;
}

export interface PinterestSaverAppHandle {
  destroy(): void;
  getConfig(): AppConfig;
}

function createDefaultStorage(win: Window): StorageAdapter {
  if (typeof GM_getValue === 'function' && typeof GM_setValue === 'function') {
    return createGmStorageAdapter({
      getValue: <T>(key: string, defaultValue?: T): T => GM_getValue<T>(key, defaultValue),
      setValue: <T>(key: string, value: T): void => {
        GM_setValue(key, value as Tampermonkey.StorageValue);
      },
    });
  }
  try {
    return createLocalStorageAdapter(win.localStorage);
  } catch {
    return createMemoryStorage();
  }
}

function createDefaultHttp(): HttpClient {
  if (typeof GM_xmlhttpRequest === 'function') {
    return createGmHttpClient(GM_xmlhttpRequest);
  }
  return {
    getText: () => Promise.reject(new SaverError('NETWORK_ERROR', 'GM_xmlhttpRequest unavailable')),
    getBytes: () =>
      Promise.reject(new SaverError('NETWORK_ERROR', 'GM_xmlhttpRequest unavailable')),
    head: () => Promise.reject(new SaverError('NETWORK_ERROR', 'GM_xmlhttpRequest unavailable')),
  };
}

function detectGmDownloadMode(): GmDownloadMode | undefined {
  if (typeof GM_info !== 'object' || GM_info === null) {
    return undefined;
  }
  const mode = GM_info.downloadMode;
  if (mode === 'browser' || mode === 'native' || mode === 'disabled') {
    return mode;
  }
  return undefined;
}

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
const MAX_DECODE_PASSES = 6;
const PERCENT_ENCODED_RE = /%[0-9a-f]{2}/i;

function safeDecodeMetaPathname(value: string): string | null {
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

function hasBannedMetaMediaPath(value: string): boolean {
  if (BANNED_MEDIA_PATH_RE.test(value)) {
    return true;
  }
  const decoded = safeDecodeMetaPathname(value);
  if (decoded === null) {
    return true;
  }
  return BANNED_MEDIA_PATH_RE.test(decoded);
}

function hasAvatarMetaPathSegment(pathname: string): boolean {
  const decoded = safeDecodeMetaPathname(pathname);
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

// Mirrors detail-button.ts:isValidDetailImageUrl so readHeadOgImageState stays aligned with
// detail-button.ts's validOgImage ?? validLdImage fallback without modifying detail-button.ts.
function isValidPinDetailMetaImageUrl(rawUrl: string): boolean {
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
  if (hasBannedMetaMediaPath(urlObj.pathname) || hasBannedMetaMediaPath(trimmed)) {
    return false;
  }
  if (hasAvatarMetaPathSegment(urlObj.pathname)) {
    return false;
  }
  return true;
}

export function startPinterestSaver(deps: AppRuntimeDeps): PinterestSaverAppHandle {
  const doc = deps.doc ?? document;
  const win = deps.win ?? window;
  const pageWin = deps.pageWindow ?? win;
  const { interceptor } = deps;

  if (doc.getElementById(SHADOW_HOST_ID)) {
    return {
      destroy(): void {
        // Already mounted in this document.
      },
      getConfig: () => loadConfig(deps.storage ?? createDefaultStorage(win)),
    };
  }

  let destroyed = false;
  const storage = deps.storage ?? createDefaultStorage(win);
  let config: AppConfig = loadConfig(storage);
  const dedupStore = createDedupStore(storage);
  const i18n = createI18n(config.language);

  const gmDownloadFn =
    typeof GM_download === 'function'
      ? (details: Tampermonkey.DownloadRequest) => GM_download(details)
      : undefined;
  const gmDownloadMode = deps.gmDownloadMode ?? detectGmDownloadMode();
  const effectiveDownloadMode: UiDownloadMode = !gmDownloadFn
    ? 'anchor_blob'
    : (gmDownloadMode ?? 'unknown');

  const http = deps.http ?? createDefaultHttp();
  const apiClient =
    deps.http || typeof GM_xmlhttpRequest === 'function'
      ? createPinApiClient(http, {
          baseOrigin: win.location.origin,
          defaultSourceUrl: () => `${win.location.pathname}${win.location.search}`,
          getCsrfToken: () => {
            try {
              return readCsrfTokenFromCookie(doc.cookie);
            } catch {
              return null;
            }
          },
        })
      : null;

  let cachedPageUrl = '';
  let cachedPagePins: Map<string, RawPinData> | null = null;
  const invalidatePagePinCache = (): void => {
    cachedPageUrl = '';
    cachedPagePins = null;
  };
  const getPagePins = (): { pins: Map<string, RawPinData>; refreshed: boolean } => {
    const href = win.location.href;
    if (!cachedPagePins || cachedPageUrl !== href) {
      cachedPageUrl = href;
      cachedPagePins = extractPinsFromDocument(doc);
      return { pins: cachedPagePins, refreshed: true };
    }
    return { pins: cachedPagePins, refreshed: false };
  };

  let scanner: DomScanner | null = null;
  const getCurrentPageContext = () =>
    scanner ? scanner.getPageContext() : detectPageContext(win.location.href, doc);

  const extractPagePin = (pinId: string): RawPinData | undefined => {
    const { pins, refreshed } = getPagePins();
    const existing = pins.get(pinId);
    if (existing) {
      return existing;
    }
    if (!refreshed) {
      cachedPagePins = extractPinsFromDocument(doc);
      cachedPageUrl = win.location.href;
      const rescanned = cachedPagePins.get(pinId);
      if (rescanned) {
        return rescanned;
      }
    }
    const ctx = getCurrentPageContext();
    if (ctx.kind === 'pin' && ctx.pinId === pinId) {
      return extractDomCarouselPin(doc, pinId);
    }
    return undefined;
  };

  const initialPageCtx = detectPageContext(win.location.href, doc);
  const initialPinId = initialPageCtx.kind === 'pin' ? initialPageCtx.pinId : undefined;
  let hasSpaNavigated = false;
  let lastRoutePinId: string | undefined = initialPinId;
  let lastDistinctPinId: string | undefined = initialPinId;
  let cleanLagOriginPinId: string | undefined;
  let routeTransitionGen = 0;
  let preserveClqoForRouteGen: number | undefined;
  let f3Og02Mixed:
    | { pinId: string; prevPinId: string; keys: ReadonlySet<string>; allowLagGrace: boolean }
    | undefined;
  let mixedBoardDeferred:
    { pinId: string; allowedNextPinId: string; keys: ReadonlySet<string> } | undefined;
  let firstSpcDeferred: { pinId: string; keys: ReadonlySet<string> } | undefined;
  const MAX_OG_TRACK_ENTRIES = 500;
  const taintedOgPinIds = new Set<string>();
  const ogImageOwners = new Map<string, string>();
  const claimedPins = new Set<string>();
  const poisonedRoutePins = new Set<string>();
  const samePinConflictPins = new Set<string>();
  const quarantinedOgKeys = new Set<string>();
  const overflowQuarantinedOgKeys = new Set<string>();
  const claimedMetaBaselines = new Map<string, Set<string>>();
  const secondaryBaselineOnlyKeys = new Set<string>();
  const pendingSamePinQuarantine = new Map<string, Set<string>>();
  const cleanLagQuarantinedOwners = new Map<string, string>();

  const addBoundedSetEntry = (set: Set<string>, pinId: string): void => {
    if (set.has(pinId)) {
      return;
    }
    if (set.size >= MAX_OG_TRACK_ENTRIES) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) {
        set.delete(oldest);
      }
    }
    set.add(pinId);
  };

  const addClaimedPin = (pinId: string): void => addBoundedSetEntry(claimedPins, pinId);
  const addPoisonedRoutePin = (pinId: string): void => addBoundedSetEntry(poisonedRoutePins, pinId);
  const addSamePinConflictPin = (pinId: string): void =>
    addBoundedSetEntry(samePinConflictPins, pinId);
  const addTaintedPinId = (pinId: string): void => addBoundedSetEntry(taintedOgPinIds, pinId);
  const addQuarantinedOgKey = (key: string): void => addBoundedSetEntry(quarantinedOgKeys, key);
  const addOverflowQuarantinedOgKey = (key: string): void =>
    addBoundedSetEntry(overflowQuarantinedOgKeys, key);
  const isQuarantinedOgKey = (key: string): boolean =>
    quarantinedOgKeys.has(key) || overflowQuarantinedOgKeys.has(key);
  const addSecondaryBaselineKey = (key: string): void =>
    addBoundedSetEntry(secondaryBaselineOnlyKeys, key);

  // First-owner-wins: intentionally fail-closed on P8 (two distinct repins sharing the exact same
  // og:image URL) so a lagging SPA <head> image from a prior pin can never leak onto another pin
  // when cachedPin/pagePin/DOM media are absent.
  const claimOgImageOwner = (key: string, pinId: string): void => {
    if (ogImageOwners.has(key)) {
      return;
    }
    if (ogImageOwners.size >= MAX_OG_TRACK_ENTRIES) {
      const oldest = ogImageOwners.keys().next().value;
      if (oldest !== undefined) {
        ogImageOwners.delete(oldest);
      }
    }
    ogImageOwners.set(key, pinId);
  };

  const canonicalizeOgImageKey = (rawUrl: string): string => {
    const trimmed = rawUrl.trim();
    try {
      const parsed = new URL(trimmed, win.location.href);
      const pinimg = parsePinimgUrl(parsed.href);
      if (pinimg?.hash) {
        return `pinimg:${pinimg.hash.toLowerCase()}`;
      }
      return `${parsed.origin.toLowerCase()}${parsed.pathname}`;
    } catch {
      return trimmed.toLowerCase();
    }
  };

  const readHeadOgPinIds = (): {
    count: number;
    pinIds: string[];
    invalid: boolean;
    hasNonEmptyInvalid: boolean;
    allNonPinAreValidBoards: boolean;
  } => {
    const metas = doc.head?.querySelectorAll('meta') ?? [];
    let count = 0;
    const pinIds: string[] = [];
    let invalid = false;
    let hasNonEmptyInvalid = false;
    let allNonPinAreValidBoards = true;
    for (const el of metas) {
      const prop = el.getAttribute('property')?.toLowerCase().trim() ?? '';
      const name = el.getAttribute('name')?.toLowerCase().trim() ?? '';
      if (prop === 'og:url' || (!prop && name === 'og:url')) {
        count += 1;
        const content = el.getAttribute('content')?.trim() ?? '';
        const parsed = content ? parsePinUrl(content) : null;
        if (!parsed) {
          invalid = true;
          if (content) {
            hasNonEmptyInvalid = true;
            if (extractBoardFromUrl(content) === null) {
              allNonPinAreValidBoards = false;
            }
          } else {
            allNonPinAreValidBoards = false;
          }
        } else {
          pinIds.push(parsed.id);
        }
      }
    }
    return { count, pinIds, invalid, hasNonEmptyInvalid, allNonPinAreValidBoards };
  };

  const PIN_PRIORITY_LD_TYPES: ReadonlySet<string> = new Set([
    'socialmediaposting',
    'imageobject',
    'videoobject',
    'recipe',
    'article',
    'creativework',
    'howto',
    'product',
    'blogposting',
  ]);
  const MAX_LD_DEPTH = 8;
  const MAX_LD_VISITED = 50000;

  const isPlainJsonObject = (value: unknown): value is Record<string, unknown> => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value) as unknown;
    return proto === Object.prototype || proto === null;
  };

  const isPriorityLdNode = (node: Record<string, unknown>): boolean => {
    if (!Object.prototype.hasOwnProperty.call(node, '@type')) {
      return false;
    }
    let rawType: unknown;
    try {
      rawType = node['@type'];
    } catch {
      return false;
    }
    try {
      const types =
        typeof rawType === 'string'
          ? [rawType]
          : Array.isArray(rawType)
            ? rawType.filter((t): t is string => typeof t === 'string')
            : [];
      return types.some((t) => PIN_PRIORITY_LD_TYPES.has(t.trim().toLowerCase()));
    } catch {
      return false;
    }
  };

  const collectAllJsonLdImageKeys = (): { keys: string[]; truncated: boolean } => {
    const seenScripts = new Set<Element>();
    const scripts: Element[] = [];
    for (const el of doc.querySelectorAll('script[type="application/ld+json"]')) {
      if (!seenScripts.has(el)) {
        seenScripts.add(el);
        scripts.push(el);
      }
    }
    for (const el of doc.querySelectorAll('script[type]')) {
      if (seenScripts.has(el)) {
        continue;
      }
      let typeAttr: string | null = null;
      try {
        typeAttr = el.getAttribute('type');
      } catch {
        continue;
      }
      if (
        ((typeAttr ?? '').split(';', 1)[0] ?? '').trim().toLowerCase() === 'application/ld+json'
      ) {
        seenScripts.add(el);
        scripts.push(el);
      }
    }
    const uniqueKeySet = new Set<string>();
    const uniqueKeys: string[] = [];
    const visited = new WeakSet<object>();
    let visitedCount = 0;
    let truncated = false;
    let depthExceeded = false;
    const isAtKeyCap = (): boolean => uniqueKeySet.size > MAX_OG_TRACK_ENTRIES;
    const recordValidUrl = (rawUrl: string): void => {
      const trimmed = rawUrl.trim();
      if (!trimmed || isAtKeyCap() || !isValidPinDetailMetaImageUrl(trimmed)) {
        return;
      }
      const key = canonicalizeOgImageKey(trimmed);
      if (!uniqueKeySet.has(key)) {
        uniqueKeySet.add(key);
        uniqueKeys.push(key);
      }
    };
    const collectLdImageUrlsFromField = (rootRaw: unknown): void => {
      const stack: Array<{ raw: unknown; depth: number }> = [{ raw: rootRaw, depth: 0 }];
      while (stack.length > 0) {
        if (isAtKeyCap()) {
          break;
        }
        const frame = stack.pop();
        if (!frame) {
          break;
        }
        const { raw, depth } = frame;
        // extractLdImageUrl() recurses over nested arrays without a depth cap, so mark
        // depthExceeded when exceeding MAX_LD_DEPTH and keep traversing iteratively within
        // MAX_LD_VISITED so deeply nested URLs fail closed and sibling @graph/<script>
        // nodes are still discovered and quarantined (W12-A-02 / W13-A-01).
        if (depth > MAX_LD_DEPTH) {
          depthExceeded = true;
        }
        visitedCount += 1;
        if (visitedCount > MAX_LD_VISITED) {
          truncated = true;
          break;
        }
        if (typeof raw === 'string') {
          recordValidUrl(raw);
          continue;
        }
        if (Array.isArray(raw)) {
          if (visited.has(raw)) {
            continue;
          }
          visited.add(raw);
          let rawLength: number;
          try {
            rawLength = raw.length;
          } catch {
            // Fail closed without aborting sibling nodes/scripts on a throwing array length getter.
            depthExceeded = true;
            continue;
          }
          const remainingBudget = MAX_LD_VISITED - visitedCount - stack.length;
          if (remainingBudget < rawLength) {
            truncated = true;
          }
          const limit = Math.max(0, Math.min(rawLength, remainingBudget));
          for (let i = limit - 1; i >= 0; i -= 1) {
            try {
              stack.push({ raw: raw[i], depth: depth + 1 });
            } catch {
              // Ignore hostile getters on individual JSON-LD array elements while counting budget.
              visitedCount += 1;
              if (visitedCount > MAX_LD_VISITED) {
                truncated = true;
                break;
              }
            }
          }
          continue;
        }
        if (isPlainJsonObject(raw)) {
          if (visited.has(raw)) {
            continue;
          }
          visited.add(raw);
          for (const field of ['url', 'contentUrl'] as const) {
            if (!Object.prototype.hasOwnProperty.call(raw, field)) {
              continue;
            }
            try {
              const val = raw[field];
              if (typeof val === 'string') {
                recordValidUrl(val);
              }
            } catch {
              // Ignore hostile getters on JSON-LD image objects.
            }
            if (isAtKeyCap()) {
              break;
            }
          }
        }
      }
    };
    const visitNodes = (raw: unknown, depth: number): void => {
      if (
        depth > MAX_LD_DEPTH ||
        isAtKeyCap() ||
        truncated ||
        raw === null ||
        typeof raw !== 'object'
      ) {
        return;
      }
      if (visited.has(raw)) {
        return;
      }
      visited.add(raw);
      visitedCount += 1;
      if (visitedCount > MAX_LD_VISITED) {
        truncated = true;
        return;
      }
      if (Array.isArray(raw)) {
        let rawLength: number;
        try {
          rawLength = raw.length;
        } catch {
          // Fail closed without aborting sibling nodes/scripts on a throwing array length getter.
          depthExceeded = true;
          return;
        }
        for (let i = 0; i < rawLength; i += 1) {
          let item: unknown;
          try {
            item = raw[i];
          } catch {
            // Ignore hostile getters on individual JSON-LD array elements while counting budget.
            visitedCount += 1;
            if (visitedCount > MAX_LD_VISITED) {
              truncated = true;
              break;
            }
            continue;
          }
          visitNodes(item, depth + 1);
          if (isAtKeyCap() || truncated) {
            break;
          }
        }
        return;
      }
      if (!isPlainJsonObject(raw)) {
        return;
      }
      // Skip non-priority objects without consuming a priority-image cap so dummy nodes
      // cannot hide subsequent SocialMediaPosting nodes (W11-A-02).
      if (isPriorityLdNode(raw) && Object.prototype.hasOwnProperty.call(raw, 'image')) {
        try {
          collectLdImageUrlsFromField(raw.image);
        } catch {
          // Ignore hostile JSON-LD image getter.
        }
      }
      if (!isAtKeyCap() && !truncated && Object.prototype.hasOwnProperty.call(raw, '@graph')) {
        try {
          const graph = raw['@graph'];
          if (Array.isArray(graph)) {
            visitNodes(graph, depth + 1);
          }
        } catch {
          // Ignore hostile @graph getter.
        }
      }
    };
    for (const el of scripts) {
      if (isAtKeyCap() || truncated) {
        break;
      }
      let text = '';
      try {
        text = el.textContent?.trim() ?? '';
      } catch {
        continue;
      }
      if (!text || (text[0] !== '{' && text[0] !== '[')) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        visitNodes(parsed, 0);
      } catch {
        // Ignore malformed JSON-LD script blocks.
      }
    }
    return { keys: uniqueKeys, truncated: truncated || depthExceeded };
  };

  const pushUniqueKey = (target: string[], seen: Set<string>, key: string): void => {
    if (!seen.has(key)) {
      seen.add(key);
      target.push(key);
    }
  };

  const readHeadOgImageState = (): {
    keys: string[];
    allKeys: string[];
    overflow: boolean;
    primaryIsOgImage: boolean;
  } => {
    const metas = doc.head?.querySelectorAll('meta') ?? [];
    const ogHttpsEntries: Array<{ raw: string; key: string }> = [];
    const ogOtherEntries: Array<{ raw: string; key: string }> = [];
    const twHttpsEntries: Array<{ raw: string; key: string }> = [];
    const twOtherEntries: Array<{ raw: string; key: string }> = [];
    for (const el of metas) {
      const prop = el.getAttribute('property')?.toLowerCase().trim() ?? '';
      const name = el.getAttribute('name')?.toLowerCase().trim() ?? '';
      const key = prop || name;
      const content = el.getAttribute('content')?.trim() ?? '';
      if (!content) {
        continue;
      }
      const isHttps = /^https:\/\//i.test(content);
      const entry = { raw: content, key: canonicalizeOgImageKey(content) };
      if (key === 'og:image:secure_url' || key === 'og:image') {
        (isHttps ? ogHttpsEntries : ogOtherEntries).push(entry);
      } else if (key === 'twitter:image') {
        (isHttps ? twHttpsEntries : twOtherEntries).push(entry);
      }
    }
    const metaEntries =
      ogHttpsEntries.length > 0
        ? ogHttpsEntries
        : twHttpsEntries.length > 0
          ? twHttpsEntries
          : ogOtherEntries.length > 0
            ? ogOtherEntries
            : twOtherEntries;
    // Collect valid keys across ALL metadata channels (og/twitter https/http + all head/body
    // JSON-LD priority nodes) so secondary channels cannot hide mixed owned/unowned state
    // (W10-C1-01), while keeping `keys` on the primary winning tier so R6-02 stays intact.
    const allSeen = new Set<string>();
    const allKeys: string[] = [];
    for (const group of [ogHttpsEntries, twHttpsEntries, ogOtherEntries, twOtherEntries]) {
      for (const entry of group) {
        if (isValidPinDetailMetaImageUrl(entry.raw)) {
          pushUniqueKey(allKeys, allSeen, entry.key);
        }
      }
    }
    const ldResult = collectAllJsonLdImageKeys();
    for (const ldKey of ldResult.keys) {
      pushUniqueKey(allKeys, allSeen, ldKey);
    }
    const overflow = ldResult.truncated;
    const ldImageUrl = extractJsonLdMeta(doc).imageUrl?.trim();
    if (ldImageUrl && isValidPinDetailMetaImageUrl(ldImageUrl)) {
      pushUniqueKey(allKeys, allSeen, canonicalizeOgImageKey(ldImageUrl));
      const winningOgImageUrl = extractOgMeta(doc).imageUrl?.trim();
      if (!winningOgImageUrl || !isValidPinDetailMetaImageUrl(winningOgImageUrl)) {
        const seen = new Set<string>();
        const keys: string[] = [];
        for (const entry of metaEntries) {
          if (isValidPinDetailMetaImageUrl(entry.raw)) {
            pushUniqueKey(keys, seen, entry.key);
          }
        }
        pushUniqueKey(keys, seen, canonicalizeOgImageKey(ldImageUrl));
        return { keys, allKeys, overflow, primaryIsOgImage: false };
      }
    }
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const entry of metaEntries) {
      if (isValidPinDetailMetaImageUrl(entry.raw)) {
        pushUniqueKey(keys, seen, entry.key);
      }
    }
    const primaryIsOgImage =
      (ogHttpsEntries.length > 0 || (twHttpsEntries.length === 0 && ogOtherEntries.length > 0)) &&
      keys.length > 0;
    return { keys, allKeys, overflow, primaryIsOgImage };
  };

  interface HeadOgInfo {
    count: number;
    pinIds: string[];
    uniquePinIds: Set<string>;
    invalid: boolean;
    hasNonEmptyInvalid: boolean;
    allNonPinAreValidBoards: boolean;
    keys: string[];
    allKeys: string[];
    overflow: boolean;
    primaryIsOgImage: boolean;
  }

  type HeadOgClass =
    | { kind: 'empty_url' }
    | { kind: 'pure_non_pin' }
    | { kind: 'mixed_or_malformed' }
    | { kind: 'self_only' }
    | { kind: 'single_prev' }
    | { kind: 'single_foreign'; pinId: string };

  const readHeadOgInfo = (): HeadOgInfo => {
    const { count, pinIds, invalid, hasNonEmptyInvalid, allNonPinAreValidBoards } =
      readHeadOgPinIds();
    const { keys, allKeys, overflow, primaryIsOgImage } = readHeadOgImageState();
    return {
      count,
      pinIds,
      uniquePinIds: new Set(pinIds),
      invalid,
      hasNonEmptyInvalid,
      allNonPinAreValidBoards,
      keys,
      allKeys,
      overflow,
      primaryIsOgImage,
    };
  };

  const classifyHeadOg = (
    info: HeadOgInfo,
    targetPinId: string,
    prevDistinctPinId: string | undefined,
  ): HeadOgClass => {
    if (info.count === 0) {
      return { kind: 'empty_url' };
    }
    if (info.invalid) {
      return info.pinIds.length === 0 ? { kind: 'pure_non_pin' } : { kind: 'mixed_or_malformed' };
    }
    if (info.uniquePinIds.size > 1) {
      return { kind: 'mixed_or_malformed' };
    }
    const onlyPinId = info.pinIds[0];
    if (onlyPinId === undefined) {
      return { kind: 'pure_non_pin' };
    }
    if (onlyPinId === targetPinId) {
      return { kind: 'self_only' };
    }
    if (onlyPinId === prevDistinctPinId) {
      return { kind: 'single_prev' };
    }
    return { kind: 'single_foreign', pinId: onlyPinId };
  };

  const isCleanSinglePinOg = (info: HeadOgInfo, pinId: string): boolean =>
    !info.invalid && info.count > 0 && info.uniquePinIds.size === 1 && info.pinIds[0] === pinId;

  const isKeyFreeOrOwnedBy = (key: string, pinId: string): boolean => {
    if (isQuarantinedOgKey(key)) {
      return false;
    }
    const owner = ogImageOwners.get(key);
    return owner === undefined || owner === pinId;
  };

  const recordClaimedMetaBaseline = (
    pinId: string,
    allKeys: string[],
    primaryKeys: string[],
  ): void => {
    if (claimedMetaBaselines.has(pinId) || allKeys.length > MAX_OG_TRACK_ENTRIES) {
      return;
    }
    if (claimedMetaBaselines.size >= MAX_OG_TRACK_ENTRIES) {
      const oldest = claimedMetaBaselines.keys().next().value;
      if (oldest !== undefined) {
        claimedMetaBaselines.delete(oldest);
      }
    }
    claimedMetaBaselines.set(pinId, new Set(allKeys));
    // Track initial SSR secondary-only keys so shared logos (R4-01) stay allowed as secondary
    // channels across clean departures without being promoted into another pin's primary og:image.
    const primaryKeySet = new Set(primaryKeys);
    for (const key of allKeys) {
      if (!primaryKeySet.has(key) && !ogImageOwners.has(key) && !isQuarantinedOgKey(key)) {
        addSecondaryBaselineKey(key);
      }
    }
  };

  // Bounds each tracking collection to MAX_OG_TRACK_ENTRIES (strictly lockstep
  // for 1-key-per-pin while multi-key pins advance ogImageOwners faster):
  // addClaimedPin(pinId) is called iff at least one new key was inserted into
  // ogImageOwners for pinId.
  const claimUnownedKeysForPin = (keys: string[], pinId: string, allKeys?: string[]): boolean => {
    if (
      keys.length === 0 ||
      !keys.every((key) => isKeyFreeOrOwnedBy(key, pinId) && !secondaryBaselineOnlyKeys.has(key))
    ) {
      return false;
    }
    let claimedAny = false;
    for (const key of keys) {
      if (!ogImageOwners.has(key)) {
        claimOgImageOwner(key, pinId);
        claimedAny = true;
      }
    }
    if (claimedAny) {
      cleanLagQuarantinedOwners.clear();
      addClaimedPin(pinId);
      if (allKeys) {
        recordClaimedMetaBaseline(pinId, allKeys, keys);
      }
    }
    return claimedAny;
  };

  const hasBlockedKey = (keys: string[]): boolean =>
    keys.some((key) => ogImageOwners.has(key) || isQuarantinedOgKey(key));

  const hasSecondaryBaselinePrimary = (keys: string[]): boolean =>
    keys.some((key) => secondaryBaselineOnlyKeys.has(key));

  // Checks quarantined and foreign-owned keys across ALL metadata channels, promoted
  // secondaryBaselineOnlyKeys in primary og:image, and (strictly on claimed pins) foreign
  // secondaryBaselineOnlyKeys absent from pinId's SSR baseline. Unclaimed R4-01 arrivals and
  // claimed R6-02 pins presenting their own unchanged SSR baseline (all primary keys owned by
  // pinId, foreign key strictly secondary and unquarantined) stay intact.
  const hasNonSelfBlockedMeta = (
    primaryKeys: string[],
    allKeys: string[],
    pinId: string,
  ): boolean => {
    if (hasSecondaryBaselinePrimary(primaryKeys)) {
      return true;
    }
    const isClaimed = claimedPins.has(pinId);
    const baseline = isClaimed ? claimedMetaBaselines.get(pinId) : undefined;
    const primaryKeySet = new Set(primaryKeys);
    const allPrimaryOwnedByPin =
      isClaimed &&
      primaryKeys.length > 0 &&
      primaryKeys.every((key) => ogImageOwners.get(key) === pinId);
    return allKeys.some((key) => {
      if (isQuarantinedOgKey(key)) {
        return true;
      }
      const owner = ogImageOwners.get(key);
      if (owner !== undefined) {
        if (owner === pinId) {
          return false;
        }
        return !(allPrimaryOwnedByPin && !primaryKeySet.has(key) && (baseline?.has(key) ?? false));
      }
      return isClaimed && secondaryBaselineOnlyKeys.has(key) && !(baseline?.has(key) ?? false);
    });
  };

  // Checks strictly secondary-only keys (!primaryKeySet.has(key)) that are neither owned nor in
  // pinId's SSR baseline. Rejects unseen/foreign secondary keys paired with primary unowned keys
  // on claimed pins (W16-A-01b / W16-C2-01) while preserving primary-only C3-04.
  const hasUnexpectedUnownedSecondary = (
    pinId: string,
    primaryKeys: string[],
    allKeys: string[],
  ): boolean => {
    const primaryKeySet = new Set(primaryKeys);
    const baseline = claimedMetaBaselines.get(pinId);
    return allKeys.some(
      (key) => !primaryKeySet.has(key) && !ogImageOwners.has(key) && !(baseline?.has(key) ?? false),
    );
  };

  // Flags a claimed pin that no longer displays any self-owned primary key while still carrying
  // a secondaryBaselineOnlyKeys logo in a secondary channel (NEW-CLAIMED-SEC-BASELINE-NOSELF).
  const hasOrphanedSecondaryBaseline = (
    primaryKeys: string[],
    allKeys: string[],
    pinId: string,
  ): boolean => {
    if (primaryKeys.length === 0 || primaryKeys.some((k) => ogImageOwners.get(k) === pinId)) {
      return false;
    }
    const primaryKeySet = new Set(primaryKeys);
    return allKeys.some((k) => !primaryKeySet.has(k) && secondaryBaselineOnlyKeys.has(k));
  };

  // Flags unowned secondaryBaselineOnlyKeys absent from pinId's SSR baseline on poisoned or
  // unclaimed-tainted pins (NEW-TAINTED-SEC-BASE / TRACE_D9_UNCLAIMED_BASE_LOGO_SEC).
  const hasForeignSecondaryBaseline = (allKeys: string[], pinId: string): boolean => {
    const baseline = claimedMetaBaselines.get(pinId);
    return allKeys.some(
      (key) =>
        !ogImageOwners.has(key) &&
        secondaryBaselineOnlyKeys.has(key) &&
        !(baseline?.has(key) ?? false),
    );
  };

  // Rejects quarantined keys, foreign-owned keys (except an unchanged strictly-secondary SSR
  // baseline key on an R6-02 pin whose primary keys are all self-owned), and unowned keys
  // outside pinId's SSR baseline so tainted claimed pins cannot clear taint on foreign secondary.
  const hasUnexpectedSecondaryKey = (
    primaryKeys: string[],
    allKeys: string[],
    pinId: string,
  ): boolean => {
    const baseline = claimedMetaBaselines.get(pinId);
    const primaryKeySet = new Set(primaryKeys);
    const allPrimaryOwnedByPin =
      claimedPins.has(pinId) &&
      primaryKeys.length > 0 &&
      primaryKeys.every((key) => ogImageOwners.get(key) === pinId);
    return allKeys.some((key) => {
      if (isQuarantinedOgKey(key)) {
        return true;
      }
      const owner = ogImageOwners.get(key);
      if (owner !== undefined) {
        if (owner === pinId) {
          return false;
        }
        return !(allPrimaryOwnedByPin && !primaryKeySet.has(key) && (baseline?.has(key) ?? false));
      }
      return !(baseline?.has(key) ?? false);
    });
  };

  const recordCleanLagQuarantinedOwner = (key: string, pinId: string): void => {
    if (cleanLagQuarantinedOwners.has(key)) {
      cleanLagQuarantinedOwners.delete(key);
    } else if (cleanLagQuarantinedOwners.size >= MAX_OG_TRACK_ENTRIES) {
      const oldest = cleanLagQuarantinedOwners.keys().next().value;
      if (oldest !== undefined) {
        cleanLagQuarantinedOwners.delete(oldest);
      }
    }
    cleanLagQuarantinedOwners.set(key, pinId);
  };

  const quarantineUnownedKeys = (
    keys: string[],
    overflowPinId?: string,
    preserveCleanLagOwners = false,
  ): boolean => {
    if (keys.length > 0 && (!preserveCleanLagOwners || keys.length > MAX_OG_TRACK_ENTRIES)) {
      cleanLagQuarantinedOwners.clear();
      preserveClqoForRouteGen = undefined;
    }
    if (keys.length > MAX_OG_TRACK_ENTRIES) {
      if (overflowPinId !== undefined) {
        addPoisonedRoutePin(overflowPinId);
      }
      return false;
    }
    for (const key of keys) {
      if (!ogImageOwners.has(key) && !overflowQuarantinedOgKeys.has(key)) {
        addQuarantinedOgKey(key);
      }
    }
    return true;
  };

  const quarantineOverflowUnownedKeys = (keys: string[], overflowPinId?: string): void => {
    cleanLagQuarantinedOwners.clear();
    preserveClqoForRouteGen = undefined;
    if (keys.length > MAX_OG_TRACK_ENTRIES) {
      if (overflowPinId !== undefined) {
        addPoisonedRoutePin(overflowPinId);
      }
      return;
    }
    for (const key of keys) {
      if (!ogImageOwners.has(key) && !quarantinedOgKeys.has(key)) {
        addOverflowQuarantinedOgKey(key);
      }
    }
  };

  const clearF3Og02Mixed = (): void => {
    if (!f3Og02Mixed) {
      return;
    }
    const prior = f3Og02Mixed;
    f3Og02Mixed = undefined;
    if (prior.keys.size > 0) {
      quarantineUnownedKeys([...prior.keys], prior.pinId);
    }
  };

  const clearDeferredMixedBoard = (): void => {
    if (!mixedBoardDeferred) {
      return;
    }
    const deferred = mixedBoardDeferred;
    mixedBoardDeferred = undefined;
    if (deferred.keys.size > 0) {
      quarantineUnownedKeys([...deferred.keys], deferred.pinId);
    }
  };

  const flushPendingQuarantine = (pinId: string): void => {
    const pending = pendingSamePinQuarantine.get(pinId);
    if (!pending) {
      return;
    }
    pendingSamePinQuarantine.delete(pinId);
    if (pending.size > 0) {
      quarantineUnownedKeys([...pending], pinId);
    }
  };

  const filterUnownedUnquarantined = (keys: string[]): string[] =>
    keys.filter((key) => !ogImageOwners.has(key) && !isQuarantinedOgKey(key));

  const poisonUniquePinIdsOnOverflow = (ids: ReadonlySet<string>): void => {
    if (ids.size <= MAX_OG_TRACK_ENTRIES) {
      for (const id of ids) {
        addPoisonedRoutePin(id);
      }
    }
  };

  const isPinEligibleForClaim = (id: string): boolean =>
    !claimedPins.has(id) &&
    !taintedOgPinIds.has(id) &&
    !poisonedRoutePins.has(id) &&
    !samePinConflictPins.has(id);

  const poisonAndQuarantineOnOverflow = (pinId: string, allKeys: string[]): void => {
    cleanLagQuarantinedOwners.clear();
    preserveClqoForRouteGen = undefined;
    cleanLagOriginPinId = undefined;
    clearF3Og02Mixed();
    const spc = firstSpcDeferred;
    firstSpcDeferred = undefined;
    if (spc) {
      flushPendingQuarantine(spc.pinId);
    }
    clearDeferredMixedBoard();
    if (claimedPins.has(pinId) && !taintedOgPinIds.has(pinId)) {
      addTaintedPinId(pinId);
    }
    flushPendingQuarantine(pinId);
    addPoisonedRoutePin(pinId);
    const remaining = filterUnownedUnquarantined(allKeys);
    if (remaining.length > 0 && remaining.length <= MAX_OG_TRACK_ENTRIES) {
      quarantineOverflowUnownedKeys(remaining, pinId);
    }
  };

  const recordPendingSamePinKeys = (pinId: string, keys: string[]): void => {
    const unowned = keys.filter((key) => !ogImageOwners.has(key) && !isQuarantinedOgKey(key));
    if (unowned.length === 0) {
      return;
    }
    if (
      !pendingSamePinQuarantine.has(pinId) &&
      pendingSamePinQuarantine.size >= MAX_OG_TRACK_ENTRIES
    ) {
      const oldest = pendingSamePinQuarantine.keys().next().value;
      if (oldest !== undefined) {
        const evicted = pendingSamePinQuarantine.get(oldest);
        pendingSamePinQuarantine.delete(oldest);
        if (evicted) {
          quarantineUnownedKeys([...evicted], oldest);
        }
      }
    }
    let bucket = pendingSamePinQuarantine.get(pinId);
    if (!bucket) {
      bucket = new Set<string>();
      pendingSamePinQuarantine.set(pinId, bucket);
    }
    for (const key of unowned) {
      if (bucket.has(key) || isQuarantinedOgKey(key)) {
        continue;
      }
      // On overflow, poison pinId, flush existing 500 keys to quarantinedOgKeys, and retain
      // overflowing keys in the freshly cleared bucket so #501+ are never dropped (W11-A-03).
      if (bucket.size >= MAX_OG_TRACK_ENTRIES) {
        addPoisonedRoutePin(pinId);
        quarantineUnownedKeys([...bucket], pinId);
        bucket.clear();
      }
      bucket.add(key);
    }
  };

  const isCleanTaintedStaleHead = (info: HeadOgInfo, headClass: HeadOgClass): boolean =>
    headClass.kind === 'single_foreign' &&
    taintedOgPinIds.has(headClass.pinId) &&
    info.keys.length > 0 &&
    info.allKeys.length > 0 &&
    info.keys.every((key) => ogImageOwners.get(key) === headClass.pinId) &&
    info.allKeys.every((key) => ogImageOwners.get(key) === headClass.pinId);

  const isCleanSecondaryBaselineTransition = (info: HeadOgInfo, nextPinId: string): boolean => {
    const primaryKeySet = new Set(info.keys);
    return (
      !info.overflow &&
      !claimedPins.has(nextPinId) &&
      !taintedOgPinIds.has(nextPinId) &&
      !poisonedRoutePins.has(nextPinId) &&
      !samePinConflictPins.has(nextPinId) &&
      isCleanSinglePinOg(info, nextPinId) &&
      info.allKeys.length <= MAX_OG_TRACK_ENTRIES &&
      !hasBlockedKey(info.keys) &&
      !hasSecondaryBaselinePrimary(info.keys) &&
      info.allKeys.every(
        (key) => primaryKeySet.has(key) || (ogImageOwners.has(key) && !isQuarantinedOgKey(key)),
      )
    );
  };

  const canClaimSelfOnlyMeta = (info: HeadOgInfo, pinId: string): boolean =>
    !info.overflow &&
    !claimedPins.has(pinId) &&
    !taintedOgPinIds.has(pinId) &&
    !poisonedRoutePins.has(pinId) &&
    !samePinConflictPins.has(pinId) &&
    info.keys.length > 0 &&
    info.keys.length <= MAX_OG_TRACK_ENTRIES &&
    info.allKeys.length <= MAX_OG_TRACK_ENTRIES &&
    isCleanSinglePinOg(info, pinId) &&
    (!(hasBlockedKey(info.allKeys) || hasSecondaryBaselinePrimary(info.keys)) ||
      isCleanSecondaryBaselineTransition(info, pinId));

  const isCleanBaselineDeparture = (
    prevPinId: string,
    prevWasTainted: boolean,
    hadPendingKeys: boolean,
    info: HeadOgInfo,
  ): boolean => {
    const baseline = claimedMetaBaselines.get(prevPinId);
    return (
      !prevWasTainted &&
      !hadPendingKeys &&
      !poisonedRoutePins.has(prevPinId) &&
      !samePinConflictPins.has(prevPinId) &&
      !info.overflow &&
      baseline !== undefined &&
      info.keys.length > 0 &&
      info.allKeys.length <= MAX_OG_TRACK_ENTRIES &&
      isCleanSinglePinOg(info, prevPinId) &&
      info.keys.every((key) => ogImageOwners.get(key) === prevPinId) &&
      info.allKeys.every(
        (key) =>
          !isQuarantinedOgKey(key) &&
          (ogImageOwners.get(key) === prevPinId || (!ogImageOwners.has(key) && baseline.has(key))),
      )
    );
  };

  // Settles outgoing pin ownership on EVERY departure (including Pin -> non-Pin
  // routes such as /alice/board/, fixing F3-OG-01/C5-02/R9-01/R9-02) so an
  // unclaimed pin whose <head> caught up without a body mutation retains its
  // image before another pin is visited. Taints the outgoing pin if <head> still
  // names it, or if a previously claimed pin leaves with empty/invalid og:url
  // (preserving NEW-03 while allowing C5-01 when the pin was never claimed),
  // and quarantines unowned siblings when departing with any blocked key unless
  // transitioning cleanly onto an eligible nextPinId's own primary tier (R6-02 /
  // C1-W4-01 #3 / W11-A-01) or departing with an unchanged SSR baseline (R4-01).
  const settleOutgoingPin = (
    prevPinId: string,
    prevWasTainted: boolean,
    info: HeadOgInfo,
    nextPinId?: string,
  ): { prevHadCleanBaseline: boolean; allowCleanLag: boolean; prevHadPendingKeys: boolean } => {
    if (
      !prevWasTainted &&
      !claimedPins.has(prevPinId) &&
      !poisonedRoutePins.has(prevPinId) &&
      !samePinConflictPins.has(prevPinId) &&
      !info.overflow &&
      info.keys.length <= MAX_OG_TRACK_ENTRIES &&
      info.allKeys.length <= MAX_OG_TRACK_ENTRIES &&
      isCleanSinglePinOg(info, prevPinId) &&
      !hasBlockedKey(info.allKeys) &&
      !hasSecondaryBaselinePrimary(info.keys) &&
      !pendingSamePinQuarantine.get(prevPinId)?.size
    ) {
      claimUnownedKeysForPin(info.keys, prevPinId, info.allKeys);
    }
    if (
      info.pinIds.includes(prevPinId) ||
      (claimedPins.has(prevPinId) && (info.count === 0 || info.invalid))
    ) {
      addTaintedPinId(prevPinId);
    }
    let didQuarantine = false;
    if (info.overflow || info.allKeys.length > MAX_OG_TRACK_ENTRIES) {
      poisonAndQuarantineOnOverflow(prevPinId, info.allKeys);
      poisonUniquePinIdsOnOverflow(info.uniquePinIds);
      didQuarantine = true;
    }
    const primaryKeySet = new Set(info.keys);
    const isCleanTransitionToNextPin =
      nextPinId !== undefined &&
      !poisonedRoutePins.has(prevPinId) &&
      !samePinConflictPins.has(prevPinId) &&
      isCleanSecondaryBaselineTransition(info, nextPinId);
    const pendingKeys = pendingSamePinQuarantine.get(prevPinId);
    pendingSamePinQuarantine.delete(prevPinId);
    const hadPendingKeys = pendingKeys !== undefined && pendingKeys.size > 0;
    if (pendingKeys && pendingKeys.size > 0) {
      const toQuarantine = isCleanTransitionToNextPin
        ? [...pendingKeys].filter((key) => !primaryKeySet.has(key))
        : [...pendingKeys];
      if (toQuarantine.length > 0) {
        quarantineUnownedKeys(toQuarantine, prevPinId);
        didQuarantine = true;
      }
    }
    firstSpcDeferred = undefined;
    const deferredMixedBoard = mixedBoardDeferred;
    mixedBoardDeferred = undefined;
    if (deferredMixedBoard && deferredMixedBoard.pinId === prevPinId) {
      const isAllowedMixedBoardExit =
        nextPinId === deferredMixedBoard.allowedNextPinId &&
        isCleanSinglePinOg(info, nextPinId) &&
        info.primaryIsOgImage &&
        info.allKeys.length > 0 &&
        info.allKeys.length === info.keys.length &&
        info.allKeys.length === deferredMixedBoard.keys.size &&
        info.allKeys.every((k) => deferredMixedBoard.keys.has(k));
      if (!isAllowedMixedBoardExit && deferredMixedBoard.keys.size > 0) {
        quarantineUnownedKeys([...deferredMixedBoard.keys], prevPinId);
        didQuarantine = true;
      }
    }
    const deferredF3 = f3Og02Mixed;
    f3Og02Mixed = undefined;
    if (deferredF3) {
      const isAllowedF3Exit =
        deferredF3.pinId === prevPinId &&
        nextPinId !== undefined &&
        nextPinId !== deferredF3.prevPinId &&
        isPinEligibleForClaim(nextPinId) &&
        !info.overflow &&
        info.allKeys.length <= MAX_OG_TRACK_ENTRIES &&
        isCleanSinglePinOg(info, nextPinId) &&
        info.primaryIsOgImage &&
        info.allKeys.length > 0 &&
        info.allKeys.length === info.keys.length &&
        info.allKeys.length === deferredF3.keys.size &&
        info.allKeys.every((k) => deferredF3.keys.has(k));
      if (!isAllowedF3Exit && deferredF3.keys.size > 0) {
        quarantineUnownedKeys([...deferredF3.keys], deferredF3.pinId);
        didQuarantine = true;
      }
    }
    const prevHadCleanBaseline = isCleanBaselineDeparture(
      prevPinId,
      prevWasTainted,
      hadPendingKeys,
      info,
    );
    const nextPinEligible = nextPinId !== undefined && isPinEligibleForClaim(nextPinId);
    const canPreserveOrphanedBaseline =
      nextPinId !== undefined &&
      nextPinEligible &&
      (isCleanSinglePinOg(info, nextPinId) ||
        (!prevWasTainted &&
          !hadPendingKeys &&
          !poisonedRoutePins.has(prevPinId) &&
          !samePinConflictPins.has(prevPinId) &&
          isCleanSinglePinOg(info, prevPinId)));
    const isF3Og02MixedTransition =
      nextPinEligible &&
      nextPinId !== undefined &&
      claimedPins.has(prevPinId) &&
      !prevWasTainted &&
      !hadPendingKeys &&
      !poisonedRoutePins.has(prevPinId) &&
      !samePinConflictPins.has(prevPinId) &&
      !info.invalid &&
      info.uniquePinIds.size === 2 &&
      info.uniquePinIds.has(prevPinId) &&
      info.uniquePinIds.has(nextPinId) &&
      info.primaryIsOgImage &&
      info.keys.length > 0 &&
      info.allKeys.length === info.keys.length &&
      !hasBlockedKey(info.allKeys) &&
      !hasSecondaryBaselinePrimary(info.keys) &&
      !hasForeignSecondaryBaseline(info.allKeys, nextPinId);
    const isMultiPinOrMixed =
      !isF3Og02MixedTransition &&
      (info.uniquePinIds.size > 1 || (info.invalid && info.pinIds.length > 0));
    const isPureEmptyOgUrl = info.count > 0 && info.pinIds.length === 0 && !info.hasNonEmptyInvalid;
    const nextHasCleanBaseline =
      nextPinId !== undefined &&
      claimedPins.has(nextPinId) &&
      isCleanBaselineDeparture(
        nextPinId,
        taintedOgPinIds.has(nextPinId),
        Boolean(pendingSamePinQuarantine.get(nextPinId)?.size),
        info,
      );
    const outgoingNoSelfUnowned =
      info.keys.some((k) => ogImageOwners.get(k) !== prevPinId) &&
      (isMultiPinOrMixed ||
        info.count === 0 ||
        info.hasNonEmptyInvalid ||
        ((prevWasTainted ||
          poisonedRoutePins.has(prevPinId) ||
          samePinConflictPins.has(prevPinId)) &&
          (isPureEmptyOgUrl || info.pinIds.includes(prevPinId))));
    const isPrevBadState =
      poisonedRoutePins.has(prevPinId) ||
      samePinConflictPins.has(prevPinId) ||
      (!claimedPins.has(prevPinId) && prevWasTainted);
    let preserveCleanLagMarkers = false;
    if (
      !isCleanTransitionToNextPin &&
      !prevHadCleanBaseline &&
      !nextHasCleanBaseline &&
      ((!nextPinEligible && info.allKeys.length > 0) ||
        (isMultiPinOrMixed && info.allKeys.length > 0) ||
        (info.hasNonEmptyInvalid && info.allKeys.length > 0) ||
        hasBlockedKey(info.allKeys) ||
        hasNonSelfBlockedMeta(info.keys, info.allKeys, prevPinId) ||
        (claimedPins.has(prevPinId) &&
          (hasUnexpectedUnownedSecondary(prevPinId, info.keys, info.allKeys) ||
            (!canPreserveOrphanedBaseline &&
              hasOrphanedSecondaryBaseline(info.keys, info.allKeys, prevPinId)) ||
            outgoingNoSelfUnowned)) ||
        (isPrevBadState &&
          (hasForeignSecondaryBaseline(info.allKeys, prevPinId) ||
            (info.allKeys.length > 0 &&
              (info.count === 0 || info.invalid || info.pinIds.includes(prevPinId))))))
    ) {
      const onlyPinId =
        !info.invalid && info.count > 0 && info.uniquePinIds.size === 1
          ? info.pinIds[0]
          : undefined;
      const isAlreadyPureCleanLagQuarantined =
        nextPinEligible &&
        !prevWasTainted &&
        !poisonedRoutePins.has(prevPinId) &&
        !samePinConflictPins.has(prevPinId) &&
        onlyPinId !== undefined &&
        !poisonedRoutePins.has(onlyPinId) &&
        !samePinConflictPins.has(onlyPinId) &&
        info.allKeys.length > 0 &&
        info.allKeys.length === info.keys.length &&
        info.allKeys.every(
          (k) =>
            ogImageOwners.get(k) === onlyPinId ||
            (quarantinedOgKeys.has(k) && cleanLagQuarantinedOwners.get(k) === onlyPinId),
        ) &&
        info.allKeys.some((k) => cleanLagQuarantinedOwners.has(k));
      preserveCleanLagMarkers = isAlreadyPureCleanLagQuarantined;
      if (!isAlreadyPureCleanLagQuarantined) {
        quarantineUnownedKeys(info.allKeys, prevPinId);
      }
      didQuarantine = true;
    }
    const allowCleanLag =
      nextPinEligible &&
      !didQuarantine &&
      !hadPendingKeys &&
      !prevWasTainted &&
      !poisonedRoutePins.has(prevPinId) &&
      !samePinConflictPins.has(prevPinId) &&
      claimedPins.has(prevPinId) &&
      info.keys.length > 0 &&
      isCleanSinglePinOg(info, prevPinId);
    if (!preserveCleanLagMarkers) {
      cleanLagQuarantinedOwners.clear();
      preserveClqoForRouteGen = undefined;
    }
    return { prevHadCleanBaseline, allowCleanLag, prevHadPendingKeys: hadPendingKeys };
  };

  // Evaluates an incoming pin route against the exhaustive HeadOgClass partition.
  // samePinConflictPins is isolated from poisonedRoutePins because C1-08 expects
  // a same-pin conflicting reload (?conflict=1 -> ?conflict=0) to recover once
  // the duplicate tag is removed, while still forbidding that pin from claiming
  // unowned keys. Cross-route mixed/conflicting/malformed heads hard-lock into
  // poisonedRoutePins so R9-03 / F3-OG-02 / PROBE_C/R/Q fail closed immediately.
  const evaluateIncomingPin = (
    nextPinId: string,
    prevPinId: string | undefined,
    prevDistinctPinId: string | undefined,
    info: HeadOgInfo,
    prevWasTainted: boolean,
    prevHadCleanBaseline = false,
    prevHadPendingKeys = false,
  ): boolean => {
    if (
      taintedOgPinIds.has(nextPinId) ||
      claimedPins.has(nextPinId) ||
      poisonedRoutePins.has(nextPinId)
    ) {
      const isClaimed = claimedPins.has(nextPinId);
      const isPoisoned = poisonedRoutePins.has(nextPinId);
      const hasBadAllKey = hasUnexpectedSecondaryKey(info.keys, info.allKeys, nextPinId);
      const hasNonSelfBlocked = hasNonSelfBlockedMeta(info.keys, info.allKeys, nextPinId);
      const hasBadUnownedSec =
        isClaimed && hasUnexpectedUnownedSecondary(nextPinId, info.keys, info.allKeys);
      const hasOrphanedSecBase =
        isClaimed && hasOrphanedSecondaryBaseline(info.keys, info.allKeys, nextPinId);
      const hasNonClaimedForeignSecBase =
        (isPoisoned || (!isClaimed && taintedOgPinIds.has(nextPinId))) &&
        hasForeignSecondaryBaseline(info.allKeys, nextPinId);
      const headMismatched =
        info.overflow ||
        !isCleanSinglePinOg(info, nextPinId) ||
        info.keys.some((key) => ogImageOwners.get(key) !== nextPinId) ||
        hasBadAllKey;
      if (
        isClaimed &&
        isPoisoned &&
        !taintedOgPinIds.has(nextPinId) &&
        (headMismatched || info.keys.length === 0)
      ) {
        addTaintedPinId(nextPinId);
      }
      const hasTaintedNoSelfPrimary =
        isClaimed &&
        taintedOgPinIds.has(nextPinId) &&
        info.keys.length > 0 &&
        !info.keys.some((k) => ogImageOwners.get(k) === nextPinId) &&
        (info.count === 0 ||
          info.invalid ||
          info.uniquePinIds.size > 1 ||
          info.pinIds.includes(nextPinId));
      if (
        isClaimed &&
        !taintedOgPinIds.has(nextPinId) &&
        (headMismatched || info.keys.length === 0)
      ) {
        addTaintedPinId(nextPinId);
      }
      const isMultiPinOrMixed =
        info.uniquePinIds.size > 1 || (info.invalid && info.pinIds.length > 0);
      const prevSinglePinId =
        !info.invalid && info.count > 0 && info.uniquePinIds.size === 1
          ? info.pinIds[0]
          : undefined;
      if (
        headMismatched &&
        (info.overflow ||
          info.allKeys.length > MAX_OG_TRACK_ENTRIES ||
          hasBlockedKey(info.allKeys) ||
          hasNonSelfBlocked ||
          hasBadUnownedSec ||
          hasOrphanedSecBase ||
          hasNonClaimedForeignSecBase ||
          hasTaintedNoSelfPrimary ||
          ((isMultiPinOrMixed || info.hasNonEmptyInvalid) && info.allKeys.length > 0) ||
          ((isPoisoned || (!isClaimed && taintedOgPinIds.has(nextPinId))) &&
            info.allKeys.length > 0 &&
            (info.count === 0 ||
              info.invalid ||
              info.uniquePinIds.size > 1 ||
              info.pinIds.includes(nextPinId))) ||
          (isClaimed &&
            prevSinglePinId !== undefined &&
            prevSinglePinId === prevDistinctPinId &&
            !claimedPins.has(prevSinglePinId) &&
            info.allKeys.length > 0))
      ) {
        if (info.overflow || info.allKeys.length > MAX_OG_TRACK_ENTRIES) {
          poisonAndQuarantineOnOverflow(nextPinId, info.allKeys);
          poisonUniquePinIdsOnOverflow(info.uniquePinIds);
        } else if (
          isClaimed &&
          !isPoisoned &&
          prevPinId === nextPinId &&
          isCleanSinglePinOg(info, nextPinId) &&
          !hasNonSelfBlocked &&
          !hasBadUnownedSec &&
          !hasOrphanedSecBase &&
          !hasTaintedNoSelfPrimary
        ) {
          // Defer quarantining primary-tier siblings on clean same-pin reloads until departure so
          // C3-04 / FIFO pin-to-pin handoffs still work, while promoting pending keys on
          // board/stale/contaminated departures (W10-C1-03).
          recordPendingSamePinKeys(nextPinId, info.keys);
        } else {
          flushPendingQuarantine(nextPinId);
          quarantineUnownedKeys(info.allKeys, nextPinId);
        }
      }
      return false;
    }
    const isCrossRoute = prevPinId !== nextPinId;
    const headClass = classifyHeadOg(info, nextPinId, prevDistinctPinId);
    const isRecoverableSamePinConflict =
      headClass.kind === 'mixed_or_malformed' &&
      !isCrossRoute &&
      !info.invalid &&
      info.pinIds.includes(nextPinId);
    if (samePinConflictPins.has(nextPinId)) {
      if (
        headClass.kind === 'empty_url' ||
        headClass.kind === 'pure_non_pin' ||
        headClass.kind === 'self_only' ||
        isRecoverableSamePinConflict
      ) {
        if (info.overflow || info.allKeys.length > MAX_OG_TRACK_ENTRIES) {
          poisonAndQuarantineOnOverflow(nextPinId, info.allKeys);
          poisonUniquePinIdsOnOverflow(info.uniquePinIds);
        } else if (
          headClass.kind === 'mixed_or_malformed' ||
          headClass.kind === 'empty_url' ||
          headClass.kind === 'pure_non_pin' ||
          info.count === 0 ||
          info.invalid ||
          hasBlockedKey(info.allKeys) ||
          hasSecondaryBaselinePrimary(info.keys) ||
          hasForeignSecondaryBaseline(info.allKeys, nextPinId)
        ) {
          if (info.hasNonEmptyInvalid) {
            addPoisonedRoutePin(nextPinId);
          }
          firstSpcDeferred = undefined;
          flushPendingQuarantine(nextPinId);
          quarantineUnownedKeys(info.allKeys, nextPinId);
        } else {
          // Record unowned primary/secondary keys from a recovering SPC pin for quarantine on
          // departure (W22-C1-01), excluding pre-existing secondary-only baselines (e.g. R4-01 logos).
          recordPendingSamePinKeys(
            nextPinId,
            info.allKeys.filter((key) => !secondaryBaselineOnlyKeys.has(key)),
          );
        }
        return false;
      }
      firstSpcDeferred = undefined;
      flushPendingQuarantine(nextPinId);
    }
    if (headClass.kind === 'empty_url' || headClass.kind === 'pure_non_pin') {
      if (info.overflow || info.allKeys.length > MAX_OG_TRACK_ENTRIES) {
        poisonAndQuarantineOnOverflow(nextPinId, info.allKeys);
        return false;
      }
      if (
        info.hasNonEmptyInvalid ||
        hasBlockedKey(info.allKeys) ||
        hasSecondaryBaselinePrimary(info.keys) ||
        hasForeignSecondaryBaseline(info.allKeys, nextPinId)
      ) {
        quarantineUnownedKeys(info.allKeys, nextPinId);
      }
      return false;
    }
    if (headClass.kind === 'mixed_or_malformed') {
      if (info.overflow || info.allKeys.length > MAX_OG_TRACK_ENTRIES) {
        poisonAndQuarantineOnOverflow(nextPinId, info.allKeys);
        poisonUniquePinIdsOnOverflow(info.uniquePinIds);
        return false;
      }
      const isMultiPinOrMixed =
        info.uniquePinIds.size > 1 || (info.invalid && info.pinIds.length > 0);
      const hasCleanPrimaryOnlyKeys =
        info.keys.length > 0 &&
        info.allKeys.length === info.keys.length &&
        !hasBlockedKey(info.allKeys) &&
        !hasSecondaryBaselinePrimary(info.keys) &&
        !hasForeignSecondaryBaseline(info.allKeys, nextPinId);
      const isF3Og02MixedTransition =
        isCrossRoute &&
        prevPinId !== undefined &&
        claimedPins.has(prevPinId) &&
        !prevWasTainted &&
        !prevHadPendingKeys &&
        !poisonedRoutePins.has(prevPinId) &&
        !samePinConflictPins.has(prevPinId) &&
        isPinEligibleForClaim(nextPinId) &&
        !info.invalid &&
        info.uniquePinIds.size === 2 &&
        info.uniquePinIds.has(prevPinId) &&
        info.uniquePinIds.has(nextPinId) &&
        info.primaryIsOgImage &&
        hasCleanPrimaryOnlyKeys;
      const isMixedBoardExemptTransition =
        prevPinId === undefined &&
        prevDistinctPinId === undefined &&
        isPinEligibleForClaim(nextPinId) &&
        !prevWasTainted &&
        !samePinConflictPins.has(nextPinId) &&
        info.invalid &&
        info.allNonPinAreValidBoards &&
        info.uniquePinIds.size === 1 &&
        !info.pinIds.includes(nextPinId) &&
        info.primaryIsOgImage &&
        info.allKeys.length <= MAX_OG_TRACK_ENTRIES &&
        hasCleanPrimaryOnlyKeys;
      const isFirstSpcTransition =
        isRecoverableSamePinConflict &&
        !samePinConflictPins.has(nextPinId) &&
        hasCleanPrimaryOnlyKeys;
      const mixedBoardForeignPinId = info.pinIds[0];
      if (
        info.allKeys.length > 0 &&
        ((!isFirstSpcTransition &&
          !isF3Og02MixedTransition &&
          !isMixedBoardExemptTransition &&
          isMultiPinOrMixed) ||
          hasBlockedKey(info.allKeys) ||
          hasSecondaryBaselinePrimary(info.keys) ||
          hasForeignSecondaryBaseline(info.allKeys, nextPinId))
      ) {
        quarantineUnownedKeys(info.allKeys, nextPinId);
      } else if (isF3Og02MixedTransition) {
        f3Og02Mixed = {
          pinId: nextPinId,
          prevPinId,
          keys: new Set(info.allKeys),
          allowLagGrace: true,
        };
      } else if (isMixedBoardExemptTransition && mixedBoardForeignPinId !== undefined) {
        mixedBoardDeferred = {
          pinId: nextPinId,
          allowedNextPinId: mixedBoardForeignPinId,
          keys: new Set(info.allKeys),
        };
      } else if (isFirstSpcTransition) {
        recordPendingSamePinKeys(nextPinId, info.allKeys);
        firstSpcDeferred = { pinId: nextPinId, keys: new Set(info.allKeys) };
      }
      if (!isRecoverableSamePinConflict) {
        addPoisonedRoutePin(nextPinId);
      } else {
        addSamePinConflictPin(nextPinId);
      }
      return false;
    }
    if (headClass.kind === 'single_foreign') {
      if (
        !info.overflow &&
        ((info.keys.length === 0 && info.allKeys.length === 0) ||
          isCleanTaintedStaleHead(info, headClass))
      ) {
        return false;
      }
      const foreignClaimed = claimedPins.has(headClass.pinId);
      const foreignTainted = taintedOgPinIds.has(headClass.pinId);
      const foreignHasSecondaryBaselinePrimary = hasSecondaryBaselinePrimary(info.keys);
      // Compute ownership validity BEFORE quarantining unowned keys so P2 stays preserved
      // while unowned siblings across primary and secondary channels are quarantined.
      const isKeyAllowedForForeign = (key: string): boolean =>
        isKeyFreeOrOwnedBy(key, headClass.pinId) ||
        (!poisonedRoutePins.has(headClass.pinId) &&
          !samePinConflictPins.has(headClass.pinId) &&
          quarantinedOgKeys.has(key) &&
          cleanLagQuarantinedOwners.get(key) === headClass.pinId &&
          info.allKeys.every(
            (k) =>
              ogImageOwners.get(k) === headClass.pinId ||
              (quarantinedOgKeys.has(k) && cleanLagQuarantinedOwners.get(k) === headClass.pinId),
          ) &&
          !hasForeignSecondaryBaseline(info.allKeys, headClass.pinId));
      const allKeysFreeOrOwnedByForeign =
        !foreignHasSecondaryBaselinePrimary &&
        info.keys.every(isKeyAllowedForForeign) &&
        info.allKeys.every(isKeyAllowedForForeign);
      if (
        info.overflow ||
        info.allKeys.length > MAX_OG_TRACK_ENTRIES ||
        foreignClaimed ||
        foreignTainted ||
        poisonedRoutePins.has(headClass.pinId) ||
        samePinConflictPins.has(headClass.pinId) ||
        hasBlockedKey(info.allKeys) ||
        foreignHasSecondaryBaselinePrimary ||
        hasForeignSecondaryBaseline(info.allKeys, headClass.pinId)
      ) {
        if (info.overflow || info.allKeys.length > MAX_OG_TRACK_ENTRIES) {
          poisonAndQuarantineOnOverflow(nextPinId, info.allKeys);
          poisonUniquePinIdsOnOverflow(info.uniquePinIds);
          return false;
        }
        const isAllowedP2Foreign =
          foreignClaimed &&
          foreignTainted &&
          !poisonedRoutePins.has(headClass.pinId) &&
          !samePinConflictPins.has(headClass.pinId) &&
          allKeysFreeOrOwnedByForeign;
        if (!quarantineUnownedKeys(info.allKeys, nextPinId, isAllowedP2Foreign)) {
          addPoisonedRoutePin(nextPinId);
          return false;
        }
        // Preserve P2 (A claimed+tainted -> B -> C(og:url=A, IMG_B) -> C(og:url=C, IMG_C))
        // while keeping NEW_W3_12 blocked via quarantinedOgKeys above. Any key owned by
        // a third pin, already quarantined, or exceeding the quarantine cap in one hop
        // (R10-03) still hard-poisons nextPinId (PROBE_D).
        if (isAllowedP2Foreign) {
          return true;
        }
      }
      addPoisonedRoutePin(nextPinId);
      return false;
    }
    if (headClass.kind === 'single_prev') {
      if (
        info.overflow ||
        info.allKeys.length > MAX_OG_TRACK_ENTRIES ||
        samePinConflictPins.has(nextPinId) ||
        (prevDistinctPinId !== undefined &&
          (prevPinId !== prevDistinctPinId ||
            prevWasTainted ||
            poisonedRoutePins.has(prevDistinctPinId) ||
            samePinConflictPins.has(prevDistinctPinId) ||
            (taintedOgPinIds.has(prevDistinctPinId) && !claimedPins.has(prevDistinctPinId)) ||
            hasBlockedKey(info.allKeys) ||
            hasSecondaryBaselinePrimary(info.keys) ||
            hasForeignSecondaryBaseline(info.allKeys, prevDistinctPinId)))
      ) {
        if (info.overflow || info.allKeys.length > MAX_OG_TRACK_ENTRIES) {
          poisonAndQuarantineOnOverflow(nextPinId, info.allKeys);
          poisonUniquePinIdsOnOverflow(info.uniquePinIds);
        } else if (prevPinId !== prevDistinctPinId || !prevHadCleanBaseline) {
          quarantineUnownedKeys(info.allKeys, nextPinId);
        }
        return false;
      }
    }
    if (!samePinConflictPins.has(nextPinId)) {
      if (
        info.overflow ||
        info.keys.length > MAX_OG_TRACK_ENTRIES ||
        info.allKeys.length > MAX_OG_TRACK_ENTRIES
      ) {
        poisonAndQuarantineOnOverflow(nextPinId, info.allKeys);
        return false;
      }
      if (
        (hasBlockedKey(info.allKeys) || hasSecondaryBaselinePrimary(info.keys)) &&
        !canClaimSelfOnlyMeta(info, nextPinId)
      ) {
        quarantineUnownedKeys(info.allKeys, nextPinId);
        return false;
      }
      claimUnownedKeysForPin(info.keys, nextPinId, info.allKeys);
    }
    return false;
  };

  if (initialPinId) {
    const initInfo = readHeadOgInfo();
    const initClass = classifyHeadOg(initInfo, initialPinId, undefined);
    if (initClass.kind === 'self_only') {
      if (
        initInfo.overflow ||
        initInfo.keys.length > MAX_OG_TRACK_ENTRIES ||
        initInfo.allKeys.length > MAX_OG_TRACK_ENTRIES
      ) {
        poisonAndQuarantineOnOverflow(initialPinId, initInfo.allKeys);
      } else {
        claimUnownedKeysForPin(initInfo.keys, initialPinId, initInfo.allKeys);
      }
    } else if (initInfo.overflow || initInfo.allKeys.length > MAX_OG_TRACK_ENTRIES) {
      poisonAndQuarantineOnOverflow(initialPinId, initInfo.allKeys);
      poisonUniquePinIdsOnOverflow(initInfo.uniquePinIds);
    } else if (
      initClass.kind === 'mixed_or_malformed' ||
      (initClass.kind === 'single_foreign' && initInfo.allKeys.length > 0)
    ) {
      if (initInfo.allKeys.length > 0) {
        quarantineUnownedKeys(initInfo.allKeys, initialPinId);
      }
      addPoisonedRoutePin(initialPinId);
    } else if (
      initClass.kind === 'pure_non_pin' &&
      initInfo.hasNonEmptyInvalid &&
      initInfo.allKeys.length > 0
    ) {
      quarantineUnownedKeys(initInfo.allKeys, initialPinId);
    }
  }

  const isHeadMetaTrusted = (pinId: string): boolean => {
    const isPoisoned = poisonedRoutePins.has(pinId);
    const state = readHeadOgPinIds();
    const matchesPin =
      !state.invalid &&
      (state.count > 0
        ? state.pinIds.length > 0 && state.pinIds.every((id) => id === pinId)
        : !hasSpaNavigated &&
          initialPinId !== undefined &&
          initialPinId === pinId &&
          !claimedPins.has(pinId));
    const {
      keys: currentOgKeys,
      allKeys: allMetaKeys,
      overflow: allMetaOverflow,
      primaryIsOgImage,
    } = readHeadOgImageState();
    if (!matchesPin) {
      const taintActiveIfClaimed = (): void => {
        if (claimedPins.has(pinId)) {
          if (!taintedOgPinIds.has(pinId)) {
            addTaintedPinId(pinId);
          }
          flushPendingQuarantine(pinId);
        }
      };
      const uniqueStatePinIds = new Set(state.pinIds);
      const singleStatePinId =
        !state.invalid && state.count > 0 && uniqueStatePinIds.size === 1
          ? state.pinIds[0]
          : undefined;
      const isMultiPinConflict =
        uniqueStatePinIds.size > 1 || (state.invalid && state.pinIds.length > 0);
      const applyUnclaimedHeadRejection = (allowCleanLagP2Foreign: boolean): void => {
        if (claimedPins.has(pinId)) {
          return;
        }
        if (isMultiPinConflict) {
          if (state.invalid || !state.pinIds.includes(pinId)) {
            flushPendingQuarantine(pinId);
            addPoisonedRoutePin(pinId);
          } else if (!poisonedRoutePins.has(pinId) && !samePinConflictPins.has(pinId)) {
            addSamePinConflictPin(pinId);
          }
        } else if (samePinConflictPins.has(pinId) && state.hasNonEmptyInvalid) {
          flushPendingQuarantine(pinId);
          addPoisonedRoutePin(pinId);
        } else if (
          !allowCleanLagP2Foreign &&
          singleStatePinId !== undefined &&
          singleStatePinId !== lastDistinctPinId &&
          allMetaKeys.length > 0 &&
          !(
            taintedOgPinIds.has(singleStatePinId) &&
            currentOgKeys.length > 0 &&
            currentOgKeys.every((k) => ogImageOwners.get(k) === singleStatePinId) &&
            allMetaKeys.every((k) => ogImageOwners.get(k) === singleStatePinId)
          )
        ) {
          flushPendingQuarantine(pinId);
          addPoisonedRoutePin(pinId);
        }
      };
      // Keep clean lagging heads (W15b_CLEAN_LAGGING_NONMATCH_PIN_PRESERVED) and R6-02 /
      // R4-01 / C1-08 / E7 / T5-03/04 intermediate states untouched: never quarantine on bare
      // foreign ogImageOwners or clean unowned lags.
      if (allMetaOverflow || allMetaKeys.length > MAX_OG_TRACK_ENTRIES) {
        const poisonTarget =
          singleStatePinId ??
          (state.pinIds.length === 0 || state.pinIds.includes(pinId) ? pinId : undefined);
        if (poisonTarget !== undefined) {
          poisonAndQuarantineOnOverflow(poisonTarget, allMetaKeys);
        } else {
          cleanLagQuarantinedOwners.clear();
          preserveClqoForRouteGen = undefined;
          const remaining = filterUnownedUnquarantined(allMetaKeys);
          if (remaining.length > 0 && remaining.length <= MAX_OG_TRACK_ENTRIES) {
            quarantineOverflowUnownedKeys(remaining);
          }
        }
        poisonUniquePinIdsOnOverflow(uniqueStatePinIds);
        cleanLagOriginPinId = undefined;
        clearF3Og02Mixed();
        firstSpcDeferred = undefined;
        clearDeferredMixedBoard();
        flushPendingQuarantine(pinId);
        if (!claimedPins.has(pinId)) {
          addPoisonedRoutePin(pinId);
        }
        taintActiveIfClaimed();
        return false;
      }
      if (
        allMetaKeys.some((key) => isQuarantinedOgKey(key)) ||
        hasSecondaryBaselinePrimary(currentOgKeys)
      ) {
        const isAllowedCleanLagP2Foreign =
          singleStatePinId !== undefined &&
          claimedPins.has(singleStatePinId) &&
          taintedOgPinIds.has(singleStatePinId) &&
          !poisonedRoutePins.has(singleStatePinId) &&
          !samePinConflictPins.has(singleStatePinId) &&
          !hasSecondaryBaselinePrimary(currentOgKeys) &&
          !hasForeignSecondaryBaseline(allMetaKeys, singleStatePinId) &&
          allMetaKeys.every(
            (k) =>
              ogImageOwners.get(k) === singleStatePinId ||
              (quarantinedOgKeys.has(k) && cleanLagQuarantinedOwners.get(k) === singleStatePinId),
          );
        const keepClqoForRouteSync =
          isAllowedCleanLagP2Foreign && preserveClqoForRouteGen === routeTransitionGen;
        cleanLagOriginPinId = undefined;
        clearF3Og02Mixed();
        firstSpcDeferred = undefined;
        clearDeferredMixedBoard();
        flushPendingQuarantine(pinId);
        quarantineUnownedKeys(allMetaKeys, singleStatePinId ?? pinId, keepClqoForRouteSync);
        applyUnclaimedHeadRejection(isAllowedCleanLagP2Foreign);
        taintActiveIfClaimed();
        return false;
      }
      let statePinIsCleanBaselineLag = false;
      if (singleStatePinId !== undefined) {
        const statePinPoisoned = poisonedRoutePins.has(singleStatePinId);
        const statePinClaimed = claimedPins.has(singleStatePinId);
        const statePinTainted = taintedOgPinIds.has(singleStatePinId);
        const statePinConflict = samePinConflictPins.has(singleStatePinId);
        const statePinEffectivelyTainted =
          statePinTainted && singleStatePinId !== cleanLagOriginPinId;
        const isExemptDist9dLag =
          !statePinPoisoned &&
          !statePinConflict &&
          !statePinEffectivelyTainted &&
          singleStatePinId === lastDistinctPinId &&
          currentOgKeys.length > 0 &&
          currentOgKeys.every((key) => ogImageOwners.get(key) === pinId) &&
          allMetaKeys.every((key) => {
            const owner = ogImageOwners.get(key);
            return (
              owner === pinId ||
              owner === singleStatePinId ||
              (owner === undefined &&
                (claimedMetaBaselines.get(singleStatePinId)?.has(key) ?? false))
            );
          });
        if (isExemptDist9dLag) {
          clearF3Og02Mixed();
          if (firstSpcDeferred !== undefined) {
            firstSpcDeferred = undefined;
            flushPendingQuarantine(pinId);
          }
          clearDeferredMixedBoard();
          cleanLagQuarantinedOwners.clear();
          preserveClqoForRouteGen = undefined;
          return false;
        }
        statePinIsCleanBaselineLag =
          statePinClaimed &&
          !statePinPoisoned &&
          !statePinConflict &&
          !statePinEffectivelyTainted &&
          singleStatePinId === lastDistinctPinId;
        const hasUnownedOrForeignPrimary = currentOgKeys.some(
          (k) => ogImageOwners.get(k) !== singleStatePinId,
        );
        const shouldQuarantineStatePin =
          (statePinPoisoned && allMetaKeys.length > 0) ||
          (!statePinClaimed && statePinTainted && allMetaKeys.length > 0) ||
          (statePinConflict && allMetaKeys.length > 0) ||
          hasForeignSecondaryBaseline(allMetaKeys, singleStatePinId) ||
          (statePinClaimed &&
            (hasUnownedOrForeignPrimary ||
              hasNonSelfBlockedMeta(currentOgKeys, allMetaKeys, singleStatePinId) ||
              hasUnexpectedUnownedSecondary(singleStatePinId, currentOgKeys, allMetaKeys)));
        const isPureCleanLagNoSelf =
          !isPoisoned &&
          !samePinConflictPins.has(pinId) &&
          !claimedPins.has(pinId) &&
          !statePinPoisoned &&
          !statePinConflict &&
          statePinClaimed &&
          statePinTainted &&
          singleStatePinId === cleanLagOriginPinId &&
          currentOgKeys.length > 0 &&
          allMetaKeys.length === currentOgKeys.length &&
          !hasBlockedKey(allMetaKeys) &&
          !hasNonSelfBlockedMeta(currentOgKeys, allMetaKeys, singleStatePinId) &&
          !hasUnexpectedUnownedSecondary(singleStatePinId, currentOgKeys, allMetaKeys) &&
          !hasOrphanedSecondaryBaseline(currentOgKeys, allMetaKeys, singleStatePinId) &&
          !hasForeignSecondaryBaseline(allMetaKeys, singleStatePinId);
        if (shouldQuarantineStatePin) {
          cleanLagOriginPinId = undefined;
          cleanLagQuarantinedOwners.clear();
          preserveClqoForRouteGen = undefined;
          clearF3Og02Mixed();
          firstSpcDeferred = undefined;
          clearDeferredMixedBoard();
          flushPendingQuarantine(singleStatePinId);
          flushPendingQuarantine(pinId);
          const didQuar = quarantineUnownedKeys(allMetaKeys, singleStatePinId);
          if (didQuar && isPureCleanLagNoSelf) {
            for (const key of allMetaKeys) {
              if (!ogImageOwners.has(key)) {
                recordCleanLagQuarantinedOwner(key, singleStatePinId);
              }
            }
          }
          if (
            !claimedPins.has(pinId) &&
            singleStatePinId !== lastDistinctPinId &&
            !isPureCleanLagNoSelf &&
            !(
              statePinClaimed &&
              statePinTainted &&
              !statePinPoisoned &&
              !statePinConflict &&
              allMetaKeys.every((k) => ogImageOwners.get(k) === singleStatePinId) &&
              !hasForeignSecondaryBaseline(allMetaKeys, singleStatePinId)
            )
          ) {
            addPoisonedRoutePin(pinId);
          }
          taintActiveIfClaimed();
          return false;
        }
      }
      const isPureEmptyOgUrl =
        state.count > 0 && state.pinIds.length === 0 && !state.hasNonEmptyInvalid;
      const activeIsClaimed = claimedPins.has(pinId);
      const activeIsTainted = taintedOgPinIds.has(pinId);
      const isF3Og02MixedLag =
        f3Og02Mixed !== undefined &&
        f3Og02Mixed.allowLagGrace &&
        f3Og02Mixed.pinId === pinId &&
        !activeIsClaimed &&
        !state.invalid &&
        uniqueStatePinIds.size === 2 &&
        lastDistinctPinId !== undefined &&
        lastDistinctPinId === f3Og02Mixed.prevPinId &&
        uniqueStatePinIds.has(f3Og02Mixed.prevPinId) &&
        uniqueStatePinIds.has(pinId) &&
        allMetaKeys.length > 0 &&
        allMetaKeys.length === currentOgKeys.length &&
        allMetaKeys.length === f3Og02Mixed.keys.size &&
        allMetaKeys.every((k) => f3Og02Mixed!.keys.has(k));
      const isMixedBoardExemptLag =
        mixedBoardDeferred !== undefined &&
        mixedBoardDeferred.pinId === pinId &&
        lastDistinctPinId === undefined &&
        !activeIsClaimed &&
        state.invalid &&
        state.allNonPinAreValidBoards &&
        uniqueStatePinIds.size === 1 &&
        state.pinIds[0] === mixedBoardDeferred.allowedNextPinId &&
        allMetaKeys.length > 0 &&
        allMetaKeys.length === currentOgKeys.length &&
        allMetaKeys.length === mixedBoardDeferred.keys.size &&
        allMetaKeys.every((k) => mixedBoardDeferred!.keys.has(k));
      const isFirstSpcLag =
        firstSpcDeferred !== undefined &&
        firstSpcDeferred.pinId === pinId &&
        !activeIsClaimed &&
        !isPoisoned &&
        !activeIsTainted &&
        !state.invalid &&
        uniqueStatePinIds.size >= 2 &&
        state.pinIds.includes(pinId) &&
        allMetaKeys.length > 0 &&
        allMetaKeys.length === currentOgKeys.length &&
        allMetaKeys.length === firstSpcDeferred.keys.size &&
        allMetaKeys.every((k) => firstSpcDeferred!.keys.has(k));
      const isAnySingleShotLag = isF3Og02MixedLag || isMixedBoardExemptLag || isFirstSpcLag;
      // Clear/flush non-matching deferred state BEFORE activeHasNonSelfBlocked /
      // shouldQuarantineActive so newly quarantined keys trigger sibling quarantine (W21-C2-02).
      if (!isF3Og02MixedLag) {
        clearF3Og02Mixed();
      }
      if (!isMixedBoardExemptLag) {
        clearDeferredMixedBoard();
      }
      if (!isFirstSpcLag && firstSpcDeferred !== undefined) {
        firstSpcDeferred = undefined;
        flushPendingQuarantine(pinId);
      }
      const activeHasNonSelfBlocked =
        (isPoisoned || activeIsClaimed) && hasNonSelfBlockedMeta(currentOgKeys, allMetaKeys, pinId);
      const activeHasBadUnownedSec =
        activeIsClaimed && hasUnexpectedUnownedSecondary(pinId, currentOgKeys, allMetaKeys);
      const activeHasOrphanedSecBase =
        activeIsClaimed && hasOrphanedSecondaryBaseline(currentOgKeys, allMetaKeys, pinId);
      const activeHasNonClaimedForeignSecBase =
        (isPoisoned || (!activeIsClaimed && activeIsTainted)) &&
        hasForeignSecondaryBaseline(allMetaKeys, pinId);
      const activeHasMixedOwnAndUnowned =
        activeIsClaimed &&
        hasBlockedKey(allMetaKeys) &&
        currentOgKeys.some((k) => ogImageOwners.get(k) !== pinId) &&
        (activeIsTainted ||
          currentOgKeys.some((k) => ogImageOwners.get(k) === pinId) ||
          (!isPureEmptyOgUrl && allMetaKeys.some((k) => ogImageOwners.get(k) === pinId)));
      const isBadActiveState =
        isPoisoned || samePinConflictPins.has(pinId) || (!activeIsClaimed && activeIsTainted);
      const shouldQuarantineActive =
        (isMultiPinConflict &&
          (hasBlockedKey(allMetaKeys) || hasForeignSecondaryBaseline(allMetaKeys, pinId))) ||
        (!isAnySingleShotLag &&
          ((isMultiPinConflict && allMetaKeys.length > 0) ||
            (state.hasNonEmptyInvalid && allMetaKeys.length > 0) ||
            (isBadActiveState &&
              allMetaKeys.length > 0 &&
              (state.count === 0 ||
                state.invalid ||
                isPureEmptyOgUrl ||
                uniqueStatePinIds.size > 1 ||
                state.pinIds.includes(pinId))))) ||
        (!activeIsClaimed && hasBlockedKey(allMetaKeys) && !statePinIsCleanBaselineLag) ||
        (!activeIsClaimed &&
          singleStatePinId !== undefined &&
          singleStatePinId === lastDistinctPinId &&
          !statePinIsCleanBaselineLag &&
          allMetaKeys.length > 0) ||
        activeHasNonClaimedForeignSecBase ||
        (isPoisoned &&
          (hasBlockedKey(allMetaKeys) ||
            activeHasNonSelfBlocked ||
            activeHasBadUnownedSec ||
            activeHasOrphanedSecBase)) ||
        (activeIsClaimed &&
          (activeHasNonSelfBlocked ||
            activeHasBadUnownedSec ||
            activeHasOrphanedSecBase ||
            activeHasMixedOwnAndUnowned ||
            ((isMultiPinConflict ||
              state.hasNonEmptyInvalid ||
              state.count === 0 ||
              (singleStatePinId !== undefined &&
                singleStatePinId === lastDistinctPinId &&
                !claimedPins.has(singleStatePinId)) ||
              (singleStatePinId === undefined &&
                (activeIsTainted ||
                  (isPureEmptyOgUrl &&
                    !allMetaKeys.some((k) => ogImageOwners.get(k) === pinId))))) &&
              currentOgKeys.some((k) => ogImageOwners.get(k) !== pinId))));
      if (
        activeIsClaimed &&
        !activeIsTainted &&
        (activeHasNonSelfBlocked ||
          activeHasBadUnownedSec ||
          activeHasOrphanedSecBase ||
          activeHasMixedOwnAndUnowned ||
          state.count === 0 ||
          state.invalid ||
          state.pinIds.includes(pinId) ||
          isMultiPinConflict)
      ) {
        addTaintedPinId(pinId);
      }
      applyUnclaimedHeadRejection(false);
      cleanLagQuarantinedOwners.clear();
      preserveClqoForRouteGen = undefined;
      const lateQuarantineAfterPendingFlush =
        !activeIsClaimed && hasBlockedKey(allMetaKeys) && !statePinIsCleanBaselineLag;
      if (
        shouldQuarantineActive ||
        lateQuarantineAfterPendingFlush ||
        singleStatePinId !== cleanLagOriginPinId ||
        allMetaKeys.length === 0
      ) {
        cleanLagOriginPinId = undefined;
      }
      if (shouldQuarantineActive || lateQuarantineAfterPendingFlush) {
        flushPendingQuarantine(pinId);
        quarantineUnownedKeys(allMetaKeys, pinId);
      }
      return false;
    }
    if (
      allMetaOverflow ||
      currentOgKeys.length > MAX_OG_TRACK_ENTRIES ||
      allMetaKeys.length > MAX_OG_TRACK_ENTRIES
    ) {
      poisonAndQuarantineOnOverflow(pinId, allMetaKeys);
      return false;
    }
    clearF3Og02Mixed();
    firstSpcDeferred = undefined;
    clearDeferredMixedBoard();
    cleanLagOriginPinId = undefined;
    cleanLagQuarantinedOwners.clear();
    preserveClqoForRouteGen = undefined;
    const isClaimed = claimedPins.has(pinId);
    const headInfo: HeadOgInfo = {
      count: state.count,
      pinIds: state.pinIds,
      uniquePinIds: new Set(state.pinIds),
      invalid: state.invalid,
      hasNonEmptyInvalid: state.hasNonEmptyInvalid,
      allNonPinAreValidBoards: state.allNonPinAreValidBoards,
      keys: currentOgKeys,
      allKeys: allMetaKeys,
      overflow: allMetaOverflow,
      primaryIsOgImage,
    };
    const headHasNonSelfBlockedMeta = hasNonSelfBlockedMeta(currentOgKeys, allMetaKeys, pinId);
    const headHasBadUnownedSec =
      isClaimed && hasUnexpectedUnownedSecondary(pinId, currentOgKeys, allMetaKeys);
    const headHasOrphanedSecBase =
      isClaimed && hasOrphanedSecondaryBaseline(currentOgKeys, allMetaKeys, pinId);
    const headHasNonClaimedForeignSecBase =
      (isPoisoned || (!isClaimed && taintedOgPinIds.has(pinId))) &&
      hasForeignSecondaryBaseline(allMetaKeys, pinId);
    const allOwnedByPin =
      currentOgKeys.length > 0 && currentOgKeys.every((key) => ogImageOwners.get(key) === pinId);
    const hasBadAllMetaKey = hasUnexpectedSecondaryKey(currentOgKeys, allMetaKeys, pinId);
    if (isPoisoned) {
      if (
        isClaimed &&
        !taintedOgPinIds.has(pinId) &&
        (state.count === 0 || currentOgKeys.length === 0 || !allOwnedByPin || hasBadAllMetaKey)
      ) {
        addTaintedPinId(pinId);
      }
      const headHasTaintedNoSelfPrimary =
        isClaimed &&
        taintedOgPinIds.has(pinId) &&
        currentOgKeys.length > 0 &&
        !currentOgKeys.some((k) => ogImageOwners.get(k) === pinId);
      if (
        hasBlockedKey(allMetaKeys) ||
        headHasNonSelfBlockedMeta ||
        headHasBadUnownedSec ||
        headHasOrphanedSecBase ||
        headHasNonClaimedForeignSecBase ||
        headHasTaintedNoSelfPrimary ||
        (!isClaimed && allMetaKeys.length > 0)
      ) {
        flushPendingQuarantine(pinId);
        quarantineUnownedKeys(allMetaKeys, pinId);
      }
      return false;
    }
    if (headHasNonSelfBlockedMeta) {
      if (isClaimed) {
        if (!taintedOgPinIds.has(pinId)) {
          addTaintedPinId(pinId);
        }
        flushPendingQuarantine(pinId);
        quarantineUnownedKeys(allMetaKeys, pinId);
        return false;
      }
      if (!canClaimSelfOnlyMeta(headInfo, pinId)) {
        if (
          state.count > 0 ||
          hasBlockedKey(allMetaKeys) ||
          hasSecondaryBaselinePrimary(currentOgKeys)
        ) {
          flushPendingQuarantine(pinId);
          quarantineUnownedKeys(allMetaKeys, pinId);
        }
        return false;
      }
    }
    if (taintedOgPinIds.has(pinId)) {
      if (state.count > 0 && pinId === lastRoutePinId && allOwnedByPin && !hasBadAllMetaKey) {
        taintedOgPinIds.delete(pinId);
      } else {
        if (isClaimed) {
          const headHasTaintedNoSelfPrimary =
            currentOgKeys.length > 0 && !currentOgKeys.some((k) => ogImageOwners.get(k) === pinId);
          if (headHasBadUnownedSec || headHasOrphanedSecBase || headHasTaintedNoSelfPrimary) {
            flushPendingQuarantine(pinId);
            quarantineUnownedKeys(allMetaKeys, pinId);
          } else if (
            currentOgKeys.length > 0 &&
            (hasBlockedKey(allMetaKeys) || hasSecondaryBaselinePrimary(currentOgKeys))
          ) {
            recordPendingSamePinKeys(pinId, currentOgKeys);
          }
        } else if (
          hasBlockedKey(allMetaKeys) ||
          headHasNonSelfBlockedMeta ||
          headHasNonClaimedForeignSecBase ||
          (!isClaimed && allMetaKeys.length > 0)
        ) {
          flushPendingQuarantine(pinId);
          quarantineUnownedKeys(allMetaKeys, pinId);
        }
        return false;
      }
    }
    if (samePinConflictPins.has(pinId) && state.count === 0) {
      flushPendingQuarantine(pinId);
      quarantineUnownedKeys(allMetaKeys, pinId);
      return false;
    }
    // Fail closed if an already-claimed pin presents unowned or mismatched <head> image keys,
    // or unexpected secondary meta image keys (W10-C1-01 / W12-A-01 / W16-A-01 / W16-A-01b),
    // while keeping owned fallback channels (R6-02 / C1-W4-01 #3) and C3-04 primary-tier
    // direct handoffs working. Gate recordPendingSamePinKeys on hasBlockedKey/secondaryBaseline
    // so mid-transition clean domObserver ticks preserve DIST_9d.
    if (isClaimed && ((currentOgKeys.length > 0 && !allOwnedByPin) || hasBadAllMetaKey)) {
      if (headHasBadUnownedSec || headHasOrphanedSecBase) {
        addTaintedPinId(pinId);
        flushPendingQuarantine(pinId);
        quarantineUnownedKeys(allMetaKeys, pinId);
      } else if (
        currentOgKeys.length > 0 &&
        (hasBlockedKey(allMetaKeys) || hasSecondaryBaselinePrimary(currentOgKeys))
      ) {
        addTaintedPinId(pinId);
        recordPendingSamePinKeys(pinId, currentOgKeys);
      }
      return false;
    }
    if (isClaimed && currentOgKeys.length === 0) {
      addTaintedPinId(pinId);
      return false;
    }
    // Claim only on the pin's first validated non-empty og:url read so a subsequent pre-pushState
    // og:image swap on the same og:url cannot steal the next pin's image key (ATTACK_1D/1E).
    // canClaimSelfOnlyMeta excludes samePinConflictPins to preserve C1-08 without leaking claims.
    if (state.count > 0 && canClaimSelfOnlyMeta(headInfo, pinId)) {
      claimUnownedKeysForPin(currentOgKeys, pinId, allMetaKeys);
    } else if (
      samePinConflictPins.has(pinId) &&
      state.count > 0 &&
      !allMetaOverflow &&
      allMetaKeys.length <= MAX_OG_TRACK_ENTRIES &&
      !hasBlockedKey(allMetaKeys) &&
      !hasSecondaryBaselinePrimary(currentOgKeys)
    ) {
      // Record unowned primary/secondary keys from a recovering SPC pin for quarantine on
      // departure (W22-C1-01), excluding pre-existing secondary-only baselines (e.g. R4-01 logos).
      // Intentionally do not skip on hasForeignSecondaryBaseline so an accompanying R4-01 logo
      // cannot bypass queuing unowned primary/secondary keys if the logo disappears before departure.
      recordPendingSamePinKeys(
        pinId,
        allMetaKeys.filter((key) => !secondaryBaselineOnlyKeys.has(key)),
      );
    }
    return true;
  };

  const getPageMeta = (pinId: string): PageMetaHint | null => {
    // Strictly scope page meta hints to active /pin/<pinId>/ page so board/feed/stale SPA OG never leaks.
    const ctx = getCurrentPageContext();
    if (ctx.kind !== 'pin' || ctx.pinId !== pinId || !isHeadMetaTrusted(pinId)) {
      return null;
    }
    const ld = extractJsonLdMeta(doc);
    const og = extractOgMeta(doc);
    const title = ld.title ?? og.title;
    const author = ld.author ?? og.author;
    const ogImageUrl = og.imageUrl ?? ld.imageUrl;
    return {
      ...(title !== undefined ? { title } : {}),
      ...(og.boardName !== undefined ? { boardName: og.boardName } : {}),
      ...(author !== undefined ? { author } : {}),
      isSoft404Candidate: ld.isSoft404Candidate,
      ...(ogImageUrl !== undefined ? { ogImageUrl } : {}),
    };
  };

  const mediaResolver = createMediaResolver({
    http,
    getCachedPin: (pinId) => interceptor.getPin(pinId),
    getCachedByImageHash: (hash) => interceptor.getByImageHash(hash),
    apiClient,
    extractPagePin,
    getPageMeta,
    selectVideo: selectBestVideo,
  });

  const transcoderAdapter = createBrowserImageTranscoder();
  // Pass saveDelayMs: 0 so queue-manager dynamically enforces live config.saveDelayMs (incl. lowering below startup 200ms).
  const downloader = createDownloader({
    gmDownload: gmDownloadFn,
    downloadMode: gmDownloadMode,
    document: doc,
    saveDelayMs: 0,
    revokeDelayMs: DEFAULT_REVOKE_DELAY_MS,
  });

  const shadowHost = mountShadowHost(doc);
  const toast = createToastManager(shadowHost.shadowRoot, i18n);

  const selectedPinIds = new Set<string>();
  const activeSavingPinIds = new Set<string>();
  let batchMode = false;
  let syncAllScheduled = false;

  const isSelected = (pinId: string): boolean => selectedPinIds.has(pinId);
  const isBatchMode = (): boolean => batchMode;
  const isSaving = (pinId: string): boolean => activeSavingPinIds.has(pinId);

  const syncOverlaysForPin = (pinId: string): void => {
    const cards = scanner ? scanner.getCardElementsByPinId(pinId) : [];
    cardOverlays.syncPin(pinId, cards);
  };

  const syncAllOverlaysAndCounts = (): void => {
    cardOverlays.syncAll();
    const loadedPins = scanner ? scanner.getLoadedPins() : [];
    const selectablePins = scanner ? scanner.getLoadedPins({ includeMoreIdeas: true }) : [];
    const selectableIdSet = new Set(selectablePins.map((pin) => pin.pinId));
    let selectedCount = 0;
    for (const id of selectedPinIds) {
      if (selectableIdSet.has(id)) {
        selectedCount += 1;
      }
    }
    floatingPanel.syncBatchState(
      selectedCount,
      loadedPins.length,
      batchMode,
      getCurrentPageContext(),
    );
  };

  const scheduleSyncAllOverlaysAndCounts = (): void => {
    if (destroyed || syncAllScheduled) {
      return;
    }
    syncAllScheduled = true;
    queueMicrotask(() => {
      syncAllScheduled = false;
      if (!destroyed) {
        syncAllOverlaysAndCounts();
      }
    });
  };

  const cardOverlays = createCardOverlayManager({
    dedupStore,
    i18n,
    isSelected,
    isBatchMode,
    isSaving,
    onSavePin: (pinId, cardEl) => {
      const summary = scanner?.getSummaryForElement(cardEl);
      if (!summary) {
        return;
      }
      queueSinglePin(summary);
      syncOverlaysForPin(pinId);
    },
    onToggleSelect: (pinId, selected) => {
      if (selected) {
        selectedPinIds.add(pinId);
      } else {
        selectedPinIds.delete(pinId);
      }
      syncOverlaysForPin(pinId);
      syncAllOverlaysAndCounts();
    },
  });

  const detailButton = createDetailButton({
    shadowRoot: shadowHost.shadowRoot,
    doc,
    i18n,
    dedupStore,
    getCachedPin: (pinId) => interceptor.getPin(pinId),
    extractPagePin,
    isHeadMetaTrusted,
    onSaveDetail: (summary) => {
      queueSinglePin(summary);
    },
  });

  const queueManager = createQueueManager({
    getConfig: () => config,
    mediaResolver,
    http,
    dedupStore,
    transcoderAdapter,
    downloader,
    createZipBundler,
    onPinSaved: (pinId) => {
      syncOverlaysForPin(pinId);
      detailButton.syncSavedState();
      settingsView.refreshHistoryCount();
    },
    onZipMemoryWarning: ({ sizeBytes, limitBytes }) => {
      toast.showI18n(
        'warning',
        'queue.zipMemoryWarn',
        {
          sizeMb: Math.round(sizeBytes / (1024 * 1024)),
          limitMb: Math.round(limitBytes / (1024 * 1024)),
        },
        { sticky: true, dedupeKey: 'zip-mem-warn' },
      );
    },
    onZipEmpty: () => {
      toast.showI18n('warning', 'queue.zipEmpty', undefined, { dedupeKey: 'zip-empty' });
    },
    onZipSaved: ({ filename, entryCount, subfolderFlattened }) => {
      toast.showI18n('success', 'queue.zipSaved', { filename, count: entryCount });
      if (subfolderFlattened) {
        toast.showNotices('warning', 'subfolder_flattened', {
          sticky: true,
          dedupeKey: 'subfolder-flattened',
        });
      }
    },
  });

  const queueSinglePin = (summary: PinSummary): void => {
    toast.showI18n('info', 'notice.save_started', undefined, {
      durationMs: 2200,
      dedupeKey: `start-${summary.pinId}`,
    });
    queueManager.enqueue([summary], { skipSaved: false });
  };

  const enqueueBatch = (
    pins: PinSummary[],
    emptyKey: 'batch.noSelection' | 'batch.noLoaded',
  ): void => {
    if (pins.length === 0) {
      toast.showI18n('warning', emptyKey);
      return;
    }
    queueManager.enqueue(pins);
  };

  const updateConfig = (patch: Partial<AppConfig>): void => {
    const prevLang = config.language;
    config = saveConfig(storage, patch);
    if (config.language !== prevLang) {
      i18n.setLocale(config.language);
    }
    floatingPanel.syncConfig(config);
    settingsView.syncConfig(config);
    gmMenu.sync(config, floatingPanel.isOpen());
  };

  const handleDownloadLoaded = (): void => {
    const loaded = scanner ? scanner.getLoadedPins() : [];
    enqueueBatch(loaded, 'batch.noLoaded');
  };

  const queueView = createQueueView(doc, i18n, {
    onPause: () => queueManager.pause(),
    onResume: () => queueManager.resume(),
    onCancel: () => queueManager.cancel(),
    onRetryFailed: () => {
      queueManager.retryFailed();
    },
    onClearLog: () => {
      queueManager.clearFinished();
    },
    onCopyResult: (ok) => {
      toast.showI18n(ok ? 'success' : 'warning', ok ? 'queue.copied' : 'queue.copyFailed');
    },
  });

  const settingsView = createSettingsView({
    doc,
    modalParent: shadowHost.shadowRoot,
    i18n,
    dedupStore,
    getConfig: () => config,
    getDownloadMode: () => effectiveDownloadMode,
    onUpdateConfig: updateConfig,
    onHistoryChanged: () => {
      cardOverlays.syncAll();
      detailButton.syncSavedState();
    },
    onNotify: (level, key, params) => {
      toast.showI18n(level, key, params);
    },
  });

  const floatingPanel = createFloatingPanel({
    shadowRoot: shadowHost.shadowRoot,
    doc,
    i18n,
    getConfig: () => config,
    queueView,
    settingsView,
    onUpdateConfig: updateConfig,
    onToggleBatchMode: () => {
      batchMode = !batchMode;
      cardOverlays.setBatchMode(batchMode);
      syncAllOverlaysAndCounts();
    },
    onSelectAll: () => {
      const loaded = scanner ? scanner.getLoadedPins() : [];
      for (const pin of loaded) {
        selectedPinIds.add(pin.pinId);
      }
      syncAllOverlaysAndCounts();
    },
    onInvertSelect: () => {
      const loaded = scanner ? scanner.getLoadedPins() : [];
      for (const pin of loaded) {
        if (selectedPinIds.has(pin.pinId)) {
          selectedPinIds.delete(pin.pinId);
        } else {
          selectedPinIds.add(pin.pinId);
        }
      }
      syncAllOverlaysAndCounts();
    },
    onClearSelect: () => {
      selectedPinIds.clear();
      syncAllOverlaysAndCounts();
    },
    onDownloadSelected: () => {
      const allLoaded = scanner ? scanner.getLoadedPins({ includeMoreIdeas: true }) : [];
      const selected = allLoaded.filter((pin) => selectedPinIds.has(pin.pinId));
      enqueueBatch(selected, 'batch.noSelection');
    },
    onDownloadLoaded: handleDownloadLoaded,
    onOpenStateChange: (open) => {
      gmMenu.sync(config, open);
    },
  });

  const gmMenuApi = deps.gmMenuApi !== undefined ? deps.gmMenuApi : createDefaultGmMenuApi();
  const gmMenu = createGmMenuController(
    gmMenuApi,
    i18n,
    {
      onTogglePanel: () => floatingPanel.toggle(),
      onCycleFormat: (next) => updateConfig({ outputFormat: next }),
      onToggleDelivery: (next) => updateConfig({ deliveryMode: next }),
      onToggleSkipSaved: (next) => updateConfig({ skipSaved: next }),
      onDownloadLoaded: handleDownloadLoaded,
      onToggleLanguage: (next) => updateConfig({ language: next }),
    },
    { autoSyncOnLocaleChange: false },
  );
  gmMenu.sync(config, floatingPanel.isOpen());

  const prevItemStatus = new Map<string, QueueItemStatus>();
  const prevItemNotice = new Map<string, string>();
  const errorToastIdByItemId = new Map<string, string>();
  const dismissErrorToastForItem = (itemId: string): void => {
    const toastId = errorToastIdByItemId.get(itemId);
    if (toastId) {
      toast.dismiss(toastId);
      errorToastIdByItemId.delete(itemId);
    }
  };
  const handleQueueSnapshot = (snapshot: QueueSnapshot): void => {
    const nextSaving = new Set<string>();
    const activeIds = new Set<string>();

    for (const item of snapshot.items) {
      activeIds.add(item.id);
      if (
        item.status === 'pending' ||
        item.status === 'resolving' ||
        item.status === 'downloading' ||
        item.status === 'transcoding' ||
        item.status === 'saving'
      ) {
        nextSaving.add(item.pinId);
      }

      const prevStatus = prevItemStatus.get(item.id);
      if (prevStatus !== item.status) {
        prevItemStatus.set(item.id, item.status);
        if (item.status !== 'failed') {
          dismissErrorToastForItem(item.id);
        }
        const trimmedHlsUrl = item.hlsUrl?.trim();
        if (item.status === 'hls_only' && trimmedHlsUrl) {
          toast.showI18n('warning', 'queue.hlsTitle', undefined, {
            sticky: true,
            hlsUrl: trimmedHlsUrl,
            copyUrl: trimmedHlsUrl,
            includeFfmpeg: true,
            dedupeKey: `hls-${item.id}`,
          });
        } else if (item.status === 'failed') {
          dismissErrorToastForItem(item.id);
          const trimmedCode = item.errorCode?.trim();
          const errorCode = trimmedCode
            ? (trimmedCode as NonNullable<typeof item.errorCode>)
            : undefined;
          const errorKey =
            errorCode && Object.prototype.hasOwnProperty.call(ERROR_I18N_KEYS, errorCode)
              ? ERROR_I18N_KEYS[errorCode]
              : undefined;
          const trimmedErr = item.errorMessage?.trim();
          let toastId = '';
          if (errorKey) {
            toastId = toast.showI18n('error', errorKey, undefined, {
              sticky: true,
              ...(trimmedErr && trimmedErr !== errorCode ? { detail: trimmedErr } : {}),
              dedupeKey: `fail-${item.id}`,
            });
          } else {
            const msg = errorCode
              ? formatSaverError(i18n.getLocale(), errorCode)
              : trimmedErr || item.label;
            toastId = toast.show('error', msg, {
              sticky: true,
              ...(trimmedErr && errorCode && trimmedErr !== errorCode
                ? { detail: trimmedErr }
                : {}),
              dedupeKey: `fail-${item.id}`,
            });
          }
          if (toastId) {
            errorToastIdByItemId.set(item.id, toastId);
          }
        }
      }

      if (
        item.notice &&
        (item.status === 'saved' || item.status === 'hls_only') &&
        prevItemNotice.get(item.id) !== item.notice
      ) {
        prevItemNotice.set(item.id, item.notice);
        const tokens = splitNoticeTokens(item.notice);
        const hasFlattened = tokens.includes('subfolder_flattened');
        const otherTokens = tokens.filter((tok) => tok !== 'subfolder_flattened');
        if (otherTokens.length > 0) {
          toast.showNotices('info', otherTokens.join(','), { dedupeKey: `notice-${item.id}` });
        }
        if (
          hasFlattened &&
          !(snapshot.deliveryMode === 'zip' && snapshot.lastZip?.subfolderFlattened)
        ) {
          toast.showNotices('warning', 'subfolder_flattened', {
            sticky: true,
            dedupeKey: 'subfolder-flattened',
          });
        }
      }
    }

    for (const id of [...prevItemStatus.keys()]) {
      if (!activeIds.has(id)) {
        prevItemStatus.delete(id);
        prevItemNotice.delete(id);
        dismissErrorToastForItem(id);
      }
    }

    const touchedPinIds = new Set<string>([...activeSavingPinIds, ...nextSaving]);
    activeSavingPinIds.clear();
    for (const pinId of nextSaving) {
      activeSavingPinIds.add(pinId);
    }
    for (const pinId of touchedPinIds) {
      syncOverlaysForPin(pinId);
    }

    queueView.update(snapshot);
    floatingPanel.syncQueueBadge(snapshot);
  };

  const unsubQueue = queueManager.subscribe(handleQueueSnapshot);
  handleQueueSnapshot(queueManager.getSnapshot());

  const DETAIL_OBSERVER_THROTTLE_MS = 200;
  let detailMountObserver: MutationObserver | null = null;
  let detailRefreshScheduled = false;
  let detailThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let detailTrailingPending = false;

  const clearDetailTimers = (): void => {
    detailRefreshScheduled = false;
    detailTrailingPending = false;
    if (detailThrottleTimer !== null) {
      clearTimeout(detailThrottleTimer);
      detailThrottleTimer = null;
    }
  };

  const stopDetailMountObserver = (): void => {
    clearDetailTimers();
    if (detailMountObserver) {
      detailMountObserver.disconnect();
      detailMountObserver = null;
    }
  };

  const isExtensionNode = (node: Node): boolean => {
    if (node.nodeType !== 1) {
      return false;
    }
    const el = node as Element;
    return (
      el.id === SHADOW_HOST_ID ||
      el.hasAttribute('data-ps-host') ||
      el.hasAttribute('data-ps-overlay') ||
      Boolean(el.closest(`#${SHADOW_HOST_ID}, [data-ps-host], [data-ps-overlay]`))
    );
  };

  const EXPLICIT_DETAIL_CONTAINER_SELECTOR =
    '[data-test-id="CloseupDetails"], [data-test-id="pin-closeup-image"]';
  const DETAIL_REMOVAL_CONTAINER_SELECTOR = `${EXPLICIT_DETAIL_CONTAINER_SELECTOR}, main`;
  const RELATED_EXCLUDED_SELECTOR =
    '[data-test-id*="more-ideas" i], [data-test-id*="related" i], [data-test-id="pinWrapper"]';

  const hasExplicitDetailContainer = (): boolean =>
    [...doc.querySelectorAll(EXPLICIT_DETAIL_CONTAINER_SELECTOR)].some(
      (node) => !isExtensionNode(node) && !node.closest(RELATED_EXCLUDED_SELECTOR),
    );

  const hasRelevantRemovedMedia = (el: Element): boolean => {
    if (el.matches(RELATED_EXCLUDED_SELECTOR)) {
      return false;
    }
    if (el.matches('img, video, source')) {
      return true;
    }
    return [...el.querySelectorAll('img, video, source')].some(
      (media) => !media.closest(RELATED_EXCLUDED_SELECTOR),
    );
  };

  const hasRelevantDetailRemoval = (mutations: MutationRecord[]): boolean => {
    let explicitContainerPresent: boolean | null = null;
    for (const mutation of mutations) {
      if (mutation.removedNodes.length === 0) {
        continue;
      }
      const targetEl = mutation.target.nodeType === 1 ? (mutation.target as Element) : null;
      const targetInRelated = Boolean(targetEl?.closest(RELATED_EXCLUDED_SELECTOR));
      const insideExplicit =
        !targetInRelated && Boolean(targetEl?.closest(EXPLICIT_DETAIL_CONTAINER_SELECTOR));
      const targetInMain = !targetInRelated && Boolean(targetEl?.closest('main'));
      for (const removed of mutation.removedNodes) {
        if (removed.nodeType !== 1 || isExtensionNode(removed)) {
          continue;
        }
        const el = removed as Element;
        if (
          el.matches(DETAIL_REMOVAL_CONTAINER_SELECTOR) ||
          Boolean(el.querySelector(DETAIL_REMOVAL_CONTAINER_SELECTOR))
        ) {
          return true;
        }
        if (!hasRelevantRemovedMedia(el)) {
          continue;
        }
        if (insideExplicit) {
          return true;
        }
        if (targetInMain) {
          if (explicitContainerPresent === null) {
            explicitContainerPresent = hasExplicitDetailContainer();
          }
          if (!explicitContainerPresent) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const maybeRefreshDetailButton = (): void => {
    const ctx = getCurrentPageContext();
    if (ctx.kind === 'pin') {
      detailButton.update(ctx);
    } else {
      stopDetailMountObserver();
    }
  };

  const scheduleDetailRefresh = (forceWhenVisible = false): void => {
    if (destroyed) {
      return;
    }
    const ctx = getCurrentPageContext();
    if (ctx.kind !== 'pin' || (!forceWhenVisible && detailButton.isVisible())) {
      return;
    }
    if (detailThrottleTimer !== null) {
      detailTrailingPending = true;
      return;
    }
    if (detailRefreshScheduled) {
      return;
    }
    detailRefreshScheduled = true;
    queueMicrotask(() => {
      if (destroyed || !detailRefreshScheduled) {
        return;
      }
      detailRefreshScheduled = false;
      maybeRefreshDetailButton();
    });
  };

  const startDetailMountObserverIfNeeded = (): void => {
    if (destroyed) {
      stopDetailMountObserver();
      return;
    }
    const ctx = getCurrentPageContext();
    if (ctx.kind !== 'pin') {
      stopDetailMountObserver();
      return;
    }
    if (detailMountObserver || typeof MutationObserver !== 'function' || !doc.body) {
      return;
    }
    detailMountObserver = new MutationObserver((mutations) => {
      if (destroyed) {
        return;
      }
      const isVisible = detailButton.isVisible();
      const shouldRefresh = isVisible
        ? hasRelevantDetailRemoval(mutations)
        : mutations.some((mutation) => {
            for (const added of mutation.addedNodes) {
              if (added.nodeType === 1 && !isExtensionNode(added)) {
                return true;
              }
            }
            return false;
          });
      if (!shouldRefresh) {
        return;
      }
      if (detailThrottleTimer !== null) {
        detailTrailingPending = true;
        return;
      }
      scheduleDetailRefresh(isVisible);
      const startThrottleCooldown = (): void => {
        detailThrottleTimer = setTimeout(() => {
          detailThrottleTimer = null;
          if (destroyed) {
            return;
          }
          const pending = detailTrailingPending;
          detailTrailingPending = false;
          if (pending) {
            maybeRefreshDetailButton();
            if (detailMountObserver) {
              startThrottleCooldown();
            }
          }
        }, DETAIL_OBSERVER_THROTTLE_MS);
      };
      startThrottleCooldown();
    });
    detailMountObserver.observe(doc.body, { childList: true, subtree: true });
  };

  scanner = createDomScanner(
    doc,
    {
      onCardAdded: (cardEl, summary) => {
        cardOverlays.attachOrUpdate(cardEl, summary);
        scheduleSyncAllOverlaysAndCounts();
        scheduleDetailRefresh();
      },
      onCardUpdated: (cardEl, summary) => {
        // Do NOT remove prevSummary.pinId from selectedPinIds during virtual recycling!
        cardOverlays.attachOrUpdate(cardEl, summary);
        scheduleSyncAllOverlaysAndCounts();
        scheduleDetailRefresh();
      },
      onCardRemoved: (cardEl) => {
        cardOverlays.detach(cardEl);
        scheduleSyncAllOverlaysAndCounts();
        scheduleDetailRefresh();
      },
    },
    { scanOnInit: false },
  );

  scanner.refresh();
  detailButton.update(scanner.getPageContext());
  clearDetailTimers();
  startDetailMountObserverIfNeeded();
  syncAllOverlaysAndCounts();

  const stopRouteWatcher = watchRouteChanges(pageWin, (newUrl) => {
    if (destroyed) {
      return;
    }
    hasSpaNavigated = true;
    invalidatePagePinCache();
    stopDetailMountObserver();
    const prevRoutePinId = lastRoutePinId;
    const nextCtx = detectPageContext(newUrl, doc);
    const nextPinId = nextCtx.kind === 'pin' ? nextCtx.pinId : undefined;
    const info = nextPinId || prevRoutePinId ? readHeadOgInfo() : null;
    const txGen = ++routeTransitionGen;
    let prevWasTainted = false;
    let prevHadCleanBaseline = false;
    let prevHadPendingKeys = false;
    if (prevRoutePinId && prevRoutePinId !== nextPinId && info) {
      prevWasTainted = taintedOgPinIds.has(prevRoutePinId);
      const settled = settleOutgoingPin(prevRoutePinId, prevWasTainted, info, nextPinId);
      prevHadCleanBaseline = settled.prevHadCleanBaseline;
      prevHadPendingKeys = settled.prevHadPendingKeys;
      cleanLagOriginPinId = settled.allowCleanLag ? prevRoutePinId : undefined;
      lastDistinctPinId = prevRoutePinId;
    } else {
      cleanLagOriginPinId = undefined;
      cleanLagQuarantinedOwners.clear();
      preserveClqoForRouteGen = undefined;
      clearF3Og02Mixed();
      clearDeferredMixedBoard();
      firstSpcDeferred = undefined;
    }
    lastRoutePinId = nextPinId;
    let preserveClqoForDetailUpdate = false;
    if (nextPinId && info) {
      preserveClqoForDetailUpdate = evaluateIncomingPin(
        nextPinId,
        prevRoutePinId,
        lastDistinctPinId,
        info,
        prevWasTainted,
        prevHadCleanBaseline,
        prevHadPendingKeys,
      );
    }
    preserveClqoForRouteGen = preserveClqoForDetailUpdate ? txGen : undefined;
    selectedPinIds.clear();
    scanner?.rescan(nextCtx);
    detailButton.update(nextCtx);
    startDetailMountObserverIfNeeded();
    syncAllOverlaysAndCounts();
    queueMicrotask(() => {
      if (!destroyed && scanner) {
        detailButton.update(scanner.getPageContext());
        startDetailMountObserverIfNeeded();
      }
      if (routeTransitionGen === txGen) {
        if (f3Og02Mixed) {
          f3Og02Mixed.allowLagGrace = false;
        }
        firstSpcDeferred = undefined;
        if (preserveClqoForRouteGen === txGen) {
          preserveClqoForRouteGen = undefined;
          cleanLagQuarantinedOwners.clear();
        }
      }
    });
  });

  const hotkey = createHotkeyController({
    doc,
    scanner,
    getConfig: () => config,
    getPageContext: getCurrentPageContext,
    onSaveCard: (cardEl) => {
      const summary = scanner?.getSummaryForElement(cardEl);
      if (summary) {
        queueSinglePin(summary);
      }
    },
    onSaveDetail: () => {
      if (!detailButton.isVisible()) {
        return false;
      }
      const summary = detailButton.buildSummary(getCurrentPageContext());
      if (summary) {
        queueSinglePin(summary);
        return true;
      }
      return false;
    },
  });

  return {
    getConfig: () => config,
    destroy(): void {
      if (destroyed) {
        return;
      }
      destroyed = true;
      stopDetailMountObserver();
      stopRouteWatcher();
      hotkey.destroy();
      scanner?.destroy();
      unsubQueue();
      gmMenu.destroy();
      cardOverlays.destroy();
      detailButton.destroy();
      floatingPanel.destroy();
      settingsView.destroy();
      queueView.destroy();
      toast.destroy();
      shadowHost.destroy();
    },
  };
}

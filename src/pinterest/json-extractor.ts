import {
  extractImageHashesFromPin,
  extractMediaDescriptors,
  FORBIDDEN_KEYS,
  isAllowedPinimgImageUrl,
  isIndexableImageVariant,
  isPlainObject,
  mergeRawPinData,
  type RawMediaDescriptor,
  resolvePinId,
} from '../core/media-resolver';
import { type RawPinData } from '../core/types';
import { parsePinimgUrl } from '../core/url-parser';
import { classifyVideoUrl } from '../media/video-selector';

export {
  extractImageHashesFromPin,
  extractMediaDescriptors,
  mergeRawPinData,
  type RawMediaDescriptor,
  resolvePinId,
};

export interface ElementLike {
  readonly id?: string;
  readonly textContent?: string | null;
  getAttribute?(name: string): string | null;
}

export interface DocLike {
  readonly head?: { querySelectorAll(selector: string): ArrayLike<ElementLike> } | null;
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
  querySelector?(selector: string): ElementLike | null;
  getElementById?(id: string): ElementLike | null;
}

export interface ExtractOptions {
  maxDepth?: number;
  maxNodes?: number;
}

export interface JsonLdMeta {
  hasJsonLd: boolean;
  types: string[];
  title?: string;
  description?: string;
  author?: string;
  imageUrl?: string;
  isSoft404Candidate: boolean;
}

export interface OgMeta {
  title?: string;
  description?: string;
  imageUrl?: string;
  videoUrl?: string;
  boardName?: string;
  author?: string;
  type?: string;
}

const DEFAULT_MAX_DEPTH = 20;
const DEFAULT_MAX_NODES = 20_000;
const JSON_LD_MAX_DEPTH = 8;

const ALLOWED_PIN_TYPES: ReadonlySet<string> = new Set(['pin', 'idea_pin', 'story_pin']);

const NON_PIN_OWN_KEYS: readonly string[] = [
  'pin_count',
  'follower_count',
  'following_count',
  'collaborator_count',
  'board_order_modified_at',
  'pin_thumbnail_urls',
  'cover_images',
  'notification_type',
  'unread_count',
];

const PIN_SPECIFIC_KEYS: readonly string[] = [
  'pinner',
  'board',
  'image_signature',
  'carousel_data',
  'story_pin_data',
  'videos',
  'video_list',
  'grid_title',
  'closeup_unified_description',
  'is_gif',
  'is_video',
  'embed',
  'auto_alt_text',
  'alt_text',
  'dominant_color',
];

const PIN_CHILD_SKIP_KEYS: ReadonlySet<string> = new Set([
  'carousel_data',
  'story_pin_data',
  'images',
  'videos',
  'video_list',
  'board',
  'pinner',
  'native_creator',
  'embed',
  'rich_metadata',
  'origin_pinner',
  'attribution',
  'closeup_attribution',
  'aggregated_pin_data',
]);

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

const NON_PIN_TYPENAMES: ReadonlySet<string> = new Set([
  'board',
  'boardsection',
  'pinboardsection',
  'user',
  'pinner',
  'notification',
  'comment',
  'interest',
  'topic',
]);

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function safeIsPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    return isPlainObject(value);
  } catch {
    return false;
  }
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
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

function safeParseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function hasPinSpecificField(obj: Record<string, unknown>): boolean {
  const typeVal = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  if (typeVal === 'pin' || typeVal === 'idea_pin' || typeVal === 'story_pin') {
    return true;
  }
  for (const key of PIN_SPECIFIC_KEYS) {
    if (hasOwn(obj, key) && obj[key] !== undefined && obj[key] !== null) {
      return true;
    }
  }
  return false;
}

function normalizeScriptMime(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return (raw.split(';', 1)[0] ?? '').trim().toLowerCase();
}

function queryScriptsByMime(doc: DocLike, exactSelector: string, mime: string): ElementLike[] {
  const seen = new Set<ElementLike>();
  const matched: ElementLike[] = [];
  for (const el of queryElements(doc, exactSelector)) {
    if (!seen.has(el)) {
      seen.add(el);
      matched.push(el);
    }
  }
  for (const el of queryElements(doc, 'script[type]')) {
    if (seen.has(el)) {
      continue;
    }
    let typeAttr: string | null = null;
    try {
      typeAttr = el.getAttribute?.('type') ?? null;
    } catch {
      continue;
    }
    if (normalizeScriptMime(typeAttr) === mime) {
      seen.add(el);
      matched.push(el);
    }
  }
  return matched;
}

function hasVideoListEntryWithUrl(raw: unknown): boolean {
  if (!safeIsPlainObject(raw)) {
    return false;
  }
  try {
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      const entry = raw[key];
      if (safeIsPlainObject(entry)) {
        const url = nonEmptyString(entry.url);
        if (url !== undefined && classifyVideoUrl(url) !== null) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function hasImagesSignal(images: unknown, hasPinField: boolean): boolean {
  if (!safeIsPlainObject(images)) {
    return false;
  }
  try {
    for (const key of Object.keys(images)) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      const variant = images[key];
      if (!safeIsPlainObject(variant)) {
        continue;
      }
      const url = nonEmptyString(variant.url);
      if (!url) {
        continue;
      }
      const parsed = parsePinimgUrl(url);
      if (!parsed || !isAllowedPinimgImageUrl(url)) {
        continue;
      }
      if (hasPinField || isIndexableImageVariant(parsed.variant)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function hasCarouselSignal(carouselData: unknown): boolean {
  if (!safeIsPlainObject(carouselData)) {
    return false;
  }
  for (const key of ['carousel_slots', 'slots', 'items'] as const) {
    const arr = carouselData[key];
    if (safeIsArray(arr) && arr.length > 0) {
      return true;
    }
  }
  return false;
}

function hasStorySignal(storyData: unknown): boolean {
  return safeIsPlainObject(storyData) && safeIsArray(storyData.pages) && storyData.pages.length > 0;
}

function hasEmbedSignal(embed: unknown): boolean {
  if (!safeIsPlainObject(embed)) {
    return false;
  }
  if (nonEmptyString(embed.src) !== undefined) {
    return true;
  }
  return typeof embed.type === 'string' && embed.type.trim().toLowerCase() === 'gif';
}

function isRawPinLike(obj: Record<string, unknown>): boolean {
  try {
    const resolvedId = resolvePinId(obj);
    if (!resolvedId) {
      return false;
    }

    const typeStr = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
    if (typeStr.length > 0 && !ALLOWED_PIN_TYPES.has(typeStr)) {
      return false;
    }

    if (typeof obj.__typename === 'string' && obj.__typename.trim().length > 0) {
      if (NON_PIN_TYPENAMES.has(obj.__typename.trim().toLowerCase())) {
        return false;
      }
    }

    for (const key of NON_PIN_OWN_KEYS) {
      if (hasOwn(obj, key)) {
        return false;
      }
    }

    if (hasOwn(obj, 'pin_id')) {
      const rawPinId = obj.pin_id;
      if (rawPinId !== undefined && rawPinId !== null && typeof rawPinId !== 'symbol') {
        let pinIdStr: string;
        try {
          pinIdStr = String(rawPinId).trim();
        } catch {
          return false;
        }
        if (pinIdStr !== '' && pinIdStr !== resolvedId) {
          return false;
        }
      }
    }

    const pinField = hasPinSpecificField(obj);
    if (hasOwn(obj, 'username') && !pinField) {
      return false;
    }

    const hasVideos =
      (safeIsPlainObject(obj.videos) && hasVideoListEntryWithUrl(obj.videos.video_list)) ||
      hasVideoListEntryWithUrl(obj.video_list);
    const hasCarousel = hasCarouselSignal(obj.carousel_data);
    const hasStory = hasStorySignal(obj.story_pin_data);
    const hasImages = hasImagesSignal(obj.images, pinField);
    const hasEmbed = hasEmbedSignal(obj.embed);

    return hasImages || hasVideos || hasCarousel || hasStory || hasEmbed;
  } catch {
    return false;
  }
}

function normalizeLimits(options?: ExtractOptions): { maxDepth: number; maxNodes: number } {
  const maxDepth =
    options?.maxDepth !== undefined && Number.isFinite(options.maxDepth) && options.maxDepth >= 0
      ? Math.floor(options.maxDepth)
      : DEFAULT_MAX_DEPTH;
  const maxNodes =
    options?.maxNodes !== undefined && Number.isFinite(options.maxNodes) && options.maxNodes >= 1
      ? Math.floor(options.maxNodes)
      : DEFAULT_MAX_NODES;
  return { maxDepth, maxNodes };
}

function collectPinsBfs(
  root: unknown,
  options?: ExtractOptions,
  targetPinId?: string,
): Map<string, RawPinData> {
  const found = new Map<string, RawPinData>();
  if (root === null || typeof root !== 'object') {
    return found;
  }

  const { maxDepth, maxNodes } = normalizeLimits(options);
  const maxQueue = maxNodes * 2;
  const visited = new WeakSet<object>();
  const queued = new WeakSet<object>();
  queued.add(root);
  const queue: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  let head = 0;
  let visitedCount = 0;
  let enqueued = 1;

  const enqueue = (child: unknown, nextDepth: number): boolean => {
    if (enqueued >= maxQueue) {
      return false;
    }
    if (child === null || typeof child !== 'object') {
      return true;
    }
    if (visited.has(child) || queued.has(child)) {
      return true;
    }
    queued.add(child);
    queue.push({ node: child, depth: nextDepth });
    enqueued += 1;
    return enqueued < maxQueue;
  };

  while (head < queue.length && visitedCount < maxNodes) {
    const current = queue[head];
    head += 1;
    if (!current) {
      break;
    }
    const { node, depth } = current;
    if (node === null || typeof node !== 'object' || visited.has(node)) {
      continue;
    }
    visited.add(node);
    visitedCount += 1;

    let isArr = false;
    try {
      isArr = Array.isArray(node);
    } catch {
      continue;
    }

    if (isArr) {
      if (depth < maxDepth && enqueued < maxQueue) {
        let arrayKeys: string[];
        try {
          arrayKeys = Object.keys(node);
        } catch {
          continue;
        }
        for (const key of arrayKeys) {
          if (enqueued >= maxQueue) {
            break;
          }
          let item: unknown;
          try {
            item = (node as Record<string, unknown>)[key];
          } catch {
            continue;
          }
          if (!enqueue(item, depth + 1)) {
            break;
          }
        }
      }
      continue;
    }

    if (!safeIsPlainObject(node)) {
      continue;
    }

    const matchedPin = isRawPinLike(node);
    if (matchedPin) {
      try {
        const pinId = resolvePinId(node);
        if (pinId && (targetPinId === undefined || pinId === targetPinId)) {
          const existing = found.get(pinId);
          const incoming = node as RawPinData;
          found.set(
            pinId,
            existing ? mergeRawPinData(existing, incoming) : mergeRawPinData(incoming, {}),
          );
        }
      } catch {
        // Ignore hostile getters or revoked proxies on matched nodes.
      }
    }

    if (depth >= maxDepth || enqueued >= maxQueue) {
      continue;
    }

    let keys: string[];
    try {
      keys = Object.keys(node);
    } catch {
      continue;
    }

    for (const key of keys) {
      if (enqueued >= maxQueue) {
        break;
      }
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      // Never recurse into a matched Pin's child media/meta fields (prevents carousel slot mis-emission).
      if (matchedPin && PIN_CHILD_SKIP_KEYS.has(key)) {
        continue;
      }
      let child: unknown;
      try {
        child = node[key];
      } catch {
        continue;
      }
      if (!enqueue(child, depth + 1)) {
        break;
      }
    }
  }

  return found;
}

/**
 * Extracts all unique, merged RawPinData objects from an arbitrary JSON payload
 * using bounded, cycle-safe BFS.
 */
export function extractAllPinsFromPayload(
  payload: unknown,
  options?: ExtractOptions,
): RawPinData[] {
  return Array.from(collectPinsBfs(payload, options).values());
}

/**
 * Extracts a single RawPinData from an arbitrary JSON payload.
 * When `targetPinId` is supplied, strictly matches that exact ID (merging duplicates)
 * or returns null.
 */
export function extractPinFromPayload(
  payload: unknown,
  targetPinId?: string,
  options?: ExtractOptions,
): RawPinData | null {
  const normalizedTarget = nonEmptyString(targetPinId);
  if (targetPinId !== undefined) {
    if (normalizedTarget === undefined) {
      return null;
    }
    const map = collectPinsBfs(payload, options, normalizedTarget);
    return map.get(normalizedTarget) ?? null;
  }

  if (safeIsPlainObject(payload)) {
    try {
      if (isRawPinLike(payload)) {
        const id = resolvePinId(payload);
        if (id) {
          const fromBfs = collectPinsBfs(payload, options, id).get(id);
          if (fromBfs) {
            return fromBfs;
          }
        }
      }
      const rr = payload.resource_response;
      if (safeIsPlainObject(rr) && safeIsPlainObject(rr.data) && isRawPinLike(rr.data)) {
        const id = resolvePinId(rr.data);
        if (id) {
          const fromBfs = collectPinsBfs(payload, options, id).get(id);
          if (fromBfs) {
            return fromBfs;
          }
        }
      }
    } catch {
      // Ignore hostile getters / revoked proxies on envelope fields.
    }
  }

  const all = extractAllPinsFromPayload(payload, options);
  return all[0] ?? null;
}

function queryElements(doc: DocLike, selector: string): ElementLike[] {
  let list: ArrayLike<ElementLike>;
  let len: number;
  try {
    list = doc.querySelectorAll(selector);
    len = list.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) {
    return [];
  }
  const count = Math.floor(len);
  const out: ElementLike[] = [];
  for (let i = 0; i < count; i += 1) {
    try {
      const el = list[i];
      if (el) {
        out.push(el);
      }
    } catch {
      continue;
    }
  }
  return out;
}

function getElementByIdSafe(doc: DocLike, id: string): ElementLike | null {
  try {
    if (doc.getElementById) {
      const el = doc.getElementById(id);
      if (el) {
        return el;
      }
    }
    if (doc.querySelector) {
      return doc.querySelector(`#${id}`);
    }
  } catch {
    return null;
  }
  return null;
}

function getElementJsonPayload(el: ElementLike): unknown {
  try {
    const relayAttr = el.getAttribute?.('data-relay-response');
    if (typeof relayAttr === 'string') {
      const trimmedAttr = relayAttr.trim();
      if (trimmedAttr.startsWith('{') || trimmedAttr.startsWith('[')) {
        const parsed = safeParseJson(trimmedAttr);
        if (parsed !== undefined) {
          return parsed;
        }
      }
    }
    return safeParseJson(el.textContent);
  } catch {
    return undefined;
  }
}

/**
 * Scans SSR hydration scripts in priority order (#__PWS_INITIAL_PROPS__, #__PWS_DATA__,
 * script[type="application/json"], [data-relay-response]) and merges discovered Pins.
 */
export function extractPinsFromDocument(
  doc: DocLike,
  options?: ExtractOptions,
): Map<string, RawPinData> {
  const result = new Map<string, RawPinData>();
  const visitedEls = new Set<ElementLike>();
  const buckets: [ElementLike[], ElementLike[], ElementLike[], ElementLike[]] = [[], [], [], []];

  const addToBucket = (el: ElementLike, defaultBucket: 0 | 1 | 2 | 3): void => {
    if (visitedEls.has(el)) {
      return;
    }
    visitedEls.add(el);
    let bucket: 0 | 1 | 2 | 3 = defaultBucket;
    try {
      const id = el.id;
      if (id === '__PWS_INITIAL_PROPS__') {
        bucket = 0;
      } else if (id === '__PWS_DATA__') {
        bucket = 1;
      }
    } catch {
      return;
    }
    buckets[bucket].push(el);
  };

  const propsEl = getElementByIdSafe(doc, '__PWS_INITIAL_PROPS__');
  if (propsEl) {
    addToBucket(propsEl, 0);
  }
  const pwsEl = getElementByIdSafe(doc, '__PWS_DATA__');
  if (pwsEl) {
    addToBucket(pwsEl, 1);
  }

  for (const el of queryScriptsByMime(doc, 'script[type="application/json"]', 'application/json')) {
    addToBucket(el, 2);
  }
  for (const el of queryElements(doc, 'script[data-relay-response]')) {
    addToBucket(el, 3);
  }
  for (const el of queryElements(doc, '[data-relay-response]')) {
    addToBucket(el, 3);
  }

  for (const bucket of buckets) {
    for (const el of bucket) {
      const payload = getElementJsonPayload(el);
      if (payload === undefined) {
        continue;
      }
      const pins = extractAllPinsFromPayload(payload, options);
      for (const pin of pins) {
        const pinId = resolvePinId(pin);
        if (!pinId) {
          continue;
        }
        const existing = result.get(pinId);
        result.set(pinId, existing ? mergeRawPinData(existing, pin) : pin);
      }
    }
  }

  return result;
}

function collectJsonLdNodes(
  node: unknown,
  out: Record<string, unknown>[],
  visited: WeakSet<object>,
  depth: number,
): void {
  if (depth > JSON_LD_MAX_DEPTH || node === null || typeof node !== 'object') {
    return;
  }
  if (visited.has(node)) {
    return;
  }
  visited.add(node);

  let isArr = false;
  try {
    isArr = Array.isArray(node);
  } catch {
    return;
  }
  if (isArr) {
    let keys: string[];
    try {
      keys = Object.keys(node);
    } catch {
      return;
    }
    for (const key of keys) {
      let item: unknown;
      try {
        item = (node as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      collectJsonLdNodes(item, out, visited, depth + 1);
    }
    return;
  }

  if (!safeIsPlainObject(node)) {
    return;
  }

  let keys: string[];
  try {
    keys = Object.keys(node);
  } catch {
    return;
  }

  // Skip empty/wrapper-only container objects (e.g. { "@context": ..., "@graph": [] }).
  const hasMeaningfulField = keys.some(
    (k) => k !== '@context' && k !== '@graph' && !FORBIDDEN_KEYS.has(k),
  );
  if (hasMeaningfulField) {
    out.push(node);
  }
  try {
    const graph = node['@graph'];
    if (safeIsArray(graph)) {
      collectJsonLdNodes(graph, out, visited, depth + 1);
    }
  } catch {
    // Ignore hostile @graph getter.
  }
}

function extractLdTypes(node: Record<string, unknown>): string[] {
  const rawType = node['@type'];
  if (typeof rawType === 'string') {
    const trimmed = rawType.trim();
    return trimmed ? [trimmed] : [];
  }
  if (safeIsArray(rawType)) {
    const types: string[] = [];
    for (const item of rawType) {
      const str = nonEmptyString(item);
      if (str) {
        types.push(str);
      }
    }
    return types;
  }
  return [];
}

function extractLdImageUrl(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    return nonEmptyString(raw);
  }
  if (safeIsArray(raw)) {
    for (const item of raw) {
      const found = extractLdImageUrl(item);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (safeIsPlainObject(raw)) {
    return nonEmptyString(raw.url) ?? nonEmptyString(raw.contentUrl);
  }
  return undefined;
}

function extractLdAuthor(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    return nonEmptyString(raw);
  }
  if (safeIsArray(raw)) {
    for (const item of raw) {
      const found = extractLdAuthor(item);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (safeIsPlainObject(raw)) {
    return nonEmptyString(raw.name) ?? nonEmptyString(raw.alternateName);
  }
  return undefined;
}

/**
 * Extracts structured metadata from `<script type="application/ld+json">` tags.
 * Supports single objects, arrays, and `@graph` containers; flags empty/missing JSON-LD
 * as a soft-404 heuristic candidate.
 */
export function extractJsonLdMeta(doc: DocLike): JsonLdMeta {
  const scripts = queryScriptsByMime(
    doc,
    'script[type="application/ld+json"]',
    'application/ld+json',
  );
  const nodes: Record<string, unknown>[] = [];
  const visited = new WeakSet<object>();

  for (const el of scripts) {
    let text: string | null | undefined;
    try {
      text = el.textContent;
    } catch {
      continue;
    }
    const parsed = safeParseJson(text);
    if (parsed !== undefined) {
      collectJsonLdNodes(parsed, nodes, visited, 0);
    }
  }

  if (nodes.length === 0) {
    return {
      hasJsonLd: false,
      types: [],
      isSoft404Candidate: true,
    };
  }

  const allTypes = new Set<string>();
  const priorityNodes: Record<string, unknown>[] = [];

  for (const node of nodes) {
    let nodeTypes: string[];
    try {
      nodeTypes = extractLdTypes(node);
    } catch {
      continue;
    }
    let isPriority = false;
    for (const t of nodeTypes) {
      allTypes.add(t);
      if (PIN_PRIORITY_LD_TYPES.has(t.toLowerCase())) {
        isPriority = true;
      }
    }
    if (isPriority) {
      priorityNodes.push(node);
    }
  }

  let title: string | undefined;
  let description: string | undefined;
  let author: string | undefined;
  let imageUrl: string | undefined;

  // Only read metadata from Pin-semantic priority nodes so site-chrome Organization/WebSite nodes cannot mask soft-404s.
  for (const node of priorityNodes) {
    if (!title) {
      try {
        title = nonEmptyString(node.headline) ?? nonEmptyString(node.name);
      } catch {
        // Ignore hostile getters on JSON-LD title fields.
      }
    }
    if (!description) {
      try {
        description =
          nonEmptyString(node.description) ??
          nonEmptyString(node.articleBody) ??
          nonEmptyString(node.caption);
      } catch {
        // Ignore hostile getters on JSON-LD description fields.
      }
    }
    if (!author) {
      try {
        author = extractLdAuthor(node.author);
      } catch {
        // Ignore hostile getters on JSON-LD author field.
      }
    }
    if (!imageUrl) {
      try {
        imageUrl = extractLdImageUrl(node.image);
      } catch {
        // Ignore hostile getters on JSON-LD image field.
      }
    }
  }

  return {
    hasJsonLd: true,
    types: Array.from(allTypes),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    isSoft404Candidate: priorityNodes.length === 0,
  };
}

/**
 * Extracts supplemental Open Graph / Twitter / Pinterest meta tags.
 * `imageUrl` is typically a mid-size preview and MUST NEVER bypass originals/ validation.
 */
export function extractOgMeta(doc: DocLike): OgMeta {
  // Open Graph meta tags belong strictly in <head>; fail closed if doc.head is null.
  const scope = 'head' in doc ? doc.head : doc;
  const metas = scope ? queryElements(scope, 'meta') : [];
  const seen = new Set<ElementLike>();
  const tags = new Map<string, string[]>();

  for (const el of metas) {
    if (seen.has(el)) {
      continue;
    }
    seen.add(el);
    let property = '';
    let name = '';
    let content = '';
    try {
      property = el.getAttribute?.('property')?.toLowerCase().trim() ?? '';
      name = el.getAttribute?.('name')?.toLowerCase().trim() ?? '';
      content = el.getAttribute?.('content')?.trim() ?? '';
    } catch {
      continue;
    }
    if (!content) {
      continue;
    }
    const key = property || name;
    if (!key) {
      continue;
    }
    const list = tags.get(key);
    if (list) {
      list.push(content);
    } else {
      tags.set(key, [content]);
    }
  }

  const firstOf = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const val = tags.get(key)?.[0];
      if (val) {
        return val;
      }
    }
    return undefined;
  };

  const firstHttpsThenAny = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const httpsVal = tags.get(key)?.find((u) => /^https:\/\//i.test(u));
      if (httpsVal) {
        return httpsVal;
      }
    }
    return firstOf(...keys);
  };

  const imageUrl = firstHttpsThenAny('og:image:secure_url', 'og:image', 'twitter:image');

  const title = firstOf('og:title', 'twitter:title');
  const description = firstOf('og:description', 'twitter:description', 'description');
  const videoUrl = firstHttpsThenAny('og:video:secure_url', 'og:video');
  const boardName = firstOf('pinterestapp:pinboard');
  const author = firstOf('pinterestapp:pinner');
  const type = firstOf('og:type');

  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    ...(videoUrl !== undefined ? { videoUrl } : {}),
    ...(boardName !== undefined ? { boardName } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(type !== undefined ? { type } : {}),
  };
}

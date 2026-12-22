import type { DedupStore } from '../core/dedup';
import { DEFAULT_TEMPLATE, MAX_STEM_BYTES, dedupPath, formatFilename } from '../core/filename';
import {
  isErrorContentType,
  isHlsContentType,
  normalizeContentType,
  sniffMedia,
} from '../core/magic-bytes';
import type {
  MediaResolver,
  MediaSlotError,
  ResolvedPinWithErrors,
  ResolvedVideoAssetWithMeta,
} from '../core/media-resolver';
import {
  type AppConfig,
  type AttemptRecord,
  type DeliveryMode,
  type DownloadAdapter,
  type HttpClient,
  type ImageTranscoderAdapter,
  type OutputFormat,
  type PinSummary,
  type PinType,
  type QueueItemState,
  type QueueItemStatus,
  type ResolvedMediaAsset,
  type SavedStatus,
  SaverError,
  type SaverErrorCode,
} from '../core/types';
import {
  type ProcessMediaFormatOptions,
  type ProcessMediaFormatResult,
  processMediaFormat,
} from './transcoder';

export interface ZipBundlerLike {
  add(path: string, bytes: Uint8Array): string | void | Promise<string | void>;
  finalize(): Promise<Blob>;
  abort?(): void;
  readonly sizeBytes: number;
  readonly entryCount: number;
}

export type ProcessMediaFormatFn = (
  asset: ResolvedMediaAsset | ResolvedVideoAssetWithMeta,
  bytes: Uint8Array,
  outputFormat: OutputFormat,
  transcoderAdapter: ImageTranscoderAdapter,
  options?: ProcessMediaFormatOptions,
) => ProcessMediaFormatResult | Promise<ProcessMediaFormatResult>;

export interface EnqueueOverrides {
  outputFormat?: OutputFormat;
  deliveryMode?: DeliveryMode;
  skipSaved?: boolean;
  filenameTemplate?: string;
  fetchConcurrency?: 1 | 2 | 3;
  saveDelayMs?: number;
  jpegBackgroundHex?: string;
  zipMemoryWarnBytes?: number;
  zipFilename?: string;
  contextLabel?: string;
}

export interface QueueCounts {
  total: number;
  pending: number;
  active: number;
  saved: number;
  skipped: number;
  hlsOnly: number;
  failed: number;
  cancelled: number;
  done: number;
}

export interface ZipBatchInfo {
  batchId: string;
  filename?: string;
  status: 'collecting' | 'packing' | 'saved' | 'empty' | 'failed' | 'cancelled';
  entryCount: number;
  sizeBytes: number;
  memoryWarned: boolean;
  memoryWarnLimitBytes: number;
  errorCode?: SaverErrorCode;
  errorMessage?: string;
  subfolderFlattened?: boolean;
}

export interface QueueSnapshot {
  items: readonly QueueItemState[];
  counts: QueueCounts;
  progress: number;
  isRunning: boolean;
  isPaused: boolean;
  isCancelled: boolean;
  deliveryMode: DeliveryMode;
  outputFormat: OutputFormat;
  failedCount: number;
  lastZip?: ZipBatchInfo;
  zipMemoryWarning?: { sizeBytes: number; limitBytes: number };
}

export interface QueueManagerDeps {
  getConfig: () => AppConfig;
  mediaResolver: Pick<MediaResolver, 'resolvePin'>;
  http: HttpClient;
  dedupStore: Pick<DedupStore, 'getStatus' | 'getRecord' | 'markMediaSaved' | 'markPinComplete'>;
  transcoderAdapter: ImageTranscoderAdapter;
  downloader: DownloadAdapter;
  createZipBundler: (options?: {
    memoryWarnBytes?: number;
    onMemoryWarning?: (bytes: number) => void;
  }) => ZipBundlerLike;
  processFormat?: ProcessMediaFormatFn;
  sniff?: typeof sniffMedia;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  onPinSaved?: (pinId: string, status: SavedStatus) => void;
  onZipMemoryWarning?: (info: { batchId: string; sizeBytes: number; limitBytes: number }) => void;
  onZipEmpty?: (info: { batchId: string }) => void;
  onZipSaved?: (info: {
    batchId: string;
    filename: string;
    entryCount: number;
    sizeBytes: number;
    subfolderFlattened: boolean;
  }) => void;
}

export interface QueueManager {
  enqueue(pins: readonly PinSummary[], overrides?: EnqueueOverrides): string;
  pause(): void;
  resume(): void;
  cancel(): void;
  retryFailed(): number;
  clearFinished(): number;
  getSnapshot(): QueueSnapshot;
  subscribe(listener: (snapshot: QueueSnapshot) => void): () => void;
  whenIdle(): Promise<void>;
}

interface RetryMetadata {
  pinSummary: PinSummary;
  mediaKey?: string;
  mediaIndex?: number;
  totalMedia?: number;
}

interface ZipStagedItem {
  itemId: string;
  pinId: string;
  mediaKey: string;
  notice?: string;
}

interface ZipPinMeta {
  totalMedia: number;
  pinType: PinType;
  existingKeys: Set<string>;
  hadFailure: boolean;
  hadHls: boolean;
}

interface BatchPinTask {
  summary: PinSummary;
  placeholderId: string;
  retryOnlyMediaKeys?: Set<string>;
}

interface BatchState {
  batchId: string;
  controller: AbortController;
  signal: AbortSignal;
  outputFormat: OutputFormat;
  deliveryMode: DeliveryMode;
  skipSaved: boolean;
  skipSavedForPartial: boolean;
  filenameTemplate: string;
  fetchConcurrency: 1 | 2 | 3;
  saveDelayMs: number;
  jpegBackgroundHex: string;
  zipMemoryWarnBytes: number;
  zipFilename: string;
  tasks: BatchPinTask[];
  bundler?: ZipBundlerLike;
  usedZipPaths: Set<string>;
  stagedItems: ZipStagedItem[];
  pinMeta: Map<string, ZipPinMeta>;
  memoryWarned: boolean;
  inBundlerAddCount: number;
  pendingMemoryWarnBytes?: number;
}

type OrderedSlot =
  | {
      kind: 'asset';
      mediaIndex: number;
      mediaKey: string;
      asset: ResolvedMediaAsset | ResolvedVideoAssetWithMeta;
    }
  | {
      kind: 'error';
      mediaIndex: number;
      mediaKey: string;
      error: MediaSlotError;
    };

const TERMINAL_STATUSES: ReadonlySet<QueueItemStatus> = new Set<QueueItemStatus>([
  'saved',
  'skipped',
  'hls_only',
  'failed',
  'cancelled',
]);

const DEFAULT_ZIP_WARN_BYTES = 500 * 1024 * 1024;
const DEFAULT_SAVE_DELAY_MS = 200;
const MAX_SAVE_DELAY_MS = 10_000;
const CRLF_RE = /[\r\n]/;

function createAbortError(message = 'Operation aborted'): SaverError {
  return new SaverError('ABORTED', message);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof SaverError && err.code === 'ABORTED') {
    return true;
  }
  if (typeof err === 'object' && err !== null && 'name' in err) {
    return (err as { name?: unknown }).name === 'AbortError';
  }
  return false;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (!settled) {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function normalizeOutputFormat(value: unknown, fallback: OutputFormat): OutputFormat {
  if (value === 'original' || value === 'png' || value === 'jpg') {
    return value;
  }
  return fallback === 'original' || fallback === 'png' || fallback === 'jpg'
    ? fallback
    : 'original';
}

function normalizeDeliveryMode(value: unknown, fallback: DeliveryMode): DeliveryMode {
  if (value === 'sequential' || value === 'zip') {
    return value;
  }
  return fallback === 'sequential' || fallback === 'zip' ? fallback : 'sequential';
}

function normalizeConcurrency(value: unknown): 1 | 2 | 3 {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 2;
  }
  const clamped = Math.min(3, Math.max(1, Math.round(value)));
  return clamped as 1 | 2 | 3;
}

function normalizeSaveDelayMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SAVE_DELAY_MS;
  }
  return Math.min(MAX_SAVE_DELAY_MS, Math.max(0, Math.round(value)));
}

function normalizeZipWarnBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_ZIP_WARN_BYTES;
  }
  return Math.max(1, Math.round(value));
}

function cloneAttempts(attempts?: readonly AttemptRecord[]): AttemptRecord[] | undefined {
  if (!attempts || attempts.length === 0) {
    return undefined;
  }
  return attempts.map((attempt) => ({ ...attempt }));
}

function cloneItem(item: QueueItemState): QueueItemState {
  const cloned: QueueItemState = {
    id: item.id,
    pinId: item.pinId,
    label: item.label,
    status: item.status,
    progress: item.progress,
  };
  if (item.mediaIndex !== undefined) {
    cloned.mediaIndex = item.mediaIndex;
  }
  if (item.totalMedia !== undefined) {
    cloned.totalMedia = item.totalMedia;
  }
  if (item.filename !== undefined) {
    cloned.filename = item.filename;
  }
  if (item.errorCode !== undefined) {
    cloned.errorCode = item.errorCode;
  }
  if (item.errorMessage !== undefined) {
    cloned.errorMessage = item.errorMessage;
  }
  if (item.hlsUrl !== undefined) {
    cloned.hlsUrl = item.hlsUrl;
  }
  if (item.attempts !== undefined) {
    cloned.attempts = cloneAttempts(item.attempts);
  }
  if (item.notice !== undefined) {
    cloned.notice = item.notice;
  }
  return cloned;
}

function cloneZipBatchInfo(info?: ZipBatchInfo): ZipBatchInfo | undefined {
  if (!info) {
    return undefined;
  }
  return { ...info };
}

function mergeNotices(...parts: ReadonlyArray<string | undefined>): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (!part) {
      continue;
    }
    for (const raw of part.split(',')) {
      const token = raw.trim();
      if (token && !seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
    }
  }
  return out.length > 0 ? out.join(',') : undefined;
}

function isGifVideoAsset(asset: ResolvedMediaAsset | ResolvedVideoAssetWithMeta): boolean {
  return asset.kind === 'video' && 'isGifVideo' in asset && asset.isGifVideo === true;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | null | undefined,
  target: string,
): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  const lowerTarget = target.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(headers, lowerTarget)) {
    const direct = headers[lowerTarget];
    if (typeof direct === 'string') {
      return direct;
    }
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerTarget) {
      const value = headers[key];
      if (typeof value === 'string') {
        return value;
      }
    }
  }
  return undefined;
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

function inspectVideoContentType(rawCt: string): 'ok' | 'hls' | 'text_plain' | 'invalid' {
  if (!rawCt || rawCt.trim().length === 0) {
    return 'ok';
  }
  if (CRLF_RE.test(rawCt)) {
    return 'invalid';
  }
  const parts = splitContentTypeValues(rawCt);
  if (!parts) {
    return 'invalid';
  }
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed && isHlsContentType(trimmed)) {
      return 'hls';
    }
  }
  if (parts.length === 1 && normalizeContentType(parts[0]) === 'text/plain') {
    return 'text_plain';
  }
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const norm = normalizeContentType(trimmed);
    if (isErrorContentType(trimmed) || norm.startsWith('image/')) {
      return 'invalid';
    }
  }
  return 'ok';
}

function formatTimestampUtc(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

function buildZipFilename(
  overrides: EnqueueOverrides | undefined,
  pins: readonly PinSummary[],
  epochMs: number,
): string {
  const explicit =
    typeof overrides?.zipFilename === 'string'
      ? overrides.zipFilename.trim().replace(/\.zip$/i, '')
      : '';
  const contextLabel =
    typeof overrides?.contextLabel === 'string' ? overrides.contextLabel.trim() : '';
  const firstPin = pins[0];
  const base =
    explicit ||
    contextLabel ||
    firstPin?.boardName?.trim() ||
    firstPin?.sourceLabel?.trim() ||
    'PinterestSaver';
  const ts = formatTimestampUtc(epochMs);
  return formatFilename('{title}', { title: `${base}_${ts}` }, 'zip');
}

function computePinLabel(summary: PinSummary): string {
  return summary.title?.trim() || summary.pinId;
}

function computePinTotalMedia(resolved: ResolvedPinWithErrors): number {
  const slotErrors = resolved.slotErrors ?? [];
  let maxTotal = Math.max(1, resolved.assets.length + slotErrors.length);
  for (const asset of resolved.assets) {
    if (Number.isFinite(asset.totalMedia) && asset.totalMedia > maxTotal) {
      maxTotal = asset.totalMedia;
    }
  }
  for (const err of slotErrors) {
    if (Number.isFinite(err.totalMedia) && err.totalMedia > maxTotal) {
      maxTotal = err.totalMedia;
    }
  }
  return maxTotal;
}

function buildOrderedSlots(resolved: ResolvedPinWithErrors): OrderedSlot[] {
  const slots: Array<OrderedSlot & { seq: number }> = [];
  let seq = 0;
  for (const asset of resolved.assets) {
    slots.push({
      kind: 'asset',
      mediaIndex: asset.mediaIndex,
      mediaKey: asset.mediaKey,
      asset,
      seq,
    });
    seq += 1;
  }
  for (const err of resolved.slotErrors ?? []) {
    slots.push({
      kind: 'error',
      mediaIndex: err.mediaIndex,
      mediaKey: err.mediaKey,
      error: err,
      seq,
    });
    seq += 1;
  }
  slots.sort((a, b) => a.mediaIndex - b.mediaIndex || a.seq - b.seq);
  return slots;
}

function normalizeSaverError(
  err: unknown,
  fallbackCode: SaverErrorCode,
  signal?: AbortSignal,
): { code: SaverErrorCode; message: string; attempts?: AttemptRecord[]; hlsUrl?: string } {
  if (isAbortError(err, signal)) {
    return {
      code: 'ABORTED',
      message: err instanceof Error && err.message ? err.message : 'Operation aborted',
    };
  }
  if (err instanceof SaverError) {
    return {
      code: err.code,
      message: err.message,
      attempts: cloneAttempts(err.details?.attempts),
      hlsUrl: err.details?.hlsUrl,
    };
  }
  return {
    code: fallbackCode,
    message: err instanceof Error && err.message ? err.message : String(err),
  };
}

function createTurnQueue(): (signal?: AbortSignal) => Promise<() => void> {
  let tail: Promise<void> = Promise.resolve();
  return (signal?: AbortSignal): Promise<() => void> => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    const prev = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      let cancelled = false;
      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cancelled = true;
        reject(createAbortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      void prev.then(() => {
        signal?.removeEventListener('abort', onAbort);
        if (cancelled || signal?.aborted) {
          release();
          if (!settled) {
            settled = true;
            reject(createAbortError());
          }
          return;
        }
        settled = true;
        let released = false;
        resolve(() => {
          if (!released) {
            released = true;
            release();
          }
        });
      });
    });
  };
}

export function createQueueManager(deps: QueueManagerDeps): QueueManager {
  const processFormat: ProcessMediaFormatFn = deps.processFormat ?? processMediaFormat;
  const sniff = deps.sniff ?? sniffMedia;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? ((): number => Date.now());

  const items: QueueItemState[] = [];
  const itemById = new Map<string, QueueItemState>();
  const retryMetaByItemId = new Map<string, RetryMetadata>();
  const listeners = new Set<(snapshot: QueueSnapshot) => void>();

  const pendingBatches: BatchState[] = [];
  const activeBatches = new Set<BatchState>();
  const idleWaiters: Array<() => void> = [];

  const acquireSequentialSaveTurn = createTurnQueue();
  let lastSaveStartedAt: number | null = null;

  let isPaused = false;
  let isCancelled = false;
  let currentPumpId = 0;
  let runningPumpId: number | null = null;
  let batchCounter = 0;
  let itemCounter = 0;
  let currentDeliveryMode: DeliveryMode = normalizeDeliveryMode(
    deps.getConfig().deliveryMode,
    'sequential',
  );
  let currentOutputFormat: OutputFormat = normalizeOutputFormat(
    deps.getConfig().outputFormat,
    'original',
  );
  let lastZip: ZipBatchInfo | undefined;
  let zipMemoryWarning: { sizeBytes: number; limitBytes: number } | undefined;

  let pauseWaiters: Array<() => void> = [];

  const wakePauseWaiters = (): void => {
    const toWake = pauseWaiters;
    pauseWaiters = [];
    for (const wake of toWake) {
      wake();
    }
  };

  const waitIfPaused = async (signal?: AbortSignal): Promise<void> => {
    while (isPaused) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onWake = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          pauseWaiters = pauseWaiters.filter((fn) => fn !== onWake);
          reject(createAbortError());
        };
        pauseWaiters.push(onWake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
  };

  const computeSnapshot = (): QueueSnapshot => {
    let pending = 0;
    let active = 0;
    let saved = 0;
    let skipped = 0;
    let hlsOnly = 0;
    let failed = 0;
    let cancelled = 0;

    const clonedItems = items.map((item) => {
      switch (item.status) {
        case 'pending':
          pending += 1;
          break;
        case 'resolving':
        case 'downloading':
        case 'transcoding':
        case 'saving':
          active += 1;
          break;
        case 'saved':
          saved += 1;
          break;
        case 'skipped':
          skipped += 1;
          break;
        case 'hls_only':
          hlsOnly += 1;
          break;
        case 'failed':
          failed += 1;
          break;
        case 'cancelled':
          cancelled += 1;
          break;
      }
      return cloneItem(item);
    });

    const total = clonedItems.length;
    const done = saved + skipped + hlsOnly + failed + cancelled;
    const counts: QueueCounts = {
      total,
      pending,
      active,
      saved,
      skipped,
      hlsOnly,
      failed,
      cancelled,
      done,
    };

    const snapshot: QueueSnapshot = {
      items: clonedItems,
      counts,
      progress: total > 0 ? done / total : 0,
      isRunning: activeBatches.size > 0,
      isPaused,
      isCancelled,
      deliveryMode: currentDeliveryMode,
      outputFormat: currentOutputFormat,
      failedCount: failed,
    };

    if (lastZip) {
      snapshot.lastZip = cloneZipBatchInfo(lastZip);
    }
    if (zipMemoryWarning) {
      snapshot.zipMemoryWarning = { ...zipMemoryWarning };
    }
    return snapshot;
  };

  const notify = (): void => {
    if (listeners.size === 0) {
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(computeSnapshot());
      } catch {
        // Isolate throwing subscriber errors.
      }
    }
  };

  const resolveIdleIfDone = (): void => {
    if (activeBatches.size === 0 && pendingBatches.length === 0) {
      runningPumpId = null;
      const waiters = idleWaiters.splice(0, idleWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  const isBatchActive = (batch: BatchState): boolean =>
    activeBatches.has(batch) && !batch.signal.aborted;

  const createQueueItem = (
    pinId: string,
    label: string,
    extra?: Partial<QueueItemState>,
  ): QueueItemState => {
    itemCounter += 1;
    const item: QueueItemState = {
      id: `ps-item-${itemCounter}`,
      pinId,
      label,
      status: 'pending',
      progress: 0,
      ...extra,
    };
    return item;
  };

  const insertPlaceholder = (item: QueueItemState): void => {
    items.push(item);
    itemById.set(item.id, item);
  };

  const replacePlaceholder = (placeholderId: string, replacements: QueueItemState[]): void => {
    const idx = items.findIndex((it) => it.id === placeholderId);
    if (idx < 0 || replacements.length === 0) {
      return;
    }
    itemById.delete(placeholderId);
    retryMetaByItemId.delete(placeholderId);
    items.splice(idx, 1, ...replacements);
    for (const item of replacements) {
      itemById.set(item.id, item);
    }
  };

  const removeItemById = (itemId: string): void => {
    const idx = items.findIndex((it) => it.id === itemId);
    if (idx >= 0) {
      items.splice(idx, 1);
    }
    itemById.delete(itemId);
    retryMetaByItemId.delete(itemId);
  };

  const updateItem = (item: QueueItemState, patch: Partial<QueueItemState>): void => {
    Object.assign(item, patch);
  };

  const setItemCancelled = (item: QueueItemState): void => {
    item.status = 'cancelled';
    item.progress = 0;
    item.errorCode = 'ABORTED';
    item.errorMessage = 'Operation aborted';
    retryMetaByItemId.delete(item.id);
  };

  const setItemFailed = (
    item: QueueItemState,
    errInfo: { code: SaverErrorCode; message: string; attempts?: AttemptRecord[]; hlsUrl?: string },
    retryMeta: RetryMetadata,
  ): void => {
    item.status = 'failed';
    item.progress = 0;
    item.errorCode = errInfo.code;
    item.errorMessage = errInfo.message;
    item.attempts = errInfo.attempts;
    item.hlsUrl = errInfo.hlsUrl;
    retryMetaByItemId.set(item.id, retryMeta);
  };

  const setItemHlsOnly = (
    item: QueueItemState,
    hlsUrl: string,
    message: string,
    attempts?: AttemptRecord[],
  ): void => {
    item.status = 'hls_only';
    item.progress = 1;
    item.filename = undefined;
    item.hlsUrl = hlsUrl;
    item.errorCode = 'HLS_ONLY_VIDEO';
    item.errorMessage = message;
    item.attempts = cloneAttempts(attempts);
    retryMetaByItemId.delete(item.id);
  };

  const handleZipMemoryWarning = (batch: BatchState, sizeBytes: number): void => {
    if (batch.memoryWarned || !activeBatches.has(batch)) {
      return;
    }
    batch.memoryWarned = true;
    zipMemoryWarning = { sizeBytes, limitBytes: batch.zipMemoryWarnBytes };
    if (lastZip && lastZip.batchId === batch.batchId) {
      lastZip.memoryWarned = true;
      lastZip.sizeBytes = Math.max(lastZip.sizeBytes, sizeBytes);
    }
    try {
      deps.onZipMemoryWarning?.({
        batchId: batch.batchId,
        sizeBytes,
        limitBytes: batch.zipMemoryWarnBytes,
      });
    } catch {
      // Ignore callback errors.
    }
    notify();
  };

  const safeAbortBundler = (batch: BatchState): void => {
    const bundler = batch.bundler;
    batch.bundler = undefined;
    if (bundler?.abort) {
      try {
        bundler.abort();
      } catch {
        // Ignore abort cleanup errors.
      }
    }
  };

  const commitZipBatchDedup = (batch: BatchState): void => {
    const stagedByPin = new Map<string, ZipStagedItem[]>();
    for (const staged of batch.stagedItems) {
      let group = stagedByPin.get(staged.pinId);
      if (!group) {
        group = [];
        stagedByPin.set(staged.pinId, group);
      }
      group.push(staged);
    }

    for (const [pinId, pinStaged] of stagedByPin.entries()) {
      const meta = batch.pinMeta.get(pinId);
      if (!meta) {
        continue;
      }
      const stagedKeys = pinStaged.map((s) => s.mediaKey);
      const unionKeys = new Set<string>(meta.existingKeys);
      for (const k of stagedKeys) {
        unionKeys.add(k);
      }
      try {
        if (!meta.hadFailure && !meta.hadHls && unionKeys.size >= meta.totalMedia) {
          deps.dedupStore.markPinComplete(pinId, meta.totalMedia, stagedKeys, meta.pinType);
        } else {
          for (const key of stagedKeys) {
            deps.dedupStore.markMediaSaved(pinId, meta.totalMedia, key, meta.pinType);
          }
        }
        deps.onPinSaved?.(pinId, deps.dedupStore.getStatus(pinId));
      } catch {
        // Ignore dedup persistence / observer errors after the ZIP archive is saved.
      }
    }
  };

  const fetchVideoBytes = async (
    asset: ResolvedVideoAssetWithMeta,
    signal: AbortSignal,
  ): Promise<Uint8Array> => {
    const fallbackAttempts = cloneAttempts(asset.fallbackAttempts) ?? [];
    let resp;
    try {
      resp = await deps.http.getBytes(asset.url, signal);
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw createAbortError();
      }
      const reason = err instanceof Error && err.message ? err.message : String(err);
      throw new SaverError('NETWORK_ERROR', `Video fetch failed: ${reason}`, {
        attempts: [...fallbackAttempts, { url: asset.url, reason }],
        cause: err,
      });
    }

    if (signal.aborted) {
      throw createAbortError();
    }

    const finalUrl = resp.url || asset.url;
    const rawCt = getHeaderCaseInsensitive(resp.headers, 'content-type') ?? '';
    const normCt = normalizeContentType(rawCt);

    if (
      !resp.ok ||
      !Number.isInteger(resp.status) ||
      resp.status < 200 ||
      resp.status >= 300 ||
      resp.status === 204 ||
      resp.status === 205 ||
      resp.status === 206
    ) {
      throw new SaverError('NETWORK_ERROR', `Video HTTP error ${resp.status}`, {
        attempts: [
          ...fallbackAttempts,
          {
            url: finalUrl,
            status: resp.status,
            ...(normCt ? { contentType: normCt } : {}),
            reason: `http_${resp.status}`,
          },
        ],
      });
    }

    const ctCheck = inspectVideoContentType(rawCt);
    if (ctCheck === 'hls') {
      throw new SaverError('HLS_ONLY_VIDEO', 'Video URL returned HLS Content-Type', {
        hlsUrl: finalUrl,
        attempts: [
          ...fallbackAttempts,
          {
            url: finalUrl,
            status: resp.status,
            ...(normCt ? { contentType: normCt } : {}),
            reason: 'hls_content_type',
          },
        ],
      });
    }
    if (ctCheck === 'text_plain' && resp.body && resp.body.byteLength > 0) {
      if (sniff(resp.body, rawCt).isHls) {
        throw new SaverError('HLS_ONLY_VIDEO', 'Video URL returned HLS playlist (#EXTM3U)', {
          hlsUrl: finalUrl,
          attempts: [
            ...fallbackAttempts,
            {
              url: finalUrl,
              status: resp.status,
              ...(normCt ? { contentType: normCt } : {}),
              reason: 'hls_magic_bytes',
            },
          ],
        });
      }
    }
    if (ctCheck === 'invalid' || ctCheck === 'text_plain') {
      throw new SaverError(
        'INVALID_MEDIA_BYTES',
        `Rejected video Content-Type: ${normCt || 'invalid'}`,
        {
          attempts: [
            ...fallbackAttempts,
            {
              url: finalUrl,
              status: resp.status,
              ...(normCt ? { contentType: normCt } : {}),
              reason: 'rejected_content_type',
            },
          ],
        },
      );
    }

    if (!resp.body || resp.body.byteLength === 0) {
      throw new SaverError('INVALID_MEDIA_BYTES', 'Video response body is empty', {
        attempts: [
          ...fallbackAttempts,
          {
            url: finalUrl,
            status: resp.status,
            ...(normCt ? { contentType: normCt } : {}),
            reason: 'empty_body',
          },
        ],
      });
    }

    const sniffed = sniff(resp.body, rawCt);
    if (sniffed.isHls) {
      throw new SaverError('HLS_ONLY_VIDEO', 'Video URL returned HLS playlist (#EXTM3U)', {
        hlsUrl: finalUrl,
        attempts: [
          ...fallbackAttempts,
          {
            url: finalUrl,
            status: resp.status,
            ...(normCt ? { contentType: normCt } : {}),
            reason: 'hls_magic_bytes',
          },
        ],
      });
    }
    if (sniffed.isErrorPayload) {
      throw new SaverError('INVALID_MEDIA_BYTES', 'Video response is an error payload', {
        attempts: [
          ...fallbackAttempts,
          {
            url: finalUrl,
            status: resp.status,
            ...(normCt ? { contentType: normCt } : {}),
            reason: 'error_payload',
          },
        ],
      });
    }
    if (sniffed.mime !== 'video/mp4') {
      throw new SaverError('INVALID_MEDIA_BYTES', `Expected video/mp4 bytes, got ${sniffed.mime}`, {
        attempts: [
          ...fallbackAttempts,
          {
            url: finalUrl,
            status: resp.status,
            ...(normCt ? { contentType: normCt } : {}),
            reason: `unexpected_mime_${sniffed.mime}`,
          },
        ],
      });
    }

    return resp.body;
  };

  const processAssetSlot = async (
    batch: BatchState,
    task: BatchPinTask,
    resolved: ResolvedPinWithErrors,
    asset: ResolvedMediaAsset | ResolvedVideoAssetWithMeta,
    item: QueueItemState,
    pinTotalMedia: number,
    zipMeta: ZipPinMeta | undefined,
  ): Promise<void> => {
    const retryMeta: RetryMetadata = {
      pinSummary: task.summary,
      mediaKey: asset.mediaKey,
      mediaIndex: asset.mediaIndex,
      totalMedia: pinTotalMedia,
    };

    const gifVideo = isGifVideoAsset(asset);
    const fallbackAttempts =
      asset.kind === 'video' && 'fallbackAttempts' in asset
        ? cloneAttempts(asset.fallbackAttempts)
        : undefined;
    if (fallbackAttempts) {
      item.attempts = fallbackAttempts;
    }

    let rawBytes: Uint8Array | undefined;
    let processed: ProcessMediaFormatResult | undefined;

    try {
      await waitIfPaused(batch.signal);
      if (!isBatchActive(batch)) {
        setItemCancelled(item);
        notify();
        return;
      }

      const existingBytes =
        'bytes' in asset && asset.bytes instanceof Uint8Array ? asset.bytes : undefined;

      if (existingBytes !== undefined) {
        rawBytes = existingBytes;
      } else if (asset.kind === 'video') {
        updateItem(item, { status: 'downloading', progress: 0.4 });
        notify();
        rawBytes = await fetchVideoBytes(asset, batch.signal);
      } else {
        throw new SaverError('INVALID_MEDIA_BYTES', 'Missing verified image bytes');
      }

      await waitIfPaused(batch.signal);
      if (!isBatchActive(batch)) {
        setItemCancelled(item);
        notify();
        return;
      }

      updateItem(item, { status: 'transcoding', progress: 0.65 });
      notify();

      try {
        processed = await processFormat(
          asset,
          rawBytes,
          batch.outputFormat,
          deps.transcoderAdapter,
          { backgroundHex: batch.jpegBackgroundHex },
        );
      } catch (err) {
        const info = normalizeSaverError(err, 'TRANSCODE_FAILED', batch.signal);
        if (info.code === 'HLS_ONLY_VIDEO') {
          if (zipMeta) {
            zipMeta.hadHls = true;
          }
          setItemHlsOnly(
            item,
            info.hlsUrl ?? (asset.kind === 'video' ? asset.url : ''),
            info.message,
            info.attempts,
          );
          notify();
          return;
        }
        throw err;
      }

      const mergedNotice = mergeNotices(processed.notice, gifVideo ? 'video_is_mp4' : undefined);

      await waitIfPaused(batch.signal);
      if (!isBatchActive(batch)) {
        setItemCancelled(item);
        notify();
        return;
      }

      const formattedName = formatFilename(
        batch.filenameTemplate,
        {
          boardName: resolved.boardName ?? task.summary.boardName,
          sourceLabel: resolved.sourceLabel || task.summary.sourceLabel,
          title: resolved.title ?? task.summary.title,
          pinId: resolved.pinId,
          author: resolved.author ?? task.summary.author,
          mediaIndex: asset.mediaIndex,
          totalMedia: pinTotalMedia,
        },
        processed.ext,
      );

      if (batch.deliveryMode === 'zip') {
        const entryPath = dedupPath(formattedName, batch.usedZipPaths, {
          maxStemBytes: MAX_STEM_BYTES,
        });
        if (!batch.bundler) {
          batch.bundler = deps.createZipBundler({
            memoryWarnBytes: batch.zipMemoryWarnBytes,
            onMemoryWarning: (sizeBytes) => {
              if (batch.inBundlerAddCount > 0) {
                if (batch.pendingMemoryWarnBytes === undefined) {
                  batch.pendingMemoryWarnBytes = sizeBytes;
                }
                return;
              }
              handleZipMemoryWarning(batch, sizeBytes);
            },
          });
        }
        let addedPath: string | void;
        batch.inBundlerAddCount += 1;
        try {
          addedPath = await batch.bundler.add(entryPath, processed.bytes);
        } catch (err) {
          batch.pendingMemoryWarnBytes = undefined;
          if (zipMeta) {
            zipMeta.hadFailure = true;
          }
          const info = normalizeSaverError(err, 'DOWNLOAD_FAILED', batch.signal);
          if (info.code === 'ABORTED') {
            setItemCancelled(item);
          } else {
            setItemFailed(item, info, retryMeta);
          }
          notify();
          return;
        } finally {
          batch.inBundlerAddCount = Math.max(0, batch.inBundlerAddCount - 1);
        }

        if (!isBatchActive(batch) || !batch.bundler) {
          batch.pendingMemoryWarnBytes = undefined;
          setItemCancelled(item);
          notify();
          return;
        }

        const finalEntryPath =
          typeof addedPath === 'string' && addedPath.length > 0 ? addedPath : entryPath;
        const currentSize = batch.bundler.sizeBytes;
        const currentEntryCount = batch.bundler.entryCount;

        updateItem(item, {
          status: 'saving',
          progress: 0.85,
          filename: finalEntryPath,
          ...(mergedNotice ? { notice: mergedNotice } : {}),
        });
        batch.stagedItems.push({
          itemId: item.id,
          pinId: resolved.pinId,
          mediaKey: asset.mediaKey,
          notice: mergedNotice,
        });
        if (lastZip && lastZip.batchId === batch.batchId) {
          lastZip.entryCount = currentEntryCount;
          lastZip.sizeBytes = currentSize;
        }
        const pendingWarn = batch.pendingMemoryWarnBytes;
        batch.pendingMemoryWarnBytes = undefined;
        if (pendingWarn !== undefined && !batch.memoryWarned) {
          handleZipMemoryWarning(batch, pendingWarn);
        } else if (currentSize > batch.zipMemoryWarnBytes && !batch.memoryWarned) {
          handleZipMemoryWarning(batch, currentSize);
        } else {
          notify();
        }
        return;
      }

      // Sequential mode: serialized save dispatch paced from lastSaveStartedAt.
      const releaseSave = await acquireSequentialSaveTurn(batch.signal);
      let saveSucceeded = false;
      try {
        await waitIfPaused(batch.signal);
        if (!isBatchActive(batch)) {
          setItemCancelled(item);
          notify();
          return;
        }

        if (batch.saveDelayMs > 0 && lastSaveStartedAt !== null) {
          const elapsed = Math.max(0, now() - lastSaveStartedAt);
          const remaining = batch.saveDelayMs - elapsed;
          if (remaining > 0) {
            await sleep(remaining, batch.signal);
          }
        }

        await waitIfPaused(batch.signal);
        if (!isBatchActive(batch)) {
          setItemCancelled(item);
          notify();
          return;
        }

        updateItem(item, {
          status: 'saving',
          progress: 0.85,
          filename: formattedName,
          ...(mergedNotice ? { notice: mergedNotice } : {}),
        });
        notify();

        lastSaveStartedAt = now();
        const dlResult = await deps.downloader.save({
          bytes: processed.bytes,
          mime: processed.mime,
          filename: formattedName,
          signal: batch.signal,
        });

        saveSucceeded = true;
        const finalNotice = mergeNotices(
          mergedNotice,
          dlResult.subfolderFlattened ? 'subfolder_flattened' : undefined,
        );

        try {
          deps.dedupStore.markMediaSaved(
            resolved.pinId,
            pinTotalMedia,
            asset.mediaKey,
            resolved.pinType,
          );
          deps.onPinSaved?.(resolved.pinId, deps.dedupStore.getStatus(resolved.pinId));
        } catch {
          // Ignore dedup persistence / observer errors after the file is saved.
        }

        updateItem(item, {
          status: 'saved',
          progress: 1,
          filename: dlResult.actualFilename,
          errorCode: undefined,
          errorMessage: undefined,
          ...(finalNotice ? { notice: finalNotice } : {}),
        });
        retryMetaByItemId.delete(item.id);
        notify();
      } catch (err) {
        if (!saveSucceeded) {
          const info = normalizeSaverError(err, 'DOWNLOAD_FAILED', batch.signal);
          if (info.code === 'ABORTED') {
            setItemCancelled(item);
          } else {
            setItemFailed(item, info, retryMeta);
          }
          notify();
        }
      } finally {
        releaseSave();
      }
    } catch (err) {
      const info = normalizeSaverError(err, 'NETWORK_ERROR', batch.signal);
      if (info.code === 'HLS_ONLY_VIDEO') {
        if (zipMeta) {
          zipMeta.hadHls = true;
        }
        setItemHlsOnly(
          item,
          info.hlsUrl ?? (asset.kind === 'video' ? asset.url : ''),
          info.message,
          info.attempts,
        );
      } else if (info.code === 'ABORTED') {
        setItemCancelled(item);
      } else {
        if (zipMeta) {
          zipMeta.hadFailure = true;
        }
        setItemFailed(item, info, retryMeta);
      }
      notify();
    } finally {
      rawBytes = undefined;
      processed = undefined;
    }
  };

  const processPinTask = async (batch: BatchState, task: BatchPinTask): Promise<void> => {
    const placeholder = itemById.get(task.placeholderId);
    if (!placeholder) {
      return;
    }

    try {
      await waitIfPaused(batch.signal);
      if (!isBatchActive(batch)) {
        if (itemById.has(placeholder.id) && !TERMINAL_STATUSES.has(placeholder.status)) {
          setItemCancelled(placeholder);
          notify();
        }
        return;
      }

      if (batch.skipSaved && deps.dedupStore.getStatus(task.summary.pinId) === 'complete') {
        updateItem(placeholder, { status: 'skipped', progress: 1 });
        retryMetaByItemId.delete(placeholder.id);
        notify();
        return;
      }

      updateItem(placeholder, { status: 'resolving', progress: 0.15 });
      notify();

      let resolved: ResolvedPinWithErrors;
      try {
        resolved = await deps.mediaResolver.resolvePin(task.summary, batch.signal);
      } catch (err) {
        if (!isBatchActive(batch) || isAbortError(err, batch.signal)) {
          if (itemById.has(placeholder.id) && !TERMINAL_STATUSES.has(placeholder.status)) {
            setItemCancelled(placeholder);
            notify();
          }
          return;
        }
        const info = normalizeSaverError(err, 'NETWORK_ERROR', batch.signal);
        if (info.code === 'HLS_ONLY_VIDEO') {
          setItemHlsOnly(placeholder, info.hlsUrl ?? '', info.message, info.attempts);
        } else {
          setItemFailed(placeholder, info, { pinSummary: task.summary });
        }
        notify();
        return;
      }

      if (!isBatchActive(batch)) {
        if (itemById.has(placeholder.id) && !TERMINAL_STATUSES.has(placeholder.status)) {
          setItemCancelled(placeholder);
          notify();
        }
        return;
      }

      const pinTotalMedia = computePinTotalMedia(resolved);
      // Snapshot existing saved keys once per pin so duplicate synthetic mediaKeys
      // in a single pin don't skip each other mid-loop.
      const existingKeys = new Set<string>(
        deps.dedupStore.getRecord(resolved.pinId)?.savedMediaKeys ?? [],
      );
      const orderedSlots = buildOrderedSlots(resolved);

      const zipMeta: ZipPinMeta | undefined =
        batch.deliveryMode === 'zip'
          ? {
              totalMedia: pinTotalMedia,
              pinType: resolved.pinType,
              existingKeys,
              hadFailure: (resolved.slotErrors?.length ?? 0) > 0,
              hadHls: false,
            }
          : undefined;
      if (zipMeta) {
        batch.pinMeta.set(resolved.pinId, zipMeta);
      }

      const skipPartial = batch.skipSaved || batch.skipSavedForPartial;
      const pinLabel = resolved.title?.trim() || computePinLabel(task.summary);

      const plannedSlots: Array<{
        slot: OrderedSlot;
        item: QueueItemState;
        action: 'process' | 'skip' | 'hls' | 'error';
      }> = [];

      let slotSeq = 0;
      for (const slot of orderedSlots) {
        const inRetryFilter =
          !task.retryOnlyMediaKeys || task.retryOnlyMediaKeys.has(slot.mediaKey);
        if (!inRetryFilter) {
          continue;
        }

        const itemId =
          plannedSlots.length === 0
            ? placeholder.id
            : `${placeholder.id}:m:${slot.mediaIndex}:${slotSeq}`;
        slotSeq += 1;

        const baseItem: QueueItemState =
          plannedSlots.length === 0
            ? placeholder
            : {
                id: itemId,
                pinId: resolved.pinId,
                label: pinLabel,
                status: 'pending',
                progress: 0,
              };

        baseItem.pinId = resolved.pinId;
        baseItem.label = pinLabel;
        baseItem.mediaIndex = slot.mediaIndex;
        baseItem.totalMedia = pinTotalMedia;
        baseItem.errorCode = undefined;
        baseItem.errorMessage = undefined;
        baseItem.hlsUrl = undefined;
        baseItem.attempts = undefined;
        baseItem.filename = undefined;
        baseItem.notice = undefined;

        if (
          slot.kind === 'asset' &&
          slot.asset.kind === 'video' &&
          slot.asset.streamType === 'hls'
        ) {
          if (zipMeta) {
            zipMeta.hadHls = true;
          }
          plannedSlots.push({ slot, item: baseItem, action: 'hls' });
        } else if (skipPartial && existingKeys.has(slot.mediaKey)) {
          plannedSlots.push({ slot, item: baseItem, action: 'skip' });
        } else if (slot.kind === 'error') {
          if (zipMeta) {
            zipMeta.hadFailure = true;
          }
          plannedSlots.push({ slot, item: baseItem, action: 'error' });
        } else {
          plannedSlots.push({ slot, item: baseItem, action: 'process' });
        }
      }

      if (plannedSlots.length === 0) {
        setItemFailed(
          placeholder,
          {
            code: 'ORIGINAL_NOT_FOUND',
            message: 'Requested media slot is no longer present on this Pin',
          },
          { pinSummary: task.summary },
        );
        notify();
        return;
      }

      if (plannedSlots.length > 1) {
        replacePlaceholder(
          placeholder.id,
          plannedSlots.map((p) => p.item),
        );
      }

      // Apply immediate terminal slot states before running async slot work.
      for (const entry of plannedSlots) {
        if (
          entry.action === 'hls' &&
          entry.slot.kind === 'asset' &&
          entry.slot.asset.kind === 'video'
        ) {
          setItemHlsOnly(
            entry.item,
            entry.slot.asset.url,
            'HLS-only video stream (.m3u8); no direct MP4 found',
          );
        } else if (entry.action === 'skip') {
          updateItem(entry.item, { status: 'skipped', progress: 1 });
          retryMetaByItemId.delete(entry.item.id);
        } else if (entry.action === 'error' && entry.slot.kind === 'error') {
          setItemFailed(
            entry.item,
            {
              code: entry.slot.error.code,
              message: entry.slot.error.message,
              attempts: cloneAttempts(entry.slot.error.attempts),
              hlsUrl: entry.slot.error.hlsUrl,
            },
            {
              pinSummary: task.summary,
              mediaKey: entry.slot.error.mediaKey,
              mediaIndex: entry.slot.error.mediaIndex,
              totalMedia: pinTotalMedia,
            },
          );
        }
      }
      notify();

      for (const entry of plannedSlots) {
        if (entry.action !== 'process' || entry.slot.kind !== 'asset') {
          continue;
        }
        if (!isBatchActive(batch)) {
          setItemCancelled(entry.item);
          notify();
          continue;
        }
        await processAssetSlot(
          batch,
          task,
          resolved,
          entry.slot.asset,
          entry.item,
          pinTotalMedia,
          zipMeta,
        );
      }

      // Promptly drop reference to resolved assets once the pin completes.
      resolved.assets = [];
    } catch (err) {
      if (isAbortError(err, batch.signal) || !isBatchActive(batch)) {
        if (itemById.has(placeholder.id) && !TERMINAL_STATUSES.has(placeholder.status)) {
          setItemCancelled(placeholder);
          notify();
        }
      } else {
        const info = normalizeSaverError(err, 'NETWORK_ERROR', batch.signal);
        setItemFailed(placeholder, info, { pinSummary: task.summary });
        notify();
      }
    }
  };

  const finalizeZipBatch = async (batch: BatchState): Promise<void> => {
    const cancelStaged = (): void => {
      safeAbortBundler(batch);
      for (const staged of batch.stagedItems) {
        const item = itemById.get(staged.itemId);
        if (item && !TERMINAL_STATUSES.has(item.status)) {
          setItemCancelled(item);
        }
      }
      if (lastZip && lastZip.batchId === batch.batchId) {
        lastZip.status = 'cancelled';
      }
      notify();
    };

    if (!isBatchActive(batch)) {
      cancelStaged();
      return;
    }

    try {
      await waitIfPaused(batch.signal);
    } catch {
      cancelStaged();
      return;
    }

    if (!isBatchActive(batch)) {
      cancelStaged();
      return;
    }

    if (!batch.bundler || batch.bundler.entryCount === 0 || batch.stagedItems.length === 0) {
      safeAbortBundler(batch);
      if (lastZip && lastZip.batchId === batch.batchId) {
        lastZip.status = 'empty';
        lastZip.entryCount = 0;
        lastZip.sizeBytes = 0;
      }
      try {
        deps.onZipEmpty?.({ batchId: batch.batchId });
      } catch {
        // Ignore callback errors.
      }
      notify();
      return;
    }

    if (lastZip && lastZip.batchId === batch.batchId) {
      lastZip.status = 'packing';
      lastZip.entryCount = batch.bundler.entryCount;
      lastZip.sizeBytes = batch.bundler.sizeBytes;
    }
    notify();

    let zipBlob: Blob;
    const entryCount = batch.bundler.entryCount;
    try {
      zipBlob = await batch.bundler.finalize();
    } catch (err) {
      safeAbortBundler(batch);
      const info = normalizeSaverError(err, 'DOWNLOAD_FAILED', batch.signal);
      if (info.code === 'ABORTED') {
        cancelStaged();
        return;
      }
      for (const staged of batch.stagedItems) {
        const item = itemById.get(staged.itemId);
        const meta = batch.pinMeta.get(staged.pinId);
        const task = batch.tasks.find((t) => t.summary.pinId === staged.pinId);
        if (item && task) {
          setItemFailed(item, info, {
            pinSummary: task.summary,
            mediaKey: staged.mediaKey,
            totalMedia: meta?.totalMedia,
          });
        }
      }
      if (lastZip && lastZip.batchId === batch.batchId) {
        lastZip.status = 'failed';
        lastZip.errorCode = info.code;
        lastZip.errorMessage = info.message;
      }
      notify();
      return;
    }

    if (!isBatchActive(batch)) {
      batch.bundler = undefined;
      cancelStaged();
      return;
    }

    if (zipBlob.size === 0) {
      batch.bundler = undefined;
      const errInfo = { code: 'DOWNLOAD_FAILED' as const, message: 'ZIP archive finalized empty' };
      for (const staged of batch.stagedItems) {
        const item = itemById.get(staged.itemId);
        const meta = batch.pinMeta.get(staged.pinId);
        const task = batch.tasks.find((t) => t.summary.pinId === staged.pinId);
        if (item && task) {
          setItemFailed(item, errInfo, {
            pinSummary: task.summary,
            mediaKey: staged.mediaKey,
            totalMedia: meta?.totalMedia,
          });
        }
      }
      if (lastZip && lastZip.batchId === batch.batchId) {
        lastZip.status = 'failed';
        lastZip.errorCode = errInfo.code;
        lastZip.errorMessage = errInfo.message;
      }
      notify();
      return;
    }

    let dlSucceeded = false;
    try {
      const dlResult = await deps.downloader.save({
        blob: zipBlob,
        mime: 'application/zip',
        filename: batch.zipFilename,
        signal: batch.signal,
      });
      dlSucceeded = true;

      try {
        commitZipBatchDedup(batch);
      } catch {
        // Ignore dedup persistence errors after the ZIP archive is saved.
      }

      for (const staged of batch.stagedItems) {
        const item = itemById.get(staged.itemId);
        if (!item) {
          continue;
        }
        const finalNotice = mergeNotices(
          staged.notice,
          dlResult.subfolderFlattened ? 'subfolder_flattened' : undefined,
        );
        updateItem(item, {
          status: 'saved',
          progress: 1,
          errorCode: undefined,
          errorMessage: undefined,
          ...(finalNotice ? { notice: finalNotice } : {}),
        });
        retryMetaByItemId.delete(item.id);
      }

      if (lastZip && lastZip.batchId === batch.batchId) {
        lastZip.status = 'saved';
        lastZip.filename = dlResult.actualFilename;
        lastZip.entryCount = entryCount;
        lastZip.sizeBytes = zipBlob.size;
        lastZip.subfolderFlattened = dlResult.subfolderFlattened;
      }

      try {
        deps.onZipSaved?.({
          batchId: batch.batchId,
          filename: dlResult.actualFilename,
          entryCount,
          sizeBytes: zipBlob.size,
          subfolderFlattened: dlResult.subfolderFlattened,
        });
      } catch {
        // Ignore callback errors.
      }
      notify();
    } catch (err) {
      if (!dlSucceeded) {
        const info = normalizeSaverError(err, 'DOWNLOAD_FAILED', batch.signal);
        if (info.code === 'ABORTED') {
          cancelStaged();
          return;
        }
        for (const staged of batch.stagedItems) {
          const item = itemById.get(staged.itemId);
          const meta = batch.pinMeta.get(staged.pinId);
          const task = batch.tasks.find((t) => t.summary.pinId === staged.pinId);
          if (item && task) {
            setItemFailed(item, info, {
              pinSummary: task.summary,
              mediaKey: staged.mediaKey,
              totalMedia: meta?.totalMedia,
            });
          }
        }
        if (lastZip && lastZip.batchId === batch.batchId) {
          lastZip.status = 'failed';
          lastZip.errorCode = info.code;
          lastZip.errorMessage = info.message;
        }
        notify();
      }
    } finally {
      batch.bundler = undefined;
      batch.usedZipPaths.clear();
    }
  };

  const runBatch = async (batch: BatchState): Promise<void> => {
    activeBatches.add(batch);
    currentDeliveryMode = batch.deliveryMode;
    currentOutputFormat = batch.outputFormat;

    if (batch.deliveryMode === 'zip') {
      lastZip = {
        batchId: batch.batchId,
        filename: batch.zipFilename,
        status: 'collecting',
        entryCount: 0,
        sizeBytes: 0,
        memoryWarned: false,
        memoryWarnLimitBytes: batch.zipMemoryWarnBytes,
      };
    }
    notify();

    try {
      let cursor = 0;
      const workerCount = Math.min(batch.fetchConcurrency, batch.tasks.length);
      const workers: Promise<void>[] = [];

      for (let i = 0; i < workerCount; i += 1) {
        workers.push(
          (async (): Promise<void> => {
            while (cursor < batch.tasks.length) {
              if (!isBatchActive(batch)) {
                break;
              }
              const idx = cursor;
              cursor += 1;
              const task = batch.tasks[idx];
              if (task) {
                await processPinTask(batch, task);
              }
            }
          })(),
        );
      }

      await Promise.all(workers);

      if (batch.deliveryMode === 'zip') {
        await finalizeZipBatch(batch);
      }
    } finally {
      const wasActive = activeBatches.delete(batch);
      if (wasActive) {
        notify();
      }
    }
  };

  const kickPump = (): void => {
    if (runningPumpId === currentPumpId) {
      return;
    }
    const myPumpId = currentPumpId;
    runningPumpId = myPumpId;
    void (async (): Promise<void> => {
      try {
        while (pendingBatches.length > 0 && myPumpId === currentPumpId) {
          if (isPaused) {
            break;
          }
          const next = pendingBatches.shift();
          if (!next || next.signal.aborted) {
            continue;
          }
          await runBatch(next);
        }
      } finally {
        if (myPumpId === currentPumpId) {
          runningPumpId = null;
          resolveIdleIfDone();
          notify();
        }
      }
    })();
  };

  const enqueueInternal = (
    tasks: Array<{ summary: PinSummary; retryOnlyMediaKeys?: Set<string> }>,
    overrides?: EnqueueOverrides,
    extraFlags?: { skipSavedForPartial?: boolean },
  ): string => {
    const config = deps.getConfig();
    const outputFormat = normalizeOutputFormat(overrides?.outputFormat, config.outputFormat);
    const deliveryMode = normalizeDeliveryMode(overrides?.deliveryMode, config.deliveryMode);
    const skipSaved =
      typeof overrides?.skipSaved === 'boolean' ? overrides.skipSaved : config.skipSaved;
    const filenameTemplate =
      typeof overrides?.filenameTemplate === 'string' &&
      overrides.filenameTemplate.trim().length > 0
        ? overrides.filenameTemplate.trim()
        : config.filenameTemplate?.trim() || DEFAULT_TEMPLATE;
    const fetchConcurrency = normalizeConcurrency(
      overrides?.fetchConcurrency ?? config.fetchConcurrency,
    );
    const saveDelayMs = normalizeSaveDelayMs(overrides?.saveDelayMs ?? config.saveDelayMs);
    const jpegBackgroundHex = overrides?.jpegBackgroundHex ?? config.jpegBackgroundHex;
    const zipMemoryWarnBytes = normalizeZipWarnBytes(
      overrides?.zipMemoryWarnBytes ?? config.zipMemoryWarnBytes,
    );

    batchCounter += 1;
    const batchId = `ps-batch-${batchCounter}`;
    const controller = new AbortController();

    const batchTasks: BatchPinTask[] = [];
    for (const t of tasks) {
      const placeholder = createQueueItem(t.summary.pinId, computePinLabel(t.summary));
      insertPlaceholder(placeholder);
      batchTasks.push({
        summary: t.summary,
        placeholderId: placeholder.id,
        ...(t.retryOnlyMediaKeys ? { retryOnlyMediaKeys: t.retryOnlyMediaKeys } : {}),
      });
    }

    const batch: BatchState = {
      batchId,
      controller,
      signal: controller.signal,
      outputFormat,
      deliveryMode,
      skipSaved,
      skipSavedForPartial: extraFlags?.skipSavedForPartial ?? false,
      filenameTemplate,
      fetchConcurrency,
      saveDelayMs,
      jpegBackgroundHex,
      zipMemoryWarnBytes,
      zipFilename: buildZipFilename(
        overrides,
        tasks.map((t) => t.summary),
        now(),
      ),
      tasks: batchTasks,
      usedZipPaths: new Set<string>(),
      stagedItems: [],
      pinMeta: new Map<string, ZipPinMeta>(),
      memoryWarned: false,
      inBundlerAddCount: 0,
    };

    isCancelled = false;
    if (activeBatches.size === 0 && pendingBatches.length === 0) {
      currentDeliveryMode = deliveryMode;
      currentOutputFormat = outputFormat;
    }
    pendingBatches.push(batch);
    notify();

    if (!isPaused) {
      kickPump();
    }
    return batchId;
  };

  return {
    enqueue(pins: readonly PinSummary[], overrides?: EnqueueOverrides): string {
      if (!pins || pins.length === 0) {
        return '';
      }
      const seenPinIds = new Set<string>();
      const uniqueTasks: Array<{ summary: PinSummary }> = [];
      for (const pin of pins) {
        if (!pin || !pin.pinId || seenPinIds.has(pin.pinId)) {
          continue;
        }
        seenPinIds.add(pin.pinId);
        uniqueTasks.push({ summary: pin });
      }
      if (uniqueTasks.length === 0) {
        return '';
      }
      return enqueueInternal(uniqueTasks, overrides);
    },

    pause(): void {
      if (isPaused) {
        return;
      }
      isPaused = true;
      notify();
    },

    resume(): void {
      if (!isPaused) {
        return;
      }
      isPaused = false;
      wakePauseWaiters();
      kickPump();
      notify();
    },

    cancel(): void {
      const toCancel = [...activeBatches, ...pendingBatches];
      pendingBatches.length = 0;
      activeBatches.clear();
      currentPumpId += 1;
      runningPumpId = null;

      for (const batch of toCancel) {
        batch.controller.abort();
        safeAbortBundler(batch);
      }

      isPaused = false;
      isCancelled = true;
      wakePauseWaiters();

      for (const item of items) {
        if (!TERMINAL_STATUSES.has(item.status)) {
          setItemCancelled(item);
        }
      }

      if (lastZip && (lastZip.status === 'collecting' || lastZip.status === 'packing')) {
        lastZip.status = 'cancelled';
      }

      resolveIdleIfDone();
      notify();
    },

    retryFailed(): number {
      const grouped = new Map<
        string,
        {
          summary: PinSummary;
          pinLevel: boolean;
          mediaKeys: Set<string>;
          oldItemIds: string[];
        }
      >();

      for (const item of items) {
        if (item.status !== 'failed') {
          continue;
        }
        const meta = retryMetaByItemId.get(item.id);
        if (!meta) {
          continue;
        }
        let group = grouped.get(item.pinId);
        if (!group) {
          group = {
            summary: meta.pinSummary,
            pinLevel: false,
            mediaKeys: new Set<string>(),
            oldItemIds: [],
          };
          grouped.set(item.pinId, group);
        }
        group.oldItemIds.push(item.id);
        if (!meta.mediaKey) {
          group.pinLevel = true;
        } else {
          group.mediaKeys.add(meta.mediaKey);
        }
      }

      if (grouped.size === 0) {
        return 0;
      }

      const tasks: Array<{ summary: PinSummary; retryOnlyMediaKeys?: Set<string> }> = [];
      for (const group of grouped.values()) {
        for (const oldId of group.oldItemIds) {
          removeItemById(oldId);
        }
        tasks.push({
          summary: group.summary,
          ...(group.pinLevel ? {} : { retryOnlyMediaKeys: group.mediaKeys }),
        });
      }

      enqueueInternal(tasks, { skipSaved: false }, { skipSavedForPartial: true });
      return tasks.length;
    },

    clearFinished(): number {
      let removed = 0;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        if (item && TERMINAL_STATUSES.has(item.status)) {
          items.splice(i, 1);
          itemById.delete(item.id);
          retryMetaByItemId.delete(item.id);
          removed += 1;
        }
      }
      if (items.length === 0 && activeBatches.size === 0 && pendingBatches.length === 0) {
        zipMemoryWarning = undefined;
        if (lastZip && lastZip.status !== 'collecting' && lastZip.status !== 'packing') {
          lastZip = undefined;
        }
      }
      if (removed > 0) {
        notify();
      }
      return removed;
    },

    getSnapshot(): QueueSnapshot {
      return computeSnapshot();
    },

    subscribe(listener: (snapshot: QueueSnapshot) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    whenIdle(): Promise<void> {
      if (activeBatches.size === 0 && pendingBatches.length === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },
  };
}

import { unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/core/config';
import { createDedupStore } from '../../src/core/dedup';
import type {
  MediaSlotError,
  ResolvedPinWithErrors,
  ResolvedVideoAssetWithMeta,
} from '../../src/core/media-resolver';
import {
  type AppConfig,
  type DownloadAdapter,
  type DownloadRequest,
  type DownloadResult,
  type HttpClient,
  type HttpResponse,
  type ImageTranscoderAdapter,
  type PinSummary,
  type ResolvedImageAsset,
  type SavedStatus,
  SaverError,
  type StorageAdapter,
} from '../../src/core/types';
import {
  type QueueManagerDeps,
  type ZipBundlerLike,
  createQueueManager,
} from '../../src/media/queue-manager';
import { createZipBundler } from '../../src/media/zip-bundler';

function makeMemoryStorage(): StorageAdapter {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string, fallback: T): T {
      return map.has(key) ? (map.get(key) as T) : fallback;
    },
    set<T>(key: string, value: T): void {
      map.set(key, value);
    },
    remove(key: string): void {
      map.delete(key);
    },
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function asciiBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function makePngBytes(tag = 1): Uint8Array {
  const out = new Uint8Array(16);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  out[8] = tag;
  return out;
}

function makeJpegBytes(tag = 1): Uint8Array {
  const out = new Uint8Array(12);
  out.set([0xff, 0xd8, 0xff], 0);
  out[3] = tag;
  return out;
}

function makeGifBytes(): Uint8Array {
  return asciiBytes('GIF89a\x01\x00\x01\x00\x00\x00\x00;');
}

function makeMp4Bytes(tag = 1): Uint8Array {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  view.setUint32(0, 20, false);
  out.set(asciiBytes('ftyp'), 4);
  out.set(asciiBytes('isom'), 8);
  view.setUint32(12, 0, false);
  out.set(asciiBytes('mp42'), 16);
  out[15] = tag;
  return out;
}

function nullProtoHeaders(init: Record<string, string>): Record<string, string> {
  const obj = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(init)) {
    obj[k] = v;
  }
  return obj;
}

function makePinSummary(pinId: string, overrides: Partial<PinSummary> = {}): PinSummary {
  return {
    pinId,
    pinIdKind: 'numeric',
    title: `Pin ${pinId}`,
    boardName: 'BoardA',
    sourceLabel: 'Home',
    ...overrides,
  };
}

function makeImageAsset(
  bytes: Uint8Array,
  overrides: Partial<ResolvedImageAsset> = {},
): ResolvedImageAsset {
  return {
    kind: 'image',
    mediaIndex: 0,
    totalMedia: 1,
    mediaKey: 'image:0',
    originalUrl: 'https://i.pinimg.com/originals/aa/bb/cc/aabbcc.png',
    mime: 'image/png',
    ext: 'png',
    bytes,
    ...overrides,
  };
}

function makeVideoAsset(
  overrides: Partial<ResolvedVideoAssetWithMeta> = {},
): ResolvedVideoAssetWithMeta {
  return {
    kind: 'video',
    mediaIndex: 0,
    totalMedia: 1,
    mediaKey: 'video:0',
    streamType: 'mp4',
    url: 'https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/aabbcc.mp4',
    mime: 'video/mp4',
    ext: 'mp4',
    ...overrides,
  };
}

function makeHarness(overrides: Partial<QueueManagerDeps> & { config?: Partial<AppConfig> } = {}) {
  const config: AppConfig = { ...DEFAULT_CONFIG, saveDelayMs: 0, ...overrides.config };
  const dedupStore = createDedupStore(makeMemoryStorage());
  const savedEvents: Array<[string, SavedStatus]> = [];
  const sleeps: number[] = [];
  let clock = 0;

  const resolvePin = vi.fn<QueueManagerDeps['mediaResolver']['resolvePin']>(async (summary) => ({
    pinId: summary.pinId,
    pinIdKind: summary.pinIdKind,
    pinType: 'image',
    title: summary.title,
    boardName: summary.boardName,
    sourceLabel: summary.sourceLabel,
    assets: [makeImageAsset(makePngBytes(Number(summary.pinId) % 250 || 1))],
  }));

  const getBytes = vi.fn<HttpClient['getBytes']>(async (url) => ({
    ok: true,
    status: 200,
    url,
    headers: nullProtoHeaders({ 'content-type': 'video/mp4' }),
    body: makeMp4Bytes(),
  }));

  const http: HttpClient = {
    getText: vi.fn(async (url) => ({
      ok: true,
      status: 200,
      url,
      headers: nullProtoHeaders({}),
      body: '',
    })),
    getBytes,
    head: vi.fn(async (url) => ({
      ok: true,
      status: 200,
      url,
      headers: nullProtoHeaders({}),
      body: null,
    })),
  };

  const transcoderAdapter: ImageTranscoderAdapter = {
    transcode: vi.fn<ImageTranscoderAdapter['transcode']>(async (_input, _src, target) => ({
      bytes: target === 'jpg' ? makeJpegBytes(9) : makePngBytes(9),
      mime: target === 'jpg' ? 'image/jpeg' : 'image/png',
      ext: target,
    })),
  };

  const saveRequests: DownloadRequest[] = [];
  const save = vi.fn<DownloadAdapter['save']>(async (req) => {
    saveRequests.push(req);
    return {
      via: 'gm_download',
      actualFilename: req.filename,
      subfolderFlattened: false,
    };
  });

  const deps: QueueManagerDeps = {
    getConfig: () => config,
    mediaResolver: { resolvePin },
    http,
    dedupStore,
    transcoderAdapter,
    downloader: { save },
    createZipBundler: (opts) => createZipBundler(opts),
    sleep: async (ms, signal) => {
      if (signal?.aborted) {
        throw new SaverError('ABORTED', 'aborted');
      }
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    onPinSaved: (pinId, status) => savedEvents.push([pinId, status]),
    ...overrides,
  };

  const qm = createQueueManager(deps);
  return {
    qm,
    config,
    dedupStore,
    resolvePin,
    getBytes,
    transcoderAdapter,
    save,
    saveRequests,
    savedEvents,
    sleeps,
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

describe('createQueueManager', () => {
  it('returns deep-cloned snapshots, isolates throwing subscribers, and does not fire synchronously on subscribe', async () => {
    const h = makeHarness();
    const seen: string[] = [];
    const throwingSub = vi.fn(() => {
      throw new Error('subscriber crash');
    });
    const unsub = h.qm.subscribe((snap) => {
      seen.push(`${snap.counts.total}:${snap.counts.saved}`);
      // Attempt mutating snapshot fields
      const first = snap.items[0];
      if (first) {
        first.status = 'failed';
      }
      snap.counts.saved = 999;
    });
    h.qm.subscribe(throwingSub);
    expect(seen).toEqual([]);

    h.resolvePin.mockResolvedValueOnce({
      pinId: '1',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [],
      slotErrors: [
        {
          mediaIndex: 0,
          totalMedia: 1,
          mediaKey: 'image:0',
          kind: 'image',
          code: 'ORIGINAL_NOT_FOUND',
          message: 'missing',
          attempts: [{ url: 'https://i.pinimg.com/originals/a.jpg', reason: 'http_404' }],
        },
      ],
    });

    h.qm.enqueue([makePinSummary('1')]);
    await h.qm.whenIdle();

    const snap = h.qm.getSnapshot();
    expect(snap.items[0]?.status).toBe('failed');
    snap.items[0]!.attempts![0]!.reason = 'MUTATED';
    expect(h.qm.getSnapshot().items[0]?.attempts?.[0]?.reason).toBe('http_404');
    expect(throwingSub).toHaveBeenCalled();

    const countBefore = seen.length;
    unsub();
    h.qm.clearFinished();
    expect(seen.length).toBe(countBefore);
  });

  it('handles skipSaved for complete & partial pins, deduplicates pinIds in one enqueue, and ignores empty enqueue', async () => {
    const h = makeHarness();
    expect(h.qm.enqueue([])).toBe('');

    h.dedupStore.markPinComplete('100', 1, ['image:0'], 'image');
    h.dedupStore.markMediaSaved('200', 2, 'carousel:0', 'carousel');

    h.resolvePin.mockImplementation(async (summary) => ({
      pinId: summary.pinId,
      pinIdKind: summary.pinIdKind,
      pinType: 'carousel',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(makePngBytes(1), {
          mediaIndex: 0,
          totalMedia: 2,
          mediaKey: 'carousel:0',
        }),
        makeImageAsset(makePngBytes(2), {
          mediaIndex: 1,
          totalMedia: 2,
          mediaKey: 'carousel:1',
        }),
      ],
    }));

    h.qm.enqueue([makePinSummary('100'), makePinSummary('200'), makePinSummary('200')]);
    await h.qm.whenIdle();

    // Pin 100 skipped completely (no resolvePin call); Pin 200 resolved once
    expect(h.resolvePin).toHaveBeenCalledTimes(1);
    expect(h.resolvePin).toHaveBeenCalledWith(
      expect.objectContaining({ pinId: '200' }),
      expect.any(AbortSignal),
    );
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.dedupStore.getStatus('200')).toBe('complete');
    expect(h.savedEvents).toContainEqual(['200', 'complete']);

    const snap = h.qm.getSnapshot();
    expect(snap.counts.total).toBe(3); // 100 skipped, 200:0 skipped, 200:1 saved
    expect(snap.counts.skipped).toBe(2);
    expect(snap.counts.saved).toBe(1);
    expect(snap.progress).toBe(1);

    // skipSaved: false re-resolves complete pin
    h.qm.enqueue([makePinSummary('100')], { skipSaved: false });
    await h.qm.whenIdle();
    expect(h.resolvePin).toHaveBeenCalledTimes(2);
  });

  it('checks HLS streamType before ext, keeps mixed stories partial, and preserves ordered slotErrors', async () => {
    const h = makeHarness();
    const hlsUrl = 'https://v1.pinimg.com/videos/hls/playlist.m3u8';
    const slotError: MediaSlotError = {
      mediaIndex: 1,
      totalMedia: 3,
      mediaKey: 'story:0:block:1',
      kind: 'image',
      code: 'ORIGINAL_NOT_FOUND',
      message: 'missing orig',
      attempts: [
        { url: 'https://i.pinimg.com/originals/miss.jpg', status: 404, reason: 'http_404' },
      ],
    };

    h.resolvePin.mockResolvedValueOnce({
      pinId: '300',
      pinIdKind: 'numeric',
      pinType: 'story',
      sourceLabel: 'Home',
      assets: [
        makeVideoAsset({
          mediaIndex: 2,
          totalMedia: 3,
          mediaKey: 'story:0:block:2',
          streamType: 'hls',
          mime: 'application/x-mpegurl',
          ext: 'mp4', // trap: ext is mp4 even for HLS
          url: hlsUrl,
        }),
        makeImageAsset(makePngBytes(1), {
          mediaIndex: 0,
          totalMedia: 3,
          mediaKey: 'story:0:block:0',
        }),
      ],
      slotErrors: [slotError],
    });

    h.qm.enqueue([makePinSummary('300')]);
    await h.qm.whenIdle();

    const snap = h.qm.getSnapshot();
    expect(snap.items.map((it) => [it.mediaIndex, it.status])).toEqual([
      [0, 'saved'],
      [1, 'failed'],
      [2, 'hls_only'],
    ]);
    expect(snap.items[1]?.errorCode).toBe('ORIGINAL_NOT_FOUND');
    expect(snap.items[1]?.attempts).toEqual(slotError.attempts);
    expect(snap.items[2]?.hlsUrl).toBe(hlsUrl);
    expect(snap.items[2]?.errorCode).toBe('HLS_ONLY_VIDEO');
    expect(snap.items[2]?.progress).toBe(1);
    expect(h.getBytes).not.toHaveBeenCalled();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.dedupStore.getStatus('300')).toBe('partial');
  });

  it('validates fetched video responses strictly incl. null-prototype headers, bad statuses, CT, empty body, and HLS masquerade', async () => {
    const h = makeHarness();

    // Case 1: valid MP4 with null-prototype headers
    h.resolvePin.mockResolvedValueOnce({
      pinId: '10',
      pinIdKind: 'numeric',
      pinType: 'video',
      sourceLabel: 'Home',
      assets: [makeVideoAsset()],
    });
    h.qm.enqueue([makePinSummary('10')]);
    await h.qm.whenIdle();
    expect(h.qm.getSnapshot().items[0]?.status).toBe('saved');

    const badResponses: Array<{
      label: string;
      resp: HttpResponse<Uint8Array>;
      expectedStatus: 'failed' | 'hls_only';
      expectedCode: SaverError['code'];
    }> = [
      {
        label: 'status 206 partial',
        resp: {
          ok: true,
          status: 206,
          url: 'https://v1.pinimg.com/v.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4' }),
          body: makeMp4Bytes(),
        },
        expectedStatus: 'failed',
        expectedCode: 'NETWORK_ERROR',
      },
      {
        label: 'status 204',
        resp: {
          ok: true,
          status: 204,
          url: 'https://v1.pinimg.com/v.mp4',
          headers: nullProtoHeaders({}),
          body: new Uint8Array(0),
        },
        expectedStatus: 'failed',
        expectedCode: 'NETWORK_ERROR',
      },
      {
        label: 'comma-joined html CT',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/v.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4, text/html' }),
          body: makeMp4Bytes(),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
      {
        label: 'CRLF in CT',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/v.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4\r\nx: 1' }),
          body: makeMp4Bytes(),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
      {
        label: 'empty body',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/v.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4' }),
          body: new Uint8Array(0),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
      {
        label: 'HTML error body masquerading as video/mp4',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/v.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4' }),
          body: asciiBytes('<!DOCTYPE html><html>404</html>'),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
      {
        label: 'HLS CT masquerading as MP4',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/redirect.m3u8',
          headers: nullProtoHeaders({ 'content-type': 'application/vnd.apple.mpegurl' }),
          body: makeMp4Bytes(),
        },
        expectedStatus: 'hls_only',
        expectedCode: 'HLS_ONLY_VIDEO',
      },
      {
        label: '#EXTM3U body masquerading as MP4',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/fake.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4' }),
          body: asciiBytes('#EXTM3U\n#EXT-X-TARGETDURATION:10\n'),
        },
        expectedStatus: 'hls_only',
        expectedCode: 'HLS_ONLY_VIDEO',
      },
    ];

    for (let i = 0; i < badResponses.length; i += 1) {
      const tc = badResponses[i]!;
      h.qm.clearFinished();
      h.resolvePin.mockResolvedValueOnce({
        pinId: String(20 + i),
        pinIdKind: 'numeric',
        pinType: 'video',
        sourceLabel: 'Home',
        assets: [makeVideoAsset()],
      });
      h.getBytes.mockResolvedValueOnce(tc.resp);
      h.qm.enqueue([makePinSummary(String(20 + i))]);
      await h.qm.whenIdle();
      const item = h.qm.getSnapshot().items[0]!;
      expect(item.status, tc.label).toBe(tc.expectedStatus);
      expect(item.errorCode, tc.label).toBe(tc.expectedCode);
      if (tc.expectedStatus === 'hls_only') {
        expect(item.hlsUrl).toBe(tc.resp.url);
      }
      expect(h.dedupStore.getStatus(String(20 + i))).toBe('none');
    }
  });

  it('merges GIF-as-MP4, transcoder, and subfolder_flattened notice codes without duplicates and fails missing image bytes', async () => {
    const h = makeHarness();

    h.resolvePin.mockResolvedValueOnce({
      pinId: '400',
      pinIdKind: 'numeric',
      pinType: 'gif',
      sourceLabel: 'Home',
      assets: [
        makeVideoAsset({
          isGifVideo: true,
          fallbackAttempts: [
            { url: 'https://i.pinimg.com/originals/g.gif', status: 404, reason: 'http_404' },
          ],
        }),
      ],
    });
    h.save.mockResolvedValueOnce({
      via: 'anchor_blob',
      actualFilename: 'BoardA_Pin 400_400.mp4',
      subfolderFlattened: true,
    });
    h.qm.enqueue([makePinSummary('400')], { outputFormat: 'png' });
    await h.qm.whenIdle();

    const gifVideoItem = h.qm.getSnapshot().items[0]!;
    expect(gifVideoItem.notice).toBe('video_preserved,video_is_mp4,subfolder_flattened');
    expect(gifVideoItem.attempts).toEqual([
      { url: 'https://i.pinimg.com/originals/g.gif', status: 404, reason: 'http_404' },
    ]);

    h.qm.clearFinished();
    h.resolvePin.mockResolvedValueOnce({
      pinId: '401',
      pinIdKind: 'numeric',
      pinType: 'gif',
      sourceLabel: 'Home',
      assets: [makeImageAsset(makeGifBytes(), { kind: 'gif', mime: 'image/gif', ext: 'gif' })],
    });
    h.save.mockResolvedValueOnce({
      via: 'anchor_blob',
      actualFilename: 'BoardA_Pin 401_401.gif',
      subfolderFlattened: true,
    });
    h.qm.enqueue([makePinSummary('401')], { outputFormat: 'jpg' });
    await h.qm.whenIdle();
    expect(h.qm.getSnapshot().items[0]?.notice).toBe('gif_preserved,subfolder_flattened');

    // Original mode GIF-as-MP4 -> only video_is_mp4
    h.qm.clearFinished();
    h.resolvePin.mockResolvedValueOnce({
      pinId: '402',
      pinIdKind: 'numeric',
      pinType: 'gif',
      sourceLabel: 'Home',
      assets: [makeVideoAsset({ isGifVideo: true })],
    });
    h.qm.enqueue([makePinSummary('402')], { outputFormat: 'original' });
    await h.qm.whenIdle();
    expect(h.qm.getSnapshot().items[0]?.notice).toBe('video_is_mp4');

    // Missing image bytes fails closed without HTTP refetch
    h.qm.clearFinished();
    const getBytesBefore = h.getBytes.mock.calls.length;
    h.resolvePin.mockResolvedValueOnce({
      pinId: '403',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [
        {
          kind: 'image',
          mediaIndex: 0,
          totalMedia: 1,
          mediaKey: 'image:0',
          originalUrl: 'https://i.pinimg.com/originals/x.png',
          mime: 'image/png',
          ext: 'png',
        },
      ],
    });
    h.qm.enqueue([makePinSummary('403')]);
    await h.qm.whenIdle();
    expect(h.qm.getSnapshot().items[0]?.errorCode).toBe('INVALID_MEDIA_BYTES');
    expect(h.getBytes.mock.calls.length).toBe(getBytesBefore);
  });

  it('bounds fetchConcurrency (1..3), serializes saves, paces from dispatch start, and honors saveDelayMs: 0', async () => {
    let activeResolves = 0;
    let maxResolves = 0;
    let activeSaves = 0;
    let maxSaves = 0;
    const saveStarts: number[] = [];
    const h = makeHarness({ config: { fetchConcurrency: 2, saveDelayMs: 200 } });

    h.resolvePin.mockImplementation(async (summary) => {
      activeResolves += 1;
      maxResolves = Math.max(maxResolves, activeResolves);
      await Promise.resolve();
      activeResolves -= 1;
      return {
        pinId: summary.pinId,
        pinIdKind: 'numeric',
        pinType: 'image',
        sourceLabel: 'Home',
        assets: [makeImageAsset(makePngBytes(Number(summary.pinId)))],
      };
    });

    h.save.mockImplementation(async (req) => {
      activeSaves += 1;
      maxSaves = Math.max(maxSaves, activeSaves);
      saveStarts.push(h.sleeps.reduce((s, n) => s + n, 0));
      await Promise.resolve();
      activeSaves -= 1;
      return { via: 'gm_download', actualFilename: req.filename, subfolderFlattened: false };
    });

    h.qm.enqueue([
      makePinSummary('1'),
      makePinSummary('2'),
      makePinSummary('3'),
      makePinSummary('4'),
    ]);
    await h.qm.whenIdle();

    expect(maxResolves).toBeLessThanOrEqual(2);
    expect(maxSaves).toBe(1);
    expect(saveStarts).toEqual([0, 200, 400, 600]);
    expect(h.sleeps).toEqual([200, 200, 200]);

    // Explicit saveDelayMs: 0 -> zero sleeps
    h.sleeps.length = 0;
    h.qm.enqueue([makePinSummary('5'), makePinSummary('6')], { saveDelayMs: 0 });
    await h.qm.whenIdle();
    expect(h.sleeps).toEqual([]);
  });

  it('commits sequential dedup per slide immediately (partial durability) and protects shared asset.bytes', async () => {
    const h = makeHarness();
    const sharedBytes = makePngBytes(7);
    const snapshot = sharedBytes.slice();

    h.resolvePin.mockResolvedValueOnce({
      pinId: '500',
      pinIdKind: 'numeric',
      pinType: 'carousel',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(sharedBytes, { mediaIndex: 0, totalMedia: 2, mediaKey: 'carousel:0' }),
        makeImageAsset(sharedBytes, { mediaIndex: 1, totalMedia: 2, mediaKey: 'carousel:1' }),
      ],
    });

    h.save
      .mockImplementationOnce(async (req) => ({
        via: 'gm_download',
        actualFilename: req.filename,
        subfolderFlattened: false,
      }))
      .mockImplementationOnce(async () => {
        // Slide 0 MUST already be persisted as partial before slide 1 finishes.
        expect(h.dedupStore.getStatus('500')).toBe('partial');
        expect(h.dedupStore.getRecord('500')?.savedMediaKeys).toEqual(['carousel:0']);
        throw new SaverError('DOWNLOAD_NOT_WHITELISTED', 'blocked ext');
      });

    h.qm.enqueue([makePinSummary('500')], { outputFormat: 'jpg' });
    await h.qm.whenIdle();

    expect(sharedBytes).toEqual(snapshot);
    expect(h.dedupStore.getStatus('500')).toBe('partial');
    expect(h.qm.getSnapshot().items[1]?.errorCode).toBe('DOWNLOAD_NOT_WHITELISTED');
  });

  it('integrates real createZipBundler end-to-end, commits dedup only after ZIP save, deduplicates case-insensitively, and sanitizes zipFilename', async () => {
    const zipWarn = vi.fn();
    const zipSaved = vi.fn();

    const h2 = makeHarness({
      config: { deliveryMode: 'zip', zipMemoryWarnBytes: 20 },
      onZipMemoryWarning: zipWarn,
      onZipSaved: zipSaved,
    });

    const saveDeferred = makeDeferred<DownloadResult>();
    let capturedBlob: Blob | undefined;
    h2.save.mockImplementationOnce(async (req) => {
      h2.saveRequests.push(req);
      capturedBlob = req.blob;
      // Dedup must NOT be committed until ZIP download resolves.
      expect(h2.dedupStore.getStatus('1')).toBe('none');
      expect(h2.dedupStore.getStatus('2')).toBe('none');
      return saveDeferred.promise;
    });

    h2.resolvePin
      .mockResolvedValueOnce({
        pinId: '1',
        pinIdKind: 'numeric',
        pinType: 'image',
        title: 'Same',
        boardName: 'Board',
        sourceLabel: 'Home',
        assets: [makeImageAsset(makePngBytes(1))],
      })
      .mockResolvedValueOnce({
        pinId: '2',
        pinIdKind: 'numeric',
        pinType: 'image',
        title: 'same',
        boardName: 'board',
        sourceLabel: 'Home',
        assets: [makeImageAsset(makePngBytes(2))],
      });

    h2.qm.enqueue([makePinSummary('1'), makePinSummary('2')], {
      filenameTemplate: '{board}/{title}',
      contextLabel: '../../bad:name*CON/test',
    });

    // Wait until save() is called and holding saveDeferred
    await vi.waitFor(() => {
      expect(h2.save).toHaveBeenCalledTimes(1);
    });
    expect(zipWarn).toHaveBeenCalledTimes(1);
    expect(h2.qm.getSnapshot().zipMemoryWarning).toBeDefined();

    const zipReq = h2.saveRequests[0]!;
    expect(zipReq.filename).toMatch(/\.zip$/);
    expect(zipReq.filename).not.toMatch(/[\\/]/);
    expect(zipReq.filename).not.toContain('..');
    expect(zipReq.mime).toBe('application/zip');
    expect(capturedBlob).toBeDefined();

    const unpacked = unzipSync(new Uint8Array(await capturedBlob!.arrayBuffer()));
    expect(Object.keys(unpacked).sort()).toEqual(['Board/Same.png', 'board/same (2).png'].sort());
    expect(unpacked['Board/Same.png']).toEqual(makePngBytes(1));
    expect(unpacked['board/same (2).png']).toEqual(makePngBytes(2));

    saveDeferred.resolve({
      via: 'gm_download',
      actualFilename: zipReq.filename,
      subfolderFlattened: false,
    });
    await h2.qm.whenIdle();

    expect(h2.dedupStore.getStatus('1')).toBe('complete');
    expect(h2.dedupStore.getStatus('2')).toBe('complete');
    expect(h2.qm.getSnapshot().lastZip?.status).toBe('saved');
    expect(zipSaved).toHaveBeenCalledTimes(1);
  });

  it('suppresses empty ZIP, keeps partial ZIP pins partial, and handles finalize/download failure without marking dedup', async () => {
    const onZipEmpty = vi.fn();
    const h = makeHarness({ config: { deliveryMode: 'zip' }, onZipEmpty });

    // Empty ZIP: all items HLS
    h.resolvePin.mockResolvedValueOnce({
      pinId: '1',
      pinIdKind: 'numeric',
      pinType: 'video',
      sourceLabel: 'Home',
      assets: [makeVideoAsset({ streamType: 'hls', mime: 'application/x-mpegurl' })],
    });
    h.qm.enqueue([makePinSummary('1')]);
    await h.qm.whenIdle();
    expect(onZipEmpty).toHaveBeenCalledTimes(1);
    expect(h.save).not.toHaveBeenCalled();
    expect(h.qm.getSnapshot().lastZip?.status).toBe('empty');

    // Partial ZIP pin + download failure -> ZERO dedup writes
    const failDownload = makeHarness({ config: { deliveryMode: 'zip' } });
    failDownload.resolvePin.mockResolvedValueOnce({
      pinId: '2',
      pinIdKind: 'numeric',
      pinType: 'carousel',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(makePngBytes(1), { mediaIndex: 0, totalMedia: 2, mediaKey: 'carousel:0' }),
      ],
      slotErrors: [
        {
          mediaIndex: 1,
          totalMedia: 2,
          mediaKey: 'carousel:1',
          kind: 'image',
          code: 'ORIGINAL_NOT_FOUND',
          message: 'gone',
          attempts: [],
        },
      ],
    });
    failDownload.save.mockRejectedValueOnce(new SaverError('DOWNLOAD_FAILED', 'disk full'));
    failDownload.qm.enqueue([makePinSummary('2')]);
    await failDownload.qm.whenIdle();
    expect(failDownload.qm.getSnapshot().lastZip?.status).toBe('failed');
    expect(failDownload.dedupStore.getStatus('2')).toBe('none');
    expect(failDownload.qm.getSnapshot().items[0]?.status).toBe('failed');

    // Partial ZIP pin succeeding -> remains 'partial' (1/2)
    const partialOk = makeHarness({ config: { deliveryMode: 'zip' } });
    partialOk.resolvePin.mockResolvedValueOnce({
      pinId: '3',
      pinIdKind: 'numeric',
      pinType: 'carousel',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(makePngBytes(1), { mediaIndex: 0, totalMedia: 2, mediaKey: 'carousel:0' }),
      ],
      slotErrors: [
        {
          mediaIndex: 1,
          totalMedia: 2,
          mediaKey: 'carousel:1',
          kind: 'image',
          code: 'ORIGINAL_NOT_FOUND',
          message: 'gone',
          attempts: [],
        },
      ],
    });
    partialOk.qm.enqueue([makePinSummary('3')]);
    await partialOk.qm.whenIdle();
    expect(partialOk.dedupStore.getStatus('3')).toBe('partial');
  });

  it('supports pause/resume, cancel + fresh re-enqueue (even with late-resolving zombie promises), and ZIP abort', async () => {
    const h = makeHarness();
    h.qm.pause();
    h.qm.enqueue([makePinSummary('1')]);
    expect(h.qm.getSnapshot().isPaused).toBe(true);
    expect(h.qm.getSnapshot().items[0]?.status).toBe('pending');
    expect(h.resolvePin).not.toHaveBeenCalled();

    h.qm.resume();
    await h.qm.whenIdle();
    expect(h.qm.getSnapshot().items[0]?.status).toBe('saved');

    // Cancel while resolvePin ignores AbortSignal; subsequent enqueue completes cleanly
    const zombie = makeDeferred<ResolvedPinWithErrors>();
    h.resolvePin.mockReturnValueOnce(zombie.promise);
    h.qm.enqueue([makePinSummary('2')]);
    await vi.waitFor(() => expect(h.resolvePin).toHaveBeenCalledTimes(2));
    h.qm.cancel();
    expect(h.qm.getSnapshot().isCancelled).toBe(true);
    expect(h.qm.getSnapshot().items[1]?.status).toBe('cancelled');

    h.qm.enqueue([makePinSummary('3')]);
    await h.qm.whenIdle();
    expect(h.qm.getSnapshot().isCancelled).toBe(false);
    expect(h.qm.getSnapshot().items[2]?.status).toBe('saved');

    // Resolving zombie late must NOT overwrite cancelled item or save
    zombie.resolve({
      pinId: '2',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [makeImageAsset(makePngBytes(2))],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.qm.getSnapshot().items[1]?.status).toBe('cancelled');
    expect(h.dedupStore.getStatus('2')).toBe('none');

    // ZIP cancel during finalize skips download & calls bundler.abort()
    const finDeferred = makeDeferred<Blob>();
    const abortSpy = vi.fn();
    const fakeBundler: ZipBundlerLike = {
      add: () => 'a.png',
      finalize: () => finDeferred.promise,
      abort: abortSpy,
      sizeBytes: 16,
      entryCount: 1,
    };
    const hz = makeHarness({
      config: { deliveryMode: 'zip' },
      createZipBundler: () => fakeBundler,
    });
    hz.qm.enqueue([makePinSummary('9')]);
    await vi.waitFor(() => expect(hz.qm.getSnapshot().lastZip?.status).toBe('packing'));
    hz.qm.cancel();
    finDeferred.resolve(new Blob([new Uint8Array([1, 2, 3])], { type: 'application/zip' }));
    await hz.qm.whenIdle();
    expect(abortSpy).toHaveBeenCalled();
    expect(hz.save).not.toHaveBeenCalled();
    expect(hz.dedupStore.getStatus('9')).toBe('none');
    expect(hz.qm.getSnapshot().lastZip?.status).toBe('cancelled');
  });

  it('commits dedup if sequential save resolved on disk while cancel raced', async () => {
    const saveDeferred = makeDeferred<DownloadResult>();
    const h = makeHarness();
    h.save.mockReturnValueOnce(saveDeferred.promise);

    h.qm.enqueue([makePinSummary('77')]);
    await vi.waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    h.qm.cancel();
    saveDeferred.resolve({
      via: 'gm_download',
      actualFilename: 'BoardA_Pin 77_77.png',
      subfolderFlattened: false,
    });
    await h.qm.whenIdle();
    expect(h.dedupStore.getStatus('77')).toBe('complete');
    expect(h.qm.getSnapshot().items[0]?.status).toBe('saved');
  });

  it('groups retryFailed() slots per pin, skips saved slides, handles vanished slots, ignores hls_only/cancelled, and clearFinished() cleans idle ZIP state', async () => {
    const h = makeHarness();
    h.dedupStore.markMediaSaved('800', 3, 'carousel:0', 'carousel');

    h.resolvePin.mockResolvedValueOnce({
      pinId: '800',
      pinIdKind: 'numeric',
      pinType: 'carousel',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(makePngBytes(1), { mediaIndex: 0, totalMedia: 3, mediaKey: 'carousel:0' }),
      ],
      slotErrors: [
        {
          mediaIndex: 1,
          totalMedia: 3,
          mediaKey: 'carousel:1',
          kind: 'image',
          code: 'ORIGINAL_NOT_FOUND',
          message: 'fail 1',
          attempts: [],
        },
        {
          mediaIndex: 2,
          totalMedia: 3,
          mediaKey: 'carousel:2',
          kind: 'image',
          code: 'ORIGINAL_NOT_FOUND',
          message: 'fail 2',
          attempts: [],
        },
      ],
    });
    h.resolvePin.mockResolvedValueOnce({
      pinId: '801',
      pinIdKind: 'numeric',
      pinType: 'video',
      sourceLabel: 'Home',
      assets: [makeVideoAsset({ streamType: 'hls', mime: 'application/x-mpegurl' })],
    });

    h.qm.enqueue([makePinSummary('800'), makePinSummary('801')]);
    await h.qm.whenIdle();
    expect(h.dedupStore.getStatus('800')).toBe('partial');

    // Retry: both failed slots of pin 800 grouped into ONE resolvePin call; HLS pin 801 NOT retried
    h.resolvePin.mockClear();
    h.save.mockClear();
    h.resolvePin.mockResolvedValueOnce({
      pinId: '800',
      pinIdKind: 'numeric',
      pinType: 'carousel',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(makePngBytes(1), { mediaIndex: 0, totalMedia: 3, mediaKey: 'carousel:0' }),
        makeImageAsset(makePngBytes(2), { mediaIndex: 1, totalMedia: 3, mediaKey: 'carousel:1' }),
        makeImageAsset(makePngBytes(3), { mediaIndex: 2, totalMedia: 3, mediaKey: 'carousel:2' }),
      ],
    });

    const retriedCount = h.qm.retryFailed();
    expect(retriedCount).toBe(1);
    await h.qm.whenIdle();

    expect(h.resolvePin).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(2);
    expect(h.dedupStore.getStatus('800')).toBe('complete');

    // Vanished target slot fails cleanly with ORIGINAL_NOT_FOUND instead of sticking in resolving
    const hVanish = makeHarness();
    hVanish.resolvePin.mockResolvedValueOnce({
      pinId: '900',
      pinIdKind: 'numeric',
      pinType: 'carousel',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(makePngBytes(1), { mediaIndex: 0, totalMedia: 2, mediaKey: 'carousel:0' }),
      ],
      slotErrors: [
        {
          mediaIndex: 1,
          totalMedia: 2,
          mediaKey: 'carousel:1',
          kind: 'image',
          code: 'ORIGINAL_NOT_FOUND',
          message: 'missing',
          attempts: [],
        },
      ],
    });
    hVanish.qm.enqueue([makePinSummary('900')]);
    await hVanish.qm.whenIdle();

    hVanish.resolvePin.mockResolvedValueOnce({
      pinId: '900',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [
        makeImageAsset(makePngBytes(1), { mediaIndex: 0, totalMedia: 1, mediaKey: 'carousel:0' }),
      ],
    });
    hVanish.qm.retryFailed();
    await hVanish.qm.whenIdle();
    const vanishedItem = hVanish.qm.getSnapshot().items.find((i) => i.status === 'failed');
    expect(vanishedItem?.errorCode).toBe('ORIGINAL_NOT_FOUND');

    // clearFinished removes all terminal items and clears idle ZIP metadata
    const hz = makeHarness({ config: { deliveryMode: 'zip', zipMemoryWarnBytes: 1 } });
    hz.qm.enqueue([makePinSummary('1')]);
    await hz.qm.whenIdle();
    expect(hz.qm.getSnapshot().lastZip).toBeDefined();
    expect(hz.qm.getSnapshot().zipMemoryWarning).toBeDefined();
    expect(hz.qm.clearFinished()).toBe(1);
    expect(hz.qm.getSnapshot().counts.total).toBe(0);
    expect(hz.qm.getSnapshot().lastZip).toBeUndefined();
    expect(hz.qm.getSnapshot().zipMemoryWarning).toBeUndefined();
  });

  it('runs consecutive FIFO batches without cross-batch usedZipPaths leakage', async () => {
    const h = makeHarness();
    h.resolvePin.mockImplementation(async (summary) => ({
      pinId: summary.pinId,
      pinIdKind: 'numeric',
      pinType: 'image',
      title: 'Shared',
      boardName: 'B',
      sourceLabel: 'Home',
      assets: [makeImageAsset(makePngBytes(Number(summary.pinId)))],
    }));

    const zipBlobs: Blob[] = [];
    h.save.mockImplementation(async (req) => {
      if (req.blob) {
        zipBlobs.push(req.blob);
      }
      return { via: 'gm_download', actualFilename: req.filename, subfolderFlattened: false };
    });

    h.qm.enqueue([makePinSummary('1')], { deliveryMode: 'zip', skipSaved: false });
    h.qm.enqueue([makePinSummary('2')], { deliveryMode: 'zip', skipSaved: false });
    await h.qm.whenIdle();

    expect(zipBlobs).toHaveLength(2);
    const z1 = unzipSync(new Uint8Array(await zipBlobs[0]!.arrayBuffer()));
    const z2 = unzipSync(new Uint8Array(await zipBlobs[1]!.arrayBuffer()));
    expect(Object.keys(z1)).toEqual(['B_Shared_1.png']);
    expect(Object.keys(z2)).toEqual(['B_Shared_2.png']);
  });

  it('sniffs single text/plain responses for #EXTM3U HLS while still rejecting non-HLS text/plain and comma-mixed error types', async () => {
    const h = makeHarness();
    const cases: Array<{
      label: string;
      resp: HttpResponse<Uint8Array>;
      expectedStatus: 'failed' | 'hls_only';
      expectedCode: SaverError['code'];
    }> = [
      {
        label: 'text/plain; charset=utf-8 with #EXTM3U',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/videos/playlist.m3u8',
          headers: nullProtoHeaders({ 'content-type': 'text/plain; charset=utf-8' }),
          body: asciiBytes('#EXTM3U\n#EXT-X-VERSION:3\n'),
        },
        expectedStatus: 'hls_only',
        expectedCode: 'HLS_ONLY_VIDEO',
      },
      {
        label: 'text/plain; charset=utf-8 with Not Found',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/videos/missing.mp4',
          headers: nullProtoHeaders({ 'content-type': 'text/plain; charset=utf-8' }),
          body: asciiBytes('Not Found'),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
      {
        label: 'text/plain; charset=utf-8 with MP4 bytes',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/videos/wrongct.mp4',
          headers: nullProtoHeaders({ 'content-type': 'text/plain; charset=utf-8' }),
          body: makeMp4Bytes(),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
      {
        label: 'comma-mixed video/mp4, text/html with #EXTM3U',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/videos/mixed.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4, text/html' }),
          body: asciiBytes('#EXTM3U\n'),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
      {
        label: 'comma-mixed video/mp4, text/plain with #EXTM3U',
        resp: {
          ok: true,
          status: 200,
          url: 'https://v1.pinimg.com/videos/mixed-plain.mp4',
          headers: nullProtoHeaders({ 'content-type': 'video/mp4, text/plain' }),
          body: asciiBytes('#EXTM3U\n'),
        },
        expectedStatus: 'failed',
        expectedCode: 'INVALID_MEDIA_BYTES',
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i]!;
      const pinId = String(600 + i);
      h.qm.clearFinished();
      h.resolvePin.mockResolvedValueOnce({
        pinId,
        pinIdKind: 'numeric',
        pinType: 'video',
        sourceLabel: 'Home',
        assets: [makeVideoAsset()],
      });
      h.getBytes.mockResolvedValueOnce(tc.resp);
      h.qm.enqueue([makePinSummary(pinId)]);
      await h.qm.whenIdle();

      const item = h.qm.getSnapshot().items[0]!;
      expect(item.status, tc.label).toBe(tc.expectedStatus);
      expect(item.errorCode, tc.label).toBe(tc.expectedCode);
      if (tc.expectedStatus === 'hls_only') {
        expect(item.hlsUrl, tc.label).toBe(tc.resp.url);
      }
      expect(h.save, tc.label).not.toHaveBeenCalled();
      expect(h.dedupStore.getStatus(pinId), tc.label).toBe('none');
    }
  });

  it('transitions sequential and ZIP items to saved even if dedupStore throws after download succeeds', async () => {
    const throwingSeqStore = createDedupStore(makeMemoryStorage());
    throwingSeqStore.markMediaSaved = vi.fn(() => {
      throw new Error('storage quota exceeded');
    });
    const hSeq = makeHarness({ dedupStore: throwingSeqStore });
    hSeq.qm.enqueue([makePinSummary('701')]);
    await hSeq.qm.whenIdle();

    const seqSnap = hSeq.qm.getSnapshot();
    expect(seqSnap.items[0]?.status).toBe('saved');
    expect(seqSnap.items[0]?.progress).toBe(1);
    expect(seqSnap.counts.active).toBe(0);
    expect(seqSnap.isRunning).toBe(false);
    expect(hSeq.qm.clearFinished()).toBe(1);

    const throwingZipStore = createDedupStore(makeMemoryStorage());
    const origMarkPinComplete = throwingZipStore.markPinComplete.bind(throwingZipStore);
    throwingZipStore.markPinComplete = vi.fn((pinId, totalMedia, keys, pinType) => {
      if (pinId === '702') {
        throw new Error('zip dedup write failed');
      }
      return origMarkPinComplete(pinId, totalMedia, keys, pinType);
    });
    const onZipSaved = vi.fn();
    const hZip = makeHarness({
      config: { deliveryMode: 'zip' },
      dedupStore: throwingZipStore,
      onZipSaved,
    });
    hZip.qm.enqueue([makePinSummary('702'), makePinSummary('703')]);
    await hZip.qm.whenIdle();

    const zipSnap = hZip.qm.getSnapshot();
    expect(zipSnap.items.map((it) => it.status)).toEqual(['saved', 'saved']);
    expect(zipSnap.lastZip?.status).toBe('saved');
    expect(onZipSaved).toHaveBeenCalledTimes(1);
    expect(zipSnap.counts.active).toBe(0);
    expect(zipSnap.isRunning).toBe(false);
    expect(throwingZipStore.getStatus('703')).toBe('complete');
  });

  it('reports accurate entryCount/sizeBytes on onZipMemoryWarning, clamps colliding 180B ZIP stems, honors returned add() path, and guards cancel during async add()', async () => {
    let observedWarnZip: { entryCount: number; sizeBytes: number } | undefined;
    const hWarn = makeHarness({
      config: { deliveryMode: 'zip', zipMemoryWarnBytes: 1 },
      onZipMemoryWarning: () => {
        const snap = hWarn.qm.getSnapshot();
        observedWarnZip = {
          entryCount: snap.lastZip?.entryCount ?? -1,
          sizeBytes: snap.lastZip?.sizeBytes ?? -1,
        };
      },
    });
    const longTitle = '图'.repeat(60); // 180 UTF-8 bytes
    hWarn.resolvePin
      .mockResolvedValueOnce({
        pinId: '810',
        pinIdKind: 'numeric',
        pinType: 'image',
        title: longTitle,
        sourceLabel: 'Home',
        assets: [makeImageAsset(makePngBytes(1))],
      })
      .mockResolvedValueOnce({
        pinId: '811',
        pinIdKind: 'numeric',
        pinType: 'image',
        title: longTitle,
        sourceLabel: 'Home',
        assets: [makeImageAsset(makePngBytes(2))],
      });

    let capturedBlob: Blob | undefined;
    hWarn.save.mockImplementationOnce(async (req) => {
      capturedBlob = req.blob;
      return { via: 'gm_download', actualFilename: req.filename, subfolderFlattened: false };
    });

    hWarn.qm.enqueue([makePinSummary('810'), makePinSummary('811')], {
      filenameTemplate: '{title}',
    });
    await hWarn.qm.whenIdle();

    expect(observedWarnZip).toBeDefined();
    expect(observedWarnZip!.entryCount).toBeGreaterThanOrEqual(1);
    expect(observedWarnZip!.sizeBytes).toBeGreaterThan(0);

    const unpacked = unzipSync(new Uint8Array(await capturedBlob!.arrayBuffer()));
    const names = Object.keys(unpacked);
    expect(names).toHaveLength(2);
    for (const name of names) {
      const stem = name.replace(/\.png$/, '');
      expect(new TextEncoder().encode(stem).byteLength).toBeLessThanOrEqual(180);
    }

    // Custom bundler returning renamed path
    const hRename = makeHarness({
      config: { deliveryMode: 'zip' },
      createZipBundler: () => ({
        add: () => 'renamed/custom.png',
        finalize: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'application/zip' }),
        sizeBytes: 16,
        entryCount: 1,
      }),
    });
    hRename.qm.enqueue([makePinSummary('812')]);
    await hRename.qm.whenIdle();
    expect(hRename.qm.getSnapshot().items[0]?.filename).toBe('renamed/custom.png');

    // Cancel during pending async bundler.add() transitions cleanly to cancelled
    const addDeferred = makeDeferred<string>();
    const addSpy = vi.fn(() => addDeferred.promise);
    const hCancelAdd = makeHarness({
      config: { deliveryMode: 'zip' },
      createZipBundler: () => ({
        add: addSpy,
        finalize: async () => new Blob([new Uint8Array([1])], { type: 'application/zip' }),
        abort: vi.fn(),
        sizeBytes: 16,
        entryCount: 1,
      }),
    });
    hCancelAdd.qm.enqueue([makePinSummary('813')]);
    await vi.waitFor(() => {
      expect(addSpy).toHaveBeenCalledTimes(1);
    });
    hCancelAdd.qm.cancel();
    addDeferred.resolve('late.png');
    await hCancelAdd.qm.whenIdle();
    expect(hCancelAdd.qm.getSnapshot().items[0]?.status).toBe('cancelled');
    expect(hCancelAdd.save).not.toHaveBeenCalled();
  });

  it('preserves active batch deliveryMode and outputFormat across overlapping enqueue(), retryFailed(), and paused FIFO batches (G2-03)', async () => {
    const b1Deferred = makeDeferred<ResolvedPinWithErrors>();
    const h = makeHarness({ config: { deliveryMode: 'zip', outputFormat: 'png' } });
    h.resolvePin.mockImplementationOnce(() => b1Deferred.promise);
    h.resolvePin.mockResolvedValueOnce({
      pinId: '2',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [makeImageAsset(makePngBytes(2))],
    });

    h.qm.enqueue([makePinSummary('1')], { deliveryMode: 'zip', outputFormat: 'png' });
    await vi.waitFor(() => expect(h.resolvePin).toHaveBeenCalledTimes(1));
    expect(h.qm.getSnapshot().deliveryMode).toBe('zip');
    expect(h.qm.getSnapshot().outputFormat).toBe('png');

    // Enqueue overlapping sequential/jpg batch while Batch 1 (zip/png) is still active
    h.qm.enqueue([makePinSummary('2')], { deliveryMode: 'sequential', outputFormat: 'jpg' });
    expect(h.qm.getSnapshot().deliveryMode).toBe('zip');
    expect(h.qm.getSnapshot().outputFormat).toBe('png');

    b1Deferred.resolve({
      pinId: '1',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [makeImageAsset(makePngBytes(1))],
    });
    await h.qm.whenIdle();
    expect(h.qm.getSnapshot().lastZip?.status).toBe('saved');
    expect(h.qm.getSnapshot().deliveryMode).toBe('sequential');
    expect(h.qm.getSnapshot().outputFormat).toBe('jpg');

    // Paused FIFO queue keeps Batch 1 mode/format until Batch 2 begins
    const hPaused = makeHarness({ config: { deliveryMode: 'zip', outputFormat: 'png' } });
    hPaused.qm.pause();
    hPaused.qm.enqueue([makePinSummary('10')], { deliveryMode: 'zip', outputFormat: 'png' });
    hPaused.qm.enqueue([makePinSummary('11')], { deliveryMode: 'sequential', outputFormat: 'jpg' });
    expect(hPaused.qm.getSnapshot().deliveryMode).toBe('zip');
    expect(hPaused.qm.getSnapshot().outputFormat).toBe('png');

    // retryFailed() while an active ZIP batch runs must not flip deliveryMode prematurely
    let liveMode: 'zip' | 'sequential' = 'sequential';
    const slowZip = makeDeferred<ResolvedPinWithErrors>();
    const hRetry = makeHarness({
      config: { deliveryMode: 'sequential', outputFormat: 'original' },
    });
    const qmRetry = createQueueManager({
      getConfig: () => ({
        ...DEFAULT_CONFIG,
        deliveryMode: liveMode,
        outputFormat: 'original',
        saveDelayMs: 0,
      }),
      mediaResolver: { resolvePin: hRetry.resolvePin },
      http: { getText: vi.fn(), getBytes: hRetry.getBytes, head: vi.fn() },
      dedupStore: hRetry.dedupStore,
      transcoderAdapter: hRetry.transcoderAdapter,
      downloader: { save: hRetry.save },
      createZipBundler: () => createZipBundler(),
    });
    hRetry.resolvePin.mockRejectedValueOnce(new SaverError('ORIGINAL_NOT_FOUND', 'missing'));
    qmRetry.enqueue([makePinSummary('20')], { deliveryMode: 'sequential' });
    await qmRetry.whenIdle();
    liveMode = 'zip';
    hRetry.resolvePin.mockReturnValueOnce(slowZip.promise);
    qmRetry.enqueue([makePinSummary('21')], { deliveryMode: 'zip' });
    await vi.waitFor(() => expect(qmRetry.getSnapshot().deliveryMode).toBe('zip'));
    liveMode = 'sequential';
    qmRetry.retryFailed();
    expect(qmRetry.getSnapshot().deliveryMode).toBe('zip');
    slowZip.resolve({
      pinId: '21',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [makeImageAsset(makePngBytes(21))],
    });
    hRetry.resolvePin.mockResolvedValueOnce({
      pinId: '20',
      pinIdKind: 'numeric',
      pinType: 'image',
      sourceLabel: 'Home',
      assets: [makeImageAsset(makePngBytes(20))],
    });
    await qmRetry.whenIdle();
  });
});

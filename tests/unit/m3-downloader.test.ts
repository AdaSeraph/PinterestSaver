import { describe, expect, it, vi } from 'vitest';
import { SaverError } from '../../src/core/types';
import {
  type AnchorElementLike,
  DEFAULT_REVOKE_DELAY_MS,
  DEFAULT_SAVE_DELAY_MS,
  type DownloadDocumentLike,
  type GmDownloadOptions,
  createDownloader,
  createSavePacer,
} from '../../src/media/downloader';

interface ScheduledTimer {
  id: number;
  ms: number;
  cb: () => void;
  cleared: boolean;
}

function createFakeTimers() {
  let nextId = 1;
  const timers: ScheduledTimer[] = [];
  return {
    timers,
    setTimeoutFn: (cb: () => void, ms: number): unknown => {
      const entry: ScheduledTimer = { id: nextId++, ms, cb, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimeoutFn: (handle: unknown): void => {
      const entry = handle as ScheduledTimer | undefined;
      if (entry) {
        entry.cleared = true;
      }
    },
    flushAll(): void {
      for (const t of timers) {
        if (!t.cleared) {
          t.cleared = true;
          t.cb();
        }
      }
    },
  };
}

interface FakeAnchor extends AnchorElementLike {
  removed: boolean;
  clicked: boolean;
  removeChildCalled: boolean;
}

function createFakeDoc(options?: {
  nullBody?: boolean;
  omitRemove?: boolean;
  clickThrows?: boolean;
}) {
  const anchors: FakeAnchor[] = [];
  const doc: DownloadDocumentLike<FakeAnchor> = {
    body: options?.nullBody
      ? null
      : {
          appendChild: vi.fn((child: FakeAnchor) => {
            anchors.push(child);
            return child;
          }),
          removeChild: vi.fn((child: FakeAnchor) => {
            child.removeChildCalled = true;
            child.removed = true;
            return child;
          }),
        },
    createElement: () => {
      const anchor: FakeAnchor = {
        href: '',
        download: '',
        rel: '',
        style: { display: '' },
        removed: false,
        clicked: false,
        removeChildCalled: false,
        click: () => {
          anchor.clicked = true;
          if (options?.clickThrows) {
            throw new Error('click blocked');
          }
        },
      };
      if (!options?.omitRemove) {
        anchor.remove = () => {
          anchor.removed = true;
        };
      }
      return anchor;
    },
  };
  return { doc, anchors };
}

async function expectSaverErrorCode(
  promise: Promise<unknown>,
  code: SaverError['code'],
): Promise<SaverError> {
  try {
    await promise;
    throw new Error(`Expected SaverError(${code}) but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(SaverError);
    expect((err as SaverError).code).toBe(code);
    return err as SaverError;
  }
}

describe('createSavePacer', () => {
  it('enforces default 200ms spacing, honors elapsed time, clamps backward clock jumps, and supports explicit 0', async () => {
    expect(DEFAULT_SAVE_DELAY_MS).toBe(200);
    expect(DEFAULT_REVOKE_DELAY_MS).toBe(5000);

    let now = 1000;
    const sleeps: number[] = [];
    const pacer = createSavePacer(undefined, {
      nowFn: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await pacer.wait(); // t=1000, no sleep
    await pacer.wait(); // sleeps 200 -> t=1200
    now += 50; // t=1250
    await pacer.wait(); // sleeps 150 -> t=1400
    now += 500; // t=1900
    await pacer.wait(); // elapsed 500 >= 200, no sleep
    now = 1800; // backward NTP jump
    await pacer.wait(); // clamps elapsed to 0, sleeps 200 -> t=2000

    expect(sleeps).toEqual([200, 150, 200]);

    const zeroSleeps: number[] = [];
    const zeroPacer = createSavePacer(0, {
      nowFn: () => 0,
      sleep: async (ms) => {
        zeroSleeps.push(ms);
      },
    });
    await zeroPacer.wait();
    await zeroPacer.wait();
    await zeroPacer.wait();
    expect(zeroSleeps).toEqual([]);
  });

  it('serializes concurrent wait() callers strictly and ignores aborted waiters for lastDispatchAt', async () => {
    let now = 0;
    const dispatches: number[] = [];
    const pacer = createSavePacer(200, {
      nowFn: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    await Promise.all([
      pacer.wait().then(() => dispatches.push(now)),
      pacer.wait().then(() => dispatches.push(now)),
      pacer.wait().then(() => dispatches.push(now)),
    ]);
    expect(dispatches).toEqual([0, 200, 400]);

    const ac = new AbortController();
    let t = 0;
    const timers = createFakeTimers();
    const p2 = createSavePacer(200, {
      nowFn: () => t,
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          const handle = timers.setTimeoutFn(() => resolve(), ms);
          signal?.addEventListener(
            'abort',
            () => {
              timers.clearTimeoutFn(handle);
              reject(new SaverError('ABORTED', 'aborted'));
            },
            { once: true },
          );
        }),
    });

    await p2.wait(); // sets lastDispatchAt = 0
    const abortedWait = p2.wait(ac.signal);
    await vi.waitFor(() => {
      expect(timers.timers).toHaveLength(1);
    });
    ac.abort();
    await expectSaverErrorCode(abortedWait, 'ABORTED');
    expect(timers.timers[0]?.cleared).toBe(true);

    t = 250;
    const sleeps: number[] = [];
    const p3 = createSavePacer(200, {
      nowFn: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await p3.wait();
    expect(sleeps).toEqual([]);
  });
});

describe('createDownloader', () => {
  it('saves via GM_download primary path with object URL, uniquify, no headers, and delayed revoke', async () => {
    const timers = createFakeTimers();
    const capturedOpts: GmDownloadOptions[] = [];
    const blobContents: Uint8Array[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      void blob.arrayBuffer().then((buf) => blobContents.push(new Uint8Array(buf)));
      return 'blob:dl-1';
    });
    const revokeObjectURL = vi.fn();

    const dl = createDownloader({
      downloadMode: 'browser',
      createObjectURL,
      revokeObjectURL,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        capturedOpts.push(opts);
        queueMicrotask(() => opts.onload?.());
      },
    });

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const res = await dl.save({
      bytes,
      mime: 'image/png',
      filename: 'Board/Title.png',
    });
    bytes[0] = 99;

    expect(res).toEqual({
      via: 'gm_download',
      actualFilename: 'Board/Title.png',
      subfolderFlattened: false,
    });
    expect(capturedOpts).toHaveLength(1);
    const opt = capturedOpts[0]!;
    expect(opt.url).toBe('blob:dl-1');
    expect(opt.saveAs).toBe(false);
    expect(opt.conflictAction).toBe('uniquify');
    expect('headers' in opt).toBe(false);

    // Not revoked synchronously; scheduled with default 5000ms delay.
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(timers.timers).toHaveLength(1);
    expect(timers.timers[0]?.ms).toBe(DEFAULT_REVOKE_DELAY_MS);
    timers.flushAll();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:dl-1');
    expect(blobContents[0]).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it('prefers req.blob over req.bytes/req.url and accepts empty Uint8Array(0) and empty Blob', async () => {
    const timers = createFakeTimers();
    const seenUrls: Array<string | Blob> = [];
    const seenBlobs: Blob[] = [];
    const dl = createDownloader({
      downloadMode: 'browser',
      saveDelayMs: 0,
      createObjectURL: (blob) => {
        seenBlobs.push(blob);
        return `blob:u-${seenBlobs.length}`;
      },
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      gmDownload: (opts) => {
        seenUrls.push(opts.url);
        opts.onload?.();
      },
    });

    const explicitBlob = new Blob([new Uint8Array([7, 8])], { type: 'image/jpeg' });
    await dl.save({
      blob: explicitBlob,
      bytes: new Uint8Array([1]),
      url: 'https://i.pinimg.com/originals/a.jpg',
      mime: 'image/jpeg',
      filename: 'a.jpg',
      saveAs: true,
    });
    expect(seenBlobs[0]).toBe(explicitBlob);

    await dl.save({
      bytes: new Uint8Array(0),
      mime: 'application/octet-stream',
      filename: 'empty.bin',
    });
    expect(seenBlobs[1]?.size).toBe(0);

    await dl.save({
      blob: new Blob([]),
      mime: 'application/octet-stream',
      filename: 'empty2.bin',
    });
    expect(seenBlobs[2]?.size).toBe(0);
    expect(seenUrls).toHaveLength(3);
  });

  it('flattens subfolders accurately across downloadMode and fallback paths', async () => {
    const timers = createFakeTimers();
    const { doc, anchors } = createFakeDoc();

    const modeCases: Array<{
      mode: 'browser' | 'native' | 'disabled' | undefined;
      failGm?: boolean;
      expectedVia: 'gm_download' | 'anchor_blob';
      expectedName: string;
      expectedFlattened: boolean;
    }> = [
      {
        mode: 'browser',
        expectedVia: 'gm_download',
        expectedName: 'A/B/C.jpg',
        expectedFlattened: false,
      },
      {
        mode: 'native',
        expectedVia: 'gm_download',
        expectedName: 'A_B_C.jpg',
        expectedFlattened: true,
      },
      {
        mode: undefined,
        expectedVia: 'gm_download',
        expectedName: 'A_B_C.jpg',
        expectedFlattened: true,
      },
      {
        mode: 'disabled',
        expectedVia: 'anchor_blob',
        expectedName: 'A_B_C.jpg',
        expectedFlattened: true,
      },
      {
        mode: 'browser',
        failGm: true,
        expectedVia: 'anchor_blob',
        expectedName: 'A_B_C.jpg',
        expectedFlattened: true,
      },
    ];

    for (const tc of modeCases) {
      const gmSpy = vi.fn((opts: GmDownloadOptions) => {
        if (tc.failGm) {
          opts.onerror?.({ error: 'not_supported', details: 'nope' });
        } else {
          opts.onload?.();
        }
      });
      const dl = createDownloader({
        downloadMode: tc.mode,
        document: doc,
        createObjectURL: () => 'blob:mode-test',
        revokeObjectURL: vi.fn(),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: gmSpy,
      });

      const res = await dl.save({
        bytes: new Uint8Array([1, 2]),
        mime: 'image/jpeg',
        filename: 'A/B/C.jpg',
      });
      expect(res).toEqual({
        via: tc.expectedVia,
        actualFilename: tc.expectedName,
        subfolderFlattened: tc.expectedFlattened,
      });
      if (tc.mode === 'disabled') {
        expect(gmSpy).not.toHaveBeenCalled();
      }
    }
    expect(anchors.every((a) => a.clicked && a.removed && a.rel === 'noopener')).toBe(true);
  });

  it('falls back to <a download> reusing objectUrl for all GM_download errors, timeout, sync throw, and duplicate callbacks', async () => {
    const errors = [
      'not_enabled',
      'not_whitelisted',
      'not_permitted',
      'not_supported',
      'not_succeeded',
    ];

    for (const error of errors) {
      const timers = createFakeTimers();
      const { doc } = createFakeDoc();
      const createObjectURL = vi.fn(() => 'blob:reuse-1');
      const revokeObjectURL = vi.fn();

      const dl = createDownloader({
        downloadMode: 'browser',
        document: doc,
        createObjectURL,
        revokeObjectURL,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        saveDelayMs: 0,
        revokeDelayMs: 0,
        gmDownload: (opts) => {
          opts.onerror?.({ error, details: `detail-${error}` });
          opts.onload?.(); // duplicate callback ignored
          opts.ontimeout?.();
        },
      });

      const res = await dl.save({
        bytes: new Uint8Array([5]),
        mime: 'image/png',
        filename: 'sub/x.png',
      });
      expect(res).toEqual({
        via: 'anchor_blob',
        actualFilename: 'sub_x.png',
        subfolderFlattened: true,
      });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      // Even revokeDelayMs: 0 MUST be deferred through setTimeoutFn
      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect(timers.timers[0]?.ms).toBe(0);
      timers.flushAll();
      expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    }

    for (const trigger of ['timeout', 'throw'] as const) {
      const timers = createFakeTimers();
      const { doc } = createFakeDoc();
      const dl = createDownloader({
        downloadMode: 'browser',
        document: doc,
        createObjectURL: () => 'blob:t',
        revokeObjectURL: vi.fn(),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: (opts) => {
          if (trigger === 'timeout') {
            opts.ontimeout?.();
          } else {
            throw new Error('sync boom');
          }
        },
      });
      const res = await dl.save({
        bytes: new Uint8Array([1]),
        mime: 'image/png',
        filename: 'x.png',
      });
      expect(res.via).toBe('anchor_blob');
    }
  });

  it('maps terminal errors accurately when fallback is unavailable and supports removeChild fallback', async () => {
    const timers = createFakeTimers();

    const notWhitelisted = createDownloader({
      downloadMode: 'browser',
      createObjectURL: () => 'blob:nw',
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        opts.onerror?.({ error: 'not_whitelisted', details: 'ext .avif blocked' });
      },
    });
    const err = await expectSaverErrorCode(
      notWhitelisted.save({ bytes: new Uint8Array([1]), mime: 'image/avif', filename: 'a.avif' }),
      'DOWNLOAD_NOT_WHITELISTED',
    );
    expect(err.message).toContain('not_whitelisted');
    expect(err.message).toContain('ext .avif blocked');

    const nullBody = createFakeDoc({ nullBody: true });
    const otherErr = createDownloader({
      downloadMode: 'browser',
      document: nullBody.doc,
      createObjectURL: () => 'blob:other',
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        opts.onerror?.({ error: 'not_permitted' });
      },
    });
    await expectSaverErrorCode(
      otherErr.save({ bytes: new Uint8Array([1]), mime: 'image/png', filename: 'a.png' }),
      'DOWNLOAD_FAILED',
    );

    const clickThrows = createFakeDoc({ omitRemove: true, clickThrows: true });
    const dlClickFail = createDownloader({
      downloadMode: 'disabled',
      document: clickThrows.doc,
      createObjectURL: () => 'blob:cf',
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
    });
    await expectSaverErrorCode(
      dlClickFail.save({ bytes: new Uint8Array([1]), mime: 'image/png', filename: 'a.png' }),
      'DOWNLOAD_FAILED',
    );
    expect(clickThrows.anchors[0]?.removeChildCalled).toBe(true);
    expect(clickThrows.anchors[0]?.removed).toBe(true);
  });

  it('never uses <a download> for URL-only requests and passes raw Blob when createObjectURL is absent', async () => {
    const timers = createFakeTimers();
    const { doc, anchors } = createFakeDoc();
    const createObjectURL = vi.fn(() => 'blob:unused');

    const urlOnly = createDownloader({
      downloadMode: 'browser',
      document: doc,
      createObjectURL,
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        expect(opts.url).toBe('https://i.pinimg.com/originals/test.jpg');
        opts.onerror?.({ error: 'not_whitelisted' });
      },
    });
    await expectSaverErrorCode(
      urlOnly.save({
        url: 'https://i.pinimg.com/originals/test.jpg',
        mime: 'image/jpeg',
        filename: 'test.jpg',
      }),
      'DOWNLOAD_NOT_WHITELISTED',
    );
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(anchors).toHaveLength(0);

    const receivedSources: Array<string | Blob> = [];
    const rawBlobDl = createDownloader({
      downloadMode: 'browser',
      createObjectURL: undefined,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        receivedSources.push(opts.url);
        opts.onload?.();
      },
    });
    const b = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    const res = await rawBlobDl.save({ blob: b, mime: 'image/png', filename: 'raw.png' });
    expect(res.via).toBe('gm_download');
    expect(receivedSources[0]).toBe(b);
  });

  it('handles pre-abort, mid-flight abort, sync abort, missing handle, and queued abort without falling back', async () => {
    const timers = createFakeTimers();
    const { doc, anchors } = createFakeDoc();
    const gmSpy = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:ab');
    const revokeObjectURL = vi.fn();

    const dlPre = createDownloader({
      downloadMode: 'browser',
      document: doc,
      createObjectURL,
      revokeObjectURL,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 200,
      gmDownload: gmSpy,
    });
    const preAc = new AbortController();
    preAc.abort();
    await expectSaverErrorCode(
      dlPre.save({
        bytes: new Uint8Array([1]),
        mime: 'image/png',
        filename: 'pre.png',
        signal: preAc.signal,
      }),
      'ABORTED',
    );
    expect(gmSpy).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();

    // Mid-flight abort invokes handle.abort() and never falls back to anchor
    const abortHandle = vi.fn();
    let triggerLateError: (() => void) | undefined;
    const dlMid = createDownloader({
      downloadMode: 'browser',
      document: doc,
      createObjectURL,
      revokeObjectURL,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        triggerLateError = () => opts.onerror?.({ error: 'not_succeeded' });
        return { abort: abortHandle };
      },
    });
    const midAc = new AbortController();
    const midPromise = dlMid.save({
      bytes: new Uint8Array([2]),
      mime: 'image/png',
      filename: 'mid.png',
      signal: midAc.signal,
    });
    await vi.waitFor(() => {
      expect(triggerLateError).toBeDefined();
    });
    midAc.abort();
    triggerLateError?.();
    await expectSaverErrorCode(midPromise, 'ABORTED');
    expect(abortHandle).toHaveBeenCalledTimes(1);
    expect(anchors).toHaveLength(0);
    timers.flushAll();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:ab');

    // Synchronous abort during gmDownload call with undefined handle
    const syncAc = new AbortController();
    const dlSync = createDownloader({
      downloadMode: 'browser',
      document: doc,
      createObjectURL,
      revokeObjectURL,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: () => {
        syncAc.abort();
      },
    });
    await expectSaverErrorCode(
      dlSync.save({
        bytes: new Uint8Array([3]),
        mime: 'image/png',
        filename: 'sync.png',
        signal: syncAc.signal,
      }),
      'ABORTED',
    );
    expect(anchors).toHaveLength(0);
  });

  it('serializes concurrent save() calls, enforces saveDelayMs, recovers from failure, and validates inputs', async () => {
    let now = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const startTimes: number[] = [];
    const timers = createFakeTimers();

    const dl = createDownloader({
      downloadMode: 'browser',
      createObjectURL: () => 'blob:ser',
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 200,
      nowFn: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      gmDownload: (opts) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        startTimes.push(now);
        queueMicrotask(() => {
          inFlight -= 1;
          if (opts.name === 'fail.png') {
            opts.onerror?.({ error: 'not_succeeded' });
          } else {
            opts.onload?.();
          }
        });
      },
    });

    const results = await Promise.allSettled([
      dl.save({ bytes: new Uint8Array([1]), mime: 'image/png', filename: 'fail.png' }),
      dl.save({ bytes: new Uint8Array([2]), mime: 'image/png', filename: 'ok1.png' }),
      dl.save({ bytes: new Uint8Array([3]), mime: 'image/png', filename: 'ok2.png' }),
    ]);

    expect(results[0]?.status).toBe('rejected');
    expect(results[1]?.status).toBe('fulfilled');
    expect(results[2]?.status).toBe('fulfilled');
    expect(maxInFlight).toBe(1);
    expect(startTimes).toEqual([0, 200, 400]);

    await expectSaverErrorCode(
      dl.save({ bytes: new Uint8Array([1]), mime: 'image/png', filename: '   ' }),
      'DOWNLOAD_FAILED',
    );
    await expectSaverErrorCode(
      dl.save({ mime: 'image/png', filename: 'empty-src.png' }),
      'DOWNLOAD_FAILED',
    );
  });

  it('does not call handle.abort() when signal aborts after sync onload and wraps createObjectURL errors as DOWNLOAD_FAILED', async () => {
    const timers = createFakeTimers();
    const ac = new AbortController();
    const abortHandle = vi.fn();

    const dlSyncWin = createDownloader({
      downloadMode: 'browser',
      createObjectURL: () => 'blob:sync-win',
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        opts.onload?.();
        ac.abort();
        return { abort: abortHandle };
      },
    });

    const ok = await dlSyncWin.save({
      bytes: new Uint8Array([1, 2]),
      mime: 'image/png',
      filename: 'win.png',
      signal: ac.signal,
    });
    expect(ok.via).toBe('gm_download');
    expect(abortHandle).not.toHaveBeenCalled();

    const rootCause = new Error('out of memory');
    let failFirst = true;
    const dlUrlFail = createDownloader({
      downloadMode: 'browser',
      createObjectURL: () => {
        if (failFirst) {
          failFirst = false;
          throw rootCause;
        }
        return 'blob:recovered';
      },
      revokeObjectURL: vi.fn(),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      saveDelayMs: 0,
      gmDownload: (opts) => {
        opts.onload?.();
      },
    });

    const wrapped = await expectSaverErrorCode(
      dlUrlFail.save({
        bytes: new Uint8Array([3]),
        mime: 'image/png',
        filename: 'fail.png',
      }),
      'DOWNLOAD_FAILED',
    );
    expect(wrapped.details?.cause).toBe(rootCause);

    const recovered = await dlUrlFail.save({
      bytes: new Uint8Array([4]),
      mime: 'image/png',
      filename: 'ok.png',
    });
    expect(recovered.via).toBe('gm_download');
  });

  it('aborts returned GM handles across sync abort and re-entrant abort permutations without falling back', async () => {
    const createIsolatedEnv = (label: string) => {
      const timers = createFakeTimers();
      const { doc, anchors } = createFakeDoc();
      const blobUrl = `blob:${label}`;
      const createObjectURL = vi.fn(() => blobUrl);
      const revokeObjectURL = vi.fn();
      const ac = new AbortController();
      const assertDelayedRevokeAndNoFallback = (): void => {
        expect(anchors).toHaveLength(0);
        expect(revokeObjectURL).not.toHaveBeenCalled();
        expect(timers.timers).toHaveLength(1);
        expect(timers.timers[0]?.ms).toBe(DEFAULT_REVOKE_DELAY_MS);
        timers.flushAll();
        expect(revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(revokeObjectURL).toHaveBeenCalledWith(blobUrl);
      };
      return {
        timers,
        doc,
        createObjectURL,
        revokeObjectURL,
        ac,
        assertDelayedRevokeAndNoFallback,
      };
    };

    // 1. Sync abort alone inside gmDownload returning { abort }
    {
      const env = createIsolatedEnv('sync-only');
      const abortHandle = vi.fn();
      const dl = createDownloader({
        downloadMode: 'browser',
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        setTimeoutFn: env.timers.setTimeoutFn,
        clearTimeoutFn: env.timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: () => {
          env.ac.abort();
          return { abort: abortHandle };
        },
      });
      await expectSaverErrorCode(
        dl.save({
          bytes: new Uint8Array([1]),
          mime: 'image/png',
          filename: 'sync-only.png',
          signal: env.ac.signal,
        }),
        'ABORTED',
      );
      expect(abortHandle).toHaveBeenCalledTimes(1);
      env.assertDelayedRevokeAndNoFallback();
    }

    // 2. Sync abort THEN sync onerror returning { abort }
    {
      const env = createIsolatedEnv('sync-abort-then-error');
      const abortHandle = vi.fn();
      const dl = createDownloader({
        downloadMode: 'browser',
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        setTimeoutFn: env.timers.setTimeoutFn,
        clearTimeoutFn: env.timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: (opts) => {
          env.ac.abort();
          opts.onerror?.({ error: 'cancelled' });
          return { abort: abortHandle };
        },
      });
      await expectSaverErrorCode(
        dl.save({
          bytes: new Uint8Array([2]),
          mime: 'image/png',
          filename: 'sync-abort-err.png',
          signal: env.ac.signal,
        }),
        'ABORTED',
      );
      expect(abortHandle).toHaveBeenCalledTimes(1);
      env.assertDelayedRevokeAndNoFallback();
    }

    // 3. Sync onerror THEN sync abort returning { abort }
    {
      const env = createIsolatedEnv('sync-error-then-abort');
      const abortHandle = vi.fn();
      const dl = createDownloader({
        downloadMode: 'browser',
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        setTimeoutFn: env.timers.setTimeoutFn,
        clearTimeoutFn: env.timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: (opts) => {
          opts.onerror?.({ error: 'not_succeeded' });
          env.ac.abort();
          return { abort: abortHandle };
        },
      });
      await expectSaverErrorCode(
        dl.save({
          bytes: new Uint8Array([3]),
          mime: 'image/png',
          filename: 'sync-err-abort.png',
          signal: env.ac.signal,
        }),
        'ABORTED',
      );
      expect(abortHandle).toHaveBeenCalledTimes(1);
      env.assertDelayedRevokeAndNoFallback();
    }

    // 4. Sync abort THEN sync onload returning { abort }
    {
      const env = createIsolatedEnv('sync-abort-then-load');
      const abortHandle = vi.fn();
      const dl = createDownloader({
        downloadMode: 'browser',
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        setTimeoutFn: env.timers.setTimeoutFn,
        clearTimeoutFn: env.timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: (opts) => {
          env.ac.abort();
          opts.onload?.();
          return { abort: abortHandle };
        },
      });
      await expectSaverErrorCode(
        dl.save({
          bytes: new Uint8Array([4]),
          mime: 'image/png',
          filename: 'sync-abort-load.png',
          signal: env.ac.signal,
        }),
        'ABORTED',
      );
      expect(abortHandle).toHaveBeenCalledTimes(1);
      env.assertDelayedRevokeAndNoFallback();
    }

    // 5. Sync abort THEN sync throw
    {
      const env = createIsolatedEnv('sync-abort-then-throw');
      const dl = createDownloader({
        downloadMode: 'browser',
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        setTimeoutFn: env.timers.setTimeoutFn,
        clearTimeoutFn: env.timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: () => {
          env.ac.abort();
          throw new Error('aborted boom');
        },
      });
      await expectSaverErrorCode(
        dl.save({
          bytes: new Uint8Array([5]),
          mime: 'image/png',
          filename: 'sync-abort-throw.png',
          signal: env.ac.signal,
        }),
        'ABORTED',
      );
      env.assertDelayedRevokeAndNoFallback();
    }

    // 6a. Async abort where handle.abort() re-entrantly triggers onload() and throws
    {
      const env = createIsolatedEnv('async-reentrant-abort');
      let capturedOpts: GmDownloadOptions | undefined;
      const abortHandle = vi.fn(() => {
        capturedOpts?.onload?.();
        throw new Error('abort boom');
      });
      const dl = createDownloader({
        downloadMode: 'browser',
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        setTimeoutFn: env.timers.setTimeoutFn,
        clearTimeoutFn: env.timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: (opts) => {
          capturedOpts = opts;
          return { abort: abortHandle };
        },
      });
      const promise = dl.save({
        bytes: new Uint8Array([6]),
        mime: 'image/png',
        filename: 'async-reentrant.png',
        signal: env.ac.signal,
      });
      await vi.waitFor(() => {
        expect(capturedOpts).toBeDefined();
      });
      env.ac.abort();
      await expectSaverErrorCode(promise, 'ABORTED');
      expect(abortHandle).toHaveBeenCalledTimes(1);
      env.assertDelayedRevokeAndNoFallback();
    }

    // 6b. Sync abort where handle.abort() re-entrantly triggers onload() and throws
    {
      const env = createIsolatedEnv('sync-reentrant-abort');
      const abortHandle = vi.fn();
      const dl = createDownloader({
        downloadMode: 'browser',
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        setTimeoutFn: env.timers.setTimeoutFn,
        clearTimeoutFn: env.timers.clearTimeoutFn,
        saveDelayMs: 0,
        gmDownload: (opts) => {
          abortHandle.mockImplementation(() => {
            opts.onload?.();
            throw new Error('sync abort boom');
          });
          env.ac.abort();
          return { abort: abortHandle };
        },
      });
      await expectSaverErrorCode(
        dl.save({
          bytes: new Uint8Array([7]),
          mime: 'image/png',
          filename: 'sync-reentrant.png',
          signal: env.ac.signal,
        }),
        'ABORTED',
      );
      expect(abortHandle).toHaveBeenCalledTimes(1);
      env.assertDelayedRevokeAndNoFallback();
    }
  });
});

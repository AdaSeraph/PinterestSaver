import {
  type DownloadAdapter,
  type DownloadRequest,
  type DownloadResult,
  SaverError,
} from '../core/types';

export const DEFAULT_SAVE_DELAY_MS = 200;
export const DEFAULT_REVOKE_DELAY_MS = 5000;

export type GmDownloadMode = 'browser' | 'native' | 'disabled';

export interface GmDownloadHandle {
  abort?: () => unknown;
}

export interface GmDownloadOptions {
  url: string | Blob;
  name: string;
  saveAs?: boolean;
  conflictAction?: 'uniquify' | 'overwrite' | 'prompt';
  onload?: () => void;
  onerror?: (err: { error?: string; details?: string }) => void;
  ontimeout?: () => void;
}

export type GmDownloadFn = (details: GmDownloadOptions) => GmDownloadHandle | void;

export interface AnchorElementLike {
  href: string;
  download: string;
  rel?: string;
  style?: { display: string };
  click(): void;
  remove?(): void;
  parentNode?: { removeChild(child: never): unknown } | null;
}

export interface DownloadDocumentLike<TAnchor extends AnchorElementLike = AnchorElementLike> {
  body: {
    appendChild(child: never): unknown;
    removeChild?(child: never): unknown;
  } | null;
  createElement(tagName: 'a'): TAnchor;
}

export interface SavePacerOptions {
  nowFn?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface SavePacer {
  wait(signal?: AbortSignal): Promise<void>;
}

export interface DownloaderEnv<TAnchor extends AnchorElementLike = AnchorElementLike> {
  gmDownload?: GmDownloadFn;
  downloadMode?: GmDownloadMode;
  document?: DownloadDocumentLike<TAnchor>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  saveDelayMs?: number;
  revokeDelayMs?: number;
  nowFn?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

interface GlobalDownloadSurface {
  document?: DownloadDocumentLike;
  URL?: {
    createObjectURL?: (blob: Blob) => string;
    revokeObjectURL?: (url: string) => void;
  };
}

interface GmErrorRecord {
  error?: string;
  details?: string;
}

function createAbortError(): SaverError {
  return new SaverError('ABORTED', 'Download aborted');
}

function normalizeDelayMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.round(value));
}

function defaultSetTimeout(cb: () => void, ms: number): unknown {
  return setTimeout(cb, ms);
}

function defaultClearTimeout(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function createDefaultSleep(
  setTimeoutFn: (cb: () => void, ms: number) => unknown,
  clearTimeoutFn: (handle: unknown) => void,
): (ms: number, signal?: AbortSignal) => Promise<void> {
  return (ms: number, signal?: AbortSignal): Promise<void> => {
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
        clearTimeoutFn(timer);
        reject(createAbortError());
      };
      const timer = setTimeoutFn(() => {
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

function resolveFilename(
  filename: string,
  allowSubfolder: boolean,
): { actualFilename: string; subfolderFlattened: boolean } {
  if (allowSubfolder) {
    return { actualFilename: filename, subfolderFlattened: false };
  }
  const flattened = filename.replace(/\//g, '_');
  return { actualFilename: flattened, subfolderFlattened: flattened !== filename };
}

function formatGmErrorSuffix(lastGmError?: GmErrorRecord): string {
  if (!lastGmError) {
    return '';
  }
  const parts: string[] = [];
  if (lastGmError.error) {
    parts.push(lastGmError.error);
  }
  if (lastGmError.details) {
    parts.push(lastGmError.details);
  }
  return parts.length > 0 ? ` (${parts.join(': ')})` : '';
}

function getGlobalDownloadSurface(): GlobalDownloadSurface {
  return globalThis as unknown as GlobalDownloadSurface;
}

function cloneBytesToBlob(bytes: Uint8Array, mime: string): Blob {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return new Blob([owned], { type: mime });
}

export function createSavePacer(
  minDelayMs: number = DEFAULT_SAVE_DELAY_MS,
  options?: SavePacerOptions,
): SavePacer {
  const delay = normalizeDelayMs(minDelayMs, DEFAULT_SAVE_DELAY_MS);
  const nowFn = options?.nowFn ?? ((): number => Date.now());
  const sleepFn = options?.sleep ?? createDefaultSleep(defaultSetTimeout, defaultClearTimeout);
  const acquireTurn = createTurnQueue();
  let lastDispatchAt: number | null = null;

  return {
    async wait(signal?: AbortSignal): Promise<void> {
      const release = await acquireTurn(signal);
      try {
        if (lastDispatchAt !== null && delay > 0) {
          const elapsed = Math.max(0, nowFn() - lastDispatchAt);
          const remaining = delay - elapsed;
          if (remaining > 0) {
            await sleepFn(remaining, signal);
          }
        }
        if (signal?.aborted) {
          throw createAbortError();
        }
        lastDispatchAt = nowFn();
      } finally {
        release();
      }
    },
  };
}

export function createDownloader<TAnchor extends AnchorElementLike = AnchorElementLike>(
  env?: DownloaderEnv<TAnchor>,
): DownloadAdapter {
  const surface = getGlobalDownloadSurface();
  const gmDownload = env?.gmDownload;
  const downloadMode = env?.downloadMode;
  const doc: DownloadDocumentLike<TAnchor> | undefined =
    env && 'document' in env
      ? env.document
      : (surface.document as DownloadDocumentLike<TAnchor> | undefined);
  const createObjectURL =
    env && 'createObjectURL' in env
      ? env.createObjectURL
      : typeof surface.URL?.createObjectURL === 'function'
        ? (blob: Blob): string => surface.URL!.createObjectURL!(blob)
        : undefined;
  const revokeObjectURL =
    env && 'revokeObjectURL' in env
      ? env.revokeObjectURL
      : typeof surface.URL?.revokeObjectURL === 'function'
        ? (url: string): void => {
            surface.URL!.revokeObjectURL!(url);
          }
        : undefined;
  const setTimeoutFn = env?.setTimeoutFn ?? defaultSetTimeout;
  const clearTimeoutFn = env?.clearTimeoutFn ?? defaultClearTimeout;
  const saveDelayMs = normalizeDelayMs(env?.saveDelayMs, DEFAULT_SAVE_DELAY_MS);
  const revokeDelayMs = normalizeDelayMs(env?.revokeDelayMs, DEFAULT_REVOKE_DELAY_MS);
  const nowFn = env?.nowFn ?? ((): number => Date.now());
  const sleepFn = env?.sleep ?? createDefaultSleep(setTimeoutFn, clearTimeoutFn);

  const pacer = createSavePacer(saveDelayMs, { nowFn, sleep: sleepFn });
  const acquireTurn = createTurnQueue();

  function runGmDownload(
    targetSource: string | Blob,
    actualFilename: string,
    saveAs: boolean,
    signal?: AbortSignal,
  ): Promise<
    { ok: true } | { ok: false; aborted: boolean; error?: GmErrorRecord; cause?: unknown }
  > {
    return new Promise((resolve) => {
      if (!gmDownload) {
        resolve({ ok: false, aborted: false });
        return;
      }
      if (signal?.aborted) {
        resolve({ ok: false, aborted: true });
        return;
      }

      let settled = false;
      let loadedOk = false;
      let handleAborted = false;
      let handle: GmDownloadHandle | void;

      const abortHandle = (): void => {
        if (handleAborted || !handle) {
          return;
        }
        handleAborted = true;
        try {
          if (typeof handle.abort === 'function') {
            handle.abort();
          }
        } catch {
          // Ignore abort hook errors.
        }
      };

      const finish = (
        outcome:
          { ok: true } | { ok: false; aborted: boolean; error?: GmErrorRecord; cause?: unknown },
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(outcome);
      };

      const onAbort = (): void => {
        finish({ ok: false, aborted: true });
        abortHandle();
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      const options: GmDownloadOptions = {
        url: targetSource,
        name: actualFilename,
        saveAs,
        conflictAction: 'uniquify',
        onload: () => {
          if (!settled) {
            loadedOk = true;
          }
          finish({ ok: true });
        },
        onerror: (err) => {
          if (signal?.aborted) {
            finish({ ok: false, aborted: true });
            return;
          }
          finish({
            ok: false,
            aborted: false,
            error: {
              ...(typeof err?.error === 'string' ? { error: err.error } : {}),
              ...(typeof err?.details === 'string' ? { details: err.details } : {}),
            },
          });
        },
        ontimeout: () => {
          if (signal?.aborted) {
            finish({ ok: false, aborted: true });
            return;
          }
          finish({ ok: false, aborted: false, error: { error: 'timeout' } });
        },
      };

      try {
        handle = gmDownload(options);
      } catch (err) {
        if (signal?.aborted) {
          finish({ ok: false, aborted: true });
          return;
        }
        finish({
          ok: false,
          aborted: false,
          error: {
            error: 'sync_throw',
            details: err instanceof Error ? err.message : String(err),
          },
          cause: err,
        });
        return;
      }

      if (!loadedOk && signal?.aborted) {
        finish({ ok: false, aborted: true });
        abortHandle();
      }
    });
  }

  async function executeSave(req: DownloadRequest): Promise<DownloadResult> {
    if (typeof req.filename !== 'string' || req.filename.trim().length === 0) {
      throw new SaverError('DOWNLOAD_FAILED', 'Download filename must not be empty');
    }
    if (req.signal?.aborted) {
      throw createAbortError();
    }

    let blobSource: Blob | undefined;
    let urlSource: string | undefined;

    if (req.blob !== undefined) {
      blobSource = req.blob;
    } else if (req.bytes !== undefined) {
      blobSource = cloneBytesToBlob(req.bytes, req.mime);
    } else if (typeof req.url === 'string' && req.url.length > 0) {
      urlSource = req.url;
    } else {
      throw new SaverError('DOWNLOAD_FAILED', 'No download source (blob, bytes, or url) provided');
    }

    let objectUrl: string | undefined;
    let revoked = false;
    const scheduleRevoke = (): void => {
      if (!objectUrl || revoked || !revokeObjectURL) {
        return;
      }
      revoked = true;
      const targetUrl = objectUrl;
      setTimeoutFn(() => {
        try {
          revokeObjectURL(targetUrl);
        } catch {
          // Ignore revoke errors.
        }
      }, revokeDelayMs);
    };

    if (blobSource && createObjectURL) {
      try {
        objectUrl = createObjectURL(blobSource);
      } catch (err) {
        throw new SaverError('DOWNLOAD_FAILED', 'Failed to create object URL for download', {
          cause: err,
        });
      }
    }

    let lastGmError: GmErrorRecord | undefined;
    let lastCause: unknown;

    const canUseGmDownload = Boolean(gmDownload) && downloadMode !== 'disabled';
    if (canUseGmDownload) {
      const gmTarget: string | Blob | undefined = objectUrl ?? blobSource ?? urlSource;
      if (gmTarget !== undefined) {
        const allowSubfolder = downloadMode === 'browser';
        const { actualFilename, subfolderFlattened } = resolveFilename(
          req.filename,
          allowSubfolder,
        );
        const outcome = await runGmDownload(
          gmTarget,
          actualFilename,
          req.saveAs ?? false,
          req.signal,
        );

        if (outcome.ok) {
          scheduleRevoke();
          return {
            via: 'gm_download',
            actualFilename,
            subfolderFlattened,
          };
        }
        if (outcome.aborted || req.signal?.aborted) {
          scheduleRevoke();
          throw createAbortError();
        }
        lastGmError = outcome.error;
        lastCause = outcome.cause;
      }
    }

    if (req.signal?.aborted) {
      scheduleRevoke();
      throw createAbortError();
    }

    const toTerminalError = (reason: string, cause?: unknown): SaverError => {
      const code =
        lastGmError?.error === 'not_whitelisted' ? 'DOWNLOAD_NOT_WHITELISTED' : 'DOWNLOAD_FAILED';
      return new SaverError(code, `${reason}${formatGmErrorSuffix(lastGmError)}`, {
        cause: cause ?? lastCause,
      });
    };

    // URL-only requests must never fall back to <a download> on cross-origin URLs.
    if (!blobSource) {
      scheduleRevoke();
      throw toTerminalError('URL-only download failed and anchor fallback is unsafe');
    }

    if (!objectUrl || !doc || typeof doc.createElement !== 'function' || doc.body === null) {
      scheduleRevoke();
      throw toTerminalError('Anchor Blob fallback is unavailable');
    }

    const { actualFilename, subfolderFlattened } = resolveFilename(req.filename, false);
    try {
      const anchor = doc.createElement('a');
      anchor.href = objectUrl;
      anchor.download = actualFilename;
      anchor.rel = 'noopener';
      if (anchor.style) {
        anchor.style.display = 'none';
      }
      doc.body.appendChild(anchor as never);
      try {
        anchor.click();
      } finally {
        if (typeof anchor.remove === 'function') {
          anchor.remove();
        } else if (doc.body.removeChild) {
          doc.body.removeChild(anchor as never);
        } else {
          anchor.parentNode?.removeChild(anchor as never);
        }
      }
    } catch (err) {
      scheduleRevoke();
      throw toTerminalError('Anchor Blob fallback failed', err);
    }

    scheduleRevoke();
    return {
      via: 'anchor_blob',
      actualFilename,
      subfolderFlattened,
    };
  }

  return {
    async save(req: DownloadRequest): Promise<DownloadResult> {
      const release = await acquireTurn(req.signal);
      try {
        await pacer.wait(req.signal);
        return await executeSave(req);
      } finally {
        release();
      }
    },
  };
}

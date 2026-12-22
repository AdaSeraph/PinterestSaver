import { Zip, ZipPassThrough, type FlateError } from 'fflate';
import { MAX_STEM_BYTES, dedupPath } from '../core/filename';
import { SaverError } from '../core/types';

export const DEFAULT_ZIP_MEMORY_WARN_BYTES = 500 * 1024 * 1024;
export const MAX_ZIP_FILENAME_UTF8_BYTES = 65_535;

export interface ZipBundlerOptions {
  memoryWarnBytes?: number;
  onMemoryWarning?: (bytes: number) => void;
  maxStemBytes?: number;
}

export interface ZipBundler {
  add(path: string, bytes: Uint8Array): string;
  finalize(): Promise<Blob>;
  abort(): void;
  readonly sizeBytes: number;
  readonly entryCount: number;
  readonly finalized: boolean;
  readonly aborted: boolean;
}

type BundlerState = 'open' | 'finalizing' | 'finalized' | 'aborted' | 'failed';

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function hasDisallowedControlOrBidi(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

function collectParentPrefixes(pathLower: string): string[] {
  const prefixes: string[] = [];
  let idx = pathLower.indexOf('/');
  while (idx >= 0) {
    prefixes.push(pathLower.slice(0, idx));
    idx = pathLower.indexOf('/', idx + 1);
  }
  return prefixes;
}

function validateZipEntryPath(
  path: string,
  usedFilePaths: ReadonlySet<string>,
  usedDirPrefixes: ReadonlySet<string>,
): void {
  if (typeof path !== 'string' || path.length === 0) {
    throw new SaverError('DOWNLOAD_FAILED', 'ZIP entry path must be a non-empty string');
  }
  if (hasDisallowedControlOrBidi(path)) {
    throw new SaverError(
      'DOWNLOAD_FAILED',
      'ZIP entry path contains disallowed control characters',
    );
  }
  if (path.includes('\\')) {
    throw new SaverError('DOWNLOAD_FAILED', 'ZIP entry path must not contain backslashes');
  }
  if (path.startsWith('/') || path.endsWith('/')) {
    throw new SaverError('DOWNLOAD_FAILED', 'ZIP entry path must not start or end with "/"');
  }
  if (path.includes(':')) {
    throw new SaverError('DOWNLOAD_FAILED', 'ZIP entry path must not contain ":"');
  }

  const segments = path.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment.trim().length === 0) {
      throw new SaverError('DOWNLOAD_FAILED', 'ZIP entry path contains an empty or blank segment');
    }
    if (segment === '.' || segment === '..') {
      throw new SaverError(
        'DOWNLOAD_FAILED',
        'ZIP entry path must not contain "." or ".." segments',
      );
    }
  }

  if (utf8ByteLength(path) > MAX_ZIP_FILENAME_UTF8_BYTES) {
    throw new SaverError(
      'DOWNLOAD_FAILED',
      `ZIP entry path exceeds ${MAX_ZIP_FILENAME_UTF8_BYTES} UTF-8 bytes`,
    );
  }

  const lower = path.toLowerCase();
  if (usedDirPrefixes.has(lower)) {
    throw new SaverError(
      'DOWNLOAD_FAILED',
      `ZIP entry path "${path}" collides with an existing directory prefix`,
    );
  }

  for (const prefix of collectParentPrefixes(lower)) {
    if (usedFilePaths.has(prefix)) {
      throw new SaverError(
        'DOWNLOAD_FAILED',
        `ZIP entry path "${path}" conflicts with an existing file at "${prefix}"`,
      );
    }
  }
}

function assertUint8Array(bytes: unknown): asserts bytes is Uint8Array {
  if (
    !ArrayBuffer.isView(bytes) ||
    Object.prototype.toString.call(bytes) !== '[object Uint8Array]'
  ) {
    throw new SaverError('DOWNLOAD_FAILED', 'ZIP entry payload must be a Uint8Array');
  }
}

function cloneToOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  // Single copy protects against caller mutation, oversized subarray buffers,
  // SharedArrayBuffer backing stores, and cross-realm Uint8Array instances.
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return owned;
}

function clampMtimeIfNeeded(entry: ZipPassThrough): void {
  const raw = entry.mtime;
  const date = raw instanceof Date ? raw : new Date(raw ?? Date.now());
  const year = date.getFullYear();
  if (!Number.isFinite(year)) {
    entry.mtime = new Date(1980, 0, 1, 0, 0, 0);
  } else if (year < 1980) {
    entry.mtime = new Date(1980, 0, 1, 0, 0, 0);
  } else if (year > 2099) {
    entry.mtime = new Date(2099, 11, 31, 23, 59, 59);
  }
}

export function createZipBundler(options?: ZipBundlerOptions): ZipBundler {
  const memoryWarnBytes =
    typeof options?.memoryWarnBytes === 'number' &&
    Number.isFinite(options.memoryWarnBytes) &&
    options.memoryWarnBytes > 0
      ? options.memoryWarnBytes
      : DEFAULT_ZIP_MEMORY_WARN_BYTES;
  const maxStemBytes = options?.maxStemBytes ?? MAX_STEM_BYTES;
  const onMemoryWarning = options?.onMemoryWarning;

  let state: BundlerState = 'open';
  let sizeBytes = 0;
  let entryCount = 0;
  let warned = false;
  let streamError: FlateError | Error | unknown = null;

  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const usedPaths = new Set<string>();
  const usedFilePaths = new Set<string>();
  const usedDirPrefixes = new Set<string>();

  let pendingFinalize: {
    resolve: (blob: Blob) => void;
    reject: (err: SaverError) => void;
  } | null = null;

  const safeTerminate = (): void => {
    try {
      zip.terminate();
    } catch {
      // Ignore termination errors during cleanup.
    }
  };

  const releaseBuffers = (): void => {
    chunks.length = 0;
    usedPaths.clear();
    usedFilePaths.clear();
    usedDirPrefixes.clear();
  };

  const failStream = (err: unknown): void => {
    if (streamError === null) {
      streamError = err;
    }
    if (state === 'aborted' || state === 'finalized') {
      return;
    }
    state = 'failed';
    safeTerminate();
    releaseBuffers();
    if (pendingFinalize) {
      const { reject } = pendingFinalize;
      pendingFinalize = null;
      reject(new SaverError('DOWNLOAD_FAILED', 'ZIP stream failed', { cause: streamError }));
    }
  };

  const zip = new Zip((err, data, final) => {
    if (state === 'aborted' || state === 'finalized') {
      return;
    }
    if (err) {
      failStream(err);
      return;
    }
    if (data && data.byteLength > 0) {
      chunks.push(data);
    }
    if (final) {
      let blob: Blob;
      try {
        blob = new Blob(chunks, { type: 'application/zip' });
      } catch (blobErr) {
        failStream(blobErr);
        return;
      }
      releaseBuffers();
      state = 'finalized';
      if (pendingFinalize) {
        const { resolve } = pendingFinalize;
        pendingFinalize = null;
        resolve(blob);
      }
    }
  });

  return {
    add(path: string, bytes: Uint8Array): string {
      if (state === 'aborted') {
        throw new SaverError('ABORTED', 'ZIP bundler was aborted');
      }
      if (state === 'finalizing' || state === 'finalized') {
        throw new SaverError('DOWNLOAD_FAILED', 'Cannot add entries after finalize()');
      }
      if (state === 'failed') {
        throw new SaverError('DOWNLOAD_FAILED', 'ZIP bundler failed', { cause: streamError });
      }

      validateZipEntryPath(path, usedFilePaths, usedDirPrefixes);
      assertUint8Array(bytes);

      const finalPath = dedupPath(path, usedPaths, { maxStemBytes });
      const finalLower = finalPath.toLowerCase();

      if (utf8ByteLength(finalPath) > MAX_ZIP_FILENAME_UTF8_BYTES) {
        usedPaths.delete(finalLower);
        throw new SaverError(
          'DOWNLOAD_FAILED',
          `Deduplicated ZIP entry path exceeds ${MAX_ZIP_FILENAME_UTF8_BYTES} UTF-8 bytes`,
        );
      }

      if (usedDirPrefixes.has(finalLower)) {
        usedPaths.delete(finalLower);
        throw new SaverError(
          'DOWNLOAD_FAILED',
          `Deduplicated ZIP entry path "${finalPath}" collides with an existing directory prefix`,
        );
      }

      const owned = cloneToOwnedBytes(bytes);
      const passThrough = new ZipPassThrough(finalPath);
      clampMtimeIfNeeded(passThrough);

      try {
        zip.add(passThrough);
        if (streamError !== null) {
          throw streamError;
        }
        passThrough.push(owned, true);
        if (streamError !== null) {
          throw streamError;
        }
      } catch (err) {
        if (streamError === null) {
          streamError = err;
        }
        state = 'failed';
        safeTerminate();
        releaseBuffers();
        throw new SaverError('DOWNLOAD_FAILED', `Failed to add "${finalPath}" to ZIP archive`, {
          cause: err,
        });
      }

      usedFilePaths.add(finalLower);
      for (const prefix of collectParentPrefixes(finalLower)) {
        usedDirPrefixes.add(prefix);
      }
      entryCount += 1;
      sizeBytes += owned.byteLength;

      if (!warned && sizeBytes > memoryWarnBytes) {
        warned = true;
        try {
          onMemoryWarning?.(sizeBytes);
        } catch {
          // Listener errors must never corrupt a committed ZIP entry.
        }
      }

      return finalPath;
    },

    finalize(): Promise<Blob> {
      if (state === 'aborted') {
        return Promise.reject(new SaverError('ABORTED', 'ZIP bundler was aborted'));
      }
      if (state === 'finalizing' || state === 'finalized') {
        return Promise.reject(new SaverError('DOWNLOAD_FAILED', 'finalize() already called'));
      }
      if (state === 'failed') {
        return Promise.reject(
          new SaverError('DOWNLOAD_FAILED', 'ZIP bundler failed', { cause: streamError }),
        );
      }
      if (entryCount === 0) {
        return Promise.reject(
          new SaverError('DOWNLOAD_FAILED', 'Cannot finalize an empty ZIP archive'),
        );
      }

      state = 'finalizing';
      return new Promise<Blob>((resolve, reject) => {
        pendingFinalize = { resolve, reject };
        try {
          zip.end();
        } catch (err) {
          failStream(err);
        }
      });
    },

    abort(): void {
      if (state === 'finalized' || state === 'aborted') {
        return;
      }
      state = 'aborted';
      safeTerminate();
      releaseBuffers();
      sizeBytes = 0;
      entryCount = 0;
      if (pendingFinalize) {
        const { reject } = pendingFinalize;
        pendingFinalize = null;
        reject(new SaverError('ABORTED', 'ZIP bundler was aborted'));
      }
    },

    get sizeBytes(): number {
      return sizeBytes;
    },

    get entryCount(): number {
      return entryCount;
    },

    get finalized(): boolean {
      return state === 'finalized';
    },

    get aborted(): boolean {
      return state === 'aborted';
    },
  };
}

import { normalizeContentType, sniffMedia } from '../core/magic-bytes';
import {
  type ImageTranscoderAdapter,
  type OutputFormat,
  type ResolvedMediaAsset,
  SaverError,
  type SniffedMime,
} from '../core/types';
import type { ResolvedVideoAssetWithMeta } from '../core/media-resolver';

export type TranscodeNoticeCode =
  | 'gif_preserved'
  | 'anim_webp_preserved'
  | 'video_preserved'
  | 'avif_preserved'
  | 'format_passthrough'
  | 'video_is_mp4';

export interface ProcessMediaFormatOptions {
  backgroundHex?: string;
  animatedWebpWarn?: boolean;
}

export interface ProcessMediaFormatResult {
  bytes: Uint8Array;
  mime: Exclude<SniffedMime, 'application/x-mpegurl' | 'unknown'>;
  ext: 'jpg' | 'png' | 'gif' | 'webp' | 'avif' | 'mp4';
  transcoded: boolean;
  notice?: TranscodeNoticeCode;
}

export interface BlobLike {
  readonly type: string;
  readonly size?: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ImageBitmapLike {
  readonly width: number;
  readonly height: number;
  close?: () => void;
}

export interface ImageElementLike {
  naturalWidth: number;
  naturalHeight: number;
  decoding?: string;
  onload: ((...args: never[]) => unknown) | null;
  onerror: ((...args: never[]) => unknown) | null;
  src: string;
}

export interface Canvas2DContextLike<TDraw = ImageBitmapLike | ImageElementLike> {
  get fillStyle(): unknown;
  set fillStyle(value: string);
  fillRect(x: number, y: number, w: number, h: number): void;
  clearRect?(x: number, y: number, w: number, h: number): void;
  drawImage(image: TDraw, dx: number, dy: number, dw: number, dh: number): void;
}

export interface CanvasLike<TDraw = ImageBitmapLike | ImageElementLike> {
  width: number;
  height: number;
  getContext(contextId: '2d'): Canvas2DContextLike<TDraw> | null;
  toBlob(callback: (blob: BlobLike | null) => void, type?: string, quality?: number): void;
}

export interface BrowserTranscoderEnv<
  TBlob extends BlobLike = BlobLike,
  TDraw = ImageBitmapLike | ImageElementLike,
> {
  createBlob?: (bytes: Uint8Array<ArrayBuffer>, type: string) => TBlob;
  createImageBitmap?: (
    blob: NoInfer<TBlob>,
    options?: { imageOrientation?: 'from-image' | 'none' },
  ) => Promise<ImageBitmapLike>;
  createCanvas?: (width: number, height: number) => CanvasLike<TDraw>;
  createImage?: () => ImageElementLike;
  createObjectURL?: (blob: NoInfer<TBlob>) => string;
  revokeObjectURL?: (url: string) => void;
}

interface GlobalTranscoderSurface {
  Blob?: new (parts: Uint8Array<ArrayBuffer>[], options?: { type?: string }) => Blob;
  createImageBitmap?: (
    blob: BlobLike,
    options?: { imageOrientation?: 'from-image' | 'none' },
  ) => Promise<ImageBitmapLike>;
  document?: {
    createElement?: (tagName: 'canvas') => CanvasLike<never>;
  };
  Image?: new () => ImageElementLike;
  URL?: {
    createObjectURL?: (blob: BlobLike) => string;
    revokeObjectURL?: (url: string) => void;
  };
}

const DEFAULT_BACKGROUND_HEX = '#FFFFFF';
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function normalizeBackgroundHex(bgHex?: string): string {
  if (typeof bgHex !== 'string') {
    return DEFAULT_BACKGROUND_HEX;
  }
  const trimmed = bgHex.trim();
  if (!HEX_COLOR_RE.test(trimmed)) {
    return DEFAULT_BACKGROUND_HEX;
  }
  return trimmed.toUpperCase();
}

function isValidOutputFormat(value: unknown): value is OutputFormat {
  return value === 'original' || value === 'png' || value === 'jpg';
}

function cloneToOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return owned;
}

function isGifVideoAsset(asset: ResolvedMediaAsset | ResolvedVideoAssetWithMeta): boolean {
  return asset.kind === 'video' && 'isGifVideo' in asset && asset.isGifVideo === true;
}

function resolveDefaultEnv<TBlob extends BlobLike = BlobLike>(
  overrides?: BrowserTranscoderEnv<TBlob, never>,
): BrowserTranscoderEnv<TBlob, never> {
  const surface = globalThis as unknown as GlobalTranscoderSurface;

  const createBlob =
    overrides?.createBlob ??
    (typeof surface.Blob === 'function'
      ? (ownedBytes: Uint8Array<ArrayBuffer>, type: string): TBlob =>
          new surface.Blob!([ownedBytes], { type }) as unknown as TBlob
      : undefined);

  const createImageBitmap =
    overrides?.createImageBitmap ??
    (typeof surface.createImageBitmap === 'function'
      ? (
          blob: TBlob,
          options?: { imageOrientation?: 'from-image' | 'none' },
        ): Promise<ImageBitmapLike> => surface.createImageBitmap!(blob, options)
      : undefined);

  const createCanvas =
    overrides?.createCanvas ??
    (typeof surface.document?.createElement === 'function'
      ? (width: number, height: number): CanvasLike<never> => {
          const canvas = surface.document!.createElement!('canvas');
          canvas.width = width;
          canvas.height = height;
          return canvas;
        }
      : undefined);

  const createImage =
    overrides?.createImage ??
    (typeof surface.Image === 'function'
      ? (): ImageElementLike => new surface.Image!()
      : undefined);

  const createObjectURL =
    overrides?.createObjectURL ??
    (typeof surface.URL?.createObjectURL === 'function'
      ? (blob: TBlob): string => surface.URL!.createObjectURL!(blob)
      : undefined);

  const revokeObjectURL =
    overrides?.revokeObjectURL ??
    (typeof surface.URL?.revokeObjectURL === 'function'
      ? (url: string): void => {
          surface.URL!.revokeObjectURL!(url);
        }
      : undefined);

  return {
    createBlob,
    createImageBitmap,
    createCanvas,
    createImage,
    createObjectURL,
    revokeObjectURL,
  };
}

function loadImageFromObjectUrl(
  createImage: () => ImageElementLike,
  objectUrl: string,
): Promise<ImageElementLike> {
  return new Promise<ImageElementLike>((resolve, reject) => {
    const img = createImage();
    let settled = false;
    const cleanupHandlers = (): void => {
      img.onload = null;
      img.onerror = null;
    };
    img.decoding = 'sync';
    img.onload = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupHandlers();
      resolve(img);
    };
    img.onerror = (err?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupHandlers();
      img.src = '';
      reject(new SaverError('TRANSCODE_FAILED', 'Failed to decode image element', { cause: err }));
    };
    try {
      img.src = objectUrl;
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanupHandlers();
        img.src = '';
        reject(
          new SaverError('TRANSCODE_FAILED', 'Failed to assign image object URL', { cause: err }),
        );
      }
    }
  });
}

function canvasToBlob(
  canvas: CanvasLike<never>,
  mime: 'image/png' | 'image/jpeg',
  quality?: number,
): Promise<BlobLike | null> {
  return new Promise<BlobLike | null>((resolve, reject) => {
    let settled = false;
    try {
      canvas.toBlob(
        (blob) => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(blob);
        },
        mime,
        quality,
      );
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(new SaverError('TRANSCODE_FAILED', 'canvas.toBlob() threw', { cause: err }));
      }
    }
  });
}

function assertPositiveIntegerDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new SaverError(
      'TRANSCODE_FAILED',
      `Invalid decoded image dimensions: ${width}x${height}`,
    );
  }
}

export async function processMediaFormat(
  asset: ResolvedMediaAsset | ResolvedVideoAssetWithMeta,
  bytes: Uint8Array,
  outputFormat: OutputFormat,
  transcoderAdapter: ImageTranscoderAdapter,
  options?: ProcessMediaFormatOptions,
): Promise<ProcessMediaFormatResult> {
  if (!isValidOutputFormat(outputFormat)) {
    throw new SaverError('TRANSCODE_FAILED', `Unsupported output format: ${String(outputFormat)}`);
  }

  // Always check streamType before bytes/ext since HLS assets carry ext: 'mp4'.
  if (asset.kind === 'video' && asset.streamType === 'hls') {
    throw new SaverError(
      'HLS_ONLY_VIDEO',
      'HLS-only video stream cannot be transcoded or saved as MP4',
      {
        hlsUrl: asset.url,
      },
    );
  }

  if (bytes.byteLength === 0) {
    throw new SaverError('INVALID_MEDIA_BYTES', 'Media payload is empty');
  }

  // Sniff magic bytes without trusting asset.mime/ext or external headers.
  const sniffed = sniffMedia(bytes);

  if (asset.kind === 'video') {
    if (sniffed.isHls) {
      throw new SaverError('HLS_ONLY_VIDEO', 'Video payload is an HLS playlist (#EXTM3U)', {
        hlsUrl: asset.url,
      });
    }
    if (sniffed.isErrorPayload || !sniffed.isVideo || sniffed.mime !== 'video/mp4') {
      throw new SaverError('INVALID_MEDIA_BYTES', `Expected video/mp4 bytes, got ${sniffed.mime}`);
    }

    const notice: TranscodeNoticeCode | undefined =
      outputFormat === 'original'
        ? isGifVideoAsset(asset)
          ? 'video_is_mp4'
          : undefined
        : 'video_preserved';

    return {
      bytes,
      mime: 'video/mp4',
      ext: 'mp4',
      transcoded: false,
      ...(notice ? { notice } : {}),
    };
  }

  if (
    sniffed.isErrorPayload ||
    sniffed.isHls ||
    sniffed.isVideo ||
    !sniffed.isImage ||
    sniffed.mime === 'unknown' ||
    sniffed.mime === 'application/x-mpegurl' ||
    sniffed.mime === 'video/mp4' ||
    sniffed.ext === 'unknown' ||
    sniffed.ext === 'm3u8' ||
    sniffed.ext === 'mp4'
  ) {
    throw new SaverError(
      'INVALID_MEDIA_BYTES',
      `Invalid or unsupported image payload: ${sniffed.mime}`,
    );
  }

  if (outputFormat === 'original') {
    return {
      bytes,
      mime: sniffed.mime,
      ext: sniffed.ext,
      transcoded: false,
    };
  }

  if (sniffed.mime === 'image/gif') {
    return {
      bytes,
      mime: 'image/gif',
      ext: 'gif',
      transcoded: false,
      notice: 'gif_preserved',
    };
  }

  if (sniffed.mime === 'image/webp' && sniffed.isAnimated) {
    const notice: TranscodeNoticeCode | undefined =
      options?.animatedWebpWarn === false ? undefined : 'anim_webp_preserved';
    return {
      bytes,
      mime: 'image/webp',
      ext: 'webp',
      transcoded: false,
      ...(notice ? { notice } : {}),
    };
  }

  if (sniffed.mime === 'image/avif') {
    return {
      bytes,
      mime: 'image/avif',
      ext: 'avif',
      transcoded: false,
      notice: 'avif_preserved',
    };
  }

  const targetMime: 'image/png' | 'image/jpeg' =
    outputFormat === 'png' ? 'image/png' : 'image/jpeg';

  if (sniffed.mime === targetMime) {
    return {
      bytes,
      mime: sniffed.mime,
      ext: outputFormat,
      transcoded: false,
      notice: 'format_passthrough',
    };
  }

  const safeCopy = cloneToOwnedBytes(bytes);
  const backgroundHex = normalizeBackgroundHex(options?.backgroundHex);

  let transcodedResult: { bytes: Uint8Array; mime: 'image/png' | 'image/jpeg'; ext: 'png' | 'jpg' };
  try {
    transcodedResult = await transcoderAdapter.transcode(safeCopy, sniffed.mime, outputFormat, {
      jpegQuality: 1.0,
      backgroundHex,
    });
  } catch (err) {
    if (err instanceof SaverError) {
      throw err;
    }
    throw new SaverError('TRANSCODE_FAILED', `Image transcoding to ${outputFormat} failed`, {
      cause: err,
    });
  }

  if (
    !transcodedResult ||
    !transcodedResult.bytes ||
    transcodedResult.bytes.byteLength === 0 ||
    transcodedResult.mime !== targetMime ||
    transcodedResult.ext !== outputFormat
  ) {
    throw new SaverError(
      'TRANSCODE_FAILED',
      `Transcoder returned invalid output metadata for target ${outputFormat}`,
    );
  }

  const outSniff = sniffMedia(transcodedResult.bytes);
  if (outSniff.isErrorPayload || outSniff.mime !== targetMime || outSniff.ext !== outputFormat) {
    throw new SaverError(
      'TRANSCODE_FAILED',
      `Transcoded bytes do not match target ${targetMime} (sniffed ${outSniff.mime})`,
    );
  }

  return {
    bytes: transcodedResult.bytes,
    mime: targetMime,
    ext: outputFormat,
    transcoded: true,
  };
}

export function createBrowserImageTranscoder<TBlob extends BlobLike>(
  env: BrowserTranscoderEnv<TBlob, never> & {
    createBlob: (bytes: Uint8Array<ArrayBuffer>, type: string) => TBlob;
  },
): ImageTranscoderAdapter;
export function createBrowserImageTranscoder(
  env?: BrowserTranscoderEnv<Blob, never>,
): ImageTranscoderAdapter;
export function createBrowserImageTranscoder(
  env: BrowserTranscoderEnv<BlobLike, never>,
): ImageTranscoderAdapter;
export function createBrowserImageTranscoder<TBlob extends BlobLike = Blob>(
  env?: BrowserTranscoderEnv<TBlob, never>,
): ImageTranscoderAdapter {
  return {
    async transcode(
      input: Uint8Array,
      sourceMime: 'image/jpeg' | 'image/png' | 'image/webp',
      target: 'png' | 'jpg',
      options: { jpegQuality: 1.0; backgroundHex: string },
    ): Promise<{ bytes: Uint8Array; mime: 'image/png' | 'image/jpeg'; ext: 'png' | 'jpg' }> {
      if (input.byteLength === 0) {
        throw new SaverError('TRANSCODE_FAILED', 'Cannot transcode empty image bytes');
      }

      const resolved = resolveDefaultEnv(env);
      if (!resolved.createBlob) {
        throw new SaverError('TRANSCODE_FAILED', 'Blob constructor is unavailable');
      }
      if (!resolved.createCanvas) {
        throw new SaverError('TRANSCODE_FAILED', 'Canvas element creation is unavailable');
      }

      const ownedBytes = cloneToOwnedBytes(input);
      const sourceBlob = resolved.createBlob(ownedBytes, sourceMime);

      let source: ImageBitmapLike | ImageElementLike | undefined;
      let width = 0;
      let height = 0;
      let objectUrl: string | undefined;
      let imgElement: ImageElementLike | undefined;
      let decodedBitmap: ImageBitmapLike | undefined;

      // Primary decode path: ImageBitmap with EXIF orientation respected.
      // Fallback to HTMLImageElement runs ONLY when createImageBitmap is missing or decode rejects.
      if (resolved.createImageBitmap) {
        try {
          decodedBitmap = await resolved.createImageBitmap(sourceBlob, {
            imageOrientation: 'from-image',
          });
          source = decodedBitmap;
          width = decodedBitmap.width;
          height = decodedBitmap.height;
        } catch {
          decodedBitmap = undefined;
          source = undefined;
        }
      }

      if (!source) {
        if (!resolved.createImage || !resolved.createObjectURL || !resolved.revokeObjectURL) {
          throw new SaverError('TRANSCODE_FAILED', 'No image decoder available in environment');
        }
        try {
          objectUrl = resolved.createObjectURL(sourceBlob);
          imgElement = await loadImageFromObjectUrl(resolved.createImage, objectUrl);
          source = imgElement;
          width = imgElement.naturalWidth;
          height = imgElement.naturalHeight;
        } catch (err) {
          if (imgElement) {
            imgElement.onload = null;
            imgElement.onerror = null;
            imgElement.src = '';
          }
          if (objectUrl !== undefined) {
            try {
              resolved.revokeObjectURL(objectUrl);
            } catch {
              // Ignore cleanup errors when propagating the primary decode failure.
            }
          }
          if (err instanceof SaverError) {
            throw err;
          }
          throw new SaverError('TRANSCODE_FAILED', 'Failed to decode image via object URL', {
            cause: err,
          });
        }
      }

      const targetMime: 'image/png' | 'image/jpeg' = target === 'jpg' ? 'image/jpeg' : 'image/png';
      let canvas: CanvasLike<never> | undefined;
      let encodedBlob: BlobLike | null;

      try {
        try {
          assertPositiveIntegerDimensions(width, height);
          canvas = resolved.createCanvas(width, height);
          canvas.width = width;
          canvas.height = height;

          const ctx = canvas.getContext('2d');
          if (!ctx) {
            throw new SaverError('TRANSCODE_FAILED', 'Failed to acquire 2D canvas context');
          }

          if (target === 'jpg') {
            ctx.fillStyle = normalizeBackgroundHex(options.backgroundHex);
            ctx.fillRect(0, 0, width, height);
          } else {
            ctx.clearRect?.(0, 0, width, height);
          }

          ctx.drawImage(source as never, 0, 0, width, height);
        } finally {
          // Close bitmap / revoke object URL only after synchronous drawImage() finishes.
          if (decodedBitmap) {
            try {
              decodedBitmap.close?.();
            } catch {
              // Ignore close errors.
            }
          }
          if (imgElement) {
            imgElement.onload = null;
            imgElement.onerror = null;
            imgElement.src = '';
          }
          if (objectUrl !== undefined && resolved.revokeObjectURL) {
            try {
              resolved.revokeObjectURL(objectUrl);
            } catch {
              // Ignore revoke errors.
            }
          }
        }

        const quality = target === 'jpg' ? 1.0 : undefined;
        encodedBlob = await canvasToBlob(canvas, targetMime, quality);
      } catch (err) {
        if (err instanceof SaverError) {
          throw err;
        }
        throw new SaverError('TRANSCODE_FAILED', `Canvas transcode to ${target} failed`, {
          cause: err,
        });
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }

      if (!encodedBlob) {
        throw new SaverError('TRANSCODE_FAILED', `canvas.toBlob() returned null for ${targetMime}`);
      }

      if (encodedBlob.type && normalizeContentType(encodedBlob.type) !== targetMime) {
        throw new SaverError(
          'TRANSCODE_FAILED',
          `Browser encoded unexpected MIME ${encodedBlob.type} instead of ${targetMime}`,
        );
      }

      let outBytes: Uint8Array;
      try {
        outBytes = new Uint8Array(await encodedBlob.arrayBuffer());
      } catch (err) {
        throw new SaverError('TRANSCODE_FAILED', 'Failed to read encoded Blob bytes', {
          cause: err,
        });
      }

      if (outBytes.byteLength === 0) {
        throw new SaverError('TRANSCODE_FAILED', `Encoded ${targetMime} Blob is empty`);
      }

      const outSniff = sniffMedia(outBytes);
      if (outSniff.isErrorPayload || outSniff.mime !== targetMime || outSniff.ext !== target) {
        throw new SaverError(
          'TRANSCODE_FAILED',
          `Encoded Blob bytes do not match ${targetMime} (sniffed ${outSniff.mime})`,
        );
      }

      return {
        bytes: outBytes,
        mime: targetMime,
        ext: target,
      };
    },
  };
}

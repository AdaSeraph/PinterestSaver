import { describe, expect, it, vi } from 'vitest';
import type { ResolvedVideoAssetWithMeta } from '../../src/core/media-resolver';
import {
  type ImageTranscoderAdapter,
  type OutputFormat,
  type ResolvedImageAsset,
  SaverError,
} from '../../src/core/types';
import {
  type BlobLike,
  type BrowserTranscoderEnv,
  type Canvas2DContextLike,
  type CanvasLike,
  type ImageBitmapLike,
  type ImageElementLike,
  createBrowserImageTranscoder,
  processMediaFormat,
} from '../../src/media/transcoder';

function asciiBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function makePngBytes(extra = 16): Uint8Array {
  const out = new Uint8Array(8 + extra);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return out;
}

function makeJpegBytes(extra = 16): Uint8Array {
  const out = new Uint8Array(4 + extra);
  out.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return out;
}

function makeGifBytes(version: '87a' | '89a'): Uint8Array {
  return asciiBytes(`GIF${version}\x01\x00\x01\x00\x00\x00\x00;`);
}

function makeChunk(fourcc: string, payload: Uint8Array): Uint8Array {
  const pad = payload.byteLength % 2;
  const out = new Uint8Array(8 + payload.byteLength + pad);
  out.set(asciiBytes(fourcc), 0);
  const view = new DataView(out.buffer);
  view.setUint32(4, payload.byteLength, true);
  out.set(payload, 8);
  return out;
}

function makeWebpBytes(chunks: Uint8Array[]): Uint8Array {
  const payloadLen = 4 + chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(8 + payloadLen);
  out.set(asciiBytes('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, payloadLen, true);
  out.set(asciiBytes('WEBP'), 8);
  let offset = 12;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function makeStaticWebp(): Uint8Array {
  return makeWebpBytes([makeChunk('VP8 ', new Uint8Array(12))]);
}

function makeAnimatedWebpVp8x(): Uint8Array {
  const vp8xPayload = new Uint8Array(10);
  vp8xPayload[0] = 0x02; // animation flag
  return makeWebpBytes([makeChunk('VP8X', vp8xPayload)]);
}

function makeAnimatedWebpAnimChunk(): Uint8Array {
  return makeWebpBytes([
    makeChunk('VP8X', new Uint8Array(10)),
    makeChunk('ANIM', new Uint8Array(6)),
  ]);
}

function makeAnimatedWebpAnmfChunk(): Uint8Array {
  return makeWebpBytes([
    makeChunk('VP8X', new Uint8Array(10)),
    makeChunk('ANMF', new Uint8Array(16)),
  ]);
}

function makeFtypBytes(majorBrand: string, compatBrands: string[] = []): Uint8Array {
  const boxSize = 16 + compatBrands.length * 4;
  const out = new Uint8Array(boxSize);
  const view = new DataView(out.buffer);
  view.setUint32(0, boxSize, false);
  out.set(asciiBytes('ftyp'), 4);
  out.set(asciiBytes(majorBrand), 8);
  view.setUint32(12, 0, false);
  compatBrands.forEach((brand, idx) => {
    out.set(asciiBytes(brand), 16 + idx * 4);
  });
  return out;
}

function makeImageAsset(overrides: Partial<ResolvedImageAsset> = {}): ResolvedImageAsset {
  return {
    kind: 'image',
    mediaIndex: 0,
    totalMedia: 1,
    mediaKey: 'image:0',
    originalUrl: 'https://i.pinimg.com/originals/aa/bb/cc/aabbcc.png',
    mime: 'image/png',
    ext: 'png',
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

function makeFakeBlob(bytes: Uint8Array, type: string): BlobLike {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return {
    type,
    size: owned.byteLength,
    arrayBuffer: async () => owned.slice().buffer,
  };
}

function makeMockAdapter(impl?: ImageTranscoderAdapter['transcode']): {
  adapter: ImageTranscoderAdapter;
  transcode: ReturnType<typeof vi.fn<ImageTranscoderAdapter['transcode']>>;
} {
  const transcode = vi.fn<ImageTranscoderAdapter['transcode']>(
    impl ??
      (async (_input, _sourceMime, target) => ({
        bytes: target === 'jpg' ? makeJpegBytes() : makePngBytes(),
        mime: target === 'jpg' ? 'image/jpeg' : 'image/png',
        ext: target,
      })),
  );
  return { adapter: { transcode }, transcode };
}

async function expectSaverErrorCode(
  promise: Promise<unknown>,
  expectedCode: SaverError['code'],
): Promise<SaverError> {
  try {
    await promise;
    throw new Error(`Expected SaverError(${expectedCode}) but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(SaverError);
    expect((err as SaverError).code).toBe(expectedCode);
    return err as SaverError;
  }
}

describe('processMediaFormat', () => {
  const pngBytes = makePngBytes();
  const jpegBytes = makeJpegBytes();
  const staticWebp = makeStaticWebp();
  const animWebpVp8x = makeAnimatedWebpVp8x();
  const animWebpAnim = makeAnimatedWebpAnimChunk();
  const animWebpAnmf = makeAnimatedWebpAnmfChunk();
  const gif87a = makeGifBytes('87a');
  const gif89a = makeGifBytes('89a');
  const avifStatic = makeFtypBytes('avif');
  const avifAnim = makeFtypBytes('avis');
  const mp4Bytes = makeFtypBytes('isom', ['mp42']);

  it('passes through every valid image format untouched in original mode with no notice', async () => {
    const { adapter, transcode } = makeMockAdapter();
    const cases: Array<[Uint8Array, string, string]> = [
      [pngBytes, 'image/png', 'png'],
      [jpegBytes, 'image/jpeg', 'jpg'],
      [staticWebp, 'image/webp', 'webp'],
      [animWebpVp8x, 'image/webp', 'webp'],
      [gif87a, 'image/gif', 'gif'],
      [gif89a, 'image/gif', 'gif'],
      [avifStatic, 'image/avif', 'avif'],
      [avifAnim, 'image/avif', 'avif'],
    ];

    for (const [bytes, mime, ext] of cases) {
      const res = await processMediaFormat(makeImageAsset(), bytes, 'original', adapter);
      expect(res.bytes).toBe(bytes);
      expect(res.mime).toBe(mime);
      expect(res.ext).toBe(ext);
      expect(res.transcoded).toBe(false);
      expect(res.notice).toBeUndefined();
    }
    expect(transcode).not.toHaveBeenCalled();
  });

  it('preserves GIF87a, GIF89a, animated WebP variants, and AVIF without calling adapter in png/jpg modes', async () => {
    const { adapter, transcode } = makeMockAdapter();
    for (const target of ['png', 'jpg'] as const) {
      for (const gif of [gif87a, gif89a]) {
        const res = await processMediaFormat(makeImageAsset({ ext: 'jpg' }), gif, target, adapter);
        expect(res).toEqual({
          bytes: gif,
          mime: 'image/gif',
          ext: 'gif',
          transcoded: false,
          notice: 'gif_preserved',
        });
      }

      for (const webp of [animWebpVp8x, animWebpAnim, animWebpAnmf]) {
        const res = await processMediaFormat(makeImageAsset({ ext: 'png' }), webp, target, adapter);
        expect(res).toEqual({
          bytes: webp,
          mime: 'image/webp',
          ext: 'webp',
          transcoded: false,
          notice: 'anim_webp_preserved',
        });
      }

      const webpNoWarn = await processMediaFormat(makeImageAsset(), animWebpVp8x, target, adapter, {
        animatedWebpWarn: false,
      });
      expect(webpNoWarn.notice).toBeUndefined();
      expect(webpNoWarn.transcoded).toBe(false);
      expect(webpNoWarn.mime).toBe('image/webp');

      for (const avif of [avifStatic, avifAnim]) {
        const res = await processMediaFormat(makeImageAsset(), avif, target, adapter);
        expect(res).toEqual({
          bytes: avif,
          mime: 'image/avif',
          ext: 'avif',
          transcoded: false,
          notice: 'avif_preserved',
        });
      }
    }
    expect(transcode).not.toHaveBeenCalled();
  });

  it('passes through matching static MIME with format_passthrough and skips adapter', async () => {
    const { adapter, transcode } = makeMockAdapter();

    // Even when asset.ext lies as .jpg, magic bytes are PNG -> passthrough for png target.
    const pngRes = await processMediaFormat(
      makeImageAsset({ ext: 'jpg' }),
      pngBytes,
      'png',
      adapter,
    );
    expect(pngRes).toEqual({
      bytes: pngBytes,
      mime: 'image/png',
      ext: 'png',
      transcoded: false,
      notice: 'format_passthrough',
    });

    const jpgRes = await processMediaFormat(
      makeImageAsset({ ext: 'png' }),
      jpegBytes,
      'jpg',
      adapter,
    );
    expect(jpgRes).toEqual({
      bytes: jpegBytes,
      mime: 'image/jpeg',
      ext: 'jpg',
      transcoded: false,
      notice: 'format_passthrough',
    });

    expect(transcode).not.toHaveBeenCalled();
  });

  it('transcodes differing static formats with jpegQuality 1.0 and normalized backgroundHex', async () => {
    const { adapter, transcode } = makeMockAdapter();

    const p2j = await processMediaFormat(makeImageAsset(), pngBytes, 'jpg', adapter, {
      backgroundHex: ' #00ffaa ',
    });
    expect(p2j.transcoded).toBe(true);
    expect(p2j.mime).toBe('image/jpeg');
    expect(p2j.ext).toBe('jpg');
    expect(p2j.notice).toBeUndefined();
    expect(transcode).toHaveBeenLastCalledWith(expect.any(Uint8Array), 'image/png', 'jpg', {
      jpegQuality: 1.0,
      backgroundHex: '#00FFAA',
    });

    await processMediaFormat(makeImageAsset(), staticWebp, 'jpg', adapter, {
      backgroundHex: 'invalid',
    });
    expect(transcode).toHaveBeenLastCalledWith(expect.any(Uint8Array), 'image/webp', 'jpg', {
      jpegQuality: 1.0,
      backgroundHex: '#FFFFFF',
    });

    await processMediaFormat(makeImageAsset(), jpegBytes, 'png', adapter, {
      backgroundHex: '#fff',
    });
    expect(transcode).toHaveBeenLastCalledWith(expect.any(Uint8Array), 'image/jpeg', 'png', {
      jpegQuality: 1.0,
      backgroundHex: '#FFFFFF',
    });

    await processMediaFormat(makeImageAsset(), staticWebp, 'png', adapter);
    expect(transcode).toHaveBeenLastCalledWith(expect.any(Uint8Array), 'image/webp', 'png', {
      jpegQuality: 1.0,
      backgroundHex: '#FFFFFF',
    });
  });

  it('handles video MP4, GIF-as-MP4, and HLS-only streams correctly', async () => {
    const { adapter, transcode } = makeMockAdapter();

    const origVideo = await processMediaFormat(makeVideoAsset(), mp4Bytes, 'original', adapter);
    expect(origVideo).toEqual({
      bytes: mp4Bytes,
      mime: 'video/mp4',
      ext: 'mp4',
      transcoded: false,
    });

    for (const target of ['png', 'jpg'] as const) {
      const preserved = await processMediaFormat(makeVideoAsset(), mp4Bytes, target, adapter);
      expect(preserved).toEqual({
        bytes: mp4Bytes,
        mime: 'video/mp4',
        ext: 'mp4',
        transcoded: false,
        notice: 'video_preserved',
      });
    }

    const gifVideoOrig = await processMediaFormat(
      makeVideoAsset({ isGifVideo: true }),
      mp4Bytes,
      'original',
      adapter,
    );
    expect(gifVideoOrig.notice).toBe('video_is_mp4');
    expect(gifVideoOrig.transcoded).toBe(false);

    const gifVideoPng = await processMediaFormat(
      makeVideoAsset({ isGifVideo: true }),
      mp4Bytes,
      'png',
      adapter,
    );
    expect(gifVideoPng.notice).toBe('video_preserved');

    const hlsErr = await expectSaverErrorCode(
      processMediaFormat(
        makeVideoAsset({
          streamType: 'hls',
          mime: 'application/x-mpegurl',
          ext: 'mp4',
          url: 'https://v1.pinimg.com/videos/hls/test.m3u8',
        }),
        new Uint8Array(0),
        'original',
        adapter,
      ),
      'HLS_ONLY_VIDEO',
    );
    expect(hlsErr.details?.hlsUrl).toBe('https://v1.pinimg.com/videos/hls/test.m3u8');

    const m3u8Err = await expectSaverErrorCode(
      processMediaFormat(
        makeVideoAsset({ url: 'https://v1.pinimg.com/videos/fake.mp4' }),
        asciiBytes('#EXTM3U\n#EXT-X-VERSION:3\n'),
        'original',
        adapter,
      ),
      'HLS_ONLY_VIDEO',
    );
    expect(m3u8Err.details?.hlsUrl).toBe('https://v1.pinimg.com/videos/fake.mp4');

    expect(transcode).not.toHaveBeenCalled();
  });

  it('rejects mismatched media slots, empty bytes, error payloads, and invalid outputFormat', async () => {
    const { adapter } = makeMockAdapter();

    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), new Uint8Array(0), 'original', adapter),
      'INVALID_MEDIA_BYTES',
    );
    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), mp4Bytes, 'original', adapter),
      'INVALID_MEDIA_BYTES',
    );
    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), asciiBytes('#EXTM3U\n'), 'original', adapter),
      'INVALID_MEDIA_BYTES',
    );
    await expectSaverErrorCode(
      processMediaFormat(makeVideoAsset(), jpegBytes, 'original', adapter),
      'INVALID_MEDIA_BYTES',
    );

    const badPayloads = [
      asciiBytes('<!DOCTYPE html><html>error</html>'),
      asciiBytes('<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>'),
      asciiBytes('{"error":"not found"}'),
      asciiBytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      asciiBytes('Not Found'),
      makeFtypBytes('heic'),
      new Uint8Array([1, 2, 3, 4, 5]),
    ];
    for (const payload of badPayloads) {
      await expectSaverErrorCode(
        processMediaFormat(makeImageAsset(), payload, 'original', adapter),
        'INVALID_MEDIA_BYTES',
      );
    }

    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), pngBytes, 'webp' as OutputFormat, adapter),
      'TRANSCODE_FAILED',
    );
  });

  it('protects caller buffers and subarrays from mutation by transcoder adapter', async () => {
    const backing = new Uint8Array(3 + pngBytes.byteLength + 3);
    backing.fill(0xee);
    backing.set(pngBytes, 3);
    const view = backing.subarray(3, 3 + pngBytes.byteLength);
    const snapshot = view.slice();

    const { adapter } = makeMockAdapter(async (input, _src, target) => {
      expect(input.byteOffset).toBe(0);
      expect(input.byteLength).toBe(pngBytes.byteLength);
      expect(input.buffer).not.toBe(backing.buffer);
      input.fill(0x11);
      return {
        bytes: target === 'jpg' ? makeJpegBytes() : makePngBytes(),
        mime: target === 'jpg' ? 'image/jpeg' : 'image/png',
        ext: target,
      };
    });

    await processMediaFormat(makeImageAsset(), view, 'jpg', adapter);
    expect(view).toEqual(snapshot);
    expect(backing[0]).toBe(0xee);
    expect(backing[backing.length - 1]).toBe(0xee);
  });

  it('validates transcoder outputs and wraps/rethrows adapter errors accurately', async () => {
    const emptyOut = makeMockAdapter(async () => ({
      bytes: new Uint8Array(0),
      mime: 'image/jpeg',
      ext: 'jpg',
    }));
    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), pngBytes, 'jpg', emptyOut.adapter),
      'TRANSCODE_FAILED',
    );

    const lyingMagic = makeMockAdapter(async () => ({
      bytes: makePngBytes(),
      mime: 'image/jpeg',
      ext: 'jpg',
    }));
    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), pngBytes, 'jpg', lyingMagic.adapter),
      'TRANSCODE_FAILED',
    );

    const wrongExt = makeMockAdapter(async () => ({
      bytes: makeJpegBytes(),
      mime: 'image/jpeg',
      ext: 'png',
    }));
    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), pngBytes, 'jpg', wrongExt.adapter),
      'TRANSCODE_FAILED',
    );

    const rootCause = new Error('boom');
    const throwing = makeMockAdapter(async () => {
      throw rootCause;
    });
    const wrapped = await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), pngBytes, 'jpg', throwing.adapter),
      'TRANSCODE_FAILED',
    );
    expect(wrapped.details?.cause).toBe(rootCause);

    const aborted = makeMockAdapter(async () => {
      throw new SaverError('ABORTED', 'cancelled');
    });
    await expectSaverErrorCode(
      processMediaFormat(makeImageAsset(), pngBytes, 'jpg', aborted.adapter),
      'ABORTED',
    );
  });
});

describe('createBrowserImageTranscoder', () => {
  function setupCanvasHarness(options: {
    width?: number;
    height?: number;
    bitmapFails?: boolean;
    omitBitmap?: boolean;
    nullContext?: boolean;
    drawThrows?: boolean;
    toBlobResult?: BlobLike | null;
    toBlobThrows?: boolean;
    imageFails?: boolean;
    captureOrder?: string[];
  }) {
    const order = options.captureOrder ?? [];
    const closeSpy = vi.fn(() => {
      order.push('bitmap.close');
    });
    const revokeSpy = vi.fn(() => {
      order.push('revokeObjectURL');
    });
    const createObjectUrlSpy = vi.fn((_blob: BlobLike) => {
      order.push('createObjectURL');
      return 'blob:local-mock-1';
    });
    const fillRectSpy = vi.fn((_x: number, _y: number, _w: number, _h: number) => {
      order.push('fillRect');
    });
    const clearRectSpy = vi.fn(() => {
      order.push('clearRect');
    });
    const drawImageSpy = vi.fn(() => {
      order.push('drawImage');
      if (options.drawThrows) {
        throw new Error('draw failed');
      }
    });
    const toBlobSpy = vi.fn(
      (cb: (blob: BlobLike | null) => void, _type?: string, _quality?: number) => {
        order.push('toBlob');
        if (options.toBlobThrows) {
          throw new Error('SecurityError');
        }
        cb(
          options.toBlobResult === undefined
            ? makeFakeBlob(makeJpegBytes(), 'image/jpeg')
            : options.toBlobResult,
        );
      },
    );

    const ctx: Canvas2DContextLike = {
      fillStyle: '',
      fillRect: fillRectSpy,
      clearRect: clearRectSpy,
      drawImage: drawImageSpy,
    };

    const canvas: CanvasLike = {
      width: 0,
      height: 0,
      getContext: () => (options.nullContext ? null : ctx),
      toBlob: toBlobSpy,
    };

    let createdBlobBytes: Uint8Array | undefined;
    let lastImg: ImageElementLike | undefined;

    const env: BrowserTranscoderEnv = {
      createBlob: (bytes, type) => {
        createdBlobBytes = bytes;
        return makeFakeBlob(bytes, type);
      },
      createImageBitmap: options.omitBitmap
        ? undefined
        : vi.fn(async (_blob: BlobLike, _opts?: { imageOrientation?: 'from-image' | 'none' }) => {
            order.push('createImageBitmap');
            if (options.bitmapFails) {
              throw new Error('decode failed');
            }
            const bm: ImageBitmapLike = {
              width: options.width ?? 640,
              height: options.height ?? 480,
              close: closeSpy,
            };
            return bm;
          }),
      createCanvas: () => canvas,
      createImage: () => {
        interface FakeImageElement extends ImageElementLike {
          onload: (() => void) | null;
          onerror: ((err?: unknown) => void) | null;
          _src?: string;
        }
        const img: FakeImageElement = {
          naturalWidth: options.width ?? 320,
          naturalHeight: options.height ?? 240,
          onload: null,
          onerror: null,
          set src(value: string) {
            this._src = value;
            if (!value) {
              return;
            }
            order.push(`img.src=${value}`);
            queueMicrotask(() => {
              if (options.imageFails) {
                img.onerror?.(new Error('img error'));
              } else {
                img.onload?.();
              }
            });
          },
          get src(): string {
            return this._src ?? '';
          },
        };
        lastImg = img;
        return img;
      },
      createObjectURL: createObjectUrlSpy,
      revokeObjectURL: revokeSpy,
    };

    return {
      env,
      order,
      ctx,
      canvas,
      closeSpy,
      revokeSpy,
      createObjectUrlSpy,
      fillRectSpy,
      clearRectSpy,
      drawImageSpy,
      toBlobSpy,
      getCreatedBlobBytes: () => createdBlobBytes,
      getLastImg: () => lastImg,
    };
  }

  it('uses createImageBitmap with from-image orientation, fills bg before drawImage for jpg, and cleans up', async () => {
    const h = setupCanvasHarness({ width: 1200, height: 800 });
    const adapter = createBrowserImageTranscoder(h.env);

    const backing = new Uint8Array(2 + makePngBytes().byteLength + 2);
    backing.fill(0xaa);
    const png = makePngBytes();
    backing.set(png, 2);
    const slice = backing.subarray(2, 2 + png.byteLength);

    const res = await adapter.transcode(slice, 'image/png', 'jpg', {
      jpegQuality: 1.0,
      backgroundHex: '#12ab34',
    });

    expect(res.mime).toBe('image/jpeg');
    expect(res.ext).toBe('jpg');
    expect(h.getCreatedBlobBytes()).toEqual(png);
    expect(h.env.createImageBitmap).toHaveBeenCalledWith(expect.anything(), {
      imageOrientation: 'from-image',
    });
    expect(h.ctx.fillStyle).toBe('#12AB34');
    expect(h.fillRectSpy).toHaveBeenCalledWith(0, 0, 1200, 800);
    expect(h.toBlobSpy).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 1.0);
    expect(h.order.indexOf('fillRect')).toBeLessThan(h.order.indexOf('drawImage'));
    expect(h.order.indexOf('drawImage')).toBeLessThan(h.order.indexOf('bitmap.close'));
    expect(h.closeSpy).toHaveBeenCalledTimes(1);
    expect(h.canvas.width).toBe(0);
    expect(h.canvas.height).toBe(0);
  });

  it('preserves transparency for png output (no fillRect) and passes undefined quality', async () => {
    const h = setupCanvasHarness({
      toBlobResult: makeFakeBlob(makePngBytes(), 'image/png'),
    });
    const adapter = createBrowserImageTranscoder(h.env);

    const res = await adapter.transcode(makeJpegBytes(), 'image/jpeg', 'png', {
      jpegQuality: 1.0,
      backgroundHex: '#FFFFFF',
    });

    expect(res.mime).toBe('image/png');
    expect(res.ext).toBe('png');
    expect(h.fillRectSpy).not.toHaveBeenCalled();
    expect(h.clearRectSpy).toHaveBeenCalledWith(0, 0, 640, 480);
    expect(h.toBlobSpy).toHaveBeenCalledWith(expect.any(Function), 'image/png', undefined);
  });

  it('cleans up bitmap and canvas on draw/context/dimension/toBlob failures without falling back to Image', async () => {
    for (const cfg of [
      { nullContext: true },
      { width: 0, height: 10 },
      { drawThrows: true },
      { toBlobResult: null },
      { toBlobThrows: true },
    ]) {
      const h = setupCanvasHarness(cfg);
      const adapter = createBrowserImageTranscoder(h.env);
      await expectSaverErrorCode(
        adapter.transcode(makePngBytes(), 'image/png', 'jpg', {
          jpegQuality: 1.0,
          backgroundHex: '#FFFFFF',
        }),
        'TRANSCODE_FAILED',
      );
      expect(h.closeSpy).toHaveBeenCalledTimes(1);
      expect(h.createObjectUrlSpy).not.toHaveBeenCalled();
      expect(h.canvas.width).toBe(0);
      expect(h.canvas.height).toBe(0);
    }
  });

  it('falls back to Image + object URL when createImageBitmap is missing or rejects, and revokes on success and failure', async () => {
    const ok = setupCanvasHarness({ bitmapFails: true });
    const res = await createBrowserImageTranscoder(ok.env).transcode(
      makePngBytes(),
      'image/png',
      'jpg',
      { jpegQuality: 1.0, backgroundHex: '#FFFFFF' },
    );
    expect(res.ext).toBe('jpg');
    expect(ok.createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(ok.order.some((s) => s.startsWith('img.src=blob:'))).toBe(true);
    expect(ok.revokeSpy).toHaveBeenCalledWith('blob:local-mock-1');
    expect(ok.getLastImg()?.src).toBe('');
    expect(ok.getLastImg()?.onload).toBeNull();
    expect(ok.getLastImg()?.onerror).toBeNull();

    const fail = setupCanvasHarness({ omitBitmap: true, imageFails: true });
    await expectSaverErrorCode(
      createBrowserImageTranscoder(fail.env).transcode(makePngBytes(), 'image/png', 'jpg', {
        jpegQuality: 1.0,
        backgroundHex: '#FFFFFF',
      }),
      'TRANSCODE_FAILED',
    );
    expect(fail.revokeSpy).toHaveBeenCalledWith('blob:local-mock-1');
    expect(fail.getLastImg()?.src).toBe('');
  });

  it('rejects silent browser format fallback, empty blobs, empty input, and missing decoders', async () => {
    const wrongType = setupCanvasHarness({
      toBlobResult: makeFakeBlob(makePngBytes(), 'image/png'),
    });
    await expectSaverErrorCode(
      createBrowserImageTranscoder(wrongType.env).transcode(makePngBytes(), 'image/png', 'jpg', {
        jpegQuality: 1.0,
        backgroundHex: '#FFFFFF',
      }),
      'TRANSCODE_FAILED',
    );

    const lyingBytes = setupCanvasHarness({
      toBlobResult: makeFakeBlob(makePngBytes(), 'image/jpeg'),
    });
    await expectSaverErrorCode(
      createBrowserImageTranscoder(lyingBytes.env).transcode(makePngBytes(), 'image/png', 'jpg', {
        jpegQuality: 1.0,
        backgroundHex: '#FFFFFF',
      }),
      'TRANSCODE_FAILED',
    );

    const emptyBlob = setupCanvasHarness({
      toBlobResult: makeFakeBlob(new Uint8Array(0), 'image/jpeg'),
    });
    await expectSaverErrorCode(
      createBrowserImageTranscoder(emptyBlob.env).transcode(makePngBytes(), 'image/png', 'jpg', {
        jpegQuality: 1.0,
        backgroundHex: '#FFFFFF',
      }),
      'TRANSCODE_FAILED',
    );

    const h = setupCanvasHarness({});
    await expectSaverErrorCode(
      createBrowserImageTranscoder(h.env).transcode(new Uint8Array(0), 'image/png', 'jpg', {
        jpegQuality: 1.0,
        backgroundHex: '#FFFFFF',
      }),
      'TRANSCODE_FAILED',
    );

    const noDecoders = createBrowserImageTranscoder({
      createBlob: (b, t) => makeFakeBlob(b, t),
      createCanvas: () => h.canvas,
    });
    await expectSaverErrorCode(
      noDecoders.transcode(makePngBytes(), 'image/png', 'jpg', {
        jpegQuality: 1.0,
        backgroundHex: '#FFFFFF',
      }),
      'TRANSCODE_FAILED',
    );
  });
});

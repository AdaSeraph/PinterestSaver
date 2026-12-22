import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isErrorContentType,
  isHlsContentType,
  normalizeContentType,
  sniffMedia,
} from '../../src/core/magic-bytes';

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatBytes(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

function u32le(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value, true);
  return buf;
}

function u32be(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value, false);
  return buf;
}

function makeWebp(
  chunks: Array<{ fourCC: string; payload: Uint8Array }>,
  riffSizeOverride?: number,
): Uint8Array {
  const chunkBytes = concatBytes(
    ...chunks.map((c) => {
      const pad = c.payload.byteLength % 2 === 1 ? [0] : [];
      return concatBytes(ascii(c.fourCC), u32le(c.payload.byteLength), c.payload, pad);
    }),
  );
  const riffSize = riffSizeOverride ?? 4 + chunkBytes.byteLength;
  return concatBytes(ascii('RIFF'), u32le(riffSize), ascii('WEBP'), chunkBytes);
}

function makeFtyp(
  major: string,
  compat: string[] = [],
  options?: { boxSize?: number; largeSize?: { high: number; low: number }; trailing?: Uint8Array },
): Uint8Array {
  const compatBytes = concatBytes(...compat.map((b) => ascii(b)));
  const payload = concatBytes(ascii(major), u32be(0), compatBytes);
  if (options?.largeSize) {
    const ftyp = concatBytes(
      u32be(1),
      ascii('ftyp'),
      u32be(options.largeSize.high),
      u32be(options.largeSize.low),
      payload,
    );
    return options.trailing ? concatBytes(ftyp, options.trailing) : ftyp;
  }
  const size = options?.boxSize ?? 8 + payload.byteLength;
  const ftyp = concatBytes(u32be(size), ascii('ftyp'), payload);
  return options?.trailing ? concatBytes(ftyp, options.trailing) : ftyp;
}

function withSubarrayOffset(data: Uint8Array, offset = 17): Uint8Array {
  const backing = new Uint8Array(data.byteLength + offset + 19);
  backing.fill(0xaa);
  backing.set(data, offset);
  return backing.subarray(offset, offset + data.byteLength);
}

function assertMutualExclusivity(result: ReturnType<typeof sniffMedia>, context: string): void {
  const trueCount = [result.isImage, result.isVideo, result.isHls, result.isErrorPayload].filter(
    Boolean,
  ).length;
  expect(trueCount, `expected <= 1 category flag true for ${context}`).toBeLessThanOrEqual(1);
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('magic-bytes content-type helpers', () => {
  it('normalizes content types safely', () => {
    expect(normalizeContentType('Image/JPEG; charset=utf-8')).toBe('image/jpeg');
    expect(normalizeContentType('  TEXT/HTML ; boundary=x ')).toBe('text/html');
    expect(normalizeContentType('')).toBe('');
    expect(normalizeContentType(undefined)).toBe('');
  });

  it('identifies HLS content types case-insensitively', () => {
    for (const ct of [
      'application/vnd.apple.mpegurl',
      'Application/X-MPEGURL; charset=utf-8',
      'audio/mpegurl',
      'audio/x-mpegurl',
    ]) {
      expect(isHlsContentType(ct), `expected HLS for ${ct}`).toBe(true);
      expect(isErrorContentType(ct), `expected non-error for HLS ${ct}`).toBe(false);
    }
    expect(isHlsContentType('text/plain')).toBe(false);
    expect(isHlsContentType(undefined)).toBe(false);
  });

  it('identifies error content types while leaving empty and media types false', () => {
    for (const ct of [
      'text/html',
      'text/plain; charset=utf-8',
      'text/xml',
      'application/xml',
      'application/xhtml+xml',
      'image/svg+xml',
      'application/json',
      'application/problem+json',
      'application/javascript',
      'application/x-javascript',
      'application/ecmascript',
    ]) {
      expect(isErrorContentType(ct), `expected error CT for ${ct}`).toBe(true);
    }
    for (const ct of [
      undefined,
      '',
      'image/jpeg',
      'image/png',
      'video/mp4',
      'application/octet-stream',
    ]) {
      expect(isErrorContentType(ct), `expected non-error CT for ${String(ct)}`).toBe(false);
    }
  });
});

describe('sniffMedia', () => {
  it('handles empty and truncated inputs safely', () => {
    expect(sniffMedia(new Uint8Array(0))).toEqual({
      mime: 'unknown',
      ext: 'unknown',
      isAnimated: false,
      isErrorPayload: false,
      isImage: false,
      isVideo: false,
      isHls: false,
    });
    expect(sniffMedia(new Uint8Array(0), 'text/html').isErrorPayload).toBe(true);
    expect(sniffMedia(new Uint8Array(0), 'application/vnd.apple.mpegurl').isErrorPayload).toBe(
      false,
    );

    const truncatedCases: Array<[string, Uint8Array]> = [
      ['3B JPEG', new Uint8Array([0xff, 0xd8, 0xff])],
      ['JPEG stuffed 00', new Uint8Array([0xff, 0xd8, 0xff, 0x00])],
      ['JPEG fill FF', new Uint8Array([0xff, 0xd8, 0xff, 0xff])],
      ['7B PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])],
      ['5B GIF89', ascii('GIF89')],
      ['11B WEBP', ascii('RIFF\x10\x00\x00\x00WEB')],
      ['15B ftypavif', concatBytes(u32be(16), ascii('ftypavif'), [0, 0, 0])],
      [
        '23B extended ftyp',
        concatBytes(u32be(1), ascii('ftyp'), u32be(0), u32be(24), ascii('avif'), [0, 0, 0]),
      ],
      ['6B #EXTM3', ascii('#EXTM3')],
    ];
    for (const [label, bytes] of truncatedCases) {
      const res = sniffMedia(bytes);
      assertMutualExclusivity(res, label);
      expect(res.mime, `expected unknown for ${label}`).toBe('unknown');
      expect(res.isImage, `expected !isImage for ${label}`).toBe(false);
    }
  });

  it('sniffs PNG, JPEG, and GIF correctly including case sensitivity', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const resPng = sniffMedia(png);
    assertMutualExclusivity(resPng, 'PNG');
    expect(resPng).toMatchObject({
      mime: 'image/png',
      ext: 'png',
      isImage: true,
      isAnimated: false,
      isErrorPayload: false,
    });

    for (const marker of [0xe0, 0xe1, 0xc0, 0xc2, 0xdb, 0xfe]) {
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, marker]);
      const res = sniffMedia(jpeg);
      assertMutualExclusivity(res, `JPEG ${marker.toString(16)}`);
      expect(res).toMatchObject({
        mime: 'image/jpeg',
        ext: 'jpg',
        isImage: true,
        isAnimated: false,
      });
    }

    for (const hdr of ['GIF87a', 'GIF89a']) {
      const res = sniffMedia(ascii(hdr));
      assertMutualExclusivity(res, hdr);
      expect(res).toMatchObject({ mime: 'image/gif', ext: 'gif', isImage: true, isAnimated: true });
    }

    expect(sniffMedia(ascii('GIF88a')).mime).toBe('unknown');
    expect(sniffMedia(ascii('gif89a')).mime).toBe('unknown');
  });

  it('sniffs static and animated WebP safely with odd padding, overflow guards, and bounds', () => {
    const staticVp8 = makeWebp([{ fourCC: 'VP8 ', payload: new Uint8Array(10) }]);
    expect(sniffMedia(staticVp8)).toMatchObject({
      mime: 'image/webp',
      ext: 'webp',
      isImage: true,
      isAnimated: false,
    });

    const staticVp8l = makeWebp([{ fourCC: 'VP8L', payload: new Uint8Array(8) }]);
    expect(sniffMedia(staticVp8l).isAnimated).toBe(false);

    const vp8xAnim = makeWebp([
      { fourCC: 'VP8X', payload: new Uint8Array([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]) },
    ]);
    expect(vp8xAnim.byteLength).toBe(30);
    expect(sniffMedia(vp8xAnim)).toMatchObject({
      mime: 'image/webp',
      ext: 'webp',
      isAnimated: true,
    });
    expect(sniffMedia(vp8xAnim.subarray(0, 21)).isAnimated).toBe(true);
    // Truncated right before flags byte at offset 20: must not throw or falsely mark animated.
    expect(sniffMedia(vp8xAnim.subarray(0, 20))).toMatchObject({
      mime: 'image/webp',
      isImage: true,
      isAnimated: false,
    });
    // Corrupt RIFF declaredEnd (riffSize=18 => declaredEnd=26 < VP8X chunkPayloadEnd=30) must NOT mark animated.
    const corruptVp8x = makeWebp(
      [{ fourCC: 'VP8X', payload: new Uint8Array([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }],
      18,
    );
    expect(corruptVp8x.byteLength).toBe(30);
    expect(sniffMedia(corruptVp8x)).toMatchObject({
      mime: 'image/webp',
      isImage: true,
      isAnimated: false,
    });

    const vp8xAlphaOnly = makeWebp([
      { fourCC: 'VP8X', payload: new Uint8Array([0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]) },
    ]);
    expect(sniffMedia(vp8xAlphaOnly).isAnimated).toBe(false);

    // VP8X bit 0x02 === 0 followed by valid ANIM/ANMF chunks still detects animation.
    const vp8xPlusAnim = makeWebp([
      { fourCC: 'VP8X', payload: new Uint8Array(10) },
      { fourCC: 'ANIM', payload: new Uint8Array(6) },
    ]);
    expect(sniffMedia(vp8xPlusAnim).isAnimated).toBe(true);

    const vp8xPlusAnmf = makeWebp([
      { fourCC: 'VP8X', payload: new Uint8Array(10) },
      { fourCC: 'ANMF', payload: new Uint8Array(16) },
    ]);
    expect(sniffMedia(vp8xPlusAnmf).isAnimated).toBe(true);

    // Odd-sized EXIF chunk (5B + 1 pad byte) containing literal "ANIM" inside payload must NOT false-positive.
    const exifWithFakeAnim = makeWebp([
      { fourCC: 'EXIF', payload: concatBytes(ascii('ANIM'), [0x01]) },
      { fourCC: 'VP8 ', payload: new Uint8Array(6) },
    ]);
    expect(sniffMedia(exifWithFakeAnim)).toMatchObject({ mime: 'image/webp', isAnimated: false });

    // Odd-sized EXIF chunk followed by real ANIM chunk MUST align correctly and detect animation.
    const oddExifPlusRealAnim = makeWebp([
      { fourCC: 'EXIF', payload: new Uint8Array([1, 2, 3, 4, 5]) },
      { fourCC: 'ANIM', payload: new Uint8Array(6) },
    ]);
    expect(sniffMedia(oddExifPlusRealAnim).isAnimated).toBe(true);

    // Overflow guard: chunkSize = 0xFFFFFFFF must not hang or OOB.
    const overflowAnim = concatBytes(
      ascii('RIFF'),
      u32le(100),
      ascii('WEBP'),
      ascii('ANIM'),
      u32le(0xffffffff),
    );
    expect(sniffMedia(overflowAnim)).toMatchObject({ mime: 'image/webp', isAnimated: false });

    // Zero-size chunk followed by ANIM terminates and detects animation.
    const zeroChunkPlusAnim = makeWebp([
      { fourCC: 'JUNK', payload: new Uint8Array(0) },
      { fourCC: 'ANIM', payload: new Uint8Array(6) },
    ]);
    expect(sniffMedia(zeroChunkPlusAnim).isAnimated).toBe(true);

    // riffSize < 4 rejected.
    for (const badSize of [0, 2, 3]) {
      expect(sniffMedia(makeWebp([], badSize)).mime).toBe('unknown');
    }

    // Trailing garbage past declaredEnd = 8 + riffSize ignored.
    const base = makeWebp([{ fourCC: 'VP8 ', payload: new Uint8Array(4) }]);
    const withTrailing = concatBytes(base, ascii('ANIM'), u32le(6), new Uint8Array(6));
    expect(sniffMedia(withTrailing).isAnimated).toBe(false);

    // Non-WEBP RIFF rejected.
    expect(
      sniffMedia(concatBytes(ascii('RIFF'), u32le(12), ascii('WAVE'), new Uint8Array(8))).mime,
    ).toBe('unknown');
    expect(
      sniffMedia(concatBytes(ascii('RIFF'), u32le(12), ascii('AVI '), new Uint8Array(8))).mime,
    ).toBe('unknown');
  });

  it('sniffs AVIF vs HEIC and MP4 vs audio-only M4A safely', () => {
    expect(sniffMedia(makeFtyp('avif', ['avif', 'mif1', 'miaf']))).toMatchObject({
      mime: 'image/avif',
      ext: 'avif',
      isImage: true,
      isAnimated: false,
    });
    expect(sniffMedia(makeFtyp('avis', ['avif', 'msf1']))).toMatchObject({
      mime: 'image/avif',
      ext: 'avif',
      isAnimated: true,
    });
    expect(sniffMedia(makeFtyp('avif', ['avis', 'mif1'])).isAnimated).toBe(true);
    expect(sniffMedia(makeFtyp('mif1', ['mif1', 'avif']))).toMatchObject({
      mime: 'image/avif',
      isAnimated: false,
    });
    expect(sniffMedia(makeFtyp('msf1', ['msf1', 'avis']))).toMatchObject({
      mime: 'image/avif',
      isAnimated: true,
    });

    // HEIC / generic mif1 without avif MUST remain unknown.
    expect(sniffMedia(makeFtyp('mif1', ['mif1', 'heic'])).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('mif1', ['mif1'])).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('msf1', ['msf1', 'hevc'])).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('heic', ['heic', 'mif1', 'avif'])).mime).toBe('unknown');

    // Extended 64-bit ftyp and extends-to-EOF (boxSize === 0).
    expect(sniffMedia(makeFtyp('avif', ['mif1'], { largeSize: { high: 0, low: 28 } })).mime).toBe(
      'image/avif',
    );
    expect(sniffMedia(makeFtyp('avif', [], { largeSize: { high: 0, low: 16 } })).mime).toBe(
      'unknown',
    );
    expect(sniffMedia(makeFtyp('avif', [], { boxSize: 0 })).mime).toBe('image/avif');
    expect(sniffMedia(makeFtyp('avif', [], { boxSize: 12 })).mime).toBe('unknown');

    // Brand 'avif' inside trailing mdat box MUST NOT leak past ftyp boxSize.
    const ftypPlusMdat = makeFtyp('qt  ', [], {
      trailing: concatBytes(u32be(16), ascii('mdat'), ascii('avifavif')),
    });
    expect(sniffMedia(ftypPlusMdat).mime).toBe('unknown');

    // Compatible brand scan capped at 256 brands (257th brand 'avif' must be ignored).
    const fillerBrands = Array.from({ length: 256 }, () => 'xxxx');
    const capped = makeFtyp('mif1', [...fillerBrands, 'avif'], { boxSize: 0 });
    expect(sniffMedia(capped).mime).toBe('unknown');

    // MP4 brands vs audio-only M4A.
    for (const brand of [
      'isom',
      'iso2',
      'iso3',
      'iso4',
      'iso5',
      'iso6',
      'mp41',
      'mp42',
      'M4V ',
      'avc1',
      'dash',
      'f4v ',
    ]) {
      const res = sniffMedia(makeFtyp(brand));
      assertMutualExclusivity(res, `MP4 brand ${brand}`);
      expect(res, `expected MP4 for ${brand}`).toMatchObject({
        mime: 'video/mp4',
        ext: 'mp4',
        isVideo: true,
        isAnimated: false,
      });
    }

    expect(sniffMedia(makeFtyp('M4A ', ['M4A ', 'isom', 'iso2'])).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('isom', ['isom', 'M4A '])).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('M4B ', ['M4B ', 'mp42'])).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('M4A ', ['M4A ', 'avc1'])).mime).toBe('video/mp4');
    expect(sniffMedia(makeFtyp('isom', ['isom', 'M4A ', 'M4V '])).mime).toBe('video/mp4');
    expect(sniffMedia(makeFtyp('qt  ')).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('ISOM')).mime).toBe('unknown');
    expect(sniffMedia(makeFtyp('m4v ')).mime).toBe('unknown');
  });

  it('sniffs HLS before error content types and rejects malformed playlists', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    for (const ct of [
      undefined,
      'text/plain; charset=utf-8',
      'application/vnd.apple.mpegurl',
      'application/x-mpegurl',
      'application/octet-stream',
    ]) {
      const res = sniffMedia(concatBytes(bom, ascii('  \r\n#EXTM3U\n#EXT-X-VERSION:3\n')), ct);
      assertMutualExclusivity(res, `HLS ${String(ct)}`);
      expect(res).toEqual({
        mime: 'application/x-mpegurl',
        ext: 'm3u8',
        isAnimated: false,
        isErrorPayload: false,
        isImage: false,
        isVideo: false,
        isHls: true,
      });
    }

    expect(sniffMedia(ascii('#EXTM3U')).isHls).toBe(true);
    expect(sniffMedia(ascii('#EXTM3U   \t\r\n#EXT-X-VERSION:3\n')).isHls).toBe(true);
    expect(sniffMedia(ascii('#EXTM3U   \t')).isHls).toBe(true);
    expect(sniffMedia(ascii('#EXTM3U <html>error</html>')).isHls).toBe(false);
    expect(sniffMedia(ascii('#EXTM3U\tnot-a-playlist')).isHls).toBe(false);
    expect(sniffMedia(ascii('#EXTM3U_FAKE')).isHls).toBe(false);
    expect(sniffMedia(ascii('#extm3u\n')).isHls).toBe(false);
    expect(sniffMedia(concatBytes([0xff, 0xfe], ascii('#EXTM3U\n'))).isHls).toBe(false);
    expect(sniffMedia(ascii('<html>#EXTM3U</html>')).isErrorPayload).toBe(true);
    expect(sniffMedia(ascii('hello\n#EXTM3U\n')).isHls).toBe(false);
  });

  it('detects fake-200 HTML, SVG, XML, JSON, and error Content-Type payloads', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const errorPayloads: Array<[string, Uint8Array, string?]> = [
      ['doctype', ascii('<!doctype html><html>'), 'image/jpeg'],
      ['DOCTYPE upper', ascii('  \n\t<!DOCTYPE HTML>'), undefined],
      ['BOM HTML', concatBytes(bom, ascii('<HTML><body>403</body></HTML>')), 'image/png'],
      ['head', ascii('<head><title>Nope</title></head>'), 'image/jpeg'],
      ['comment', ascii('<!-- error --><html>'), undefined],
      ['svg', ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/png'],
      ['xml', ascii('<?xml version="1.0"?><Error/>'), 'image/jpeg'],
      ['s3 error', ascii('<Error><Code>AccessDenied</Code></Error>'), 'image/jpeg'],
      ['bare AccessDenied', ascii('<AccessDenied>nope</AccessDenied>'), 'image/jpeg'],
      ['xml-stylesheet', ascii('<?xml-stylesheet type="text/xsl"?><root/>'), 'image/jpeg'],
      ['json obj', ascii('{"error":"forbidden"}'), 'image/jpeg'],
      ['json wide ws', ascii(`{${' '.repeat(128)}"error":"forbidden"}`), 'image/jpeg'],
      ['json max ws 4096', ascii(`{${' '.repeat(4095)}"error":1}`), 'image/jpeg'],
      ['json empty obj', ascii('{}'), undefined],
      ['json arr', concatBytes(bom, ascii(' [1, 2]')), 'application/json'],
      ['plain text CT', ascii('Access Denied'), 'text/plain; charset=utf-8'],
      ['1B json CT', new Uint8Array([0x7b]), 'application/json'],
    ];
    for (const [label, bytes, ct] of errorPayloads) {
      const res = sniffMedia(bytes, ct);
      assertMutualExclusivity(res, label);
      expect(res.isErrorPayload, `expected isErrorPayload for ${label}`).toBe(true);
      expect(res.mime, `expected unknown mime for ${label}`).toBe('unknown');
    }

    // Random binary starting with '{' should NOT be treated as JSON without error Content-Type.
    expect(sniffMedia(new Uint8Array([0x7b, 0xff, 0x10]), 'image/jpeg').isErrorPayload).toBe(false);
    // Tag prefix false-positive guard.
    expect(sniffMedia(ascii('<htmlx')).isErrorPayload).toBe(false);
    expect(sniffMedia(ascii('<accessdeniedx')).isErrorPayload).toBe(false);
  });

  it('handles subarrays with non-zero byteOffset identically to zero-offset buffers', () => {
    const samples: Array<[string, Uint8Array, string]> = [
      ['PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
      ['JPEG', new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]), 'image/jpeg'],
      [
        'WebP anim',
        makeWebp([{ fourCC: 'VP8X', payload: new Uint8Array([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }]),
        'image/webp',
      ],
      ['AVIF', makeFtyp('avif', ['mif1']), 'image/avif'],
      ['MP4', makeFtyp('isom', ['mp42']), 'video/mp4'],
      ['HLS', ascii('#EXTM3U\n#EXT-X-VERSION:3\n'), 'application/x-mpegurl'],
    ];
    for (const [label, raw, mime] of samples) {
      const sliced = withSubarrayOffset(raw, 17);
      expect(sliced.byteOffset).toBe(17);
      expect(sniffMedia(sliced).mime, `expected ${mime} for sliced ${label}`).toBe(mime);
    }
  });

  it('remains strictly pure with zero DOM, GM, Node, or forbidden bundle words', () => {
    const src = stripComments(readFileSync(resolve('src/core/magic-bytes.ts'), 'utf8'));
    expect(src).not.toMatch(
      /\b(?:window|document|location|navigator|localStorage|sessionStorage|process|Buffer|unsafeWindow)\b/,
    );
    expect(src).not.toMatch(/\bGM_[A-Za-z0-9_]+\b/);
    expect(src).not.toMatch(/\bjszip\b/i);
    expect(src).not.toMatch(/from\s+['"]\.\.\/(?:media|pinterest|ui)\//);
  });
});

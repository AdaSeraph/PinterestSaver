import { unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { SaverError } from '../../src/core/types';
import {
  DEFAULT_ZIP_MEMORY_WARN_BYTES,
  MAX_ZIP_FILENAME_UTF8_BYTES,
  createZipBundler,
} from '../../src/media/zip-bundler';

interface ZipEntryHeaderInfo {
  name: string;
  lfhFlags: number;
  lfhCompression: number;
  cdFlags: number;
  cdCompression: number;
}

function parseZipHeaders(zipBytes: Uint8Array): ZipEntryHeaderInfo[] {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const entries: ZipEntryHeaderInfo[] = [];

  let offset = 0;
  while (offset + 4 <= zipBytes.byteLength) {
    const sig = view.getUint32(offset, true);
    if (sig === 0x02014b50) {
      const cdFlags = view.getUint16(offset + 8, true);
      const cdCompression = view.getUint16(offset + 10, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);
      const name = decoder.decode(zipBytes.subarray(offset + 46, offset + 46 + nameLen));

      expect(view.getUint32(localHeaderOffset, true)).toBe(0x04034b50);
      const lfhFlags = view.getUint16(localHeaderOffset + 6, true);
      const lfhCompression = view.getUint16(localHeaderOffset + 8, true);

      entries.push({ name, lfhFlags, lfhCompression, cdFlags, cdCompression });
      offset += 46 + nameLen + extraLen + commentLen;
    } else {
      offset += 1;
    }
  }
  return entries;
}

function expectSaverError(fn: () => unknown, code: SaverError['code']): SaverError {
  try {
    fn();
    throw new Error(`Expected SaverError(${code}) but succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(SaverError);
    expect((err as SaverError).code).toBe(code);
    return err as SaverError;
  }
}

async function expectRejectSaverError(
  promise: Promise<unknown>,
  code: SaverError['code'],
): Promise<SaverError> {
  try {
    await promise;
    throw new Error(`Expected SaverError(${code}) rejection`);
  } catch (err) {
    expect(err).toBeInstanceOf(SaverError);
    expect((err as SaverError).code).toBe(code);
    return err as SaverError;
  }
}

describe('createZipBundler', () => {
  it('round-trips STORE (compression=0) archives with UTF-8 flag bit 11 and nested/empty entries', async () => {
    const bundler = createZipBundler();
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8]);
    const gif = new TextEncoder().encode('GIF89a\x01\x00\x01\x00;');
    const empty = new Uint8Array(0);
    const large = new Uint8Array(70_000);
    for (let i = 0; i < large.length; i += 1) {
      large[i] = i & 0xff;
    }

    expect(bundler.add('Ceramics/Mug_123.jpg', jpg)).toBe('Ceramics/Mug_123.jpg');
    expect(bundler.add('画板/测试_🎉.png', png)).toBe('画板/测试_🎉.png');
    expect(bundler.add('anim.gif', gif)).toBe('anim.gif');
    expect(bundler.add('sub/empty.bin', empty)).toBe('sub/empty.bin');
    expect(bundler.add('sub/.hidden', new Uint8Array([42]))).toBe('sub/.hidden');
    expect(bundler.add('a/b/large.bin', large)).toBe('a/b/large.bin');

    expect(bundler.entryCount).toBe(6);
    expect(bundler.sizeBytes).toBe(
      jpg.byteLength + png.byteLength + gif.byteLength + empty.byteLength + 1 + large.byteLength,
    );
    expect(bundler.finalized).toBe(false);
    expect(bundler.aborted).toBe(false);

    const blob = await bundler.finalize();
    expect(blob.type).toBe('application/zip');
    expect(bundler.finalized).toBe(true);

    const zipBytes = new Uint8Array(await blob.arrayBuffer());
    const unpacked = unzipSync(zipBytes);
    expect(unpacked['Ceramics/Mug_123.jpg']).toEqual(jpg);
    expect(unpacked['画板/测试_🎉.png']).toEqual(png);
    expect(unpacked['anim.gif']).toEqual(gif);
    expect(unpacked['sub/empty.bin']).toEqual(empty);
    expect(unpacked['sub/.hidden']).toEqual(new Uint8Array([42]));
    expect(unpacked['a/b/large.bin']).toEqual(large);

    const headers = parseZipHeaders(zipBytes);
    expect(headers).toHaveLength(6);
    for (const h of headers) {
      expect(h.lfhCompression).toBe(0);
      expect(h.cdCompression).toBe(0);
    }

    const utf8Entry = headers.find((h) => h.name === '画板/测试_🎉.png');
    expect(utf8Entry).toBeDefined();
    expect((utf8Entry!.lfhFlags & 0x0800) !== 0).toBe(true);
    expect((utf8Entry!.cdFlags & 0x0800) !== 0).toBe(true);

    const asciiEntry = headers.find((h) => h.name === 'Ceramics/Mug_123.jpg');
    expect(asciiEntry).toBeDefined();
    expect((asciiEntry!.cdFlags & 0x0800) === 0).toBe(true);
  });

  it('deduplicates colliding entry paths case-insensitively and preserves long UTF-8 stem bounds', async () => {
    const bundler = createZipBundler({ maxStemBytes: 180 });
    expect(bundler.add('Board/Pic.jpg', new Uint8Array([1]))).toBe('Board/Pic.jpg');
    expect(bundler.add('board/pic.JPG', new Uint8Array([2]))).toBe('board/pic (2).JPG');
    expect(bundler.add('BOARD/PIC.jpg', new Uint8Array([3]))).toBe('BOARD/PIC (3).jpg');

    const longStem = '图'.repeat(60); // 180 UTF-8 bytes
    const firstLong = bundler.add(`${longStem}.png`, new Uint8Array([4]));
    const secondLong = bundler.add(`${longStem}.png`, new Uint8Array([5]));
    expect(firstLong).toBe(`${longStem}.png`);
    expect(secondLong).not.toBe(firstLong);
    const secondStem = secondLong.slice(0, -4);
    expect(new TextEncoder().encode(secondStem).byteLength).toBeLessThanOrEqual(180);

    const blob = await bundler.finalize();
    const unpacked = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(unpacked['Board/Pic.jpg']).toEqual(new Uint8Array([1]));
    expect(unpacked['board/pic (2).JPG']).toEqual(new Uint8Array([2]));
    expect(unpacked['BOARD/PIC (3).jpg']).toEqual(new Uint8Array([3]));
    expect(unpacked[firstLong]).toEqual(new Uint8Array([4]));
    expect(unpacked[secondLong]).toEqual(new Uint8Array([5]));
  });

  it('rejects invalid, traversal, control, drive/ADS, oversized, and colliding file/dir paths without mutating state', async () => {
    const bundler = createZipBundler();
    const badPaths = [
      '',
      '.',
      '..',
      '../evil.jpg',
      'a/../b.jpg',
      'a/./b.jpg',
      'a/..',
      '/abs.jpg',
      'dir/',
      'a//b.jpg',
      'a/ /b.jpg',
      'a\\b.jpg',
      'C:/foo.jpg',
      'C:foo.jpg',
      'a/b:stream.jpg',
      'a\0b.jpg',
      'a\nb.jpg',
      'a\x1fb.jpg',
      'a\x7fb.jpg',
      'a\x85b.jpg',
      'a\u202eb.jpg',
      'a'.repeat(MAX_ZIP_FILENAME_UTF8_BYTES + 1),
    ];

    for (const bad of badPaths) {
      expectSaverError(() => bundler.add(bad, new Uint8Array([1])), 'DOWNLOAD_FAILED');
    }
    expect(bundler.entryCount).toBe(0);
    expect(bundler.sizeBytes).toBe(0);

    // Path that fits at 65535 bytes on first add, then overflows on dedup " (2)"
    const wideBundler = createZipBundler({ maxStemBytes: MAX_ZIP_FILENAME_UTF8_BYTES + 100 });
    const maxExact = `${'a'.repeat(MAX_ZIP_FILENAME_UTF8_BYTES - 4)}.jpg`;
    expect(new TextEncoder().encode(maxExact).byteLength).toBe(MAX_ZIP_FILENAME_UTF8_BYTES);
    wideBundler.add(maxExact, new Uint8Array([7]));
    expectSaverError(() => wideBundler.add(maxExact, new Uint8Array([8])), 'DOWNLOAD_FAILED');
    expect(wideBundler.entryCount).toBe(1);

    // File-vs-directory prefix collisions (both directions, case-insensitive)
    bundler.add('foo/bar.jpg', new Uint8Array([1]));
    expectSaverError(() => bundler.add('FOO', new Uint8Array([2])), 'DOWNLOAD_FAILED');
    bundler.add('baz', new Uint8Array([3]));
    expectSaverError(() => bundler.add('BAZ/child.jpg', new Uint8Array([4])), 'DOWNLOAD_FAILED');

    expect(bundler.entryCount).toBe(2);
    expect(bundler.sizeBytes).toBe(2);

    const blob = await bundler.finalize();
    const unpacked = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(Object.keys(unpacked).sort()).toEqual(['baz', 'foo/bar.jpg'].sort());
  });

  it('isolates archived bytes from caller mutations, subarray views, and non-Uint8Array inputs', async () => {
    const bundler = createZipBundler();
    const mutable = new Uint8Array([10, 20, 30, 40]);
    bundler.add('mutable.bin', mutable);
    mutable[0] = 99;
    mutable[3] = 88;

    const backing = new Uint8Array([0xff, 0xff, 1, 2, 3, 0xee, 0xee]);
    const view = backing.subarray(2, 5);
    bundler.add('slice.bin', view);
    view[1] = 77;

    expectSaverError(
      () => bundler.add('bad.bin', 'not-bytes' as unknown as Uint8Array),
      'DOWNLOAD_FAILED',
    );
    expect(bundler.entryCount).toBe(2);

    const blob = await bundler.finalize();
    const unpacked = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(unpacked['mutable.bin']).toEqual(new Uint8Array([10, 20, 30, 40]));
    expect(unpacked['slice.bin']).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('enforces state machine rules for empty finalize, double finalize, add after finalize, and abort', async () => {
    const bundler = createZipBundler();
    await expectRejectSaverError(bundler.finalize(), 'DOWNLOAD_FAILED');
    expect(bundler.finalized).toBe(false);

    // Still open after empty finalize rejection
    bundler.add('ok.bin', new Uint8Array([1, 2]));
    const blob = await bundler.finalize();
    expect(blob.size).toBeGreaterThan(0);
    expect(bundler.finalized).toBe(true);

    await expectRejectSaverError(bundler.finalize(), 'DOWNLOAD_FAILED');
    expectSaverError(() => bundler.add('late.bin', new Uint8Array([3])), 'DOWNLOAD_FAILED');

    // Abort after finalize is a no-op
    bundler.abort();
    expect(bundler.finalized).toBe(true);
    expect(bundler.aborted).toBe(false);

    // Abort before finalize is idempotent and clears state
    const aborted = createZipBundler();
    aborted.add('temp.bin', new Uint8Array(32));
    expect(aborted.entryCount).toBe(1);
    aborted.abort();
    aborted.abort();
    expect(aborted.aborted).toBe(true);
    expect(aborted.entryCount).toBe(0);
    expect(aborted.sizeBytes).toBe(0);
    expectSaverError(() => aborted.add('after.bin', new Uint8Array([1])), 'ABORTED');
    await expectRejectSaverError(aborted.finalize(), 'ABORTED');
  });

  it('fires onMemoryWarning strictly once when crossing threshold and survives throwing listeners', async () => {
    expect(DEFAULT_ZIP_MEMORY_WARN_BYTES).toBe(500 * 1024 * 1024);

    const warn = vi.fn(() => {
      throw new Error('listener exploded');
    });
    const bundler = createZipBundler({ memoryWarnBytes: 100, onMemoryWarning: warn });

    bundler.add('exact.bin', new Uint8Array(100));
    expect(warn).not.toHaveBeenCalled();

    bundler.add('cross.bin', new Uint8Array(1));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(101);

    bundler.add('more.bin', new Uint8Array(50));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(bundler.entryCount).toBe(3);
    expect(bundler.sizeBytes).toBe(151);

    const blob = await bundler.finalize();
    expect(blob.size).toBeGreaterThan(151);
  });
});

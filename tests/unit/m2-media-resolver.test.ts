import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createMediaResolver,
  extractImageHashesFromPin,
  extractMediaDescriptors,
  isAllowedPinimgImageUrl,
  mergeRawPinData,
  type ResolvedVideoAssetWithMeta,
} from '../../src/core/media-resolver';
import {
  type HttpClient,
  type HttpResponse,
  type PinSummary,
  type RawPinData,
  SaverError,
} from '../../src/core/types';
import { selectBestVideo } from '../../src/media/video-selector';

const HASH_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HASH_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HASH_C = 'cccccccccccccccccccccccccccccccc';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const GIF_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;');
const HTML_BYTES = new TextEncoder().encode('<!doctype html><html>404</html>');

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function makeHttp(routes: Record<string, Partial<HttpResponse<Uint8Array>> | Error>): {
  http: HttpClient;
  calledUrls: string[];
} {
  const calledUrls: string[] = [];
  const http: HttpClient = {
    async getText() {
      throw new Error('unexpected getText');
    },
    async head() {
      throw new Error('unexpected head');
    },
    async getBytes(url: string) {
      calledUrls.push(url);
      const entry = routes[url];
      if (!entry) {
        return { ok: false, status: 404, url, headers: {}, body: new Uint8Array(0) };
      }
      if (entry instanceof Error) {
        throw entry;
      }
      return {
        ok: entry.ok ?? true,
        status: entry.status ?? 200,
        url: entry.url ?? url,
        headers: entry.headers ?? {},
        body: entry.body ?? new Uint8Array(0),
      };
    },
  };
  return { http, calledUrls };
}

function makeSummary(overrides?: Partial<PinSummary>): PinSummary {
  return {
    pinId: '15762667477554823',
    pinIdKind: 'numeric',
    sourceLabel: 'Home',
    thumbnailUrl: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
    ...overrides,
  };
}

describe('media-resolver strict originals waterfall', () => {
  it('prefers images.orig.url with mismatched PNG hash (gallery-dl#8597), retains bytes, and uses magic-byte MIME/ext truth', async () => {
    const origUrl = `https://i.pinimg.com/originals/cc/dd/${HASH_B}.jpg`; // URL lies .jpg, bytes are PNG!
    const cached: RawPinData = {
      id: '15762667477554823',
      title: 'True PNG',
      board: { name: 'Art' },
      pinner: { username: 'creator' },
      images: {
        orig: { url: origUrl, width: 2400, height: 3200 },
        '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` },
      },
    };
    const { http, calledUrls } = makeHttp({
      [origUrl]: { headers: { 'content-type': 'application/octet-stream' }, body: PNG_BYTES },
    });
    const fetchPin = vi.fn();
    const resolver = createMediaResolver({
      http,
      getCachedPin: () => cached,
      apiClient: { fetchPin },
      selectVideo: selectBestVideo,
    });

    const result = await resolver.resolvePin(makeSummary());
    expect(fetchPin).not.toHaveBeenCalled();
    expect(calledUrls).toEqual([origUrl]);
    expect(result.pinType).toBe('image');
    expect(result.title).toBe('True PNG');
    expect(result.boardName).toBe('Art');
    expect(result.author).toBe('creator');
    expect(result.assets).toHaveLength(1);
    expect(result.slotErrors).toBeUndefined();
    expect(result.assets[0]).toMatchObject({
      kind: 'image',
      originalUrl: origUrl,
      mime: 'image/png',
      ext: 'png',
      width: 2400,
      height: 3200,
      bytes: PNG_BYTES,
    });
  });

  it('uses imageHash cache lookup to resolve obfuscated e1_... pins without calling API', async () => {
    const origUrl = `https://i.pinimg.com/originals/cc/dd/${HASH_B}.png`;
    const cachedByHash: RawPinData = {
      id: '987654321',
      images: {
        orig: { url: origUrl },
        '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` },
      },
    };
    const { http, calledUrls } = makeHttp({
      [origUrl]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const fetchPin = vi.fn();
    const resolver = createMediaResolver({
      http,
      getCachedPin: () => undefined,
      getCachedByImageHash: (hash) => (hash === HASH_A ? cachedByHash : undefined),
      apiClient: { fetchPin },
      selectVideo: selectBestVideo,
    });

    const res = await resolver.resolvePin(
      makeSummary({ pinId: 'e1_obfuscated', pinIdKind: 'obfuscated' }),
    );
    expect(fetchPin).not.toHaveBeenCalled();
    expect(calledUrls).toEqual([origUrl]);
    expect(res.pinId).toBe('e1_obfuscated');
    expect(res.assets[0]?.kind).toBe('image');
  });

  it('skips API for obfuscated e1_... IDs when no numeric cache exists', async () => {
    const { http, calledUrls } = makeHttp({});
    const fetchPin = vi.fn();
    const resolver = createMediaResolver({
      http,
      getCachedPin: () => undefined,
      apiClient: { fetchPin },
    });

    await expect(
      resolver.resolvePin(makeSummary({ pinId: 'e1_only', pinIdKind: 'obfuscated' })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    expect(fetchPin).not.toHaveBeenCalled();
    // Never requests 736x or vwebp thumbnail URLs!
    expect(calledUrls.every((u) => u.includes('/originals/'))).toBe(true);
  });

  it('rejects post-redirect non-original URLs, fake-200 HTML, and polyglot video/text Content-Types', async () => {
    const urlRedirect = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    const urlHtml = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg`;
    const urlPolyglot = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.gif`;
    const urlVideoCt = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.webp`;
    const { http, calledUrls } = makeHttp({
      [urlRedirect]: {
        url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
        headers: { 'content-type': 'image/jpeg' },
        body: JPEG_BYTES,
      },
      [urlHtml]: {
        headers: { 'content-type': 'image/jpeg' },
        body: HTML_BYTES,
      },
      [urlPolyglot]: {
        headers: { 'content-type': 'text/html' },
        body: GIF_BYTES,
      },
      [urlVideoCt]: {
        headers: { 'content-type': 'video/mp4' },
        body: JPEG_BYTES,
      },
    });
    const resolver = createMediaResolver({
      http,
      getCachedPin: () => undefined,
    });

    try {
      await resolver.resolvePin(
        makeSummary({ thumbnailUrl: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.png` }),
      );
      expect.unreachable('should have thrown ORIGINAL_NOT_FOUND');
    } catch (err) {
      expect(err).toBeInstanceOf(SaverError);
      const saverErr = err as SaverError;
      expect(saverErr.code).toBe('ORIGINAL_NOT_FOUND');
      const reasons = saverErr.details?.attempts?.map((a) => a.reason) ?? [];
      expect(reasons).toContain('rejected_post_redirect_non_original');
      expect(reasons).toContain('error_payload');
      expect(reasons).toContain('rejected_content_type:text/html');
      expect(reasons).toContain('rejected_content_type:video/mp4');
    }
    expect(
      calledUrls.some(
        (u) => u.includes('/736x/') || u.includes('/1200x/') || u.includes('/vwebp/'),
      ),
    ).toBe(false);
  });

  it('performs second-chance lazy API fetch when initial valid orig.url returns 404', async () => {
    const staleOrig = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    const freshOrig = `https://i.pinimg.com/originals/cc/dd/${HASH_C}.png`;
    const { http } = makeHttp({
      [staleOrig]: { ok: false, status: 404 },
      [freshOrig]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const fetchPin = vi.fn(async () => ({
      id: '15762667477554823',
      images: { orig: { url: freshOrig } },
    }));
    const resolver = createMediaResolver({
      http,
      getCachedPin: () => ({ id: '15762667477554823', images: { orig: { url: staleOrig } } }),
      apiClient: { fetchPin },
    });

    const res = await resolver.resolvePin(makeSummary());
    expect(fetchPin).toHaveBeenCalledTimes(1);
    expect(res.assets[0]?.kind).toBe('image');
    if (res.assets[0]?.kind === 'image') {
      expect(res.assets[0].originalUrl).toBe(freshOrig);
    }

    // Multi-slot carousel lazy API refresh updates sibling slots AND appends grown slides (2 -> 3) with 1 API call.
    const stale0 = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.png`;
    const stale1 = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;
    const fresh0 = `https://i.pinimg.com/originals/cc/cc/${HASH_A}.png`;
    const fresh1 = `https://i.pinimg.com/originals/cc/cc/${HASH_B}.png`;
    const fresh2 = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const { http: httpCarousel } = makeHttp({
      [stale0]: { ok: false, status: 404 },
      [stale1]: { ok: false, status: 404 },
      [fresh0]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      [fresh1]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      [fresh2]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const fetchCarousel = vi.fn(async () => ({
      id: '15762667477554823',
      carousel_data: {
        carousel_slots: [
          { images: { orig: { url: fresh0 } } },
          { images: { orig: { url: fresh1 } } },
          { images: { orig: { url: fresh2 } } },
        ],
      },
    }));
    const carouselRefreshResolver = createMediaResolver({
      http: httpCarousel,
      getCachedPin: () => ({
        id: '15762667477554823',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: stale0 } } },
            { images: { orig: { url: stale1 } } },
          ],
        },
      }),
      apiClient: { fetchPin: fetchCarousel },
    });
    const refreshedCarousel = await carouselRefreshResolver.resolvePin(
      makeSummary({ mediaHint: 'carousel' }),
    );
    expect(fetchCarousel).toHaveBeenCalledTimes(1);
    expect(refreshedCarousel.slotErrors).toBeUndefined();
    expect(refreshedCarousel.assets.map((a) => [a.mediaIndex, a.totalMedia, a.mediaKey])).toEqual([
      [0, 3, 'carousel:0'],
      [1, 3, 'carousel:1'],
      [2, 3, 'carousel:2'],
    ]);

    // Single-image lazy API refresh propagates isGifHint + fallbackVideoList + refreshed dimensions.
    const staleSingle = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg`;
    const freshGif = `https://i.pinimg.com/originals/cc/dd/${HASH_C}.gif`;
    const fallbackMp4 = 'https://v1.pinimg.com/videos/mc/720p/cc/dd/anim.mp4';
    const { http: httpGifRefresh } = makeHttp({
      [staleSingle]: { ok: false, status: 404 },
      [freshGif]: { ok: false, status: 404 },
    });
    const gifRefreshResolver = createMediaResolver({
      http: httpGifRefresh,
      getCachedPin: () => ({
        id: '15762667477554823',
        is_gif: false,
        images: { orig: { url: staleSingle } },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '15762667477554823',
          is_gif: true,
          images: { orig: { url: freshGif } },
          videos: { video_list: { V_720P: { url: fallbackMp4, width: 720, height: 720 } } },
        }),
      },
      selectVideo: selectBestVideo,
    });
    const gifRefreshRes = await gifRefreshResolver.resolvePin(makeSummary());
    expect(gifRefreshRes.pinType).toBe('gif');
    expect((gifRefreshRes.assets[0] as ResolvedVideoAssetWithMeta).isGifVideo).toBe(true);
    expect((gifRefreshRes.assets[0] as ResolvedVideoAssetWithMeta).url).toBe(fallbackMp4);
  });

  it('handles GIF pins: true orig.gif, fallback to MP4 when orig.gif fails, and silent MP4-backed GIF', async () => {
    const gifUrl = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.gif`;
    const mp4Url = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/anim.mp4';

    // Case 1: orig.gif fails (even when static .jpg poster returns 200 JPEG!) -> falls back to animated MP4.
    const staticPosterJpg = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg`;
    const { http: httpFailGif, calledUrls: failGifCalls } = makeHttp({
      [gifUrl]: { ok: false, status: 404 },
      [staticPosterJpg]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const resolverFallback = createMediaResolver({
      http: httpFailGif,
      getCachedPin: () => ({
        id: '15762667477554823',
        is_gif: true,
        images: { orig: { url: gifUrl } },
        videos: {
          video_list: {
            V_EVIL_4K: { url: 'https://cdn.example.com/4k.mp4', width: 3840, height: 2160 },
            V_720P: { url: mp4Url, width: 720, height: 720 },
          },
        },
      }),
      selectVideo: selectBestVideo,
    });
    const fallbackRes = await resolverFallback.resolvePin(makeSummary({ mediaHint: 'gif' }));
    expect(failGifCalls).toEqual([gifUrl]);
    expect(fallbackRes.pinType).toBe('gif');
    const fallbackAsset = fallbackRes.assets[0] as ResolvedVideoAssetWithMeta;
    expect(fallbackAsset.kind).toBe('video');
    expect(fallbackAsset.streamType).toBe('mp4');
    expect(fallbackAsset.url).toBe(mp4Url);
    expect(fallbackAsset.isGifVideo).toBe(true);
    expect(fallbackAsset.fallbackAttempts?.length).toBeGreaterThan(0);

    // Case 1b: .gif URL serving static JPEG bytes is rejected with rejected_static_poster_for_gif -> MP4 wins!
    const { http: httpStaticAtGif } = makeHttp({
      [gifUrl]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const staticAtGifRes = await createMediaResolver({
      http: httpStaticAtGif,
      getCachedPin: () => ({
        id: '15762667477554823',
        is_gif: true,
        images: { orig: { url: gifUrl } },
        videos: { video_list: { V_720P: { url: mp4Url, width: 720, height: 720 } } },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'gif' }));
    expect(staticAtGifRes.pinType).toBe('gif');
    const staticFallbackAsset = staticAtGifRes.assets[0] as ResolvedVideoAssetWithMeta;
    expect(staticFallbackAsset.kind).toBe('video');
    expect(staticFallbackAsset.fallbackAttempts?.map((a) => a.reason)).toContain(
      'rejected_static_poster_for_gif',
    );

    // Case 2: no .gif original, only JPG poster + videos.video_list -> emits MP4 directly, never frozen poster!
    const { http: httpPoster, calledUrls: posterCalls } = makeHttp({});
    const resolverSilentMp4 = createMediaResolver({
      http: httpPoster,
      getCachedPin: () => ({
        id: '15762667477554823',
        is_gif: true,
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
        videos: { video_list: { V_EXP7: { url: mp4Url, width: 480, height: 480 } } },
      }),
      selectVideo: selectBestVideo,
    });
    const silentRes = await resolverSilentMp4.resolvePin(makeSummary({ mediaHint: 'gif' }));
    expect(posterCalls).toEqual([]);
    expect(silentRes.pinType).toBe('gif');
    expect((silentRes.assets[0] as ResolvedVideoAssetWithMeta).isGifVideo).toBe(true);
  });

  it('handles HLS-only video pins, rejects non-pinimg video URLs, and preserves partial carousel indices & slotErrors', async () => {
    const hlsUrl = 'https://v1.pinimg.com/videos/mc/hls/aa/bb/master.m3u8';
    const { http } = makeHttp({
      [`https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`]: { body: PNG_BYTES },
      [`https://i.pinimg.com/originals/cc/dd/${HASH_C}.jpg`]: { body: JPEG_BYTES },
    });

    const hlsResolver = createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        videos: { video_list: { V_HLSV4: { url: hlsUrl, width: 720, height: 1280 } } },
      }),
      selectVideo: selectBestVideo,
    });
    const hlsRes = await hlsResolver.resolvePin(makeSummary({ mediaHint: 'video' }));
    expect(hlsRes.pinType).toBe('video');
    expect(hlsRes.assets[0]).toMatchObject({
      kind: 'video',
      streamType: 'hls',
      url: hlsUrl,
      mime: 'application/x-mpegurl',
      ext: 'mp4',
    });

    // Reject external non-pinimg video URL when no valid pinimg sibling exists,
    // and select lower-res valid pinimg MP4 / HLS when external 4K entry is also present.
    const externalVideoResolver = createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        videos: { video_list: { V_720P: { url: 'https://cdn.example.com/evil.mp4' } } },
      }),
      selectVideo: selectBestVideo,
    });
    await expect(
      externalVideoResolver.resolvePin(makeSummary({ mediaHint: 'video' })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });

    const pinimg720 = 'https://v1.pinimg.com/videos/mc/720p/real.mp4';
    const mixedHostVideo = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        videos: {
          video_list: {
            V_EVIL_4K: { url: 'https://evil.com/4k.mp4', width: 3840, height: 2160 },
            V_PINIMG_720: { url: pinimg720, width: 720, height: 1280 },
          },
        },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'video' }));
    expect(mixedHostVideo.assets[0]).toMatchObject({ kind: 'video', url: pinimg720 });

    // Tightened isValidPinimgVideoUrl rejects leading/trailing hyphens, non-video extensions, and smuggled queries.
    const badCustomUrls = [
      'https://-bad.pinimg.com/videos/a.mp4',
      'https://bad-.pinimg.com/videos/a.mp4',
      'https://v1.pinimg.com/videos/evil.jpg',
      'https://v1.pinimg.com/videos/a.mp4?format=%256d3u8',
    ];
    for (const badUrl of badCustomUrls) {
      await expect(
        createMediaResolver({
          http,
          getCachedPin: () => ({
            id: '15762667477554823',
            videos: { video_list: { V: { url: 'https://v1.pinimg.com/videos/ok.mp4' } } },
          }),
          selectVideo: () => ({ streamType: 'mp4', url: badUrl }),
        }).resolvePin(makeSummary({ mediaHint: 'video' })),
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }

    // Partial 3-slide carousel: slots 0 & 2 succeed, slot 1 fails -> preserve indices 0, 2 and totalMedia 3!
    const carouselResolver = createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png` } } },
            { images: { orig: { url: `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png` } } },
            { images: { orig: { url: `https://i.pinimg.com/originals/cc/dd/${HASH_C}.jpg` } } },
          ],
        },
      }),
      selectVideo: selectBestVideo,
    });
    const carouselRes = await carouselResolver.resolvePin(makeSummary({ mediaHint: 'carousel' }));
    expect(carouselRes.pinType).toBe('carousel');
    expect(carouselRes.assets.map((a) => [a.mediaIndex, a.totalMedia, a.mediaKey])).toEqual([
      [0, 3, 'carousel:0'],
      [2, 3, 'carousel:2'],
    ]);
    expect(carouselRes.slotErrors).toHaveLength(1);
    expect(carouselRes.slotErrors?.[0]).toMatchObject({
      mediaIndex: 1,
      totalMedia: 3,
      mediaKey: 'carousel:1',
      code: 'ORIGINAL_NOT_FOUND',
    });

    // Carousel video slot carrying genuine poster JPG emits video (not frozen poster JPG).
    const carouselVideoWithPoster = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        carousel_data: {
          carousel_slots: [
            {
              images: { orig: { url: `https://i.pinimg.com/originals/cc/dd/${HASH_C}.jpg` } },
              video_list: { V_720P: { url: pinimg720, width: 720, height: 1280 } },
            },
          ],
        },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'carousel' }));
    expect(carouselVideoWithPoster.assets[0]).toMatchObject({
      kind: 'video',
      streamType: 'mp4',
      url: pinimg720,
    });

    // Story empty video_list: {} block must NOT shadow valid page.video.video_list;
    // /vwebp/-only story block emits failing slot instead of dropping silently.
    const storyRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        story_pin_data: {
          pages: [
            {
              blocks: [{ type: 'video', video_list: {} }],
              video: { video_list: { V_720P: { url: pinimg720, width: 720, height: 1280 } } },
            },
            {
              blocks: [
                {
                  image: {
                    images: {
                      '736x': { url: `https://i.pinimg.com/vwebp/736x/aa/bb/${HASH_A}.webp` },
                    },
                  },
                },
              ],
            },
          ],
        },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'story' }));
    expect(storyRes.assets).toHaveLength(1);
    expect(storyRes.assets[0]).toMatchObject({ kind: 'video', url: pinimg720, totalMedia: 2 });
    expect(storyRes.slotErrors).toHaveLength(1);
    expect(storyRes.slotErrors?.[0]).toMatchObject({
      mediaIndex: 1,
      totalMedia: 2,
      code: 'ORIGINAL_NOT_FOUND',
    });

    // Image slot rejects HLS Content-Type and HTTP 206 Partial Content.
    const urlHlsCt = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    const url206 = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg`;
    const { http: httpBadStatus } = makeHttp({
      [urlHlsCt]: { headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: PNG_BYTES },
      [url206]: { status: 206, headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    try {
      await createMediaResolver({ http: httpBadStatus, getCachedPin: () => undefined }).resolvePin(
        makeSummary({ thumbnailUrl: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.png` }),
      );
      expect.unreachable('should reject HLS CT and 206');
    } catch (err) {
      const reasons = (err as SaverError).details?.attempts?.map((a) => a.reason) ?? [];
      expect(reasons).toContain('rejected_content_type:application/vnd.apple.mpegurl');
      expect(reasons).toContain('http_206');
    }

    // extractIndexableHashFromUrl ignores banned shardPath segments (e.g. /736x/avatars/<hash>.jpg).
    const avatarShardHash = vi.fn();
    await expect(
      createMediaResolver({
        http,
        getCachedPin: () => undefined,
        getCachedByImageHash: avatarShardHash,
      }).resolvePin(
        makeSummary({ thumbnailUrl: `https://i.pinimg.com/736x/avatars/${HASH_A}.jpg` }),
      ),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    expect(avatarShardHash).not.toHaveBeenCalled();
  });

  it('aborts immediately on pre-aborted signal, eager API abort, post-fetch abort, and handles soft-404 cleanly', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const { http } = makeHttp({});
    const resolver = createMediaResolver({
      http,
      getCachedPin: () => undefined,
      getPageMeta: () => ({ isSoft404Candidate: true }),
    });

    await expect(resolver.resolvePin(makeSummary(), preAborted.signal)).rejects.toMatchObject({
      code: 'ABORTED',
    });

    // Abort fired during eager API returning null with 0 descriptors MUST throw ABORTED.
    const apiAbortCtrl = new AbortController();
    await expect(
      createMediaResolver({
        http,
        getCachedPin: () => undefined,
        apiClient: {
          async fetchPin() {
            apiAbortCtrl.abort();
            return null;
          },
        },
      }).resolvePin(makeSummary({ thumbnailUrl: undefined }), apiAbortCtrl.signal),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    // Abort fired during HTTP 200 OK getBytes MUST throw ABORTED instead of returning asset.
    const fetchAbortCtrl = new AbortController();
    const origUrl = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    await expect(
      createMediaResolver({
        http: {
          async getText() {
            throw new Error('unexpected');
          },
          async head() {
            throw new Error('unexpected');
          },
          async getBytes(url) {
            fetchAbortCtrl.abort();
            return {
              ok: true,
              status: 200,
              url,
              headers: { 'content-type': 'image/png' },
              body: PNG_BYTES,
            };
          },
        },
        getCachedPin: () => ({ id: '15762667477554823', images: { orig: { url: origUrl } } }),
      }).resolvePin(makeSummary(), fetchAbortCtrl.signal),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    await expect(
      resolver.resolvePin(makeSummary({ thumbnailUrl: undefined })),
    ).rejects.toMatchObject({
      code: 'ORIGINAL_NOT_FOUND',
      message: expect.stringContaining('soft-404'),
    });
  });

  it('remains strictly pure with zero DOM, GM, Node, or forbidden cross-layer imports', () => {
    const src = stripComments(readFileSync(resolve('src/core/media-resolver.ts'), 'utf8'));
    expect(src).not.toMatch(
      /\b(?:window|document|location|navigator|localStorage|sessionStorage|process|Buffer|unsafeWindow)\b/,
    );
    expect(src).not.toMatch(/\bGM_[A-Za-z0-9_]+\b/);
    expect(src).not.toMatch(/\bjszip\b/i);
    expect(src).not.toMatch(/from\s+['"]\.\.\/(?:media|pinterest|ui)\//);
  });

  it('restarts cleanly across story mediaKey transitions without inflating totalMedia or emitting phantom slotErrors (W2-02 / BUG-W2-1)', async () => {
    const stale0 = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.png`;
    const stale1 = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;
    const fresh0 = `https://i.pinimg.com/originals/cc/cc/${HASH_A}.png`;
    const fresh1 = `https://i.pinimg.com/originals/cc/cc/${HASH_B}.png`;
    const page0Mp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/page0.mp4';

    // Case A: story:0:block:0 -> story:0:video
    const { http: httpBlockToVideo } = makeHttp({
      [stale0]: { ok: false, status: 404 },
      [stale1]: { ok: false, status: 404 },
      [fresh1]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const blockToVideoRes = await createMediaResolver({
      http: httpBlockToVideo,
      getCachedPin: () => ({
        id: '15762667477554823',
        story_pin_data: {
          pages: [
            { blocks: [{ image: { images: { orig: { url: stale0 } } } }] },
            { blocks: [{ image: { images: { orig: { url: stale1 } } } }] },
          ],
        },
      }),
      apiClient: {
        async fetchPin() {
          return {
            id: '15762667477554823',
            story_pin_data: {
              pages: [
                {
                  blocks: [{ type: 'video', video_list: {} }],
                  video: { video_list: { V_720P: { url: page0Mp4, width: 720, height: 1280 } } },
                },
                { blocks: [{ image: { images: { orig: { url: fresh1 } } } }] },
              ],
            },
          };
        },
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'story' }));
    expect(blockToVideoRes.slotErrors).toBeUndefined();
    expect(
      blockToVideoRes.assets.map((a) => [a.kind, a.mediaIndex, a.totalMedia, a.mediaKey]),
    ).toEqual([
      ['video', 0, 2, 'story:0:video'],
      ['image', 1, 2, 'story:1:block:0'],
    ]);

    // Case B: story:N:image -> story:N:block:0 reusing cached stale1 with 0 duplicate fetches
    const { http: httpImageToBlock, calledUrls: imageToBlockCalls } = makeHttp({
      [stale0]: { ok: false, status: 404 },
      [stale1]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      [fresh0]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const imageToBlockRes = await createMediaResolver({
      http: httpImageToBlock,
      getCachedPin: () => ({
        id: '15762667477554823',
        story_pin_data: {
          pages: [{ images: { orig: { url: stale0 } } }, { images: { orig: { url: stale1 } } }],
        },
      }),
      apiClient: {
        async fetchPin() {
          return {
            id: '15762667477554823',
            story_pin_data: {
              pages: [
                { blocks: [{ type: 'image', image: { images: { orig: { url: fresh0 } } } }] },
                { blocks: [{ type: 'image', image: { images: { orig: { url: stale1 } } } }] },
              ],
            },
          };
        },
      },
    }).resolvePin(makeSummary({ mediaHint: 'story' }));
    expect(imageToBlockRes.slotErrors).toBeUndefined();
    expect(
      imageToBlockRes.assets.map((a) => [a.kind, a.mediaIndex, a.totalMedia, a.mediaKey]),
    ).toEqual([
      ['image', 0, 2, 'story:0:block:0'],
      ['image', 1, 2, 'story:1:block:0'],
    ]);
    expect(imageToBlockCalls.filter((u) => u === stale1)).toHaveLength(1);
  });

  it('isolates requireAnimated rejections from non-GIF siblings/upgrades (W2-03) and reuses succeeded URLs for duplicate carousel slots (BUG-W2-3)', async () => {
    const gifUrl = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.gif`;
    const mp4Url = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/anim.mp4';
    const origA = `https://i.pinimg.com/originals/aa/bb/${HASH_B}.png`;

    // W2-03 Case 1: GIF slot + static sibling sharing same orig.gif URL serving 200 image/jpeg
    const { http: httpGifSibling, calledUrls: siblingCalls } = makeHttp({
      [gifUrl]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const siblingRes = await createMediaResolver({
      http: httpGifSibling,
      getCachedPin: () => ({
        id: '15762667477554823',
        carousel_data: {
          carousel_slots: [
            {
              is_gif: true,
              images: { orig: { url: gifUrl } },
              video_list: { V_720P: { url: mp4Url, width: 720, height: 720 } },
            },
            {
              images: { orig: { url: gifUrl } },
            },
          ],
        },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'carousel' }));
    expect(siblingRes.slotErrors).toBeUndefined();
    expect(siblingCalls).toEqual([gifUrl]);
    expect(siblingRes.assets.map((a) => [a.kind, a.mediaIndex, a.mediaKey])).toEqual([
      ['video', 0, 'carousel:0'],
      ['image', 1, 'carousel:1'],
    ]);
    expect(siblingRes.assets[1]).toMatchObject({ mime: 'image/jpeg', ext: 'jpg' });

    // W2-03 Case 2: GIF pin (orig.gif returning static JPEG) upgraded via lazy API to non-GIF carousel referencing same URL
    const { http: httpUpgrade, calledUrls: upgradeCalls } = makeHttp({
      [gifUrl]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const upgradeRes = await createMediaResolver({
      http: httpUpgrade,
      getCachedPin: () => ({
        id: '15762667477554823',
        is_gif: true,
        images: { orig: { url: gifUrl } },
        videos: { video_list: { V_720P: { url: mp4Url, width: 720, height: 720 } } },
      }),
      apiClient: {
        async fetchPin() {
          return {
            id: '15762667477554823',
            is_gif: false,
            carousel_data: {
              carousel_slots: [{ images: { orig: { url: gifUrl } } }],
            },
          };
        },
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary());
    expect(upgradeRes.slotErrors).toBeUndefined();
    expect(upgradeCalls).toEqual([gifUrl]);
    expect(upgradeRes.assets[0]).toMatchObject({
      kind: 'image',
      mediaKey: 'carousel:0',
      mime: 'image/jpeg',
      ext: 'jpg',
    });

    // BUG-W2-3: 2-slot carousel [origA, origA] resolves 2/2 assets with 1 HTTP call
    const { http: httpDup, calledUrls: dupCalls } = makeHttp({
      [origA]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const dupRes = await createMediaResolver({
      http: httpDup,
      getCachedPin: () => ({
        id: '15762667477554823',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            { images: { orig: { url: origA } } },
          ],
        },
      }),
    }).resolvePin(makeSummary({ mediaHint: 'carousel' }));
    expect(dupRes.slotErrors).toBeUndefined();
    expect(dupCalls).toEqual([origA]);
    expect(dupRes.assets.map((a) => [a.kind, a.mediaIndex, a.totalMedia, a.mediaKey])).toEqual([
      ['image', 0, 2, 'carousel:0'],
      ['image', 1, 2, 'carousel:1'],
    ]);
  });

  it('prefers shorter live API carousel/story over longer dead cached stub (BUG-W2-4)', async () => {
    const stale0 = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.png`;
    const stale1 = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;
    const fresh0 = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const { http } = makeHttp({
      [stale0]: { ok: false, status: 404 },
      [stale1]: { ok: false, status: 404 },
      [fresh0]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const res = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: stale0 } } },
            { images: { orig: { url: stale1 } } },
          ],
        },
      }),
      apiClient: {
        async fetchPin() {
          return {
            id: '15762667477554823',
            carousel_data: {
              carousel_slots: [{ images: { orig: { url: fresh0 } } }],
            },
          };
        },
      },
    }).resolvePin(makeSummary({ mediaHint: 'carousel' }));
    expect(res.slotErrors).toBeUndefined();
    expect(res.assets).toHaveLength(1);
    expect(res.assets[0]).toMatchObject({
      kind: 'image',
      mediaIndex: 0,
      totalMedia: 1,
      originalUrl: fresh0,
    });
  });

  it('excludes /736x/videos/ hashes (W2-05), survives throwing video_list getters (W2-06), rejects 204/205 (F08-204), honors abort inside selectVideo (ABORT-6), preserves page.video alongside empty block (STORY-1B), and rejects HLS .html/?format=m3u (MR-VURL-HLS-HTML)', async () => {
    const { http } = makeHttp({
      [`https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`]: {
        status: 204,
        headers: { 'content-type': 'image/png' },
        body: PNG_BYTES,
      },
      [`https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg`]: {
        status: 205,
        headers: { 'content-type': 'image/jpeg' },
        body: JPEG_BYTES,
      },
      [`https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`]: {
        headers: { 'content-type': 'image/png' },
        body: PNG_BYTES,
      },
    });

    // W2-05: /736x/videos/<hash>.jpg excluded from hash lookup
    const videoShardHash = vi.fn();
    await expect(
      createMediaResolver({
        http,
        getCachedPin: () => undefined,
        getCachedByImageHash: videoShardHash,
      }).resolvePin(
        makeSummary({ thumbnailUrl: `https://i.pinimg.com/736x/videos/${HASH_A}.jpg` }),
      ),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    expect(videoShardHash).not.toHaveBeenCalled();

    // W2-06: throwing enumerable getter in video_list does not crash
    const hostileVideoList: Record<string, unknown> = {
      GOOD: { url: 'https://v1.pinimg.com/videos/mc/720p/safe.mp4', width: 720, height: 1280 },
    };
    Object.defineProperty(hostileVideoList, 'BOOM', {
      enumerable: true,
      get() {
        throw new Error('BOOM video getter');
      },
    });
    const hostileRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        videos: { video_list: hostileVideoList as never },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'video' }));
    expect(hostileRes.assets[0]).toMatchObject({
      kind: 'video',
      url: 'https://v1.pinimg.com/videos/mc/720p/safe.mp4',
    });

    // F08-204: HTTP 204 and 205 rejected on image slot
    try {
      await createMediaResolver({ http, getCachedPin: () => undefined }).resolvePin(
        makeSummary({ thumbnailUrl: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.png` }),
      );
      expect.unreachable('should reject HTTP 204 and 205');
    } catch (err) {
      const reasons = (err as SaverError).details?.attempts?.map((a) => a.reason) ?? [];
      expect(reasons).toContain('http_204');
      expect(reasons).toContain('http_205');
    }

    // ABORT-6: abort fired inside custom selectVideo throws ABORTED
    const selAbortCtrl = new AbortController();
    await expect(
      createMediaResolver({
        http,
        getCachedPin: () => ({
          id: '15762667477554823',
          videos: { video_list: { V: { url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4' } } },
        }),
        selectVideo: () => {
          selAbortCtrl.abort();
          return { streamType: 'mp4', url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4' };
        },
      }).resolvePin(makeSummary({ mediaHint: 'video' }), selAbortCtrl.signal),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    // STORY-1B-DROPPED-PAGE-VIDEO: empty video block + image block + page.video emits both
    const mp4Url = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/story.mp4';
    const mixedStoryRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '15762667477554823',
        story_pin_data: {
          pages: [
            {
              blocks: [
                { type: 'video', video_list: {} },
                {
                  image: {
                    images: {
                      orig: { url: `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png` },
                    },
                  },
                },
              ],
              video: { video_list: { V_720P: { url: mp4Url, width: 720, height: 1280 } } },
            },
          ],
        },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ mediaHint: 'story' }));
    expect(mixedStoryRes.slotErrors).toBeUndefined();
    expect(
      mixedStoryRes.assets.map((a) => [a.kind, a.mediaIndex, a.totalMedia, a.mediaKey]),
    ).toEqual([
      ['video', 0, 2, 'story:0:video'],
      ['image', 1, 2, 'story:0:block:1'],
    ]);

    // MR-VURL-HLS-HTML: reject /hls/evil.html and ?format=m3u
    for (const badVideoUrl of [
      'https://v1.pinimg.com/videos/hls/evil.html',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=m3u',
    ]) {
      await expect(
        createMediaResolver({
          http,
          getCachedPin: () => ({
            id: '15762667477554823',
            videos: { video_list: { V: { url: badVideoUrl } } },
          }),
          selectVideo: selectBestVideo,
        }).resolvePin(makeSummary({ mediaHint: 'video' })),
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }
  });

  it('prevents stale cached story blocks from shadowing fresh API page images (MR-STORY-STALE-BLOCKS-01)', async () => {
    const staleBlockA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg`;
    const cachedPage1B = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;
    const freshApiPage0C = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.jpg`;
    const HASH_D = 'dddddddddddddddddddddddddddddddd';
    const freshApiPage1D = `https://i.pinimg.com/originals/dd/dd/${HASH_D}.jpg`;

    const merged = mergeRawPinData(
      { id: '902', story_pin_data: { pages: [{ images: { orig: { url: freshApiPage0C } } }] } },
      {
        id: '902',
        story_pin_data: {
          pages: [{ blocks: [{ image: { images: { orig: { url: staleBlockA } } } }] }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(merged.story_pin_data?.pages?.[0]?.blocks).toBeUndefined();

    const mergedEmptyBlocks = mergeRawPinData(
      {
        id: '903',
        story_pin_data: { pages: [{ blocks: [], images: { orig: { url: freshApiPage0C } } }] },
      },
      {
        id: '903',
        story_pin_data: {
          pages: [{ blocks: [{ image: { images: { orig: { url: staleBlockA } } } }] }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedEmptyBlocks.story_pin_data?.pages?.[0]?.blocks).toBeUndefined();

    const { http } = makeHttp({
      [freshApiPage0C]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
      [freshApiPage1D]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const resolved = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '902',
        story_pin_data: {
          pages: [
            { blocks: [{ image: { images: { orig: { url: staleBlockA } } } }] },
            { images: { orig: { url: cachedPage1B } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '902',
          story_pin_data: {
            pages: [
              { images: { orig: { url: freshApiPage0C } } },
              { images: { orig: { url: freshApiPage1D } } },
            ],
          },
        }),
      },
    }).resolvePin(makeSummary({ pinId: '902', mediaHint: 'story' }));

    expect(resolved.slotErrors).toBeUndefined();
    expect(resolved.assets.map((a) => (a.kind === 'video' ? a.url : a.originalUrl))).toEqual([
      freshApiPage0C,
      freshApiPage1D,
    ]);
  });

  it('does not resurrect stale cached block.video_list over API empty block.video_list (REAL-LOW-1) and survives throwing page.video.video_list (L-03)', async () => {
    const oldMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/old.mp4';
    const newMp4 = 'https://v1.pinimg.com/videos/mc/720p/cc/dd/new.mp4';
    const stalePage1A = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.png`;
    const freshPage1B = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;

    const mergedDirectEmpty = mergeRawPinData(
      {
        id: '910',
        story_pin_data: {
          pages: [
            {
              blocks: [{ type: 'video', video_list: {} }],
              video: { video_list: { V_720P: { url: newMp4, width: 720, height: 1280 } } },
            },
          ],
        },
      },
      {
        id: '910',
        story_pin_data: {
          pages: [{ blocks: [{ type: 'video', video_list: { V_720P: { url: oldMp4 } } }] }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedDirectEmpty.story_pin_data?.pages?.[0]?.blocks?.[0]?.video_list).toEqual({});

    const { http } = makeHttp({
      [freshPage1B]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const resolvedDirect = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '910',
        story_pin_data: {
          pages: [
            { blocks: [{ type: 'video', video_list: { V_720P: { url: oldMp4 } } }] },
            { images: { orig: { url: stalePage1A } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '910',
          story_pin_data: {
            pages: [
              {
                blocks: [{ type: 'video', video_list: {} }],
                video: { video_list: { V_720P: { url: newMp4, width: 720, height: 1280 } } },
              },
              { images: { orig: { url: freshPage1B } } },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '910', mediaHint: 'story' }));

    expect(resolvedDirect.slotErrors).toBeUndefined();
    expect(resolvedDirect.assets).toHaveLength(2);
    expect(resolvedDirect.assets[0]).toMatchObject({
      kind: 'video',
      mediaKey: 'story:0:video',
      url: newMp4,
    });
    expect(resolvedDirect.assets[1]).toMatchObject({
      kind: 'image',
      originalUrl: freshPage1B,
    });

    const mergedNestedEmpty = mergeRawPinData(
      {
        id: '911',
        story_pin_data: {
          pages: [
            {
              blocks: [{ type: 'video', video: { video_list: {} } }],
              video: { video_list: { V_720P: { url: newMp4 } } },
            },
          ],
        },
      },
      {
        id: '911',
        story_pin_data: {
          pages: [
            { blocks: [{ type: 'video', video: { video_list: { V_720P: { url: oldMp4 } } } }] },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedNestedEmpty.story_pin_data?.pages?.[0]?.blocks?.[0]?.video?.video_list).toEqual(
      {},
    );

    const throwingVideo: Record<string, unknown> = {};
    Object.defineProperty(throwingVideo, 'video_list', {
      enumerable: true,
      get() {
        throw new Error('hostile video_list getter');
      },
    });
    expect(() =>
      mergeRawPinData(
        {
          id: '912',
          story_pin_data: {
            pages: [{ video: throwingVideo as { video_list?: Record<string, undefined> } }],
          },
        },
        {
          id: '912',
          story_pin_data: {
            pages: [
              {
                blocks: [
                  {
                    image: {
                      images: {
                        orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png` },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      ),
    ).not.toThrow();
  });

  it('ignores invalid external/HTTP video URLs when scoring shorter API carousels and stories (REAL-LOW-2)', async () => {
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.png`;
    const origB = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;
    const { http } = makeHttp({
      [origB]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });

    const carouselRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '920',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            { images: { orig: { url: origB } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '920',
          carousel_data: {
            carousel_slots: [
              {
                videos: {
                  video_list: {
                    V_720P: { url: 'https://evil.example.com/videos/bad.mp4', width: 720 },
                  },
                },
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '920', mediaHint: 'carousel' }));

    expect(carouselRes.assets.map((a) => (a.kind === 'video' ? a.url : a.originalUrl))).toEqual([
      origB,
    ]);
    expect(carouselRes.slotErrors).toHaveLength(1);

    const mergedStory = mergeRawPinData(
      {
        id: '921',
        story_pin_data: {
          pages: [
            { video_list: { V_720P: { url: 'http://v1.pinimg.com/videos/mc/720p/insecure.mp4' } } },
          ],
        },
      },
      {
        id: '921',
        story_pin_data: {
          pages: [{ images: { orig: { url: origA } } }, { images: { orig: { url: origB } } }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedStory.story_pin_data?.pages).toHaveLength(2);
  });

  it('decodes percent-encoded shard segments before checking banned shards (REAL-LOW-3)', async () => {
    const encodedAvatar = `https://i.pinimg.com/736x/%61vatars/aa/bb/${HASH_A}.jpg`;
    expect(isAllowedPinimgImageUrl(encodedAvatar)).toBe(false);
    expect(
      isAllowedPinimgImageUrl(`https://i.pinimg.com/736x/%2561vatars/aa/bb/${HASH_A}.jpg`),
    ).toBe(false);
    expect(isAllowedPinimgImageUrl(`https://i.pinimg.com/736x/%E0%A4%A/aa/bb/${HASH_A}.jpg`)).toBe(
      false,
    );

    const getCachedByImageHash = vi.fn(() => undefined);
    const { http } = makeHttp({});
    await expect(
      createMediaResolver({
        http,
        getCachedPin: () => undefined,
        getCachedByImageHash,
      }).resolvePin(makeSummary({ pinId: '930', thumbnailUrl: encodedAvatar })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    expect(getCachedByImageHash).not.toHaveBeenCalled();
  });

  it('rejects non-integer/NaN HTTP statuses (WEIRD-HTTP-STATUS-ACCEPTED) and manifest HLS paths (L-04)', async () => {
    const origA = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    for (const weirdStatus of [200.5, Number.NaN]) {
      const { http } = makeHttp({
        [origA]: {
          ok: true,
          status: weirdStatus,
          headers: { 'content-type': 'image/png' },
          body: PNG_BYTES,
        },
      });
      await expect(
        createMediaResolver({
          http,
          getCachedPin: () => ({ id: '940', images: { orig: { url: origA } } }),
        }).resolvePin(makeSummary({ pinId: '940' })),
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }

    const { http: emptyHttp } = makeHttp({});
    for (const manifestUrl of [
      'https://v1.pinimg.com/videos/hls/a.ism/manifest',
      'https://v1.pinimg.com/videos/hls/manifest',
    ]) {
      await expect(
        createMediaResolver({
          http: emptyHttp,
          getCachedPin: () => ({
            id: '941',
            videos: { video_list: { V_HLS: { url: manifestUrl } } },
          }),
          selectVideo: () => ({ streamType: 'hls', url: manifestUrl }),
        }).resolvePin(makeSummary({ pinId: '941', mediaHint: 'video' })),
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }
  });

  it('survives throwing image.images and images.orig getters in mergeRawPinData and lazy resolvePin (L-03)', async () => {
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg`;
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const throwingImage: Record<string, unknown> = {};
    Object.defineProperty(throwingImage, 'images', {
      enumerable: true,
      get() {
        throw new Error('BOOM image.images');
      },
    });
    const throwingImagesMap: Record<string, unknown> = {};
    Object.defineProperty(throwingImagesMap, 'orig', {
      enumerable: true,
      get() {
        throw new Error('BOOM images.orig');
      },
    });

    expect(() =>
      mergeRawPinData(
        { id: '950', story_pin_data: { pages: [{ image: throwingImage as never }] } },
        { id: '950', story_pin_data: { pages: [{ images: { orig: { url: origA } } }] } },
        { preferPrimaryOnShorter: true },
      ),
    ).not.toThrow();

    expect(() =>
      mergeRawPinData(
        { id: '951', story_pin_data: { pages: [{ images: { orig: { url: origC } } }] } },
        { id: '951', story_pin_data: { pages: [{ image: throwingImage as never }] } },
        { preferPrimaryOnShorter: false },
      ),
    ).not.toThrow();

    expect(() =>
      mergeRawPinData(
        { id: '952', images: throwingImagesMap as never },
        { id: '952', images: { orig: { url: origA } } },
        { preferPrimaryOnShorter: true },
      ),
    ).not.toThrow();

    const { http } = makeHttp({
      [origA]: { ok: false, status: 404 },
    });
    await expect(
      createMediaResolver({
        http,
        getCachedPin: () => ({
          id: '953',
          story_pin_data: { pages: [{ images: { orig: { url: origA } } }] },
        }),
        apiClient: {
          fetchPin: async () => ({
            id: '953',
            story_pin_data: { pages: [{ image: throwingImage as never }] },
          }),
        },
      }).resolvePin(makeSummary({ pinId: '953', mediaHint: 'story' })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });

    const { http: httpOrig } = makeHttp({
      [origA]: { ok: false, status: 404 },
    });
    await expect(
      createMediaResolver({
        http: httpOrig,
        getCachedPin: () => ({ id: '954', images: { orig: { url: origA } } }),
        apiClient: {
          fetchPin: async () => ({ id: '954', images: throwingImagesMap as never }),
        },
      }).resolvePin(makeSummary({ pinId: '954' })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
  });

  it('rejects truncated %6 shard and percent-encoded variant segments (REAL-LOW-3, LOW-1)', async () => {
    const truncatedShard = `https://i.pinimg.com/736x/%6/aa/${HASH_A}.jpg`;
    const encodedVariants = [
      truncatedShard,
      `https://i.pinimg.com/%61vatars/aa/bb/${HASH_A}.jpg`,
      `https://i.pinimg.com/%76webp/aa/bb/${HASH_A}.jpg`,
      `https://i.pinimg.com/%37%33%36x/aa/bb/${HASH_A}.jpg`,
    ];
    for (const badUrl of encodedVariants) {
      expect(isAllowedPinimgImageUrl(badUrl), `expected false for ${badUrl}`).toBe(false);
    }

    const getCachedByImageHash = vi.fn(() => undefined);
    const { http } = makeHttp({});
    await expect(
      createMediaResolver({
        http,
        getCachedPin: () => undefined,
        getCachedByImageHash,
      }).resolvePin(makeSummary({ pinId: '960', thumbnailUrl: truncatedShard })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    expect(getCachedByImageHash).not.toHaveBeenCalled();
  });

  it('enforces unified preferPrimary story page media ownership and safe invalid-video fallback (MR-STORY-BLOCK-SHRINK-01, MR-STORY-VIDEO-TO-IMAGE-01, MR-STORY-1h, MR-STORY-1j, REAL-LOW-1g)', async () => {
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg`;
    const origB = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.jpg`;
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const oldMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/stale.mp4';

    // MR-STORY-BLOCK-SHRINK-01: 2 blocks -> 1 valid block on lazy API
    const { http: httpShrink } = makeHttp({
      [origA]: { ok: false, status: 404 },
      [origB]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const shrinkRes = await createMediaResolver({
      http: httpShrink,
      getCachedPin: () => ({
        id: '1001',
        story_pin_data: {
          pages: [
            { images: { orig: { url: origA } } },
            {
              blocks: [
                { type: 'image', images: { orig: { url: origA } } },
                { type: 'image', images: { orig: { url: origB } } },
              ],
            },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1001',
          story_pin_data: {
            pages: [
              { images: { orig: { url: origC } } },
              { blocks: [{ type: 'image', images: { orig: { url: origC } } }] },
            ],
          },
        }),
      },
    }).resolvePin(makeSummary({ pinId: '1001', mediaHint: 'story' }));
    expect(shrinkRes.slotErrors).toBeUndefined();
    expect(shrinkRes.assets.map((a) => (a.kind === 'video' ? a.url : a.originalUrl))).toEqual([
      origC,
      origC,
    ]);

    // MR-STORY-VIDEO-TO-IMAGE-01: stale page.video -> fresh page.images on lazy API
    const { http: httpVideoToImg } = makeHttp({
      [origA]: { ok: false, status: 404 },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const videoToImgRes = await createMediaResolver({
      http: httpVideoToImg,
      getCachedPin: () => ({
        id: '1002',
        story_pin_data: {
          pages: [
            { images: { orig: { url: origA } } },
            { video: { video_list: { V_720P: { url: oldMp4, width: 720, height: 1280 } } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1002',
          story_pin_data: {
            pages: [{ images: { orig: { url: origC } } }, { images: { orig: { url: origC } } }],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '1002', mediaHint: 'story' }));
    expect(videoToImgRes.slotErrors).toBeUndefined();
    expect(videoToImgRes.assets.map((a) => [a.kind, a.mediaKey])).toEqual([
      ['image', 'story:0:image'],
      ['image', 'story:1:image'],
    ]);

    // MR-STORY-1h: fresh page.images + text block beats stale cached image block
    const { http: httpTextBlock } = makeHttp({
      [origA]: { ok: false, status: 404 },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const textBlockRes = await createMediaResolver({
      http: httpTextBlock,
      getCachedPin: () => ({
        id: '1003',
        story_pin_data: {
          pages: [{ blocks: [{ image: { images: { orig: { url: origA } } } }] }],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1003',
          story_pin_data: {
            pages: [
              {
                images: { orig: { url: origC } },
                blocks: [{ type: 'text', text: 'Caption' }],
              },
            ],
          },
        }),
      },
    }).resolvePin(makeSummary({ pinId: '1003', mediaHint: 'story' }));
    expect(textBlockRes.slotErrors).toBeUndefined();
    expect(textBlockRes.assets).toHaveLength(1);
    expect(textBlockRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origC });

    // REAL-LOW-1g: fresh page.images + explicit empty page.video.video_list drops stale secondary video
    const mergedEmptyPageVideo = mergeRawPinData(
      {
        id: '1004',
        story_pin_data: {
          pages: [{ video: { video_list: {} }, images: { orig: { url: origC } } }],
        },
      },
      {
        id: '1004',
        story_pin_data: {
          pages: [{ video: { video_list: { V_720P: { url: oldMp4 } } } }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedEmptyPageVideo.story_pin_data?.pages?.[0]?.video?.video_list).toEqual({});

    // MR-STORY-1j: invalid evil.com page.video does NOT suppress secondary.blocks (both SSR & preferPrimary)
    for (const preferPrimaryOnShorter of [false, true]) {
      const mergedInvalidVideo = mergeRawPinData(
        {
          id: '1005',
          story_pin_data: {
            pages: [{ video: { video_list: { V_720P: { url: 'https://evil.com/bad.mp4' } } } }],
          },
        },
        {
          id: '1005',
          story_pin_data: {
            pages: [{ blocks: [{ image: { images: { orig: { url: origB } } } }] }],
          },
        },
        { preferPrimaryOnShorter },
      );
      expect(mergedInvalidVideo.story_pin_data?.pages?.[0]?.blocks).toHaveLength(1);
    }
  });

  it('suppresses stale top-level videos on explicit empty API video_list while preserving GIF video fallback (REAL-LOW-1h)', () => {
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const origGif = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.gif`;
    const oldMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/old.mp4';

    const suppressed = mergeRawPinData(
      { id: '1010', videos: { video_list: {} }, images: { orig: { url: origC } } },
      { id: '1010', videos: { video_list: { V_720P: { url: oldMp4 } } } },
      { preferPrimaryOnShorter: true },
    );
    expect(suppressed.videos?.video_list).toEqual({});
    expect(suppressed.video_list).toBeUndefined();

    const gifUnchanged = mergeRawPinData(
      { id: '1011', is_gif: true, images: { orig: { url: origGif } } },
      { id: '1011', videos: { video_list: { V_720P: { url: oldMp4 } } } },
      { preferPrimaryOnShorter: true },
    );
    expect(gifUnchanged.videos?.video_list?.V_720P?.url).toBe(oldMp4);
  });

  it('does not let invalid block.video.video_list mask valid block.videos.video_list (ADV REAL-LOW-2)', () => {
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.png`;
    const origB = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;
    const goodMp4 = 'https://v1.pinimg.com/videos/mc/720p/cc/dd/good.mp4';

    const merged = mergeRawPinData(
      {
        id: '1020',
        story_pin_data: {
          pages: [
            {
              blocks: [
                {
                  type: 'video',
                  video: { video_list: { BAD: { url: 'https://evil.com/bad.mp4' } } },
                  videos: { video_list: { GOOD: { url: goodMp4, width: 720, height: 1280 } } },
                },
              ],
            },
          ],
        },
      },
      {
        id: '1020',
        story_pin_data: {
          pages: [{ images: { orig: { url: origA } } }, { images: { orig: { url: origB } } }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(merged.story_pin_data?.pages).toHaveLength(1);
  });

  it('rejects manifest-before-mp4 and percent-encoded HLS manifest paths (L-04) and comma-joined mixed image Content-Type (ADV image-slot CT)', async () => {
    const { http: emptyHttp } = makeHttp({});
    for (const badVideoUrl of [
      'https://v1.pinimg.com/videos/hls/manifest/a.mp4',
      'https://v1.pinimg.com/videos/a.ism/manifest.mp4',
      'https://v1.pinimg.com/videos/hls/a.ism/%6danifest',
      'https://v1.pinimg.com/videos/hls/%6danifest/a',
    ]) {
      await expect(
        createMediaResolver({
          http: emptyHttp,
          getCachedPin: () => ({
            id: '1030',
            videos: { video_list: { V: { url: 'https://v1.pinimg.com/videos/mc/720p/ok.mp4' } } },
          }),
          selectVideo: () => ({ streamType: 'mp4', url: badVideoUrl }),
        }).resolvePin(makeSummary({ pinId: '1030', mediaHint: 'video' })),
        `expected reject for ${badVideoUrl}`,
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }

    const origA = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    const { http: httpDupCt } = makeHttp({
      [origA]: {
        headers: { 'content-type': 'image/png, text/html' },
        body: PNG_BYTES,
      },
    });
    try {
      await createMediaResolver({
        http: httpDupCt,
        getCachedPin: () => ({ id: '1031', images: { orig: { url: origA } } }),
      }).resolvePin(makeSummary({ pinId: '1031' }));
      expect.unreachable('should reject comma-joined image/png, text/html');
    } catch (err) {
      const reasons = (err as SaverError).details?.attempts?.map((a) => a.reason) ?? [];
      expect(reasons).toContain('rejected_content_type:text/html');
    }
  });

  it('picks valid video lists before invalid ones across story pages, carousel slots, and top-level pins (ADV-STORY-PAGE-INVALID-VIDEO-PLUS-VALID-VIDEOS)', async () => {
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg`;
    const origB = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.jpg`;
    const goodMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/new.mp4';
    const evilMp4 = 'https://evil.example.com/bad.mp4';

    const { http } = makeHttp({ [origA]: { ok: false, status: 404 } });
    const storyRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '1101',
        story_pin_data: {
          pages: [{ images: { orig: { url: origA } } }, { images: { orig: { url: origB } } }],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1101',
          story_pin_data: {
            pages: [
              {
                video: { video_list: { V_BAD: { url: evilMp4 } } },
                videos: { video_list: { V_GOOD: { url: goodMp4, width: 720, height: 1280 } } },
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '1101', mediaHint: 'story' }));
    expect(storyRes.slotErrors).toBeUndefined();
    expect(storyRes.assets).toHaveLength(1);
    expect(storyRes.assets[0]).toMatchObject({ kind: 'video', url: goodMp4 });

    const carouselDesc = extractMediaDescriptors({
      id: '1102',
      carousel_data: {
        carousel_slots: [
          {
            video_list: { V_BAD: { url: evilMp4 } },
            videos: { video_list: { V_GOOD: { url: goodMp4 } } },
          },
        ],
      },
    });
    expect(carouselDesc[0]).toMatchObject({
      kind: 'video',
      videoList: { V_GOOD: { url: goodMp4 } },
    });

    const topDesc = extractMediaDescriptors({
      id: '1103',
      videos: { video_list: { V_BAD: { url: evilMp4 } } },
      video_list: { V_GOOD: { url: goodMp4 } },
    });
    expect(topDesc[0]).toMatchObject({
      kind: 'video',
      videoList: { V_GOOD: { url: goodMp4 } },
    });
  });

  it('does not let invalid page.video shadow genuine page.images on direct or lazy story pins (MR-STORY-INVALID-PAGE-VIDEO-SHADOWS-ORIG-01, ADV-STORY-PAGE-IMAGES-PLUS-INVALID-VIDEO)', async () => {
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg`;
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const origD = `https://i.pinimg.com/originals/dd/dd/${HASH_B}.png`;
    const oldMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/old.mp4';
    const evilMp4 = 'https://evil.example.com/bad.mp4';

    const { http: directHttp } = makeHttp({
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const directRes = await createMediaResolver({
      http: directHttp,
      getCachedPin: () => ({
        id: '1110',
        story_pin_data: {
          pages: [
            {
              images: { orig: { url: origC } },
              blocks: [],
              video: { video_list: { V_BAD: { url: evilMp4 } } },
            },
          ],
        },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '1110', mediaHint: 'story' }));
    expect(directRes.slotErrors).toBeUndefined();
    expect(directRes.assets).toHaveLength(1);
    expect(directRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origC });

    const { http: lazyHttp } = makeHttp({
      [origA]: { ok: false, status: 404 },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      [origD]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const lazyRes = await createMediaResolver({
      http: lazyHttp,
      getCachedPin: () => ({
        id: '1111',
        story_pin_data: {
          pages: [
            { images: { orig: { url: origA } } },
            { video: { video_list: { V_OLD: { url: oldMp4 } } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1111',
          story_pin_data: {
            pages: [
              { images: { orig: { url: origC } } },
              {
                images: { orig: { url: origD } },
                video: { video_list: { V_BAD: { url: evilMp4 } } },
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '1111', mediaHint: 'story' }));
    expect(lazyRes.slotErrors).toBeUndefined();
    expect(lazyRes.assets.map((a) => (a.kind === 'video' ? a.url : a.originalUrl))).toEqual([
      origC,
      origD,
    ]);
  });

  it('preserves cached GIF MP4 fallback on metadata-only videos and suppresses stale MP4 on invalid-only video_list with genuine orig (ADV-TOP-VIDEOS-META-ONLY-GIF, MR-REAL-LOW-1H-INVALID-VIDEO-LEAK-01)', () => {
    const origJpg = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg`;
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const mp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/anim.mp4';

    const metaOnlyMerged = mergeRawPinData(
      {
        id: '1120',
        is_gif: true,
        videos: { duration: 1000 } as never,
        images: { orig: { url: origJpg } },
      },
      {
        id: '1120',
        is_gif: true,
        videos: { video_list: { V_720P: { url: mp4, width: 720, height: 720 } } },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(extractMediaDescriptors(metaOnlyMerged)[0]).toMatchObject({
      kind: 'video',
      isGifVideo: true,
      videoList: { V_720P: { url: mp4 } },
    });

    const invalidOnlyMerged = mergeRawPinData(
      {
        id: '1121',
        images: { orig: { url: origC } },
        videos: { video_list: { BAD: { url: 'https://evil.com/x.mp4' } } },
      },
      {
        id: '1121',
        videos: { video_list: { V_720P: { url: mp4 } } },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(extractMediaDescriptors(invalidOnlyMerged).map((d) => d.kind)).toEqual(['image']);
    expect(invalidOnlyMerged.videos?.video_list).toBeUndefined();
    expect(invalidOnlyMerged.video_list).toBeUndefined();
  });

  it('sanitizes preferPrimary fast paths and mergeRawPinData against throwing getters (MR-PREFER-PRIMARY-THROWING-GETTER-01, MR-L03-THROWING-GETTER-LEAK-01)', async () => {
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg`;
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;

    const makeThrowingMap = (variant: string): Record<string, unknown> => {
      const map: Record<string, unknown> = { orig: { url: origC } };
      Object.defineProperty(map, variant, {
        enumerable: true,
        get() {
          throw new Error(`BOOM ${variant}`);
        },
      });
      return map;
    };

    const throwingPin: Record<string, unknown> = {
      images: makeThrowingMap('1200x'),
    };
    for (const key of ['id', 'title', 'pinner', 'native_creator', 'embed']) {
      Object.defineProperty(throwingPin, key, {
        enumerable: true,
        get() {
          throw new Error(`BOOM ${key}`);
        },
      });
    }
    const throwingBoard: Record<string, unknown> = { name: 'SafeBoard' };
    Object.defineProperty(throwingBoard, 'section', {
      enumerable: true,
      get() {
        throw new Error('BOOM board.section');
      },
    });
    throwingPin.board = throwingBoard;
    expect(() =>
      mergeRawPinData(
        throwingPin as RawPinData,
        { id: '1130', title: 'Fallback', images: { orig: { url: origA } } },
        { preferPrimaryOnShorter: true },
      ),
    ).not.toThrow();

    const throwingBlockType: Record<string, unknown> = {
      images: makeThrowingMap('736x'),
    };
    Object.defineProperty(throwingBlockType, 'type', {
      enumerable: true,
      get() {
        throw new Error('BOOM block.type');
      },
    });
    const throwingOrigBlockImages: Record<string, unknown> = {};
    Object.defineProperty(throwingOrigBlockImages, 'orig', {
      enumerable: true,
      get() {
        throw new Error('BOOM block.images.orig');
      },
    });

    const { http: storyHttp } = makeHttp({
      [origA]: { ok: false, status: 404 },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const storyRes = await createMediaResolver({
      http: storyHttp,
      getCachedPin: () => ({
        id: '1131',
        story_pin_data: {
          pages: [{ images: { orig: { url: origA } } }, { images: { orig: { url: origA } } }],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1131',
          story_pin_data: {
            pages: [
              {
                images: makeThrowingMap('1200x') as never,
                blocks: [
                  throwingBlockType as never,
                  { type: 'image', images: throwingOrigBlockImages as never },
                ],
              },
            ],
          },
        }),
      },
    }).resolvePin(makeSummary({ pinId: '1131', mediaHint: 'story' }));
    expect(storyRes.assets).toHaveLength(1);
    expect(storyRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origC });

    const { http: carouselHttp } = makeHttp({
      [origA]: { ok: false, status: 404 },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const carouselRes = await createMediaResolver({
      http: carouselHttp,
      getCachedPin: () => ({
        id: '1132',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            { images: { orig: { url: origA } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1132',
          carousel_data: {
            carousel_slots: [{ images: makeThrowingMap('736x') as never }],
          },
        }),
      },
    }).resolvePin(makeSummary({ pinId: '1132', mediaHint: 'carousel' }));
    expect(carouselRes.assets).toHaveLength(1);
    expect(carouselRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origC });
  });

  it('fails closed on 7-pass query smuggling, encoded trailing whitespace in /hls/, streamType mismatches, and %256/%25256 shardPath (MR-L04-7PASS-QUERY-01, MR-VIDEO-ENCODED-WS-HLS-01, MR-VIDEO-STREAMTYPE-CROSSCHECK-01)', async () => {
    const { http } = makeHttp({});
    const rejectedVideos: Array<{ streamType: 'mp4' | 'hls'; url: string }> = [
      {
        streamType: 'mp4',
        url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=%2525252525256d3u8',
      },
      {
        streamType: 'mp4',
        url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4?output=%25252525252568ls',
      },
      { streamType: 'hls', url: 'https://v1.pinimg.com/videos/hls/evil.html%20' },
      { streamType: 'hls', url: 'https://v1.pinimg.com/videos/hls/manifest%20' },
      { streamType: 'mp4', url: 'https://v1.pinimg.com/videos/mc/720p/a.m3u8' },
      { streamType: 'mp4', url: 'https://v1.pinimg.com/videos/hls/aa/bb/stream' },
      { streamType: 'hls', url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4' },
    ];
    for (const bad of rejectedVideos) {
      await expect(
        createMediaResolver({
          http,
          getCachedPin: () => ({
            id: '1140',
            videos: { video_list: { V: { url: 'https://v1.pinimg.com/videos/mc/720p/ok.mp4' } } },
          }),
          selectVideo: () => bad,
        }).resolvePin(makeSummary({ pinId: '1140', mediaHint: 'video' })),
        `expected reject for ${bad.streamType} ${bad.url}`,
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }

    for (const shard of ['%256', '%25256']) {
      const badUrl = `https://i.pinimg.com/736x/${shard}/aa/${HASH_A}.jpg`;
      expect(isAllowedPinimgImageUrl(badUrl), `expected false for ${badUrl}`).toBe(false);
      expect(
        extractImageHashesFromPin({ id: '1141', images: { '736x': { url: badUrl } } }),
      ).toEqual([]);
    }
    expect(isAllowedPinimgImageUrl(`https://i.pinimg.com/736x/aa/bb/100%25.jpg`)).toBe(true);
  });

  it('closes Iteration 7 micro-patch regressions across GIF fallback, sibling video lists, 736x story video drop, variant/shard %256, query boundaries, and direct getters', async () => {
    const origGif = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.gif`;
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.jpg`;
    const origD = `https://i.pinimg.com/originals/dd/dd/${HASH_B}.jpg`;
    const thumbC = `https://i.pinimg.com/736x/cc/cc/${HASH_C}.jpg`;
    const goodMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/good.mp4';
    const staleMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/stale.mp4';
    const evilMp4 = 'https://evil.example.com/bad.mp4';

    // 1. MR-GIF-FALLBACK-STREAMTYPE-01
    for (const lyingUrl of [
      'https://v1.pinimg.com/videos/mc/720p/master.m3u8',
      'https://v1.pinimg.com/videos/hls/aa/bb/stream',
    ]) {
      const { http: gifHttp } = makeHttp({
        [origGif]: { ok: false, status: 404 },
      });
      await expect(
        createMediaResolver({
          http: gifHttp,
          getCachedPin: () => ({
            id: '1201',
            is_gif: true,
            images: { orig: { url: origGif } },
            videos: { video_list: { V_720P: { url: goodMp4 } } },
          }),
          selectVideo: () => ({ streamType: 'mp4', url: lyingUrl }),
        }).resolvePin(makeSummary({ pinId: '1201', mediaHint: 'gif' })),
        `expected GIF fallback reject for ${lyingUrl}`,
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }

    // 2. MR-TOP-SIBLING-EMPTY-WIPES-GOOD-01
    const mergedEmptyTop = mergeRawPinData(
      {
        id: '1202',
        video_list: {},
        videos: { video_list: { GOOD: { url: goodMp4, width: 720, height: 1280 } } },
      },
      {
        id: '1202',
        videos: { duration: 9999, video_list: { STALE: { url: staleMp4 } } } as never,
        video_list: { STALE2: { url: staleMp4 } },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedEmptyTop.videos?.video_list).toEqual({
      GOOD: { url: goodMp4, width: 720, height: 1280 },
    });
    expect(mergedEmptyTop.video_list).toEqual({
      GOOD: { url: goodMp4, width: 720, height: 1280 },
    });
    expect(
      (mergedEmptyTop.videos as Record<string, unknown> | undefined)?.duration,
    ).toBeUndefined();

    const mergedEmptyNested = mergeRawPinData(
      {
        id: '1203',
        videos: { video_list: {} },
        video_list: { GOOD: { url: goodMp4, width: 720, height: 1280 } },
      },
      {
        id: '1203',
        videos: { duration: 9999, video_list: { STALE: { url: staleMp4 } } } as never,
        video_list: { STALE2: { url: staleMp4 } },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedEmptyNested.videos?.video_list).toEqual({
      GOOD: { url: goodMp4, width: 720, height: 1280 },
    });
    expect(mergedEmptyNested.video_list).toEqual({
      GOOD: { url: goodMp4, width: 720, height: 1280 },
    });

    // When primary has explicit empty sibling + invalid-only sibling, secondary stays suppressed.
    const mergedEmptyAndInvalid = mergeRawPinData(
      {
        id: '1204',
        videos: { video_list: {} },
        video_list: { BAD: { url: evilMp4 } },
      },
      {
        id: '1204',
        videos: { video_list: { STALE: { url: staleMp4 } } },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedEmptyAndInvalid.videos?.video_list).toEqual({});
    expect(mergedEmptyAndInvalid.video_list).toEqual({});

    // 3. MR-STORY-736X-INVALID-VIDEO-LEAK-01
    const mergedStory736 = mergeRawPinData(
      {
        id: '1205',
        story_pin_data: {
          pages: [
            {
              images: { '736x': { url: thumbC } },
              video: { video_list: { BAD: { url: evilMp4 } } },
            },
          ],
        },
      },
      {
        id: '1205',
        story_pin_data: {
          pages: [{ video: { video_list: { OLD: { url: staleMp4 } } } }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedStory736.story_pin_data?.pages?.[0]?.video).toBeUndefined();
    expect(mergedStory736.story_pin_data?.pages?.[0]?.videos).toBeUndefined();
    expect(mergedStory736.story_pin_data?.pages?.[0]?.video_list).toBeUndefined();

    // Without primary page.video, normal merge continues inheriting secondary.video.
    const mergedStoryNoVideo = mergeRawPinData(
      {
        id: '1206',
        story_pin_data: { pages: [{ images: { '736x': { url: thumbC } } }] },
      },
      {
        id: '1206',
        story_pin_data: { pages: [{ video: { video_list: { OLD: { url: staleMp4 } } } }] },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedStoryNoVideo.story_pin_data?.pages?.[0]?.video?.video_list).toEqual({
      OLD: { url: staleMp4 },
    });

    const { http: storyLazyHttp } = makeHttp({
      [origC]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
      [origD]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const storyLazyRes = await createMediaResolver({
      http: storyLazyHttp,
      getCachedPin: () => ({
        id: '1207',
        story_pin_data: {
          pages: [
            { images: { orig: { url: `https://i.pinimg.com/originals/aa/aa/${HASH_A}.jpg` } } },
            { video: { video_list: { OLD: { url: staleMp4 } } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1207',
          story_pin_data: {
            pages: [
              { images: { orig: { url: origC } } },
              {
                images: { '736x': { url: `https://i.pinimg.com/736x/dd/dd/${HASH_B}.jpg` } },
                video: { video_list: { BAD: { url: evilMp4 } } },
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '1207', mediaHint: 'story' }));
    expect(storyLazyRes.assets.map((a) => (a.kind === 'video' ? a.url : a.originalUrl))).toEqual([
      origC,
      origD,
    ]);

    // 4. MR-VARIANT-PCT256-01
    expect(isAllowedPinimgImageUrl(`https://i.pinimg.com/%256/aa/${HASH_A}.jpg`)).toBe(false);
    expect(isAllowedPinimgImageUrl(`https://i.pinimg.com/%25256/aa/${HASH_A}.jpg`)).toBe(false);

    // 5. MR-QUERY-UNDERSCORE-BOUNDARY-01
    const { http: qHttp } = makeHttp({});
    for (const q of [
      'format=m3u8_hd',
      'format=hls_live',
      'format=dash_live',
      'format=hls2',
      'format=mpd2',
    ]) {
      const badVideoUrl = `https://v1.pinimg.com/videos/mc/720p/a.mp4?${q}`;
      await expect(
        createMediaResolver({
          http: qHttp,
          getCachedPin: () => ({
            id: '1208',
            videos: { video_list: { V_720P: { url: badVideoUrl } } },
          }),
          selectVideo: selectBestVideo,
        }).resolvePin(makeSummary({ pinId: '1208', mediaHint: 'video' })),
        `expected reject for ${badVideoUrl}`,
      ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    }
    const allowedQueryVideo = await createMediaResolver({
      http: qHttp,
      getCachedPin: () => ({
        id: '1209',
        videos: { video_list: { V_720P: { url: `${goodMp4}?v=m3u_test` } } },
      }),
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '1209', mediaHint: 'video' }));
    expect(allowedQueryVideo.assets[0]).toMatchObject({
      kind: 'video',
      streamType: 'mp4',
      url: `${goodMp4}?v=m3u_test`,
    });

    // 6. MR-DIRECT-EXTRACT-CAROUSEL-GETTER-01
    const hostileCarouselPin: RawPinData = {
      id: '1210',
      images: { orig: { url: origC } },
    };
    Object.defineProperty(hostileCarouselPin, 'carousel_data', {
      enumerable: true,
      get() {
        throw new Error('BOOM_CAROUSEL');
      },
    });
    expect(extractMediaDescriptors(hostileCarouselPin)).toHaveLength(1);

    const hostileBlocks: unknown[] = [];
    Object.defineProperty(hostileBlocks, '0', {
      enumerable: true,
      get() {
        throw new Error('BOOM_BLOCK');
      },
    });
    const hostileStoryPin: RawPinData = {
      id: '1211',
      story_pin_data: {
        pages: [{ blocks: hostileBlocks as never, images: { orig: { url: origC } } }],
      },
    };
    expect(extractMediaDescriptors(hostileStoryPin)).toHaveLength(1);

    // 7. MR-SHARD-RESIDUAL-PCT-FETCH-01
    for (const shard of ['%256', '%25256']) {
      const badOrig = `https://i.pinimg.com/originals/${shard}/aa/${HASH_A}.png`;
      const { http: badHttp, calledUrls: badCalls } = makeHttp({
        [badOrig]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      });
      await expect(
        createMediaResolver({
          http: badHttp,
          getCachedPin: () => ({ id: '1212', images: { orig: { url: badOrig } } }),
        }).resolvePin(makeSummary({ pinId: '1212', thumbnailUrl: undefined })),
      ).rejects.toMatchObject({
        code: 'ORIGINAL_NOT_FOUND',
        details: {
          attempts: expect.arrayContaining([
            expect.objectContaining({ url: badOrig, reason: 'rejected_non_original_url' }),
          ]),
        },
      });
      expect(badCalls).toEqual([]);
    }

    const derivedPctUrl = `https://i.pinimg.com/736x/%256/aa/${HASH_A}.jpg`;
    const { http: derivedHttp, calledUrls: derivedCalls } = makeHttp({});
    await expect(
      createMediaResolver({
        http: derivedHttp,
        getCachedPin: () => ({ id: '1213', images: { '736x': { url: derivedPctUrl } } }),
      }).resolvePin(makeSummary({ pinId: '1213', thumbnailUrl: derivedPctUrl })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    expect(derivedCalls).toEqual([]);

    const redirectBadOrig = `https://i.pinimg.com/originals/%256/aa/${HASH_A}.png`;
    const { http: redirHttp } = makeHttp({
      [origC]: { url: redirectBadOrig, headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    await expect(
      createMediaResolver({
        http: redirHttp,
        getCachedPin: () => ({ id: '1214', images: { orig: { url: origC } } }),
      }).resolvePin(makeSummary({ pinId: '1214', thumbnailUrl: undefined })),
    ).rejects.toMatchObject({
      code: 'ORIGINAL_NOT_FOUND',
      details: {
        attempts: expect.arrayContaining([
          expect.objectContaining({
            url: redirectBadOrig,
            reason: 'rejected_post_redirect_non_original',
          }),
        ]),
      },
    });

    const benignPctFilename = 'https://i.pinimg.com/originals/aa/bb/100%25.jpg';
    const { http: benignHttp } = makeHttp({
      [benignPctFilename]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const benignRes = await createMediaResolver({
      http: benignHttp,
      getCachedPin: () => ({ id: '1215', images: { orig: { url: benignPctFilename } } }),
    }).resolvePin(makeSummary({ pinId: '1215', thumbnailUrl: undefined }));
    expect(benignRes.assets[0]).toMatchObject({
      kind: 'image',
      originalUrl: benignPctFilename,
    });
  });

  it('closes %256 merge/dual-index leaks (MR-PCT256-LEAK-IN-MEDIA-RESOLVER-01), preferPrimaryOnShorter stale-video/block leaks (MR-STORY-736X-BLOCK-LEAK-01, G2/G3/G4/G7/G8), and GIF lying-selector static fallback (MR-GIF-LYING-SELECTOR-STATIC-FALLBACK-01)', async () => {
    const trapOrig = `https://i.pinimg.com/originals/%256/aa/${HASH_A}.png`;
    const trapOrigGif = `https://i.pinimg.com/originals/%256/aa/${HASH_A}.gif`;
    const origA = `https://i.pinimg.com/originals/aa/aa/${HASH_A}.png`;
    const origB = `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png`;
    const origC = `https://i.pinimg.com/originals/cc/cc/${HASH_C}.png`;
    const origD = `https://i.pinimg.com/originals/dd/dd/${HASH_B}.jpg`;
    const origGif = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.gif`;
    const thumbA = `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`;
    const thumbD = `https://i.pinimg.com/736x/dd/dd/${HASH_B}.jpg`;
    const goodMp4 = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/good.mp4';
    const staleMp4 = 'https://v1.pinimg.com/videos/mc/720p/cc/dd/old.mp4';
    const stale1080 = 'https://v1.pinimg.com/videos/mc/1080p/cc/dd/old.mp4';
    const evilMp4 = 'https://evil.example.com/bad.mp4';

    // 1. MR-PCT256-LEAK-IN-MEDIA-RESOLVER-01 / MR-PCT256-MERGE-SHADOW-01
    expect(
      mergeRawPinData(
        { id: '1301', images: { orig: { url: trapOrig } } },
        { id: '1301', images: { orig: { url: origB } } },
      ).images?.orig?.url,
    ).toBe(origB);

    expect(
      mergeRawPinData(
        { id: '1302', story_pin_data: { pages: [{ images: { orig: { url: trapOrig } } }] } },
        { id: '1302', story_pin_data: { pages: [{ images: { orig: { url: origB } } }] } },
        { preferPrimaryOnShorter: true },
      ).story_pin_data?.pages?.[0]?.images?.orig?.url,
    ).toBe(origB);

    expect(
      mergeRawPinData(
        {
          id: '1303',
          carousel_data: { carousel_slots: [{ images: { orig: { url: trapOrig } } }] },
        },
        {
          id: '1303',
          carousel_data: {
            carousel_slots: [
              { images: { orig: { url: origB } } },
              { images: { orig: { url: origC } } },
            ],
          },
        },
        { preferPrimaryOnShorter: true },
      ).carousel_data?.carousel_slots,
    ).toHaveLength(2);

    const { http: ssrRecoverHttp } = makeHttp({
      [origB]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const ssrRecoverRes = await createMediaResolver({
      http: ssrRecoverHttp,
      getCachedPin: () => ({ id: '1304', images: { orig: { url: trapOrig } } }),
      extractPagePin: () => ({ id: '1304', images: { orig: { url: origB } } }),
    }).resolvePin(makeSummary({ pinId: '1304', thumbnailUrl: undefined }));
    expect(ssrRecoverRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origB });

    let hashLookupCalled = 0;
    let apiLookupCalled = 0;
    const { http: dualIndexHttp } = makeHttp({
      [origB]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const dualIndexRes = await createMediaResolver({
      http: dualIndexHttp,
      getCachedPin: () => ({
        id: '1305',
        images: { orig: { url: trapOrig }, '736x': { url: thumbA } },
      }),
      getCachedByImageHash: (hash) => {
        if (hash === HASH_A) {
          hashLookupCalled += 1;
          return { id: '1305', images: { orig: { url: origB } } };
        }
        return undefined;
      },
      apiClient: {
        fetchPin: async () => {
          apiLookupCalled += 1;
          return null;
        },
      },
    }).resolvePin(makeSummary({ pinId: '1305', thumbnailUrl: thumbA }));
    expect(hashLookupCalled).toBe(1);
    expect(apiLookupCalled).toBe(0);
    expect(dualIndexRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origB });

    expect(
      extractMediaDescriptors({
        id: '1306',
        carousel_data: {
          carousel_slots: [
            {
              images: { orig: { url: trapOrigGif } },
              video_list: { V_720P: { url: goodMp4 } },
            },
          ],
        },
      })[0],
    ).toMatchObject({ kind: 'video', videoList: { V_720P: { url: goodMp4 } } });

    expect(
      extractMediaDescriptors({
        id: '1307',
        embed: { type: 'gif', src: trapOrigGif },
        images: { orig: { url: origB } },
      })[0],
    ).toMatchObject({ kind: 'image', origUrl: origB });

    expect(
      extractMediaDescriptors({
        id: '1308',
        story_pin_data: {
          pages: [
            {
              images: { orig: { url: trapOrig } },
              video: { video_list: { V_720P: { url: goodMp4 } } },
            },
          ],
        },
      })[0],
    ).toMatchObject({ kind: 'video', videoList: { V_720P: { url: goodMp4 } } });

    const rootPctFilename = 'https://i.pinimg.com/originals/100%25.jpg';
    const { http: rootPctHttp } = makeHttp({
      [rootPctFilename]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    const rootPctRes = await createMediaResolver({
      http: rootPctHttp,
      getCachedPin: () => ({ id: '1309', images: { orig: { url: rootPctFilename } } }),
    }).resolvePin(makeSummary({ pinId: '1309', thumbnailUrl: undefined }));
    expect(rootPctRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: rootPctFilename });

    // 2. Stale-video & stale-block leaks when preferPrimaryOnShorter: true
    // MR-STORY-736X-BLOCK-LEAK-01
    const mergedBlockLeak = mergeRawPinData(
      {
        id: '1310',
        story_pin_data: {
          pages: [
            {
              images: { '736x': { url: thumbD } },
              video: { video_list: { BAD: { url: evilMp4 } } },
            },
          ],
        },
      },
      {
        id: '1310',
        story_pin_data: {
          pages: [
            {
              video: { video_list: { OLD: { url: staleMp4 } } },
              blocks: [{ images: { orig: { url: origB } } }],
            },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedBlockLeak.story_pin_data?.pages?.[0]?.blocks).toBeUndefined();
    expect(mergedBlockLeak.story_pin_data?.pages?.[0]?.video).toBeUndefined();

    const { http: lazyBlockLeakHttp } = makeHttp({
      [origA]: { ok: false, status: 404 },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      [origD]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
      [origB]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    });
    const lazyBlockLeakRes = await createMediaResolver({
      http: lazyBlockLeakHttp,
      getCachedPin: () => ({
        id: '1311',
        story_pin_data: {
          pages: [
            { images: { orig: { url: origA } } },
            {
              video: { video_list: { OLD: { url: staleMp4 } } },
              blocks: [{ images: { orig: { url: origB } } }],
            },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '1311',
          story_pin_data: {
            pages: [
              { images: { orig: { url: origC } } },
              {
                images: { '736x': { url: thumbD } },
                video: { video_list: { BAD: { url: evilMp4 } } },
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '1311', thumbnailUrl: undefined }));
    expect(
      lazyBlockLeakRes.assets.map((a) => (a.kind === 'video' ? a.url : a.originalUrl)),
    ).toEqual([origC, origD]);

    // E1b / G3: story page 736x + empty video.video_list
    const mergedG3 = mergeRawPinData(
      {
        id: '1312',
        story_pin_data: {
          pages: [{ images: { '736x': { url: thumbD } }, video: { video_list: {} } }],
        },
      },
      {
        id: '1312',
        story_pin_data: {
          pages: [
            {
              video: { video_list: { OLD: { url: staleMp4 } } },
              videos: { video_list: { OLD2: { url: staleMp4 } } },
              video_list: { OLD3: { url: staleMp4 } },
              blocks: [{ type: 'video', video_list: { OLD4: { url: staleMp4 } } }],
            },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedG3.story_pin_data?.pages?.[0]?.video?.video_list).toEqual({});
    expect(mergedG3.story_pin_data?.pages?.[0]?.videos).toBeUndefined();
    expect(mergedG3.story_pin_data?.pages?.[0]?.video_list).toBeUndefined();
    expect(mergedG3.story_pin_data?.pages?.[0]?.blocks).toBeUndefined();

    // Control: SSR merge (preferPrimaryOnShorter: false) still inherits secondary video on G3 shape
    const mergedG3Ssr = mergeRawPinData(
      {
        id: '1312',
        story_pin_data: {
          pages: [{ images: { '736x': { url: thumbD } }, video: { video_list: {} } }],
        },
      },
      {
        id: '1312',
        story_pin_data: {
          pages: [{ video: { video_list: { OLD: { url: staleMp4 } } } }],
        },
      },
      { preferPrimaryOnShorter: false },
    );
    expect(mergedG3Ssr.story_pin_data?.pages?.[0]?.video?.video_list).toEqual({
      OLD: { url: staleMp4 },
    });

    // G4: story page 736x + empty video_list
    const mergedG4 = mergeRawPinData(
      {
        id: '1313',
        story_pin_data: {
          pages: [{ images: { '736x': { url: thumbD } }, video_list: {} }],
        },
      },
      {
        id: '1313',
        story_pin_data: {
          pages: [{ video_list: { OLD: { url: staleMp4 } } }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedG4.story_pin_data?.pages?.[0]?.video_list).toEqual({});

    // G2: story block 736x + invalid-only video
    const mergedG2 = mergeRawPinData(
      {
        id: '1314',
        story_pin_data: {
          pages: [
            {
              blocks: [
                {
                  images: { '736x': { url: thumbD } },
                  video: { video_list: { BAD: { url: evilMp4 } } },
                },
              ],
            },
          ],
        },
      },
      {
        id: '1314',
        story_pin_data: {
          pages: [
            {
              blocks: [
                {
                  video: { video_list: { OLD: { url: staleMp4 } } },
                  videos: { video_list: { OLD2: { url: staleMp4 } } },
                  video_list: { OLD3: { url: staleMp4 } },
                },
              ],
            },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedG2.story_pin_data?.pages?.[0]?.blocks?.[0]?.video).toBeUndefined();
    expect(mergedG2.story_pin_data?.pages?.[0]?.blocks?.[0]?.videos).toBeUndefined();
    expect(mergedG2.story_pin_data?.pages?.[0]?.blocks?.[0]?.video_list).toBeUndefined();

    // G8: top-level 736x + invalid-only videos
    const mergedG8 = mergeRawPinData(
      {
        id: '1315',
        images: { '736x': { url: thumbD } },
        videos: { video_list: { BAD: { url: evilMp4 } } },
      },
      {
        id: '1315',
        videos: { duration: 9999, video_list: { OLD: { url: staleMp4 } } } as never,
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedG8.videos).toBeUndefined();
    expect(mergedG8.video_list).toBeUndefined();

    // G7: top-level primaryHasValidVideoList suppresses stale secondary V_1080P & duration
    const mergedG7 = mergeRawPinData(
      {
        id: '1316',
        video_list: { BAD: { url: evilMp4 } },
        videos: { video_list: { V_720P: { url: goodMp4, width: 720, height: 1280 } } },
      },
      {
        id: '1316',
        videos: {
          duration: 9999,
          video_list: { V_1080P: { url: stale1080, width: 1080, height: 1920 } },
        } as never,
      },
      { preferPrimaryOnShorter: true },
    );
    expect(mergedG7.videos?.video_list).not.toHaveProperty('V_1080P');
    expect(mergedG7.videos?.video_list?.V_720P?.url).toBe(goodMp4);
    expect((mergedG7.videos as Record<string, unknown> | undefined)?.duration).toBeUndefined();

    // 3. MR-GIF-LYING-SELECTOR-STATIC-FALLBACK-01
    const { http: gifStaticHttp } = makeHttp({
      [origGif]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });
    await expect(
      createMediaResolver({
        http: gifStaticHttp,
        getCachedPin: () => ({
          id: '1317',
          is_gif: true,
          images: { orig: { url: origGif }, '736x': { url: thumbA } },
          videos: { video_list: { V_720P: { url: goodMp4 } } },
        }),
        selectVideo: () => ({
          streamType: 'mp4',
          url: 'https://v1.pinimg.com/videos/mc/hls/master.m3u8',
        }),
      }).resolvePin(makeSummary({ pinId: '1317', mediaHint: 'gif', thumbnailUrl: thumbA })),
    ).rejects.toMatchObject({
      code: 'ORIGINAL_NOT_FOUND',
      details: {
        attempts: expect.arrayContaining([
          expect.objectContaining({ url: origGif, reason: 'rejected_static_poster_for_gif' }),
        ]),
      },
    });

    const { http: gif404Http, calledUrls: gif404Calls } = makeHttp({});
    await expect(
      createMediaResolver({
        http: gif404Http,
        getCachedPin: () => ({
          id: '1318',
          is_gif: true,
          images: { orig: { url: origGif }, '736x': { url: thumbA } },
          videos: { video_list: { V_720P: { url: goodMp4 } } },
        }),
        selectVideo: () => ({
          streamType: 'mp4',
          url: 'https://v1.pinimg.com/videos/mc/hls/master.m3u8',
        }),
      }).resolvePin(makeSummary({ pinId: '1318', mediaHint: 'gif', thumbnailUrl: thumbA })),
    ).rejects.toMatchObject({ code: 'ORIGINAL_NOT_FOUND' });
    expect(gif404Calls).toEqual([origGif]);
  });

  it('prevents stale video leaks in equal-length carousel refreshes, same-length story blocks, and orig/originals shadowing', async () => {
    const hashD = 'dddddddddddddddddddddddddddddddd';
    const hashE = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const origA = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    const origB = `https://i.pinimg.com/originals/bb/cc/${HASH_B}.png`;
    const origC = `https://i.pinimg.com/originals/cc/dd/${HASH_C}.png`;
    const origD = `https://i.pinimg.com/originals/dd/ee/${hashD}.jpg`;
    const origE = `https://i.pinimg.com/originals/ee/ff/${hashE}.jpg`;
    const origGif = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.gif`;
    const pct256Trap = `https://i.pinimg.com/originals/%256/aa/${HASH_A}.png`;
    const thumbD = `https://i.pinimg.com/736x/dd/ee/${hashD}.jpg`;
    const thumbE = `https://i.pinimg.com/736x/ee/ff/${hashE}.jpg`;
    const stale1080 = 'https://v1.pinimg.com/videos/mc/1080p/stale.mp4';
    const oldMp4 = 'https://v1.pinimg.com/videos/mc/720p/old.mp4';
    const oldBlockMp4 = 'https://v1.pinimg.com/videos/mc/720p/old-block.mp4';
    const goodMp4 = 'https://v1.pinimg.com/videos/mc/720p/good.mp4';
    const evilMp4 = 'https://evil.example.com/bad.mp4';

    const { http } = makeHttp({
      [origB]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      [origC]: { headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
      [origD]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
      [origE]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });

    // 1. MR-CAROUSEL-2TO2-STALE-VIDEO-LEAK-01
    // 1a. G7: STALE_1080 + duration: 9999 must not leak on 2->2 carousel lazy refresh
    const g7CarouselRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '3017',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            {
              videos: {
                duration: 9999,
                video_list: { V_1080P: { url: stale1080, width: 1080, height: 1920 } },
              } as never,
            },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '3017',
          carousel_data: {
            carousel_slots: [
              { images: { orig: { url: origC } } },
              {
                video_list: { BAD: { url: evilMp4 } },
                videos: { video_list: { V_720P: { url: goodMp4, width: 720, height: 1280 } } },
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '3017', mediaHint: 'carousel', thumbnailUrl: thumbD }));
    expect(g7CarouselRes.assets).toHaveLength(2);
    expect(g7CarouselRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origC });
    expect(g7CarouselRes.assets[1]).toMatchObject({ kind: 'video', url: goodMp4 });

    const g7CarouselMerged = mergeRawPinData(
      {
        id: '3017',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origC } } },
            {
              video_list: { BAD: { url: evilMp4 } },
              videos: { video_list: { V_720P: { url: goodMp4, width: 720, height: 1280 } } },
            },
          ],
        },
      },
      {
        id: '3017',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            {
              videos: {
                duration: 9999,
                video_list: { V_1080P: { url: stale1080, width: 1080, height: 1920 } },
              } as never,
            },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    const formatAssets = (
      assets: readonly { kind: string; originalUrl?: string; url?: string }[],
    ) => assets.map((a) => (a.kind === 'video' ? `v:${a.url}` : `i:${a.originalUrl}`));
    const g7Slot1 = g7CarouselMerged.carousel_data?.carousel_slots?.[1];
    const g7Slot1Videos = g7Slot1?.videos as RawPinData['videos'] | undefined;
    expect(g7Slot1Videos?.video_list).not.toHaveProperty('V_1080P');
    expect(g7Slot1Videos?.video_list?.V_720P?.url).toBe(goodMp4);
    expect((g7Slot1Videos as Record<string, unknown> | undefined)?.duration).toBeUndefined();

    // 1b. Primary slot valid video_list without videos object drops stale secondary videos container
    const g7TopVlOnly = mergeRawPinData(
      {
        id: '30171',
        carousel_data: {
          carousel_slots: [{ video_list: { V_720P: { url: goodMp4, width: 720, height: 1280 } } }],
        },
      },
      {
        id: '30171',
        carousel_data: {
          carousel_slots: [
            {
              videos: {
                duration: 9999,
                video_list: { V_1080P: { url: stale1080, width: 1080, height: 1920 } },
              } as never,
            },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(g7TopVlOnly.carousel_data?.carousel_slots?.[0]?.videos).toBeUndefined();
    expect(
      (g7TopVlOnly.carousel_data?.carousel_slots?.[0]?.video_list as RawPinData['video_list'])
        ?.V_720P?.url,
    ).toBe(goodMp4);

    // 1c. video -> orig on 2->2 carousel lazy refresh
    const videoToOrigRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '3018',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            { videos: { video_list: { OLD: { url: oldMp4 } } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '3018',
          carousel_data: {
            carousel_slots: [
              { images: { orig: { url: origC } } },
              { images: { orig: { url: origD } } },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '3018', mediaHint: 'carousel', thumbnailUrl: thumbD }));
    expect(formatAssets(videoToOrigRes.assets)).toEqual([`i:${origC}`, `i:${origD}`]);

    // 1d. 736x + explicit empty video_list: {} on 2->2 carousel lazy refresh
    const emptyVlRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '3019',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            { videos: { video_list: { OLD: { url: oldMp4 } } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '3019',
          carousel_data: {
            carousel_slots: [
              { images: { orig: { url: origC } } },
              { images: { '736x': { url: thumbD } }, video_list: {} },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '3019', mediaHint: 'carousel', thumbnailUrl: thumbD }));
    expect(formatAssets(emptyVlRes.assets)).toEqual([`i:${origC}`, `i:${origD}`]);
    const emptyVlMerged = mergeRawPinData(
      {
        id: '3019',
        carousel_data: {
          carousel_slots: [{ images: { '736x': { url: thumbD } }, video_list: {} }],
        },
      },
      {
        id: '3019',
        carousel_data: {
          carousel_slots: [{ videos: { video_list: { OLD: { url: oldMp4 } } } }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(emptyVlMerged.carousel_data?.carousel_slots?.[0]?.video_list).toEqual({});
    expect(emptyVlMerged.carousel_data?.carousel_slots?.[0]?.videos).toBeUndefined();

    // 1e. 736x + invalid videos.video_list on 2->2 carousel lazy refresh
    const invalidVlRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '3020',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origA } } },
            { videos: { video_list: { OLD: { url: oldMp4 } } } },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '3020',
          carousel_data: {
            carousel_slots: [
              { images: { orig: { url: origC } } },
              {
                images: { '736x': { url: thumbD } },
                videos: { video_list: { BAD: { url: evilMp4 } } },
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '3020', mediaHint: 'carousel', thumbnailUrl: thumbD }));
    expect(formatAssets(invalidVlRes.assets)).toEqual([`i:${origC}`, `i:${origD}`]);
    const invalidVlMerged = mergeRawPinData(
      {
        id: '3020',
        carousel_data: {
          carousel_slots: [
            {
              images: { '736x': { url: thumbD } },
              videos: { duration: 500, video_list: { BAD: { url: evilMp4 } } } as never,
            },
          ],
        },
      },
      {
        id: '3020',
        carousel_data: {
          carousel_slots: [
            { videos: { duration: 9999, video_list: { OLD: { url: oldMp4 } } } as never },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(invalidVlMerged.carousel_data?.carousel_slots?.[0]?.videos).toEqual({ duration: 500 });
    expect(invalidVlMerged.carousel_data?.carousel_slots?.[0]?.video_list).toBeUndefined();

    // 1f. Metadata-only GIF slot (videos: { duration: 1000 }, NO video_list key) preserves secondary video
    const gifMetaSlotMerged = mergeRawPinData(
      {
        id: '3021',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: origGif } }, videos: { duration: 1000 } as never },
          ],
        },
      },
      {
        id: '3021',
        carousel_data: {
          carousel_slots: [{ videos: { video_list: { V_720P: { url: goodMp4 } } } }],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    const gifMetaSlotVideos = gifMetaSlotMerged.carousel_data?.carousel_slots?.[0]?.videos as
      RawPinData['videos'] | undefined;
    expect(gifMetaSlotVideos?.video_list).toEqual({
      V_720P: { url: goodMp4 },
    });
    expect((gifMetaSlotVideos as Record<string, unknown> | undefined)?.duration).toBe(1000);

    // 1g. SSR control (preferPrimaryOnShorter: false) still merges V_1080P as before
    const ssrCarouselMerged = mergeRawPinData(
      {
        id: '3022',
        carousel_data: {
          carousel_slots: [
            {
              videos: { video_list: { V_720P: { url: goodMp4, width: 720, height: 1280 } } },
            },
          ],
        },
      },
      {
        id: '3022',
        carousel_data: {
          carousel_slots: [
            {
              videos: {
                duration: 9999,
                video_list: { V_1080P: { url: stale1080, width: 1080, height: 1920 } },
              } as never,
            },
          ],
        },
      },
      { preferPrimaryOnShorter: false },
    );
    const ssrSlotVideos = ssrCarouselMerged.carousel_data?.carousel_slots?.[0]?.videos as
      RawPinData['videos'] | undefined;
    expect(ssrSlotVideos?.video_list).toHaveProperty('V_1080P');
    expect((ssrSlotVideos as Record<string, unknown> | undefined)?.duration).toBe(9999);

    // 2. MR-STORY-736X-SAME-LEN-BLOCKS-LEAK-01
    const sameLenBlocksRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '3011',
        story_pin_data: {
          pages: [
            { images: { orig: { url: origA } } },
            {
              video: { video_list: { OLD: { url: oldMp4 } } },
              blocks: [{ video: { video_list: { OLD_BLOCK: { url: oldBlockMp4 } } } }],
            },
          ],
        },
      }),
      apiClient: {
        fetchPin: async () => ({
          id: '3011',
          story_pin_data: {
            pages: [
              { images: { orig: { url: origC } } },
              {
                images: { '736x': { url: thumbD } },
                video: { video_list: { BAD: { url: evilMp4 } } },
                blocks: [{ images: { '736x': { url: thumbE } } }],
              },
            ],
          },
        }),
      },
      selectVideo: selectBestVideo,
    }).resolvePin(makeSummary({ pinId: '3011', thumbnailUrl: thumbD }));
    expect(formatAssets(sameLenBlocksRes.assets)).toEqual([`i:${origC}`, `i:${origE}`]);

    const sameLenEmptyVideoMerged = mergeRawPinData(
      {
        id: '3011',
        story_pin_data: {
          pages: [
            {
              images: { '736x': { url: thumbD } },
              video: { video_list: {} },
              blocks: [{ images: { '736x': { url: thumbE } } }],
            },
          ],
        },
      },
      {
        id: '3011',
        story_pin_data: {
          pages: [
            {
              video: { video_list: { OLD: { url: oldMp4 } } },
              blocks: [{ video: { video_list: { OLD_BLOCK: { url: oldBlockMp4 } } } }],
            },
          ],
        },
      },
      { preferPrimaryOnShorter: true },
    );
    expect(sameLenEmptyVideoMerged.story_pin_data?.pages?.[0]?.blocks?.[0]?.video).toBeUndefined();

    // SSR control: preferPrimaryOnShorter: false still merges equal-length story block video
    const sameLenBlocksSsr = mergeRawPinData(
      {
        id: '3011',
        story_pin_data: {
          pages: [
            {
              images: { '736x': { url: thumbD } },
              video: { video_list: {} },
              blocks: [{ images: { '736x': { url: thumbE } } }],
            },
          ],
        },
      },
      {
        id: '3011',
        story_pin_data: {
          pages: [
            {
              blocks: [{ video: { video_list: { OLD_BLOCK: { url: oldBlockMp4 } } } }],
            },
          ],
        },
      },
      { preferPrimaryOnShorter: false },
    );
    expect(sameLenBlocksSsr.story_pin_data?.pages?.[0]?.blocks?.[0]?.video?.video_list).toEqual({
      OLD_BLOCK: { url: oldBlockMp4 },
    });

    // 3. MR-MIXED-ORIG-ORIGINALS-SHADOW-01
    for (const poisonedOrig of [pct256Trap, '', thumbD]) {
      const desc = extractMediaDescriptors({
        id: '9302',
        carousel_data: {
          carousel_slots: [
            {
              images: {
                orig: { url: poisonedOrig },
                originals: { url: origB, width: 1200, height: 1600 },
              },
            },
          ],
        },
      });
      expect(desc[0]).toMatchObject({
        kind: 'image',
        origUrl: origB,
        width: 1200,
        height: 1600,
      });
      if (desc[0]?.kind === 'image') {
        expect(desc[0].candidateUrls[0]).toBe(origB);
      }
    }

    const mixedOrigRes = await createMediaResolver({
      http,
      getCachedPin: () => ({
        id: '9302',
        carousel_data: {
          carousel_slots: [
            {
              images: {
                orig: { url: pct256Trap },
                originals: { url: origB },
              },
            },
          ],
        },
      }),
    }).resolvePin(makeSummary({ pinId: '9302', mediaHint: 'carousel', thumbnailUrl: thumbD }));
    expect(mixedOrigRes.assets).toHaveLength(1);
    expect(mixedOrigRes.assets[0]).toMatchObject({ kind: 'image', originalUrl: origB });

    // Both valid -> prefer orig over originals
    const bothValidDesc = extractMediaDescriptors({
      id: '9303',
      images: { orig: { url: origC }, originals: { url: origB } },
    });
    expect(bothValidDesc[0]).toMatchObject({ kind: 'image', origUrl: origC });

    // Neither valid -> keep first non-empty URL for rejected_non_original_url logging + derive sized variants
    const neitherValidDesc = extractMediaDescriptors({
      id: '9304',
      images: {
        orig: { url: pct256Trap },
        originals: { url: '' },
        '736x': { url: thumbD },
      },
    });
    expect(neitherValidDesc[0]).toMatchObject({ kind: 'image', origUrl: pct256Trap });
    if (neitherValidDesc[0]?.kind === 'image') {
      expect(neitherValidDesc[0].candidateUrls).toContain(origD);
    }
  });

  it('prefers non-empty full_name over username for pinner and native_creator in extractAuthor (T3-12)', async () => {
    const origUrl = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg`;
    const { http } = makeHttp({
      [origUrl]: { headers: { 'content-type': 'image/jpeg' }, body: JPEG_BYTES },
    });

    const cases: Array<{ label: string; pin: RawPinData; expected: string }> = [
      {
        label: 'pinner full_name over username',
        pin: {
          id: '15762667477554823',
          pinner: { username: 'alice', full_name: 'Alice' },
          images: { orig: { url: origUrl } },
        },
        expected: 'Alice',
      },
      {
        label: 'whitespace-only pinner full_name falls back to username',
        pin: {
          id: '15762667477554823',
          pinner: { username: 'alice', full_name: '   ' },
          images: { orig: { url: origUrl } },
        },
        expected: 'alice',
      },
      {
        label: 'native_creator full_name over username',
        pin: {
          id: '15762667477554823',
          native_creator: { username: 'bob', full_name: 'Bob Studio' },
          images: { orig: { url: origUrl } },
        },
        expected: 'Bob Studio',
      },
    ];

    for (const tc of cases) {
      const res = await createMediaResolver({
        http,
        getCachedPin: () => tc.pin,
      }).resolvePin(makeSummary());
      expect(res.author, tc.label).toBe(tc.expected);
    }
  });
});

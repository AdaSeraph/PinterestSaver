import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyVideoUrl,
  selectBestVideo,
  type StoryVideoContainer,
} from '../../src/media/video-selector';

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('classifyVideoUrl', () => {
  it('accepts direct HTTPS MP4 and HLS URLs and strips fragments', () => {
    expect(
      classifyVideoUrl(
        'https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/clip.mp4?Expires=1&Sig=AbC#frag',
      ),
    ).toEqual({
      streamType: 'mp4',
      url: 'https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/clip.mp4?Expires=1&Sig=AbC',
      isPinimgVideoHost: true,
    });
    expect(classifyVideoUrl('https://cdn.example.com/media/video.MP4')).toEqual({
      streamType: 'mp4',
      url: 'https://cdn.example.com/media/video.MP4',
      isPinimgVideoHost: false,
    });
    expect(classifyVideoUrl('https://v.pinimg.com/videos/mc/hls/aa/bb/master.m3u8')).toEqual({
      streamType: 'hls',
      url: 'https://v.pinimg.com/videos/mc/hls/aa/bb/master.m3u8',
      isPinimgVideoHost: true,
    });
    expect(classifyVideoUrl('https://v1.pinimg.com/videos/mc/hls/aa/bb/stream.m3u')).toMatchObject({
      streamType: 'hls',
    });
    expect(classifyVideoUrl('https://v1.pinimg.com/videos/mc/720p/foo.mp4.m3u8')).toMatchObject({
      streamType: 'hls',
    });
    expect(classifyVideoUrl('https://v1.pinimg.com/videos/mc/hls/aa/bb/stream')).toMatchObject({
      streamType: 'hls',
    });
  });

  it('rejects insecure schemes, userinfo, ports, traversal, manifests, segments, images, and smuggling', () => {
    const rejected = [
      '',
      'http://v1.pinimg.com/videos/mc/720p/a.mp4',
      'javascript:alert(1)',
      'data:video/mp4;base64,AAAA',
      'blob:https://www.pinterest.com/123',
      '//v1.pinimg.com/videos/mc/720p/a.mp4',
      'https://v1.pinimg.com@evil.com/a.mp4',
      'https://v1.pinimg.com:8443/videos/mc/720p/a.mp4',
      'https://v1.pinimg.com/videos/mc/720p/..%2fa.mp4',
      'https://v1.pinimg.com/videos/mc/720p/',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4\n',
      'https://v1.pinimg.com/videos/mc/720p/a.mpd',
      'https://v1.pinimg.com/videos/mc/720p/a.f4m',
      'https://v1.pinimg.com/videos/mc/720p/a.ts',
      'https://v1.pinimg.com/videos/mc/720p/a.m4s',
      'https://v1.pinimg.com/videos/mc/720p/a.cmfv',
      'https://v1.pinimg.com/videos/mc/720p/a.jpg',
      'https://v1.pinimg.com/videos/mc/720p/a.png',
      'https://v1.pinimg.com/videos/mc/720p/a.webp',
      'https://v1.pinimg.com/videos/mc/720p/a.ism/manifest',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=m3u8',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?fmt=hls',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?type=dash',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?%2566ormat=m3u8',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=%256d3u8',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=mpegurl',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?x=1;format=hls',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?output=m3u8',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?response-content-type=application/vnd.apple.mpegurl',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?codec=hls',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?stream=dash',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?x=%00',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?x=%25%30%30',
      ' https://v1.pinimg.com/videos/mc/720p/a.mp4',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4 ',
      'https://v1.pinimg.com/videos/mc/720p/noext',
    ];
    for (const url of rejected) {
      expect(classifyVideoUrl(url), `expected null for ${url}`).toBeNull();
    }
  });
});

describe('selectBestVideo', () => {
  it('handles defensive invalid inputs and cyclic storyVideos without throwing', () => {
    expect(selectBestVideo(undefined, undefined)).toBeNull();
    expect(selectBestVideo(null, null)).toBeNull();
    expect(selectBestVideo({})).toBeNull();
    expect(selectBestVideo('bad' as never, 123 as never)).toBeNull();
    expect(
      selectBestVideo({
        V_720P: null as never,
        V_1080P: 'bad' as never,
        V_EXP7: [1, 2] as never,
      }),
    ).toBeNull();

    const cyclic: StoryVideoContainer = {
      video_list: {
        V_EXP7: { url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4', width: 720, height: 1280 },
      },
    };
    cyclic.videos = cyclic;
    expect(selectBestVideo(undefined, cyclic)).toMatchObject({
      streamType: 'mp4',
      url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4',
    });

    // Throwing enumerable getters and revoked proxies must never crash selectBestVideo.
    const hostileList: Record<string, unknown> = {
      GOOD: { url: 'https://v1.pinimg.com/videos/mc/720p/safe.mp4', width: 720, height: 1280 },
    };
    Object.defineProperty(hostileList, 'BOOM', {
      enumerable: true,
      get() {
        throw new Error('BOOM getter');
      },
    });
    const hostileEntry: Record<string, unknown> = {};
    Object.defineProperty(hostileEntry, 'url', {
      enumerable: true,
      get() {
        throw new Error('BOOM entry url');
      },
    });
    hostileList.BAD_ENTRY = hostileEntry;
    expect(selectBestVideo(hostileList as never)?.url).toBe(
      'https://v1.pinimg.com/videos/mc/720p/safe.mp4',
    );
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(selectBestVideo(revoked as never, [revoked as never])).toBeNull();
  });

  it('scans keys agnostically without requiring V_720P', () => {
    const selected = selectBestVideo({
      V_EXP3: { url: 'https://v1.pinimg.com/videos/mc/exp3/a.mp4', width: 480, height: 854 },
      V_EXP7: {
        url: 'https://v1.pinimg.com/videos/mc/exp7/b.mp4',
        width: 1080,
        height: 1920,
        duration: 9200,
      },
      mp4_custom: { url: 'https://v1.pinimg.com/videos/mc/custom/c.mp4', width: 720, height: 1280 },
    });
    expect(selected).toEqual({
      streamType: 'mp4',
      url: 'https://v1.pinimg.com/videos/mc/exp7/b.mp4',
      width: 1080,
      height: 1920,
      durationMs: 9200,
    });
  });

  it('ranks by area -> bitrate -> tierHint -> maxDim -> hostRank -> key -> url', () => {
    // Verified pixel area beats higher key hint & bitrate.
    expect(
      selectBestVideo({
        V_1080P: {
          url: 'https://v1.pinimg.com/videos/mc/1080p/a.mp4',
          width: 640,
          height: 640,
          bitrate: 999999,
        },
        V_480P: {
          url: 'https://v1.pinimg.com/videos/mc/480p/b.mp4',
          width: 720,
          height: 1280,
          bitrate: 100,
        },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/480p/b.mp4');

    // Missing dims lose to verified area even with V_1080P key.
    expect(
      selectBestVideo({
        V_1080P: { url: 'https://v1.pinimg.com/videos/mc/1080p/a.mp4' },
        V_360P: { url: 'https://v1.pinimg.com/videos/mc/360p/b.mp4', width: 360, height: 640 },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/360p/b.mp4');

    // Equal/missing area uses bitrate.
    expect(
      selectBestVideo({
        V_1080P: { url: 'https://v1.pinimg.com/videos/mc/1080p/a.mp4', bitrate: 500 },
        V_EXP3: { url: 'https://v1.pinimg.com/videos/mc/exp3/b.mp4', bitrate: 2000 },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/exp3/b.mp4');

    // Hex-hash prefix "1080abcdef.mp4" and pure hex key "1080deadbeef" MUST NOT false-match 1080 tier.
    expect(
      selectBestVideo({
        V_EXP3: { url: 'https://v1.pinimg.com/videos/mc/1080abcdef.mp4' },
        V_EXP7: { url: 'https://v1.pinimg.com/videos/mc/720p/abcd.mp4' },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/720p/abcd.mp4');
    expect(
      selectBestVideo({
        '1080deadbeef': { url: 'https://v1.pinimg.com/videos/mc/a.mp4' },
        '0000deadbeef': { url: 'https://v1.pinimg.com/videos/mc/720p/b.mp4' },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/720p/b.mp4');

    // Filename suffix *_720w.mp4 recognized.
    expect(
      selectBestVideo({
        A: { url: 'https://v1.pinimg.com/videos/mc/hash_480w.mp4' },
        B: { url: 'https://v1.pinimg.com/videos/mc/hash_720w.mp4' },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/hash_720w.mp4');

    // Equal area breaks tie by maxDim.
    expect(
      selectBestVideo({
        A: { url: 'https://v1.pinimg.com/videos/mc/a.mp4', width: 600, height: 600 },
        B: { url: 'https://v1.pinimg.com/videos/mc/b.mp4', width: 400, height: 900 },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/b.mp4');

    // Host tie-break prefers v*.pinimg.com over external HTTPS hosts.
    expect(
      selectBestVideo({
        A: { url: 'https://cdn.example.com/v.mp4', width: 720, height: 1280 },
        B: { url: 'https://v1.pinimg.com/videos/mc/720p/v.mp4', width: 720, height: 1280 },
      })?.url,
    ).toBe('https://v1.pinimg.com/videos/mc/720p/v.mp4');

    // Order-independent deterministic tie-break.
    const forward = selectBestVideo({
      Z: { url: 'https://v1.pinimg.com/videos/mc/720p/same.mp4', width: 720, height: 1280 },
      A: { url: 'https://v1.pinimg.com/videos/mc/720p/same.mp4', width: 720, height: 1280 },
    });
    const reverse = selectBestVideo({
      A: { url: 'https://v1.pinimg.com/videos/mc/720p/same.mp4', width: 720, height: 1280 },
      Z: { url: 'https://v1.pinimg.com/videos/mc/720p/same.mp4', width: 720, height: 1280 },
    });
    expect(forward).toEqual(reverse);
  });

  it('returns HLS strictly when zero MP4 candidates exist across both inputs and never fabricates /720p/*.mp4', () => {
    const hlsOnly = selectBestVideo({
      V_HLSV4: {
        url: 'https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/master.m3u8',
        width: 720,
        height: 1280,
      },
      V_720P: {
        // URL wins over misleading V_720P key.
        url: 'https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/alt.m3u8',
        width: 1080,
        height: 1920,
      },
    });
    expect(hlsOnly).toEqual({
      streamType: 'hls',
      url: 'https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/alt.m3u8',
      width: 1080,
      height: 1920,
    });

    // MP4 in storyVideos beats HLS in videoList.
    const mixed = selectBestVideo(
      {
        V_HLSV3_WEB: {
          url: 'https://v1.pinimg.com/videos/mc/hls/aa/bb/master.m3u8',
          width: 1080,
          height: 1920,
        },
      },
      [
        null,
        {
          videos: {
            video_list: {
              V_EXP7: {
                url: 'https://v1.pinimg.com/videos/mc/720p/ok.mp4',
                width: 480,
                height: 854,
              },
            },
          },
        },
      ],
    );
    expect(mixed?.streamType).toBe('mp4');
    expect(mixed?.url).toBe('https://v1.pinimg.com/videos/mc/720p/ok.mp4');
  });

  it('propagates isAnimatedGifVideo per candidate without leaking across siblings and omits invalid numbers', () => {
    const story: StoryVideoContainer[] = [
      {
        is_gif: true,
        video_list: {
          V_480P: { url: 'https://v1.pinimg.com/videos/mc/480p/gif.mp4', width: 480, height: 480 },
        },
      },
      {
        video_list: {
          V_720P: {
            url: 'https://v1.pinimg.com/videos/mc/720p/winner.mp4',
            width: 720,
            height: 1280,
            duration: -10,
          },
        },
      },
    ];
    const winner = selectBestVideo(undefined, story);
    expect(winner).toEqual({
      streamType: 'mp4',
      url: 'https://v1.pinimg.com/videos/mc/720p/winner.mp4',
      width: 720,
      height: 1280,
    });
    expect('isAnimatedGifVideo' in (winner ?? {})).toBe(false);
    expect('durationMs' in (winner ?? {})).toBe(false);

    const gifWinner = selectBestVideo({
      V_720P: {
        url: 'https://v1.pinimg.com/videos/mc/720p/anim.mp4',
        width: 0,
        height: -5,
        duration: Number.NaN,
        format: 'gif',
      },
    });
    expect(gifWinner).toEqual({
      streamType: 'mp4',
      url: 'https://v1.pinimg.com/videos/mc/720p/anim.mp4',
      isAnimatedGifVideo: true,
    });

    const optGif = selectBestVideo(
      { V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/opt.mp4' } },
      undefined,
      { isGif: true },
    );
    expect(optGif?.isAnimatedGifVideo).toBe(true);
  });

  it('remains pure and imports only types from ../core/types', () => {
    const src = stripComments(readFileSync(resolve('src/media/video-selector.ts'), 'utf8'));
    expect(src).not.toMatch(
      /\b(?:window|document|location|navigator|process|Buffer|unsafeWindow)\b/,
    );
    expect(src).not.toMatch(/\bGM_[A-Za-z0-9_]+\b/);
    expect(src).not.toMatch(/\bjszip\b/i);
    const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(imports).toEqual(['../core/types']);
  });

  it('rejects html/xml/json/txt/svg under /hls/ (VS-HLS-EXT), rejects ?format=m3u, and handles sparse arrays safely', () => {
    const rejected = [
      'https://v1.pinimg.com/videos/hls/evil.html',
      'https://v1.pinimg.com/videos/hls/evil.htm',
      'https://v1.pinimg.com/videos/hls/evil.xml',
      'https://v1.pinimg.com/videos/hls/evil.json',
      'https://v1.pinimg.com/videos/hls/evil.txt',
      'https://v1.pinimg.com/videos/hls/evil.svg',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=m3u',
    ];
    for (const url of rejected) {
      expect(classifyVideoUrl(url), `expected null for ${url}`).toBeNull();
    }

    const sparse: StoryVideoContainer[] = [];
    sparse[10_000_000] = {
      video_list: {
        V_720P: {
          url: 'https://v1.pinimg.com/videos/mc/720p/sparse.mp4',
          width: 720,
          height: 1280,
        },
      },
    };
    expect(selectBestVideo(undefined, sparse)?.url).toBe(
      'https://v1.pinimg.com/videos/mc/720p/sparse.mp4',
    );
  });

  it('fails closed on 7-pass query smuggling, encoded manifest or trailing whitespace paths, and trailing-dot hostnames', () => {
    const rejected = [
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=%2525252525256d3u8',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?output=%25252525252568ls',
      'https://v1.pinimg.com/videos/hls/a.ism/%6danifest',
      'https://v1.pinimg.com/videos/hls/%6danifest/a',
      'https://v1.pinimg.com/videos/hls/a.ism/Mani%66est',
      'https://v1.pinimg.com/videos/hls/a.ism/manifest.m3u8',
      'https://v1.pinimg.com/videos/hls/manifest/a.m3u8',
      'https://v1.pinimg.com/videos/hls/evil.html%20',
      'https://v1.pinimg.com/videos/hls/manifest%20',
      'https://v1.pinimg.com./videos/mc/720p/a.mp4',
    ];
    for (const url of rejected) {
      expect(classifyVideoUrl(url), `expected null for ${url}`).toBeNull();
    }
  });

  it('rejects manifest tokens with underscore or digit suffixes on smuggled keys while keeping benign keys intact (MR-QUERY-UNDERSCORE-BOUNDARY-01)', () => {
    const rejected = [
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=m3u8_hd',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=hls_live',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=dash_live',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=hls2',
      'https://v1.pinimg.com/videos/mc/720p/a.mp4?format=mpd2',
    ];
    for (const url of rejected) {
      expect(classifyVideoUrl(url), `expected null for ${url}`).toBeNull();
    }
    expect(classifyVideoUrl('https://v1.pinimg.com/videos/mc/720p/a.mp4?v=m3u_test')).toEqual({
      streamType: 'mp4',
      url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4?v=m3u_test',
      isPinimgVideoHost: true,
    });
  });
});

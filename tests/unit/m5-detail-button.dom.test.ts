// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDedupStore } from '../../src/core/dedup';
import { createI18n } from '../../src/core/i18n';
import { createMemoryStorage } from '../../src/core/storage';
import type { PageContext, RawPinData } from '../../src/core/types';
import { createDetailButton, extractDomCarouselPin } from '../../src/ui/detail-button';

afterEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

function pinCtx(pinId: string): PageContext {
  return {
    kind: 'pin',
    pinId,
    pinIdKind: pinId.startsWith('e1_') ? 'obfuscated' : 'numeric',
    sourceLabel: 'Pin',
    hostname: 'www.pinterest.com',
  };
}

function setup(
  cachedPins: Record<string, RawPinData> = {},
  pagePins: Record<string, RawPinData> = {},
) {
  const host = document.createElement('div');
  const shadowRoot = host.attachShadow({ mode: 'open' });
  document.body.appendChild(host);
  const dedupStore = createDedupStore(createMemoryStorage());
  const i18n = createI18n('zh-CN');
  const onSaveDetail = vi.fn();
  const btn = createDetailButton({
    shadowRoot,
    doc: document,
    i18n,
    dedupStore,
    getCachedPin: (id) => cachedPins[id],
    extractPagePin: (id) => pagePins[id],
    onSaveDetail,
  });
  return { shadowRoot, dedupStore, i18n, onSaveDetail, btn };
}

describe('detail-button and DOM carousel fallback', () => {
  it('mounts on numeric and e1_ pin pages with positive DOM media even without JSON-LD', () => {
    const main = document.createElement('main');
    const details = document.createElement('div');
    details.setAttribute('data-test-id', 'CloseupDetails');
    const imgWrap = document.createElement('div');
    imgWrap.setAttribute('data-test-id', 'pin-closeup-image');
    const img = document.createElement('img');
    img.src = 'https://i.pinimg.com/736x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg';
    imgWrap.appendChild(img);
    details.appendChild(imgWrap);
    main.appendChild(details);
    document.body.appendChild(main);

    const { shadowRoot, dedupStore, i18n, onSaveDetail, btn } = setup();

    // Numeric pin without JSON-LD (API-only page)
    btn.update(pinCtx('15762667477554823'));
    expect(btn.isVisible()).toBe(true);
    const saveEl = shadowRoot.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement;
    expect(saveEl).not.toBeNull();
    expect(saveEl.getAttribute('data-ps-pin-id')).toBe('15762667477554823');

    saveEl.click();
    expect(onSaveDetail).toHaveBeenCalledTimes(1);
    expect(onSaveDetail.mock.calls[0]?.[0]?.pinId).toBe('15762667477554823');

    // Obfuscated e1_ pin preserves exact case
    btn.update(pinCtx('e1_AbCdEf-_0123'));
    expect(saveEl.getAttribute('data-ps-pin-id')).toBe('e1_AbCdEf-_0123');

    // Partial & saved badge sync + live locale switch
    dedupStore.markMediaSaved('e1_AbCdEf-_0123', 2, 'k1', 'carousel');
    btn.syncSavedState();
    expect(shadowRoot.querySelector('[data-ps-badge="partial"]')?.textContent).toContain('1/2');

    i18n.setLocale('en');
    expect(shadowRoot.querySelector('[data-ps-badge="partial"]')?.textContent).toContain(
      'Partially Saved (1/2)',
    );

    // Non-pin route unmounts button
    btn.update({ kind: 'board', sourceLabel: 'Board', hostname: 'www.pinterest.com' });
    expect(btn.isVisible()).toBe(false);
    expect(shadowRoot.querySelector('[data-ps-action="save-detail"]')).toBeNull();

    btn.destroy();
  });

  it('stays unmounted on soft-404 pages with zero positive media signals and ignores author avatars', () => {
    const main = document.createElement('main');
    const avatarWrap = document.createElement('div');
    avatarWrap.setAttribute('data-test-id', 'user-avatar');
    const avatar = document.createElement('img');
    avatar.src = 'https://i.pinimg.com/75x75_RS/11/22/33/11223344556677889900aabbccddeeff.jpg';
    avatarWrap.appendChild(avatar);
    main.appendChild(avatarWrap);
    document.body.appendChild(main);

    const { shadowRoot, btn } = setup();
    btn.update(pinCtx('404404404'));
    expect(btn.isVisible()).toBe(false);
    expect(shadowRoot.querySelector('[data-ps-action="save-detail"]')).toBeNull();
    btn.destroy();
  });

  it('mounts when cached interceptor pin, OG image, or valid JSON-LD exists and labels GIF-as-MP4', () => {
    const gifPin: RawPinData = {
      id: '777',
      is_gif: true,
      videos: {
        video_list: {
          V_720P: { url: 'https://v.pinimg.com/videos/mc/720p/aa/bb/cc.mp4' },
        },
      },
    };
    const { shadowRoot, btn } = setup({ '777': gifPin });
    btn.update(pinCtx('777'));
    expect(btn.isVisible()).toBe(true);
    expect(shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('GIF (MP4)');
    btn.destroy();

    // OG image signal alone suffices
    const ogMeta = document.createElement('meta');
    ogMeta.setAttribute('property', 'og:image');
    ogMeta.setAttribute(
      'content',
      'https://i.pinimg.com/originals/01/02/03/0102030405060708090a0b0c0d0e0f10.jpg',
    );
    document.head.appendChild(ogMeta);
    const ogSetup = setup();
    ogSetup.btn.update(pinCtx('888'));
    expect(ogSetup.btn.isVisible()).toBe(true);
    ogSetup.btn.destroy();
  });

  it('extracts DOM-only carousel fallback only when >= 2 valid unique slides exist', () => {
    const details = document.createElement('div');
    details.setAttribute('data-test-id', 'CloseupDetails');
    const carousel = document.createElement('div');
    carousel.setAttribute('data-test-id', 'closeup-carousel');

    const img1 = document.createElement('img');
    img1.src = 'https://i.pinimg.com/736x/11/11/11/11111111111111111111111111111111.jpg';
    const img1Dup = document.createElement('img');
    img1Dup.src = 'https://i.pinimg.com/236x/11/11/11/11111111111111111111111111111111.jpg';
    const img2 = document.createElement('img');
    img2.src = 'https://i.pinimg.com/736x/22/22/22/22222222222222222222222222222222.jpg';

    const avatarDiv = document.createElement('div');
    avatarDiv.setAttribute('data-test-id', 'avatar-box');
    const avatarImg = document.createElement('img');
    avatarImg.src = 'https://i.pinimg.com/75x75_RS/33/33/33/33333333333333333333333333333333.jpg';
    avatarDiv.appendChild(avatarImg);

    carousel.appendChild(img1);
    carousel.appendChild(img1Dup);
    carousel.appendChild(avatarDiv);
    details.appendChild(carousel);
    document.body.appendChild(details);

    // Only 1 unique valid slide -> undefined
    expect(extractDomCarouselPin(document, '555')).toBeUndefined();

    // Add 2nd distinct slide -> returns RawPinData carousel shape
    carousel.appendChild(img2);
    const extracted = extractDomCarouselPin(document, '555');
    expect(extracted?.id).toBe('555');
    expect(extracted?.carousel_data?.carousel_slots).toHaveLength(2);
    expect(extracted?.carousel_data?.carousel_slots?.[0]?.images?.['736x']?.url).toBe(img1.src);
    expect(extracted?.carousel_data?.carousel_slots?.[1]?.images?.['736x']?.url).toBe(img2.src);
  });

  it('excludes More Ideas/related/pinWrapper/other-pin links and empty video on soft-404 pages and carousels', () => {
    // Soft-404 with More Ideas img, related img, pinWrapper img, and empty <video> in <main>
    const main = document.createElement('main');
    const emptyVideo = document.createElement('video');
    const moreIdeas = document.createElement('section');
    moreIdeas.setAttribute('data-test-id', 'more-ideas');
    const moreImg = document.createElement('img');
    moreImg.src = 'https://i.pinimg.com/736x/aa/aa/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg';
    const moreCarousel = document.createElement('div');
    moreCarousel.setAttribute('data-test-id', 'pin-carousel');
    const mc1 = document.createElement('img');
    mc1.src = 'https://i.pinimg.com/736x/bb/bb/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg';
    const mc2 = document.createElement('img');
    mc2.src = 'https://i.pinimg.com/736x/cc/cc/cc/cccccccccccccccccccccccccccccccc.jpg';
    moreCarousel.append(mc1, mc2);
    moreIdeas.append(moreImg, moreCarousel);

    const related = document.createElement('div');
    related.setAttribute('data-test-id', 'related-pins');
    const relImg = document.createElement('img');
    relImg.src = 'https://i.pinimg.com/736x/dd/dd/dd/dddddddddddddddddddddddddddddddd.jpg';
    related.appendChild(relImg);

    const otherAnchor = document.createElement('a');
    otherAnchor.href = '/pin/999999/';
    const otherImg = document.createElement('img');
    otherImg.src = 'https://i.pinimg.com/736x/ee/ee/ee/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.jpg';
    otherAnchor.appendChild(otherImg);

    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-test-id', 'pinWrapper');
    const wrapImg = document.createElement('img');
    wrapImg.src = 'https://i.pinimg.com/736x/ff/ff/ff/ffffffffffffffffffffffffffffffff.jpg';
    wrapper.appendChild(wrapImg);

    main.append(emptyVideo, moreIdeas, related, otherAnchor, wrapper);
    document.body.appendChild(main);

    const { btn } = setup();
    btn.update(pinCtx('123456'));
    expect(btn.isVisible()).toBe(false);
    expect(extractDomCarouselPin(document, '123456')).toBeUndefined();

    // Even when explicit CloseupDetails exists, More Ideas carousel inside <main> is NOT grabbed
    const details = document.createElement('div');
    details.setAttribute('data-test-id', 'CloseupDetails');
    const mainImg = document.createElement('img');
    mainImg.src = 'https://i.pinimg.com/736x/12/34/56/1234567890abcdef1234567890abcdef.jpg';
    details.appendChild(mainImg);
    main.prepend(details);
    expect(extractDomCarouselPin(document, '123456')).toBeUndefined();

    // Single img inside CloseupDetails carousel stays labeled '图片', not '轮播图'
    const singleCar = document.createElement('div');
    singleCar.setAttribute('data-test-id', 'closeup-carousel');
    singleCar.appendChild(mainImg);
    details.appendChild(singleCar);
    btn.update(pinCtx('123456'));
    expect(btn.isVisible()).toBe(true);
    expect(btn.buildSummary(pinCtx('123456'))?.mediaHint).toBe('image');

    btn.destroy();
  });

  it('rejects srcset/currentSrc avatars, banned paths, webapp/non-pinimg og:image, and bare JSON-LD without media URL', () => {
    const main = document.createElement('main');
    const details = document.createElement('div');
    details.setAttribute('data-test-id', 'CloseupDetails');

    const badUrls = [
      'https://i.pinimg.com/60x60/aa/bb/cc/aabbccddeeff00112233445566778899.jpg',
      'https://i.pinimg.com/150x150/aa/bb/cc/aabbccddeeff00112233445566778899.jpg',
      'https://i.pinimg.com/280x280_RS/aa/bb/cc/aabbccddeeff00112233445566778899.jpg',
      'https://i.pinimg.com/webapp/logo.png',
      'https://i.pinimg.com/favicon/icon.png',
      'https://i.pinimg.com/emoji/smile.png',
    ];
    for (const badUrl of badUrls) {
      const img = document.createElement('img');
      img.src = badUrl;
      details.appendChild(img);
    }

    // srcset-only 75x75_RS
    const srcsetOnly = document.createElement('img');
    srcsetOnly.setAttribute(
      'srcset',
      'https://i.pinimg.com/75x75_RS/11/22/33/11223344556677889900aabbccddeeff.jpg 1x',
    );
    details.appendChild(srcsetOnly);

    // currentSrc-only 75x75_RS
    const currentSrcOnly = document.createElement('img');
    Object.defineProperty(currentSrcOnly, 'currentSrc', {
      value: 'https://i.pinimg.com/75x75_RS/22/33/44/22334455667788990011aabbccddeeff.jpg',
      configurable: true,
    });
    details.appendChild(currentSrcOnly);

    // Soft-404 webapp logo og:image + non-pinimg og:image + bare Pin JSON-LD without imageUrl
    const ogWebapp = document.createElement('meta');
    ogWebapp.setAttribute('property', 'og:image');
    ogWebapp.setAttribute('content', 'https://s.pinimg.com/webapp/logo_transparent_144x144.png');
    document.head.appendChild(ogWebapp);

    const ogGeneric = document.createElement('meta');
    ogGeneric.setAttribute('property', 'twitter:image');
    ogGeneric.setAttribute('content', 'https://example.com/generic-404.png');
    document.head.appendChild(ogGeneric);

    const ldScript = document.createElement('script');
    ldScript.type = 'application/ld+json';
    ldScript.textContent = JSON.stringify({ '@type': 'SocialMediaPosting', headline: 'Deleted' });
    document.head.appendChild(ldScript);

    main.appendChild(details);
    document.body.appendChild(main);

    const { btn } = setup();
    btn.update(pinCtx('404999'));
    expect(btn.isVisible()).toBe(false);
    btn.destroy();
  });

  it('handles all 5 detectMediaHint shapes and merges richer pagePin fields onto thin cachedPin', () => {
    const itemsPin: RawPinData = {
      id: 'c1',
      carousel_data: {
        carousel_slots: [],
        items: [
          {
            images: { '736x': { url: 'https://i.pinimg.com/736x/11/11/11/1111111111111111.jpg' } },
          },
          {
            images: { '736x': { url: 'https://i.pinimg.com/736x/22/22/22/2222222222222222.jpg' } },
          },
        ],
      },
    };
    const slotsPin: RawPinData = {
      id: 'c2',
      carousel_data: {
        carousel_slots: [],
        slots: [
          {
            images: { '736x': { url: 'https://i.pinimg.com/736x/11/11/11/1111111111111111.jpg' } },
          },
          {
            images: { '736x': { url: 'https://i.pinimg.com/736x/22/22/22/2222222222222222.jpg' } },
          },
        ],
      },
    };
    const topVideoPin: RawPinData = {
      id: 'v1',
      video_list: {
        V_720P: { url: 'https://v.pinimg.com/videos/mc/720p/aa/bb/cc.mp4' },
      },
    };
    const gifQueryPin: RawPinData = {
      id: 'g1',
      images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/anim.gif?t=1' } },
    };
    const genuineGifAndMp4Pin: RawPinData = {
      id: 'g2',
      is_gif: true,
      images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/real.gif' } },
      videos: {
        video_list: { V_720P: { url: 'https://v.pinimg.com/videos/mc/720p/aa/bb/cc.mp4' } },
      },
    };

    // Thin cached stub merged with richer pagePin carousel_data
    const thinCached: RawPinData = {
      id: 'm1',
      title: 'Cached Title',
      images: { '236x': { url: 'https://i.pinimg.com/236x/aa/bb/cc/stub.jpg' } },
    };
    const richPage: RawPinData = {
      id: 'm1',
      carousel_data: {
        items: [
          {
            images: { '736x': { url: 'https://i.pinimg.com/736x/11/11/11/1111111111111111.jpg' } },
          },
          {
            images: { '736x': { url: 'https://i.pinimg.com/736x/22/22/22/2222222222222222.jpg' } },
          },
        ],
      },
    };

    const s = setup(
      {
        c1: itemsPin,
        c2: slotsPin,
        v1: topVideoPin,
        g1: gifQueryPin,
        g2: genuineGifAndMp4Pin,
        m1: thinCached,
      },
      { m1: richPage },
    );

    expect(s.btn.buildSummary(pinCtx('c1'))?.mediaHint).toBe('carousel');
    expect(s.btn.buildSummary(pinCtx('c2'))?.mediaHint).toBe('carousel');
    expect(s.btn.buildSummary(pinCtx('v1'))?.mediaHint).toBe('video');
    expect(s.btn.buildSummary(pinCtx('g1'))?.mediaHint).toBe('gif');

    s.btn.update(pinCtx('g2'));
    expect(s.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('GIF 动图');

    s.btn.update(pinCtx('m1'));
    expect(s.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('轮播图');
    expect(s.btn.buildSummary(pinCtx('m1'))?.title).toBe('Cached Title');

    s.btn.destroy();
  });

  it('prevents empty videos.video_list shadowing, rejects empty video entries, and preserves pagePin metadata over empty cachedPin fields', () => {
    const mp4Url = 'https://v.pinimg.com/videos/mc/720p/aa/bb/cc.mp4';
    const origImg = 'https://i.pinimg.com/originals/aa/bb/cc/aabbccddeeff00112233445566778899.jpg';

    const s = setup(
      {
        singleEmptyVideos: {
          id: 'singleEmptyVideos',
          videos: { video_list: {} },
          video_list: { V_720P: { url: mp4Url } },
        },
        mergeCached: {
          id: 'mergeCached',
          videos: { video_list: {} },
          title: '',
          grid_title: '   ',
          board: {},
          pinner: {},
        },
        emptyEntry: {
          id: 'emptyEntry',
          videos: { video_list: { V_720P: {} } },
          images: { orig: { url: origImg } },
        },
        carouselPref: {
          id: 'carouselPref',
          carousel_data: {
            carousel_slots: [
              {
                images: {
                  '736x': { url: 'https://i.pinimg.com/736x/11/11/11/1111111111111111.jpg' },
                },
              },
            ],
            items: [
              {
                images: {
                  '736x': { url: 'https://i.pinimg.com/736x/11/11/11/1111111111111111.jpg' },
                },
              },
              {
                images: {
                  '736x': { url: 'https://i.pinimg.com/736x/22/22/22/2222222222222222.jpg' },
                },
              },
            ],
          },
        },
      },
      {
        mergeCached: {
          id: 'mergeCached',
          title: 'Real Title',
          board: { name: 'Real Board' },
          pinner: { username: 'alice' },
          video_list: { V_720P: { url: mp4Url } },
        },
      },
    );

    s.btn.update(pinCtx('singleEmptyVideos'));
    expect(s.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('MP4 视频');

    s.btn.update(pinCtx('mergeCached'));
    expect(s.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('MP4 视频');
    const mergedSummary = s.btn.buildSummary(pinCtx('mergeCached'));
    expect(mergedSummary?.title).toBe('Real Title');
    expect(mergedSummary?.boardName).toBe('Real Board');
    expect(mergedSummary?.author).toBe('alice');

    s.btn.update(pinCtx('emptyEntry'));
    expect(s.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('图片');

    s.btn.update(pinCtx('carouselPref'));
    expect(s.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('轮播图');

    s.btn.destroy();
  });

  it('hardens video src validation, allows blob: MSE, normalizes same-origin anchors, blocks percent-encoded banned paths, and supports lazy data: src + srcset', () => {
    const badVideoSrcs = [
      'https://evil.example.com/x.mp4',
      'https://i.pinimg.com/75x75/a/b/c.jpg',
      'about:blank',
      'data:,',
      'javascript:void(0)',
    ];
    for (const src of badVideoSrcs) {
      document.body.innerHTML = '';
      const details = document.createElement('div');
      details.setAttribute('data-test-id', 'CloseupDetails');
      const video = document.createElement('video');
      video.setAttribute('src', src);
      details.appendChild(video);
      document.body.appendChild(details);
      const s = setup();
      s.btn.update(pinCtx('404555'));
      expect(s.btn.isVisible(), `expected hidden for <video src="${src}">`).toBe(false);
      s.btn.destroy();
    }

    // Same-origin MSE blob: video remains visible on Pinterest origin
    const winWithBlobHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevBlobUrl = window.location.href;
    winWithBlobHappy.happyDOM?.setURL('https://www.pinterest.com/pin/123456/');
    try {
      document.body.innerHTML = '';
      const blobDetails = document.createElement('div');
      blobDetails.setAttribute('data-test-id', 'CloseupDetails');
      const blobVideo = document.createElement('video');
      blobVideo.setAttribute('src', 'blob:https://www.pinterest.com/11111111-2222-3333-4444');
      blobDetails.appendChild(blobVideo);
      document.body.appendChild(blobDetails);
      const blobSetup = setup();
      blobSetup.btn.update(pinCtx('123456'));
      expect(blobSetup.btn.isVisible()).toBe(true);
      blobSetup.btn.destroy();
    } finally {
      winWithBlobHappy.happyDOM?.setURL(prevBlobUrl);
    }

    // Same-origin localhost absolute & relative no-slash anchors excluded; //evil.example.com NOT rewritten to pinterest.com
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('http://localhost:3000/');
    try {
      const heroSrc = 'https://i.pinimg.com/736x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg';
      for (const excludedHref of ['http://localhost:3000/pin/999999/', 'pin/999999/']) {
        document.body.innerHTML = '';
        const details = document.createElement('div');
        details.setAttribute('data-test-id', 'CloseupDetails');
        const a = document.createElement('a');
        a.setAttribute('href', excludedHref);
        const img = document.createElement('img');
        img.src = heroSrc;
        a.appendChild(img);
        details.appendChild(a);
        document.body.appendChild(details);
        const s = setup();
        s.btn.update(pinCtx('123456'));
        expect(s.btn.isVisible(), `expected hidden for href="${excludedHref}"`).toBe(false);
        s.btn.destroy();
      }

      document.body.innerHTML = '';
      const extDetails = document.createElement('div');
      extDetails.setAttribute('data-test-id', 'CloseupDetails');
      const extAnchor = document.createElement('a');
      extAnchor.setAttribute('href', '//evil.example.com/pin/999999/');
      const extImg = document.createElement('img');
      extImg.src = heroSrc;
      extAnchor.appendChild(extImg);
      extDetails.appendChild(extAnchor);
      document.body.appendChild(extDetails);
      const extSetup = setup();
      extSetup.btn.update(pinCtx('123456'));
      expect(extSetup.btn.isVisible()).toBe(true);
      extSetup.btn.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }

    // Percent-encoded banned paths stay hidden in og:image and <img>
    const encodedBanned = [
      'https://i.pinimg.com/736x/%77ebapp/c.jpg',
      'https://i.pinimg.com/736x/%65moji/c.jpg',
      'https://i.pinimg.com/736x/%66avicon/c.jpg',
      'https://i.pinimg.com/736x/%73prites/c.jpg',
    ];
    for (const url of encodedBanned) {
      document.head.innerHTML = '';
      document.body.innerHTML = '';
      const meta = document.createElement('meta');
      meta.setAttribute('property', 'og:image');
      meta.setAttribute('content', url);
      document.head.appendChild(meta);
      const details = document.createElement('div');
      details.setAttribute('data-test-id', 'CloseupDetails');
      const img = document.createElement('img');
      img.src = url;
      details.appendChild(img);
      document.body.appendChild(details);
      const s = setup();
      s.btn.update(pinCtx('404777'));
      expect(s.btn.isVisible(), `expected hidden for encoded banned url "${url}"`).toBe(false);
      s.btn.destroy();
    }

    // Lazy-load data: placeholder src with valid pinimg srcset stays visible
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    const lazyDetails = document.createElement('div');
    lazyDetails.setAttribute('data-test-id', 'CloseupDetails');
    const lazyImg = document.createElement('img');
    lazyImg.setAttribute('src', 'data:image/gif;base64,R0lGODlhAQABAAAAACw=');
    lazyImg.setAttribute(
      'srcset',
      'https://i.pinimg.com/736x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg 1x',
    );
    lazyDetails.appendChild(lazyImg);
    document.body.appendChild(lazyDetails);
    const lazySetup = setup();
    lazySetup.btn.update(pinCtx('123456'));
    expect(lazySetup.btn.isVisible()).toBe(true);
    lazySetup.btn.destroy();
  });

  it('skips og:* and JSON-LD fallbacks when isHeadMetaTrusted returns false while preserving cachedPin and DOM media', () => {
    const ogImg = document.createElement('meta');
    ogImg.setAttribute('property', 'og:image');
    ogImg.setAttribute(
      'content',
      'https://i.pinimg.com/originals/aa/bb/cc/aabbccddeeff00112233445566778899.jpg',
    );
    const ogVid = document.createElement('meta');
    ogVid.setAttribute('property', 'og:video');
    ogVid.setAttribute('content', 'https://v.pinimg.com/videos/mc/720p/aa/bb/stale.mp4');
    const ogBoard = document.createElement('meta');
    ogBoard.setAttribute('name', 'pinterestapp:pinboard');
    ogBoard.setAttribute('content', 'Stale Board');
    const ldScript = document.createElement('script');
    ldScript.type = 'application/ld+json';
    ldScript.textContent = JSON.stringify({
      '@type': 'SocialMediaPosting',
      headline: 'Stale Title',
      author: { name: 'Stale Author' },
      image: 'https://i.pinimg.com/736x/11/22/33/11223344556677889900aabbccddeeff.jpg',
    });
    document.head.append(ogImg, ogVid, ogBoard, ldScript);

    const host = document.createElement('div');
    const shadowRoot = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const btn = createDetailButton({
      shadowRoot,
      doc: document,
      i18n: createI18n('en'),
      dedupStore: createDedupStore(createMemoryStorage()),
      getCachedPin: () => undefined,
      extractPagePin: () => undefined,
      isHeadMetaTrusted: (id) => id === '111',
      onSaveDetail: vi.fn(),
    });

    // Trusted pin ID sees OG/JSON-LD metadata
    btn.update(pinCtx('111'));
    expect(btn.isVisible()).toBe(true);
    const trustedSummary = btn.buildSummary(pinCtx('111'));
    expect(trustedSummary?.title).toBe('Stale Title');
    expect(trustedSummary?.author).toBe('Stale Author');
    expect(trustedSummary?.boardName).toBe('Stale Board');
    expect(trustedSummary?.mediaHint).toBe('video');

    // Untrusted pin ID ignores stale head tags completely
    btn.update(pinCtx('222'));
    expect(btn.isVisible()).toBe(false);
    const untrustedSummary = btn.buildSummary(pinCtx('222'));
    expect(untrustedSummary?.title).toBeUndefined();
    expect(untrustedSummary?.author).toBeUndefined();
    expect(untrustedSummary?.boardName).toBeUndefined();
    expect(untrustedSummary?.thumbnailUrl).toBeUndefined();
    expect(untrustedSummary?.mediaHint).toBe('image');

    // Valid DOM media still mounts the button without trusting head tags
    const details = document.createElement('div');
    details.setAttribute('data-test-id', 'CloseupDetails');
    const h1 = document.createElement('h1');
    h1.textContent = 'Fresh DOM Heading';
    const img = document.createElement('img');
    img.src = 'https://i.pinimg.com/736x/99/88/77/99887766554433221100ffeeddccbbaa.jpg';
    details.append(h1, img);
    document.body.appendChild(details);
    btn.update(pinCtx('222'));
    expect(btn.isVisible()).toBe(true);
    const domSummary = btn.buildSummary(pinCtx('222'));
    expect(domSummary?.title).toBe('Fresh DOM Heading');
    expect(domSummary?.author).toBeUndefined();
    expect(domSummary?.boardName).toBeUndefined();
    expect(domSummary?.thumbnailUrl).toBe(img.src);
    expect(domSummary?.mediaHint).toBe('image');

    btn.destroy();
  });

  it('aligns summary/merge trimming and fallbacks with media-resolver (C2-04+)', () => {
    const gifOrig = 'https://i.pinimg.com/originals/aa/bb/cc/aabbccddeeff00112233445566778899.gif';
    const s = setup(
      {
        p1: {
          id: 'p1',
          title: '   ',
          board: { name: '   ' },
          pinner: { full_name: '   ', username: 'alice' },
          native_creator: { full_name: '   ' },
          images: { orig: { url: '   ' } },
        },
        p2: {
          id: 'p2',
          title: 'Pinterest',
          grid_title: 'Grid Title',
          native_creator: { full_name: '  Bob Studio  ' },
        },
      },
      {
        p1: {
          id: 'p1',
          grid_title: 'Page Grid',
          board: { name: '  Design  ' },
          native_creator: { full_name: 'Real Bob' },
          images: { orig: { url: gifOrig } },
        },
      },
    );

    s.btn.update(pinCtx('p1'));
    expect(s.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('GIF 动图');
    const sum1 = s.btn.buildSummary({ ...pinCtx('p1'), sourceLabel: '   ', boardName: 'CtxBoard' });
    expect(sum1?.title).toBe('Page Grid');
    expect(sum1?.author).toBe('alice');
    expect(sum1?.boardName).toBe('Design');
    expect(sum1?.sourceLabel).toBe('Pin');

    s.btn.update(pinCtx('p2'));
    const sum2 = s.btn.buildSummary({ ...pinCtx('p2'), boardName: '  Ctx  ' });
    expect(sum2?.title).toBe('Grid Title');
    expect(sum2?.author).toBe('Bob Studio');
    expect(sum2?.boardName).toBe('Ctx');

    const sNative = setup(
      { p3: { id: 'p3', title: '', seo_title: 'SEO Title', native_creator: { full_name: '   ' } } },
      { p3: { id: 'p3', native_creator: { full_name: 'Page Creator' } } },
    );
    sNative.btn.update(pinCtx('p3'));
    const sum3 = sNative.btn.buildSummary(pinCtx('p3'));
    expect(sum3?.title).toBe('SEO Title');
    expect(sum3?.author).toBe('Page Creator');

    s.btn.destroy();
    sNative.btn.destroy();
  });

  it('fails closed on multi-encoded/non-media/cross-origin-blob URLs (DB-01, DB-02), relative/baseURI/PIN links (DB-03), and invalid video/carousel/gif entries (DB-04)', () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/111111/');
    try {
      const badMediaHtml = [
        '<img src="https://i.pinimg.com/736x/%2577ebapp/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" />',
        '<img src="https://i.pinimg.com/736x/%252577ebapp/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" />',
        '<video src="https://v.pinimg.com/%2577ebapp/a.mp4"></video>',
        '<video src="https://v.pinimg.com/%E0%A4%A/%77ebapp/a.mp4"></video>',
        '<video src="https://v.pinimg.com/videos/a.jp%2567"></video>',
        '<video src="https://i.pinimg.com/videos/page.html"></video>',
        '<video src="https://v.pinimg.com/videos/err.html"></video>',
        '<video src="https://v.pinimg.com/videos/err.xml"></video>',
        '<video src="https://v.pinimg.com/videos/page.%68tml"></video>',
        '<video src="blob:x"></video>',
        '<video src="blob:null/abc"></video>',
        '<video src="blob:https://evil.example.com/1234-5678"></video>',
        '<video src="blob:http://www.pinterest.com/1234-5678"></video>',
        '<video src="blob:javascript:alert(1)"></video>',
        '<a href="../999999/"><img src="https://i.pinimg.com/736x/aa/bb/cccccccccccccccccccccccccccccccc.jpg" /></a>',
        '<a href="/PIN/888888/"><img src="https://i.pinimg.com/736x/dd/ee/dddddddddddddddddddddddddddddddd.jpg" /></a>',
      ];
      for (const markup of badMediaHtml) {
        document.head.innerHTML = '';
        document.body.innerHTML = `<div data-test-id="CloseupDetails">${markup}</div>`;
        const s = setup();
        s.btn.update(pinCtx('111111'));
        expect(s.btn.isVisible(), markup).toBe(false);
        s.btn.destroy();
      }

      // <base href="https://www.pinterest.com/pin/"> + href="999999/" excluded in both visibility and DOM carousel
      document.head.innerHTML = '<base href="https://www.pinterest.com/pin/">';
      document.body.innerHTML =
        '<div data-test-id="CloseupDetails"><div data-test-id="pin-carousel">' +
        '<a href="999999/"><img src="https://i.pinimg.com/736x/aa/bb/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" /></a>' +
        '<a href="888888/"><img src="https://i.pinimg.com/736x/bb/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg" /></a>' +
        '</div></div>';
      const baseSetup = setup();
      baseSetup.btn.update(pinCtx('111111'));
      expect(baseSetup.btn.isVisible()).toBe(false);
      expect(extractDomCarouselPin(document, '111111')).toBeUndefined();
      baseSetup.btn.destroy();

      // Same-pin relative/query/hash links stay visible
      document.head.innerHTML = '';
      for (const goodHref of ['?foo=bar', '#comments', '../111111/']) {
        document.body.innerHTML =
          `<div data-test-id="CloseupDetails"><a href="${goodHref}">` +
          '<img src="https://i.pinimg.com/736x/aa/bb/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" />' +
          '</a></div>';
        const s = setup();
        s.btn.update(pinCtx('111111'));
        expect(s.btn.isVisible(), goodHref).toBe(true);
        s.btn.destroy();
      }

      // DB-04: pagePin MP4 beats cachedPin HLS-only; invalid video/gif/empty carousel slots rejected
      const mp4Url = 'https://v1.pinimg.com/videos/mc/720p/valid.mp4';
      const hlsUrl = 'https://v1.pinimg.com/videos/mc/hls/stream.m3u8';
      const db04 = setup(
        {
          hlsVsMp4: { id: 'hlsVsMp4', videos: { video_list: { V_HLSV3: { url: hlsUrl } } } },
          gifMp4: {
            id: 'gifMp4',
            is_gif: true,
            videos: { video_list: { V_HLSV3: { url: hlsUrl } } },
          },
          badCached: {
            id: 'badCached',
            images: { orig: { url: 'https://evil.com/fake.gif' } },
            carousel_data: { carousel_slots: [{}, {}] },
            videos: {
              video_list: {
                V1: { url: 'javascript:alert(1)' },
                V2: { url: 'not-a-url' },
                V3: { url: 'https://evil.com/x.m3u8' },
                V4: { url: 'https://i.pinimg.com/videos/page.html' },
              },
            },
          },
        },
        {
          hlsVsMp4: { id: 'hlsVsMp4', videos: { video_list: { V_720P: { url: mp4Url } } } },
          gifMp4: { id: 'gifMp4', videos: { video_list: { V_720P: { url: mp4Url } } } },
          badCached: { id: 'badCached', videos: { video_list: { V_720P: { url: mp4Url } } } },
        },
      );

      db04.btn.update(pinCtx('hlsVsMp4'));
      expect(db04.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('MP4 视频');
      db04.btn.update(pinCtx('gifMp4'));
      expect(db04.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('GIF (MP4)');
      db04.btn.update(pinCtx('badCached'));
      expect(db04.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('MP4 视频');
      db04.btn.destroy();
    } finally {
      document.head.innerHTML = '';
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('fixes P3 (nested HLS + top-level MP4), P4/NEW-04 (cross-regional /PIN/), NEW-05 (invalid carousel slots), and P7/NEW-07 (non-video extensions)', () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/111111/');
    try {
      // P4 / NEW-04: cross-regional uppercase /PIN/ excluded for both visibility and DOM carousel
      document.head.innerHTML = '';
      document.body.innerHTML =
        '<div data-test-id="CloseupDetails"><div data-test-id="pin-carousel">' +
        '<a href="https://es.pinterest.com/PIN/999999/"><img src="https://i.pinimg.com/736x/aa/bb/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg" /></a>' +
        '<a href="https://de.pinterest.com/PIN/888888/"><img src="https://i.pinimg.com/736x/bb/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg" /></a>' +
        '</div></div>';
      const p4 = setup();
      p4.btn.update(pinCtx('111111'));
      expect(p4.btn.isVisible()).toBe(false);
      expect(extractDomCarouselPin(document, '111111')).toBeUndefined();
      p4.btn.destroy();

      // P7 / NEW-07: non-video extensions rejected via classifyVideoUrl allowlist
      for (const badVideoUrl of [
        'https://v1.pinimg.com/videos/foo.php',
        'https://v.pinimg.com/videos/doc.pdf',
        'https://v.pinimg.com/videos/err.html.',
      ]) {
        document.body.innerHTML = `<div data-test-id="CloseupDetails"><video src="${badVideoUrl}"></video></div>`;
        const p7 = setup();
        p7.btn.update(pinCtx('111111'));
        expect(p7.btn.isVisible(), badVideoUrl).toBe(false);
        p7.btn.destroy();
      }

      // P3 & NEW-05: nested HLS + top-level MP4 detects MP4; invalid/evil carousel slots don't mask MP4
      document.body.innerHTML = '';
      const mp4Url = 'https://v1.pinimg.com/videos/mc/720p/valid.mp4';
      const hlsUrl = 'https://v1.pinimg.com/videos/mc/hls/stream.m3u8';
      const mixed = setup(
        {
          invalidSlots: {
            id: 'invalidSlots',
            carousel_data: {
              carousel_slots: [
                { url: 'javascript:alert(1)' },
                { url: 'not-a-url' },
                { images: { orig: { url: 'https://evil.com/a.jpg' } } },
              ],
            },
          },
          cachedNestedHls: {
            id: 'cachedNestedHls',
            videos: { video_list: { V_HLSV3: { url: hlsUrl } } },
          },
        },
        {
          p3PageOnly: {
            id: 'p3PageOnly',
            videos: { video_list: { V_HLSV3: { url: hlsUrl } } },
            video_list: { V_720P: { url: mp4Url } },
          },
          cachedNestedHls: {
            id: 'cachedNestedHls',
            videos: { video_list: { V_HLSV3: { url: hlsUrl } } },
            video_list: { V_720P: { url: mp4Url } },
          },
          invalidSlots: {
            id: 'invalidSlots',
            video_list: { V_720P: { url: mp4Url } },
          },
        },
      );
      mixed.btn.update(pinCtx('p3PageOnly'));
      expect(mixed.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('MP4 视频');
      mixed.btn.update(pinCtx('cachedNestedHls'));
      expect(mixed.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('MP4 视频');
      mixed.btn.update(pinCtx('invalidSlots'));
      expect(mixed.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe('MP4 视频');
      mixed.btn.destroy();

      // R3-02: extensionless /hls/ and .m3u streams must render HLS badge, not MP4 badge
      const hlsNoExt = 'https://v1.pinimg.com/videos/mc/hls/aa/aa/aa/master';
      const hlsM3u = 'https://v1.pinimg.com/videos/mc/hls/aa/aa/aa/master.m3u';
      const hlsPins = setup(
        {},
        {
          hlsNoExtPin: {
            id: 'hlsNoExtPin',
            videos: { video_list: { V_HLSV3: { url: hlsNoExt } } },
          },
          hlsM3uPin: {
            id: 'hlsM3uPin',
            video_list: { V_HLSV4: { url: hlsM3u } },
          },
        },
      );
      hlsPins.btn.update(pinCtx('hlsNoExtPin'));
      expect(hlsPins.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe(
        'HLS 视频',
      );
      hlsPins.btn.update(pinCtx('hlsM3uPin'));
      expect(hlsPins.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe(
        'HLS 视频',
      );
      hlsPins.btn.destroy();

      // R5-03: og:video-only fallback (no rawPin video list) must classify HLS vs MP4 via classifyVideoUrl
      const ogVideo = document.createElement('meta');
      ogVideo.setAttribute('property', 'og:video');
      document.head.appendChild(ogVideo);
      const ogOnly = setup();
      ogVideo.setAttribute('content', 'https://v1.pinimg.com/videos/mc/hls/aa/aa/aa/master.m3u8');
      ogOnly.btn.update(pinCtx('ogHlsM3u8'));
      expect(ogOnly.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe(
        'HLS 视频',
      );
      ogOnly.i18n.setLocale('en');
      expect(ogOnly.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe(
        'HLS Video',
      );
      ogVideo.setAttribute('content', 'https://v1.pinimg.com/videos/mc/hls/aa/aa/aa/master');
      ogOnly.btn.update(pinCtx('ogHlsNoExt'));
      expect(ogOnly.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe(
        'HLS Video',
      );
      ogOnly.i18n.setLocale('zh-CN');
      ogVideo.setAttribute('content', 'https://v1.pinimg.com/videos/mc/720p/aa/aa/aa/video.mp4');
      ogOnly.btn.update(pinCtx('ogMp4'));
      expect(ogOnly.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe(
        'MP4 视频',
      );
      ogOnly.i18n.setLocale('en');
      expect(ogOnly.shadowRoot.querySelector('.ps-detail-type-badge')?.textContent).toBe(
        'MP4 Video',
      );
      ogOnly.btn.destroy();
    } finally {
      document.head.innerHTML = '';
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });
});

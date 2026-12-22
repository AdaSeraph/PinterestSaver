// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { DEFAULT_TEMPLATE, formatFilename } from '../../src/core/filename';
import type { PageContext } from '../../src/core/types';
import { extractCardSummary } from '../../src/pinterest/card-extractor';

function makeEl(html: string): Element {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html.trim();
  const el = wrapper.firstElementChild;
  if (!el) {
    throw new Error('Expected HTML to produce an element');
  }
  return el;
}

const BOARD_CTX: PageContext = {
  kind: 'board',
  sourceLabel: 'Board',
  boardName: 'Ceramics',
  hostname: 'www.pinterest.com',
};

const JP_HOME_CTX: PageContext = {
  kind: 'home',
  sourceLabel: 'Home',
  hostname: 'jp.pinterest.com',
};

describe('extractCardSummary', () => {
  describe('Pin ID, origin, and detailUrl resolution', () => {
    it('extracts numeric, SEO slug, subpath, protocol-relative, bare relative, and case-preserved e1_ IDs', () => {
      const numeric = extractCardSummary(
        makeEl(`
          <div data-test-id="pinWrapper">
            <a href="/pin/12345/" aria-label="Stoneware Cup">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" />
            </a>
          </div>
        `),
        JP_HOME_CTX,
      );
      expect(numeric?.pinId).toBe('12345');
      expect(numeric?.pinIdKind).toBe('numeric');
      expect(numeric?.detailUrl).toBe('https://jp.pinterest.com/pin/12345/');

      const seo = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/minimalist-mug--12345/sent/?invite_code=track123#hash">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(seo?.pinId).toBe('12345');
      expect(seo?.detailUrl).toBe('https://www.pinterest.com/pin/minimalist-mug--12345/');

      const protoRel = extractCardSummary(
        makeEl(`
          <div>
            <a href="//www.pinterest.com/pin/777888/">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(protoRel?.pinId).toBe('777888');
      expect(protoRel?.detailUrl).toBe('https://www.pinterest.com/pin/777888/');

      const bareRel = extractCardSummary(
        makeEl(`
          <div>
            <a href="pin/556677/">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" />
            </a>
          </div>
        `),
        JP_HOME_CTX,
      );
      expect(bareRel?.pinId).toBe('556677');
      expect(bareRel?.detailUrl).toBe('https://jp.pinterest.com/pin/556677/');

      const obf = extractCardSummary(
        makeEl(`
          <a href="/pin/e1_AbCdEf-_0123/feedback/?x=1">
            <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" />
          </a>
        `),
        BOARD_CTX,
      );
      expect(obf?.pinId).toBe('e1_AbCdEf-_0123');
      expect(obf?.pinIdKind).toBe('obfuscated');
      expect(obf?.detailUrl).toBe('https://www.pinterest.com/pin/e1_AbCdEf-_0123/');
    });

    it('rejects invalid routes, external/excluded hosts, and malformed protocol-relative hrefs', () => {
      const badHrefs = [
        '/pin/create/',
        '/pin/edit/',
        'https://evil.com/pin/12345/',
        'https://accounts.pinterest.com/pin/12345/',
        '//evil.com/pin/12345/',
        '//accounts.pinterest.com/pin/12345/',
      ];

      for (const href of badHrefs) {
        const el = makeEl(
          `<div><a href="${href}"><img src="https://i.pinimg.com/736x/a.jpg" /></a></div>`,
        );
        expect(extractCardSummary(el, BOARD_CTX)).toBeNull();
      }
    });

    it('ranks numeric over e1_, media anchor over /sent/ action link, and supports gated/attr fallbacks', () => {
      const multi = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/e1_AbC123/" aria-label="Obfuscated link">Obf</a>
            <a href="/pin/98765/sent/?foo=bar" aria-label="Sent link">Send</a>
            <a href="/pin/98765/" aria-label="Primary Media">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(multi?.pinId).toBe('98765');
      expect(multi?.pinIdKind).toBe('numeric');
      expect(multi?.title).toBe('Primary Media');
      expect(multi?.detailUrl).toBe('https://www.pinterest.com/pin/98765/');

      const gated = extractCardSummary(
        makeEl(`
          <div data-test-id="gated-pin-rep" data-pin-id="445566">
            <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" alt="Gated Bowl" />
          </div>
        `),
        BOARD_CTX,
      );
      expect(gated?.pinId).toBe('445566');
      expect(gated?.title).toBe('Gated Bowl');

      const testAttr = extractCardSummary(
        makeEl(`<div data-test-pin-id="e1_TestCase_9"></div>`),
        BOARD_CTX,
      );
      expect(testAttr?.pinId).toBe('e1_TestCase_9');
      expect(testAttr?.pinIdKind).toBe('obfuscated');
      expect(testAttr?.thumbnailUrl).toBeUndefined();

      for (const badId of ['edit', 'e1_', 'foo--12345', '../123']) {
        expect(
          extractCardSummary(makeEl(`<div data-pin-id="${badId}"></div>`), BOARD_CTX),
        ).toBeNull();
      }
    });
  });

  describe('thumbnailUrl extraction and guards', () => {
    it('selects highest srcset width over smaller src and ignores data: placeholders', () => {
      const summary = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/111/">
              <img
                src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
                srcset="
                  https://i.pinimg.com/236x/aa/bb/cc/aabbcc.jpg 236w,
                  https://i.pinimg.com/474x/aa/bb/cc/aabbcc.jpg 474w,
                  https://i.pinimg.com/1200x/aa/bb/cc/aabbcc.jpg 1200w,
                  https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg 736w
                "
              />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(summary?.thumbnailUrl).toBe('https://i.pinimg.com/1200x/aa/bb/cc/aabbcc.jpg');
    });

    it('rejects avatars, _RS, tiny dimensions, non-image hosts, blob/data/svg, and keeps naturalWidth === 0', () => {
      const summary = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/222/">
              <div data-test-id="creator-avatar">
                <img src="https://i.pinimg.com/140x140_RS/11/22/33/avatar.jpg" />
              </div>
              <img src="https://i.pinimg.com/75x75_RS/11/22/33/tiny.jpg" />
              <img src="https://i.pinimg.com/60x60/11/22/33/sq.jpg" />
              <img src="https://i.pinimg.com/avatars/user_140.jpg" />
              <img src="https://i.pinimg.com/736x/11/22/33/pixel.jpg" width="16" height="16" />
              <img src="blob:https://www.pinterest.com/abc" />
              <img src="https://s.pinimg.com/webapp/icon.jpg" />
              <img src="https://v1.pinimg.com/736x/11/22/33/vid.jpg" />
              <img src="https://example.com/photo.jpg" />
              <img src="https://i.pinimg.com/736x/11/22/33/vector.svg" />
              <img src="https://i.pinimg.com/736x/aa/bb/cc/real.jpg" alt="Avatar fan art" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(summary?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/real.jpg');
      expect(summary?.title).toBe('Avatar fan art');
    });

    it('penalizes /vwebp/ below normal variants, keeps it as last resort, and falls back to video poster', () => {
      const preferred = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/333/">
              <img srcset="
                https://i.pinimg.com/vwebp/1200x/aa/bb/cc/aabbcc.webp 1200w,
                https://i.pinimg.com/236x/aa/bb/cc/aabbcc.jpg 236w
              " />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(preferred?.thumbnailUrl).toBe('https://i.pinimg.com/236x/aa/bb/cc/aabbcc.jpg');

      const vwebpOnly = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/334/">
              <img src="https://i.pinimg.com/vwebp/736x/aa/bb/cc/aabbcc.webp" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(vwebpOnly?.thumbnailUrl).toBe('https://i.pinimg.com/vwebp/736x/aa/bb/cc/aabbcc.webp');

      const poster = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/335/">
              <video poster="https://i.pinimg.com/736x/aa/bb/cc/poster.jpg"></video>
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(poster?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/poster.jpg');
      expect(poster?.mediaHint).toBe('video');
    });
  });

  describe('title extraction, noise filtering, and mediaHint heuristics', () => {
    it('applies priority aria-label > img.alt > caption, strips wrapper prefixes, and keeps genuine titles', () => {
      const fromAria = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/401/" aria-label="  This contains an image of:  Save\u200B the Ocean poster  ">
              <img src="https://i.pinimg.com/736x/a.jpg" alt="Alt Title" />
            </a>
            <div data-test-id="pin-title">Caption Title</div>
          </div>
        `),
        BOARD_CTX,
      );
      expect(fromAria?.title).toBe('Save the Ocean poster');

      const fromCaption = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/402/" aria-label="Save">
              <img src="https://i.pinimg.com/736x/a.jpg" alt="More actions" />
            </a>
            <button>Button Text</button>
            <div data-test-id="pin-title">Gift ideas</div>
          </div>
        `),
        BOARD_CTX,
      );
      expect(fromCaption?.title).toBe('Gift ideas');
      expect(fromCaption?.mediaHint).toBe('image');

      const brunch = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/403/">
              <img src="https://i.pinimg.com/736x/a.jpg" alt="Brunch at 12:30" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(brunch?.title).toBe('Brunch at 12:30');
      expect(brunch?.mediaHint).toBe('image');
    });

    it('filters EN and zh-CN noise titles to undefined', () => {
      const noises = [
        'Pin',
        'Save',
        'More actions',
        'Pinterest',
        'Image',
        '保存',
        '更多操作',
        '图片',
        '图钉',
        '0:15',
        '1/5',
      ];
      for (const noise of noises) {
        const summary = extractCardSummary(
          makeEl(`
            <div>
              <a href="/pin/450/" aria-label="${noise}">
                <img src="https://i.pinimg.com/736x/a.jpg" alt="${noise}" />
              </a>
            </div>
          `),
          BOARD_CTX,
        );
        expect(summary?.title).toBeUndefined();
      }
    });

    it('detects video, gif (including GIF-MP4), carousel, story, image, and unknown mediaHint accurately', () => {
      expect(
        extractCardSummary(
          makeEl('<div><a href="/pin/501/"><video></video><span>0:15</span></a></div>'),
          BOARD_CTX,
        )?.mediaHint,
      ).toBe('video');

      expect(
        extractCardSummary(
          makeEl(
            '<div><a href="/pin/502/"><img src="https://i.pinimg.com/736x/a.gif" /></a></div>',
          ),
          BOARD_CTX,
        )?.mediaHint,
      ).toBe('gif');

      expect(
        extractCardSummary(
          makeEl('<div><a href="/pin/503/"><video></video><span>动图</span></a></div>'),
          BOARD_CTX,
        )?.mediaHint,
      ).toBe('gif');

      expect(
        extractCardSummary(
          makeEl(
            '<div><a href="/pin/504/"><img src="https://i.pinimg.com/736x/a.jpg" /></a><div role="tablist"><button></button><button></button><button></button></div></div>',
          ),
          BOARD_CTX,
        )?.mediaHint,
      ).toBe('carousel');

      expect(
        extractCardSummary(
          makeEl(
            '<div><a href="/pin/505/"><img src="https://i.pinimg.com/736x/a.jpg" /></a><span>1/4</span></div>',
          ),
          BOARD_CTX,
        )?.mediaHint,
      ).toBe('carousel');

      expect(
        extractCardSummary(
          makeEl(
            '<div><a href="/pin/506/"><img src="https://i.pinimg.com/736x/a.jpg" /></a><span>1/1</span><span>2026/12</span></div>',
          ),
          BOARD_CTX,
        )?.mediaHint,
      ).toBe('image');

      expect(
        extractCardSummary(
          makeEl(
            '<div><a href="/pin/507/"><img src="https://i.pinimg.com/736x/a.jpg" /></a><span data-test-id="idea-pin-badge">Idea Pin</span></div>',
          ),
          BOARD_CTX,
        )?.mediaHint,
      ).toBe('story');

      expect(
        extractCardSummary(makeEl('<div><a href="/pin/508/"></a></div>'), BOARD_CTX)?.mediaHint,
      ).toBe('unknown');
    });
  });

  describe('More Ideas, filename.ts integration, and plugin host isolation', () => {
    it('prevents boardName leak for inMoreIdeas cards and collapses noise titles cleanly', () => {
      const cardEl = makeEl(`
        <div data-test-id="pinWrapper">
          <a href="/pin/12345/" aria-label="Minimalist Mug">
            <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" />
          </a>
        </div>
      `);

      const savedSummary = extractCardSummary(cardEl, BOARD_CTX);
      expect(savedSummary?.boardName).toBe('Ceramics');
      expect(savedSummary?.inMoreIdeas).toBeUndefined();
      expect(formatFilename(DEFAULT_TEMPLATE, savedSummary ?? {}, 'jpg')).toBe(
        'Ceramics_Minimalist Mug_12345.jpg',
      );

      const moreIdeasSummary = extractCardSummary(cardEl, BOARD_CTX, { inMoreIdeas: true });
      expect(moreIdeasSummary?.boardName).toBeUndefined();
      expect(moreIdeasSummary?.inMoreIdeas).toBe(true);
      expect(moreIdeasSummary?.sourceLabel).toBe('Board');
      const moreIdeasFilename = formatFilename(DEFAULT_TEMPLATE, moreIdeasSummary ?? {}, 'jpg');
      expect(moreIdeasFilename).toBe('Board_Minimalist Mug_12345.jpg');
      expect(moreIdeasFilename).not.toContain('Ceramics');

      const noiseCard = makeEl(`
        <div>
          <a href="/pin/12345/" aria-label="Save">
            <img src="https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg" alt="保存" />
          </a>
        </div>
      `);
      const noiseSummary = extractCardSummary(noiseCard, BOARD_CTX);
      expect(formatFilename(DEFAULT_TEMPLATE, noiseSummary ?? {}, 'jpg')).toBe(
        'Ceramics_12345.jpg',
      );
    });

    it('completely ignores [data-ps-host] overlays inside cards', () => {
      const card = makeEl(`
        <div data-test-id="pinWrapper">
          <div data-ps-host="true">
            <a href="/pin/999999/" aria-label="Hijacked Title">
              <img src="https://i.pinimg.com/736x/ff/ee/dd/fake.jpg" />
            </a>
            <span>GIF</span>
          </div>
          <a href="/pin/12345/" aria-label="Real Title">
            <img src="https://i.pinimg.com/736x/aa/bb/cc/real.jpg" />
          </a>
        </div>
      `);
      const summary = extractCardSummary(card, BOARD_CTX);
      expect(summary?.pinId).toBe('12345');
      expect(summary?.title).toBe('Real Title');
      expect(summary?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/real.jpg');
      expect(summary?.mediaHint).toBe('image');
    });
  });

  describe('M4 iteration 2 regressions (C1-C8)', () => {
    it('C1: loops wrapper prefix stripping to fixed point and falls back to img.alt when empty', () => {
      const nested = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/901/" aria-label="Pin page: This contains an image of: Handcrafted Mug">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" alt="Alt" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(nested?.title).toBe('Handcrafted Mug');

      const empty = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/902/" aria-label="Pin page: This contains an image of: ">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" alt="Real Alt" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(empty?.title).toBe('Real Alt');
    });

    it('C2: strips extension nodes, buttons, and metadata from cloned caption elements', () => {
      const cases: Array<[string, string]> = [
        [
          '<div data-test-id="pin-title">Ceramic Mug<span data-ps-badge>Saved</span></div>',
          'Ceramic Mug',
        ],
        [
          '<div data-test-id="pin-title">Mug<div data-ps-host><span>Saved</span></div></div>',
          'Mug',
        ],
        ['<div data-test-id="pin-title">Mug <button>Share</button></div>', 'Mug'],
        ['<div data-test-id="pin-title">Mug<svg><title>Icon</title></svg></div>', 'Mug'],
      ];
      for (const [captionHtml, expectedTitle] of cases) {
        const el = makeEl(`
          <div>
            <a href="/pin/903/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
            ${captionHtml}
          </div>
        `);
        expect(extractCardSummary(el, BOARD_CTX)?.title).toBe(expectedTitle);
      }
    });

    it('C3: preserves thumbnails under pin-with-creator-credit wrapper', () => {
      const el = makeEl(`
        <div class="c">
          <div data-test-id="pin-with-creator-credit">
            <a href="/pin/904/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
            <span>by Alice</span>
          </div>
        </div>
      `);
      expect(extractCardSummary(el, BOARD_CTX)?.thumbnailUrl).toBe(
        'https://i.pinimg.com/736x/aa/bb/cc/h.jpg',
      );
    });

    it('C5-C8: handles percentage width, naturalWidth=1+srcset, protocol-relative srcset, safe filenames, and 1200x vs 236w ranking', () => {
      const pct = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/905/"><img width="40%" src="https://i.pinimg.com/736x/aa/bb/cc/pct.jpg" /></a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(pct?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/pct.jpg');

      const tinyNatEl = makeEl(`
        <div>
          <a href="/pin/906/">
            <img
              src="https://i.pinimg.com/236x/aa/bb/cc/pixel.jpg"
              srcset="https://i.pinimg.com/736x/aa/bb/cc/real.jpg 736w"
            />
          </a>
        </div>
      `);
      Object.defineProperty(tinyNatEl.querySelector('img')!, 'naturalWidth', { value: 1 });
      expect(extractCardSummary(tinyNatEl, BOARD_CTX)?.thumbnailUrl).toBe(
        'https://i.pinimg.com/736x/aa/bb/cc/real.jpg',
      );

      const protoRel = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/907/">
              <img srcset="//evil.com/736x/bad.jpg 1200w, //i.pinimg.com/736x/aa/bb/cc/ok.jpg 736w" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(protoRel?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/ok.jpg');

      const avatarFilename = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/908/"><img src="https://i.pinimg.com/736x/aa/bb/cc/avatar.jpg" /></a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(avatarFilename?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/avatar.jpg');

      const rsFilename = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/909/"><img src="https://i.pinimg.com/736x/aa/bb/cc/abc_rs.jpg" /></a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(rsFilename?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/abc_rs.jpg');

      const widthRank = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/910/">
              <img
                src="https://i.pinimg.com/1200x/aa/bb/cc/a.jpg"
                srcset="https://i.pinimg.com/236x/aa/bb/cc/a.jpg 236w"
              />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(widthRank?.thumbnailUrl).toBe('https://i.pinimg.com/1200x/aa/bb/cc/a.jpg');
    });

    it('C4 & C8: skips tiny img alt, caption fraction/duration mediaHint, data-only images, and bare pin/ badge anchors', () => {
      const tinyAlt = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/911/">
              <img width="16" height="16" src="https://i.pinimg.com/736x/aa/bb/cc/icon.jpg" alt="Icon Alt" />
              <img src="https://i.pinimg.com/736x/aa/bb/cc/real.jpg" />
            </a>
            <div data-test-id="pin-title">3/4</div>
            <div data-test-id="desc">12:30</div>
            <div aria-label="play video"><a href="pin/911/">Watch</a></div>
          </div>
        `),
        BOARD_CTX,
      );
      expect(tinyAlt?.title).toBeUndefined();
      expect(tinyAlt?.mediaHint).toBe('image');

      const tinyAltFallback = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/913/">
              <img width="16" height="16" src="https://i.pinimg.com/736x/aa/bb/cc/icon.jpg" alt="Icon Alt" />
              <img src="https://i.pinimg.com/736x/aa/bb/cc/real.jpg" />
            </a>
            <div data-test-id="pin-title">Real Vase</div>
          </div>
        `),
        BOARD_CTX,
      );
      expect(tinyAltFallback?.title).toBe('Real Vase');

      const dataOnly = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/912/">
              <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(dataOnly?.thumbnailUrl).toBeUndefined();
      expect(dataOnly?.mediaHint).toBe('unknown');
    });
  });

  describe('M4 iteration 3 regressions (Wave 2 challenge & review)', () => {
    it('#A: isolates wrapped pin-title/pinTitle/pinRepTitle/desc captions and inner aria-labels from detectMediaHint', () => {
      const wrappedCases = [
        '<div class="meta"><div data-test-id="pin-title">3/4</div></div>',
        '<div class="title-row"><div data-test-id="pin-title"><span>3/4</span></div></div>',
        '<span class="t"><span data-test-id="pinTitle">3/4</span></span>',
        '<div class="r"><div data-test-id="pinRepTitle">12:30</div></div>',
        '<div class="footer"><div data-test-id="desc">12:30</div></div>',
        '<div class="meta"><div data-test-id="pin-title">GIF</div></div>',
        '<div class="title-row"><div data-test-id="pin-title">Idea Pin</div></div>',
        '<div class="title-row"><div data-test-id="pin-title">3/4</div><button></button></div>',
        '<div data-test-id="pin-title"><span aria-label="Play video">Trailer</span></div>',
        '<div data-test-id="desc"><span aria-label="Play video">Tutorial</span></div>',
      ];
      for (const extraHtml of wrappedCases) {
        const el = makeEl(`
          <div>
            <a href="/pin/200/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
            ${extraHtml}
          </div>
        `);
        expect(extractCardSummary(el, BOARD_CTX)?.mediaHint, extraHtml).toBe('image');
      }

      const cardAsCaption = makeEl(`
        <div data-test-id="pin-title">
          <a href="/pin/201/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
          <span>3/4</span>
        </div>
      `);
      expect(extractCardSummary(cardAsCaption, BOARD_CTX)?.mediaHint).toBe('image');
    });

    it('#C: keeps discount-tag, action-figure-tag, creator-account-name, and country-name text inside pin-title', () => {
      const cases: Array<[string, string]> = [
        [
          '<div data-test-id="pin-title"><span data-test-id="discount-tag">Discount</span> Vase</div>',
          'Discount Vase',
        ],
        [
          '<div data-test-id="pin-title"><span data-test-id="action-figure-tag">Action</span> Figure</div>',
          'Action Figure',
        ],
        [
          '<div data-test-id="pin-title"><span data-test-id="creator-account-name">Studio</span> Mug</div>',
          'Studio Mug',
        ],
        [
          '<div data-test-id="pin-title"><span data-test-id="country-name">Japan</span> Pottery</div>',
          'Japan Pottery',
        ],
        [
          '<div data-test-id="pin-title">Teapot <span data-test-id="pin-actions">•••</span></div>',
          'Teapot',
        ],
      ];
      for (const [captionHtml, expected] of cases) {
        const el = makeEl(`
          <div>
            <a href="/pin/202/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
            ${captionHtml}
          </div>
        `);
        expect(extractCardSummary(el, BOARD_CTX)?.title, captionHtml).toBe(expected);
      }
    });

    it('#D: skips aria-hidden=true on or wrapping caption elements', () => {
      const cases = [
        '<div aria-hidden="true"><div data-test-id="pin-title">Hidden Noise</div></div><div data-test-id="pin-title">Real Title</div>',
        '<div data-test-id="pin-title" aria-hidden="true">Hidden Noise</div><div data-test-id="pin-title">Real Title</div>',
      ];
      for (const captionHtml of cases) {
        const el = makeEl(`
          <div>
            <a href="/pin/203/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
            ${captionHtml}
          </div>
        `);
        expect(extractCardSummary(el, BOARD_CTX)?.title, captionHtml).toBe('Real Title');
      }
    });

    it('#F: strips extension badges and buttons inside extractCardAuthor', () => {
      const el = makeEl(`
        <div>
          <a href="/pin/204/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
          <div data-test-id="creator-profile-name">Alice<span data-ps-badge>Pro</span><button>Follow</button></div>
        </div>
      `);
      expect(extractCardSummary(el, BOARD_CTX)?.author).toBe('Alice');
    });

    it('matches width hints against pathname only and skips alt on tiny naturalDimension images', () => {
      const querySpoof = extractCardSummary(
        makeEl(`
          <div>
            <a href="/pin/205/">
              <img
                srcset="
                  https://i.pinimg.com/236x/aa/bb/cc/small.jpg?next=/originals/ 236w,
                  https://i.pinimg.com/736x/aa/bb/cc/large.jpg 736w
                "
              />
            </a>
          </div>
        `),
        BOARD_CTX,
      );
      expect(querySpoof?.thumbnailUrl).toBe('https://i.pinimg.com/736x/aa/bb/cc/large.jpg');

      const tinyNatAlt = makeEl(`
        <div>
          <a href="/pin/206/">
            <img src="https://i.pinimg.com/736x/aa/bb/cc/pixel.jpg" alt="Pixel Noise" />
            <img src="https://i.pinimg.com/736x/aa/bb/cc/real.jpg" alt="Real Photo" />
          </a>
        </div>
      `);
      const firstImg = tinyNatAlt.querySelector('img')!;
      Object.defineProperty(firstImg, 'naturalWidth', { value: 1 });
      Object.defineProperty(firstImg, 'naturalHeight', { value: 1 });
      expect(extractCardSummary(tinyNatAlt, BOARD_CTX)?.title).toBe('Real Photo');
    });
  });

  describe('M4 iteration 4 regressions (Wave 3 review & challenge)', () => {
    it('preserves nested creator-profile-* and pinner-profile-* author elements while stripping author noise and followers', () => {
      const authorCases: Array<[string, string]> = [
        [
          '<div data-test-id="creator-profile-name"><span data-test-id="creator-profile-display-name">Alice</span></div>',
          'Alice',
        ],
        [
          '<div data-test-id="creator-profile-name"><a data-test-id="creator-profile-link" href="/alice/">Alice</a></div>',
          'Alice',
        ],
        [
          '<div data-test-id="creator-profile-name"><span data-test-id="creator-profile-handle">@alice</span></div>',
          '@alice',
        ],
        [
          '<div data-test-id="creator-profile-name"><span data-test-id="creator-profile-name-text">Alice</span></div>',
          'Alice',
        ],
        [
          '<div data-test-id="creator-profile-name">Alice<span data-test-id="creator-profile-text"> Studio</span></div>',
          'Alice Studio',
        ],
        [
          '<div data-test-id="creator-profile-name">Alice <span data-test-id="creator-profile-name">Studio</span></div>',
          'Alice Studio',
        ],
        [
          '<div data-test-id="pinner-name"><a data-test-id="pinner-profile-link" href="/bob/">Bob</a></div>',
          'Bob',
        ],
        [
          '<div data-test-id="pinner-name"><span data-test-id="pinner-profile-display-name">Bob</span></div>',
          'Bob',
        ],
        [
          '<div data-test-id="creator-profile-name">Alice<span data-test-id="followers">12k</span><span data-test-id="following">5</span><span data-test-id="verified-badge">✓</span><span data-test-id="creator-avatar">A</span><span data-test-id="saved">Saved</span></div>',
          'Alice',
        ],
      ];
      for (const [authorHtml, expected] of authorCases) {
        const el = makeEl(`
          <div>
            <a href="/pin/207/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
            ${authorHtml}
          </div>
        `);
        expect(extractCardSummary(el, BOARD_CTX)?.author, authorHtml).toBe(expected);
      }

      const hiddenAuthor = makeEl(`
        <div>
          <a href="/pin/208/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
          <div aria-hidden="true"><div data-test-id="creator-profile-name">Hidden</div></div>
          <div data-test-id="pinner-name"><span data-test-id="pinner-profile-display-name">Visible</span></div>
        </div>
      `);
      expect(extractCardSummary(hiddenAuthor, BOARD_CTX)?.author).toBe('Visible');
    });

    it('strips follower and followers metadata badges inside pin titles', () => {
      const el = makeEl(`
        <div>
          <a href="/pin/209/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h.jpg" /></a>
          <div data-test-id="pin-title">Ceramics<span data-test-id="followers">12k</span><span data-test-id="follower">1</span></div>
        </div>
      `);
      expect(extractCardSummary(el, BOARD_CTX)?.title).toBe('Ceramics');
    });
  });

  describe('M4 iteration 7 regressions (Wave 6 challenge)', () => {
    it('skips leaf follower/followers/creator-followers/creatorFollowers badges in title fallback', () => {
      for (const tid of ['follower', 'followers', 'creator-followers', 'creatorFollowers']) {
        const el = makeEl(`
          <div id="card" data-test-id="pinWrapper">
            <a href="/pin/600000000002/">
              <img src="https://i.pinimg.com/474x/aa/bb/cc/main2.jpg" />
            </a>
            <span data-test-id="${tid}">12k followers</span>
            <div data-test-id="pin-desc">Real Title</div>
          </div>
        `);
        expect(extractCardSummary(el, JP_HOME_CTX)?.title, tid).toBe('Real Title');
      }
    });

    it('ignores camelCase avatar containers for thumbnailUrl and title extraction', () => {
      for (const tid of ['creatorProfileAvatar', 'userAvatar', 'profileImage', 'pinnerAvatar']) {
        const el = makeEl(`
          <div id="card" data-test-id="pinWrapper">
            <a href="/pin/600000000003/">
              <img src="https://i.pinimg.com/474x/aa/bb/cc/main3.jpg" />
            </a>
            <div data-test-id="${tid}">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/camel_avatar.jpg" alt="Camel Avatar Alt" />
            </div>
          </div>
        `);
        const summary = extractCardSummary(el, JP_HOME_CTX);
        expect(summary?.thumbnailUrl, tid).toBe('https://i.pinimg.com/474x/aa/bb/cc/main3.jpg');
        expect(summary?.title, tid).toBeUndefined();
      }
    });
  });

  describe('M4 iteration 8 regressions (Wave 7 challenge)', () => {
    it('ignores underscore-separated avatar/profile containers for thumbnailUrl and title extraction', () => {
      for (const tid of [
        'profile_image',
        'creator_profile',
        'creator_icon',
        'creator_photo',
        'pinner_photo',
        'pinner_icon',
        'pinner_profile',
      ]) {
        const el = makeEl(`
          <div id="card" data-test-id="pinWrapper">
            <a href="/pin/600000000003/">
              <img src="https://i.pinimg.com/474x/aa/bb/cc/main3.jpg" />
            </a>
            <div data-test-id="${tid}">
              <img src="https://i.pinimg.com/736x/aa/bb/cc/avatar_bad.jpg" alt="Avatar Alt Leak" />
            </div>
          </div>
        `);
        const summary = extractCardSummary(el, JP_HOME_CTX);
        expect(summary?.thumbnailUrl, tid).toBe('https://i.pinimg.com/474x/aa/bb/cc/main3.jpg');
        expect(summary?.title, tid).toBeUndefined();
      }
    });

    it('skips following badges in title leaf fallback and strips following inside pin-title', () => {
      const leafFallback = makeEl(`
        <div id="card" data-test-id="pinWrapper">
          <a href="/pin/600000000004/">
            <img src="https://i.pinimg.com/474x/aa/bb/cc/main4.jpg" />
          </a>
          <span data-test-id="following">120 following</span>
          <div data-test-id="pin-desc">Real Title</div>
        </div>
      `);
      expect(extractCardSummary(leafFallback, JP_HOME_CTX)?.title).toBe('Real Title');

      const nestedInTitle = makeEl(`
        <div id="card" data-test-id="pinWrapper">
          <a href="/pin/600000000005/">
            <img src="https://i.pinimg.com/474x/aa/bb/cc/main5.jpg" />
          </a>
          <div data-test-id="pin-title">Nordic Lamp <span data-test-id="following">120 following</span></div>
        </div>
      `);
      expect(extractCardSummary(nestedInTitle, JP_HOME_CTX)?.title).toBe('Nordic Lamp');
    });

    it('accepts obfuscated e1_ IDs containing -- in data-pin-id, data-test-pin-id, and href (G2-02)', () => {
      const cases = [
        {
          html: `<div data-pin-id="e1_abc--def"><img src="https://i.pinimg.com/736x/aa/bb/cc/h1.jpg" /></div>`,
          expectedId: 'e1_abc--def',
        },
        {
          html: `<div data-test-pin-id="e1_abc--12345"><img src="https://i.pinimg.com/736x/aa/bb/cc/h2.jpg" /></div>`,
          expectedId: 'e1_abc--12345',
        },
        {
          html: `<div><a href="/pin/seo-slug--e1_abc--def/"><img src="https://i.pinimg.com/736x/aa/bb/cc/h3.jpg" /></a></div>`,
          expectedId: 'e1_abc--def',
        },
      ];
      for (const tc of cases) {
        const summary = extractCardSummary(makeEl(tc.html), BOARD_CTX);
        expect(summary?.pinId, tc.html).toBe(tc.expectedId);
        expect(summary?.pinIdKind, tc.html).toBe('obfuscated');
      }
    });
  });
});

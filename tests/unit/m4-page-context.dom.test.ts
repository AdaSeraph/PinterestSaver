// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { detectPageContext } from '../../src/pinterest/page-context';

function makeDoc(html = ''): Document {
  const doc = document.implementation.createHTMLDocument('Test');
  doc.body.innerHTML = html;
  return doc;
}

describe('detectPageContext', () => {
  describe('home routes', () => {
    it('classifies root, query/hash, homefeed, following, and regional hosts as home', () => {
      const doc = makeDoc('<h1>Ignore me</h1>');

      expect(detectPageContext('https://www.pinterest.com/', doc)).toEqual({
        kind: 'home',
        sourceLabel: 'Home',
        hostname: 'www.pinterest.com',
      });
      expect(detectPageContext('https://www.pinterest.com/?utm=1#top', doc)).toEqual({
        kind: 'home',
        sourceLabel: 'Home',
        hostname: 'www.pinterest.com',
      });
      expect(detectPageContext('https://www.pinterest.com/homefeed/', doc)).toEqual({
        kind: 'home',
        sourceLabel: 'Home',
        hostname: 'www.pinterest.com',
      });
      expect(detectPageContext('https://www.pinterest.com/homefeed/?foo=bar', doc)).toEqual({
        kind: 'home',
        sourceLabel: 'Home',
        hostname: 'www.pinterest.com',
      });
      expect(detectPageContext('https://www.pinterest.com/following/', doc)).toEqual({
        kind: 'home',
        sourceLabel: 'Home',
        hostname: 'www.pinterest.com',
      });
      expect(detectPageContext('https://jp.pinterest.com/', doc)).toEqual({
        kind: 'home',
        sourceLabel: 'Home',
        hostname: 'jp.pinterest.com',
      });
      expect(detectPageContext('https://pinterest.de/', doc)).toEqual({
        kind: 'home',
        sourceLabel: 'Home',
        hostname: 'pinterest.de',
      });
    });
  });

  describe('pin detail routes', () => {
    it('extracts numeric, SEO multi-dash, subpath, and case-preserved obfuscated e1_ Pin IDs', () => {
      const doc = makeDoc('<div data-test-id="board-header"><h1>Pin Title Not Board</h1></div>');

      const numeric = detectPageContext('https://www.pinterest.com/pin/123456789012345678/', doc);
      expect(numeric).toEqual({
        kind: 'pin',
        sourceLabel: 'Pin',
        pinId: '123456789012345678',
        pinIdKind: 'numeric',
        hostname: 'www.pinterest.com',
      });
      expect(numeric.boardName).toBeUndefined();

      expect(
        detectPageContext('https://www.pinterest.com/pin/ceramic--mug--15762667477554823/', doc),
      ).toEqual({
        kind: 'pin',
        sourceLabel: 'Pin',
        pinId: '15762667477554823',
        pinIdKind: 'numeric',
        hostname: 'www.pinterest.com',
      });

      expect(
        detectPageContext('https://www.pinterest.com/pin/12345/sent/?invite_code=xyz', doc),
      ).toEqual({
        kind: 'pin',
        sourceLabel: 'Pin',
        pinId: '12345',
        pinIdKind: 'numeric',
        hostname: 'www.pinterest.com',
      });

      expect(detectPageContext('https://www.pinterest.com/pin/e1_AbCdEf-_0123/', doc)).toEqual({
        kind: 'pin',
        sourceLabel: 'Pin',
        pinId: 'e1_AbCdEf-_0123',
        pinIdKind: 'obfuscated',
        hostname: 'www.pinterest.com',
      });

      expect(detectPageContext('https://www.pinterest.com/pin/mug--e1_AbCdEf-_0123/', doc)).toEqual(
        {
          kind: 'pin',
          sourceLabel: 'Pin',
          pinId: 'e1_AbCdEf-_0123',
          pinIdKind: 'obfuscated',
          hostname: 'www.pinterest.com',
        },
      );
    });

    it('classifies invalid /pin/ non-detail routes as unknown (never profile or pin)', () => {
      const doc = makeDoc();
      const urls = [
        'https://www.pinterest.com/pin/',
        'https://www.pinterest.com/pin/create/',
        'https://www.pinterest.com/pin/edit/',
        'https://www.pinterest.com/pin/settings/',
        'https://www.pinterest.com/pin/builder/',
        'https://www.pinterest.com/pin/e1_/',
        'https://www.pinterest.com/pin/123abc/',
      ];

      for (const url of urls) {
        expect(detectPageContext(url, doc)).toEqual({
          kind: 'unknown',
          sourceLabel: 'Pinterest',
          hostname: 'www.pinterest.com',
        });
      }
    });
  });

  describe('search, explore, and profile routes', () => {
    it('classifies search and explore routes correctly', () => {
      const doc = makeDoc();

      for (const url of [
        'https://www.pinterest.com/search/',
        'https://www.pinterest.com/search/pins/?q=ceramics',
        'https://www.pinterest.com/search/boards/?q=art',
      ]) {
        expect(detectPageContext(url, doc).kind).toBe('search');
        expect(detectPageContext(url, doc).sourceLabel).toBe('Search');
      }

      for (const url of [
        'https://www.pinterest.com/today/',
        'https://www.pinterest.com/ideas/',
        'https://www.pinterest.com/ideas/ceramics/912345/',
        'https://www.pinterest.com/explore/',
        'https://www.pinterest.com/explore/minimalism/',
        'https://www.pinterest.com/discover/',
        'https://www.pinterest.com/categories/art/',
        'https://www.pinterest.com/topics/clay/',
      ]) {
        expect(detectPageContext(url, doc).kind).toBe('explore');
        expect(detectPageContext(url, doc).sourceLabel).toBe('Explore');
      }
    });

    it('classifies user profile tabs and self-profile shortcuts as profile', () => {
      const doc = makeDoc();
      const urls = [
        'https://www.pinterest.com/alice/',
        'https://www.pinterest.com/alice/_saved/',
        'https://www.pinterest.com/alice/_created/',
        'https://www.pinterest.com/alice/boards/',
        'https://www.pinterest.com/alice/pins/',
        'https://www.pinterest.com/alice/followers/',
        'https://www.pinterest.com/alice/following/',
        'https://www.pinterest.com/_saved/',
        'https://www.pinterest.com/_created/',
        'https://www.pinterest.com/me/',
      ];

      for (const url of urls) {
        expect(detectPageContext(url, doc)).toEqual({
          kind: 'profile',
          sourceLabel: 'Profile',
          hostname: 'www.pinterest.com',
        });
      }
    });
  });

  describe('board and section routes', () => {
    it('keeps sourceLabel fixed to Board (never leaking boardName)', () => {
      const doc = makeDoc('<div data-test-id="board-header"><h1>Ceramics</h1></div>');
      const ctx = detectPageContext('https://www.pinterest.com/alice/ceramics/', doc);
      expect(ctx).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        hostname: 'www.pinterest.com',
      });
      expect(ctx.sourceLabel).not.toBe(ctx.boardName);
    });

    it('prefers board-header h1, strips button metadata, and ignores dialogs/login/plugin host', () => {
      const headerDoc = makeDoc(`
        <div data-test-id="board-header"><h1>Header Board</h1></div>
        <main><h1>Generic H1</h1></main>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/my-board/', headerDoc).boardName,
      ).toBe('Header Board');

      const strippedDoc = makeDoc(`
        <div data-test-id="board-header">
          <span>Ceramics</span>
          <span data-test-id="pin-count">24 Pins</span>
          <button>Share</button>
        </div>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/', strippedDoc).boardName,
      ).toBe('Ceramics');

      const ignoredDoc = makeDoc(`
        <div data-test-id="board-header"><h1>(3) Pinterest</h1></div>
        <div role="dialog"><h1>Log in to Pinterest</h1></div>
        <div data-test-id="login-banner"><h1>Sign up</h1></div>
        <div data-ps-host="true"><h1>Plugin UI</h1></div>
        <main><h1>2026</h1></main>
      `);
      ignoredDoc.title = '(3) Wrong Title | Pinterest';
      expect(
        detectPageContext('https://www.pinterest.com/alice/archive/', ignoredDoc).boardName,
      ).toBe('2026');
    });

    it('falls back from noise headings to percent-decoded URL slug keeping hyphens', () => {
      const noiseDoc = makeDoc(`
        <div data-test-id="board-header"><h1>更多灵感</h1></div>
        <main><h1>12 Pins</h1></main>
      `);
      noiseDoc.title = '(5) Real Title? No';

      expect(
        detectPageContext('https://www.pinterest.com/alice/c%C3%A9ramique/', noiseDoc).boardName,
      ).toBe('céramique');
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramic-mugs/', noiseDoc).boardName,
      ).toBe('ceramic-mugs');
      expect(detectPageContext('https://www.pinterest.com/alice/100%25/', noiseDoc).boardName).toBe(
        '100%',
      );
    });

    it('handles section pages with separate headers, breadcrumb fallback, and slug fallback', () => {
      const separateDoc = makeDoc(`
        <div data-test-id="board-header"><h1>Ceramics</h1></div>
        <div data-test-id="section-header"><h1>Vases</h1></div>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/vases/', separateDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Vases',
        hostname: 'www.pinterest.com',
      });

      const breadcrumbDoc = makeDoc(`
        <nav><a href="/alice/ceramics/">Ceramics</a></nav>
        <main><h1>Vases</h1></main>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/vases/', breadcrumbDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Vases',
        hostname: 'www.pinterest.com',
      });

      const slugOnlyDoc = makeDoc('');
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/vases/', slugOnlyDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'ceramics',
        sectionName: 'vases',
        hostname: 'www.pinterest.com',
      });
    });

    it('treats more-ideas/more_ideas/feed as board without sectionName, and admin subpaths as unknown', () => {
      const doc = makeDoc('<div data-test-id="board-header"><h1>Ceramics</h1></div>');

      for (const seg of ['more-ideas', 'more_ideas', 'feed']) {
        const ctx = detectPageContext(`https://www.pinterest.com/alice/ceramics/${seg}/`, doc);
        expect(ctx).toEqual({
          kind: 'board',
          sourceLabel: 'Board',
          boardName: 'Ceramics',
          hostname: 'www.pinterest.com',
        });
        expect(ctx.sectionName).toBeUndefined();
      }

      for (const seg of [
        'edit',
        'settings',
        'analytics',
        'followers',
        'collaborators',
        'archive',
        'organize',
        'invite',
        'share',
      ]) {
        expect(
          detectPageContext(`https://www.pinterest.com/alice/ceramics/${seg}/`, doc).kind,
        ).toBe('unknown');
      }
    });
  });

  describe('regional TLDs, reserved paths, malformed URLs, and relative URLs', () => {
    it('accepts regional TLDs including trailing dot and rejects excluded subdomains and invalid inputs', () => {
      const doc = makeDoc();

      for (const host of [
        'www.pinterest.co.uk',
        'www.pinterest.com.au',
        'www.pinterest.se',
        'www.pinterest.com.',
      ]) {
        const ctx = detectPageContext(`https://${host}/alice/boards/`, doc);
        expect(ctx.kind).toBe('profile');
        expect(ctx.hostname).toBe(host.replace(/\.$/, ''));
      }

      const unknownUrls = [
        'https://www.pinterest.com/login/',
        'https://www.pinterest.com/settings/',
        'https://www.pinterest.com/about/',
        'https://www.pinterest.com/resource/PinResource/get/',
        'https://www.pinterest.com/api/v3/',
        'https://www.pinterest.com/alice/settings/',
        'https://www.pinterest.com/alice/edit/',
        'https://www.pinterest.com/u/b/s/extra/',
        'https://accounts.pinterest.com/alice/board/',
        'https://business.pinterest.de/alice/board/',
        'https://developers.pinterest.fr/alice/board/',
        'https://policy.pinterest.jp/alice/board/',
        'https://help.pinterest.se/alice/board/',
        'https://evil.com/alice/board/',
        'https://www.pinterest.com:8443/alice/board/',
        'https://user@www.pinterest.com/alice/board/',
        'https://www.pinterest.com//alice/board/',
        'https://www.pinterest.com/alice/%2e%2e/board/',
        'https://www.pinterest.com/alice/a%2fb/',
        'https://www.pinterest.com/alice/%E2%80%8Bboard/',
        'javascript:alert(1)',
        '',
        'not a url',
      ];

      for (const url of unknownUrls) {
        expect(detectPageContext(url, doc).kind).toBe('unknown');
      }
    });

    it('resolves relative paths safely on about:blank documents', () => {
      const win = new HappyWindow({ url: 'about:blank' });
      try {
        const doc = win.document as unknown as Document;
        doc.body.innerHTML = '<div data-test-id="board-header"><h1>Ceramics</h1></div>';
        expect(doc.baseURI).toBe('about:blank');

        expect(detectPageContext('/alice/ceramics/', doc)).toEqual({
          kind: 'board',
          sourceLabel: 'Board',
          boardName: 'Ceramics',
          hostname: 'www.pinterest.com',
        });
      } finally {
        win.happyDOM.close();
      }
    });
  });

  describe('M4 iteration 2 regressions (P1-P7)', () => {
    it('P1: rejects double trailing dot hosts on absolute URLs and doc.location.hostname', () => {
      const doc = makeDoc();
      expect(detectPageContext('https://www.pinterest.com../pin/123456/', doc).kind).toBe(
        'unknown',
      );

      const fakeDoc = {
        location: { hostname: 'www.pinterest.com..' },
        baseURI: 'about:blank',
        querySelector: () => null,
        querySelectorAll: () => [],
      } as unknown as Document;
      expect(detectPageContext('/pin/123456/', fakeDoc).kind).toBe('unknown');
    });

    it('P2: strips nested controls, counts, aria-hidden, dialog/login/more-ideas, and plugin UI in headings and breadcrumbs (including cross-realm)', () => {
      const headingCases = [
        '<div data-test-id="board-header"><h1>Ceramics <button>Share</button><span>12 Pins</span><span>(3)</span></h1></div>',
        '<div data-test-id="board-header"><h1>Ceramics <span data-test-id="board-pin-count">12 Pins</span><div data-ps-host>Saved</div></h1></div>',
        '<div data-test-id="board-header"><h1>Ceramics <span aria-hidden="true">★</span><span data-test-id="board-follower-count">10</span></h1></div>',
        '<div data-test-id="board-header"><span>Ceramics</span><div data-test-id="login-banner">Sign up</div><div role="dialog">Log in</div><div data-test-id="more-ideas-header">More Ideas</div></div>',
      ];
      for (const html of headingCases) {
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/', makeDoc(html)).boardName,
        ).toBe('Ceramics');
      }

      const breadcrumbDoc = makeDoc(`
        <nav><a href="/alice/ceramics/"><span>Ceramics</span> <span data-test-id="count">12 Pins</span></a></nav>
        <h1>Mugs</h1>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', breadcrumbDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Mugs',
        hostname: 'www.pinterest.com',
      });

      const originalElement = globalThis.Element;
      class FakeElement {}
      globalThis.Element = FakeElement as unknown as typeof Element;
      try {
        const crossRealmDoc = makeDoc(
          '<div data-test-id="board-header"><span>Ceramics</span><button>Share</button></div>',
        );
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/', crossRealmDoc).boardName,
        ).toBe('Ceramics');
      } finally {
        globalThis.Element = originalElement;
      }
    });

    it('P3: resolves board breadcrumb and section heading when board-header wraps section h1', () => {
      const nestedDoc = makeDoc(`
        <div data-test-id="board-header">
          <nav><a href="/alice/ceramics/">Ceramics</a></nav>
          <h1>Mugs</h1>
        </div>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', nestedDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Mugs',
        hostname: 'www.pinterest.com',
      });

      const siblingDoc = makeDoc(`
        <div data-test-id="board-header"><h1>Vases</h1></div>
        <nav><a href="/alice/ceramics/">Ceramics</a></nav>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/vases/', siblingDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Vases',
        hostname: 'www.pinterest.com',
      });
    });

    it('P4: iterates past ignored board/section headers and noise h1 elements', () => {
      const secDoc = makeDoc(`
        <div role="dialog"><div data-test-id="section-header"><h1>Fake Sec</h1></div></div>
        <div role="dialog"><div data-test-id="board-header"><h2>Fake Modal</h2></div></div>
        <div data-test-id="board-header"><h1>Ceramics</h1></div>
        <div data-test-id="section-header"><h1>Real Mugs</h1></div>
      `);
      expect(detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', secDoc)).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Real Mugs',
        hostname: 'www.pinterest.com',
      });

      const multiH1Doc = makeDoc(`
        <div data-test-id="board-header">
          <h1>Pinterest</h1>
          <h1>Real Board</h1>
          <p>Lots of pottery</p>
        </div>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/', multiH1Doc).boardName,
      ).toBe('Real Board');
    });

    it('P5: rejects whitespace-only decoded segments and trims padded slugs', () => {
      const doc = makeDoc();
      for (const url of [
        'https://www.pinterest.com/%20/',
        'https://www.pinterest.com/%20/saved/',
        'https://www.pinterest.com/%C2%A0/',
        'https://www.pinterest.com/\u00a0/',
      ]) {
        expect(detectPageContext(url, doc).kind).toBe('unknown');
      }
      expect(detectPageContext('https://www.pinterest.com/alice/%20foo%20/', doc).boardName).toBe(
        'foo',
      );
    });

    it('P6: keeps author-board-header and authenticated-layout while still ignoring auth walls', () => {
      const authorDoc = makeDoc(
        '<div data-test-id="author-board-header"><h1>Artist Ceramics</h1></div>',
      );
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/', authorDoc).boardName,
      ).toBe('Artist Ceramics');

      const authedDoc = makeDoc(
        '<div data-test-id="authenticated-layout"><div data-test-id="board-header"><h1>My Ceramics</h1></div></div>',
      );
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/', authedDoc).boardName,
      ).toBe('My Ceramics');

      for (const testId of [
        'login-banner',
        'signup-modal',
        'auth-wall',
        'auth-gate',
        'unauth-banner',
      ]) {
        const blockedDoc = makeDoc(`<div data-test-id="${testId}"><h1>Blocked Heading</h1></div>`);
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/', blockedDoc).boardName,
        ).toBe('ceramics');
      }
    });

    it('P7: rejects notification/stat noise headers without rejecting 2026 ideas', () => {
      for (const noise of [
        '(99+) Pinterest',
        '(1,234) Pinterest',
        '12.5k followers',
        '12 Pins · 3 sections',
      ]) {
        const doc = makeDoc(`<div data-test-id="board-header"><h1>${noise}</h1></div>`);
        expect(detectPageContext('https://www.pinterest.com/alice/ceramics/', doc).boardName).toBe(
          'ceramics',
        );
      }

      const ideasDoc = makeDoc('<div data-test-id="board-header"><h1>2026 ideas</h1></div>');
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/', ideasDoc).boardName,
      ).toBe('2026 ideas');
    });
  });

  describe('M4 iteration 3 regressions (Wave 2 challenge & review)', () => {
    it('#B: resolves parent board breadcrumb when section-header coexists with board-header matching section name, without noisy breadcrumb override', () => {
      const repros = [
        '<div data-test-id="board-header"><nav><a href="/alice/ceramics/">Ceramics</a></nav><div data-test-id="section-header"><h1>Mugs</h1></div></div>',
        '<div data-test-id="board-header"><nav><a href="/alice/ceramics/">Ceramics</a></nav><h1>Mugs</h1></div><div data-test-id="section-header"><h1>Mugs</h1></div>',
        '<div data-test-id="board-header"><nav><a href="/alice/ceramics/">Ceramics</a></nav><h1>Mugs</h1></div><div data-test-id="section-header"><h1>Mugs <span>12 Pins</span></h1></div>',
      ];
      for (const html of repros) {
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', makeDoc(html)),
          html,
        ).toEqual({
          kind: 'board',
          sourceLabel: 'Board',
          boardName: 'Ceramics',
          sectionName: 'Mugs',
          hostname: 'www.pinterest.com',
        });
      }

      const noisyNavDoc = makeDoc(`
        <div data-test-id="board-header"><h1>Ceramics</h1></div>
        <nav><a href="/alice/ceramics/">Back to Ceramics</a></nav>
        <main><h1>Vases</h1></main>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/vases/', noisyNavDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Vases',
        hostname: 'www.pinterest.com',
      });

      const noisyInlineDoc = makeDoc(`
        <div data-test-id="board-header"><h1>Ceramics</h1><a href="/alice/ceramics/">View all Ceramics</a></div>
        <main><h1>Vases</h1></main>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/vases/', noisyInlineDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Ceramics',
        sectionName: 'Vases',
        hostname: 'www.pinterest.com',
      });
    });

    it('#C: keeps country-label, account-name, discount-tag, and action-figure-label text while still stripping metadata tokens', () => {
      const cases: Array<[string, string]> = [
        [
          '<div data-test-id="board-header"><h1><span data-test-id="country-label">Japan</span> Travel</h1></div>',
          'Japan Travel',
        ],
        [
          '<div data-test-id="board-header"><div data-test-id="account-name">Ceramics</div></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1><span data-test-id="discount-tag">Discount</span> Finds</h1></div>',
          'Discount Finds',
        ],
        [
          '<div data-test-id="board-header"><h1><span data-test-id="action-figure-label">Action</span> Figures</h1></div>',
          'Action Figures',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span data-test-id="boardActions">•••</span><span data-test-id="pin-count">8 Pins</span></h1></div>',
          'Ceramics',
        ],
      ];
      for (const [html, expected] of cases) {
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/', makeDoc(html)).boardName,
          html,
        ).toBe(expected);
      }
    });

    it('#D: skips aria-hidden=true and nav headings inside board-header', () => {
      const cases = [
        '<div data-test-id="board-header"><div aria-hidden="true"><h1>Hidden Fake</h1></div><h1>Real Ceramics</h1></div>',
        '<div data-test-id="board-header"><h1 aria-hidden="true">Hidden Fake</h1><h1>Real Ceramics</h1></div>',
        '<div data-test-id="board-header"><nav><h1>Nav Noise</h1></nav><h1>Real Ceramics</h1></div>',
      ];
      for (const html of cases) {
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', makeDoc(html))
            .boardName,
          html,
        ).toBe('Real Ceramics');
      }
    });

    it('#E: preserves parenthesized years and leading parenthesized numbers inside headings while stripping trailing count badges', () => {
      const cases: Array<[string, string]> = [
        [
          '<div data-test-id="board-header"><h1><span>(2026)</span> Sketches</h1></div>',
          '(2026) Sketches',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(2026)</span></h1></div>',
          'Ceramics (2026)',
        ],
        [
          '<div data-test-id="board-header"><h1><span>(2025)</span> Portfolio</h1></div>',
          '(2025) Portfolio',
        ],
        [
          '<div data-test-id="board-header"><h1><span>(1)</span> Introduction</h1></div>',
          '(1) Introduction',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <button>Share</button><span>12 Pins</span><span>(3)</span></h1></div>',
          'Ceramics',
        ],
      ];
      for (const [html, expected] of cases) {
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/', makeDoc(html)).boardName,
          html,
        ).toBe(expected);
      }
    });
  });

  describe('M4 iteration 4 regressions (Wave 3 review & challenge)', () => {
    it('strips trailing parenthesized counts before React comments, PIs, and metadata siblings while preserving years and leading numbers', () => {
      const cases: Array<[string, string]> = [
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(42)</span><!--$--></h1></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(42)</span><!--/$--></h1></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(42)</span><!-- react-empty --></h1></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(42)</span><!-- react-text: 12 --></h1></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(42)</span> <span>12 Pins</span></h1></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(42)</span><small>3 sections</small></h1></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <div><span>(42)</span></div><span>12 Pins</span></h1></div>',
          'Ceramics',
        ],
        [
          '<div data-test-id="board-header"><h1><span>(2026)</span> Sketches</h1></div>',
          '(2026) Sketches',
        ],
        [
          '<div data-test-id="board-header"><h1>Ceramics <span>(2026)</span></h1></div>',
          'Ceramics (2026)',
        ],
        [
          '<div data-test-id="board-header"><h1><span>(1)</span> Introduction</h1></div>',
          '(1) Introduction',
        ],
      ];
      for (const [html, expected] of cases) {
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/', makeDoc(html)).boardName,
          html,
        ).toBe(expected);
      }

      const piDoc = makeDoc(
        '<div data-test-id="board-header"><h1>Ceramics <span>(42)</span></h1></div>',
      );
      piDoc.querySelector('h1')?.appendChild(piDoc.createProcessingInstruction('pi', 'react'));
      expect(detectPageContext('https://www.pinterest.com/alice/ceramics/', piDoc).boardName).toBe(
        'Ceramics',
      );
    });

    it('does not let spaceless or colon-prefixed Chinese noisy breadcrumbs clobber clean board-header names', () => {
      const prefixes = [
        '返回陶瓷',
        '查看全部陶瓷',
        '返回至陶瓷',
        '返回到陶瓷',
        '返回：陶瓷',
        '返回:陶瓷',
      ];
      for (const text of prefixes) {
        const doc = makeDoc(`
          <nav><a href="/alice/ceramics/">${text}</a></nav>
          <div data-test-id="board-header"><h1>Ceramics</h1></div>
          <main><h1>Mugs</h1></main>
        `);
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', doc),
          text,
        ).toEqual({
          kind: 'board',
          sourceLabel: 'Board',
          boardName: 'Ceramics',
          sectionName: 'Mugs',
          hostname: 'www.pinterest.com',
        });
      }

      const nestedNoisyDoc = makeDoc(`
        <div data-test-id="board-header">
          <nav><a href="/alice/ceramics/">返回陶瓷</a></nav>
          <h1>Mugs</h1>
        </div>
        <div data-test-id="section-header"><h1>Mugs</h1></div>
      `);
      expect(
        detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', nestedNoisyDoc),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Mugs',
        sectionName: 'Mugs',
        hostname: 'www.pinterest.com',
      });
    });

    it('excludes nested section-header descendants when extracting board-header name', () => {
      const repros = [
        '<div data-test-id="board-header"><div data-test-id="section-header"><h1>Mugs</h1></div><h1>Ceramics</h1></div>',
        '<div data-test-id="board-header"><div data-test-id="section-header"><h1>Mugs</h1></div><h2>Ceramics</h2></div>',
        '<div data-test-id="board-header"><h1>Ceramics <span data-test-id="section-header">Mugs</span></h1></div>',
      ];
      for (const html of repros) {
        expect(
          detectPageContext('https://www.pinterest.com/alice/ceramics/mugs/', makeDoc(html)),
          html,
        ).toEqual({
          kind: 'board',
          sourceLabel: 'Board',
          boardName: 'Ceramics',
          sectionName: 'Mugs',
          hostname: 'www.pinterest.com',
        });
      }
    });
  });

  describe('M4 iteration 7 regressions (Wave 6 challenge)', () => {
    it('strips trailing paren counts and trailing separator leaf spans when separated from metadata badges by punctuation, while keeping internal and sentence punctuation', () => {
      const cases: Array<[string, string]> = [
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>·</span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>•</span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>|</span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1>Botanicals<span>(42)</span><span>·</span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>·</span><span data-test-id="pin-count">12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>A</span> <span>·</span> <span>B</span></h1></div>',
          'A · B',
        ],
        [
          '<div data-test-id="board-header"><h1><span>A</span><span>·</span><span>B</span></h1></div>',
          'A·B',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>·</span><span>Summer</span></h1></div>',
          'Botanicals(42)·Summer',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Wait</span><span>!</span></h1></div>',
          'Wait!',
        ],
      ];
      for (const [html, expected] of cases) {
        expect(
          detectPageContext('https://www.pinterest.com/u/board/', makeDoc(html)).boardName,
          html,
        ).toBe(expected);
      }
    });
  });

  describe('M4 iteration 8 regressions (Wave 7 review & challenge)', () => {
    it('preserves trailing parenthesized tokens before sentence punctuation (. ! ? ...) and keeps plain trailing separators when no badge is removed', () => {
      const cases: Array<[string, string]> = [
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>!</span></h1></div>',
          'Botanicals(42)!',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Episode</span> <span>(1)</span> <span>?</span></h1></div>',
          'Episode (1) ?',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Part</span> <span>(2)</span> <span>.</span></h1></div>',
          'Part (2) .',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Part</span><span>(1)</span><span>...</span></h1></div>',
          'Part(1)...',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span>.</h1></div>',
          'Botanicals(42).',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span> <span>(42)</span> <span>.</span> <span>12 Pins</span></h1></div>',
          'Botanicals (42) .',
        ],
        [
          '<div data-test-id="board-header"><h1><span>A</span> <span>(42)</span> <span>·</span> <span>!</span></h1></div>',
          'A (42) · !',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>-</span></h1></div>',
          'Botanicals-',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>:</span></h1></div>',
          'Botanicals:',
        ],
      ];
      for (const [html, expected] of cases) {
        expect(
          detectPageContext('https://www.pinterest.com/u/board/', makeDoc(html)).boardName,
          html,
        ).toBe(expected);
      }
    });

    it('strips CJK/fullwidth separators, bare text separators, and b/i/em/strong inline separators after badge removal', () => {
      const jpCases: Array<[string, string]> = [
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>・</span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>｜</span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span>：</span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
      ];
      for (const [html, expected] of jpCases) {
        expect(
          detectPageContext('https://jp.pinterest.com/u/board/', makeDoc(html)).boardName,
          html,
        ).toBe(expected);
      }

      const inlineCases: Array<[string, string]> = [
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span>·<span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1>Botanicals<span>(42)</span> · <span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span> • <span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span> | <span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><b>·</b><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><i>•</i><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><em>｜</em><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><strong>：</strong><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span> • </span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span><span> | </span><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span> · <span data-test-id="pin-count">12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>Botanicals</span><span>(42)</span> · <!--$--><span>12 Pins</span></h1></div>',
          'Botanicals',
        ],
        [
          '<div data-test-id="board-header"><h1><span>A</span> <span>·</span> <span>B</span></h1></div>',
          'A · B',
        ],
      ];
      for (const [html, expected] of inlineCases) {
        expect(
          detectPageContext('https://www.pinterest.com/u/board/', makeDoc(html)).boardName,
          html,
        ).toBe(expected);
      }
    });

    it('strips and ignores camelCase loginModal, authWall, signupBanner, and unauthOverlay test IDs', () => {
      for (const tid of ['loginModal', 'authWall', 'signupBanner', 'unauthOverlay']) {
        const innerDoc = makeDoc(
          `<div data-test-id="board-header"><h1>Botanicals <span data-test-id="${tid}">Log in</span></h1></div>`,
        );
        expect(
          detectPageContext('https://www.pinterest.com/u/board/', innerDoc).boardName,
          `inner:${tid}`,
        ).toBe('Botanicals');

        const wrappedDoc = makeDoc(
          `<div data-test-id="${tid}"><div data-test-id="board-header"><h1>Log in Wall</h1></div></div>`,
        );
        expect(
          detectPageContext('https://www.pinterest.com/u/board/', wrappedDoc).boardName,
          `wrapped:${tid}`,
        ).toBe('board');

        const standaloneDoc = makeDoc(`<div data-test-id="${tid}"><h1>Log in Wall</h1></div>`);
        expect(
          detectPageContext('https://www.pinterest.com/u/board/', standaloneDoc).boardName,
          `standalone:${tid}`,
        ).toBe('board');
      }
    });
  });

  describe('M4 iteration 9 regressions (Wave 8 challenge)', () => {
    it('trims trailing bare separator text nodes inside nested wrappers (div, span, a, breadcrumb) while keeping internal and sentence punctuation', () => {
      const boardCases: Array<[string, string, string]> = [
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span> · <span>12 Pins</span></div></h1></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span>·<span>12 Pins</span></div></h1></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><span class="row"><span>Botanicals</span><span>(42)</span> • <span>12 Pins</span></span></h1></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><div class="row"><span>Botanicals</span><span>(42)</span> | <span>12 Pins</span></div></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span> · <span data-test-id="pin-count">12</span></div></h1></div>',
          'Botanicals',
        ],
        [
          'https://jp.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span>｜<span>12 Pins</span></div></h1></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span>·</div></h1></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><a href="/u/board/"><span>Botanicals</span><span>(42)</span> · <span>12 Pins</span></a></h1></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span> · <div>·</div><span>12 Pins</span></div></h1></div>',
          'Botanicals',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>A</span> · <span>B</span><span>12 Pins</span></div></h1></div>',
          'A · B',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span><span>!</span></div></h1></div>',
          'Botanicals(42)!',
        ],
        [
          'https://www.pinterest.com/u/board/',
          '<div data-test-id="board-header"><h1><div><span>Botanicals</span><span>(42)</span><span>!</span><span>12 Pins</span></div></h1></div>',
          'Botanicals(42)!',
        ],
      ];
      for (const [url, html, expected] of boardCases) {
        expect(detectPageContext(url, makeDoc(html)).boardName, html).toBe(expected);
      }

      const breadcrumbHtml =
        '<nav><a href="/u/board/"><div><span>Botanicals</span><span>(42)</span> · <span>12 Pins</span></div></a></nav><div data-test-id="section-header"><h2>Sec</h2></div>';
      expect(
        detectPageContext('https://www.pinterest.com/u/board/sec/', makeDoc(breadcrumbHtml)),
      ).toEqual({
        kind: 'board',
        sourceLabel: 'Board',
        boardName: 'Botanicals',
        sectionName: 'Sec',
        hostname: 'www.pinterest.com',
      });
    });
  });
});

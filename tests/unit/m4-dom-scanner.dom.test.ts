// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TEMPLATE, formatFilename } from '../../src/core/filename';
import type { PageContext, PinSummary } from '../../src/core/types';
import { createDomScanner, type DomScanner } from '../../src/pinterest/dom-scanner';

const BOARD_CTX: PageContext = {
  kind: 'board',
  sourceLabel: 'Board',
  boardName: 'Ceramics',
  hostname: 'www.pinterest.com',
};

const SEARCH_CTX: PageContext = {
  kind: 'search',
  sourceLabel: 'Search',
  hostname: 'www.pinterest.com',
};

let activeScanner: DomScanner | null = null;

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(() => {
      queueMicrotask(resolve);
    });
  });
}

function makeDoc(html: string): Document {
  const doc = document.implementation.createHTMLDocument('Test');
  doc.body.innerHTML = html;
  return doc;
}

afterEach(() => {
  activeScanner?.destroy();
  activeScanner = null;
  vi.useRealTimers();
});

describe('createDomScanner', () => {
  describe('Tier 1 primary selectors and nesting', () => {
    it('supports mixed primary selectors, nested wrappers, single-pin gated grid, multi-pin rejection, and data-pin-id cards', () => {
      const doc = makeDoc(`
        <div data-test-id="pinWrapper" id="nested-outer">
          <div data-test-id="pin" id="nested-inner">
            <a href="/pin/101/"><img src="https://i.pinimg.com/736x/1.jpg" alt="One" /></a>
            <a href="/pin/101/">One</a>
          </div>
        </div>
        <section data-test-id="gated-pin-grid" id="single-gated-grid">
          <div data-test-id="gated-pin-rep" id="single-gated-card">
            <a href="/pin/102/"><img src="https://i.pinimg.com/736x/2.jpg" alt="Two" /></a>
          </div>
        </section>
        <div data-test-id="pinWrapper" id="multi-pin-wrapper">
          <a href="/pin/103/"><img src="https://i.pinimg.com/736x/3.jpg" /></a>
          <a href="/pin/104/"><img src="https://i.pinimg.com/736x/4.jpg" /></a>
        </div>
        <div data-test-id="pin" data-pin-id="105" id="attr-card">
          <img src="https://i.pinimg.com/736x/5.jpg" alt="Five" />
        </div>
        <div data-test-id="pinWrapper" id="skeleton"></div>
      `);

      activeScanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
      const pins = activeScanner.getLoadedPins();
      expect(pins.map((p) => p.pinId)).toEqual(['101', '102', '103', '104', '105']);
      expect(activeScanner.getCardElementsByPinId('101')).toEqual([
        doc.getElementById('nested-outer'),
      ]);
      expect(activeScanner.getCardElementsByPinId('102')).toEqual([
        doc.getElementById('single-gated-card'),
      ]);
      expect(
        activeScanner.getSummaryForElement(doc.getElementById('multi-pin-wrapper')!),
      ).toBeNull();
      expect(activeScanner.getSummaryForElement(doc.getElementById('skeleton')!)).toBeNull();
    });
  });

  describe('Tier 2 structural fallback and zero overlap', () => {
    it('discovers srcset-only, video-only, sibling img+a, bare anchor, SEO slug, and e1_ cards without overlapping primary cards', () => {
      const doc = makeDoc(`
        <main class="board-page">
          <h1>Board Heading</h1>
          <div data-test-id="pinWrapper" id="primary-card">
            <a href="/pin/201/"><img src="https://i.pinimg.com/736x/a.jpg" /></a>
          </div>
          <div class="card" id="srcset-card">
            <a href="/pin/202/"><img srcset="https://i.pinimg.com/474x/b.jpg 474w" /></a>
          </div>
          <div class="card" id="video-card">
            <a href="/pin/203/"><video poster="https://i.pinimg.com/736x/c.jpg"></video></a>
          </div>
          <article class="card" id="sibling-card">
            <img src="https://i.pinimg.com/736x/d.jpg" />
            <a href="/pin/mug--204/">Mug</a>
          </article>
          <div class="promoted" id="promoted-card">
            <div class="img-wrap">
              <a href="/pin/e1_AbCdEf_205/"><img src="https://i.pinimg.com/736x/e.jpg" /></a>
            </div>
            <div class="meta">Footer Title</div>
          </div>
          <a id="bare-anchor" href="/pin/206/"><img src="https://i.pinimg.com/736x/f.jpg" /></a>
          <a href="https://evil.com/pin/999/"><img src="https://i.pinimg.com/736x/g.jpg" /></a>
          <a href="/pin/create/"><img src="https://i.pinimg.com/736x/h.jpg" /></a>
          <a href="/pin/207/">Stray text link without media</a>
        </main>
      `);

      activeScanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual([
        '201',
        '202',
        '203',
        '204',
        'e1_AbCdEf_205',
        '206',
      ]);
      expect(activeScanner.getCardElementsByPinId('201')).toEqual([
        doc.getElementById('primary-card'),
      ]);
      expect(activeScanner.getCardElementsByPinId('204')).toEqual([
        doc.getElementById('sibling-card'),
      ]);
      expect(activeScanner.getCardElementsByPinId('e1_AbCdEf_205')).toEqual([
        doc.getElementById('promoted-card'),
      ]);
      expect(activeScanner.getCardElementsByPinId('206')).toEqual([
        doc.getElementById('bare-anchor'),
      ]);
    });
  });

  describe('board More Ideas exclusion (F-40)', () => {
    it('excludes standalone EN/zh-CN More Ideas dividers and scoped sections only on board pages', () => {
      const html = `
        <div data-test-id="board-header">
          <h1>More Ideas</h1>
          <nav><a href="/alice/ceramics/more-ideas/">More Ideas</a></nav>
          <button data-test-id="more-ideas-tab">More ideas</button>
        </div>
        <div id="saved-grid">
          <div data-test-id="pinWrapper" id="saved-1">
            <a href="/pin/301/"><img src="https://i.pinimg.com/736x/1.jpg" alt="More Ideas" /></a>
            <h3>更多灵感</h3>
            <span>More Ideas for Cozy Bedrooms</span>
          </div>
        </div>
        <h2>更多灵感</h2>
        <div id="rec-grid">
          <div data-test-id="pinWrapper" id="rec-1">
            <a href="/pin/302/"><img src="https://i.pinimg.com/736x/2.jpg" alt="Recommended Vase" /></a>
          </div>
        </div>
      `;

      const boardDoc = makeDoc(html);
      activeScanner = createDomScanner(boardDoc, {}, { pageContext: BOARD_CTX });

      const defaultPins = activeScanner.getLoadedPins();
      expect(defaultPins.map((p) => p.pinId)).toEqual(['301']);
      expect(defaultPins[0]?.boardName).toBe('Ceramics');

      const allPins = activeScanner.getLoadedPins({ includeMoreIdeas: true });
      expect(allPins.map((p) => p.pinId)).toEqual(['301', '302']);
      const recPin = allPins.find((p) => p.pinId === '302');
      expect(recPin?.inMoreIdeas).toBe(true);
      expect(recPin?.boardName).toBeUndefined();
      expect(formatFilename(DEFAULT_TEMPLATE, recPin ?? {}, 'jpg')).toBe(
        'Board_Recommended Vase_302.jpg',
      );

      // findCardForTarget still resolves visible More Ideas cards.
      expect(
        activeScanner.findCardForTarget(boardDoc.getElementById('rec-1'))?.summary.inMoreIdeas,
      ).toBe(true);

      // On non-board pages, More Ideas exclusion is inactive.
      activeScanner.rescan(SEARCH_CTX);
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['301', '302']);
      expect(activeScanner.getLoadedPins().every((p) => !p.inMoreIdeas)).toBe(true);
    });

    it('keeps scoped more-ideas sections from poisoning subsequent saved sections and handles divider removal', async () => {
      const doc = makeDoc(`
        <section data-test-id="MoreIdeas">
          <h2>More ideas for this board</h2>
          <div data-test-id="pinWrapper" id="rec-before">
            <a href="/pin/401/"><img src="https://i.pinimg.com/736x/1.jpg" alt="Rec" /></a>
          </div>
        </section>
        <section data-test-id="saved-pins">
          <div data-test-id="pinWrapper" id="saved-after">
            <a href="/pin/402/"><img src="https://i.pinimg.com/736x/2.jpg" alt="Saved" /></a>
          </div>
        </section>
        <h3 id="divider-1">更多点子</h3>
        <div data-test-id="pinWrapper" id="middle">
          <a href="/pin/403/"><img src="https://i.pinimg.com/736x/3.jpg" alt="Middle" /></a>
        </div>
      `);

      const onCardUpdated = vi.fn();
      activeScanner = createDomScanner(doc, { onCardUpdated }, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['402']);

      doc.getElementById('divider-1')?.remove();
      await flushMicrotasks();

      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['402', '403']);
      expect(onCardUpdated).toHaveBeenCalledTimes(1);
      const updatedSummary = onCardUpdated.mock.calls[0]?.[1] as PinSummary | undefined;
      const prevSummary = onCardUpdated.mock.calls[0]?.[2] as PinSummary | undefined;
      expect(prevSummary?.inMoreIdeas).toBe(true);
      expect(updatedSummary?.inMoreIdeas).toBeUndefined();
      expect(updatedSummary?.boardName).toBe('Ceramics');
    });
  });

  describe('duplicate tracking (F-41), recycling, mutations, and safety', () => {
    it('deduplicates pins preferring non-More-Ideas summary regardless of DOM order', async () => {
      const doc = makeDoc(`
        <section data-test-id="more-ideas">
          <div data-test-id="pinWrapper" id="dup-more">
            <a href="/pin/501/"><img src="https://i.pinimg.com/736x/1.jpg" alt="More Copy" /></a>
          </div>
        </section>
        <section data-test-id="saved-pins">
          <div data-test-id="pinWrapper" id="dup-saved">
            <a href="/pin/501/"><img src="https://i.pinimg.com/736x/1.jpg" alt="Saved Copy" /></a>
          </div>
        </section>
      `);

      activeScanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getCardElementsByPinId('501')).toEqual([
        doc.getElementById('dup-more'),
        doc.getElementById('dup-saved'),
      ]);

      const loadedAll = activeScanner.getLoadedPins({ includeMoreIdeas: true });
      expect(loadedAll).toHaveLength(1);
      expect(loadedAll[0]?.title).toBe('Saved Copy');
      expect(loadedAll[0]?.boardName).toBe('Ceramics');

      // Defensive copies.
      loadedAll[0]!.title = 'Mutated';
      expect(activeScanner.getLoadedPins()[0]?.title).toBe('Saved Copy');

      doc.getElementById('dup-saved')?.remove();
      await flushMicrotasks();

      expect(activeScanner.getLoadedPins()).toEqual([]);
      expect(activeScanner.getLoadedPins({ includeMoreIdeas: true })).toHaveLength(1);
    });

    it('coalesces rapid mutations, ignores extension/style noise, handles recycling, and crosses ShadowRoot in findCardForTarget', async () => {
      const doc = makeDoc(`
        <div id="grid"></div>
        <div id="pinterest-saver-root" data-ps-host="true"><span id="panel-node">Ball</span></div>
      `);
      const onCardAdded = vi.fn();
      const onCardUpdated = vi.fn();
      const onCardRemoved = vi.fn();
      const onCallbackError = vi.fn();

      activeScanner = createDomScanner(
        doc,
        { onCardAdded, onCardUpdated, onCardRemoved },
        { pageContext: SEARCH_CTX, onCallbackError },
      );

      const grid = doc.getElementById('grid')!;
      for (let i = 1; i <= 10; i++) {
        const card = doc.createElement('div');
        card.setAttribute('data-test-id', 'pinWrapper');
        card.innerHTML = `<a href="/pin/${600 + i}/"><img src="https://i.pinimg.com/736x/${i}.jpg" alt="Pin ${i}" /></a>`;
        grid.appendChild(card);
      }
      await flushMicrotasks();
      expect(onCardAdded).toHaveBeenCalledTimes(10);

      // Ignore extension UI, data-ps-*, class, and style mutations.
      onCardAdded.mockClear();
      onCardUpdated.mockClear();
      onCardRemoved.mockClear();
      const firstCard = grid.firstElementChild!;
      firstCard.className = 'ps-selected';
      firstCard.setAttribute('style', 'outline: 2px solid red');
      firstCard.setAttribute('data-ps-selected', 'true');
      const overlay = doc.createElement('div');
      overlay.setAttribute('data-ps-overlay', 'true');
      overlay.innerHTML = '<button data-ps-action="save-pin">Save</button>';
      firstCard.appendChild(overlay);
      await flushMicrotasks();
      expect(onCardAdded).not.toHaveBeenCalled();
      expect(onCardUpdated).not.toHaveBeenCalled();
      expect(onCardRemoved).not.toHaveBeenCalled();

      // ShadowRoot traversal inside card vs floating panel.
      const host = doc.createElement('div');
      firstCard.appendChild(host);
      const shadow = host.attachShadow({ mode: 'open' });
      const innerBtn = doc.createElement('button');
      shadow.appendChild(innerBtn);
      expect(activeScanner.findCardForTarget(innerBtn)?.element).toBe(firstCard);
      expect(activeScanner.findCardForTarget(doc.getElementById('panel-node'))).toBeNull();
      expect(activeScanner.findCardForTarget(null)).toBeNull();

      // Virtualized card recycling updates pinId index.
      const link = firstCard.querySelector('a')!;
      link.setAttribute('href', '/pin/999/');
      await flushMicrotasks();
      expect(onCardUpdated).toHaveBeenCalledTimes(1);
      expect(activeScanner.getCardElementsByPinId('601')).toEqual([]);
      expect(activeScanner.getCardElementsByPinId('999')).toEqual([firstCard]);

      // Disconnected card is excluded immediately before microtask flush.
      firstCard.remove();
      expect(activeScanner.getCardElementsByPinId('999')).toEqual([]);
      expect(activeScanner.getSummaryForElement(firstCard)).toBeNull();
    });

    it('supports fixed-window debounceMs without starvation and isolates throwing/destroying callbacks', async () => {
      vi.useFakeTimers();
      const doc = makeDoc('<div id="grid"></div>');
      const onCardAdded = vi.fn();
      const onCallbackError = vi.fn();
      let shouldThrow = true;

      activeScanner = createDomScanner(
        doc,
        {
          onCardAdded: (el, summary) => {
            onCardAdded(el, summary);
            if (shouldThrow) {
              throw new Error('boom');
            }
          },
        },
        { pageContext: SEARCH_CTX, debounceMs: 50, onCallbackError },
      );

      const grid = doc.getElementById('grid')!;
      const card1 = doc.createElement('div');
      card1.setAttribute('data-test-id', 'pinWrapper');
      card1.innerHTML = '<a href="/pin/701/"><img src="https://i.pinimg.com/736x/1.jpg" /></a>';
      grid.appendChild(card1);
      await flushMicrotasks();
      vi.advanceTimersByTime(30);

      const card2 = doc.createElement('div');
      card2.setAttribute('data-test-id', 'pinWrapper');
      card2.innerHTML = '<a href="/pin/702/"><img src="https://i.pinimg.com/736x/2.jpg" /></a>';
      grid.appendChild(card2);
      await flushMicrotasks();
      vi.advanceTimersByTime(25);

      expect(onCardAdded).toHaveBeenCalledTimes(2);
      expect(onCallbackError).toHaveBeenCalledTimes(2);

      shouldThrow = false;
      activeScanner.destroy();
      activeScanner.destroy(); // idempotent
    });

    it('halts remaining callbacks when destroy() is invoked inside onCardRemoved and survives null body', () => {
      const doc = document.implementation.createHTMLDocument('Empty');
      doc.documentElement.removeChild(doc.body);
      expect(doc.body).toBeNull();
      const emptyScanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
      expect(emptyScanner.getLoadedPins()).toEqual([]);
      emptyScanner.destroy();

      const doc2 = makeDoc(`
        <div data-test-id="pinWrapper" id="c1"><a href="/pin/801/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
        <div data-test-id="pinWrapper" id="c2"><a href="/pin/802/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
      `);
      const removedIds: string[] = [];
      const scanner = createDomScanner(
        doc2,
        {
          onCardRemoved: (_el, prev) => {
            removedIds.push(prev.pinId);
            scanner.destroy();
          },
        },
        { pageContext: SEARCH_CTX },
      );
      doc2.getElementById('c1')?.remove();
      doc2.getElementById('c2')?.remove();
      scanner.refresh();
      expect(removedIds).toEqual(['801']);
    });
  });

  describe('M4 iteration 2 regressions (D1-D12)', () => {
    it('D1: invokes requestAnimationFrame and cancelAnimationFrame with owning receiver under batchMode raf', async () => {
      const happyWin = new HappyWindow({ url: 'https://www.pinterest.com/search/pins/' });
      const doc = happyWin.document as unknown as Document;
      doc.body.innerHTML = '<div id="grid"></div>';
      const win = doc.defaultView!;
      const scheduled: FrameRequestCallback[] = [];
      const cancelled: number[] = [];
      let nextId = 1;

      Object.defineProperty(win, 'requestAnimationFrame', {
        configurable: true,
        writable: true,
        value(this: unknown, cb: FrameRequestCallback): number {
          if (this !== win) {
            throw new TypeError('Illegal invocation');
          }
          scheduled.push(cb);
          return nextId++;
        },
      });
      Object.defineProperty(win, 'cancelAnimationFrame', {
        configurable: true,
        writable: true,
        value(this: unknown, id: number): void {
          if (this !== win) {
            throw new TypeError('Illegal invocation');
          }
          cancelled.push(id);
        },
      });

      try {
        const onCardAdded = vi.fn();
        activeScanner = createDomScanner(
          doc,
          { onCardAdded },
          { pageContext: SEARCH_CTX, batchMode: 'raf' },
        );

        const grid = doc.getElementById('grid')!;
        const card = doc.createElement('div');
        card.setAttribute('data-test-id', 'pinWrapper');
        card.innerHTML = '<a href="/pin/1001/"><img src="https://i.pinimg.com/736x/1.jpg" /></a>';
        grid.appendChild(card);
        await flushMicrotasks();

        expect(scheduled).toHaveLength(1);
        scheduled[0]?.(16);
        expect(onCardAdded).toHaveBeenCalledTimes(1);

        const card2 = doc.createElement('div');
        card2.setAttribute('data-test-id', 'pinWrapper');
        card2.innerHTML = '<a href="/pin/1002/"><img src="https://i.pinimg.com/736x/2.jpg" /></a>';
        grid.appendChild(card2);
        await flushMicrotasks();

        expect(scheduled).toHaveLength(2);
        activeScanner.destroy();
        activeScanner = null;
        expect(cancelled).toEqual([2]);
      } finally {
        happyWin.happyDOM.close();
      }
    });

    it('D2: keeps read methods non-mutating so onCardRemoved still fires after microtask flush', async () => {
      const doc = makeDoc(`
        <div data-test-id="pinWrapper" id="rm-card">
          <a href="/pin/1010/"><img src="https://i.pinimg.com/736x/1.jpg" alt="Removable" /></a>
        </div>
      `);
      const onCardRemoved = vi.fn();
      activeScanner = createDomScanner(doc, { onCardRemoved }, { pageContext: SEARCH_CTX });

      const card = doc.getElementById('rm-card')!;
      card.remove();

      expect(activeScanner.getLoadedPins()).toEqual([]);
      expect(activeScanner.getCardElementsByPinId('1010')).toEqual([]);
      expect(activeScanner.getSummaryForElement(card)).toBeNull();
      expect(activeScanner.findCardForTarget(card)).toBeNull();

      await flushMicrotasks();
      expect(onCardRemoved).toHaveBeenCalledTimes(1);
      expect((onCardRemoved.mock.calls[0]?.[1] as PinSummary | undefined)?.pinId).toBe('1010');
    });

    it('D3: prevents More Ideas immunity poisoning while scoping live more-ideas-tab-panel sections', () => {
      const doc = makeDoc(`
        <button data-test-id="more-ideas-tab"><span>More ideas</span></button>
        <div role="tab"><span>More ideas</span></div>
        <a href="/alice/ceramics/more-ideas/"><span>More ideas</span></a>
        <div data-test-id="more-ideas-cta"><span>More ideas</span></div>
        <div role="dialog"><h2>More Ideas</h2></div>
        <section data-test-id="more-ideas"></section>
        <div data-test-id="more-ideas-banner">New!</div>
        <div data-test-id="more-ideas-badge">Try it</div>
        <div data-test-id="pinWrapper" id="saved">
          <a href="/pin/1021/"><img src="https://i.pinimg.com/736x/1.jpg" alt="Saved" /></a>
        </div>
        <section data-test-id="more-ideas-tab-panel">
          <div data-test-id="pinWrapper" id="rec-panel">
            <a href="/pin/1022/"><img src="https://i.pinimg.com/736x/2.jpg" alt="Rec" /></a>
          </div>
        </section>
      `);
      activeScanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['1021']);
      const all = activeScanner.getLoadedPins({ includeMoreIdeas: true });
      expect(all.map((p) => [p.pinId, Boolean(p.inMoreIdeas)])).toEqual([
        ['1021', false],
        ['1022', true],
      ]);
    });

    it('D5: detects zh-CN/zh-TW/EU/ZWSP/colon/icon-img More Ideas dividers', () => {
      const dividers = [
        '<h3>更多想法</h3>',
        '<h3>更多靈感</h3>',
        '<h3>更多點子</h3>',
        '<h2>More ideas for your board</h2>',
        "<h2>Plus d'idées</h2>",
        '<h2>Más ideas</h2>',
        '<h2>Mehr Ideen</h2>',
        '<h2>More\u200BIdeas</h2>',
        '<h2>More Ideas:</h2>',
        '<h2><img src="/sparkle.png" alt=""/>More Ideas</h2>',
      ];
      for (const dividerHtml of dividers) {
        const doc = makeDoc(`
          <div data-test-id="pinWrapper"><a href="/pin/1031/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
          ${dividerHtml}
          <div data-test-id="pinWrapper"><a href="/pin/1032/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          dividerHtml,
        ).toEqual(['1031']);
        scanner.destroy();
      }
    });

    it('D4, D6, D10: prevents Tier 2 swallowing .grid/headers, rejects avatar/non-image hosts, and handles bare pin/ siblings', () => {
      const docHeading = makeDoc(`
        <div id="grid" class="grid">
          <h1>My Board</h1>
          <a id="a401" href="/pin/401/"><img src="https://i.pinimg.com/236x/aa/bb/cc/aabbcc111.jpg" /></a>
        </div>
      `);
      const s1 = createDomScanner(docHeading, {}, { pageContext: BOARD_CTX });
      expect(s1.getCardElementsByPinId('401')).toEqual([docHeading.getElementById('a401')]);
      s1.destroy();

      const docHeader = makeDoc(`
        <div id="grid" class="grid">
          <div data-test-id="board-header">Board Title</div>
          <a id="a403" href="/pin/403/"><img src="https://i.pinimg.com/236x/aa/bb/cc/aabbcc111.jpg" /></a>
        </div>
      `);
      const s2 = createDomScanner(docHeader, {}, { pageContext: BOARD_CTX });
      expect(s2.getCardElementsByPinId('403')).toEqual([docHeader.getElementById('a403')]);
      s2.destroy();

      const docDesc = makeDoc(`
        <div id="grid" class="grid">
          <div id="card" class="card"><a href="/pin/402/"><img src="https://i.pinimg.com/236x/aa/bb/cc/aabbcc111.jpg" /></a></div>
          <p>Board description text</p>
        </div>
      `);
      const s3 = createDomScanner(docDesc, {}, { pageContext: BOARD_CTX });
      expect(s3.getCardElementsByPinId('402')).toEqual([docDesc.getElementById('card')]);
      s3.destroy();

      const docMedia = makeDoc(`
        <a href="/pin/701/"><img src="https://i.pinimg.com/75x75_RS/av/av/av/avatar.jpg" /></a>
        <a href="/pin/705/"><img src="https://s.pinimg.com/webapp/logo_transparent.png" /></a>
        <a href="/pin/711/"><img src="https://i.pinimg.com/30x30/av/av/av/a.jpg" /></a>
        <a href="/pin/712/"><img src="https://i.pinimg.com/140x140/av/av/av/a.jpg" /></a>
        <a href="/pin/713/"><img src="https://v.pinimg.com/videos/mc/poster.jpg" /></a>
        <div id="card601">
          <div id="iw"><a href="pin/601/"><img src="https://i.pinimg.com/236x/aa/bb/cc/ok.jpg" /></a><span>GIF</span></div>
          <div id="cap"><a href="pin/601/">Bare relative title</a></div>
        </div>
      `);
      const s4 = createDomScanner(docMedia, {}, { pageContext: SEARCH_CTX });
      expect(s4.getLoadedPins().map((p) => p.pinId)).toEqual(['601']);
      expect(s4.getCardElementsByPinId('601')).toEqual([docMedia.getElementById('card601')]);
      s4.destroy();
    });

    it('D7: empty pinWrapper does not shadow parent pin, and valid pinWrapper beats outer pin', () => {
      const doc = makeDoc(`
        <div id="outerPin" data-test-id="pin" data-pin-id="888">
          <img src="https://i.pinimg.com/236x/aa/bb/cc/aabbcc111.jpg" />
          <div id="emptyWrapper" data-test-id="pinWrapper"></div>
        </div>
        <div id="rank2Outer" data-test-id="pin">
          <div id="rank3Inner" data-test-id="pinWrapper">
            <a href="/pin/889/"><img src="https://i.pinimg.com/236x/aa/bb/cc/aabbcc222.jpg" /></a>
          </div>
        </div>
      `);
      activeScanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['888', '889']);
      expect(activeScanner.getCardElementsByPinId('888')).toEqual([doc.getElementById('outerPin')]);
      expect(activeScanner.getCardElementsByPinId('889')).toEqual([
        doc.getElementById('rank3Inner'),
      ]);
    });

    it('D8 & D9: preserves mutations inside onCardAdded during refresh and avoids orphan onCardRemoved', async () => {
      const doc = makeDoc(`
        <div id="grid">
          <div id="c1" data-test-id="pinWrapper"><a href="/pin/111/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
        </div>
      `);
      const added: string[] = [];
      const removed: string[] = [];
      let appended = false;

      activeScanner = createDomScanner(
        doc,
        {
          onCardAdded: (_el, s) => {
            added.push(s.pinId);
            if (!appended && s.pinId === '111') {
              appended = true;
              const c2 = doc.createElement('div');
              c2.setAttribute('data-test-id', 'pinWrapper');
              c2.innerHTML =
                '<a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a>';
              doc.getElementById('grid')?.appendChild(c2);
            }
          },
          onCardRemoved: (_el, prev) => {
            removed.push(prev.pinId);
          },
        },
        { pageContext: SEARCH_CTX },
      );

      await flushMicrotasks();
      expect(added).toEqual(['111', '222']);
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['111', '222']);

      // Also verify refresh() preserves mutations triggered inside onCardAdded.
      const c3Init = doc.createElement('div');
      c3Init.setAttribute('data-test-id', 'pinWrapper');
      c3Init.innerHTML = '<a href="/pin/223/"><img src="https://i.pinimg.com/736x/3.jpg" /></a>';
      doc.getElementById('grid')?.appendChild(c3Init);
      let appendedOnRefresh = false;
      activeScanner.destroy();
      activeScanner = null;

      const addedRefresh: string[] = [];
      activeScanner = createDomScanner(
        doc,
        {
          onCardAdded: (_el, s) => {
            addedRefresh.push(s.pinId);
            if (!appendedOnRefresh && s.pinId === '223') {
              appendedOnRefresh = true;
              const c4 = doc.createElement('div');
              c4.setAttribute('data-test-id', 'pinWrapper');
              c4.innerHTML =
                '<a href="/pin/224/"><img src="https://i.pinimg.com/736x/4.jpg" /></a>';
              doc.getElementById('grid')?.appendChild(c4);
            }
          },
        },
        { pageContext: SEARCH_CTX, scanOnInit: false },
      );
      activeScanner.refresh();
      await flushMicrotasks();
      expect(addedRefresh).toEqual(['111', '222', '223', '224']);
      activeScanner.destroy();
      activeScanner = null;

      // D9: onCardAdded(c1) removes c2 -> no orphan onCardRemoved(c2).
      const doc2 = makeDoc(`
        <div id="grid2">
          <div id="a1" data-test-id="pinWrapper"><a href="/pin/311/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
          <div id="a2" data-test-id="pinWrapper"><a href="/pin/322/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        </div>
      `);
      const added2: string[] = [];
      const removed2: string[] = [];
      activeScanner = createDomScanner(
        doc2,
        {
          onCardAdded: (_el, s) => {
            added2.push(s.pinId);
            if (s.pinId === '311') {
              doc2.getElementById('a2')?.remove();
            }
          },
          onCardRemoved: (_el, prev) => {
            removed2.push(prev.pinId);
          },
        },
        { pageContext: SEARCH_CTX },
      );

      const c3 = doc2.createElement('div');
      c3.setAttribute('data-test-id', 'pinWrapper');
      c3.innerHTML = '<a href="/pin/333/"><img src="https://i.pinimg.com/736x/3.jpg" /></a>';
      doc2.getElementById('grid2')?.appendChild(c3);
      await flushMicrotasks();

      expect(added2).toEqual(['311', '333']);
      expect(removed2).toEqual([]);
      expect(removed).toEqual([]);
    });

    it('D11 & D12: rescans on split heading characterData and ignores data-ps-overlay in findCardForTarget', async () => {
      const doc = makeDoc(`
        <h2 id="h"><span id="s1">More </span><span id="s2">Ideas</span></h2>
        <div id="card" data-test-id="pinWrapper">
          <a href="/pin/1111/"><img src="https://i.pinimg.com/736x/1.jpg" /></a>
          <div data-ps-overlay="true"><button id="overlay-btn">Save</button></div>
        </div>
      `);
      activeScanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins()).toEqual([]);
      expect(activeScanner.findCardForTarget(doc.getElementById('overlay-btn'))).toBeNull();

      doc.getElementById('s1')!.firstChild!.nodeValue = 'Saved ';
      await flushMicrotasks();
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['1111']);
    });
  });

  describe('M4 iteration 3 regressions (Wave 2 review & challenge)', () => {
    it('B1-W2: keeps standalone EN/zh-CN More Ideas dividers active inside board tab/panel wrappers and allows heading inside more-ideas-panel', () => {
      const wrappers = [
        'board-tab-panel',
        'board-panel',
        'board-pins-panel',
        'pins-tab-content',
        'board-empty-state-wrapper',
        'board-nav-container',
        'board-banner-wrap',
      ];
      for (const wrapper of wrappers) {
        const doc = makeDoc(`
          <div data-test-id="${wrapper}">
            <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
            <h2 data-test-id="more-ideas-heading">More Ideas</h2>
            <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          wrapper,
        ).toEqual(['1']);
        scanner.destroy();
      }

      for (const heading of ['<h2>More Ideas</h2>', '<h3>更多想法</h3>']) {
        const doc = makeDoc(`
          <div data-test-id="board-tab-panel">
            <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
            ${heading}
            <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          heading,
        ).toEqual(['1']);
        scanner.destroy();
      }

      // Explicit heading inside more-ideas-panel still divides before a sibling rec grid.
      const panelHeadingDoc = makeDoc(`
        <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
        <div data-test-id="more-ideas-panel"><h2 data-test-id="more-ideas-heading">More Ideas</h2></div>
        <div id="rec-grid">
          <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        </div>
      `);
      activeScanner = createDomScanner(panelHeadingDoc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['1']);
      activeScanner.destroy();
      activeScanner = null;

      // Real standalone heading inside an imageless-text board wrapper with live cards is preserved.
      const nestedSpanDoc = makeDoc(`
        <div data-test-id="board-tab-panel">
          <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
          <h2><span>More Ideas</span></h2>
          <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        </div>
      `);
      activeScanner = createDomScanner(nestedSpanDoc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['1']);
    });

    it('rejects all camelCase moreIdeas* control/panel tokens from poisoning saved board pins', () => {
      const testIds = [
        'moreIdeasBanner',
        'moreIdeasBadge',
        'moreIdeasTab',
        'moreIdeasButton',
        'moreIdeasBtn',
        'moreIdeasLink',
        'moreIdeasNav',
        'moreIdeasCta',
        'moreIdeasEmpty',
        'moreIdeasTooltip',
        'moreIdeasIcon',
        'moreIdeasModal',
        'moreIdeasToast',
        'moreIdeasPromo',
        'moreIdeasPopover',
        'moreIdeasChip',
        'moreIdeasPill',
        'moreIdeasPanel',
      ];
      for (const tid of testIds) {
        const doc = makeDoc(`
          <div data-test-id="${tid}">More Ideas</div>
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          tid,
        ).toEqual(['222']);
        scanner.destroy();
      }

      const wrappedPanelSpan = makeDoc(`
        <div data-test-id="moreIdeasPanel"><span>More Ideas</span></div>
        <div data-test-id="moreIdeasBanner"><h2>More Ideas</h2></div>
        <div data-test-id="pinWrapper"><a href="/pin/223/"><img src="https://i.pinimg.com/736x/3.jpg" /></a></div>
      `);
      activeScanner = createDomScanner(wrappedPanelSpan, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['223']);
      activeScanner.destroy();
      activeScanner = null;

      // CamelCase divider suffix like moreIdeasHeaderText still triggers as a divider.
      const headerTextDoc = makeDoc(`
        <div data-test-id="pinWrapper"><a href="/pin/224/"><img src="https://i.pinimg.com/736x/4.jpg" /></a></div>
        <div data-test-id="moreIdeasHeaderText">Discover more</div>
        <div data-test-id="pinWrapper"><a href="/pin/225/"><img src="https://i.pinimg.com/736x/5.jpg" /></a></div>
      `);
      activeScanner = createDomScanner(headerTextDoc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['224']);
    });

    it('rejects more-ideas-header and nested spans inside pinimg.com media containers', () => {
      const cases = [
        '<div data-test-id="more-ideas-header"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span>More Ideas</span></div>',
        '<h2><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span>More Ideas</span></h2>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span>More Ideas</span></div>',
        '<div><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div><span>More Ideas</span></div></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><h2>More Ideas</h2></div>',
      ];
      for (const html of cases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });

    it('promotes all 8 card/item classes and 20-char p captions while still blocking layout containers', () => {
      const cardClasses = [
        'pin-grid-item',
        'board-pin-card',
        'content-card',
        'results-item',
        'feed-item',
        'masonry-item',
        'list-item',
        'pin-page-card',
      ];
      for (const cls of cardClasses) {
        const doc = makeDoc(`
          <div id="wrap" class="${cls}">
            <div id="iw"><a href="/pin/501/"><img src="https://i.pinimg.com/236x/aa/bb/cc/501.jpg" /></a></div>
            <span class="caption">Nice painting</span>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
        expect(scanner.getCardElementsByPinId('501'), cls).toEqual([doc.getElementById('wrap')]);
        expect(scanner.getLoadedPins()[0]?.title, cls).toBe('Nice painting');
        scanner.destroy();
      }

      const layoutClasses = ['grid', 'board-page', 'results-grid', 'masonry-feed'];
      for (const cls of layoutClasses) {
        const doc = makeDoc(`
          <div id="wrap" class="${cls}">
            <div id="iw"><a href="/pin/502/"><img src="https://i.pinimg.com/236x/aa/bb/cc/502.jpg" /></a></div>
            <span class="caption">Should not swallow</span>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
        expect(scanner.getCardElementsByPinId('502'), cls).toEqual([doc.getElementById('iw')]);
        scanner.destroy();
      }

      // 20-char <p> caption promotes; 65-char <p> board description stays blocked.
      const shortCaptionDoc = makeDoc(`
        <div id="wrap">
          <div id="iw"><a href="/pin/503/"><img src="https://i.pinimg.com/236x/aa/bb/cc/503.jpg" /></a></div>
          <p>Handmade ceramic mug</p>
        </div>
      `);
      const sShort = createDomScanner(shortCaptionDoc, {}, { pageContext: SEARCH_CTX });
      expect(sShort.getCardElementsByPinId('503')).toEqual([
        shortCaptionDoc.getElementById('wrap'),
      ]);
      expect(sShort.getLoadedPins()[0]?.title).toBe('Handmade ceramic mug');
      sShort.destroy();

      const longDescDoc = makeDoc(`
        <div id="wrap">
          <div id="iw"><a href="/pin/504/"><img src="https://i.pinimg.com/236x/aa/bb/cc/504.jpg" /></a></div>
          <p>This is a long board description paragraph exceeding sixty characters total.</p>
        </div>
      `);
      const sLong = createDomScanner(longDescDoc, {}, { pageContext: SEARCH_CTX });
      expect(sLong.getCardElementsByPinId('504')).toEqual([longDescDoc.getElementById('iw')]);
      sLong.destroy();
    });

    it('respects word/item boundaries in FALLBACK_BLOCK_TEST_ID_RE for grid-item, feed-item, and feedback-btn', () => {
      for (const tid of ['grid-item', 'feed-item', 'masonry-grid-item', 'pin-grid-item']) {
        const directDoc = makeDoc(`
          <div id="wrap" data-test-id="${tid}">
            <a id="a1" href="/pin/502/"><img src="https://i.pinimg.com/236x/aa/bb/cc/502.jpg" /></a>
            <span>Caption</span>
          </div>
        `);
        const s1 = createDomScanner(directDoc, {}, { pageContext: SEARCH_CTX });
        expect(s1.getCardElementsByPinId('502'), `direct:${tid}`).toEqual([
          directDoc.getElementById('wrap'),
        ]);
        s1.destroy();

        const nestedDoc = makeDoc(`
          <div id="wrap" data-test-id="${tid}">
            <div id="iw"><a href="/pin/503/"><img src="https://i.pinimg.com/236x/aa/bb/cc/503.jpg" /></a></div>
            <span>Caption</span>
          </div>
        `);
        const s2 = createDomScanner(nestedDoc, {}, { pageContext: SEARCH_CTX });
        expect(s2.getCardElementsByPinId('503'), `nested:${tid}`).toEqual([
          nestedDoc.getElementById('wrap'),
        ]);
        s2.destroy();
      }

      const feedbackDirectDoc = makeDoc(`
        <div id="card">
          <a id="a1" href="/pin/504/"><img src="https://i.pinimg.com/236x/aa/bb/cc/504.jpg" /></a>
          <div data-test-id="feedback-btn">Report</div>
        </div>
      `);
      const s3 = createDomScanner(feedbackDirectDoc, {}, { pageContext: SEARCH_CTX });
      expect(s3.getCardElementsByPinId('504')).toEqual([feedbackDirectDoc.getElementById('card')]);
      s3.destroy();

      const feedbackNestedDoc = makeDoc(`
        <div id="card">
          <div id="iw"><a href="/pin/505/"><img src="https://i.pinimg.com/236x/aa/bb/cc/505.jpg" /></a></div>
          <div data-test-id="feedback-btn">Report</div>
        </div>
      `);
      const s4 = createDomScanner(feedbackNestedDoc, {}, { pageContext: SEARCH_CTX });
      expect(s4.getCardElementsByPinId('505')).toEqual([feedbackNestedDoc.getElementById('card')]);
      s4.destroy();
    });

    it('keeps outer rank-2 pin thumbnail when inner rank-3 pinWrapper shares data-pin-id without media', () => {
      const doc = makeDoc(`
        <div id="outer" data-test-id="pin" data-pin-id="890">
          <img src="https://i.pinimg.com/236x/aa/bb/cc/890.jpg" />
          <div id="inner" data-test-id="pinWrapper" data-pin-id="890"></div>
        </div>
      `);
      activeScanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
      const pins = activeScanner.getLoadedPins();
      expect(pins).toHaveLength(1);
      expect(pins[0]?.pinId).toBe('890');
      expect(pins[0]?.thumbnailUrl).toBe('https://i.pinimg.com/236x/aa/bb/cc/890.jpg');
      expect(activeScanner.getCardElementsByPinId('890')).toEqual([doc.getElementById('outer')]);
    });

    it('recovers from synchronous requestAnimationFrame throws and clears stale handles on sync rAF shims', async () => {
      const happyWin = new HappyWindow({ url: 'https://www.pinterest.com/search/pins/' });
      const doc = happyWin.document as unknown as Document;
      doc.body.innerHTML = '<div id="grid"></div>';
      const win = doc.defaultView!;
      let calls = 0;
      const cancelled: number[] = [];

      Object.defineProperty(win, 'requestAnimationFrame', {
        configurable: true,
        writable: true,
        value(this: unknown, cb: FrameRequestCallback): number {
          calls++;
          if (calls === 1) {
            throw new Error('raf boom');
          }
          cb(16);
          return calls;
        },
      });
      Object.defineProperty(win, 'cancelAnimationFrame', {
        configurable: true,
        writable: true,
        value(this: unknown, id: number): void {
          cancelled.push(id);
        },
      });

      try {
        activeScanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX, batchMode: 'raf' });
        const grid = doc.getElementById('grid')!;

        const c1 = doc.createElement('div');
        c1.setAttribute('data-test-id', 'pinWrapper');
        c1.innerHTML = '<a href="/pin/111/"><img src="https://i.pinimg.com/736x/1.jpg" /></a>';
        grid.appendChild(c1);
        await flushMicrotasks();

        const c2 = doc.createElement('div');
        c2.setAttribute('data-test-id', 'pinWrapper');
        c2.innerHTML = '<a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a>';
        grid.appendChild(c2);
        await flushMicrotasks();

        expect(calls).toBe(2);
        expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['111', '222']);

        activeScanner.destroy();
        activeScanner = null;
        expect(cancelled).toEqual([]);
      } finally {
        happyWin.happyDOM.close();
      }
    });
  });

  describe('M4 iteration 4 regressions (Wave 3 review & challenge)', () => {
    it('B1: preserves Tier 2 discovery and promotion with common card sub-element test IDs while blocking section/boardheader blockers', () => {
      const allowedDescendants = [
        'pin-footer',
        'pin-header',
        'pin-toolbar',
        'save-section',
        'tag-list',
        'more-nav',
      ];
      for (const tid of allowedDescendants) {
        const nonMediaDoc = makeDoc(`
          <div id="card">
            <div class="media"><img src="https://i.pinimg.com/236x/aa/bb/cc/501.jpg" /></div>
            <div class="meta">
              <a href="/pin/501/">Nice ceramic mug</a>
              <div data-test-id="${tid}"><span>Meta</span></div>
            </div>
          </div>
        `);
        const s1 = createDomScanner(nonMediaDoc, {}, { pageContext: SEARCH_CTX });
        expect(s1.getCardElementsByPinId('501'), `non-media:${tid}`).toEqual([
          nonMediaDoc.getElementById('card'),
        ]);
        s1.destroy();

        const mediaDoc = makeDoc(`
          <div id="card">
            <a id="a1" href="/pin/502/"><img src="https://i.pinimg.com/236x/aa/bb/cc/502.jpg" /></a>
            <div data-test-id="${tid}"><span>Nice mug</span></div>
          </div>
        `);
        const s2 = createDomScanner(mediaDoc, {}, { pageContext: SEARCH_CTX });
        expect(s2.getCardElementsByPinId('502'), `media:${tid}`).toEqual([
          mediaDoc.getElementById('card'),
        ]);
        s2.destroy();
      }

      for (const tid of [
        'boardheader',
        'board-header',
        'results-grid',
        'masonry-feed',
        'board-results',
      ]) {
        const blockedSelfDoc = makeDoc(`
          <div id="bh" data-test-id="${tid}">
            <div id="iw"><a href="/pin/503/"><img src="https://i.pinimg.com/236x/aa/bb/cc/503.jpg" /></a></div>
            <span>Board meta</span>
          </div>
        `);
        const s3 = createDomScanner(blockedSelfDoc, {}, { pageContext: SEARCH_CTX });
        expect(s3.getCardElementsByPinId('503'), `self:${tid}`).toEqual([
          blockedSelfDoc.getElementById('iw'),
        ]);
        s3.destroy();

        const blockedDescDoc = makeDoc(`
          <div id="card">
            <a id="a2" href="/pin/504/"><img src="https://i.pinimg.com/236x/aa/bb/cc/504.jpg" /></a>
            <div data-test-id="${tid}"><span>Blocked desc</span></div>
          </div>
        `);
        const s4 = createDomScanner(blockedDescDoc, {}, { pageContext: SEARCH_CTX });
        expect(s4.getCardElementsByPinId('504'), `desc:${tid}`).toEqual([
          blockedDescDoc.getElementById('a2'),
        ]);
        s4.destroy();
      }
    });

    it('Bug B: blocks collection/header containers containing card/item tokens while keeping single-card noun suffixes promoted', () => {
      const blockedClasses = [
        'card-grid',
        'pin-card-grid',
        'item-list',
        'card-list',
        'pin-card-list',
        'masonry-card-grid',
        'board-card-section',
        'results-item-list',
        'feed-card-container',
        'grid-item-list',
        'cardList',
        'pinCardGrid',
        'boardCardSection',
        'grid-item-container',
        'cardGrid',
        'itemList',
        'pinCardList',
        'masonryCardGrid',
        'masonry-grid pin-card',
      ];
      for (const cls of blockedClasses) {
        const doc = makeDoc(`
          <div id="collection" class="${cls}">
            <div id="iw"><a href="/pin/101/"><img src="https://i.pinimg.com/236x/aa/bb/cc/101.jpg" /></a></div>
            <span class="board-subtitle">Collection subtitle</span>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
        expect(scanner.getCardElementsByPinId('101'), `class:${cls}`).toEqual([
          doc.getElementById('iw'),
        ]);
        scanner.destroy();
      }

      const blockedTestIds = [
        'card-grid',
        'item-list',
        'pin-card-list',
        'board-header-item',
        'grid-header-card',
        'item-section',
        'feed-card-list',
        'pinCardGrid',
        'boardHeaderCard',
      ];
      for (const tid of blockedTestIds) {
        const doc = makeDoc(`
          <div id="collection" data-test-id="${tid}">
            <div id="iw"><a href="/pin/102/"><img src="https://i.pinimg.com/236x/aa/bb/cc/102.jpg" /></a></div>
            <span class="board-subtitle">Collection subtitle</span>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
        expect(scanner.getCardElementsByPinId('102'), `testId:${tid}`).toEqual([
          doc.getElementById('iw'),
        ]);
        scanner.destroy();
      }

      const allowedIdentities = ['feed-card', 'pinGridItem', 'boardPinCard', 'pin-grid-item'];
      for (const ident of allowedIdentities) {
        const doc = makeDoc(`
          <div id="wrap" data-test-id="${ident}" class="${ident}">
            <div id="iw"><a href="/pin/103/"><img src="https://i.pinimg.com/236x/aa/bb/cc/103.jpg" /></a></div>
            <span>Single card caption</span>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
        expect(scanner.getCardElementsByPinId('103'), `allow:${ident}`).toEqual([
          doc.getElementById('wrap'),
        ]);
        scanner.destroy();
      }
    });

    it('B2 & Bug A: rejects more-ideas test IDs and nested labels inside media containers even with sibling text, while allowing UI icons and avatars', () => {
      const poisonedContainers = [
        '<h2><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span data-test-id="more-ideas-header">More Ideas</span></h2>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div data-test-id="more-ideas-heading">More Ideas</div></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span data-test-id="more-ideas-divider">More Ideas</span></div>',
        '<div data-test-id="more-ideas-header"><a href="/pin/999/">Pin</a><span>More Ideas</span></div>',
        '<div class="fake-card"><a href="/pin/999/">Related pin</a><span>More Ideas</span></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><h2><span>More Ideas</span></h2><p>Saved yesterday</p></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div><span>More Ideas</span></div><span>2h ago</span></div>',
        '<div data-test-id="more-ideas-header"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span>More Ideas</span><span>subtitle</span></div>',
        '<div class="fake-card"><a href="/pin/999/">View</a><div><span>More Ideas</span></div><span>extra</span></div>',
        '<div class="board-rep"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span>More Ideas</span><span class="author">12 Pins</span></div>',
        '<div class="video-card"><video src="https://v.pinimg.com/v/1.mp4"></video><div><span>More Ideas</span></div><span>0:15</span></div>',
      ];
      for (const html of poisonedContainers) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }

      // Positive control: real divider inside live-card wrapper with a board cover <img> still divides.
      const boardCoverDoc = makeDoc(`
        <div data-test-id="board-tab-panel">
          <img src="https://i.pinimg.com/736x/cover/cover.jpg" />
          <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
          <span data-test-id="more-ideas-header">More Ideas</span>
          <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        </div>
      `);
      const sCover = createDomScanner(boardCoverDoc, {}, { pageContext: BOARD_CTX });
      expect(sCover.getLoadedPins().map((p) => p.pinId)).toEqual(['1']);
      sCover.destroy();

      // UI icons and avatars do not falsely reject legitimate More Ideas dividers.
      const benignIconUrls = [
        'https://s.pinimg.com/webapp/sparkle.svg',
        'https://s.pinimg.com/webapp/sparkle.png',
        'https://i.pinimg.com/75x75_RS/av/av/av/avatar.jpg',
      ];
      for (const url of benignIconUrls) {
        const doc = makeDoc(`
          <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
          <h2><img src="${url}" alt="" />More Ideas</h2>
          <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          url,
        ).toEqual(['1']);
        scanner.destroy();
      }
    });

    it('Hardening 2: allows explicit more-ideas-panel-header and moreIdeasPanelHeader dividers while keeping panels blocked', () => {
      for (const tid of ['more-ideas-panel-header', 'moreIdeasPanelHeader']) {
        const doc = makeDoc(`
          <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
          <div data-test-id="${tid}">More Ideas</div>
          <div id="rec-grid">
            <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          tid,
        ).toEqual(['1']);
        scanner.destroy();
      }

      for (const tid of ['more-ideas-panel', 'moreIdeasPanel']) {
        const doc = makeDoc(`
          <div data-test-id="${tid}">More Ideas</div>
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          tid,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });
  });

  describe('M4 iteration 5 regressions (Wave 4 review & challenge)', () => {
    it('REG-LM-2/4/8/10/11: keeps real More Ideas dividers active on empty boards with headers, navs, heroes, and empty-state media', () => {
      const emptyBoardCases = [
        {
          name: 'REG-LM-2',
          html: `
            <div class="board-page-content">
              <div class="board-hero"><img src="https://i.pinimg.com/736x/c/o/v/hero.jpg" /></div>
              <h1>Ceramics</h1>
              <div class="more-ideas-divider"><h2>More Ideas</h2><p>Recommended for you</p></div>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'REG-LM-4',
          html: `
            <div data-test-id="board-empty-state-wrapper">
              <div class="empty-illustration"><img src="https://i.pinimg.com/originals/em/pt/y.png" /></div>
              <p>There are no Pins on this board yet</p>
              <h2>More Ideas</h2>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'REG-LM-8',
          html: `
            <div class="board-page">
              <div data-test-id="board-header">
                <img src="https://i.pinimg.com/736x/c/o/v/cover.jpg" />
                <h1>Ceramics</h1>
              </div>
              <h2>More Ideas</h2>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'REG-LM-10',
          html: `
            <div class="board-shell">
              <header>
                <img src="https://i.pinimg.com/736x/c/o/v/cover.jpg" />
                <h1>Ceramics</h1>
              </header>
              <h2>More Ideas</h2>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'REG-LM-11',
          html: `
            <div role="tabpanel">
              <nav><img src="https://i.pinimg.com/736x/c/o/v/nav.jpg" /></nav>
              <div class="saved-empty"><p>0 Pins</p></div>
              <h2>More Ideas</h2>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
      ];

      for (const tc of emptyBoardCases) {
        const doc = makeDoc(tc.html);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          tc.name,
        ).toEqual([]);
        expect(
          scanner.getLoadedPins({ includeMoreIdeas: true }).map((p) => p.pinId),
          `${tc.name}:all`,
        ).toEqual(['2']);
        scanner.destroy();
      }
    });

    it('REG-LM-3/5/6/9/12 & /spin/123/: separates saved pins from More Ideas despite board collages, banners, intros, headers, and non-pin links', () => {
      const savedBoardCases = [
        {
          name: 'REG-LM-3',
          html: `
            <div id="saved-grid">
              <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
            </div>
            <div class="board-body-header-row">
              <div class="board-collage"><img src="https://i.pinimg.com/236x/a/b/c/collage.jpg" /></div>
              <div data-test-id="more-ideas-header">More Ideas</div>
              <span>Suggestions for Ceramics</span>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'REG-LM-5',
          html: `
            <div data-test-id="board-tab-panel">
              <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
              <div class="more-ideas-intro">
                <div class="mini-cover"><img src="https://i.pinimg.com/custom_covers/200x150/abc.jpg" /></div>
                <h2>More Ideas</h2>
                <p>Based on Pins in this board</p>
              </div>
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'REG-LM-6',
          html: `
            <div id="saved-grid">
              <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
            </div>
            <div class="header-with-featured">
              <a href="/pin/999/">Featured pin</a>
              <h2>More Ideas</h2>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'REG-LM-9',
          html: `
            <div data-test-id="board-tab-panel">
              <div id="saved-grid">
                <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
              </div>
              <div class="section-banner">
                <img src="https://i.pinimg.com/236x/a/b/c/banner.jpg" />
                <div data-test-id="more-ideas-header">More Ideas</div>
                <p>Handpicked for your board</p>
              </div>
              <div id="rec-grid">
                <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
              </div>
            </div>
          `,
        },
        {
          name: 'REG-LM-12',
          html: `
            <div id="saved-grid">
              <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
            </div>
            <div class="transition">
              <div data-test-id="board-header">
                <img src="https://i.pinimg.com/736x/c/o/v/cover.jpg" />
                <h1>Ceramics</h1>
              </div>
              <h2 data-test-id="more-ideas-heading">More Ideas</h2>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
        {
          name: 'non-pin-spin-link',
          html: `
            <div id="saved-grid">
              <div data-test-id="pinWrapper"><a href="/pin/1/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
            </div>
            <div class="plain-row">
              <a href="/spin/123/">Spin</a>
              <h2>More Ideas</h2>
            </div>
            <div id="rec-grid">
              <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
            </div>
          `,
        },
      ];

      for (const tc of savedBoardCases) {
        const doc = makeDoc(tc.html);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          tc.name,
        ).toEqual(['1']);
        expect(
          scanner.getLoadedPins({ includeMoreIdeas: true }).map((p) => p.pinId),
          `${tc.name}:all`,
        ).toEqual(['1', '2']);
        scanner.destroy();
      }
    });

    it('DESTROY-1b/2: completes cleanup cleanly when cancelAnimationFrame throws during destroy()', async () => {
      const happyWin = new HappyWindow({ url: 'https://www.pinterest.com/search/pins/' });
      const doc = happyWin.document as unknown as Document;
      doc.body.innerHTML = `
        <div id="grid">
          <div data-test-id="pinWrapper"><a href="/pin/111/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
        </div>
      `;
      const win = doc.defaultView!;
      let cancelCalls = 0;

      Object.defineProperty(win, 'requestAnimationFrame', {
        configurable: true,
        writable: true,
        value(): number {
          return 7;
        },
      });
      Object.defineProperty(win, 'cancelAnimationFrame', {
        configurable: true,
        writable: true,
        value(): void {
          cancelCalls++;
          throw new Error('cancel boom');
        },
      });

      try {
        const onCardAdded = vi.fn();
        activeScanner = createDomScanner(
          doc,
          { onCardAdded },
          { pageContext: SEARCH_CTX, batchMode: 'raf' },
        );
        expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['111']);

        const grid = doc.getElementById('grid')!;
        const c2 = doc.createElement('div');
        c2.setAttribute('data-test-id', 'pinWrapper');
        c2.innerHTML = '<a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a>';
        grid.appendChild(c2);
        await flushMicrotasks();

        onCardAdded.mockClear();
        expect(() => activeScanner?.destroy()).not.toThrow();
        expect(cancelCalls).toBe(1);
        expect(activeScanner.getLoadedPins()).toEqual([]);
        expect(activeScanner.getCardElementsByPinId('111')).toEqual([]);

        const c3 = doc.createElement('div');
        c3.setAttribute('data-test-id', 'pinWrapper');
        c3.innerHTML = '<a href="/pin/333/"><img src="https://i.pinimg.com/736x/3.jpg" /></a>';
        grid.appendChild(c3);
        await flushMicrotasks();
        expect(onCardAdded).not.toHaveBeenCalled();
        activeScanner = null;
      } finally {
        happyWin.happyDOM.close();
      }
    });

    it('ADV-MI-7/7b: rejects explicit more-ideas headers whose text lives only inside interactive descendants', () => {
      const interactiveHeaders = [
        '<div data-test-id="more-ideas-header"><button>More Ideas</button></div>',
        '<div data-test-id="more-ideas-header"><div role="button">More Ideas</div></div>',
        '<div data-test-id="more-ideas-header"><a href="/alice/ceramics/more-ideas/">More Ideas</a></div>',
        '<div data-test-id="more-ideas-header"><div role="tab">More Ideas</div></div>',
      ];
      for (const html of interactiveHeaders) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });

    it('TOK-1: blocks header combined with any SINGLE_CARD_NOUNS token on Tier 2 containers', () => {
      const blockedHeaderIds = [
        'feed-header-tile',
        'list-header-cell',
        'section-header-rep',
        'results-header-entry',
        'pin-header-tile',
      ];
      for (const tid of blockedHeaderIds) {
        const doc = makeDoc(`
          <div id="wrap" data-test-id="${tid}">
            <div id="iw"><a href="/pin/104/"><img src="https://i.pinimg.com/236x/aa/bb/cc/104.jpg" /></a></div>
            <span class="board-subtitle">Header subtitle</span>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: SEARCH_CTX });
        expect(scanner.getCardElementsByPinId('104'), tid).toEqual([doc.getElementById('iw')]);
        scanner.destroy();
      }
    });
  });

  describe('M4 iteration 6 regressions (Wave 5 review & challenge)', () => {
    it('B1/NEW-5a: excludes fake cards and explicit headers inside role="banner" and role="navigation"', () => {
      const landmarkCases = [
        '<div role="banner"><div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><h2>More Ideas</h2></div></div>',
        '<div role="navigation"><div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><h2>More Ideas</h2></div></div>',
        '<div role="banner"><div data-test-id="more-ideas-header">More Ideas</div></div>',
        '<div role="navigation"><div data-test-id="more-ideas-header">More Ideas</div></div>',
      ];
      for (const html of landmarkCases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });

    it('B2/NEW-3: blocks explicit more-ideas-* test IDs inside media-bearing fake-card and board-rep with extra text', () => {
      const cases = [
        '<div class="fake-card"><a href="/pin/999/">Pin</a><div data-test-id="more-ideas-header">More Ideas</div></div>',
        '<div class="fake-card"><a href="/pin/999/">Pin</a><div data-test-id="more-ideas-heading">More Ideas</div></div>',
        '<div class="fake-card"><video src="https://v.pinimg.com/v/1.mp4"></video><div data-test-id="more-ideas-header">More Ideas</div><span>0:15</span></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div data-test-id="more-ideas-header">More Ideas</div><p>Saved yesterday</p></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><h2 data-test-id="more-ideas-heading">More Ideas</h2><p>Saved yesterday</p></div>',
        '<div class="board-rep"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><span data-test-id="more-ideas-header">More Ideas</span><span class="author">12 Pins</span></div>',
        '<div class="board-rep"><a href="/pin/999/">Pin</a><div data-test-id="more-ideas-heading">More Ideas</div><span>12 Pins</span></div>',
      ];
      for (const html of cases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });

    it('NEW-2: ignores structural descendants inside target when checking hasStructuralPageSibling', () => {
      const cases = [
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div data-test-id="more-ideas-box"><h1>More Ideas</h1></div></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div data-test-id="more-ideas-header"><h1>More Ideas</h1></div></div>',
        '<div class="fake-card"><a href="/pin/999/">Pin</a><div data-test-id="more-ideas-divider"><h1>More Ideas</h1></div></div>',
        '<div class="fake-card"><video src="https://v.pinimg.com/v/1.mp4"></video><div data-test-id="more-ideas-header"><nav>x</nav><span>More Ideas</span></div></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div data-test-id="more-ideas-header"><div data-test-id="board-header">sub</div><span>More Ideas</span></div></div>',
        '<div class="fake-card"><img src="https://i.pinimg.com/736x/a/b/c/x.jpg" /><div data-test-id="more-ideas-header"><span role="tabpanel">x</span><span>More Ideas</span></div></div>',
      ];
      for (const html of cases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });

    it('NEW-1: does not treat SINGLE_CARD_NOUNS tokens as board divider stop containers', () => {
      const cardContainers = [
        'class="pin-page-card"',
        'class="pinPageCard"',
        'class="hero-card"',
        'class="banner-card"',
        'class="collage-card"',
        'class="intro-card"',
        'class="header-card"',
        'class="page-item"',
        'class="shell-card"',
        'class="empty-state-card"',
        'class="tabpanel-card"',
        'data-test-id="collage-tile"',
      ];
      for (const attr of cardContainers) {
        const doc = makeDoc(`
          <div ${attr}>
            <img src="https://i.pinimg.com/736x/a/b/c/x.jpg" />
            <span>More Ideas</span>
          </div>
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          attr,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });

    it('B3: performs zero cloneNode calls when scanning board DOM with [data-test-id] wrappers', () => {
      const doc = makeDoc(`
        <div data-test-id="app-shell">
          <div data-test-id="board-tab-panel">
            <div data-test-id="pinWrapper">
              <a href="/pin/101/"><img src="https://i.pinimg.com/736x/1.jpg" alt="One" /></a>
              <button type="button">Save</button>
            </div>
            <div data-test-id="more-ideas-header"><span>More Ideas</span><button>See all</button></div>
            <div data-test-id="pinWrapper">
              <a href="/pin/102/"><img src="https://i.pinimg.com/736x/2.jpg" alt="Two" /></a>
            </div>
          </div>
        </div>
      `);
      const cloneSpy = vi.spyOn(doc.body.firstElementChild!, 'cloneNode');
      const panelSpy = vi.spyOn(
        doc.querySelector('[data-test-id="board-tab-panel"]')!,
        'cloneNode',
      );
      const headerSpy = vi.spyOn(
        doc.querySelector('[data-test-id="more-ideas-header"]')!,
        'cloneNode',
      );

      activeScanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['101']);
      expect(cloneSpy).toHaveBeenCalledTimes(0);
      expect(panelSpy).toHaveBeenCalledTimes(0);
      expect(headerSpy).toHaveBeenCalledTimes(0);
    });

    it('B3/NEW-4 & NEW-5b & NEW-6: handles interactive tags/roles, board_header/BOARD_HEADER, and throwing cancelAnimationFrame getter', async () => {
      const interactiveCases = [
        '<div data-test-id="more-ideas-header"><span role="link">More Ideas</span></div>',
        '<div data-test-id="more-ideas-header"><a>More Ideas</a></div>',
        '<div data-test-id="more-ideas-header"><label>More Ideas</label></div>',
        '<div data-test-id="more-ideas-header"><select><option>More Ideas</option></select></div>',
        '<div data-test-id="more-ideas-header"><svg><title>icon</title></svg><button>More Ideas</button></div>',
      ];
      for (const html of interactiveCases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }

      for (const tid of ['board_header', 'BOARD_HEADER']) {
        const emptyBoardDoc = makeDoc(`
          <div class="board-page">
            <div data-test-id="${tid}">
              <img src="https://i.pinimg.com/736x/c/o/v/cover.jpg" />
            </div>
            <h2>More Ideas</h2>
          </div>
          <div id="rec-grid">
            <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
          </div>
        `);
        const sEmpty = createDomScanner(emptyBoardDoc, {}, { pageContext: BOARD_CTX });
        expect(
          sEmpty.getLoadedPins().map((p) => p.pinId),
          `empty:${tid}`,
        ).toEqual([]);
        sEmpty.destroy();

        const headerWrappedDoc = makeDoc(`
          <div data-test-id="${tid}"><div data-test-id="more-ideas-header">More Ideas</div></div>
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const sWrapped = createDomScanner(headerWrappedDoc, {}, { pageContext: BOARD_CTX });
        expect(
          sWrapped.getLoadedPins().map((p) => p.pinId),
          `wrap:${tid}`,
        ).toEqual(['222']);
        sWrapped.destroy();
      }

      const happyWin = new HappyWindow({ url: 'https://www.pinterest.com/search/pins/' });
      const win = happyWin.document.defaultView!;
      const doc = happyWin.document as unknown as Document;
      doc.body.innerHTML =
        '<div id="grid"><div data-test-id="pinWrapper"><a href="/pin/111/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div></div>';
      Object.defineProperty(win, 'requestAnimationFrame', {
        configurable: true,
        writable: true,
        value: () => 5,
      });
      Object.defineProperty(win, 'cancelAnimationFrame', {
        configurable: true,
        get(): () => void {
          throw new Error('getter boom');
        },
      });
      try {
        const onCardAdded = vi.fn();
        activeScanner = createDomScanner(
          doc,
          { onCardAdded },
          { pageContext: SEARCH_CTX, batchMode: 'raf' },
        );
        const c2 = doc.createElement('div');
        c2.setAttribute('data-test-id', 'pinWrapper');
        c2.innerHTML = '<a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a>';
        doc.getElementById('grid')?.appendChild(c2);
        await flushMicrotasks();

        onCardAdded.mockClear();
        expect(() => activeScanner?.destroy()).not.toThrow();
        expect(activeScanner.getLoadedPins()).toEqual([]);
        const c3 = doc.createElement('div');
        c3.setAttribute('data-test-id', 'pinWrapper');
        c3.innerHTML = '<a href="/pin/333/"><img src="https://i.pinimg.com/736x/3.jpg" /></a>';
        doc.getElementById('grid')?.appendChild(c3);
        await flushMicrotasks();
        expect(onCardAdded).not.toHaveBeenCalled();
        activeScanner = null;
      } finally {
        happyWin.happyDOM.close();
      }
    });
  });

  describe('M4 iteration 7 regressions (Wave 6 review & challenge)', () => {
    it('skips SVG title, desc, text, nested g/defs/symbol, and SVG-namespace subtrees in TreeWalker and collectNonInteractiveText', () => {
      const realisticIconDoc = makeDoc(`
        <div>
          <div data-test-id="pinWrapper"><a href="/pin/11/"><img src="https://i.pinimg.com/736x/11.jpg" /></a></div>
          <div class="icon-row"><svg viewBox="0 0 24 24"><title>More Ideas</title><path d="M0 0h24v24H0z" /></svg></div>
          <div data-test-id="pinWrapper"><a href="/pin/22/"><img src="https://i.pinimg.com/736x/22.jpg" /></a></div>
        </div>
      `);
      const iconScanner = createDomScanner(realisticIconDoc, {}, { pageContext: BOARD_CTX });
      expect(iconScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['11', '22']);
      iconScanner.destroy();

      const svgCases = [
        '<div data-test-id="more-ideas-header"><svg><title>More Ideas</title></svg></div>',
        '<div data-test-id="more-ideas-header"><svg><title>More Ideas</title></svg><button>Go</button></div>',
        '<div data-test-id="more-ideas-header"><svg><desc>More Ideas</desc></svg><span> · </span></div>',
        '<div><svg><title>More Ideas</title></svg><button>See all</button></div>',
        '<div><svg><title>More Ideas</title></svg></div>',
        '<div><svg><text>More Ideas</text></svg></div>',
        '<div><svg><desc>More Ideas</desc></svg></div>',
        '<div><svg><g><title>More Ideas</title></g></svg></div>',
        '<div><svg><g><text>More Ideas</text></g></svg></div>',
        '<div><svg><defs><symbol><title>More Ideas</title></symbol></defs></svg></div>',
        '<div><svg aria-hidden="true"><title>More Ideas</title></svg></div>',
      ];
      for (const html of svgCases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }

      const nsDoc = makeDoc(
        '<div id="svg-slot"></div><div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>',
      );
      const svgEl = nsDoc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const titleEl = nsDoc.createElementNS('http://www.w3.org/2000/svg', 'title');
      titleEl.textContent = 'More Ideas';
      svgEl.appendChild(titleEl);
      nsDoc.getElementById('svg-slot')?.appendChild(svgEl);
      activeScanner = createDomScanner(nsDoc, {}, { pageContext: BOARD_CTX });
      expect(activeScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['222']);
    });

    it('rejects explicit more-ideas-* test IDs whose keyword comes only from interactive controls alongside punctuation, count, or badge siblings', () => {
      const rejectedCases = [
        '<div data-test-id="more-ideas-header"><button>More Ideas</button><span> · </span></div>',
        '<div data-test-id="more-ideas-header"><button>More Ideas</button><span>(12)</span></div>',
        '<div data-test-id="more-ideas-header"><a href="/ideas/">More Ideas</a><span>›</span></div>',
        '<div data-test-id="more-ideas-header"><div role="button">More Ideas</div><span>New</span></div>',
        '<div data-test-id="more-ideas-header"><div role="tab">More Ideas</div><span>12</span></div>',
        '<div data-test-id="more-ideas-header"><a>More Ideas</a><span>(5)</span></div>',
        '<div data-test-id="more-ideas-header"><span aria-hidden="true">·</span><button>More Ideas</button></div>',
      ];
      for (const html of rejectedCases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }

      const acceptedCases = [
        '<div data-test-id="more-ideas-header">Discover more</div>',
        '<div data-test-id="more-ideas-header"><span>More Ideas</span><button>See all</button></div>',
      ];
      for (const html of acceptedCases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual([]);
        scanner.destroy();
      }
    });

    it('exempts single-card wrapper suffixes and class-based board-header-card/tile, supports tab-panel/tabPanel, and resists form.id DOM clobbering', () => {
      const cardWrappers = [
        'class="pin-page-card-wrapper"',
        'class="pin-page-card-inner"',
        'class="hero-card-wrap"',
        'class="collage-tile-inner"',
        'class="banner-card-box"',
        'class="board-header-card"',
        'class="board-header-tile"',
        'data-test-id="board-header-card"',
      ];
      for (const attr of cardWrappers) {
        const doc = makeDoc(`
          <div ${attr}>
            <img src="https://i.pinimg.com/736x/a/b/c/x.jpg" />
            <span>More Ideas</span>
          </div>
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          attr,
        ).toEqual(['222']);
        scanner.destroy();
      }

      const tabPanels = [
        'class="tab-panel"',
        'class="tabPanel"',
        'data-test-id="tab-panel"',
        'data-test-id="board-empty-state-wrapper"',
      ];
      for (const attr of tabPanels) {
        const doc = makeDoc(`
          <div ${attr}>
            <img src="https://i.pinimg.com/736x/c/o/v/cover.jpg" />
            <h2>More Ideas</h2>
            <p>Board description</p>
          </div>
          <div id="rec-grid">
            <div data-test-id="pinWrapper"><a href="/pin/2/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
          </div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          attr,
        ).toEqual([]);
        scanner.destroy();
      }

      // Simulated Chromium HTMLFormElement named-property clobbering of form.id.
      const dividerFormDoc = makeDoc(`
        <form id="real-form">
          <input name="id" />
          <div class="fake-card">
            <img src="https://i.pinimg.com/736x/a/b/c/x.jpg" />
            <span>More Ideas</span>
          </div>
        </form>
        <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
      `);
      const dividerForm = dividerFormDoc.querySelector('form')!;
      const dividerInput = dividerForm.querySelector('input[name="id"]')!;
      Object.defineProperty(dividerForm, 'id', { configurable: true, value: dividerInput });
      const clobberDividerScanner = createDomScanner(
        dividerFormDoc,
        {},
        { pageContext: BOARD_CTX },
      );
      expect(clobberDividerScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['222']);
      clobberDividerScanner.destroy();

      const cardFormDoc = makeDoc(`
        <form id="board-grid">
          <input name="id" />
          <div id="iw"><a href="/pin/104/"><img src="https://i.pinimg.com/736x/a.jpg" /></a></div>
          <span class="meta">Footer</span>
        </form>
      `);
      const cardForm = cardFormDoc.querySelector('form')!;
      const cardInput = cardForm.querySelector('input[name="id"]')!;
      Object.defineProperty(cardForm, 'id', { configurable: true, value: cardInput });
      const clobberCardScanner = createDomScanner(cardFormDoc, {}, { pageContext: SEARCH_CTX });
      expect(clobberCardScanner.getLoadedPins().map((p) => p.pinId)).toEqual(['104']);
      clobberCardScanner.destroy();
    });
  });

  describe('M4 iteration 9 regressions (Wave 8 challenge)', () => {
    it('ignores SVG metadata and interactive sibling text in TreeWalker More Ideas detection while rejecting interactive-only dividers', () => {
      const dividerCases = [
        '<div><svg><title>Sparkle</title></svg>More Ideas</div>',
        '<div><svg><title>More Ideas</title></svg>More Ideas</div>',
        '<div>More Ideas<button>Refresh</button></div>',
        '<div>更多想法<button>刷新</button></div>',
        '<div><svg><desc>icon</desc></svg>更多想法</div>',
        '<div>More Ideas<svg><text>★</text></svg></div>',
        '<div>More Ideas<a href="/alice/board/more-ideas/">See all</a></div>',
      ];
      for (const html of dividerCases) {
        const doc = makeDoc(`
          <div data-test-id="pinWrapper"><a href="/pin/111/"><img src="https://i.pinimg.com/736x/1.jpg" /></a></div>
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['111']);
        scanner.destroy();
      }

      const rejectedCases = [
        '<div><button>More Ideas</button><span> · </span></div>',
        '<svg><title>More Ideas</title></svg>',
      ];
      for (const html of rejectedCases) {
        const doc = makeDoc(`
          ${html}
          <div data-test-id="pinWrapper"><a href="/pin/222/"><img src="https://i.pinimg.com/736x/2.jpg" /></a></div>
        `);
        const scanner = createDomScanner(doc, {}, { pageContext: BOARD_CTX });
        expect(
          scanner.getLoadedPins().map((p) => p.pinId),
          html,
        ).toEqual(['222']);
        scanner.destroy();
      }
    });
  });
});

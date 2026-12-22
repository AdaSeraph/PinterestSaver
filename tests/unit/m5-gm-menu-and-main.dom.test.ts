// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, saveConfig, validateConfig } from '../../src/core/config';
import { createI18n } from '../../src/core/i18n';
import { createMemoryStorage } from '../../src/core/storage';
import type { AppConfig, HttpClient, RawPinData } from '../../src/core/types';
import * as queueManagerMod from '../../src/media/queue-manager';
import * as jsonExtractorMod from '../../src/pinterest/json-extractor';
import { startPinterestSaver } from '../../src/ui/app';
import { createGmMenuController, type GmMenuApi } from '../../src/ui/gm-menu';
import { SHADOW_HOST_ID } from '../../src/ui/shadow-host';

const BOOT_GUARD_KEY = Symbol.for('pinterest-saver.booted.v1');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  delete (globalThis as Record<PropertyKey, unknown>)[BOOT_GUARD_KEY];
});

describe('gm-menu', () => {
  it('registers 6 unique captions in fixed order, unregisters old IDs on re-sync, and cycles format/delivery/skip/language', () => {
    let nextId = 1;
    const registered: Array<{ id: number; caption: string; onClick: () => void }> = [];
    const unregistered: number[] = [];
    const api: GmMenuApi = {
      registerMenuCommand: vi.fn((caption, onClick) => {
        const id = nextId++;
        registered.push({ id, caption, onClick });
        return id;
      }),
      unregisterMenuCommand: vi.fn((id) => {
        unregistered.push(id);
      }),
    };

    let config: AppConfig = validateConfig(DEFAULT_CONFIG);
    const i18n = createI18n(config.language);
    const callbacks = {
      onTogglePanel: vi.fn(),
      onCycleFormat: vi.fn((next: AppConfig['outputFormat']) => {
        config = validateConfig({ ...config, outputFormat: next });
        menu.sync(config, false);
      }),
      onToggleDelivery: vi.fn((next: AppConfig['deliveryMode']) => {
        config = validateConfig({ ...config, deliveryMode: next });
        menu.sync(config, false);
      }),
      onToggleSkipSaved: vi.fn((next: boolean) => {
        config = validateConfig({ ...config, skipSaved: next });
        menu.sync(config, false);
      }),
      onDownloadLoaded: vi.fn(),
      onToggleLanguage: vi.fn((next: AppConfig['language']) => {
        config = validateConfig({ ...config, language: next });
        i18n.setLocale(next);
        menu.sync(config, false);
      }),
    };

    const menu = createGmMenuController(api, i18n, callbacks);
    menu.sync(config, false);

    expect(registered).toHaveLength(6);
    const initialCaptions = registered.map((item) => item.caption);
    expect(new Set(initialCaptions).size).toBe(6);

    // Cycle format: original -> png -> jpg -> original
    registered[1]!.onClick();
    expect(config.outputFormat).toBe('png');
    expect(unregistered).toEqual([1, 2, 3, 4, 5, 6]);
    const afterPng = registered.slice(-6).map((item) => item.caption);
    expect(afterPng[1]).toContain('PNG');

    registered[registered.length - 5]!.onClick();
    expect(config.outputFormat).toBe('jpg');
    registered[registered.length - 5]!.onClick();
    expect(config.outputFormat).toBe('original');

    // Toggle delivery & skipSaved & language
    registered[registered.length - 4]!.onClick();
    expect(config.deliveryMode).toBe('zip');
    registered[registered.length - 3]!.onClick();
    expect(config.skipSaved).toBe(false);
    registered[registered.length - 1]!.onClick();
    expect(config.language).toBe('en');
    expect(registered.slice(-6).map((item) => item.caption)[4]).toBe('Save Loaded Pins');

    menu.destroy();
  });

  it('survives missing or throwing GM_unregisterMenuCommand', () => {
    const api: GmMenuApi = {
      registerMenuCommand: vi.fn(() => 1),
      unregisterMenuCommand: () => {
        throw new Error('unsupported');
      },
    };
    const i18n = createI18n('zh-CN');
    const menu = createGmMenuController(api, i18n, {
      onTogglePanel: vi.fn(),
      onCycleFormat: vi.fn(),
      onToggleDelivery: vi.fn(),
      onToggleSkipSaved: vi.fn(),
      onDownloadLoaded: vi.fn(),
      onToggleLanguage: vi.fn(),
    });
    expect(() => menu.sync(validateConfig(DEFAULT_CONFIG), false)).not.toThrow();
    expect(() => menu.sync(validateConfig(DEFAULT_CONFIG), true)).not.toThrow();
    expect(() => menu.destroy()).not.toThrow();
  });
});

describe('startPinterestSaver app integration and main.ts bootstrap', () => {
  it('excludes board More Ideas from select-all and syncs duplicate cards + SPA detail refresh', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/alice/ceramics/');
    try {
      const h1 = document.createElement('h1');
      h1.textContent = 'Ceramics';
      document.body.appendChild(h1);

      const makeCard = (pinId: string): HTMLDivElement => {
        const card = document.createElement('div');
        card.setAttribute('data-test-id', 'pinWrapper');
        const a = document.createElement('a');
        a.href = `/pin/${pinId}/`;
        const img = document.createElement('img');
        img.src = `https://i.pinimg.com/736x/aa/bb/cc/${pinId.padStart(32, '0')}.jpg`;
        a.appendChild(img);
        card.appendChild(a);
        return card;
      };

      const mainCardA = makeCard('101');
      const mainCardADup = makeCard('101');
      const mainCardB = makeCard('102');
      const moreIdeas = document.createElement('section');
      moreIdeas.setAttribute('data-test-id', 'more-ideas-section');
      const ideaHeading = document.createElement('h2');
      ideaHeading.textContent = 'More Ideas';
      moreIdeas.appendChild(ideaHeading);
      moreIdeas.appendChild(makeCard('901'));
      document.body.append(mainCardA, mainCardADup, mainCardB, moreIdeas);

      const http: HttpClient = {
        getText: vi.fn(async () => ({ ok: false, status: 404, url: '', headers: {}, body: '' })),
        getBytes: vi.fn(async () => ({
          ok: false,
          status: 404,
          url: '',
          headers: {},
          body: new Uint8Array(),
        })),
        head: vi.fn(async () => ({ ok: false, status: 404, url: '', headers: {}, body: null })),
      };

      const menuApi: GmMenuApi = {
        registerMenuCommand: vi.fn(() => 1),
        unregisterMenuCommand: vi.fn(),
      };

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: {
          getPin: () => undefined,
          getByImageHash: () => undefined,
        },
        storage: createMemoryStorage(),
        http,
        gmDownloadMode: 'browser',
        gmMenuApi: menuApi,
      });

      const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
      const sr = host.shadowRoot as ShadowRoot;
      (sr.querySelector('[data-ps-action="toggle-panel"]') as HTMLButtonElement).click();

      // select-all selects 2 unique main pins (101, 102), excluding More Ideas (901)
      (sr.querySelector('[data-ps-action="select-all"]') as HTMLButtonElement).click();
      expect(sr.querySelector('#ps-panel-actions')?.textContent).toContain('已选 2 / 已加载 2');

      // Duplicate card copy A & B stay synced
      const checkA = mainCardA
        .querySelector('[data-ps-overlay]')
        ?.shadowRoot?.querySelector('[data-ps-action="select-pin"]') as HTMLInputElement;
      const checkADup = mainCardADup
        .querySelector('[data-ps-overlay]')
        ?.shadowRoot?.querySelector('[data-ps-action="select-pin"]') as HTMLInputElement;
      expect(checkA.checked).toBe(true);
      expect(checkADup.checked).toBe(true);

      // SPA pushState to /pin/101/ before DOM swap updates detail button on microtask
      window.history.pushState({}, '', '/pin/101/');
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      const details = document.createElement('div');
      details.setAttribute('data-test-id', 'CloseupDetails');
      const detailImg = document.createElement('img');
      detailImg.src = 'https://i.pinimg.com/736x/aa/bb/cc/00000000000000000000000000000101.jpg';
      details.appendChild(detailImg);
      document.body.appendChild(details);

      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('101');

      app.destroy();
      expect(document.getElementById(SHADOW_HOST_ID)).toBeNull();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('keeps main.ts completely inert on excluded Pinterest hosts', async () => {
    vi.resetModules();
    const origLocation = window.location;
    const gmReg = vi.fn(() => 1);
    const gmHost = globalThis as Record<string, unknown>;
    const prevReg = gmHost.GM_registerMenuCommand;
    gmHost.GM_registerMenuCommand = gmReg;

    // happy-dom allows location.href mutation via window.happyDOM or URL
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = origLocation.href;
    try {
      winWithHappy.happyDOM?.setURL('https://accounts.pinterest.jp/login/');
      await import('../../src/main');
      expect(document.getElementById(SHADOW_HOST_ID)).toBeNull();
      expect(gmReg).not.toHaveBeenCalled();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
      gmHost.GM_registerMenuCommand = prevReg;
    }
  });

  it('boots cleanly on allowed Pinterest host, installs interceptor before DOM ready, and prevents double boot', async () => {
    vi.resetModules();
    const origFetch = window.fetch;
    const stubFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    window.fetch = stubFetch as typeof window.fetch;

    const gmHost = globalThis as Record<string, unknown>;
    const prevReg = gmHost.GM_registerMenuCommand;
    const prevGet = gmHost.GM_getValue;
    const prevSet = gmHost.GM_setValue;
    const gmReg = vi.fn(() => 1);
    const store = new Map<string, unknown>();
    gmHost.GM_registerMenuCommand = gmReg;
    gmHost.GM_getValue = (k: string, def?: unknown) => (store.has(k) ? store.get(k) : def);
    gmHost.GM_setValue = (k: string, v: unknown) => {
      store.set(k, v);
    };

    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    try {
      winWithHappy.happyDOM?.setURL('https://www.pinterest.com/');
      await import('../../src/main');
      expect(window.fetch).not.toBe(stubFetch);
      expect(document.getElementById(SHADOW_HOST_ID)).not.toBeNull();
      expect(gmReg).toHaveBeenCalledTimes(6);

      // Double-import guard keeps single host and 6 menu registrations
      vi.resetModules();
      await import('../../src/main');
      expect(document.querySelectorAll(`#${SHADOW_HOST_ID}`)).toHaveLength(1);
      expect(gmReg).toHaveBeenCalledTimes(6);
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
      window.fetch = origFetch;
      gmHost.GM_registerMenuCommand = prevReg;
      gmHost.GM_getValue = prevGet;
      gmHost.GM_setValue = prevSet;
    }
  });

  it('handles async SPA CloseupDetails mount, undefined GM downloadMode, live error toast re-translation, single-sync 6 GM commands, recycled selection count, and soft-404 hotkey', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    const gmHost = globalThis as Record<string, unknown>;
    const prevDownload = gmHost.GM_download;
    const prevInfo = gmHost.GM_info;
    gmHost.GM_download = vi.fn();
    gmHost.GM_info = {};

    const registeredCaptions: string[] = [];
    const menuHandlers: Array<{ caption: string; onClick: () => void }> = [];
    const menuApiNoUnreg: GmMenuApi = {
      registerMenuCommand: vi.fn((caption, onClick) => {
        registeredCaptions.push(caption);
        menuHandlers.push({ caption, onClick });
        return menuHandlers.length;
      }),
    };

    const http: HttpClient = {
      getText: vi.fn(async () => ({ ok: false, status: 404, url: '', headers: {}, body: '' })),
      getBytes: vi.fn(async () => ({
        ok: false,
        status: 404,
        url: '',
        headers: {},
        body: new Uint8Array(),
      })),
      head: vi.fn(async () => ({ ok: false, status: 404, url: '', headers: {}, body: null })),
    };

    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/alice/ceramics/');
    try {
      const card = document.createElement('div');
      card.setAttribute('data-test-id', 'pinWrapper');
      const a = document.createElement('a');
      a.href = '/pin/1001/';
      const img = document.createElement('img');
      img.src = 'https://i.pinimg.com/736x/aa/bb/cc/00000000000000000000000000001001.jpg';
      a.appendChild(img);
      card.appendChild(a);
      document.body.appendChild(card);

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: {
          getPin: () => undefined,
          getByImageHash: () => undefined,
        },
        storage: createMemoryStorage(),
        http,
        gmMenuApi: menuApiNoUnreg,
      });

      const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
      const sr = host.shadowRoot as ShadowRoot;

      // Initial GM menu has strictly 6 items
      expect(registeredCaptions).toHaveLength(6);

      // Language toggle registers strictly 6 more items (total 12), NOT 12 extra (total 18)!
      const langEntry = menuHandlers[5]!;
      langEntry.onClick();
      expect(registeredCaptions).toHaveLength(12);
      expect(app.getConfig().language).toBe('en');

      // GM_download with undefined GM_info.downloadMode does NOT show downloadModeDisabled
      (sr.querySelector('[data-ps-action="toggle-panel"]') as HTMLButtonElement).click();
      (sr.querySelector('[data-ps-tab="settings"]') as HTMLButtonElement).click();
      expect(sr.querySelector('#ps-panel-settings')?.textContent).not.toContain(
        'download mode is disabled',
      );

      // Select card 1001, then remove card -> displayed count matches loaded intersection (0)
      (sr.querySelector('[data-ps-tab="actions"]') as HTMLButtonElement).click();
      (sr.querySelector('[data-ps-action="select-all"]') as HTMLButtonElement).click();
      expect(sr.querySelector('[data-ps-action="download-selected"]')?.textContent).toContain(
        '(1)',
      );
      card.remove();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sr.querySelector('[data-ps-action="download-selected"]')?.textContent).toContain(
        '(0)',
      );
      expect(
        (sr.querySelector('[data-ps-action="download-selected"]') as HTMLButtonElement).disabled,
      ).toBe(true);

      // pushState to soft-404 /pin/999/ -> pressing S does NOT preventDefault()
      window.history.pushState({}, '', '/pin/999/');
      await Promise.resolve();
      const sEv = new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true });
      document.dispatchEvent(sEv);
      expect(sEv.defaultPrevented).toBe(false);

      // Async delayed CloseupDetails mount via setTimeout mounts save-detail button
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          const details = document.createElement('div');
          details.setAttribute('data-test-id', 'CloseupDetails');
          const dImg = document.createElement('img');
          dImg.src = 'https://i.pinimg.com/736x/aa/bb/cc/00000000000000000000000000000999.jpg';
          details.appendChild(dImg);
          document.body.appendChild(details);
          resolve();
        }, 20);
      });
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('999');

      // Trigger ORIGINAL_NOT_FOUND error toast in EN, switch live to zh-CN -> re-translates
      (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 40));
      const errToastMsg = sr.querySelector('[data-ps-toast="error"] .ps-toast-msg');
      expect(errToastMsg?.textContent).toContain('genuine originals/');
      (sr.querySelector('[data-ps-lang="zh-CN"]') as HTMLButtonElement).click();
      expect(errToastMsg?.textContent).toContain('未找到真实的 originals/');

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
      gmHost.GM_download = prevDownload;
      gmHost.GM_info = prevInfo;
    }
  });

  it('retries mounting on window load when DOMContentLoaded fires while document.body is null', async () => {
    vi.resetModules();
    const origReadyStateDesc = Object.getOwnPropertyDescriptor(document, 'readyState');
    const origBodyDesc = Object.getOwnPropertyDescriptor(document, 'body');
    const realBody = document.body;
    const gmHost = globalThis as Record<string, unknown>;
    const prevReg = gmHost.GM_registerMenuCommand;
    gmHost.GM_registerMenuCommand = vi.fn(() => 1);
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/');

    try {
      Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true });
      Object.defineProperty(document, 'body', { value: null, configurable: true });
      await import('../../src/main');

      document.dispatchEvent(new Event('DOMContentLoaded'));
      expect(document.getElementById(SHADOW_HOST_ID)).toBeNull();

      Object.defineProperty(document, 'body', { value: realBody, configurable: true });
      window.dispatchEvent(new Event('load'));
      expect(document.getElementById(SHADOW_HOST_ID)).not.toBeNull();
    } finally {
      if (origReadyStateDesc) {
        Object.defineProperty(document, 'readyState', origReadyStateDesc);
      }
      if (origBodyDesc) {
        Object.defineProperty(document, 'body', origBodyDesc);
      } else {
        delete (document as { body?: HTMLElement | null }).body;
      }
      winWithHappy.happyDOM?.setURL(prevUrl);
      gmHost.GM_registerMenuCommand = prevReg;
    }
  });

  it('coalesces batch card additions into a single microtask overlay sync', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/alice/ceramics/');
    try {
      const makeCard = (pinId: string): HTMLDivElement => {
        const card = document.createElement('div');
        card.setAttribute('data-test-id', 'pinWrapper');
        const a = document.createElement('a');
        a.href = `/pin/${pinId}/`;
        const img = document.createElement('img');
        img.src = `https://i.pinimg.com/736x/aa/bb/cc/${pinId.padStart(32, '0')}.jpg`;
        a.appendChild(img);
        card.appendChild(a);
        return card;
      };

      const seedCard = makeCard('5000');
      document.body.appendChild(seedCard);

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: {
          getPin: () => undefined,
          getByImageHash: () => undefined,
        },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });

      const seedOverlay = seedCard.querySelector('[data-ps-overlay="true"]') as HTMLDivElement;
      const setAttrSpy = vi.spyOn(seedOverlay, 'setAttribute');

      const frag = document.createDocumentFragment();
      for (let i = 1; i <= 15; i += 1) {
        frag.appendChild(makeCard(String(5000 + i)));
      }
      document.body.appendChild(frag);
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Coalesced syncAll should update seedOverlay once (not 15 times)
      const pinIdWrites = setAttrSpy.mock.calls.filter(([name]) => name === 'data-ps-pin-id');
      expect(pinIdWrites.length).toBeLessThanOrEqual(2);

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('keeps ORIGINAL_NOT_FOUND error toast visible and shows at most 1 subfolder_flattened warning across 5+ sequential anchor_blob saves', async () => {
    const tinyPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
      0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
      0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    const gmHost = globalThis as Record<string, unknown>;
    const prevDownload = gmHost.GM_download;
    gmHost.GM_download = undefined;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-seq');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const cachedPins = new Map<string, RawPinData>();
    const makeCard = (pinId: string, withOrig: boolean): HTMLDivElement => {
      const hash = pinId.padStart(32, '0');
      const card = document.createElement('div');
      card.setAttribute('data-test-id', 'pinWrapper');
      const a = document.createElement('a');
      a.href = `/pin/${pinId}/`;
      const img = document.createElement('img');
      img.src = `https://i.pinimg.com/736x/aa/bb/cc/${hash}.jpg`;
      a.appendChild(img);
      card.appendChild(a);
      if (withOrig) {
        cachedPins.set(pinId, {
          id: pinId,
          title: `Pin ${pinId}`,
          board: { name: 'Board' },
          images: {
            orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${hash}.png` },
          },
        });
      }
      return card;
    };

    const http: HttpClient = {
      getText: vi.fn(async () => ({ ok: false, status: 404, url: '', headers: {}, body: '' })),
      getBytes: vi.fn(async (url: string) => {
        if (url.includes('00000000000000000000000000009000')) {
          return {
            ok: false,
            status: 404,
            url,
            headers: {} as Record<string, string>,
            body: new Uint8Array(),
          };
        }
        return {
          ok: true,
          status: 200,
          url,
          headers: { 'content-type': 'image/png' } as Record<string, string>,
          body: tinyPng,
        };
      }),
      head: vi.fn(async () => ({ ok: false, status: 404, url: '', headers: {}, body: null })),
    };

    const storage = createMemoryStorage();
    saveConfig(storage, {
      ...DEFAULT_CONFIG,
      deliveryMode: 'sequential',
      filenameTemplate: '{board}/{title}_{pinId}',
      fetchConcurrency: 1,
      saveDelayMs: 0,
      language: 'zh-CN',
    });

    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/alice/board/');
    try {
      document.body.append(
        makeCard('9000', false),
        makeCard('9001', true),
        makeCard('9002', true),
        makeCard('9003', true),
        makeCard('9004', true),
        makeCard('9005', true),
      );

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: {
          getPin: (id) => cachedPins.get(id),
          getByImageHash: () => undefined,
        },
        storage,
        http,
        gmMenuApi: null,
      });

      const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
      const sr = host.shadowRoot as ShadowRoot;
      (sr.querySelector('[data-ps-action="toggle-panel"]') as HTMLButtonElement).click();
      (sr.querySelector('[data-ps-action="download-loaded"]') as HTMLButtonElement).click();

      const i18n = createI18n('zh-CN');
      const flattenedText = i18n.t('notice.subfolder_flattened');
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const doneCount = sr.querySelectorAll('.ps-queue-item').length;
        const warnCount = [...sr.querySelectorAll('[data-ps-toast="warning"]')].filter((el) =>
          el.textContent?.includes(flattenedText),
        ).length;
        const queueSummary = sr.querySelector('#ps-panel-queue .ps-count-text')?.textContent ?? '';
        if (
          doneCount === 6 &&
          sr.querySelector('[data-ps-toast="error"]') &&
          warnCount >= 1 &&
          queueSummary.includes('完成 5') &&
          queueSummary.includes('失败 1')
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      expect(sr.querySelectorAll('.ps-queue-item')).toHaveLength(6);
      const finalQueueSummary =
        sr.querySelector('#ps-panel-queue .ps-count-text')?.textContent ?? '';
      expect(finalQueueSummary).toContain('完成 5');
      expect(finalQueueSummary).toContain('失败 1');

      const errorToasts = sr.querySelectorAll('[data-ps-toast="error"]');
      const flattenToasts = [...sr.querySelectorAll('[data-ps-toast="warning"]')].filter((el) =>
        el.textContent?.includes(flattenedText),
      );
      expect(errorToasts).toHaveLength(1);
      expect(flattenToasts).toHaveLength(1);

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
      gmHost.GM_download = prevDownload;
    }
  });

  it('emits sequential subfolder_flattened warning despite stale lastZip.subfolderFlattened and emits gif_preserved toast when transitioning saving -> saved', () => {
    const subscribers: Array<(snapshot: queueManagerMod.QueueSnapshot) => void> = [];
    const realCreateQueue = queueManagerMod.createQueueManager;
    vi.spyOn(queueManagerMod, 'createQueueManager').mockImplementation((deps) => {
      const real = realCreateQueue(deps);
      return {
        ...real,
        subscribe(listener) {
          subscribers.push(listener);
          return real.subscribe(listener);
        },
      };
    });

    const storage = createMemoryStorage();
    saveConfig(storage, { ...DEFAULT_CONFIG, language: 'zh-CN' });
    const app = startPinterestSaver({
      doc: document,
      win: window,
      pageWindow: window,
      interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
      storage,
      gmMenuApi: null,
    });

    const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
    const sr = host.shadowRoot as ShadowRoot;
    const emit = subscribers[0]!;
    const i18n = createI18n('zh-CN');
    const flattenedText = i18n.t('notice.subfolder_flattened');
    const gifText = i18n.t('notice.gif_preserved');

    const baseCounts = {
      total: 1,
      pending: 0,
      active: 0,
      saved: 1,
      skipped: 0,
      hlsOnly: 0,
      failed: 0,
      cancelled: 0,
      done: 1,
    };
    const staleZip = {
      batchId: 'zip-1',
      filename: 'board.zip',
      status: 'saved' as const,
      entryCount: 1,
      sizeBytes: 100,
      memoryWarned: false,
      memoryWarnLimitBytes: 500 * 1024 * 1024,
      subfolderFlattened: true,
    };

    // 1. Stale lastZip.subfolderFlattened from earlier ZIP batch does NOT suppress sequential warning
    emit({
      items: [
        {
          id: 'seq-1',
          pinId: '11',
          label: 'Seq 1',
          status: 'saved',
          progress: 1,
          notice: 'subfolder_flattened',
        },
      ],
      counts: baseCounts,
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'original',
      failedCount: 0,
      lastZip: staleZip,
    });
    expect(
      [...sr.querySelectorAll('[data-ps-toast="warning"]')].filter((el) =>
        el.textContent?.includes(flattenedText),
      ),
    ).toHaveLength(1);

    // 2. Notice attached during 'saving' still fires info toast once when item reaches 'saved'
    emit({
      items: [
        {
          id: 'gif-1',
          pinId: '22',
          label: 'Gif 1',
          status: 'saving',
          progress: 0.9,
          notice: 'gif_preserved',
        },
      ],
      counts: { ...baseCounts, active: 1, saved: 0, done: 0 },
      progress: 0.9,
      isRunning: true,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'png',
      failedCount: 0,
    });
    expect(
      [...sr.querySelectorAll('[data-ps-toast="info"]')].filter((el) =>
        el.textContent?.includes(gifText),
      ),
    ).toHaveLength(0);

    emit({
      items: [
        {
          id: 'gif-1',
          pinId: '22',
          label: 'Gif 1',
          status: 'saved',
          progress: 1,
          notice: 'gif_preserved',
        },
      ],
      counts: baseCounts,
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'png',
      failedCount: 0,
    });
    // Repeat tick must not emit a duplicate toast
    emit({
      items: [
        {
          id: 'gif-1',
          pinId: '22',
          label: 'Gif 1',
          status: 'saved',
          progress: 1,
          notice: 'gif_preserved',
        },
      ],
      counts: baseCounts,
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'png',
      failedCount: 0,
    });
    expect(
      [...sr.querySelectorAll('[data-ps-toast="info"]')].filter((el) =>
        el.textContent?.includes(gifText),
      ),
    ).toHaveLength(1);

    app.destroy();
  });

  it('coalesces 20 cards and ignores Text nodes on soft-404 /pin/404/ pages without scanning synchronously per card', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
    };
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/404/');
    try {
      const extractSpy = vi.spyOn(jsonExtractorMod, 'extractPinsFromDocument');
      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });

      const baselineCalls = extractSpy.mock.calls.length;
      const frag = document.createDocumentFragment();
      for (let i = 1; i <= 20; i += 1) {
        const card = document.createElement('div');
        card.setAttribute('data-test-id', 'pinWrapper');
        const a = document.createElement('a');
        a.href = `/pin/${8000 + i}/`;
        const img = document.createElement('img');
        img.src = `https://i.pinimg.com/736x/aa/bb/cc/${String(8000 + i).padStart(32, '0')}.jpg`;
        a.appendChild(img);
        card.appendChild(a);
        frag.appendChild(card);
      }
      document.body.appendChild(frag);
      await flushMicrotasks();

      const afterCardsDelta = extractSpy.mock.calls.length - baselineCalls;
      expect(afterCardsDelta).toBeLessThanOrEqual(4);

      // Let any trailing cooldown from the 20-card batch settle before testing Text-only nodes
      vi.advanceTimersByTime(250);
      await flushMicrotasks();
      const callsBeforeText = extractSpy.mock.calls.length;
      for (let i = 0; i < 10; i += 1) {
        document.body.appendChild(document.createTextNode(`tick-${i}`));
      }
      await flushMicrotasks();
      vi.advanceTimersByTime(250);
      await flushMicrotasks();
      expect(extractSpy.mock.calls.length).toBe(callsBeforeText);

      // Rapid burst of 10 unrelated div elements is throttled (1 leading + 1 trailing)
      const callsBeforeDivs = extractSpy.mock.calls.length;
      for (let i = 0; i < 10; i += 1) {
        const div = document.createElement('div');
        div.textContent = `banner-${i}`;
        document.body.appendChild(div);
        await flushMicrotasks();
        vi.advanceTimersByTime(5);
      }
      expect(extractSpy.mock.calls.length - callsBeforeDivs).toBe(1);
      vi.advanceTimersByTime(250);
      await flushMicrotasks();
      expect(extractSpy.mock.calls.length - callsBeforeDivs).toBe(2);

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('dismisses sticky error toasts when failed items are removed or retried while keeping active failed item toasts sticky', () => {
    const subscribers: Array<(snapshot: queueManagerMod.QueueSnapshot) => void> = [];
    const realCreateQueue = queueManagerMod.createQueueManager;
    vi.spyOn(queueManagerMod, 'createQueueManager').mockImplementation((deps) => {
      const real = realCreateQueue(deps);
      return {
        ...real,
        subscribe(listener) {
          subscribers.push(listener);
          return real.subscribe(listener);
        },
      };
    });

    const storage = createMemoryStorage();
    saveConfig(storage, { ...DEFAULT_CONFIG, language: 'en' });
    const app = startPinterestSaver({
      doc: document,
      win: window,
      pageWindow: window,
      interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
      storage,
      gmMenuApi: null,
    });

    const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
    const sr = host.shadowRoot as ShadowRoot;
    const emit = subscribers[0]!;
    const baseCounts = {
      total: 2,
      pending: 0,
      active: 0,
      saved: 0,
      skipped: 0,
      hlsOnly: 0,
      failed: 2,
      cancelled: 0,
      done: 2,
    };

    emit({
      items: [
        {
          id: 'fail-a',
          pinId: '101',
          label: 'Pin 101',
          status: 'failed',
          progress: 0,
          errorCode: 'ORIGINAL_NOT_FOUND',
          errorMessage: 'missing-a',
        },
        {
          id: 'fail-b',
          pinId: '102',
          label: 'Pin 102',
          status: 'failed',
          progress: 0,
          errorCode: 'ORIGINAL_NOT_FOUND',
          errorMessage: 'missing-b',
        },
      ],
      counts: baseCounts,
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'original',
      failedCount: 2,
    });

    expect(sr.querySelectorAll('[data-ps-toast="error"]')).toHaveLength(2);

    // Removing fail-a (clearFinished/retryFailed) dismisses only fail-a's sticky error toast
    emit({
      items: [
        {
          id: 'fail-b',
          pinId: '102',
          label: 'Pin 102',
          status: 'failed',
          progress: 0,
          errorCode: 'ORIGINAL_NOT_FOUND',
          errorMessage: 'missing-b',
        },
      ],
      counts: { ...baseCounts, total: 1, failed: 1, done: 1 },
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'original',
      failedCount: 1,
    });

    const remaining = sr.querySelectorAll('[data-ps-toast="error"]');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.textContent).toContain('missing-b');

    // Transitioning fail-b in place from failed -> pending also dismisses its error toast
    emit({
      items: [
        {
          id: 'fail-b',
          pinId: '102',
          label: 'Pin 102',
          status: 'pending',
          progress: 0,
        },
      ],
      counts: { ...baseCounts, total: 1, pending: 1, failed: 0, done: 0 },
      progress: 0,
      isRunning: true,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'original',
      failedCount: 0,
    });
    expect(sr.querySelectorAll('[data-ps-toast="error"]')).toHaveLength(0);

    app.destroy();
  });

  it('rejects stale head og/ld+json after SPA pushState, honors matching og:url, and unmounts on delayed CloseupDetails removal', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/111111/');
    try {
      const ogImg = document.createElement('meta');
      ogImg.setAttribute('property', 'og:image');
      ogImg.setAttribute(
        'content',
        'https://i.pinimg.com/originals/aa/bb/cc/aabbccddeeff00112233445566778899.jpg',
      );
      const ldScript = document.createElement('script');
      ldScript.type = 'application/ld+json';
      ldScript.textContent = JSON.stringify({
        '@type': 'SocialMediaPosting',
        headline: 'Initial SSR Pin',
        image: 'https://i.pinimg.com/736x/11/22/33/11223344556677889900aabbccddeeff.jpg',
      });
      document.head.append(ogImg, ldScript);

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });

      const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
      const sr = host.shadowRoot as ShadowRoot;

      // Initial SSR pin load without og:url trusts head metadata
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('111111');

      // SPA navigation to another pin without og:url rejects stale head metadata
      window.history.pushState({}, '', '/pin/222222/');
      await Promise.resolve();
      await Promise.resolve();
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      // Returning to initial pin after SPA navigation without og:url still fails closed
      window.history.pushState({}, '', '/pin/111111/');
      await Promise.resolve();
      await Promise.resolve();
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      // Real SPA updating og:url to match /pin/222222/ trusts head metadata
      const ogUrl = document.createElement('meta');
      ogUrl.setAttribute('property', 'og:url');
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      document.head.appendChild(ogUrl);
      window.history.pushState({}, '', '/pin/222222/');
      await Promise.resolve();
      await Promise.resolve();
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('222222');

      // Mismatching og:url rejects head metadata; DOM CloseupDetails keeps it visible until removed
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
      const details = document.createElement('div');
      details.setAttribute('data-test-id', 'CloseupDetails');
      const dImg = document.createElement('img');
      dImg.src = 'https://i.pinimg.com/736x/44/55/66/44556677889900112233aabbccddeeff.jpg';
      details.appendChild(dImg);
      document.body.appendChild(details);
      window.history.pushState({}, '', '/pin/333333/');
      await Promise.resolve();
      await Promise.resolve();
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('333333');

      // Delayed removal of CloseupDetails after initial microtask unmounts the stale button
      details.remove();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('C1-04: unmounts save-detail on direct <main> <img> removal without CloseupDetails while ignoring unrelated feed removals', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/444444/');
    try {
      const main = document.createElement('main');
      const heroImg = document.createElement('img');
      heroImg.src = 'https://i.pinimg.com/736x/aa/bb/cc/00000000000000000000000000444444.jpg';
      const moreIdeas = document.createElement('section');
      moreIdeas.setAttribute('data-test-id', 'more-ideas-section');
      const ideaCard = document.createElement('div');
      ideaCard.setAttribute('data-test-id', 'pinWrapper');
      const ideaImg = document.createElement('img');
      ideaImg.src = 'https://i.pinimg.com/736x/dd/ee/ff/00000000000000000000000000999999.jpg';
      ideaCard.appendChild(ideaImg);
      moreIdeas.appendChild(ideaCard);
      const directCard = document.createElement('div');
      directCard.setAttribute('data-test-id', 'pinWrapper');
      const directCardImg = document.createElement('img');
      directCardImg.src = 'https://i.pinimg.com/736x/11/22/33/00000000000000000000000000888888.jpg';
      directCard.appendChild(directCardImg);
      main.append(heroImg, moreIdeas, directCard);
      document.body.appendChild(main);

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });

      const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
      const sr = host.shadowRoot as ShadowRoot;
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('444444');

      // Removing unrelated more-ideas card and direct pinWrapper card triggers 0 rescans
      const extractSpy = vi.spyOn(jsonExtractorMod, 'extractPinsFromDocument');
      ideaCard.remove();
      moreIdeas.remove();
      directCard.remove();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(extractSpy).not.toHaveBeenCalled();
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('444444');

      // Removing direct <main> <img> unmounts save-detail button
      heroImg.remove();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('C1-05: does not leak mutated <head> og:image from pin B into pin A after A -> B -> A without og:url', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/100001/');
    try {
      const ogImg = document.createElement('meta');
      ogImg.setAttribute('property', 'og:image');
      ogImg.setAttribute(
        'content',
        'https://i.pinimg.com/originals/11/11/11/11111111111111111111111111111111.jpg',
      );
      document.head.appendChild(ogImg);

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });

      const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
      const sr = host.shadowRoot as ShadowRoot;
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('100001');

      // Navigate A -> B and mutate <head> og:image to pin B's asset with no og:url
      window.history.pushState({}, '', '/pin/100002/');
      ogImg.setAttribute(
        'content',
        'https://i.pinimg.com/originals/22/22/22/22222222222222222222222222222222.jpg',
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      // Navigate back B -> A: mutated <head> og:image must NOT be trusted or mounted
      window.history.pushState({}, '', '/pin/100001/');
      await Promise.resolve();
      await Promise.resolve();
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('C1-07/C1-08: ignores <body> og:url spoofing and fails closed when <head> has conflicting og:url tags', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/555555/');
    try {
      const ogImg = document.createElement('meta');
      ogImg.setAttribute('property', 'og:image');
      ogImg.setAttribute(
        'content',
        'https://i.pinimg.com/originals/55/55/55/55555555555555555555555555555555.jpg',
      );
      const bodySpoofOgUrl = document.createElement('meta');
      bodySpoofOgUrl.setAttribute('property', 'og:url');
      bodySpoofOgUrl.setAttribute('content', 'https://www.pinterest.com/pin/666666/');
      document.head.appendChild(ogImg);
      document.body.appendChild(bodySpoofOgUrl);

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });

      const host = document.getElementById(SHADOW_HOST_ID) as HTMLDivElement;
      const sr = host.shadowRoot as ShadowRoot;

      // Initial SSR pin 555555 is trusted despite conflicting <body> og:url
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('555555');

      // SPA pushState to /pin/666666/: <body> og:url MUST NOT spoof <head>
      window.history.pushState({}, '', '/pin/666666/');
      await Promise.resolve();
      await Promise.resolve();
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      // Conflicting <head> og:url tags fail closed even if one matches /pin/666666/
      const headOgMatch = document.createElement('meta');
      headOgMatch.setAttribute('property', 'og:url');
      headOgMatch.setAttribute('content', 'https://www.pinterest.com/pin/666666/');
      const headOgConflict = document.createElement('meta');
      headOgConflict.setAttribute('property', 'og:url');
      headOgConflict.setAttribute('content', 'https://www.pinterest.com/pin/777777/');
      document.head.append(headOgMatch, headOgConflict);
      window.history.pushState({}, '', '/pin/666666/?conflict=1');
      await Promise.resolve();
      await Promise.resolve();
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();

      // Removing conflicting tag restores trust for matching <head> og:url
      headOgConflict.remove();
      window.history.pushState({}, '', '/pin/666666/?conflict=0');
      await Promise.resolve();
      await Promise.resolve();
      expect(
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('666666');

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('C2-02/C2-03/4f_BONUS: blocks body og:image, invalid/conflicting head og:url, and SPA A->B->A stale og:url/lagging og:image', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    const hashA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const origB = `https://i.pinimg.com/736x/bb/bb/${hashB}.jpg`;

    const checkHiddenAndZeroBProbes = async (
      setupHeadBody: () => void,
      url = 'https://www.pinterest.com/pin/111111/',
    ) => {
      document.head.innerHTML = '';
      document.body.innerHTML = '';
      winWithHappy.happyDOM?.setURL(url);
      setupHeadBody();
      const probedUrls: string[] = [];
      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
        http: {
          getText: () => Promise.reject(new Error('no api')),
          getBytes: (u) => {
            probedUrls.push(u);
            return Promise.resolve({
              ok: false,
              status: 404,
              url: u,
              headers: {},
              body: new Uint8Array(),
            });
          },
          head: (u) => {
            probedUrls.push(u);
            return Promise.resolve({
              ok: false,
              status: 404,
              url: u,
              headers: {},
              body: null,
            });
          },
        },
      });
      const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
        .shadowRoot as ShadowRoot;
      expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();
      expect(probedUrls.filter((u) => u.includes(hashB))).toEqual([]);
      app.destroy();
    };

    try {
      const addMeta = (parent: HTMLElement, prop: string, content: string) => {
        const m = document.createElement('meta');
        m.setAttribute('property', prop);
        m.setAttribute('content', content);
        parent.appendChild(m);
        return m;
      };

      // C2-02: matching head og:url with spoofed body og:image
      await checkHiddenAndZeroBProbes(() => {
        addMeta(document.head, 'og:url', 'https://www.pinterest.com/pin/111111/');
        addMeta(document.body, 'og:image', origB);
      });

      // C2-03: non-pin, foreign, empty, malformed, uppercase /PIN/, and matching + invalid head og:url
      for (const badHeadOgUrls of [
        ['https://www.pinterest.com/pin/111111/', 'https://evil.com/pin/999999/'],
        ['https://www.pinterest.com/pin/111111/', '/alice/board/'],
        ['https://www.pinterest.com/pin/111111/', '   '],
        ['https://www.pinterest.com/pin/111111/', 'javascript:alert(1)'],
        ['https://www.pinterest.com/pin/111111/', '//evil.com/pin/111111/'],
        ['/alice/board/'],
        ['https://evil.com/pin/999999/'],
        [''],
        ['https://www.pinterest.com/PIN/111111/'],
      ]) {
        await checkHiddenAndZeroBProbes(() => {
          for (const val of badHeadOgUrls) {
            addMeta(document.head, 'og:url', val);
          }
          addMeta(document.head, 'og:image', origB);
        });
      }

      // 4f_BONUS variant (a): A -> B (og:url stays 111111, og:image mutates to B) -> A
      document.head.innerHTML = '';
      document.body.innerHTML = '';
      winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/111111/');
      addMeta(document.head, 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImgA = addMeta(
        document.head,
        'og:image',
        `https://i.pinimg.com/736x/aa/aa/${hashA}.jpg`,
      );
      const appA = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });
      const srA = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
        .shadowRoot as ShadowRoot;
      expect(
        srA.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('111111');
      window.history.pushState({}, '', '/pin/222222/');
      ogImgA.setAttribute('content', origB);
      await Promise.resolve();
      await Promise.resolve();
      expect(srA.querySelector('[data-ps-action="save-detail"]')).toBeNull();
      window.history.pushState({}, '', '/pin/111111/');
      await Promise.resolve();
      await Promise.resolve();
      expect(srA.querySelector('[data-ps-action="save-detail"]')).toBeNull();
      appA.destroy();

      // 4f_BONUS variant (b): A -> B (og:url=222222, og:image=B) -> A (og:url=111111 early, og:image lags at B)
      document.head.innerHTML = '';
      document.body.innerHTML = '';
      winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/111111/');
      const ogUrlB = addMeta(document.head, 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImgB = addMeta(
        document.head,
        'og:image',
        `https://i.pinimg.com/736x/aa/aa/${hashA}.jpg`,
      );
      const appB = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });
      const srB = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
        .shadowRoot as ShadowRoot;
      window.history.pushState({}, '', '/pin/222222/');
      ogUrlB.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      ogImgB.setAttribute('content', origB);
      await Promise.resolve();
      await Promise.resolve();
      expect(
        srB.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('222222');
      window.history.pushState({}, '', '/pin/111111/');
      ogUrlB.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
      await Promise.resolve();
      await Promise.resolve();
      expect(srB.querySelector('[data-ps-action="save-detail"]')).toBeNull();
      // Once og:image genuinely restores to A, trust returns
      ogImgB.setAttribute('content', `https://i.pinimg.com/736x/aa/aa/${hashA}.jpg`);
      window.history.pushState({}, '', '/pin/111111/?restored=1');
      await Promise.resolve();
      await Promise.resolve();
      expect(
        srB.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
      ).toBe('111111');
      appB.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('APP-01/APP-02/APP-03: trims blank/duplicate failed toast errors, avoids double #__PWS_DATA__ read on cache miss, and enforces trailing throttle cooldown', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/333333/');
    try {
      // APP-02: exactly 1 #__PWS_DATA__ read on initial miss
      const pws = document.createElement('script');
      pws.id = '__PWS_DATA__';
      pws.type = 'application/json';
      let pwsReads = 0;
      Object.defineProperty(pws, 'textContent', {
        configurable: true,
        get() {
          pwsReads += 1;
          return JSON.stringify({ props: { initialReduxState: { pins: {} } } });
        },
      });
      document.body.appendChild(pws);

      const subscribers: Array<(snapshot: queueManagerMod.QueueSnapshot) => void> = [];
      const realCreateQueue = queueManagerMod.createQueueManager;
      vi.spyOn(queueManagerMod, 'createQueueManager').mockImplementation((deps) => {
        const real = realCreateQueue(deps);
        return {
          ...real,
          subscribe(fn) {
            subscribers.push(fn);
            return real.subscribe(fn);
          },
        };
      });

      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });
      expect(pwsReads).toBe(1);

      // APP-01: whitespace errorMessage omits blank detail, duplicate unknown code omits detail, no code falls back to label
      const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
        .shadowRoot as ShadowRoot;
      const emit = (items: queueManagerMod.QueueSnapshot['items']) => {
        const snap: queueManagerMod.QueueSnapshot = {
          items,
          counts: {
            total: items.length,
            pending: 0,
            active: 0,
            saved: 0,
            skipped: 0,
            hlsOnly: 0,
            failed: items.length,
            cancelled: 0,
            done: items.length,
          },
          progress: 1,
          isRunning: false,
          isPaused: false,
          isCancelled: false,
          deliveryMode: 'sequential',
          outputFormat: 'original',
          failedCount: items.length,
        };
        for (const fn of subscribers) {
          fn(snap);
        }
      };
      emit([
        {
          id: 'e1',
          pinId: '1',
          label: 'Pin Label 1',
          status: 'failed',
          progress: 1,
          errorCode: 'ORIGINAL_NOT_FOUND',
          errorMessage: '   ',
        },
        {
          id: 'e2',
          pinId: '2',
          label: 'Pin Label 2',
          status: 'failed',
          progress: 1,
          errorCode: 'CUSTOM_UNKNOWN' as never,
          errorMessage: 'CUSTOM_UNKNOWN',
        },
        {
          id: 'e3',
          pinId: '3',
          label: 'Fallback Label 3',
          status: 'failed',
          progress: 1,
          errorMessage: '   ',
        },
      ]);
      const toasts = [...sr.querySelectorAll('[data-ps-toast="error"]')];
      expect(toasts).toHaveLength(3);
      for (const t of toasts) {
        expect(t.querySelector('.ps-toast-detail')).toBeNull();
      }
      expect(toasts[2]?.querySelector('.ps-toast-msg')?.textContent).toBe('Fallback Label 3');

      // APP-03: mutation right after trailing edge respects cooldown (>= 150ms spacing)
      const spyCallsBefore = pwsReads;
      const addNode = () => {
        const el = document.createElement('div');
        el.textContent = 'chunk';
        document.body.appendChild(el);
      };
      addNode();
      await new Promise((resolve) => setTimeout(resolve, 25));
      addNode();
      await new Promise((resolve) => setTimeout(resolve, 230));
      const readsAfterTrailing = pwsReads;
      expect(readsAfterTrailing).toBeGreaterThan(spyCallsBefore);
      addNode();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(pwsReads).toBe(readsAfterTrailing);

      app.destroy();
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  it('R2-01/R2-02/NEW-02/NEW-03: blocks pre-pushState poisoning (P1), taint erasure (P2), canonical URL variants (P5/P6/NEW-02), and no-og:url multi-hop (NEW-03) while keeping legitimate flows working', async () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const prevUrl = window.location.href;
    const hashA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hashC = 'cccccccccccccccccccccccccccccccc';
    const imgA = `https://i.pinimg.com/736x/aa/aa/${hashA}.jpg`;
    const imgB = `https://i.pinimg.com/736x/bb/bb/${hashB}.jpg`;
    const imgC = `https://i.pinimg.com/736x/cc/cc/${hashC}.jpg`;

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    const setupPinA = (startUrl = 'https://www.pinterest.com/pin/111111/', withOgUrl = true) => {
      document.head.innerHTML = '';
      document.body.innerHTML = '';
      winWithHappy.happyDOM?.setURL(startUrl);
      const addMeta = (prop: string, content: string) => {
        const m = document.createElement('meta');
        m.setAttribute('property', prop);
        m.setAttribute('content', content);
        document.head.appendChild(m);
        return m;
      };
      const ogUrl = withOgUrl ? addMeta('og:url', 'https://www.pinterest.com/pin/111111/') : null;
      const ogImg = addMeta('og:image', imgA);
      const app = startPinterestSaver({
        doc: document,
        win: window,
        pageWindow: window,
        interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
        storage: createMemoryStorage(),
        gmMenuApi: null,
      });
      const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
        .shadowRoot as ShadowRoot;
      const visiblePin = () =>
        sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id') ?? null;
      return { app, ogUrl, ogImg, addMeta, visiblePin };
    };

    try {
      // P1: mutate IMG_B before pushState('/pin/222222/') while og:url stays 111111
      {
        const s = setupPinA();
        expect(s.visiblePin()).toBe('111111');
        s.ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        // Once og:url updates to 222222 on B, IMG_B must NOT be poisoned by 111111
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?ready=1');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        // Visiting C must NOT clear taint on 111111
        window.history.pushState({}, '', '/pin/333333/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        s.ogImg.setAttribute('content', imgC);
        await flush();
        expect(s.visiblePin()).toBe('333333');
        // Returning to A with IMG_B must stay blocked
        window.history.pushState({}, '', '/pin/111111/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        s.ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin()).toBeNull();
        s.app.destroy();
      }

      // P2: A -> B (stale og:url=111111, IMG_B) -> C (333333, IMG_C) -> A (111111, IMG_B)
      {
        const s = setupPinA();
        expect(s.visiblePin()).toBe('111111');
        window.history.pushState({}, '', '/pin/222222/');
        s.ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin()).toBeNull();
        window.history.pushState({}, '', '/pin/333333/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        s.ogImg.setAttribute('content', imgC);
        await flush();
        expect(s.visiblePin()).toBe('333333');
        window.history.pushState({}, '', '/pin/111111/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        s.ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin()).toBeNull();
        s.app.destroy();
      }

      // P5/P6/NEW-02: uppercase host, query param, 1200x variant, and http:// scheme on return to A
      for (const variantB of [
        `HTTPS://I.PINIMG.COM/736x/bb/bb/${hashB}.jpg`,
        `${imgB}?v=1`,
        `https://i.pinimg.com/1200x/bb/bb/${hashB}.jpg`,
        `http://i.pinimg.com/736x/bb/bb/${hashB}.jpg`,
        `${imgB}#frag`,
      ]) {
        const s = setupPinA();
        window.history.pushState({}, '', '/pin/222222/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        s.ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin(), variantB).toBe('222222');
        window.history.pushState({}, '', '/pin/111111/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        s.ogImg.setAttribute('content', variantB);
        await flush();
        expect(s.visiblePin(), variantB).toBeNull();
        s.app.destroy();
      }

      // NEW-03: A -> B (no og:url, IMG_B) -> A (og:url=111111, IMG_B)
      {
        const s = setupPinA();
        expect(s.visiblePin()).toBe('111111');
        s.ogUrl?.remove();
        s.ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        s.addMeta('og:url', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        s.app.destroy();
      }

      // Legitimate A -> B -> A (restored IMG_A)
      {
        const s = setupPinA();
        expect(s.visiblePin()).toBe('111111');
        window.history.pushState({}, '', '/pin/222222/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        s.ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin()).toBe('222222');
        window.history.pushState({}, '', '/pin/111111/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        s.ogImg.setAttribute('content', imgA);
        await flush();
        expect(s.visiblePin()).toBe('111111');
        s.app.destroy();
      }

      // Legitimate board -> B (222222)
      {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        winWithHappy.happyDOM?.setURL('https://www.pinterest.com/alice/board/');
        const app = startPinterestSaver({
          doc: document,
          win: window,
          pageWindow: window,
          interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
          storage: createMemoryStorage(),
          gmMenuApi: null,
        });
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        expect(sr.querySelector('[data-ps-action="save-detail"]')).toBeNull();
        const ogUrl = document.createElement('meta');
        ogUrl.setAttribute('property', 'og:url');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogImg = document.createElement('meta');
        ogImg.setAttribute('property', 'og:image');
        ogImg.setAttribute('content', imgB);
        document.head.append(ogUrl, ogImg);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(
          sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id'),
        ).toBe('222222');
        app.destroy();
      }

      const remountMain = async () => {
        const oldMain = document.querySelector('main');
        oldMain?.remove();
        const main = document.createElement('main');
        main.textContent = 'remounted';
        document.body.appendChild(main);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 0));
      };

      // R3-01 ATTACK_1E: A -> B -> both og:url=333333 AND og:image=IMG_C mutate pre-pushState
      // with DOM remount -> pushState(C) -> return to B with stale IMG_C
      {
        const s = setupPinA();
        document.body.appendChild(document.createElement('main'));
        expect(s.visiblePin()).toBe('111111');
        window.history.pushState({}, '', '/pin/222222/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        s.ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin()).toBe('222222');

        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        s.ogImg.setAttribute('content', imgC);
        await remountMain();
        expect(s.visiblePin()).toBeNull();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        s.ogImg.setAttribute('content', imgC);
        await flush();
        expect(s.visiblePin()).toBeNull();
        s.app.destroy();
      }

      // R3-01 ATTACK_1D: A -> B -> only og:image=IMG_C mutates pre-pushState (og:url stays 222222)
      // with DOM remount -> pushState(C) -> og:url=333333 -> return to B with stale IMG_C
      {
        const s = setupPinA();
        document.body.appendChild(document.createElement('main'));
        expect(s.visiblePin()).toBe('111111');
        window.history.pushState({}, '', '/pin/222222/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        s.ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin()).toBe('222222');

        s.ogImg.setAttribute('content', imgC);
        await remountMain();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?ready=1');
        await flush();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        s.ogUrl?.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        s.ogImg.setAttribute('content', imgC);
        await flush();
        expect(s.visiblePin()).toBeNull();
        s.app.destroy();
      }

      // R3-01 ATTACK_1: Board -> A -> mutate IMG_B pre-pushState (+ DOM remount) -> pushState(B)
      // -> og:url=222222 -> C -> return to A with stale IMG_B
      {
        document.head.innerHTML = '';
        document.body.innerHTML = '<main>initial</main>';
        winWithHappy.happyDOM?.setURL('https://www.pinterest.com/alice/board/');
        const app = startPinterestSaver({
          doc: document,
          win: window,
          pageWindow: window,
          interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
          storage: createMemoryStorage(),
          gmMenuApi: null,
        });
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        const visiblePin = () =>
          sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id') ??
          null;
        const ogUrl = document.createElement('meta');
        ogUrl.setAttribute('property', 'og:url');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        const ogImg = document.createElement('meta');
        ogImg.setAttribute('property', 'og:image');
        ogImg.setAttribute('content', imgA);
        document.head.append(ogUrl, ogImg);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        await remountMain();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?ready=1');
        await flush();
        expect(visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        ogImg.setAttribute('content', imgC);
        await flush();
        expect(visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/111111/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgB);
        await flush();
        expect(visiblePin()).toBeNull();
        app.destroy();
      }

      // R4-01: shared generic twitter:image logo alongside distinct og:image on A and B passes
      {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/111111/');
        const logoUrl = 'https://i.pinimg.com/736x/dd/dd/dddddddddddddddddddddddddddddddd.jpg';
        const ogUrl = document.createElement('meta');
        ogUrl.setAttribute('property', 'og:url');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        const ogImg = document.createElement('meta');
        ogImg.setAttribute('property', 'og:image');
        ogImg.setAttribute('content', imgA);
        const twImg = document.createElement('meta');
        twImg.setAttribute('name', 'twitter:image');
        twImg.setAttribute('content', logoUrl);
        document.head.append(ogUrl, ogImg, twImg);
        const app = startPinterestSaver({
          doc: document,
          win: window,
          pageWindow: window,
          interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
          storage: createMemoryStorage(),
          gmMenuApi: null,
        });
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        const visiblePin = () =>
          sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id') ??
          null;
        expect(visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await flush();
        expect(visiblePin()).toBe('222222');
        app.destroy();
      }
    } finally {
      winWithHappy.happyDOM?.setURL(prevUrl);
    }
  });

  describe('cross-pin <head> OG anti-leak state machine', () => {
    const winWithHappy = window as unknown as {
      happyDOM?: { setURL(url: string): void };
    };
    const hashA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hashC = 'cccccccccccccccccccccccccccccccc';
    const hashD = 'dddddddddddddddddddddddddddddddd';
    const hashE = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const imgA = `https://i.pinimg.com/736x/aa/aa/${hashA}.jpg`;
    const imgB = `https://i.pinimg.com/736x/bb/bb/${hashB}.jpg`;
    const imgC = `https://i.pinimg.com/736x/cc/cc/${hashC}.jpg`;
    const imgD = `https://i.pinimg.com/736x/dd/dd/${hashD}.jpg`;
    const imgE = `https://i.pinimg.com/736x/ee/ee/${hashE}.jpg`;
    let savedUrl = '';

    beforeEach(() => {
      savedUrl = window.location.href;
    });

    afterEach(() => {
      winWithHappy.happyDOM?.setURL(savedUrl);
    });

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    const remountMain = async () => {
      document.querySelector('main')?.remove();
      const main = document.createElement('main');
      main.textContent = 'remounted';
      document.body.appendChild(main);
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const makeSpyApp = (startUrl: string) => {
      document.head.innerHTML = '';
      document.body.innerHTML = '<main>initial</main>';
      winWithHappy.happyDOM?.setURL(startUrl);
      const probedUrls: string[] = [];
      const addMeta = (attr: 'property' | 'name', key: string, content: string) => {
        const m = document.createElement('meta');
        m.setAttribute(attr, key);
        m.setAttribute('content', content);
        document.head.appendChild(m);
        return m;
      };
      const addJsonLd = (payload: unknown, target: HTMLElement = document.head) => {
        const s = document.createElement('script');
        s.setAttribute('type', 'application/ld+json');
        s.textContent = JSON.stringify(payload);
        target.appendChild(s);
        return s;
      };
      const start = () => {
        const app = startPinterestSaver({
          doc: document,
          win: window,
          pageWindow: window,
          interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
          storage: createMemoryStorage(),
          gmMenuApi: null,
          http: {
            getText: () => Promise.reject(new Error('no api')),
            getBytes: (u) => {
              probedUrls.push(u);
              return Promise.resolve({
                ok: false,
                status: 404,
                url: u,
                headers: {},
                body: new Uint8Array(),
              });
            },
            head: (u) => {
              probedUrls.push(u);
              return Promise.resolve({
                ok: false,
                status: 404,
                url: u,
                headers: {},
                body: null,
              });
            },
          },
        });
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        const visiblePin = () =>
          sr.querySelector('[data-ps-action="save-detail"]')?.getAttribute('data-ps-pin-id') ??
          null;
        const expectBlockedNoProbes = async (hash: string, label: string) => {
          const btn = sr.querySelector(
            '[data-ps-action="save-detail"]',
          ) as HTMLButtonElement | null;
          if (btn) {
            btn.click();
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(visiblePin(), label).toBeNull();
          expect(
            probedUrls.filter((u) => u.includes(hash)),
            label,
          ).toEqual([]);
        };
        return { app, visiblePin, expectBlockedNoProbes };
      };
      return { addMeta, addJsonLd, start, probedUrls };
    };

    it('R6-01/R5-01: blocks ATTACK_1G2, ATTACK_ROUTE_POISON, and ATTACK_1F while preserving NORMAL_LAG_Board_B_C', async () => {
      // R6-01 ATTACK_1G2 (pin-to-pin)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await remountMain();
        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'ATTACK_1G2 pin-to-pin');
        s.app.destroy();
      }

      // R7-01 / C1-01 normal lag (Board -> B -> C)
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/alice/board/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'NORMAL_LAG_Board_B_C');
        s.app.destroy();
      }

      // R5-01 ATTACK_ROUTE_POISON: Board -> pushState(222222) while head has og:url=333333 & IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        const s = env.start();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'ATTACK_ROUTE_POISON');
        s.app.destroy();
      }

      // R5-01 ATTACK_1F
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await remountMain();
        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'ATTACK_1F');
        s.app.destroy();
      }
    });

    it('R6-02/C8-01: handles http/og:image:url vs https twitter:image and preserves async empty->IMG', async () => {
      // (a) http:// og:image + stale https:// twitter:image owned by prior pin must be blocked
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const twImg = env.addMeta('name', 'twitter:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgHttp = env.addMeta(
          'property',
          'og:image',
          `http://i.pinimg.com/736x/aa/aa/${hashA}.jpg`,
        );
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'R6-02 http og:image vs https twitter:image');
        expect(ogImgHttp.getAttribute('content')).toContain('http://');
        expect(twImg.getAttribute('content')).toBe(imgB);
        s.app.destroy();
      }

      // (b) lone og:image:url + stale https:// twitter:image owned by prior pin must be blocked
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('name', 'twitter:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        env.addMeta('property', 'og:image:url', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'R6-02 og:image:url vs https twitter:image');
        s.app.destroy();
      }

      // non-HTTPS fallback: http:// og:image beats http:// twitter:image (ogOther -> twOther)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const httpImgA = `http://i.pinimg.com/736x/aa/aa/${hashA}.jpg`;
        const httpImgB = `http://i.pinimg.com/736x/bb/bb/${hashB}.jpg`;
        env.addMeta('name', 'twitter:image', httpImgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        env.addMeta('property', 'og:image', httpImgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        s.app.destroy();
      }

      // Preserved async empty -> IMG claiming
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        const ogImgB = env.addMeta('property', 'og:image', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        ogImgB.setAttribute('content', imgC);
        await flush();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImgB.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'LEGIT_empty_to_IMG stale return');
        s.app.destroy();
      }
    });

    it('R7-01/C1-01/C1-03/Scenario_Y: handles normal lag cascade, DIST_9d, count=0, and MIXED_BOARD_333333', async () => {
      // Ordinary A -> B -> C -> D -> E cascade
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const hops: Array<[string, string, string]> = [
          ['222222', imgB, hashA],
          ['333333', imgC, hashB],
          ['444444', imgD, hashC],
          ['555555', imgE, hashD],
        ];
        for (const [pinId, realImg, staleHash] of hops) {
          window.history.pushState({}, '', `/pin/${pinId}/`);
          ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${pinId}/`);
          await flush();
          await s.expectBlockedNoProbes(staleHash, `R7-01 cascade stale on ${pinId}`);
          ogImg.setAttribute('content', realImg);
          await remountMain();
          expect(s.visiblePin()).toBe(pinId);
        }
        s.app.destroy();
      }

      // C1-01 NORMAL_LAG_A_B_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'C1-01 NORMAL_LAG_A_B_C');
        s.app.destroy();
      }

      // C1-01 DIST_9d
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'C1-01 DIST_9d');
        s.app.destroy();
      }

      // C1-03 count=0 stale IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.remove();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        const ogUrlB = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrlB.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'C1-03 count=0 stale IMG_A');
        s.app.destroy();
      }

      // Scenario_Y
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'Scenario_Y B stale IMG_A');

        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/111111/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'Scenario_Y return A stale IMG_B');
        s.app.destroy();
      }

      // MIXED_BOARD_333333
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        const ogUrlC = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        const s = env.start();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlBoard.remove();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrlC.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'MIXED_BOARD_333333');
        s.app.destroy();
      }
    });

    it('R8-01/C3-01/C3-03: handles E7/FRESH_1, E15 replaceState, FRESH_2 no-remount, and FRESH_13 2-hop lag', async () => {
      // R8-01 E7 / FRESH_1
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'R8-01 E7 / FRESH_1');
        s.app.destroy();
      }

      // R8-01 E15 (same-pin replaceState)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        window.history.replaceState({}, '', '/pin/222222/?nic_v3=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'R8-01 E15 replaceState');
        s.app.destroy();
      }

      // C3-01 FRESH_2 (NO remountMain() on B)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        // Head-only update with NO remountMain() / body mutation before navigating to C.
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);

        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashB, 'C3-01 FRESH_2 no-remount C stale IMG_B');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        s.app.destroy();
      }

      // C3-03 FRESH_13 (2-hop lag)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        ogImg.setAttribute('content', imgC);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/444444/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C3-03 FRESH_13 2-hop lag');
        s.app.destroy();
      }
    });

    it('C3-02/F4-OG-01: blocks DIST_9f and FRESH_5 direct and single_prev propagation to 333333 while allowing clean imgD', async () => {
      // C3-02 DIST_9f_mixed_board_222: mutating imgC on poisoned 222222 before pushState(333333)
      // quarantines imgC via single_prev so 333333 refuses ambiguous imgC yet loads clean imgD.
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        const ogUrlPin = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlBoard.remove();
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'C3-02 DIST_9f_mixed_board_222 direct R9-03');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrlPin.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(
          hashC,
          'C3-02 DIST_9f single_prev quarantines imgC on 333333',
        );

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrlPin.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C3-02 DIST_9f_mixed_board_222 return');
        s.app.destroy();
      }

      // C3-02 FRESH_5_invalid_plus_prev_1G2
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrlPin = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlBoard.remove();
        ogUrlPin.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'C3-02 FRESH_5_invalid_plus_prev_1G2 direct R9-03');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrlPin.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(
          hashC,
          'C3-02 FRESH_5 single_prev quarantines imgC on 333333',
        );

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrlPin.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C3-02 FRESH_5_invalid_plus_prev_1G2 return');
        s.app.destroy();
      }
    });

    it('C3-04/F4-OG-02: 505 ATTACK_ROUTE_POISON navs never evict claimed 111111 and reject unowned secure_url imgB', async () => {
      const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
      const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImg = env.addMeta('property', 'og:image', imgA);
      const s = env.start();
      expect(s.visiblePin()).toBe('111111');

      for (let i = 0; i < 505; i += 1) {
        ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${600000 + i}/`);
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', `/pin/${500000 + i}/`);
      }
      await flush();

      // Returning with only owned imgA stays trusted.
      ogImg.setAttribute('content', imgA);
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
      window.history.pushState({}, '', '/pin/111111/');
      await flush();
      expect(s.visiblePin()).toBe('111111');

      // Adding unowned og:image:secure_url=imgB must fail closed on already-claimed 111111 (F4-OG-02).
      const ogImgSecureB = env.addMeta('property', 'og:image:secure_url', imgB);
      window.history.pushState({}, '', '/pin/111111/?split=1');
      await flush();
      await s.expectBlockedNoProbes(hashB, 'C3-04/F4-OG-02 split-bucket unowned imgB rejected');

      ogImg.remove();
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      window.history.pushState({}, '', '/pin/222222/');
      await flush();
      expect(s.visiblePin()).toBe('222222');

      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
      window.history.pushState({}, '', '/pin/111111/');
      await flush();
      await s.expectBlockedNoProbes(hashB, 'C3-04 FRESH_6 / R8-02 505 ATTACK_ROUTE_POISON');
      ogImgSecureB.remove();
      s.app.destroy();
    }, 30_000);

    it('F3-OG-01/C5-02/R9-01/R9-02: settles outgoing pin on Pin -> Board -> Pin', async () => {
      // PROBE_1_B_BOARD_C_STALE_OG_B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?x=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'F3-OG-01 PROBE_1_B_BOARD_C_STALE_OG_B');
        s.app.destroy();
      }
      // PROBE_6_INIT_NO_IMG_BOARD_B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        await s.expectBlockedNoProbes(hashA, 'F3-OG-01 PROBE_6_INIT_NO_IMG_BOARD_B');
        s.app.destroy();
      }
      // PROBE_3_B_BOARD_C_OG_C_STALE_IMGB
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'F3-OG-01 PROBE_3_B_BOARD_C_OG_C_STALE_IMGB');
        s.app.destroy();
      }
      // PROBE_4_SINGLE_INITIAL_B_UNCLAIMED_TO_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        expect(s.visiblePin()).toBeNull();
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashB, 'F3-OG-01 PROBE_4_SINGLE_INITIAL_B_UNCLAIMED_TO_C');
        s.app.destroy();
      }
    });

    it('F3-OG-02/C6-NEW-01: hard-poisons duplicate [prev, next] heads and blocks single_prev propagation', async () => {
      // Unowned IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrlA = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrlB = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'F3-OG-02 unowned IMG_C on mixed [A, B]');

        ogUrlA.remove();
        ogUrlB.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');

        ogUrlB.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'F3-OG-02 unowned IMG_C after C visited');
        s.app.destroy();
      }
      // Owned IMG_A -> mutating imgC on poisoned 222222 before pushState(333333) quarantines imgC
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrlA = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrlB = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlA.remove();
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'F3-OG-02 owned IMG_A direct blocked');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrlB.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'F3-OG-02 owned IMG_A single_prev quarantined imgC');

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrlB.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'F3-OG-02 owned IMG_A return blocked');
        s.app.destroy();
      }
    });

    it('R9-01(r6)/C5-03/C6-NEW-02/R9-03: blocks PROBE_C, PROBE_R, PROBE_D, PROBE_Q, and R9-03 Probe D', async () => {
      // PROBE_C: [/alice/board/, 222222] + owned IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlBoard.remove();
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'PROBE_C direct blocked');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_C single_prev quarantined imgC');

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_C return blocked');
        s.app.destroy();
      }
      // PROBE_R: [111111, /alice/board/] + owned IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlBoard.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'PROBE_R direct blocked');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_R single_prev quarantined imgC');

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_R return blocked');
        s.app.destroy();
      }
      // PROBE_D: A -> Board -> B(untainted foreign 333333 + IMG_A owned by 111111)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'PROBE_D direct blocked');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_D single_prev quarantined imgC');

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_D return blocked');
        s.app.destroy();
      }
      // PROBE_Q: [111111, 333333] + owned IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrlC = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.remove();
        ogUrlC.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'PROBE_Q direct blocked');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrlC.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_Q single_prev quarantined imgC');

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrlC.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'PROBE_Q return blocked');
        s.app.destroy();
      }
      // R9-03 Probe D: [111111, 999999] + unowned IMG_B direct click on 222222
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrlA = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrlForeign = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/pin/999999/',
        );
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlA.remove();
        ogUrlForeign.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        await s.expectBlockedNoProbes(hashB, 'R9-03 Probe D direct click on 222222');
        s.app.destroy();
      }
    });

    it('C5-01/C6-NEW-04/C5-04/NEW-03: handles empty_url and tainted unclaimed pins', async () => {
      // C5-01
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'C5-01 C stale IMG_B blocked');

        window.history.pushState({}, '', '/pin/111111/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        await flush();
        expect(s.visiblePin()).toBe('111111');
        s.app.destroy();
      }
      // C6-NEW-04 / ADV_1
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'C6-NEW-04 ADV_1 Board no og:url');
        s.app.destroy();
      }
      // C5-04 / NEW_W3_11 (LEAK_7c): tainted unclaimed 111111 must not pass IMG_C via single_prev
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        const ogImg = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C5-04 NEW_W3_11 aOnReturn');

        window.history.pushState({}, '', '/pin/333333/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C5-04/F4-OG-01 LEAK_7c single_prev blocks imgC');

        ogImg.setAttribute('content', imgD);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/111111/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgC);
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C5-04 NEW_W3_11 aSteal blocked');
        ogImg.remove();
        s.app.destroy();
      }
      // NEW-03 Board variant
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.remove();
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'NEW-03 Board variant');
        s.app.destroy();
      }
    });

    it('C5-05/C6-NEW-05: blocks NEW_W3_2, NEW_W3_12, and ADV_16 initial mixed head', async () => {
      // NEW_W3_2
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImg.remove();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        await remountMain();
        expect(s.visiblePin()).toBe('333333');

        window.history.pushState({}, '', '/pin/444444/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C5-05 NEW_W3_2 dStaleC blocked');
        s.app.destroy();
      }
      // NEW_W3_12
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'C5-05 NEW_W3_12 cLoaded blocked');

        window.history.pushState({}, '', '/pin/444444/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C5-05 NEW_W3_12 dStaleC blocked');
        s.app.destroy();
      }
      // C6-NEW-05 / ADV_16
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        ogUrlBoard.remove();
        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'C6-NEW-05 / ADV_16 init mixed blocked');
        s.app.destroy();
      }
    });

    it('FIFO isolation (quarantinedOgKeys): 505 NEW_W3_12 quarantines never evict 111111 from ogImageOwners or claimedPins', async () => {
      const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
      const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImg = env.addMeta('property', 'og:image', imgA);
      const s = env.start();
      expect(s.visiblePin()).toBe('111111');

      ogUrl.setAttribute('content', 'https://www.pinterest.com/alice/board/');
      window.history.pushState({}, '', '/pin/999999/');
      window.history.pushState({}, '', '/alice/board/');

      for (let i = 0; i < 505; i += 1) {
        const hex = (0x10000000 + i).toString(16).padStart(32, '0');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', `https://i.pinimg.com/736x/10/00/${hex}.jpg`);
        window.history.pushState({}, '', `/pin/${500000 + i}/`);
        window.history.pushState({}, '', '/alice/board/');
      }
      await flush();

      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      ogImg.setAttribute('content', imgA);
      window.history.pushState({}, '', '/pin/222222/');
      await flush();
      await s.expectBlockedNoProbes(hashA, 'FIFO quarantinedOgKeys preserves IMG_A ownership');

      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
      window.history.pushState({}, '', '/pin/111111/');
      await flush();
      expect(s.visiblePin()).toBe('111111');

      // R11-02: test 111111 with unowned imgB BEFORE 222222 claims imgB so rejection
      // exercises claimedPins isolation rather than ogImageOwners.
      const ogImgSecureB = env.addMeta('property', 'og:image:secure_url', imgB);
      window.history.pushState({}, '', '/pin/111111/?unownedB=1');
      await flush();
      await s.expectBlockedNoProbes(
        hashB,
        'FIFO quarantinedOgKeys preserves claimedPins for 111111 (unowned imgB)',
      );

      ogImg.remove();
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      window.history.pushState({}, '', '/pin/222222/?claimB=1');
      await flush();
      expect(s.visiblePin()).toBe('222222');

      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
      window.history.pushState({}, '', '/pin/111111/?stealB=1');
      await flush();
      await s.expectBlockedNoProbes(
        hashB,
        'FIFO quarantinedOgKeys preserves claimedPins for 111111',
      );
      ogImgSecureB.remove();
      s.app.destroy();
    }, 30_000);

    it('FIFO isolation (samePinConflictPins): 505 same-pin C1-08 conflicts never evict 111111 from ogImageOwners or claimedPins', async () => {
      const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
      const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImg = env.addMeta('property', 'og:image', imgA);
      const s = env.start();
      expect(s.visiblePin()).toBe('111111');

      const ogUrlExtra = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
      for (let i = 0; i < 505; i += 1) {
        const pin = 700000 + i;
        ogUrl.setAttribute('content', 'https://www.pinterest.com/alice/board/');
        ogUrlExtra.setAttribute('content', 'https://www.pinterest.com/alice/board/');
        window.history.pushState({}, '', `/pin/${pin}/`);
        ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${pin}/`);
        ogUrlExtra.setAttribute('content', `https://www.pinterest.com/pin/${800000 + i}/`);
        window.history.pushState({}, '', `/pin/${pin}/?conflict=1`);
      }
      await flush();

      ogUrlExtra.remove();
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      ogImg.setAttribute('content', imgA);
      window.history.pushState({}, '', '/pin/222222/');
      await flush();
      await s.expectBlockedNoProbes(hashA, 'FIFO samePinConflictPins preserves IMG_A ownership');

      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
      window.history.pushState({}, '', '/pin/111111/');
      await flush();
      expect(s.visiblePin()).toBe('111111');

      // R11-02: test 111111 with unowned imgB BEFORE 222222 claims imgB so rejection
      // exercises claimedPins isolation rather than ogImageOwners.
      const ogImgSecureB = env.addMeta('property', 'og:image:secure_url', imgB);
      window.history.pushState({}, '', '/pin/111111/?unownedB=1');
      await flush();
      await s.expectBlockedNoProbes(
        hashB,
        'FIFO samePinConflictPins preserves claimedPins for 111111 (unowned imgB)',
      );

      ogImg.remove();
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      window.history.pushState({}, '', '/pin/222222/?claimB=1');
      await flush();
      expect(s.visiblePin()).toBe('222222');

      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
      window.history.pushState({}, '', '/pin/111111/?stealB=1');
      await flush();
      await s.expectBlockedNoProbes(
        hashB,
        'FIFO samePinConflictPins preserves claimedPins for 111111',
      );
      ogImgSecureB.remove();
      s.app.destroy();
    }, 30_000);

    it('C1-W4-01: blocks all application/ld+json image fallback bypass variants', async () => {
      // 1. no og:image: A(ld+json=IMG_A) -> B(stale ld+json=IMG_A)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W4_LDJSON_bypass_no_og_image');
        s.app.destroy();
      }
      // 2. og:image removed stealing claimed IMG_A via ld+json
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W4_LDJSON_bypass_after_og_image_removed');
        s.app.destroy();
      }
      // 3. foreign no og:image with ld+json=IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashA, 'W4_LDJSON_bypass_foreign_no_og_image');
        s.app.destroy();
      }
      // 4. init foreign no og:image with ld+json=IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        await s.expectBlockedNoProbes(hashA, 'W4_LDJSON_init_foreign_no_keys');
        s.app.destroy();
      }
      // 5. <body> SocialMediaPosting ImageObject
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addJsonLd(
          { '@type': 'SocialMediaPosting', image: { '@type': 'ImageObject', url: imgA } },
          document.body,
        );
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W4_LDJSON_body_SocialMediaPosting_ImageObject');
        s.app.destroy();
      }
      // 6. whitespace og:image="   " + ld+json=IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', '   ');
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W4_LDJSON_empty_ws_og_image');
        s.app.destroy();
      }
    });

    it('F4-OG-02: blocks claimed untainted pin accepting unowned IMG_C from board return or in-place swap', async () => {
      // Board return with foreign og:url=999999 and unowned IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'F4-OG-02 board return unowned imgC');
        s.app.destroy();
      }
      // In-place swap on claimed untainted 111111 (IMG_A -> IMG_C)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgC);
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'F4-OG-02 in-place swap to unowned imgC');

        ogImg.setAttribute('content', imgA);
        await new Promise((resolve) => setTimeout(resolve, 220));
        await remountMain();
        expect(s.visiblePin()).toBe('111111');
        s.app.destroy();
      }
    });

    it('C1-W4-02: restricts samePinConflictPins to valid self-including conflicts and blocks single_prev leaks', async () => {
      // Non-self conflict [111111, 333333] on 222222?conflict=1 must hard-poison 222222
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        const ogUrlC = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImgX = env.addMeta('property', 'og:image', imgD);
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlC.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?conflict=0');
        await flush();
        await s.expectBlockedNoProbes(hashD, 'W4_SPC_abuse_non_self_conflict_A_C');
        ogImgX.remove();
        s.app.destroy();
      }
      // Invalid mixed [222222, /alice/board/] on 222222?conflict=1 must hard-poison 222222
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();

        ogUrlBoard.remove();
        window.history.pushState({}, '', '/pin/222222/?conflict=0');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W4_SPC_abuse_board_mixed_same_pin');
        s.app.destroy();
      }
      // hashchange non-self invalid conflict and cross-pin leak
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        ogImg.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/222222/#comments');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await flush();

        ogUrlBoard.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/#top');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await flush();
        await s.expectBlockedNoProbes(hashD, 'W4_HASHCHANGE_non_self_invalid');

        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/333333/#top');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashB, 'W4_HASHCHANGE_cross_pin_single_prev');
        s.app.destroy();
      }
      // Valid self-including samePinConflictPins recovers on 222222, then 333333 single_prev is blocked
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        const ogUrlC = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImgB = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrlC.remove();
        ogImgB.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/?conflict=0');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashB, 'W4_SPC_steal_via_single_prev');
        s.app.destroy();
      }
    });

    it('F4-OG-01/C1-W4-03/R10-03: blocks single_prev/single_foreign leaks and single-hop 506-tag quarantine overflow', async () => {
      // LEAK_7b: poisoned 222222 -> 333333 (stale og:url=222222, IMG_B)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrlForeign = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/pin/999999/',
        );
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrlForeign.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'LEAK_7b poisoned single_prev');
        s.app.destroy();
      }
      // W4_POISON_B_Board_single_prev_C_steals_IMGB
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrlBoard.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashB, 'W4_POISON_B_Board_single_prev_C_steals_IMGB');
        s.app.destroy();
      }
      // W4_P2_unclaimed_tainted_foreign_C_to_D_leak
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        const ogImg = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'W4_P2_unclaimed_tainted_foreign_C_to_D_leak');
        ogImg.remove();
        s.app.destroy();
      }
      // R10-03: single-hop 506-tag og:image quarantine overflow poisons 333333
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogImg.setAttribute('content', imgC);
        const dummies: HTMLMetaElement[] = [];
        for (let i = 0; i < 505; i += 1) {
          const hex = (0x20000000 + i).toString(16).padStart(32, '0');
          dummies.push(
            env.addMeta('property', 'og:image', `https://i.pinimg.com/736x/20/00/${hex}.jpg`),
          );
        }
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        for (const d of dummies) {
          d.remove();
        }
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'R10-03 single-hop 506-tag quarantine overflow');
        s.app.destroy();
      }
    });

    it('C3-W5-01/R11-01/R3-W5-01: tracks valid ld+json image when winning meta image is invalid or rejected', async () => {
      const invalidMetaUrls = [
        'https://s.pinimg.com/webapp/logo_transparent_144x144.png',
        `https://i.pinimg.com/75x75_RS/ab/cd/${hashC}.jpg`,
        `https://i.pinimg.com/avatars/default_140.png`,
        `https://i.pinimg.com/vwebp/cc/cc/${hashC}.webp`,
        `//i.pinimg.com/736x/cc/cc/${hashC}.jpg`,
        'https://example.com/pixel.png',
        'not-a-url',
        'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
        'javascript:alert(1)',
        'ftp://example.com/placeholder.png',
      ];
      for (const badUrl of invalidMetaUrls) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin(), badUrl).toBe('111111');

        ogImg.setAttribute('content', badUrl);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, `invalid og:image + stale ld+json: ${badUrl}`);
        s.app.destroy();
      }

      // Duplicate-meta trap: first og:image invalid logo, second og:image valid imgB, ld+json=imgA
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg1 = env.addMeta('property', 'og:image', imgA);
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg1.setAttribute('content', 'https://s.pinimg.com/webapp/logo_transparent_144x144.png');
        const ogImg2 = env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W5_LDJSON_FIRST_INVALID_SECOND_VALID_B');
        ogImg2.remove();
        s.app.destroy();
      }

      // og:image:secure_url logo + <body> ld+json=imgA
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgA);
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA }, document.body);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogSec = env.addMeta(
          'property',
          'og:image:secure_url',
          'https://s.pinimg.com/webapp/logo_transparent_144x144.png',
        );
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'og:image:secure_url logo + body ld+json=imgA');
        ogSec.remove();
        s.app.destroy();
      }

      // http:// og:image=imgB + https:// twitter:image=logo + ld+json=imgA
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', `http://i.pinimg.com/736x/bb/bb/${hashB}.jpg`);
        const twImg = env.addMeta(
          'name',
          'twitter:image',
          'https://s.pinimg.com/webapp/logo_transparent_144x144.png',
        );
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W5_LDJSON_HTTP_OG_HTTPS_TW_LOGO_STEALS_CLAIMED_A');
        twImg.remove();
        s.app.destroy();
      }

      // Legit: 111111(logo + ld=imgA) -> 222222(logo + ld=imgB) both work (logo is not claimed)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta(
          'property',
          'og:image',
          'https://s.pinimg.com/webapp/logo_transparent_144x144.png',
        );
        const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgA });
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ldScript.textContent = JSON.stringify({ '@type': 'SocialMediaPosting', image: imgB });
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        s.app.destroy();
      }
    });

    it('F5-OG-01: quarantines unowned single_prev keys across intermediate non-pin routes', async () => {
      // HYP_F3: claimed+tainted A -> Board(IMG_C, stale og:url=A) -> B -> og:url=B + remountMain()
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'HYP_F3_A_Board_IMGC_then_B_og_A_IMGC');
        s.app.destroy();
      }

      // HYP_B2: same without remountMain()
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'HYP_B2_claimed_tainted_A_Board_IMGC_no_remount');
        s.app.destroy();
      }

      // HYP_A1: claimed+untainted A -> Board(999999, IMG_C) -> B(stale og:url=A, IMG_C) -> og:url=B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'HYP_A1_claimed_untainted_A_Board_999_IMGC');
        s.app.destroy();
      }

      // HYP_A2: unclaimed+untainted A -> Board(999999, IMG_C) -> B(stale og:url=A, IMG_C) -> og:url=B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'HYP_A2_unclaimed_untainted_A_Board_999_IMGC');
        s.app.destroy();
      }
    });

    it('C3-W5-02: blocks swapped unowned og:image after deleting og:url on a claimed initial pin', async () => {
      const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
      const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImg = env.addMeta('property', 'og:image', imgA);
      const s = env.start();
      expect(s.visiblePin()).toBe('111111');

      ogUrl.remove();
      ogImg.setAttribute('content', imgB);
      await remountMain();
      await s.expectBlockedNoProbes(hashB, 'W5_INIT_CLAIMED_THEN_DELETE_OG_URL_SWAP_IMG_B');
      s.app.destroy();
    });

    it('R11-03: escalates samePinConflictPins to poisonedRoutePins on invalid mixed board conflict', async () => {
      const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
      const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImg = env.addMeta('property', 'og:image', imgA);
      const s = env.start();
      expect(s.visiblePin()).toBe('111111');

      // Enter /pin/222222/ unclaimed so ?conflict=1 enters samePinConflictPins (not claimedPins).
      ogImg.remove();
      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      window.history.pushState({}, '', '/pin/222222/');
      await flush();
      expect(s.visiblePin()).toBeNull();

      const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
      const ogImgC = env.addMeta('property', 'og:image', imgC);
      window.history.pushState({}, '', '/pin/222222/?conflict=1');
      await flush();
      expect(s.visiblePin()).toBeNull();

      ogUrl2.setAttribute('content', 'https://www.pinterest.com/alice/board/');
      window.history.pushState({}, '', '/pin/222222/?conflict=2');
      await flush();
      expect(s.visiblePin()).toBeNull();

      ogUrl2.remove();
      window.history.pushState({}, '', '/pin/222222/?conflict=0');
      await flush();
      await s.expectBlockedNoProbes(hashC, 'EDGE3_SPC_then_invalid_board_conflict_then_recover');
      ogImgC.remove();
      s.app.destroy();
    });

    it('F6-OG-01: propagates prevWasTainted into single_prev and taints claimed pins re-entered with untrusted head', async () => {
      // W6_LEAK_1: A -> Board -> IMG_C -> A(rejected) -> B(stale og:url=A, IMG_C) -> og:url=B + remountMain()
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        await s.expectBlockedNoProbes(hashC, 'W6_LEAK_1_A_Board_IMGC_A_ret_B_remount');
        s.app.destroy();
      }

      // W6_LEAK_2: same flow without remountMain()
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_LEAK_2_A_Board_IMGC_A_ret_B_no_remount');
        s.app.destroy();
      }

      // W6_LEAK_3: A -> B -> A(tainted, IMG_C) -> C(no board, no remount)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_LEAK_3_A_B_A_tainted_IMGC_then_C');
        s.app.destroy();
      }

      // W6_LEAK_4: A -> Board(999999, IMG_C) -> A(og:url=A, IMG_C) -> B(stale og:url=A, IMG_C)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_LEAK_4_A_Board_999_IMGC_A_ret_B');
        s.app.destroy();
      }

      // W6_LEAK_5: A -> Board -> IMG_C -> popstate back to A -> B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogImg.setAttribute('content', imgC);
        winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/111111/');
        window.dispatchEvent(new Event('popstate'));
        await flush();
        expect(s.visiblePin()).toBeNull();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_LEAK_5_A_Board_IMGC_popstate_A_ret_B');
        s.app.destroy();
      }

      // W6_CONTROL: clean return to A with IMG_A clears taint so DIST_9d still works on A -> B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        expect(s.visiblePin()).toBe('222222');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    });

    it('C5-W6-01: enforces single_foreign, single_prev, and 506-tag overflow guards on samePinConflictPins', async () => {
      const enterSpc222222 = async (
        env: ReturnType<typeof makeSpyApp>,
        visiblePin: () => string | null,
        ogUrl: HTMLMetaElement,
        ogImg: HTMLMetaElement,
      ) => {
        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(visiblePin()).toBeNull();

        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        expect(visiblePin()).toBeNull();
        return ogUrl2;
      };

      // 1. SPC + pushState single_foreign (333333, IMG_C)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?attack=1');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_NEW_SPC_then_single_foreign_333_IMGC_push');
        s.app.destroy();
      }

      // 2. SPC + hashchange single_foreign (333333, IMG_C)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/222222/?conflict=1#attack');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_NEW_SPC_then_single_foreign_333_IMGC_hash');
        s.app.destroy();
      }

      // 3. SPC + Board hop + single_foreign (333333, IMG_C)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_NEW_SPC_then_Board_then_single_foreign_333_IMGC');
        s.app.destroy();
      }

      // 4. SPC + single_prev referencing poisoned 111111 with unowned IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBeNull();
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?attack=1');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_NEW_SPC_then_single_prev_poisoned_111_IMGC');
        s.app.destroy();
      }

      // 5. SPC + single_foreign referencing claimed 333333 with unowned IMG_D
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/333333/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        expect(s.visiblePin()).toBe('333333');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBe('111111');
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgD);
        window.history.pushState({}, '', '/pin/222222/?attack=1');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(
          hashD,
          'W6_NEW_SPC_then_single_foreign_claimed_333_unowned_IMGD',
        );
        s.app.destroy();
      }

      // 6. SPC + 506-tag single_foreign (claimed+tainted 333333)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/333333/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        expect(s.visiblePin()).toBe('333333');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBe('111111');
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        const extraMetas: HTMLMetaElement[] = [];
        for (let i = 0; i < 505; i += 1) {
          const hex = i.toString(16).padStart(32, '0');
          extraMetas.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        env.addMeta('property', 'og:image', imgD);
        window.history.pushState({}, '', '/pin/222222/?attack=1');
        await flush();
        for (const m of extraMetas) {
          m.remove();
        }
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashD, 'W6_NEW_SPC_then_506_single_foreign_333');
        s.app.destroy();
      }

      // 7. SPC + single_foreign with logo + ld+json=IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta(
          'property',
          'og:image',
          'https://s.pinimg.com/webapp/logo_transparent_144x144.png',
        );
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC });
        window.history.pushState({}, '', '/pin/222222/?attack=1');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W6_NEW_SPC_then_single_foreign_logo_ldC');
        s.app.destroy();
      }

      // C1-08 recovery control: SPC pin still recovers cleanly once duplicate og:url is removed
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrl2 = await enterSpc222222(env, s.visiblePin, ogUrl, ogImg);

        ogUrl2.remove();
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/222222/?conflict=0');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        s.app.destroy();
      }
    });

    it('C1-W7-01: taints claimed pins on same-pin route events with untrusted head while keeping recovery and clean DIST_9d working', async () => {
      const dispatchSamePin = (
        kind: 'pushState' | 'replaceState' | 'popstate' | 'hashchange',
        suffix: string,
      ) => {
        const nextUrl = `https://www.pinterest.com/pin/111111/${suffix}`;
        if (kind === 'pushState') {
          window.history.pushState({}, '', `/pin/111111/${suffix}`);
        } else if (kind === 'replaceState') {
          window.history.replaceState({}, '', `/pin/111111/${suffix}`);
        } else if (kind === 'popstate') {
          winWithHappy.happyDOM?.setURL(nextUrl);
          window.dispatchEvent(new Event('popstate'));
        } else {
          winWithHappy.happyDOM?.setURL(nextUrl);
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        }
      };

      const finishToBAndExpectBlocked = async (
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        ogUrl: HTMLMetaElement,
        hash: string,
        label: string,
      ) => {
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hash, label);
      };

      const cases: Array<{
        name: string;
        nav: 'pushState' | 'replaceState' | 'popstate' | 'hashchange';
        suffix: string;
        expectedHash: string;
        setupReal333?: boolean;
        mutate: (
          env: ReturnType<typeof makeSpyApp>,
          ogUrl: HTMLMetaElement,
          ogImg: HTMLMetaElement,
        ) => { cleanup?: () => void; cleanupAfter?: () => void; setRestoreImg?: () => void };
      }> = [
        {
          name: 'push_999',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (_env, ogUrl, ogImg) => {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
            ogImg.setAttribute('content', imgC);
            return {};
          },
        },
        {
          name: 'push_mixed_A_999',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (env, _ogUrl, ogImg) => {
            const extra = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/999999/',
            );
            ogImg.setAttribute('content', imgC);
            return { cleanup: () => extra.remove() };
          },
        },
        {
          name: 'push_mixed_A_B',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (env, _ogUrl, ogImg) => {
            const extra = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/222222/',
            );
            ogImg.setAttribute('content', imgC);
            return { cleanup: () => extra.remove() };
          },
        },
        {
          name: 'push_invalid_A_board',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (env, _ogUrl, ogImg) => {
            const extra = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/alice/board/',
            );
            ogImg.setAttribute('content', imgC);
            return { cleanup: () => extra.remove() };
          },
        },
        {
          name: 'push_empty_ogurl',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (_env, ogUrl, ogImg) => {
            ogUrl.setAttribute('content', '');
            ogImg.setAttribute('content', imgC);
            return {};
          },
        },
        {
          name: 'push_506_999',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashD,
          mutate: (env, ogUrl, ogImg) => {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
            ogImg.setAttribute('content', imgD);
            const extras: HTMLMetaElement[] = [];
            for (let i = 0; i < 505; i += 1) {
              const hex = i.toString(16).padStart(32, '0');
              extras.push(
                env.addMeta(
                  'property',
                  'og:image',
                  `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
                ),
              );
            }
            return {
              cleanup: () => {
                for (const m of extras) {
                  m.remove();
                }
              },
            };
          },
        },
        {
          name: 'push_logo_ldC_999',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (env, ogUrl, ogImg) => {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
            ogImg.setAttribute(
              'content',
              'https://s.pinimg.com/webapp/logo_transparent_144x144.png',
            );
            const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC });
            return { cleanupAfter: () => ld.remove() };
          },
        },
        {
          name: 'push_real_claimed333_unownedD',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashD,
          setupReal333: true,
          mutate: (_env, ogUrl, ogImg) => {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            ogImg.setAttribute('content', imgD);
            return {};
          },
        },
        {
          name: 'replaceState_999',
          nav: 'replaceState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (_env, ogUrl, ogImg) => {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
            ogImg.setAttribute('content', imgC);
            return {};
          },
        },
        {
          name: 'popstate_mixed_A_999',
          nav: 'popstate',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (env, _ogUrl, ogImg) => {
            const extra = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/999999/',
            );
            ogImg.setAttribute('content', imgC);
            return { cleanup: () => extra.remove() };
          },
        },
        {
          name: 'hashchange_999',
          nav: 'hashchange',
          suffix: '#x1',
          expectedHash: hashC,
          mutate: (_env, ogUrl, ogImg) => {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
            ogImg.setAttribute('content', imgC);
            return {};
          },
        },
        {
          name: 'push_self_only_unowned_IMGC',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (_env, _ogUrl, ogImg) => {
            ogImg.setAttribute('content', imgC);
            return {};
          },
        },
        {
          name: 'push_self_only_empty_image_then_swap_IMGC',
          nav: 'pushState',
          suffix: '?x=1',
          expectedHash: hashC,
          mutate: (env, _ogUrl, ogImg) => {
            ogImg.remove();
            return {
              setRestoreImg: () => {
                env.addMeta('property', 'og:image', imgC);
              },
            };
          },
        },
      ];

      for (const tc of cases) {
        const startUrl = tc.setupReal333
          ? 'https://www.pinterest.com/pin/333333/'
          : 'https://www.pinterest.com/pin/111111/';
        const env = makeSpyApp(startUrl);
        const ogUrl = env.addMeta('property', 'og:url', startUrl);
        const ogImg = env.addMeta('property', 'og:image', tc.setupReal333 ? imgE : imgA);
        const s = env.start();
        if (tc.setupReal333) {
          expect(s.visiblePin(), `${tc.name} claim 333333`).toBe('333333');
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          ogImg.setAttribute('content', imgA);
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
        }
        expect(s.visiblePin(), `${tc.name} claim 111111`).toBe('111111');

        const { cleanup, cleanupAfter, setRestoreImg } = tc.mutate(env, ogUrl, ogImg);
        dispatchSamePin(tc.nav, tc.suffix);
        await flush();
        expect(s.visiblePin(), `${tc.name} bad reload hidden`).toBeNull();

        cleanup?.();
        setRestoreImg?.();
        await finishToBAndExpectBlocked(s, ogUrl, tc.expectedHash, `C1-W7-01 ${tc.name}`);
        cleanupAfter?.();
        s.app.destroy();
      }

      // Positive recovery control (3C_LEGIT_recovery_A_IMGA): restoring og:url=A and owned IMG_A untaints A.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/111111/?x=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/?x=2');
        await flush();
        expect(s.visiblePin()).toBe('111111');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashA))).toBe(true);
        s.app.destroy();
      }

      // Positive DIST_9d sanity: clean same-pin reload keeps A untainted so A -> B still works.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/111111/?clean=1');
        await flush();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        expect(s.visiblePin()).toBe('222222');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    });

    it('A2-W8-01: taints claimed incoming pin even when outgoing pin just claimed head images, preserves controls, and caps settleOutgoingPin claims at 500', async () => {
      const navigateTo = (kind: 'pushState' | 'popstate' | 'replaceState', path: string) => {
        if (kind === 'pushState') {
          window.history.pushState({}, '', path);
        } else if (kind === 'replaceState') {
          window.history.replaceState({}, '', path);
        } else {
          winWithHappy.happyDOM?.setURL(`https://www.pinterest.com${path}`);
          window.dispatchEvent(new Event('popstate'));
        }
      };

      const leakCases: Array<{
        name: string;
        nav: 'pushState' | 'popstate' | 'replaceState';
        remount?: boolean;
      }> = [
        { name: 'A2_W8_01_LEAK_push', nav: 'pushState' },
        { name: 'A2_W8_01_LEAK_popstate', nav: 'popstate' },
        { name: 'A2_W8_01_LEAK_replaceState', nav: 'replaceState' },
        { name: 'A2_W8_01_LEAK_remount', nav: 'pushState', remount: true },
      ];

      for (const tc of leakCases) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin(), `${tc.name} claim B`).toBe('222222');

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        if (tc.remount) {
          await remountMain();
        }

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        navigateTo(tc.nav, '/pin/222222/?ret=1');
        await flush();
        if (tc.remount) {
          await remountMain();
        }
        expect(s.visiblePin(), `${tc.name} B hidden on stale arrival`).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImgC.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashD, tc.name);
        s.app.destroy();
      }

      // Control: unclaimed B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?ret=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImgC.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashD, 'A2_W8_01_CTRL_unclaimed_B');
        s.app.destroy();
      }

      // Control: A already preclaimed IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/111111/?a=2');
        await flush();

        window.history.pushState({}, '', '/pin/222222/?ret=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashD, 'A2_W8_01_CTRL_A_preclaimed_IMGC');
        s.app.destroy();
      }

      // Control: A sends IMG_B already owned by B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBe('222222');

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();

        const ogImgB = env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/222222/?ret=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImgB.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashD, 'A2_W8_01_CTRL_A_sends_IMGB_owned_by_B');
        s.app.destroy();
      }

      // Positive control: B recovers legitimately with og:url=B and owned IMG_B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/111111/?a=2');
        await flush();
        window.history.pushState({}, '', '/pin/222222/?ret=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/?rec=1');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }

      // Hardening: leaving unclaimed A to a non-pin route with 501 unowned tags cannot evict B's IMG_B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBe('222222');

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();

        const extraMetas: HTMLMetaElement[] = [];
        for (let i = 0; i < 501; i += 1) {
          const hex = i.toString(16).padStart(32, '0');
          extraMetas.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        for (const m of extraMetas) {
          m.remove();
        }

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'INFO_settleOutgoingPin_501_evicts_B_IMG_B');
        s.app.destroy();
      }
    });

    it('ADV-H3: quarantines unowned og:image on direct single_prev transition when claimed prev pin remains in head while preserving DIST_9d', async () => {
      // Case 1: Claim 111111(IMG_A), mutate head to [IMG_A, IMG_C], click Save on 111111 (rejected),
      // then direct pushState('/pin/222222/') -> drop IMG_A & flip og:url=222222 -> IMG_C blocked.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC))).toEqual([]);

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'ADV_H3_clickA_then_direct_push_B');
        ogImgC.remove();
        s.app.destroy();
      }

      // Case 2: Same mixed [IMG_A, IMG_C] direct transition WITHOUT clicking Save on 111111.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'ADV_H3_no_click_direct_push_B');
        ogImgC.remove();
        s.app.destroy();
      }

      // Case 3: DIST_9d sanity control — full replacement [IMG_B] (zero keys owned by 111111)
      // on direct pushState('/pin/222222/') still allows 222222 to legitimately save IMG_B.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        expect(s.visiblePin()).toBe('222222');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    });

    it('REV-G6-01/AUDIT_B1/ADV-H4: quarantines unowned sibling paired with foreign-owned key on direct single_prev transition and poisons on 501-tag overflow', async () => {
      const navigateTo = (kind: 'pushState' | 'replaceState' | 'popstate', path: string) => {
        if (kind === 'pushState') {
          window.history.pushState({}, '', path);
        } else if (kind === 'replaceState') {
          window.history.replaceState({}, '', path);
        } else {
          winWithHappy.happyDOM?.setURL(`https://www.pinterest.com${path}`);
          window.dispatchEvent(new Event('popstate'));
        }
      };

      const scenarios: Array<{ nav: 'pushState' | 'replaceState' | 'popstate'; clickA: boolean }> =
        [
          { nav: 'pushState', clickA: false },
          { nav: 'pushState', clickA: true },
          { nav: 'replaceState', clickA: false },
          { nav: 'popstate', clickA: false },
        ];

      for (const tc of scenarios) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin(), `${tc.nav} claim 222222`).toBe('222222');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin(), `${tc.nav} claim 111111`).toBe('111111');

        ogImg.setAttribute('content', imgB);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (tc.clickA) {
          const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
            .shadowRoot as ShadowRoot;
          (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(env.probedUrls.filter((u) => u.includes(hashB) || u.includes(hashC))).toEqual([]);
        }

        navigateTo(tc.nav, '/pin/333333/');
        await flush();
        expect(s.visiblePin(), `${tc.nav} 333333 hidden`).toBeNull();

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, `AUDIT_B1_${tc.nav}_click${tc.clickA}`);
        ogImgC.remove();
        s.app.destroy();
      }

      // 501 mixed [IMG_B (owned by 222222), 500 unowned] poisons 333333 even after switching to fresh IMG_D
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBe('222222');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        const extras: HTMLMetaElement[] = [];
        for (let i = 0; i < 500; i += 1) {
          const hex = (0x9000 + i).toString(16).padStart(32, '0');
          extras.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        for (const m of extras) {
          m.remove();
        }
        ogImg.setAttribute('content', imgD);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashD, 'ADV_H4_501_foreign_plus_500_unowned_poisons_333');
        s.app.destroy();
      }
    });

    it('AUDIT_B3/ADV-H5: quarantines unowned sibling paired with already-quarantined key on direct single_prev transition', async () => {
      const hashQ = '77777777777777777777777777777777';
      const imgQ = `https://i.pinimg.com/736x/77/77/${hashQ}.jpg`;
      const navigateTo = (kind: 'pushState' | 'replaceState' | 'popstate', path: string) => {
        if (kind === 'pushState') {
          window.history.pushState({}, '', path);
        } else if (kind === 'replaceState') {
          window.history.replaceState({}, '', path);
        } else {
          winWithHappy.happyDOM?.setURL(`https://www.pinterest.com${path}`);
          window.dispatchEvent(new Event('popstate'));
        }
      };

      for (const nav of ['pushState', 'replaceState', 'popstate'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        // Quarantine IMG_Q via mixed [IMG_A, IMG_Q] departure from claimed 111111
        const ogImgQ = env.addMeta('property', 'og:image', imgQ);
        window.history.pushState({}, '', '/pin/555555/');
        await flush();
        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/555555/');
        window.history.pushState({}, '', '/pin/555555/?q=1');
        await flush();
        await s.expectBlockedNoProbes(hashQ, `AUDIT_B3_${nav}_q_quarantined`);

        // Visit claimed 444444(IMG_D), mutate head to [IMG_Q, IMG_C], direct nav to 333333
        ogImgQ.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        const ogImgD = env.addMeta('property', 'og:image', imgD);
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        expect(s.visiblePin()).toBe('444444');

        ogImgD.setAttribute('content', imgQ);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        navigateTo(nav, '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgD.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, `AUDIT_B3_${nav}`);
        ogImgC.remove();
        s.app.destroy();
      }
    });

    it('REV-G6-02: caps single-hop claim count at MAX_OG_TRACK_ENTRIES in evaluateIncomingPin and initialPinId', async () => {
      // Case 1: DIST_9d with 501 unowned og:image tags poisons 222222 without evicting 111111 -> IMG_A
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.remove();
        const extras: HTMLMetaElement[] = [];
        for (let i = 0; i < 501; i += 1) {
          const hex = (0xf000 + i).toString(16).padStart(32, '0');
          extras.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        for (const m of extras) {
          m.remove();
        }
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/555555/');
        env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/555555/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'REV_G6_02_DIST_9d_501_never_evicts_A');
        s.app.destroy();
      }

      // Case 2: Cold load initialPinId with 501 unowned og:image tags poisons initialPinId
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        for (let i = 0; i < 501; i += 1) {
          const hex = (0xe000 + i).toString(16).padStart(32, '0');
          env.addMeta(
            'property',
            'og:image',
            `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
          );
        }
        const s = env.start();
        expect(s.visiblePin()).toBeNull();
        s.app.destroy();
      }
    });

    it('W10-C1-01: tracks all metadata channels across direct, samepin, via_board, single_foreign tainted 333333, and logo order', async () => {
      const secondaryMutators: Array<{
        name: string;
        add: (env: ReturnType<typeof makeSpyApp>) => () => void;
      }> = [
        {
          name: 'twitter_https',
          add: (env) => {
            const el = env.addMeta('name', 'twitter:image', imgC);
            return () => el.remove();
          },
        },
        {
          name: 'http_og',
          add: (env) => {
            const el = env.addMeta(
              'property',
              'og:image',
              `http://i.pinimg.com/736x/cc/cc/${hashC}.jpg`,
            );
            return () => el.remove();
          },
        },
        {
          name: 'head_ldjson',
          add: (env) => {
            const el = env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC }, document.head);
            return () => el.remove();
          },
        },
        {
          name: 'body_ldjson_array',
          add: (env) => {
            const el = env.addJsonLd(
              { '@type': 'SocialMediaPosting', image: [imgA, imgC] },
              document.body,
            );
            return () => el.remove();
          },
        },
        {
          name: 'logo_second_plus_ldjson',
          add: (env) => {
            const logo = env.addMeta(
              'property',
              'og:image',
              'https://s.pinimg.com/webapp/logo_transparent_144x144.png',
            );
            const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC }, document.body);
            return () => {
              logo.remove();
              ld.remove();
            };
          },
        },
      ];

      for (const ch of secondaryMutators) {
        for (const mode of ['direct', 'samepin', 'via_board'] as const) {
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin(), `${ch.name}_${mode} claim 111111`).toBe('111111');

          const removeSecondary = ch.add(env);
          const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
            .shadowRoot as ShadowRoot;
          (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(
            env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC)),
            `${ch.name}_${mode} click on 111111 rejected`,
          ).toEqual([]);

          if (mode === 'samepin') {
            window.history.pushState({}, '', '/pin/111111/?x=1');
            await flush();
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
          } else if (mode === 'via_board') {
            window.history.pushState({}, '', '/alice/board/');
            await flush();
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
          } else {
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
          }

          ogImgA.remove();
          removeSecondary();
          env.addMeta('property', 'og:image', imgC);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/?r=1');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W10_C1_01_${ch.name}_${mode}`);
          s.app.destroy();
        }

        // E3b/E8b: claimed+tainted single_foreign 333333(IMG_E) + secondary IMG_C
        {
          const env = makeSpyApp('https://www.pinterest.com/pin/333333/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
          const ogImgE = env.addMeta('property', 'og:image', imgE);
          const s = env.start();
          expect(s.visiblePin()).toBe('333333');

          // Depart to board to taint claimed 333333
          window.history.pushState({}, '', '/alice/board/');
          await flush();

          const removeSecondary = ch.add(env);
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          ogImgE.remove();
          removeSecondary();
          env.addMeta('property', 'og:image', imgC);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/?r=1');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W10_C1_01_single_foreign_tainted_333_${ch.name}`);
          s.app.destroy();
        }
      }
    });

    it('W10-C1-02: quarantines unowned siblings on empty_url and pure_non_pin heads carrying blocked keys while preserving E7', async () => {
      const variants: Array<{
        name: string;
        clearUrl: (ogUrl: HTMLMetaElement) => void;
        samePin?: boolean;
        foreignClaimed?: boolean;
      }> = [
        { name: 'empty_ogurl', clearUrl: (el) => el.setAttribute('content', '') },
        { name: 'missing_ogurl', clearUrl: (el) => el.remove() },
        {
          name: 'board_ogurl',
          clearUrl: (el) => el.setAttribute('content', 'https://www.pinterest.com/alice/board/'),
        },
        {
          name: 'samepin_empty_ogurl',
          clearUrl: (el) => el.setAttribute('content', ''),
          samePin: true,
        },
        {
          name: 'foreign_claimed_empty_ogurl',
          clearUrl: (el) => el.setAttribute('content', ''),
          foreignClaimed: true,
        },
      ];

      for (const v of variants) {
        const startUrl = v.foreignClaimed
          ? 'https://www.pinterest.com/pin/333333/'
          : 'https://www.pinterest.com/pin/111111/';
        const env = makeSpyApp(startUrl);
        const ogUrl = env.addMeta('property', 'og:url', startUrl);
        const ogImg = env.addMeta('property', 'og:image', v.foreignClaimed ? imgE : imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe(v.foreignClaimed ? '333333' : '111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        v.clearUrl(ogUrl);
        if (v.samePin) {
          window.history.pushState({}, '', '/pin/111111/?x=1');
          await flush();
        }
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogImg.remove();
        if (!ogUrl.isConnected) {
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        } else {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        }
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W10_C1_02_${v.name}`);
        ogImgC.remove();
        s.app.destroy();
      }

      // E7 positive control: full clean replacement [IMG_B] with empty og:url still saves IMG_B
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    });

    it('W10-C1-03: quarantines unowned siblings on board departure and same-pin taint before clean board wipe', async () => {
      const boardCases: Array<{ name: string; ogUrlValue: string; foreignClaimed?: boolean }> = [
        { name: 'via_board_ogurl_111', ogUrlValue: 'https://www.pinterest.com/pin/111111/' },
        { name: 'via_board_ogurl_empty', ogUrlValue: '' },
        {
          name: 'via_board_ogurl_foreign_333',
          ogUrlValue: 'https://www.pinterest.com/pin/333333/',
          foreignClaimed: true,
        },
      ];

      for (const tc of boardCases) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        if (tc.foreignClaimed) {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          ogImg.setAttribute('content', imgE);
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          expect(s.visiblePin()).toBe('333333');
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          ogImg.setAttribute('content', imgA);
          window.history.pushState({}, '', '/pin/111111/?ret=1');
          await flush();
          ogImg.setAttribute('content', imgE);
        }

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', tc.ogUrlValue);
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W10_C1_03_${tc.name}`);
        ogImgC.remove();
        s.app.destroy();
      }

      // Same-pin mixed [IMG_A, IMG_C] -> clean board wipe -> 222222([IMG_C])
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?x=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        ogImgC.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W10_C1_03_samepin_then_clean_board');
        s.app.destroy();
      }
    });

    it('W11-A-01 (PROBE_4/PROBE_10): flushes pendingSamePinQuarantine when transitioning onto claimed, poisoned, or samePinConflict destinations', async () => {
      // A1: claimed 222222
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBe('222222');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?x=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W11_A_01_claimed_222_then_333');
        ogImgC.remove();
        s.app.destroy();
      }

      // A2: poisoned 222222
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        const ogImg = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?x=1');
        await flush();

        ogImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W11_A_01_poisoned_222_then_333');
        ogImgC.remove();
        s.app.destroy();
      }

      // A3: samePinConflict 222222 blocked directly AND on 333333
      {
        const env2 = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const u1 = env2.addMeta('property', 'og:url', '');
        const s2 = env2.start();
        const u2 = env2.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        u1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        u2.remove();
        expect(s2.visiblePin()).toBeNull();

        u1.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        const imgAEl = env2.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s2.visiblePin()).toBe('111111');

        const imgCEl = env2.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?x=1');
        await flush();

        imgAEl.remove();
        u1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s2.expectBlockedNoProbes(hashC, 'W11_A_01_samePinConflict_222_direct');

        u1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s2.expectBlockedNoProbes(hashC, 'W11_A_01_samePinConflict_222_then_333');
        imgCEl.remove();
        s2.app.destroy();
      }

      // A4: tainted && !claimed 222222 destination
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        expect(s.visiblePin()).toBeNull();

        // Depart 222222 to /alice/board/ while og:url still names it and before claiming any image -> tainted && !claimed.
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?x=1');
        await flush();

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W11_A_01_tainted_unclaimed_222_direct');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W11_A_01_tainted_unclaimed_222_then_333');
        ogImgC.remove();
        s.app.destroy();
      }
    });

    it('R4-01 split-brain (PROBE_1_R4_01_PACED/PROBE_11/PROBE_2): keeps UI visibility and Save probes consistent and blocks secondary baseline promotion', async () => {
      // PROBE_1_R4_01_PACED: pushState before mutating og:url/og:image
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        env.addMeta('name', 'twitter:image', imgD);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/222222/');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        await flush();
        expect(s.visiblePin()).toBe('222222');

        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        await remountMain();
        expect(s.visiblePin()).toBe('222222');
        s.app.destroy();
      }

      // PROBE_11: via /alice/board/ with shared twitter:image logo URL
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        env.addMeta('name', 'twitter:image', imgD);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/alice/board/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }

      // Secondary baseline key imgD must NOT be promoted to primary og:image on 222222 (direct or via board)
      for (const viaBoard of [false, true]) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const twImg = env.addMeta('name', 'twitter:image', imgD);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        if (viaBoard) {
          window.history.pushState({}, '', '/alice/board/');
          await flush();
        }
        twImg.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashD, `secondary_baseline_no_promote_board_${viaBoard}`);
        s.app.destroy();
      }

      // PROBE_2: unclaimed pin carrying a quarantined secondary key fails closed immediately before claiming
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgD = env.addMeta('property', 'og:image', imgD);
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        ogImg.remove();
        ogImgD.remove();
        env.addMeta('property', 'og:image', imgB);
        env.addMeta('name', 'twitter:image', imgD);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'PROBE_2_unclaimed_quarantined_secondary');
        expect(env.probedUrls.filter((u) => u.includes(hashD))).toEqual([]);
        s.app.destroy();
      }
    });

    it('W11-A-02 (PROBE_3b): ignores non-priority dummy JSON-LD nodes while discovering SocialMediaPosting images and failing closed at 501 unique URLs', async () => {
      // 1,000 dummy Thing nodes followed by SocialMediaPosting(imgA) and SocialMediaPosting(imgC)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const graph: Array<Record<string, unknown>> = [];
        for (let i = 0; i < 1000; i += 1) {
          graph.push({ '@type': 'Thing', name: `d${i}` });
        }
        graph.push({ '@type': 'SocialMediaPosting', image: imgA });
        graph.push({ '@type': 'SocialMediaPosting', image: imgC });
        const ldScript = env.addJsonLd({ '@context': 'https://schema.org', '@graph': graph });

        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC))).toEqual([]);

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogImgA.remove();
        ldScript.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W11_A_02_1000_dummy_nodes_two_postings');
        s.app.destroy();
      }

      // 501 unique valid JSON-LD image URLs fail closed without evicting 111111 -> imgA
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const urls: string[] = [];
        for (let i = 0; i < 501; i += 1) {
          const hex = (0x81000 + i).toString(16).padStart(32, '0');
          urls.push(`https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`);
        }
        const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: urls });
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ldScript.remove();
        ogImgA.setAttribute('content', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W11_A_02_501_unique_ldjson_retains_A');

        ogImgA.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/?r=2');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'W11_A_02_501_unique_ldjson_poisons_222_fresh_B');
        s.app.destroy();
      }

      // MAX_LD_VISITED (50,000) overflow fails closed without leaking fresh imgB on 222222
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const hugeGraph: Array<Record<string, unknown>> = new Array(50050)
          .fill(null)
          .map(() => ({ '@type': 'Thing' }));
        const ldScript = env.addJsonLd({ '@context': 'https://schema.org', '@graph': hugeGraph });
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImgA.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'W11_A_02_50050_visited_overflow_blocks_222');

        ldScript.remove();
        window.history.pushState({}, '', '/pin/222222/?after=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'W11_A_02_50050_visited_overflow_poisons_222');
        s.app.destroy();
      }
    });

    it('W11-A-03 (PROBE_5): retains and quarantines overflowing pendingSamePinQuarantine keys across 1-hop 499+2 and 2-hop 300+250 without evicting owned IMG_A', async () => {
      const makeUrl = (hex: string) =>
        `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`;

      // 1-hop 499 extra (+ imgA = 500 allKeys) + 2 (#499, #500) to genuinely hit bucket.size >= 500
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const hop1: HTMLMetaElement[] = [];
        for (let i = 0; i < 499; i += 1) {
          const hex = (0x91000 + i).toString(16).padStart(32, '0');
          hop1.push(env.addMeta('property', 'og:image', makeUrl(hex)));
        }
        window.history.pushState({}, '', '/pin/111111/?h=1');
        await flush();
        for (const el of hop1) {
          el.remove();
        }
        const hex500 = (0x91000 + 499).toString(16).padStart(32, '0');
        const hex501 = (0x91000 + 500).toString(16).padStart(32, '0');
        const el500 = env.addMeta('property', 'og:image', makeUrl(hex500));
        const el501 = env.addMeta('property', 'og:image', makeUrl(hex501));
        window.history.pushState({}, '', '/pin/111111/?h=2');
        await flush();

        ogImgA.remove();
        el500.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hex501, 'PROBE_5_501st_pending_key');

        el501.setAttribute('content', makeUrl(hex500));
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hex500, 'PROBE_5_500th_pending_key');

        el501.setAttribute('content', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'PROBE_5_retains_A');
        s.app.destroy();
      }

      // 2-hop 300 + 250 (W11-A-03)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const hop1: HTMLMetaElement[] = [];
        for (let i = 0; i < 300; i += 1) {
          const hex = (0x92000 + i).toString(16).padStart(32, '0');
          hop1.push(env.addMeta('property', 'og:image', makeUrl(hex)));
        }
        window.history.pushState({}, '', '/pin/111111/?h=1');
        await flush();
        for (const el of hop1) {
          el.remove();
        }
        const hop2: HTMLMetaElement[] = [];
        for (let i = 300; i < 550; i += 1) {
          const hex = (0x92000 + i).toString(16).padStart(32, '0');
          hop2.push(env.addMeta('property', 'og:image', makeUrl(hex)));
        }
        window.history.pushState({}, '', '/pin/111111/?h=2');
        await flush();
        for (const el of hop2) {
          el.remove();
        }
        ogImgA.remove();

        const hex550 = (0x92000 + 549).toString(16).padStart(32, '0');
        const hex501 = (0x92000 + 500).toString(16).padStart(32, '0');
        const el550 = env.addMeta('property', 'og:image', makeUrl(hex550));
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hex550, 'W11_A_03_2hop_550_blocked');

        el550.setAttribute('content', makeUrl(hex501));
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hex501, 'W11_A_03_2hop_501_blocked');

        el550.setAttribute('content', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W11_A_03_2hop_retains_A');
        s.app.destroy();
      }
    });

    it('PROBE_7b: excludes banned webapp logo URLs from normal keys path so subsequent pins sharing the logo remain saveable', async () => {
      const webappLogo = 'https://s.pinimg.com/webapp/logo_transparent_144x144.png';
      const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
      const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
      const ogImg = env.addMeta('property', 'og:image', imgA);
      env.addMeta('property', 'og:image', webappLogo);
      const s = env.start();
      expect(s.visiblePin()).toBe('111111');

      ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
      ogImg.setAttribute('content', imgB);
      window.history.pushState({}, '', '/pin/222222/');
      await flush();
      expect(s.visiblePin()).toBe('222222');

      const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
        .shadowRoot as ShadowRoot;
      (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
      s.app.destroy();
    });

    it('W11-C3-01 & W11-C3-02: quarantines unowned siblings on unclaimed single_foreign and self_only fallthrough while preserving R6-02', async () => {
      const channels: Array<{
        name: string;
        add: (env: ReturnType<typeof makeSpyApp>) => () => void;
      }> = [
        {
          name: 'og_image',
          add: (env) => {
            const el = env.addMeta('property', 'og:image', imgC);
            return () => el.remove();
          },
        },
        {
          name: 'twitter_image',
          add: (env) => {
            const el = env.addMeta('name', 'twitter:image', imgC);
            return () => el.remove();
          },
        },
        {
          name: 'http_og',
          add: (env) => {
            const el = env.addMeta(
              'property',
              'og:image',
              `http://i.pinimg.com/736x/cc/cc/${hashC}.jpg`,
            );
            return () => el.remove();
          },
        },
        {
          name: 'body_ldjson',
          add: (env) => {
            const el = env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC }, document.body);
            return () => el.remove();
          },
        },
      ];

      for (const blockedKind of ['owned_A', 'quarantined_E'] as const) {
        for (const ch of channels) {
          // W11-C3-01: via board -> unclaimed single_foreign 333333 with [blocked, unowned C]
          {
            const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
            const ogUrl = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/111111/',
            );
            const ogImg = env.addMeta('property', 'og:image', imgA);
            const s = env.start();
            expect(s.visiblePin()).toBe('111111');

            if (blockedKind === 'quarantined_E') {
              const eEl = env.addMeta('property', 'og:image', imgE);
              window.history.pushState({}, '', '/pin/444444/');
              await flush();
              eEl.remove();
              ogImg.remove();
              ogUrl.setAttribute('content', '');
              window.history.pushState({}, '', '/alice/board/');
              await flush();
            } else {
              ogImg.remove();
              ogUrl.setAttribute('content', '');
              window.history.pushState({}, '', '/alice/board/');
              await flush();
            }

            const blockedEl = env.addMeta(
              'property',
              'og:image',
              blockedKind === 'owned_A' ? imgA : imgE,
            );
            const rmCh = ch.add(env);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/222222/');
            await flush();

            blockedEl.remove();
            rmCh();
            env.addMeta('property', 'og:image', imgC);
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            await s.expectBlockedNoProbes(hashC, `W11_C3_01_${blockedKind}_${ch.name}`);
            s.app.destroy();
          }

          // W11-C3-02: via board -> unclaimed self_only 333333 with [blocked, unowned C]
          {
            const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
            const ogUrl = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/111111/',
            );
            const ogImg = env.addMeta('property', 'og:image', imgA);
            const s = env.start();
            expect(s.visiblePin()).toBe('111111');

            if (blockedKind === 'quarantined_E') {
              const eEl = env.addMeta('property', 'og:image', imgE);
              window.history.pushState({}, '', '/pin/444444/');
              await flush();
              eEl.remove();
              ogImg.remove();
              ogUrl.setAttribute('content', '');
              window.history.pushState({}, '', '/alice/board/');
              await flush();
            } else {
              ogImg.remove();
              ogUrl.setAttribute('content', '');
              window.history.pushState({}, '', '/alice/board/');
              await flush();
            }

            const blockedEl = env.addMeta(
              'property',
              'og:image',
              blockedKind === 'owned_A' ? imgA : imgE,
            );
            const rmCh = ch.add(env);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            expect(s.visiblePin()).toBeNull();

            blockedEl.remove();
            rmCh();
            env.addMeta('property', 'og:image', imgC);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
            await s.expectBlockedNoProbes(hashC, `W11_C3_02_${blockedKind}_${ch.name}`);
            s.app.destroy();
          }
        }
      }

      // W11-C3-01 boardless samepin on unclaimed 444444
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();

        const aEl = env.addMeta('property', 'og:image', imgA);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/444444/?x=1');
        window.dispatchEvent(new Event('popstate'));
        await flush();

        aEl.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/333333/');
        window.dispatchEvent(new Event('popstate'));
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W11_C3_01_boardless_samepin_tw');
        s.app.destroy();
      }

      // R6-02 via board positive control: secondary owned A + primary unowned C on 333333 succeeds
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        env.addMeta('property', 'og:image', imgC);
        env.addMeta('name', 'twitter:image', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        s.app.destroy();
      }
    });

    it('W12-A-01: isHeadMetaTrusted quarantines unexpected secondary-channel keys on claimed pins, poisons on >500 overflow, and preserves C3-04 primary tier', async () => {
      const clickDetailSave = async () => {
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      };
      const secondaryChannels: Array<{
        name: string;
        add: (env: ReturnType<typeof makeSpyApp>) => () => void;
      }> = [
        {
          name: 'twitter_image',
          add: (env) => {
            const el = env.addMeta('name', 'twitter:image', imgC);
            return () => el.remove();
          },
        },
        {
          name: 'http_og',
          add: (env) => {
            const el = env.addMeta(
              'property',
              'og:image',
              `http://i.pinimg.com/736x/cc/cc/${hashC}.jpg`,
            );
            return () => el.remove();
          },
        },
        {
          name: 'head_ldjson',
          add: (env) => {
            const el = env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC }, document.head);
            return () => el.remove();
          },
        },
        {
          name: 'body_ldjson_upper',
          add: () => {
            const script = document.createElement('script');
            script.setAttribute('type', 'APPLICATION/LD+JSON; charset=utf-8');
            script.textContent = JSON.stringify({
              '@context': 'https://schema.org',
              '@graph': [{ '@type': 'ImageObject', image: { contentUrl: imgC } }],
            });
            document.body.appendChild(script);
            return () => script.remove();
          },
        },
      ];

      for (const ch of secondaryChannels) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const rmCh = ch.add(env);
        await clickDetailSave();
        expect(env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC))).toEqual([]);

        // Clean up both A and C BEFORE pushState('/pin/222222/') so only isHeadMetaTrusted saw C.
        rmCh();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W12_A_01_${ch.name}`);
        s.app.destroy();
      }

      // >500 secondary overflow on claimed 111111 poisons 111111 without evicting imgA.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const extra: HTMLMetaElement[] = [];
        for (let i = 0; i < 501; i += 1) {
          const hex = (0xa1000 + i).toString(16).padStart(32, '0');
          extra.push(
            env.addMeta(
              'name',
              'twitter:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        await clickDetailSave();
        expect(env.probedUrls.filter((u) => u.includes(hashA))).toEqual([]);

        for (const el of extra) {
          el.remove();
        }
        // Clean revisit to 111111 stays poisoned.
        window.history.pushState({}, '', '/pin/111111/?after=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W12_A_01_overflow_poisons_111');

        // Owned imgA remains retained against 222222.
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImgA.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W12_A_01_overflow_retains_A');
        s.app.destroy();
      }

      // C3-04 control: primary og:image sibling on claimed 111111 is NOT quarantined on Save.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await clickDetailSave();
        expect(env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC))).toEqual([]);

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        ogImgC.remove();
        s.app.destroy();
      }
    });

    it('W12-R5-01: async hydration from empty og:url enforces W11-C3-02 and quarantines unowned siblings on unclaimed rejection paths while keeping R6-02', async () => {
      const triggerDetailHydration = async () => {
        const marker = document.createElement('div');
        document.body.appendChild(marker);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 250));
      };

      // Case 1: REDTEAM_ASYNC_HYDRATE_C3_02
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const bEl = env.addMeta('property', 'og:image', imgB);
        const twA = env.addMeta('name', 'twitter:image', imgA);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        await triggerDetailHydration();
        await s.expectBlockedNoProbes(hashB, 'W12_R5_01_async_c3_02_blocks_B');

        bEl.remove();
        twA.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W12_R5_01_async_c3_02_quarantines_C');
        s.app.destroy();
      }

      // Case 2: REDTEAM_ASYNC_HYDRATE_BLOCKED_PRIMARY_LEAVES_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const aEl = env.addMeta('property', 'og:image', imgA);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        await triggerDetailHydration();
        expect(s.visiblePin()).toBeNull();

        aEl.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W12_R5_01_async_blocked_primary_quarantines_C');
        s.app.destroy();
      }

      // Case 3: unclaimed async hydration with quarantined secondary E + unowned B/C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const eEl = env.addMeta('property', 'og:image', imgE);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogImgA.remove();
        eEl.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const bEl = env.addMeta('property', 'og:image', imgB);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        await triggerDetailHydration();
        await s.expectBlockedNoProbes(hashB, 'W12_R5_01_async_quar_sec_blocks_B');

        bEl.remove();
        twE.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W12_R5_01_async_quar_sec_quarantines_C');
        s.app.destroy();
      }

      // Positive control: R6-02 via async hydration (primary unowned B + secondary owned A) succeeds
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:image', imgB);
        env.addMeta('name', 'twitter:image', imgA);
        await triggerDetailHydration();
        expect(s.visiblePin()).toBe('222222');
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    });

    it('W12-R5-02: poisons samePinConflictPins when allMetaKeys exceeds MAX_OG_TRACK_ENTRIES in both isHeadMetaTrusted and evaluateIncomingPin', async () => {
      const make501Urls = () => {
        const urls: string[] = [];
        for (let i = 0; i < 501; i += 1) {
          const hex = (0xb1000 + i).toString(16).padStart(32, '0');
          urls.push(`https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`);
        }
        return urls;
      };

      for (const path of ['isHeadMetaTrusted', 'evaluateIncomingPin'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const u1 = env.addMeta('property', 'og:url', '');
        const s = env.start();

        const u2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        u1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        u2.remove();
        expect(s.visiblePin()).toBeNull();

        const bEl = env.addMeta('property', 'og:image', imgB);
        const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: make501Urls() });
        if (path === 'isHeadMetaTrusted') {
          const marker = document.createElement('div');
          document.body.appendChild(marker);
          await flush();
          await new Promise((resolve) => setTimeout(resolve, 250));
        } else {
          window.history.pushState({}, '', '/pin/222222/?c=2');
          await flush();
        }
        await s.expectBlockedNoProbes(hashB, `W12_R5_02_${path}_overflow`);

        // After removing JSON-LD overflow, 222222 remains poisoned for fresh imgB.
        ldScript.remove();
        bEl.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/?c=3');
        await flush();
        await s.expectBlockedNoProbes(hashB, `W12_R5_02_${path}_remains_poisoned`);
        s.app.destroy();
      }
    });

    it('W12-A-02: fails closed on JSON-LD image arrays deeper than MAX_LD_DEPTH=8 (removeBeforeNav false/true) while discovering depth=8 cleanly', async () => {
      const clickDetailSave = async () => {
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      };
      const deepImgC = [[[[[[[[[[imgC]]]]]]]]]];

      for (const removeBeforeNav of [false, true]) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ldScript = env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: [imgA, deepImgC],
        });
        await clickDetailSave();
        expect(env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC))).toEqual([]);

        if (removeBeforeNav) {
          ogImgA.remove();
          ldScript.remove();
          env.addMeta('property', 'og:image', imgC);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
        } else {
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          ogImgA.remove();
          ldScript.remove();
          env.addMeta('property', 'og:image', imgC);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/?r=1');
          await flush();
        }
        await s.expectBlockedNoProbes(hashC, `W12_A_02_depth9_rm_${removeBeforeNav}`);
        s.app.destroy();
      }

      // Depth=8 boundary (8 nested array levels around imgC): discovered without overflow.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const depth8ImgC = [[[[[[[[imgC]]]]]]]];
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: depth8ImgC });
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        await clickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);

        // Fresh pin 222222 with unrelated imgB still works (no false overflow poison).
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        s.app.destroy();
      }

      // W12b-Fuzz-01: unclaimed self_only overflow (depth>8) quarantines discovered unowned keys.
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const s = env.start();

        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deepImgC });
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        ldScript.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W12b_Fuzz_01_unclaimed_self_only_overflow_C');
        s.app.destroy();
      }
    });

    it('W13-A-01 / W13-C2-01: depth>MAX_LD_DEPTH does not abort sibling <script>, <body> JSON-LD, @graph, or same-node @graph discovery, and hostile array getters do not skip siblings', async () => {
      const clickDetailSave = async () => {
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      };
      const deepNotUrl = [[[[[[[[[['not-a-url']]]]]]]]]];

      // W13_ADV_01: claimed 111111, <script #1> depth-9 must not hide <script #2> IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const s1 = env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: [imgA, deepNotUrl],
        });
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC });
        await clickDetailSave();
        expect(env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC))).toEqual([]);

        s1.remove();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W13_ADV_01_depth9_script1_hides_script2_C');
        s.app.destroy();
      }

      // W13_ADV_01b: claimed 111111, single <script> @graph: [node0(depth9), node1(IMG_C)]
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ldScript = env.addJsonLd({
          '@context': 'https://schema.org',
          '@graph': [
            { '@type': 'SocialMediaPosting', image: [imgA, deepNotUrl] },
            { '@type': 'SocialMediaPosting', image: imgC },
          ],
        });
        await clickDetailSave();
        expect(env.probedUrls.filter((u) => u.includes(hashA) || u.includes(hashC))).toEqual([]);

        ldScript.remove();
        ogImgA.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W13_ADV_01b_depth9_graph0_hides_graph1_C');
        s.app.destroy();
      }

      // W13_ADV_01d: unclaimed self_only, <script #1> depth-9 must not hide <script #2> IMG_C
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const s = env.start();

        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s1 = env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: [imgA, deepNotUrl],
        });
        env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgC });
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        s1.remove();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(
          hashC,
          'W13_ADV_01d_unclaimed_depth9_script1_hides_script2_C',
        );
        s.app.destroy();
      }

      // REPRO_DEPTH9_TRUNC_SIBLING_BODY_LD: <head> depth-9 script followed by <body> JSON-LD IMG_B
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const s = env.start();

        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/100010/');
        const headLd = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deepNotUrl });
        const bodyLd = env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgB }, document.body);
        window.history.pushState({}, '', '/pin/100010/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        headLd.remove();
        bodyLd.remove();
        env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/100011/');
        window.history.pushState({}, '', '/pin/100011/');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'REPRO_DEPTH9_TRUNC_SIBLING_BODY_LD');
        s.app.destroy();
      }

      // Same-node @graph alongside a depth-9 image field
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const s = env.start();

        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ldScript = env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: deepNotUrl,
          '@graph': [{ '@type': 'SocialMediaPosting', image: imgC }],
        });
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ldScript.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W13_ADV_01_same_node_graph_with_depth9_image');
        s.app.destroy();
      }

      // Hostile throwing array-element getters (inside image[] and inside top-level []) must not skip IMG_C or depth-9 siblings
      for (const shape of ['image_array', 'node_array'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const s = env.start();
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const marker = shape === 'image_array' ? '{"__hostile":"image"}' : '{"__hostile":"node"}';
        const ldScript = document.createElement('script');
        ldScript.setAttribute('type', 'application/ld+json');
        ldScript.textContent = marker;
        document.head.appendChild(ldScript);

        const realParse = JSON.parse;
        JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
          if (text === marker) {
            if (shape === 'image_array') {
              const arr: unknown[] = [imgC, deepNotUrl, null];
              Object.defineProperty(arr, 2, {
                enumerable: true,
                get() {
                  throw new Error('hostile image element getter');
                },
              });
              return { '@type': 'SocialMediaPosting', image: arr };
            }
            const nodes: unknown[] = [
              null,
              { '@type': 'SocialMediaPosting', image: [imgC, deepNotUrl] },
            ];
            Object.defineProperty(nodes, 0, {
              enumerable: true,
              get() {
                throw new Error('hostile node element getter');
              },
            });
            return nodes;
          }
          return realParse.call(JSON, text, reviver);
        }) as typeof JSON.parse;
        try {
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
        } finally {
          JSON.parse = realParse;
        }
        expect(s.visiblePin()).toBeNull();

        ldScript.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W13_hostile_getter_${shape}`);
        s.app.destroy();
      }
    });

    it('W13-R1-01: quarantines unowned siblings when secondaryBaselineOnlyKeys IMG_E is promoted to primary og:image across settleOutgoingPin and evaluateIncomingPin', async () => {
      // NEW_SEC_BASELINE_SETTLE_OUTGOING
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        twE.remove();
        const ogImgE = env.addMeta('property', 'og:image', imgE);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        ogImgE.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'NEW_SEC_BASELINE_SETTLE_OUTGOING');
        s.app.destroy();
      }

      // NEW_SEC_BASELINE_MIXED_OR_MALFORMED
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        twE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogUrlExtra = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/pin/999999/',
        );
        const ogImgE = env.addMeta('property', 'og:image', imgE);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogUrlExtra.remove();
        ogImgE.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'NEW_SEC_BASELINE_MIXED_OR_MALFORMED');
        s.app.destroy();
      }

      // NEW_SEC_BASELINE_CLAIMED_SAMEPIN_EVAL & NEW_SEC_BASELINE_SAMEPIN_CONFLICT
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        twE.remove();
        const ogImgE = env.addMeta('property', 'og:image', imgE);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?promoted=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgE.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'NEW_SEC_BASELINE_CLAIMED_SAMEPIN_EVAL');
        s.app.destroy();
      }

      // NEW_SEC_BASELINE_SAMEPIN_CONFLICT (genuinely exercises samePinConflictPins branch)
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        twE.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogUrlExtra = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/pin/999999/',
        );
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        ogUrlExtra.remove();

        const ogImgE = env.addMeta('property', 'og:image', imgE);
        const twC = env.addMeta('name', 'twitter:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?conflict=2');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgE.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'NEW_SEC_BASELINE_SAMEPIN_CONFLICT');
        s.app.destroy();
      }
    });

    it('W14-C1-01: quarantines unowned primary siblings when secondaryBaselineOnlyKeys IMG_E is promoted on claimed same-pin reload or DOM-observer check while preserving ownership and C3-04', async () => {
      const clickDetailSave = async () => {
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      };
      const triggerDetailRemoval = async () => {
        const main = document.createElement('main');
        const img = document.createElement('img');
        img.src = imgA;
        main.appendChild(img);
        document.body.appendChild(main);
        await flush();
        img.remove();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 250));
        main.remove();
      };

      // Sub-case A: via pushState('/pin/111111/?p=1') reload
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        twE.remove();
        const ogImgE = env.addMeta('property', 'og:image', imgE);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?p=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W14_C1_01_subA_blocks_222222_C');

        // Confirm 111111 -> IMG_A remains owned (blocked on 333333, still usable on 111111).
        ogImgC.remove();
        const restoredA = env.addMeta('property', 'og:image', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W14_C1_01_subA_333333_blocked_on_A');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/?restore=1');
        await flush();
        expect(s.visiblePin()).toBe('111111');
        await clickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashA))).toBe(true);
        restoredA.remove();
        s.app.destroy();
      }

      // Sub-case B: via DOM-observer mutation without pushState on 111111
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        twE.remove();
        const ogImgE = env.addMeta('property', 'og:image', imgE);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await triggerDetailRemoval();
        expect(s.visiblePin()).toBeNull();

        ogImgE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W14_C1_01_subB_blocks_222222_C');

        ogImgC.remove();
        env.addMeta('property', 'og:image', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/?restore=1');
        await flush();
        expect(s.visiblePin()).toBe('111111');
        s.app.destroy();
      }

      // Sub-case C: foreign-owned primary key preceding promoted IMG_E + IMG_C via DOM observer
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        twE.remove();
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        // Foreign-owned IMG_A appears before promoted IMG_E and unowned IMG_C.
        ogImgB.remove();
        const foreignA = env.addMeta('property', 'og:image', imgA);
        const ogImgE = env.addMeta('property', 'og:image', imgE);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await triggerDetailRemoval();
        expect(s.visiblePin()).toBeNull();

        foreignA.remove();
        ogImgE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W14_C1_01_subC_foreign_first_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // C3-04 control: primary og:image sibling WITHOUT promoted secondaryBaselineOnlyKeys stays intact
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?p=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        ogImgC.remove();
        s.app.destroy();
      }
    });

    it('W14-C1-02: catches throwing array .length getters in JSON-LD traversal without abandoning sibling IMG_C or throwing', async () => {
      const deepNotUrl = [[[[[[[[[['not-a-url']]]]]]]]]];
      for (const shape of ['image_array_len_throw', 'node_array_len_throw'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const s = env.start();
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const marker =
          shape === 'image_array_len_throw'
            ? '{"__hostile":"image_len"}'
            : '{"__hostile":"node_len"}';
        const ldScript = document.createElement('script');
        ldScript.setAttribute('type', 'application/ld+json');
        ldScript.textContent = marker;
        document.head.appendChild(ldScript);

        const errs: unknown[] = [];
        const onError = (ev: ErrorEvent) => {
          errs.push(ev.error ?? ev.message);
        };
        window.addEventListener('error', onError);

        let lenThrowCount = 0;
        const realParse = JSON.parse;
        JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
          if (text === marker) {
            const throwingArr = new Proxy([] as unknown[], {
              get(target, prop, receiver) {
                if (prop === 'length') {
                  lenThrowCount += 1;
                  throw new Error(`hostile length getter (${shape})`);
                }
                return Reflect.get(target, prop, receiver);
              },
            });
            if (shape === 'image_array_len_throw') {
              return { '@type': 'SocialMediaPosting', image: [throwingArr, imgC, deepNotUrl] };
            }
            return [throwingArr, { '@type': 'SocialMediaPosting', image: [imgC, deepNotUrl] }];
          }
          return realParse.call(JSON, text, reviver);
        }) as typeof JSON.parse;

        try {
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
        } finally {
          JSON.parse = realParse;
          window.removeEventListener('error', onError);
        }

        expect(lenThrowCount).toBeGreaterThan(0);
        expect(errs).toEqual([]);
        expect(s.visiblePin()).toBeNull();

        ldScript.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W14_C1_02_${shape}`);
        s.app.destroy();
      }
    });

    it('W14b-A-01: quarantines unowned primary siblings paired with quarantined or foreign-owned primary keys across pushState and DOM-observer paths while preserving owners and C3-04', async () => {
      const clickDetailSave = async () => {
        const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
          .shadowRoot as ShadowRoot;
        (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      };
      const triggerDetailRemoval = async (src: string) => {
        const main = document.createElement('main');
        const img = document.createElement('img');
        img.src = src;
        main.appendChild(img);
        document.body.appendChild(main);
        await flush();
        img.remove();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 250));
        main.remove();
      };

      const modes = ['pushState', 'domObserver'] as const;
      for (const ownedFirst of [false, true]) {
        for (const mode of modes) {
          // IMG_Q (quarantinedOgKeys) primary sibling cases (alone-first and owned-first)
          {
            const label = `W14b_A_01_QUAR_${ownedFirst ? 'ownedFirst' : 'aloneFirst'}_${mode}`;
            const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
            const ogUrl = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/111111/',
            );
            const ogImgA = env.addMeta('property', 'og:image', imgA);
            const s = env.start();
            expect(s.visiblePin(), label).toBe('111111');

            const twQ = env.addMeta('name', 'twitter:image', imgD);
            window.history.pushState({}, '', '/pin/111111/?q=1');
            await flush();
            expect(s.visiblePin(), label).toBeNull();

            twQ.remove();
            if (!ownedFirst) {
              ogImgA.remove();
            }
            const ogImgQ = env.addMeta('property', 'og:image', imgD);
            const ogImgC = env.addMeta('property', 'og:image', imgC);
            if (mode === 'pushState') {
              window.history.pushState({}, '', '/pin/111111/?p=1');
              await flush();
            } else {
              await triggerDetailRemoval(imgA);
            }
            expect(s.visiblePin(), `${label}_vp1b`).toBeNull();

            ogImgQ.remove();
            if (ownedFirst) {
              ogImgA.remove();
            }
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
            await s.expectBlockedNoProbes(hashC, `${label}_blocks_222222_C`);

            // Confirm original owner 111111 -> IMG_A remains intact.
            ogImgC.remove();
            const restoredA = env.addMeta('property', 'og:image', imgA);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            await s.expectBlockedNoProbes(hashA, `${label}_333333_blocked_on_A`);

            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
            window.history.pushState({}, '', '/pin/111111/?restore=1');
            await flush();
            expect(s.visiblePin(), `${label}_restore_111111`).toBe('111111');
            await clickDetailSave();
            expect(
              env.probedUrls.some((u) => u.includes(hashA)),
              `${label}_probes_A`,
            ).toBe(true);
            restoredA.remove();
            s.app.destroy();
          }

          // IMG_FOREIGN (foreign ogImageOwners) primary sibling cases (alone-first and owned-first)
          {
            const label = `W14b_A_01_FOREIGN_${ownedFirst ? 'ownedFirst' : 'aloneFirst'}_${mode}`;
            const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
            const ogUrl = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/111111/',
            );
            const ogImgA = env.addMeta('property', 'og:image', imgA);
            const s = env.start();
            expect(s.visiblePin(), label).toBe('111111');

            ogImgA.remove();
            const ogImgB = env.addMeta('property', 'og:image', imgB);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
            expect(s.visiblePin(), label).toBe('222222');

            if (!ownedFirst) {
              ogImgB.remove();
            }
            const foreignA = env.addMeta('property', 'og:image', imgA);
            const ogImgC = env.addMeta('property', 'og:image', imgC);
            if (mode === 'pushState') {
              window.history.pushState({}, '', '/pin/222222/?p=1');
              await flush();
            } else {
              await triggerDetailRemoval(imgB);
            }
            expect(s.visiblePin(), `${label}_vp2b`).toBeNull();

            foreignA.remove();
            if (ownedFirst) {
              ogImgB.remove();
            }
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            await s.expectBlockedNoProbes(hashC, `${label}_blocks_333333_C`);

            // Confirm both original owners (111111 -> IMG_A, 222222 -> IMG_B) remain intact.
            ogImgC.remove();
            const restoredA = env.addMeta('property', 'og:image', imgA);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
            window.history.pushState({}, '', '/pin/444444/');
            await flush();
            await s.expectBlockedNoProbes(hashA, `${label}_444444_blocked_on_A`);

            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
            window.history.pushState({}, '', '/pin/111111/?restore=1');
            await flush();
            expect(s.visiblePin(), `${label}_restore_111111`).toBe('111111');
            await clickDetailSave();
            expect(
              env.probedUrls.some((u) => u.includes(hashA)),
              `${label}_probes_A`,
            ).toBe(true);

            restoredA.remove();
            const restoredB = env.addMeta('property', 'og:image', imgB);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
            window.history.pushState({}, '', '/pin/444444/?b=1');
            await flush();
            await s.expectBlockedNoProbes(hashB, `${label}_444444_blocked_on_B`);

            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/?restore=1');
            await flush();
            expect(s.visiblePin(), `${label}_restore_222222`).toBe('222222');
            await clickDetailSave();
            expect(
              env.probedUrls.some((u) => u.includes(hashB)),
              `${label}_probes_B`,
            ).toBe(true);
            restoredB.remove();
            s.app.destroy();
          }
        }
      }

      // C3-04 control: [selfOwned(IMG_A), IMG_C] with no IMG_Q/IMG_E/foreign key stays intact.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?p=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        await clickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        ogImgC.remove();
        s.app.destroy();
      }
    });

    it('W15b-NEW-01: quarantines unowned siblings when a poisonedRoutePins pin presents blocked+unowned keys on DOM-observer check without pushState', async () => {
      const triggerDetailUpdate = async (src: string) => {
        const main = document.createElement('main');
        const img = document.createElement('img');
        img.src = src;
        main.appendChild(img);
        document.body.appendChild(main);
        await flush();
        img.remove();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 250));
        main.remove();
      };
      const deep9 = [[[[[[[[[imgD]]]]]]]]];

      for (const variant of ['owned_and_sec', 'sec_only', 'owned_only'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin(), variant).toBe('111111');

        // Poison 111111 via depth-9 JSON-LD overflow.
        const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        window.history.pushState({}, '', '/pin/111111/?d9=1');
        await flush();
        ldScript.remove();
        expect(s.visiblePin(), `${variant}_poisoned`).toBeNull();

        twE.remove();
        if (variant === 'sec_only') {
          ogImgA.remove();
        }
        const added: HTMLMetaElement[] = [];
        if (variant !== 'owned_only') {
          added.push(env.addMeta('property', 'og:image', imgE));
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await triggerDetailUpdate(imgA);
        expect(s.visiblePin(), `${variant}_still_hidden`).toBeNull();

        for (const el of added) {
          el.remove();
        }
        if (variant !== 'sec_only') {
          ogImgA.remove();
        }
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W15b_NEW_01_${variant}_blocks_C`);

        // Owned IMG_A remains retained against 333333.
        ogImgC.remove();
        env.addMeta('property', 'og:image', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W15b_NEW_01_${variant}_retains_A`);
        s.app.destroy();
      }
    });

    const w16HashX = 'ffffffffffffffffffffffffffffffff';
    const w16ImgX = `https://i.pinimg.com/736x/ff/ff/${w16HashX}.jpg`;
    const hashF = '12121212121212121212121212121212';
    const imgF = `https://i.pinimg.com/736x/12/12/${hashF}.jpg`;
    const w16ToHttp = (url: string) => url.replace(/^https:/i, 'http:');
    const w16ClickDetailSave = async () => {
      const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement)
        .shadowRoot as ShadowRoot;
      (sr.querySelector('[data-ps-action="save-detail"]') as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    const w16TriggerDetailRemoval = async (src: string) => {
      const main = document.createElement('main');
      const img = document.createElement('img');
      img.src = src;
      main.appendChild(img);
      document.body.appendChild(main);
      await flush();
      img.remove();
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 250));
      main.remove();
    };
    const w16MountSecondary = (
      env: ReturnType<typeof makeSpyApp>,
      channel: 'twitter_image' | 'http_og' | 'head_ldjson' | 'body_ldjson',
      blockedUrl: string,
    ): Element => {
      if (channel === 'twitter_image') {
        return env.addMeta('name', 'twitter:image', blockedUrl);
      }
      if (channel === 'http_og') {
        return env.addMeta('property', 'og:image', w16ToHttp(blockedUrl));
      }
      if (channel === 'head_ldjson') {
        return env.addJsonLd({ '@type': 'SocialMediaPosting', image: blockedUrl }, document.head);
      }
      const script = document.createElement('script');
      script.setAttribute('type', 'APPLICATION/LD+JSON; charset=utf-8');
      script.textContent = JSON.stringify({
        '@context': 'https://schema.org',
        '@graph': [{ '@type': 'ImageObject', image: { contentUrl: blockedUrl } }],
      });
      document.body.appendChild(script);
      return script;
    };
    const w16TriggerMode = async (
      mode: 'pushState' | 'replaceState' | 'popstate' | 'domObserver',
      ownerPinId: string,
      removalSrc: string,
    ) => {
      if (mode === 'pushState') {
        window.history.pushState({}, '', `/pin/${ownerPinId}/?p=1`);
        await flush();
      } else if (mode === 'replaceState') {
        window.history.replaceState({}, '', `/pin/${ownerPinId}/?p=1`);
        await flush();
      } else if (mode === 'popstate') {
        winWithHappy.happyDOM?.setURL(`https://www.pinterest.com/pin/${ownerPinId}/?p=1`);
        window.dispatchEvent(new Event('popstate'));
        await flush();
      } else {
        await w16TriggerDetailRemoval(removalSrc);
      }
    };
    const w16Channels = ['twitter_image', 'http_og', 'head_ldjson', 'body_ldjson'] as const;
    const w16Modes = ['pushState', 'replaceState', 'popstate', 'domObserver'] as const;

    it('W16-A-01 [IMG_Q]: blocks unowned primary IMG_C paired with secondary quarantined IMG_D across all channels, orderings, states, and triggers', async () => {
      for (const channel of w16Channels) {
        for (const ownedFirst of [false, true]) {
          for (const pinState of ['clean', 'tainted'] as const) {
            for (const mode of w16Modes) {
              const label = `W16_A_01_IMG_Q_${channel}_${ownedFirst ? 'ownedFirst' : 'aloneFirst'}_${pinState}_${mode}`;
              const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
              const ogUrl = env.addMeta(
                'property',
                'og:url',
                'https://www.pinterest.com/pin/111111/',
              );
              const ogImgA = env.addMeta('property', 'og:image', imgA);
              const s = env.start();
              expect(s.visiblePin(), label).toBe('111111');

              // Seed imgD into quarantinedOgKeys.
              const twQ = env.addMeta('name', 'twitter:image', imgD);
              window.history.pushState({}, '', '/pin/111111/?q=1');
              await flush();
              expect(s.visiblePin(), `${label}_seeded_q`).toBeNull();
              twQ.remove();

              if (pinState === 'tainted') {
                window.history.pushState({}, '', '/alice/board/');
                await flush();
                ogImgA.remove();
                window.history.pushState({}, '', '/pin/111111/?t=0');
                await flush();
                expect(s.visiblePin(), `${label}_tainted`).toBeNull();
              }

              if (pinState === 'clean' && !ownedFirst) {
                ogImgA.remove();
              }
              const selfEl =
                pinState === 'tainted' && ownedFirst
                  ? env.addMeta('property', 'og:image', imgA)
                  : pinState === 'clean' && ownedFirst
                    ? ogImgA
                    : null;
              const secEl = w16MountSecondary(env, channel, imgD);
              const ogImgC = env.addMeta('property', 'og:image', imgC);
              await w16TriggerMode(mode, '111111', imgA);
              expect(s.visiblePin(), `${label}_mid`).toBeNull();

              secEl.remove();
              selfEl?.remove();
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
              window.history.pushState({}, '', '/pin/222222/');
              await flush();
              await s.expectBlockedNoProbes(hashC, `${label}_victim_blocked`);

              // Verify original owner 111111 -> imgA retained.
              if (channel === 'twitter_image' && ownedFirst && pinState === 'clean') {
                ogImgC.remove();
                const restoredA = env.addMeta('property', 'og:image', imgA);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
                window.history.pushState({}, '', '/pin/444444/');
                await flush();
                await s.expectBlockedNoProbes(hashA, `${label}_444444_blocked_A`);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
                window.history.pushState({}, '', '/pin/111111/?restore=1');
                await flush();
                expect(s.visiblePin(), `${label}_restore_111111`).toBe('111111');
                await w16ClickDetailSave();
                expect(
                  env.probedUrls.some((u) => u.includes(hashA)),
                  `${label}_probes_A`,
                ).toBe(true);
                restoredA.remove();
              }
              ogImgC.remove();
              s.app.destroy();
            }
          }
        }
      }
    }, 60_000);

    it('W16-A-01 [IMG_FOREIGN]: blocks unowned primary IMG_C paired with foreign secondary IMG_A and prevents tainted foreign-secondary taint clearing', async () => {
      for (const channel of w16Channels) {
        for (const ownedFirst of [false, true]) {
          for (const pinState of ['clean', 'tainted'] as const) {
            for (const mode of w16Modes) {
              const label = `W16_A_01_IMG_FOREIGN_${channel}_${ownedFirst ? 'ownedFirst' : 'aloneFirst'}_${pinState}_${mode}`;
              const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
              const ogUrl = env.addMeta(
                'property',
                'og:url',
                'https://www.pinterest.com/pin/111111/',
              );
              const ogImgA = env.addMeta('property', 'og:image', imgA);
              const s = env.start();
              expect(s.visiblePin(), label).toBe('111111');

              ogImgA.remove();
              const ogImgB = env.addMeta('property', 'og:image', imgB);
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
              window.history.pushState({}, '', '/pin/222222/');
              await flush();
              expect(s.visiblePin(), label).toBe('222222');

              if (pinState === 'tainted') {
                window.history.pushState({}, '', '/alice/board/');
                await flush();
                ogImgB.remove();
                window.history.pushState({}, '', '/pin/222222/?t=0');
                await flush();
                expect(s.visiblePin(), `${label}_tainted`).toBeNull();
              }

              if (pinState === 'clean' && !ownedFirst) {
                ogImgB.remove();
              }
              const selfEl =
                pinState === 'tainted' && ownedFirst
                  ? env.addMeta('property', 'og:image', imgB)
                  : pinState === 'clean' && ownedFirst
                    ? ogImgB
                    : null;
              const secEl = w16MountSecondary(env, channel, imgA);
              const ogImgC = env.addMeta('property', 'og:image', imgC);
              await w16TriggerMode(mode, '222222', imgB);
              expect(s.visiblePin(), `${label}_mid`).toBeNull();

              secEl.remove();
              selfEl?.remove();
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
              window.history.pushState({}, '', '/pin/333333/');
              await flush();
              await s.expectBlockedNoProbes(hashC, `${label}_victim_blocked`);

              if (channel === 'twitter_image' && ownedFirst && pinState === 'clean') {
                ogImgC.remove();
                const restoredA = env.addMeta('property', 'og:image', imgA);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
                window.history.pushState({}, '', '/pin/444444/');
                await flush();
                await s.expectBlockedNoProbes(hashA, `${label}_444444_blocked_A`);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
                window.history.pushState({}, '', '/pin/111111/?restore=1');
                await flush();
                expect(s.visiblePin(), `${label}_restore_111111`).toBe('111111');
                await w16ClickDetailSave();
                expect(
                  env.probedUrls.some((u) => u.includes(hashA)),
                  `${label}_probes_A`,
                ).toBe(true);
                restoredA.remove();

                const restoredB = env.addMeta('property', 'og:image', imgB);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
                window.history.pushState({}, '', '/pin/444444/?b=1');
                await flush();
                await s.expectBlockedNoProbes(hashB, `${label}_444444_blocked_B`);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
                window.history.pushState({}, '', '/pin/222222/?restore=1');
                await flush();
                expect(s.visiblePin(), `${label}_restore_222222`).toBe('222222');
                await w16ClickDetailSave();
                expect(
                  env.probedUrls.some((u) => u.includes(hashB)),
                  `${label}_probes_B`,
                ).toBe(true);
                restoredB.remove();
              }
              ogImgC.remove();
              s.app.destroy();
            }
          }
        }
      }

      // NEW-FOREIGN-SEC-CLAIMED: tainted claimed pin must NOT clear taint while foreign twitter:image=imgA is present.
      for (const mode of ['pushState', 'domObserver'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        window.history.pushState({}, '', '/alice/board/');
        await flush();
        const twForeign = env.addMeta('name', 'twitter:image', imgA);
        window.history.pushState({}, '', '/pin/222222/?t=1');
        await flush();
        expect(s.visiblePin(), `NEW_FOREIGN_SEC_CLAIMED_${mode}_after_return`).toBeNull();
        if (mode === 'domObserver') {
          await w16TriggerDetailRemoval(imgB);
          expect(s.visiblePin(), 'NEW_FOREIGN_SEC_CLAIMED_domObserver_still_tainted').toBeNull();
        } else {
          window.history.pushState({}, '', '/pin/222222/?t=2');
          await flush();
          expect(s.visiblePin(), 'NEW_FOREIGN_SEC_CLAIMED_pushState_still_tainted').toBeNull();
        }
        twForeign.remove();
        window.history.pushState({}, '', '/pin/222222/?clean=1');
        await flush();
        expect(s.visiblePin(), `NEW_FOREIGN_SEC_CLAIMED_${mode}_restored`).toBe('222222');
        s.app.destroy();
      }
    }, 60_000);

    it('W16-A-01 [foreign_IMG_E]: blocks unowned primary IMG_C paired with foreign secondaryBaselineOnlyKeys IMG_E while preserving own-baseline constant-logo C3-04', async () => {
      for (const channel of w16Channels) {
        for (const ownedFirst of [false, true]) {
          for (const pinState of ['clean', 'tainted'] as const) {
            for (const mode of w16Modes) {
              const label = `W16_A_01_FOREIGN_IMG_E_${channel}_${ownedFirst ? 'ownedFirst' : 'aloneFirst'}_${pinState}_${mode}`;
              const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
              const ogUrl = env.addMeta(
                'property',
                'og:url',
                'https://www.pinterest.com/pin/111111/',
              );
              const ogImgA = env.addMeta('property', 'og:image', imgA);
              const twBaseE = env.addMeta('name', 'twitter:image', imgE);
              const s = env.start();
              expect(s.visiblePin(), label).toBe('111111');

              // Claim 222222 WITHOUT imgE so imgE is foreign to 222222.
              twBaseE.remove();
              ogImgA.remove();
              const ogImgB = env.addMeta('property', 'og:image', imgB);
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
              window.history.pushState({}, '', '/pin/222222/');
              await flush();
              expect(s.visiblePin(), label).toBe('222222');

              if (pinState === 'tainted') {
                window.history.pushState({}, '', '/alice/board/');
                await flush();
                ogImgB.remove();
                window.history.pushState({}, '', '/pin/222222/?t=0');
                await flush();
                expect(s.visiblePin(), `${label}_tainted`).toBeNull();
              }

              if (pinState === 'clean' && !ownedFirst) {
                ogImgB.remove();
              }
              const selfEl =
                pinState === 'tainted' && ownedFirst
                  ? env.addMeta('property', 'og:image', imgB)
                  : pinState === 'clean' && ownedFirst
                    ? ogImgB
                    : null;
              const secEl = w16MountSecondary(env, channel, imgE);
              const ogImgC = env.addMeta('property', 'og:image', imgC);
              await w16TriggerMode(mode, '222222', imgB);
              expect(s.visiblePin(), `${label}_mid`).toBeNull();

              secEl.remove();
              selfEl?.remove();
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
              window.history.pushState({}, '', '/pin/333333/');
              await flush();
              await s.expectBlockedNoProbes(hashC, `${label}_victim_blocked`);
              ogImgC.remove();
              if (channel === 'twitter_image' && ownedFirst && pinState === 'clean') {
                const restoreB = env.addMeta('property', 'og:image', imgB);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
                window.history.pushState({}, '', '/pin/444444/');
                await flush();
                await s.expectBlockedNoProbes(hashB, `${label}_retains_B`);
                restoreB.remove();
              }
              s.app.destroy();
            }
          }
        }
      }

      // Control: R4-01 + C3-04 constant own-baseline logo (direct handoff allowed, board departure blocked).
      for (const viaBoard of [false, true]) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?p=1');
        await flush();
        expect(s.visiblePin()).toBeNull();

        if (viaBoard) {
          ogImgA.remove();
          ogImgC.remove();
          twE.remove();
          ogUrl.setAttribute('content', '');
          window.history.pushState({}, '', '/alice/board/');
          await flush();
          env.addMeta('property', 'og:image', imgC);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          await s.expectBlockedNoProbes(hashC, 'R4_01_C3_04_own_logo_via_board_blocked');
        } else {
          ogImgA.remove();
          twE.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          expect(s.visiblePin(), 'R4_01_C3_04_own_logo_direct_allowed').toBe('222222');
          await w16ClickDetailSave();
          expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        }
        s.app.destroy();
      }
    }, 60_000);

    it('W16-A-01b: blocks unseen unowned secondary IMG_X and foreign IMG_E paired with [selfOwned, IMG_C] or [IMG_C] on claimed pins', async () => {
      for (const secKind of ['unseen_X', 'foreign_E'] as const) {
        for (const ownedFirst of [true, false]) {
          for (const pinState of ['clean', 'tainted'] as const) {
            for (const mode of ['pushState', 'domObserver'] as const) {
              const label = `W16_A_01b_${secKind}_${ownedFirst ? 'ownedFirst' : 'noSelf'}_${pinState}_${mode}`;
              const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
              const ogUrl = env.addMeta(
                'property',
                'og:url',
                'https://www.pinterest.com/pin/111111/',
              );
              const ogImgA = env.addMeta('property', 'og:image', imgA);
              const twBaseE =
                secKind === 'foreign_E' ? env.addMeta('name', 'twitter:image', imgE) : null;
              const s = env.start();
              expect(s.visiblePin(), label).toBe('111111');

              const ownerPin = secKind === 'foreign_E' ? '222222' : '111111';
              const victimPin = secKind === 'foreign_E' ? '333333' : '222222';
              const secUrl = secKind === 'foreign_E' ? imgE : w16ImgX;
              const secHash = secKind === 'foreign_E' ? hashE : w16HashX;
              const ownerUrl = secKind === 'foreign_E' ? imgB : imgA;
              const ownerHash = secKind === 'foreign_E' ? hashB : hashA;
              let ownerEl: HTMLMetaElement | null = ogImgA;

              if (secKind === 'foreign_E') {
                twBaseE?.remove();
                ogImgA.remove();
                ownerEl = env.addMeta('property', 'og:image', imgB);
                ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
                window.history.pushState({}, '', '/pin/222222/');
                await flush();
                expect(s.visiblePin(), label).toBe('222222');
              }

              if (pinState === 'tainted') {
                window.history.pushState({}, '', '/alice/board/');
                await flush();
                ownerEl.remove();
                ownerEl = null;
                window.history.pushState({}, '', `/pin/${ownerPin}/?t=0`);
                await flush();
                expect(s.visiblePin(), `${label}_tainted`).toBeNull();
              }

              if (!ownedFirst) {
                ownerEl?.remove();
                ownerEl = null;
              } else if (!ownerEl) {
                ownerEl = env.addMeta('property', 'og:image', ownerUrl);
              }
              const twSec = env.addMeta('name', 'twitter:image', secUrl);
              const ogImgC = env.addMeta('property', 'og:image', imgC);
              await w16TriggerMode(mode, ownerPin, ownerUrl);
              expect(s.visiblePin(), `${label}_mid`).toBeNull();

              twSec.remove();
              ownerEl?.remove();
              ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${victimPin}/`);
              window.history.pushState({}, '', `/pin/${victimPin}/`);
              await flush();
              await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);

              ogImgC.remove();
              const secCheck = env.addMeta('property', 'og:image', secUrl);
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
              window.history.pushState({}, '', '/pin/444444/');
              await flush();
              await s.expectBlockedNoProbes(secHash, `${label}_blocks_sec`);
              secCheck.remove();

              // Verify original owner key retained.
              const restored = env.addMeta('property', 'og:image', ownerUrl);
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
              window.history.pushState({}, '', '/pin/444444/?chk=1');
              await flush();
              await s.expectBlockedNoProbes(ownerHash, `${label}_retains_owner`);
              restored.remove();
              s.app.destroy();
            }
          }
        }
      }
    }, 30_000);

    it('W16-R2-02: preserves C3-04 direct handoff and DIST_9d while blocking domObserver C3-04 via board and unowned secondary IMG_D', async () => {
      // C3-04 domObserver -> /alice/board/ -> 222222 blocked.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), 'C3_04_domObs_via_board_mid').toBeNull();

        ogImgA.remove();
        ogImgC.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'C3_04_domObs_via_board_blocks_C');
        s.app.destroy();
      }

      // Direct C3-04 handoff control (domObserver and pushState).
      for (const mode of ['domObserver', 'pushState'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (mode === 'domObserver') {
          await w16TriggerDetailRemoval(imgA);
        } else {
          window.history.pushState({}, '', '/pin/111111/?p=1');
          await flush();
        }
        expect(s.visiblePin(), `C3_04_direct_${mode}_mid`).toBeNull();

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `C3_04_direct_${mode}_allowed`).toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        ogImgC.remove();
        s.app.destroy();
      }

      // DIST_9d mid-transition clean domObserver (plain) and R4-01 DIST_9d pin-to-pin transition.
      for (const withLogo of [false, true]) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        if (withLogo) {
          env.addMeta('name', 'twitter:image', imgE);
        }
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImg.setAttribute('content', imgB);
        if (!withLogo) {
          await w16TriggerDetailRemoval(imgA);
          expect(s.visiblePin(), 'DIST_9d_mid_domObs_logo_false_hidden').toBeNull();
        }

        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `DIST_9d_logo_${withLogo}_lagging_hidden`).toBeNull();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        expect(s.visiblePin(), `DIST_9d_logo_${withLogo}_preserved`).toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }

      // LEAK_CHECK_CLAIMED_UNOWNED_SEC_D_OWNED_FIRST_domObs.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twD = env.addMeta('name', 'twitter:image', imgD);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        twD.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'CLAIMED_UNOWNED_SEC_D_OWNED_FIRST_domObs_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W16-A-02: prevents settleOutgoingPin from claiming unowned IMG_B when departing with secondary IMG_Q or IMG_FOREIGN and quarantines noSelf departures', async () => {
      for (const secKind of ['IMG_Q', 'IMG_FOREIGN'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), secKind).toBe('111111');

        if (secKind === 'IMG_Q') {
          const twQ = env.addMeta('name', 'twitter:image', imgD);
          window.history.pushState({}, '', '/pin/111111/?q=1');
          await flush();
          twQ.remove();
        }
        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        // Mount unclaimed 222222 head with secondary IMG_Q/IMG_FOREIGN and depart straight to board.
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        const twSec = env.addMeta('name', 'twitter:image', secKind === 'IMG_Q' ? imgD : imgA);
        // Set lastRoutePinId to 222222 without claiming (og:url empty on arrival tick).
        const savedOgUrl = ogUrl.getAttribute('content') ?? '';
        ogUrl.setAttribute('content', '');
        ogImgB.remove();
        twSec.remove();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `${secKind}_unclaimed_222222`).toBeNull();

        ogUrl.setAttribute('content', savedOgUrl);
        const ogImgB2 = env.addMeta('property', 'og:image', imgB);
        const twSec2 = env.addMeta('name', 'twitter:image', secKind === 'IMG_Q' ? imgD : imgA);
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        twSec2.remove();
        window.history.pushState({}, '', '/pin/222222/?rev=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, `W16_A_02_${secKind}_revisit_222222_blocked`);

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashB, `W16_A_02_${secKind}_victim_333333_blocked`);

        ogImgB2.remove();
        env.addMeta('property', 'og:image', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W16_A_02_${secKind}_retains_A`);
        s.app.destroy();
      }

      // Claimed pin departing straight to /alice/board/ with noSelf IMG_C + unseen IMG_X or foreign IMG_E.
      for (const secKind of ['unseen_X', 'foreign_E'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twBaseE = secKind === 'foreign_E' ? env.addMeta('name', 'twitter:image', imgE) : null;
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        twBaseE?.remove();
        ogImgA.remove();
        env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');

        document.head.querySelectorAll('meta[property="og:image"]').forEach((el) => el.remove());
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twSec = env.addMeta(
          'name',
          'twitter:image',
          secKind === 'foreign_E' ? imgE : w16ImgX,
        );
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        twSec.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W16_A_02_departure_noSelf_${secKind}_blocks_C`);
        ogImgC.remove();
        s.app.destroy();
      }
    });

    it('closes latent Wave 16b gaps: unclaimed-tainted deferral, poisoned deferral, claimed noSelf own-baseline E, poisoned/tainted foreign E, initial deleted og:url, and 501 overflow asymmetries', async () => {
      // NEW-EVAL-UNCLAIMED-TAINTED-DEFERS: unclaimed tainted pin with secondary IMG_Q/IMG_FOREIGN quarantines IMG_C immediately.
      for (const secKind of ['IMG_Q', 'IMG_FOREIGN'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        if (secKind === 'IMG_Q') {
          const twQ = env.addMeta('name', 'twitter:image', imgD);
          window.history.pushState({}, '', '/pin/111111/?q=1');
          await flush();
          twQ.remove();
        }
        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        // Now 222222 is unclaimed + tainted.
        window.history.pushState({}, '', '/pin/222222/?t=1');
        await flush();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twSec = env.addMeta('name', 'twitter:image', secKind === 'IMG_Q' ? imgD : imgA);
        window.history.pushState({}, '', '/pin/222222/?t=2');
        await flush();
        twSec.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `NEW_EVAL_UNCLAIMED_TAINTED_DEFERS_${secKind}`);
        ogImgC.remove();
        s.app.destroy();
      }

      // NEW-EVAL-POISONED-DEFERS: claimed+poisoned pin same-pin pushState must not defer IMG_C.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ldScript = env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: [[[[[[[[[imgD]]]]]]]]],
        });
        window.history.pushState({}, '', '/pin/111111/?d9=1');
        await flush();
        ldScript.remove();

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?p=1');
        await flush();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'NEW_EVAL_POISONED_DEFERS_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // NEW-CLAIMED-SEC-BASELINE-NOSELF: claimed pin with no self-owned key + own baseline IMG_E.
      for (const mode of ['pushState', 'domObserver', 'board'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (mode === 'pushState') {
          window.history.pushState({}, '', '/pin/111111/?p=1');
          await flush();
        } else if (mode === 'domObserver') {
          await w16TriggerDetailRemoval(imgA);
        } else {
          window.history.pushState({}, '', '/alice/board/');
          await flush();
        }
        twE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `NEW_CLAIMED_SEC_BASELINE_NOSELF_${mode}`);
        ogImgC.remove();
        s.app.destroy();
      }

      // TRACE_D9_UNCLAIMED_BASE_LOGO_SEC & NEW-TAINTED-SEC-BASE.
      for (const mode of ['pushState', 'domObserver'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        twE.remove();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ldScript = env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: [[[[[[[[[imgD]]]]]]]]],
        });
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ldScript.remove();

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twE2 = env.addMeta('name', 'twitter:image', imgE);
        if (mode === 'pushState') {
          window.history.pushState({}, '', '/pin/222222/?p=1');
          await flush();
        } else {
          await w16TriggerDetailRemoval(imgC);
        }
        twE2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `TRACE_D9_UNCLAIMED_BASE_LOGO_SEC_${mode}`);
        ogImgC.remove();
        s.app.destroy();
      }

      // NEW-INIT-CLAIMED-DEL-OGURL: claimed initialPinId with deleted og:url (!hasSpaNavigated).
      for (const withSec of [false, true]) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twX = withSec ? env.addMeta('name', 'twitter:image', w16ImgX) : null;
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin()).toBeNull();

        ogImgA.remove();
        twX?.remove();
        if (!withSec) {
          ogImgC.remove();
          window.history.pushState({}, '', '/alice/board/');
          await flush();
          env.addMeta('property', 'og:image', imgC);
        }
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `NEW_INIT_CLAIMED_DEL_OGURL_withSec_${withSec}`);
        s.app.destroy();
      }

      // NEW-OVERFLOW-501-ASYMMETRIES: recoverable samePinConflict with 501 unique unowned keys poisons pin.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl1.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const flood: HTMLMetaElement[] = [];
        for (let i = 0; i < 501; i += 1) {
          const hex = (0x91000 + i).toString(16).padStart(32, '0');
          flood.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        for (const el of flood) {
          el.remove();
        }
        ogUrl2.remove();
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/222222/?c=2');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'NEW_OVERFLOW_501_recoverable_SPC_poisons_222222');
        s.app.destroy();
      }
    }, 30_000);

    it('W15b-NEW-01 completion: covers quar_only, foreign_only, !matchesPin clean lag, state.invalid with IMG_Q+IMG_C, R6-02 empty og:url tick, and mixed-foreign overflow isolation', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];

      for (const variant of ['quar_only', 'foreign_only'] as const) {
        for (const mode of ['domObserver', 'pushState'] as const) {
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin()).toBe('111111');

          if (variant === 'quar_only') {
            const twQ = env.addMeta('name', 'twitter:image', imgD);
            window.history.pushState({}, '', '/pin/111111/?q=1');
            await flush();
            twQ.remove();
          } else {
            ogImgA.remove();
            const ogImgB = env.addMeta('property', 'og:image', imgB);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
            expect(s.visiblePin()).toBe('222222');
            ogImgB.remove();
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
            env.addMeta('property', 'og:image', imgA);
            window.history.pushState({}, '', '/pin/111111/?back=1');
            await flush();
          }

          const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
          window.history.pushState({}, '', '/pin/111111/?d9=1');
          await flush();
          ldScript.remove();

          document.head.querySelectorAll('meta[property="og:image"]').forEach((el) => el.remove());
          const blk = env.addMeta('property', 'og:image', variant === 'quar_only' ? imgD : imgB);
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObserver') {
            await w16TriggerDetailRemoval(imgA);
          } else {
            window.history.pushState({}, '', '/pin/111111/?p=1');
            await flush();
          }
          expect(s.visiblePin()).toBeNull();

          blk.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W15b_completion_${variant}_${mode}_blocks_C`);
          ogImgC.remove();
          s.app.destroy();
        }
      }

      // !matchesPin clean lagging pin preservation.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        window.history.pushState({}, '', '/pin/111111/?d9=1');
        await flush();
        ldScript.remove();

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        env.addMeta('property', 'og:image', imgF);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), 'W15b_clean_lag_hidden_on_111111').toBeNull();

        window.history.pushState({}, '', '/pin/999999/');
        await flush();
        expect(s.visiblePin(), 'W15b_clean_lag_preserved_on_999999').toBe('999999');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashF))).toBe(true);
        s.app.destroy();
      }

      // state.invalid (og:url="") and !matchesPin (og:url=999999) with [IMG_Q, IMG_C] on domObserver.
      for (const ogUrlVal of ['', 'https://www.pinterest.com/pin/999999/']) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const twQ = env.addMeta('name', 'twitter:image', imgD);
        window.history.pushState({}, '', '/pin/111111/?q=1');
        await flush();
        twQ.remove();

        ogImgA.remove();
        ogUrl.setAttribute('content', ogUrlVal);
        const ogImgQ = env.addMeta('property', 'og:image', imgD);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin()).toBeNull();

        ogImgQ.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(
          hashC,
          `W15b_nonmatch_with_Q_${ogUrlVal ? 'lag' : 'empty'}_blocks_C`,
        );
        ogImgC.remove();
        s.app.destroy();
      }

      // R6-02 intermediate empty og:url tick with owned twitter:image=imgA must not quarantine imgB.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        env.addMeta('property', 'og:image', imgB);
        env.addMeta('name', 'twitter:image', imgA);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), 'R6_02_empty_ogurl_tick_preserved').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }

      // Claimed R6-02 pin presenting unowned primary IMG_C or promoted foreign IMG_A must quarantine IMG_C immediately.
      for (const variant of ['unowned_C_with_own_twA', 'promoted_foreign_A'] as const) {
        for (const mode of ['pushState', 'domObserver'] as const) {
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin()).toBe('111111');

          ogImgA.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          const ogImgB = env.addMeta('property', 'og:image', imgB);
          const twA = env.addMeta('name', 'twitter:image', imgA);
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          expect(s.visiblePin(), `R6_02_claimed_${variant}_${mode}_init`).toBe('222222');

          let promotedEl: HTMLMetaElement | null = null;
          if (variant === 'promoted_foreign_A') {
            twA.remove();
            promotedEl = env.addMeta('property', 'og:image', imgA);
          }
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          if (mode === 'pushState') {
            window.history.pushState({}, '', '/pin/222222/?m=1');
            await flush();
          } else {
            await w16TriggerDetailRemoval(imgB);
          }
          expect(s.visiblePin(), `R6_02_claimed_${variant}_${mode}_mid`).toBeNull();

          ogImgB.remove();
          twA.remove();
          promotedEl?.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `R6_02_claimed_${variant}_${mode}_blocks_C`);
          ogImgC.remove();
          s.app.destroy();
        }
      }

      // !matchesPin overflow with mixed unrelated og:url=[222222, 333333] must NOT poison clean 111111.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ldScript = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin()).toBeNull();

        ldScript.remove();
        ogUrl2.remove();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), 'clean_111111_not_poisoned_by_unrelated_mixed_overflow').toBe(
          '111111',
        );
        s.app.destroy();
      }
    }, 30_000);

    it('CHECK_A03_KEEP: flushes 499 pending keys and quarantines #500/#501 when allKeys exceeds 500 on same-pin reload or departure', async () => {
      for (const trigger of ['samePin', 'board'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        const els: HTMLMetaElement[] = [];
        for (let i = 1; i <= 499; i += 1) {
          const hex = (0xa0000 + i).toString(16).padStart(32, '0');
          els.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        window.history.pushState({}, '', '/pin/111111/?h=1');
        await flush();

        const hex500 = (0xa0000 + 500).toString(16).padStart(32, '0');
        const hex501 = (0xa0000 + 501).toString(16).padStart(32, '0');
        const url500 = `https://i.pinimg.com/736x/${hex500.slice(0, 2)}/${hex500.slice(2, 4)}/${hex500}.jpg`;
        const url501 = `https://i.pinimg.com/736x/${hex501.slice(0, 2)}/${hex501.slice(2, 4)}/${hex501}.jpg`;
        els.push(env.addMeta('property', 'og:image', url500));
        els.push(env.addMeta('property', 'og:image', url501));
        if (trigger === 'samePin') {
          window.history.pushState({}, '', '/pin/111111/?h=2');
        } else {
          window.history.pushState({}, '', '/alice/board/');
        }
        await flush();
        expect(s.visiblePin(), `CHECK_A03_KEEP_${trigger}_mid`).toBeNull();

        for (const el of els) {
          el.remove();
        }
        ogImgA.remove();
        const el501 = env.addMeta('property', 'og:image', url501);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hex501, `CHECK_A03_KEEP_${trigger}_blocks_501`);

        el501.remove();
        const el500 = env.addMeta('property', 'og:image', url500);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hex500, `CHECK_A03_KEEP_${trigger}_blocks_500`);

        el500.remove();
        env.addMeta('property', 'og:image', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashA, `CHECK_A03_KEEP_${trigger}_retains_A`);
        s.app.destroy();
      }
    });

    it('W17-A-01: enforces isPoisoned/isClaimed/tainted guards inside !matchesPin across empty, invalid, and multi-pin og:url plus R602_i empty og:url', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];
      const states = ['claimed', 'poisoned', 'claimed_tainted'] as const;
      const ogModes = ['empty', 'invalid', 'multipin_self_other', 'multipin_other_only'] as const;
      const keyMixes = ['FOREIGN_A_PRI', 'FOREIGN_A_SEC', 'UNOWNED_X_SEC'] as const;

      for (const pinState of states) {
        for (const ogMode of ogModes) {
          for (const keyMix of keyMixes) {
            for (const mode of ['pushState', 'domObserver'] as const) {
              const label = `W17_A_01_${pinState}_${ogMode}_${keyMix}_${mode}`;
              const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
              const ogUrl = env.addMeta(
                'property',
                'og:url',
                'https://www.pinterest.com/pin/111111/',
              );
              const ogImgA = env.addMeta('property', 'og:image', imgA);
              const s = env.start();
              expect(s.visiblePin(), label).toBe('111111');

              // Claim 222222 with imgB.
              ogImgA.remove();
              const ogImgB = env.addMeta('property', 'og:image', imgB);
              ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
              window.history.pushState({}, '', '/pin/222222/');
              await flush();
              expect(s.visiblePin(), `${label}_init_222`).toBe('222222');

              if (pinState === 'poisoned') {
                const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
                window.history.pushState({}, '', '/pin/222222/?d9=1');
                await flush();
                ld.remove();
              } else if (pinState === 'claimed_tainted') {
                window.history.pushState({}, '', '/alice/board/');
                await flush();
                ogImgB.remove();
                window.history.pushState({}, '', '/pin/222222/?t=0');
                await flush();
                expect(s.visiblePin(), `${label}_tainted`).toBeNull();
              }

              // Reset head metas for attack state.
              document.head
                .querySelectorAll(
                  'meta[property="og:url"], meta[property="og:image"], meta[name="twitter:image"]',
                )
                .forEach((el) => el.remove());
              if (ogMode === 'invalid') {
                env.addMeta('property', 'og:url', 'https://www.pinterest.com/');
              } else if (ogMode === 'multipin_self_other') {
                env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
                env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
              } else if (ogMode === 'multipin_other_only') {
                env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
                env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
              }
              const ogImgC = env.addMeta('property', 'og:image', imgC);
              const extra =
                keyMix === 'FOREIGN_A_PRI'
                  ? env.addMeta('property', 'og:image', imgA)
                  : keyMix === 'FOREIGN_A_SEC'
                    ? env.addMeta('name', 'twitter:image', imgA)
                    : env.addMeta('name', 'twitter:image', w16ImgX);

              if (mode === 'pushState') {
                window.history.pushState({}, '', '/pin/222222/?atk=1');
                await flush();
              } else {
                await w16TriggerDetailRemoval(imgB);
              }
              expect(s.visiblePin(), `${label}_mid`).toBeNull();

              extra.remove();
              document.head
                .querySelectorAll('meta[property="og:url"]')
                .forEach((el) => el.remove());
              env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
              window.history.pushState({}, '', '/pin/333333/');
              await flush();
              await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);

              // Verify original owners A and B remain retained.
              ogImgC.remove();
              const chkA = env.addMeta('property', 'og:image', imgA);
              window.history.pushState({}, '', '/pin/333333/?chkA=1');
              await flush();
              await s.expectBlockedNoProbes(hashA, `${label}_retains_A`);
              chkA.remove();
              const chkB = env.addMeta('property', 'og:image', imgB);
              window.history.pushState({}, '', '/pin/333333/?chkB=1');
              await flush();
              await s.expectBlockedNoProbes(hashB, `${label}_retains_B`);
              chkB.remove();
              s.app.destroy();
            }
          }
        }
      }

      // POISONED_EMPTY_OWN_B_PLUS_C, CLAIMED_EMPTY_OWN_B_PLUS_C_TWX, and R602_i_empty_ogurl_BC_twA_domObs.
      for (const variant of [
        'POISONED_EMPTY_OWN_B_PLUS_C',
        'CLAIMED_EMPTY_OWN_B_PLUS_C_TWX',
        'R602_i_empty_ogurl_BC_twA_domObs',
      ] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), variant).toBe('111111');

        ogImgA.remove();
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `${variant}_init_222`).toBe('222222');

        if (variant === 'POISONED_EMPTY_OWN_B_PLUS_C') {
          const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
          window.history.pushState({}, '', '/pin/222222/?d9=1');
          await flush();
          ld.remove();
        }
        ogUrl.setAttribute('content', '');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const sec =
          variant === 'CLAIMED_EMPTY_OWN_B_PLUS_C_TWX'
            ? env.addMeta('name', 'twitter:image', w16ImgX)
            : variant === 'R602_i_empty_ogurl_BC_twA_domObs'
              ? env.addMeta('name', 'twitter:image', imgA)
              : null;
        await w16TriggerDetailRemoval(imgB);
        expect(s.visiblePin(), `${variant}_mid`).toBeNull();

        ogImgB.remove();
        sec?.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `${variant}_blocks_C`);
        ogImgC.remove();
        s.app.destroy();
      }
    }, 60_000);

    it('W17-A-02 & W17-C1-03: poisons all distinct og:url pinIds on 501-key multi-pin overflow and blocks multi-pin foreign tw:IMG_A', async () => {
      // Unrelated multi-pin og:url=[333333, 444444] with 501 unique unowned keys on /pin/222222/.
      for (const mode of ['domObserver', 'pushState'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), mode).toBe('111111');

        ogImgA.remove();
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `${mode}_222_init`).toBe('222222');

        ogImgB.remove();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        const flood: HTMLMetaElement[] = [];
        for (let i = 0; i < 500; i += 1) {
          const hex = (0x92000 + i).toString(16).padStart(32, '0');
          flood.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            ),
          );
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (mode === 'domObserver') {
          await w16TriggerDetailRemoval(imgB);
        } else {
          window.history.pushState({}, '', '/pin/222222/?flood=1');
          await flush();
        }
        expect(s.visiblePin(), `${mode}_mid`).toBeNull();

        for (const el of flood) {
          el.remove();
        }
        ogUrl2.remove();
        // Verify clean 222222 stays unpoisoned on domObserver and poisoned on pushState.
        ogImgC.remove();
        const restoreB = env.addMeta('property', 'og:image', imgB);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?after=1');
        await flush();
        expect(s.visiblePin(), `${mode}_222_after`).toBe(mode === 'domObserver' ? '222222' : null);
        restoreB.remove();

        // Both 333333 and 444444 must be poisoned and unable to probe IMG_C.
        env.addMeta('property', 'og:image', imgC);
        for (const poisonedPin of ['333333', '444444'] as const) {
          ogUrl1.setAttribute('content', `https://www.pinterest.com/pin/${poisonedPin}/`);
          window.history.pushState({}, '', `/pin/${poisonedPin}/`);
          await flush();
          await s.expectBlockedNoProbes(hashC, `${mode}_poisoned_${poisonedPin}_blocked`);
        }
        s.app.destroy();
      }

      // W17-C1-03 part 1: multi-pin conflicting og:url=['111111', '999999'] + tw:IMG_A + IMG_C under domObserver.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        const twA = env.addMeta('name', 'twitter:image', imgA);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), 'W17_C1_03_multipin_twA_mid').toBeNull();

        ogUrl2.remove();
        twA.remove();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W17_C1_03_multipin_twA_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W17-C2-01, REV17-01 & R602_ADV_depart_board_with_C_and_twA: closes orphaned-baseline non-board departures and logo-less board departures', async () => {
      // W17-C2-01: pure pushState non-board departures with orphaned tw:IMG_E + IMG_C.
      const shapes = [
        'empty_url',
        'pure_non_pin',
        'mixed_or_malformed',
        'single_foreign_unclaimed',
      ] as const;
      for (const shape of shapes) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        expect(s.visiblePin(), shape).toBe('111111');

        document.head.querySelectorAll('meta[property="og:url"]').forEach((el) => el.remove());
        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (shape === 'pure_non_pin') {
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/');
        } else if (shape === 'mixed_or_malformed') {
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        } else if (shape === 'single_foreign_unclaimed') {
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        }
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        twE.remove();
        document.head.querySelectorAll('meta[property="og:url"]').forEach((el) => el.remove());
        const target = shape === 'empty_url' || shape === 'pure_non_pin' ? '222222' : '333333';
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${target}/`);
        window.history.pushState({}, '', `/pin/${target}/?clean=1`);
        await flush();
        await s.expectBlockedNoProbes(hashC, `W17_C2_01_${shape}_blocks_C`);
        ogImgC.remove();
        s.app.destroy();
      }

      // REV17-01: logo-less claimed 111111 (clean & tainted) replacing IMG_A with IMG_C -> /alice/board/.
      for (const tainted of [false, true]) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), `REV17_01_${tainted}`).toBe('111111');

        if (tainted) {
          window.history.pushState({}, '', '/alice/board/');
          await flush();
          ogImgA.remove();
          window.history.pushState({}, '', '/pin/111111/?t=0');
          await flush();
          expect(s.visiblePin(), 'REV17_01_tainted').toBeNull();
        } else {
          ogImgA.remove();
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `REV17_01_tainted_${tainted}_blocks_C`);
        ogImgC.remove();
        s.app.destroy();
      }

      // R602_ADV_depart_board_with_C_and_twA.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        const twA = env.addMeta('name', 'twitter:image', imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), 'R602_ADV_init_222').toBe('222222');

        ogImgB.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        twA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'R602_ADV_depart_board_with_C_and_twA_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W17-C2-02: quarantines unowned IMG_C on mixed og:url=[111111, 888888] carrying owned IMG_A across all 4 channels under domObserver', async () => {
      for (const channel of ['primary', 'twitter_image', 'http_og', 'head_ldjson'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), channel).toBe('111111');

        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
        const cEl =
          channel === 'primary'
            ? env.addMeta('property', 'og:image', imgC)
            : w16MountSecondary(env, channel, imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), `W17_C2_02_${channel}_mid`).toBeNull();

        cEl.remove();
        ogUrl2.remove();
        document.head.querySelectorAll('meta[property="og:image"]').forEach((el) => el.remove());
        const checkC = env.addMeta('property', 'og:image', imgC);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W17_C2_02_${channel}_blocks_C`);
        checkC.remove();

        const checkA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W17_C2_02_${channel}_retains_A`);
        checkA.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W17-C1-01 & W17-C1-02: handles lagging poisoned/tainted/clean og:url=A on B and tainted claimed noSelf primary IMG_C', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];

      // W17-C1-01: lagging og:url=111111 on /pin/222222/ under domObserver.
      const cases = [
        {
          name: 'clean_AC_pri_direct',
          aState: 'clean',
          bClaimed: false,
          mix: 'AC_pri',
          viaBoard: false,
        },
        {
          name: 'clean_AC_pri_board',
          aState: 'clean',
          bClaimed: false,
          mix: 'AC_pri',
          viaBoard: true,
        },
        {
          name: 'clean_C_twA_direct',
          aState: 'clean',
          bClaimed: false,
          mix: 'C_twA',
          viaBoard: false,
        },
        {
          name: 'orphan_EA_on_claimed_B',
          aState: 'clean',
          bClaimed: true,
          mix: 'C_twEA',
          viaBoard: false,
        },
        {
          name: 'tainted_AC_pri_direct',
          aState: 'tainted',
          bClaimed: false,
          mix: 'AC_pri',
          viaBoard: false,
        },
        {
          name: 'tainted_C_twA_direct',
          aState: 'tainted',
          bClaimed: false,
          mix: 'C_twA',
          viaBoard: false,
        },
        {
          name: 'tainted_C_twEA_direct',
          aState: 'tainted',
          bClaimed: false,
          mix: 'C_twEA',
          viaBoard: false,
        },
        {
          name: 'poisoned_AC_pri_direct',
          aState: 'poisoned',
          bClaimed: false,
          mix: 'AC_pri',
          viaBoard: false,
        },
        {
          name: 'poisoned_C_twA_board',
          aState: 'poisoned',
          bClaimed: false,
          mix: 'C_twA',
          viaBoard: true,
        },
        {
          name: 'poisoned_C_twEA_direct',
          aState: 'poisoned',
          bClaimed: false,
          mix: 'C_twEA',
          viaBoard: false,
        },
      ] as const;

      for (const tc of cases) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twBaseE = tc.mix === 'C_twEA' ? env.addMeta('name', 'twitter:image', imgE) : null;
        const s = env.start();
        expect(s.visiblePin(), tc.name).toBe('111111');

        if (tc.aState === 'poisoned') {
          const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
          window.history.pushState({}, '', '/pin/111111/?d9=1');
          await flush();
          ld.remove();
        } else if (tc.aState === 'tainted') {
          window.history.pushState({}, '', '/alice/board/');
          await flush();
          ogImgA.remove();
          window.history.pushState({}, '', '/pin/111111/?t=0');
          await flush();
          expect(s.visiblePin(), `${tc.name}_a_tainted`).toBeNull();
        }

        if (tc.bClaimed) {
          ogImgA.remove();
          twBaseE?.remove();
          const ogImgB = env.addMeta('property', 'og:image', imgB);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          expect(s.visiblePin(), `${tc.name}_b_claimed`).toBe('222222');
          ogImgB.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        } else {
          // Move route to unclaimed 222222 with empty og:url, then restore lagging og:url=111111.
          const savedA = ogImgA.isConnected;
          if (savedA) ogImgA.remove();
          twBaseE?.remove();
          ogUrl.setAttribute('content', '');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        }

        const mounted: Element[] = [env.addMeta('property', 'og:image', imgC)];
        if (tc.mix === 'AC_pri') {
          mounted.push(env.addMeta('property', 'og:image', imgA));
        } else if (tc.mix === 'C_twA') {
          mounted.push(env.addMeta('name', 'twitter:image', imgA));
        } else {
          mounted.push(env.addMeta('name', 'twitter:image', imgE));
        }
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), `${tc.name}_mid`).toBeNull();

        for (const el of mounted) {
          el.remove();
        }
        if (tc.viaBoard) {
          window.history.pushState({}, '', '/alice/board/');
          await flush();
        }
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W17_C1_01_${tc.name}_blocks_C`);
        s.app.destroy();
      }

      // W17-C1-01: unclaimed poisoned 444444 lagging on /pin/222222/ with tw:IMG_A + IMG_C.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        ld.remove();

        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        const twA = env.addMeta('name', 'twitter:image', imgA);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin()).toBeNull();

        twA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W17_C1_01_unclaimed_poisoned_444_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // W17-C1-02: tainted claimed A with noSelf primary IMG_C (pushState/domObserver x board/direct).
      for (const mode of ['pushState', 'domObserver'] as const) {
        for (const viaBoard of [false, true]) {
          const label = `W17_C1_02_${mode}_${viaBoard ? 'board' : 'direct'}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin(), label).toBe('111111');

          window.history.pushState({}, '', '/alice/board/');
          await flush();
          ogImgA.remove();
          window.history.pushState({}, '', '/pin/111111/?t=0');
          await flush();
          expect(s.visiblePin(), `${label}_tainted`).toBeNull();

          const ogImgC = env.addMeta('property', 'og:image', imgC);
          if (mode === 'pushState') {
            window.history.pushState({}, '', '/pin/111111/?p=1');
            await flush();
          } else {
            await w16TriggerDetailRemoval(imgA);
          }
          expect(s.visiblePin(), `${label}_mid`).toBeNull();

          if (viaBoard) {
            window.history.pushState({}, '', '/alice/board/');
            await flush();
          }
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);
          ogImgC.remove();
          s.app.destroy();
        }
      }
    }, 30_000);

    it('W18-A-01 / REV18-04 / W18-C1-01 / W18-C2-01: scopes cleanLagOriginPinId strictly to isExemptDist9dLag and clears it on dirty/quarantined hops', async () => {
      // 4 secondary channels x (domObserver, pushState) after clean direct hop 111111 -> 222222.
      for (const channel of w16Channels) {
        for (const mode of ['domObserver', 'pushState'] as const) {
          const label = `W18_A_01_${channel}_${mode}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const secE = w16MountSecondary(env, channel, imgE);
          const s = env.start();
          expect(s.visiblePin(), label).toBe('111111');

          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          expect(s.visiblePin(), `${label}_lag`).toBeNull();

          ogImgA.remove();
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObserver') {
            await w16TriggerDetailRemoval(imgA);
          } else {
            window.history.pushState({}, '', '/pin/222222/?x=1');
            await flush();
          }
          expect(s.visiblePin(), `${label}_mid`).toBeNull();

          // Verify 222222 itself (W18_NEW_1b) and victim 333333 both block IMG_C, and IMG_A stays owned.
          secE.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/?own=1');
          await flush();
          await s.expectBlockedNoProbes(hashC, `${label}_blocks_222_C`);

          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `${label}_blocks_333_C`);

          ogImgC.remove();
          const chkA = env.addMeta('property', 'og:image', imgA);
          window.history.pushState({}, '', '/pin/333333/?chkA=1');
          await flush();
          await s.expectBlockedNoProbes(hashA, `${label}_retains_A`);
          chkA.remove();
          s.app.destroy();
        }
      }

      // W18_NEW_9 / H1_swap_C_noLogo + replaceState / popstate variants.
      for (const variant of ['noLogo', 'replaceState', 'popstate'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = variant === 'noLogo' ? null : env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin(), variant).toBe('111111');

        if (variant === 'replaceState') {
          window.history.replaceState({}, '', '/pin/222222/');
        } else if (variant === 'popstate') {
          winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/222222/');
          window.dispatchEvent(new Event('popstate'));
        } else {
          window.history.pushState({}, '', '/pin/222222/');
        }
        await flush();

        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), `${variant}_mid`).toBeNull();

        twE?.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `${variant}_blocks_C`);
        ogImgC.remove();
        const chkA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `${variant}_retains_A`);
        chkA.remove();
        s.app.destroy();
      }

      // CL_3 (dirty departure must not set cleanLagOriginPinId) and CL_11 (quarantine must clear it).
      for (const variant of ['CL_3', 'CL_11'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin(), variant).toBe('111111');

        let ogImgC: HTMLMetaElement | null = null;
        let twX: HTMLMetaElement | null = null;
        if (variant === 'CL_3') {
          ogImgA.remove();
          twE.remove();
          ogImgC = env.addMeta('property', 'og:image', imgC);
          twX = env.addMeta('name', 'twitter:image', w16ImgX);
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
        } else {
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          ogImgA.remove();
          twE.remove();
          ogImgC = env.addMeta('property', 'og:image', imgC);
          twX = env.addMeta('name', 'twitter:image', w16ImgX);
          await w16TriggerDetailRemoval(imgA);
        }
        ogImgC.remove();
        twX.remove();
        const ogImgD = env.addMeta('property', 'og:image', imgD);
        const twE2 = env.addMeta('name', 'twitter:image', imgE);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), `${variant}_mid`).toBeNull();

        twE2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashD, `${variant}_blocks_D`);
        ogImgD.remove();
        const chkA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `${variant}_retains_A`);
        chkA.remove();
        s.app.destroy();
      }

      // Positive control: CL_DIST9d_logo_true_domObs_on_B_before_sync stays preserved.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await w16TriggerDetailRemoval(imgA);
        twE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(s.visiblePin(), 'CL_DIST9d_logo_true_domObs_on_B_before_sync').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W18-A-02 / REV18-03(R1) / W18-C2-04: broadens settleOutgoingPin REV17-01 guard for unsafe destinations, tainted/poisoned departures, and board foreign_888888', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];
      const w18a02Cases = [
        { name: 'direct_to_claimed', aState: 'clean', dState: 'claimed' },
        { name: 'direct_to_claimed_tainted', aState: 'clean', dState: 'claimed_tainted' },
        { name: 'direct_to_poisoned', aState: 'clean', dState: 'poisoned' },
        { name: 'tainted111_to_claimed', aState: 'tainted', dState: 'claimed' },
        { name: 'tainted111_to_poisoned', aState: 'tainted', dState: 'poisoned' },
        { name: 'board_control', aState: 'clean', dState: 'board' },
      ] as const;

      for (const tc of w18a02Cases) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), tc.name).toBe('111111');

        let ogImgB: HTMLMetaElement | null = null;
        if (tc.dState !== 'board') {
          ogImgA.remove();
          if (tc.dState === 'poisoned') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
            ld.remove();
          } else {
            ogImgB = env.addMeta('property', 'og:image', imgB);
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
            if (tc.dState === 'claimed_tainted') {
              window.history.pushState({}, '', '/alice/board/');
              await flush();
              ogImgB.remove();
              window.history.pushState({}, '', '/pin/222222/?t=0');
              await flush();
            } else {
              ogImgB.remove();
            }
          }
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          env.addMeta('property', 'og:image', imgA);
          window.history.pushState({}, '', '/pin/111111/?ret=1');
          await flush();
          document.head.querySelectorAll('meta[property="og:image"]').forEach((el) => el.remove());
          if (tc.aState === 'tainted') {
            window.history.pushState({}, '', '/pin/111111/?t=1');
            await flush();
          }
        } else {
          ogImgA.remove();
        }

        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState(
          {},
          '',
          tc.dState === 'board' ? '/alice/board/' : '/pin/222222/?atk=1',
        );
        await flush();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18_A_02_${tc.name}_blocks_C`);

        ogImgC.remove();
        const chkA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W18_A_02_${tc.name}_retains_A`);
        chkA.remove();
        if (tc.dState === 'claimed' || tc.dState === 'claimed_tainted') {
          const chkB = env.addMeta('property', 'og:image', imgB);
          window.history.pushState({}, '', '/pin/333333/?chkB=1');
          await flush();
          await s.expectBlockedNoProbes(hashB, `W18_A_02_${tc.name}_retains_B`);
          chkB.remove();
        }
        s.app.destroy();
      }

      // REV18-03 R1: 2 x 3 x 2 matrix.
      for (const aState of ['tainted', 'poisoned'] as const) {
        for (const ogMode of ['tagRemoved', 'contentEmpty', 'invalidUrl'] as const) {
          for (const dest of ['/alice/board/', '/pin/222222/'] as const) {
            const label = `REV18_03_R1_${aState}_${ogMode}_${dest}`;
            const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
            const ogUrl = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/111111/',
            );
            const ogImgA = env.addMeta('property', 'og:image', imgA);
            const s = env.start();
            expect(s.visiblePin(), label).toBe('111111');

            if (aState === 'poisoned') {
              const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
              window.history.pushState({}, '', '/pin/111111/?d9=1');
              await flush();
              ld.remove();
              ogImgA.remove();
            } else {
              window.history.pushState({}, '', '/alice/board/');
              await flush();
              ogImgA.remove();
              window.history.pushState({}, '', '/pin/111111/?t=0');
              await flush();
            }
            const ogImgC = env.addMeta('property', 'og:image', imgC);
            if (ogMode === 'tagRemoved') {
              ogUrl.remove();
            } else if (ogMode === 'contentEmpty') {
              ogUrl.setAttribute('content', '');
            } else {
              ogUrl.setAttribute('content', 'https://www.pinterest.com/');
            }
            window.history.pushState({}, '', dest);
            await flush();

            document.head.querySelectorAll('meta[property="og:url"]').forEach((el) => el.remove());
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);
            ogImgC.remove();
            const chkA = env.addMeta('property', 'og:image', imgA);
            window.history.pushState({}, '', '/pin/333333/?chkA=1');
            await flush();
            await s.expectBlockedNoProbes(hashA, `${label}_retains_A`);
            chkA.remove();
            s.app.destroy();
          }
        }
      }

      // W18-C2-04: clean logo-less 111111 -> /alice/board/ with tagRemoved, invalidUrl, or foreign_888888.
      for (const ogMode of ['tagRemoved', 'invalidUrl', 'foreign_888888'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), ogMode).toBe('111111');

        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (ogMode === 'tagRemoved') {
          ogUrl.remove();
        } else if (ogMode === 'invalidUrl') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/');
        } else {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
        }
        window.history.pushState({}, '', '/alice/board/');
        await flush();

        document.head.querySelectorAll('meta[property="og:url"]').forEach((el) => el.remove());
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18_C2_04_${ogMode}_blocks_C`);
        ogImgC.remove();
        const chkA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/222222/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W18_C2_04_${ogMode}_retains_A`);
        chkA.remove();
        s.app.destroy();
      }

      // Positive control: CTRL_clean_111_empty_ogurl_depart_to_222 stays preserved.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?sync=1');
        await flush();
        expect(s.visiblePin(), 'CTRL_clean_111_empty_ogurl_depart_to_222').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W18-A-03: blocks multi-pin conflict carrying foreign secondaryBaselineOnlyKeys logo across domObserver, pushState, and synchronous double pushState', async () => {
      for (const channel of w16Channels) {
        for (const mode of ['domObserver', 'pushState', 'syncDoublePush'] as const) {
          if (mode !== 'domObserver' && channel !== 'twitter_image') continue;
          const label = `W18_A_03_${channel}_${mode}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const twBaseE = env.addMeta('name', 'twitter:image', imgE);
          const s = env.start();
          expect(s.visiblePin(), label).toBe('111111');

          window.history.pushState({}, '', '/alice/board/');
          await flush();
          ogImgA.remove();
          twBaseE.remove();

          if (mode === 'domObserver') {
            ogUrl1.setAttribute('content', '');
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
          }

          ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
          const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          const secE = w16MountSecondary(env, channel, imgE);
          if (mode === 'domObserver') {
            await w16TriggerDetailRemoval(imgA);
          } else if (mode === 'pushState') {
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
          } else {
            window.history.pushState({}, '', '/pin/222222/');
            secE.remove();
            ogUrl2.remove();
            ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
          }

          if (mode !== 'syncDoublePush') {
            expect(s.visiblePin(), `${label}_mid`).toBeNull();
            secE.remove();
            ogUrl2.remove();
            ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
          }
          await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);

          // Verify 222222 was poisoned on pushState, IMG_A retained, and IMG_E blocked as primary.
          if (mode === 'pushState') {
            ogImgC.remove();
            const chkF = env.addMeta('property', 'og:image', imgF);
            ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/?chk=1');
            await flush();
            expect(s.visiblePin(), `${label}_222_poisoned`).toBeNull();
            chkF.remove();
          } else {
            ogImgC.remove();
          }
          ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          const chkA = env.addMeta('property', 'og:image', imgA);
          window.history.pushState({}, '', '/pin/333333/?chkA=1');
          await flush();
          await s.expectBlockedNoProbes(hashA, `${label}_retains_A`);
          chkA.remove();
          const chkE = env.addMeta('property', 'og:image', imgE);
          window.history.pushState({}, '', '/pin/333333/?chkE=1');
          await flush();
          await s.expectBlockedNoProbes(hashE, `${label}_blocks_E_primary`);
          chkE.remove();
          s.app.destroy();
        }
      }
    }, 30_000);

    it('REV18-01(R1) / REV18-02(R1) / W18-C1-02: quarantines unowned IMG_C on lagging tainted/poisoned singleStatePinId across domObserver and pushState', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];
      const cases = [
        { name: 'tainted_claimed_111_direct', kind: 'tainted_claimed', viaBoard: false },
        { name: 'tainted_claimed_111_board', kind: 'tainted_claimed', viaBoard: true },
        { name: 'poisoned_claimed_111', kind: 'poisoned_claimed', viaBoard: false },
        { name: 'poisoned_unclaimed_444', kind: 'poisoned_unclaimed', viaBoard: false },
        { name: 'tainted_unclaimed_444', kind: 'tainted_unclaimed', viaBoard: false },
      ] as const;

      for (const tc of cases) {
        for (const mode of ['domObserver', 'pushState'] as const) {
          const label = `${tc.name}_${mode}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin(), label).toBe('111111');

          const lagPin = tc.kind.includes('444') ? '444444' : '111111';
          if (tc.kind === 'tainted_claimed') {
            window.history.pushState({}, '', '/alice/board/');
            await flush();
            ogImgA.remove();
            window.history.pushState({}, '', '/pin/111111/?t=0');
            await flush();
          } else if (tc.kind === 'poisoned_claimed') {
            const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
            window.history.pushState({}, '', '/pin/111111/?d9=1');
            await flush();
            ld.remove();
            ogImgA.remove();
          } else if (tc.kind === 'poisoned_unclaimed') {
            ogImgA.remove();
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
            const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
            window.history.pushState({}, '', '/pin/444444/');
            await flush();
            ld.remove();
          } else {
            // Unclaimed tainted 444444 via departure while og:url=444444.
            ogImgA.remove();
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
            window.history.pushState({}, '', '/pin/444444/');
            await flush();
            window.history.pushState({}, '', '/alice/board/');
            await flush();
          }

          ogUrl.setAttribute('content', '');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${lagPin}/`);
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObserver') {
            await w16TriggerDetailRemoval(imgA);
          } else {
            window.history.pushState({}, '', '/pin/222222/?p=1');
            await flush();
          }
          expect(s.visiblePin(), `${label}_mid`).toBeNull();

          if (tc.viaBoard) {
            window.history.pushState({}, '', '/alice/board/');
            await flush();
          }
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);
          ogImgC.remove();
          const chkA = env.addMeta('property', 'og:image', imgA);
          window.history.pushState({}, '', '/pin/333333/?chkA=1');
          await flush();
          await s.expectBlockedNoProbes(hashA, `${label}_retains_A`);
          chkA.remove();
          s.app.destroy();
        }
      }
    }, 30_000);

    it('REV18-02(R2) / W18-C1-03 / W18-C2-02 / W18-C2-03: closes mixed own+unowned on foreign 999999, non-empty invalid og:url, and removed og:url while preserving R6-02 content=""', async () => {
      // W18-C1-03 / W18-C2-02: claimed 111111 + single unclaimed foreign og:url=999999.
      for (const shape of ['prim_AC', 'twitter_image', 'http_og', 'head_ldjson'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), shape).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        let ownEl: Element = ogImgA;
        if (shape !== 'prim_AC') {
          ogImgA.remove();
          ownEl = w16MountSecondary(env, shape, imgA);
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), `W18_C2_02_${shape}_mid`).toBeNull();

        ownEl.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18_C2_02_${shape}_blocks_C`);
        ogImgC.remove();
        const chkA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W18_C2_02_${shape}_retains_A`);
        chkA.remove();
        s.app.destroy();
      }

      // REV18-02 R2 / W18-C2-03: non-empty invalid og:url ("https://www.pinterest.com/") across 3 secondary channels.
      for (const channel of ['twitter_image', 'http_og', 'head_ldjson'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), channel).toBe('111111');

        ogImgA.remove();
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `${channel}_init_222`).toBe('222222');

        ogImgB.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/');
        const ownSec = w16MountSecondary(env, channel, imgB);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgB);
        expect(s.visiblePin(), `W18_C2_03_invalid_${channel}_mid`).toBeNull();

        ownSec.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18_C2_03_invalid_${channel}_blocks_C`);
        ogImgC.remove();
        const chkB = env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/333333/?chkB=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, `W18_C2_03_invalid_${channel}_retains_B`);
        chkB.remove();
        s.app.destroy();
      }

      // Deleted <meta property="og:url"> (count === 0) with IMG_C + tw:IMG_A on claimed 111111.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        window.history.pushState({}, '', '/pin/111111/?spa=1');
        await flush();
        ogUrl.remove();
        ogImgA.remove();
        const twA = env.addMeta('name', 'twitter:image', imgA);
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        twA.remove();
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18_C2_03_deleted_ogurl_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // Positive control: R6-02 content="" tick 1 preserved.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogImgA.remove();
        ogUrl.setAttribute('content', '');
        env.addMeta('property', 'og:image', imgB);
        env.addMeta('name', 'twitter:image', imgA);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin()).toBeNull();

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), 'W18_R6_02_empty_ogurl_tick_preserved').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W18-C1-04 / REV18-03(R2) / W18-NOTE-02: filters overflow remaining keys, taints on tick 1, and blocks multi-pin conflicts in 1 tick', async () => {
      // W18-C1-04: 500 quarantined + 1 fresh IMG_C on unrelated [333333, 444444].
      for (const mode of ['domObserver', 'pushState'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), mode).toBe('111111');

        // Quarantine 500 unique keys (499 primary + 1 tw:IMG_D) via board departure.
        ogImgA.remove();
        const quarUrls: string[] = [];
        const quarEls: HTMLMetaElement[] = [];
        for (let i = 0; i < 499; i += 1) {
          const hex = (0x93000 + i).toString(16).padStart(32, '0');
          const url = `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`;
          quarUrls.push(url);
          quarEls.push(env.addMeta('property', 'og:image', url));
        }
        quarUrls.push(imgD);
        quarEls.push(env.addMeta('name', 'twitter:image', imgD));
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        for (const el of quarEls) el.remove();

        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `${mode}_222_init`).toBe('222222');

        ogImgB.remove();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        const reMount: HTMLMetaElement[] = [];
        for (const url of quarUrls) {
          reMount.push(env.addMeta('property', 'og:image', url));
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (mode === 'domObserver') {
          await w16TriggerDetailRemoval(imgB);
        } else {
          window.history.pushState({}, '', '/pin/222222/?qov=1');
          await flush();
        }
        expect(s.visiblePin(), `${mode}_mid`).toBeNull();

        for (const el of reMount) el.remove();
        ogUrl2.remove();
        // Clean victim 555555 FIRST must block IMG_C.
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/555555/');
        window.history.pushState({}, '', '/pin/555555/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18_C1_04_${mode}_555_blocks_C`);

        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18_C1_04_${mode}_333_blocks_C`);

        ogImgC.remove();
        const restoreB = env.addMeta('property', 'og:image', imgB);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?after=1');
        await flush();
        expect(s.visiblePin(), `W18_C1_04_${mode}_222_after`).toBe(
          mode === 'domObserver' ? '222222' : null,
        );
        restoreB.remove();
        s.app.destroy();
      }

      // REV18-03 R2: tick-1 taint on empty / invalid / multipin_self_other + IMG_C alone.
      for (const ogMode of ['empty', 'invalid', 'multipin_self_other'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin(), ogMode).toBe('222222');

        ogImgB.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        let extraUrl: HTMLMetaElement | null = null;
        if (ogMode === 'empty') {
          ogUrl.setAttribute('content', '');
        } else if (ogMode === 'invalid') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/');
        } else {
          extraUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        }
        await w16TriggerDetailRemoval(imgB);
        expect(s.visiblePin(), `REV18_03_R2_${ogMode}_t1`).toBeNull();

        extraUrl?.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await w16TriggerDetailRemoval(imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `REV18_03_R2_${ogMode}_blocks_C`);
        ogImgC.remove();
        const chkB = env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/333333/?chkB=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, `REV18_03_R2_${ogMode}_retains_B`);
        chkB.remove();
        s.app.destroy();
      }

      // W18-NOTE-02: immediate 1-tick quarantine on claimed multi-pin conflict + IMG_C alone.
      for (const ogMode of ['multipin_self_other', 'multipin_other_only'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin(), ogMode).toBe('222222');

        ogImgB.remove();
        ogUrl1.setAttribute(
          'content',
          ogMode === 'multipin_self_other'
            ? 'https://www.pinterest.com/pin/222222/'
            : 'https://www.pinterest.com/pin/888888/',
        );
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgB);
        ogUrl2.remove();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18_NOTE_02_${ogMode}_blocks_C`);
        ogImgC.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W18b hidden asymmetries: closes #7a (W18_NEW_8), #7b, #8, #10, #12a, #13, #14a/b, #15, #16, #17, and #19', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];

      // #7a (W18_NEW_8): initial boot claimed 111111 deletes og:url and mounts [IMG_A, IMG_C].
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        ogUrl.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), 'W18_NEW_8_mid').toBeNull();
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18_NEW_8_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // #8: domObserver on [IMG_A, IMG_C] must taint 111111 so swapping to IMG_D alone blocks IMG_D.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        ogImgA.remove();
        ogImgC.remove();
        const ogImgD = env.addMeta('property', 'og:image', imgD);
        await w16TriggerDetailRemoval(imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashD, 'W18b_asym8_blocks_D');
        ogImgD.remove();
        s.app.destroy();
      }

      // #10: poisoned + claimed + tainted 111111 with IMG_C alone under domObserver.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        window.history.pushState({}, '', '/pin/111111/?d9=1');
        await flush();
        ld.remove();
        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18b_asym10_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // #12a: lagging samePinConflictPins 444444 + IMG_C alone under domObserver.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/444444/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        const ogUrlDup = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
        const s = env.start();
        window.history.pushState({}, '', '/pin/444444/?conflict=1');
        await flush();
        ogUrlDup.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18b_asym12a_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // #13 & #19: unclaimed active 222222 + foreign og:url=999999 + blocked IMG_A OR foreign tw:IMG_E.
      for (const variant of ['asym13_blocked_A', 'asym19_foreign_twE'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE =
          variant === 'asym19_foreign_twE' ? env.addMeta('name', 'twitter:image', imgE) : null;
        const s = env.start();
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogImgA.remove();
        twE?.remove();
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const extra =
          variant === 'asym13_blocked_A'
            ? env.addMeta('name', 'twitter:image', imgA)
            : env.addMeta('name', 'twitter:image', imgE);
        await w16TriggerDetailRemoval(imgA);
        extra.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18b_${variant}_blocks_C`);
        ogImgC.remove();
        s.app.destroy();
      }

      // #14a/b: single_prev and single_foreign overflow poisons lagging pinId (depth9 hiding IMG_D).
      for (const kind of ['single_prev', 'single_foreign'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        const target = kind === 'single_prev' ? '111111' : '333333';
        ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${target}/`);
        const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ld.remove();
        env.addMeta('property', 'og:image', imgF);
        ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${target}/`);
        window.history.pushState({}, '', `/pin/${target}/?chk=1`);
        await flush();
        expect(s.visiblePin(), `W18b_asym14_${kind}_poisoned`).toBeNull();
        s.app.destroy();
      }

      // #15: unclaimed poisoned 444444 departing to /alice/board/ with og:url=444444 + IMG_C alone.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/444444/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        const s = env.start();
        ld.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18b_asym15_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // #16: clean claimed 111111 (baseline tw:IMG_E) with og:url=999999 + IMG_C + tw:IMG_E under domObserver.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        twE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18b_asym16_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // #7b: initial-boot claimed 111111 tainted via domObserver, then deletes og:url (state.count === 0) + IMG_C alone.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), 'W18b_asym7b_init').toBe('111111');
        // Taint 111111 via domObserver on [imgA, imgB] (#8) before any SPA nav.
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        await w16TriggerDetailRemoval(imgA);
        ogImgB.remove();
        ogImgA.remove();
        ogUrl.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18b_asym7b_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // #17: genuinely untainted claimed logo-less 111111 lagging on unclaimed 222222 with IMG_C alone under domObserver.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        // Depart with foreign unclaimed og:url=999999 so 111111 stays untainted claimed.
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await w16TriggerDetailRemoval(imgA);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18b_asym17_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W19-R1-01/C1-01, W19-R1-02/C1-02, EXP-04, EXP-09 & W18-A-02(SPC): closes SPC, unclaimed poisoned/tainted, and unclaimed clean departures', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];
      const setHeadOgShape = (
        env: ReturnType<typeof makeSpyApp>,
        ogUrlEl: HTMLMetaElement | null,
        shape: 'self' | 'empty' | 'nonEmptyInvalid' | 'count0' | 'multi_888_999' | 'foreign_888',
        selfId: string,
      ): Element[] => {
        const added: Element[] = [];
        if (shape === 'count0') {
          ogUrlEl?.remove();
        } else if (shape === 'empty') {
          ogUrlEl?.setAttribute('content', '');
        } else if (shape === 'nonEmptyInvalid') {
          ogUrlEl?.setAttribute('content', 'https://www.pinterest.com/');
        } else if (shape === 'self') {
          ogUrlEl?.setAttribute('content', `https://www.pinterest.com/pin/${selfId}/`);
        } else if (shape === 'foreign_888') {
          ogUrlEl?.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
        } else {
          ogUrlEl?.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
          added.push(env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/'));
        }
        return added;
      };
      const makeSpc222 = async (env: ReturnType<typeof makeSpyApp>) => {
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const conflictUrl = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/pin/999999/',
        );
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        expect(s.visiblePin()).toBeNull();
        conflictUrl.remove();
        return { s, ogUrl };
      };

      // W19-R1-01 / W19-C1-01 / EXP-09: SPC 222222 departures.
      for (const dest of ['/alice/board/', '/pin/333333/'] as const) {
        const shapes = [
          'self',
          'empty',
          'nonEmptyInvalid',
          'count0',
          'multi_888_999',
          'foreign_888',
        ] as const;
        for (const shape of shapes) {
          if (dest === '/pin/333333/' && shape === 'foreign_888') {
            continue;
          }
          const label = `W19_SPC_${dest}_${shape}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
          const { s, ogUrl } = await makeSpc222(env);
          const added = setHeadOgShape(env, ogUrl, shape, '222222');
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          window.history.pushState({}, '', dest);
          await flush();
          for (const el of added) {
            el.remove();
          }
          const victimOg =
            shape === 'count0'
              ? env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/')
              : ogUrl;
          victimOg.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
          window.history.pushState({}, '', '/pin/444444/');
          await flush();
          await s.expectBlockedNoProbes(hashC, label);
          ogImgC.remove();
          s.app.destroy();
        }
      }

      // W19-R1-02 / W19-C1-02 / EXP-09: unclaimed poisoned & unclaimed tainted 444444 departures.
      for (const stateKind of ['uncl_poisoned', 'uncl_tainted'] as const) {
        for (const dest of ['/alice/board/', '/pin/222222/'] as const) {
          for (const shape of [
            'empty',
            'nonEmptyInvalid',
            'count0',
            'multi_888_999',
            'foreign_888',
          ] as const) {
            if (dest === '/pin/222222/' && shape === 'foreign_888') {
              continue;
            }
            const label = `W19_${stateKind}_${dest}_${shape}`;
            const env = makeSpyApp('https://www.pinterest.com/pin/444444/');
            const ogUrl = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/444444/',
            );
            let ld: Element | null = null;
            if (stateKind === 'uncl_poisoned') {
              ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
            }
            const s = env.start();
            if (stateKind === 'uncl_poisoned') {
              expect(s.visiblePin(), `${label}_poisoned`).toBeNull();
              ld?.remove();
            } else {
              // Taint unclaimed 444444 cleanly via pushState departure keeping og:url=444444.
              window.history.pushState({}, '', '/alice/board/');
              await flush();
              window.history.pushState({}, '', '/pin/444444/?r=1');
              await flush();
            }
            const added = setHeadOgShape(env, ogUrl, shape, '444444');
            const ogImgC = env.addMeta('property', 'og:image', imgC);
            window.history.pushState({}, '', dest);
            await flush();
            for (const el of added) {
              el.remove();
            }
            const victimOg =
              shape === 'count0'
                ? env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/')
                : ogUrl;
            victimOg.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            await s.expectBlockedNoProbes(hashC, label);
            ogImgC.remove();
            s.app.destroy();
          }
        }
      }

      // EXP-04: unclaimed clean 111111 departing to /alice/board/ with multi_888_999 or nonEmptyInvalid.
      for (const shape of ['multi_888_999', 'nonEmptyInvalid', 'foreign_888'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        const added = setHeadOgShape(env, ogUrl, shape, '111111');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        for (const el of added) {
          el.remove();
        }
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `EXP04_uncl_clean_board_${shape}`);
        ogImgC.remove();
        s.app.destroy();
      }

      // W18-A-02 dest = samePinConflictPins (clean/tainted/poisoned claimed 111111 -> SPC 222222).
      for (const srcState of ['clean', 'tainted', 'poisoned'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        if (srcState === 'poisoned') {
          const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
          window.history.pushState({}, '', '/pin/111111/?p=1');
          await flush();
          ld.remove();
        } else if (srcState === 'tainted') {
          ogImgA.remove();
          window.history.pushState({}, '', '/pin/111111/?t=1');
          await flush();
        }
        // Enter SPC on 222222 (no og:image) then return to 111111.
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        const conflictUrl = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/pin/999999/',
        );
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        conflictUrl.remove();
        const restoreA = srcState === 'clean' ? env.addMeta('property', 'og:image', imgA) : null;
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/?back=1');
        await flush();
        restoreA?.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
        window.history.pushState({}, '', '/pin/222222/?atk=1');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W18A02_destSPC_${srcState}_blocks_C`);
        ogImgC.remove();
        env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W18A02_destSPC_${srcState}_retains_A`);
        s.app.destroy();
      }
    }, 30_000);

    it('W19-R1-03/A-05(Aud)/C2-01, W19-A-01/02(R2), EXP-10, EXP-11 & MIXED_BOARD_333333 sanity', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];
      // W19-C2-01 (12/12 ineligible blocked; 3/3 unclaimed uses Option A to preserve R5-01 ATTACK_ROUTE_POISON m5:2125 & C3-04/F4-OG-02 m5:2645).
      for (const srcState of ['clean', 'tainted', 'poisoned'] as const) {
        for (const destState of [
          'claimed',
          'claimed_tainted',
          'poisoned',
          'samePinConflict',
          'unclaimed',
        ] as const) {
          const label = `W19C201_${srcState}_${destState}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin(), label).toBe('111111');
          ogImgA.remove();
          if (destState !== 'unclaimed') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            let ogImgB: HTMLMetaElement | null = null;
            if (destState === 'claimed' || destState === 'claimed_tainted') {
              ogImgB = env.addMeta('property', 'og:image', imgB);
            }
            window.history.pushState({}, '', '/pin/222222/');
            await flush();
            if (destState === 'claimed_tainted') {
              ogImgB?.remove();
              window.history.pushState({}, '', '/pin/222222/?t=1');
              await flush();
            } else if (destState === 'poisoned') {
              const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
              window.history.pushState({}, '', '/pin/222222/?p=1');
              await flush();
              ld.remove();
            } else if (destState === 'samePinConflict') {
              const cUrl = env.addMeta(
                'property',
                'og:url',
                'https://www.pinterest.com/pin/999999/',
              );
              window.history.pushState({}, '', '/pin/222222/?c=1');
              await flush();
              cUrl.remove();
            }
            ogImgB?.remove();
            const restoreA =
              srcState === 'clean' ? env.addMeta('property', 'og:image', imgA) : null;
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
            window.history.pushState({}, '', '/pin/111111/?ret=1');
            await flush();
            restoreA?.remove();
          }
          if (srcState === 'tainted') {
            window.history.pushState({}, '', '/pin/111111/?t1=1');
            await flush();
          } else if (srcState === 'poisoned') {
            const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
            window.history.pushState({}, '', '/pin/111111/?p1=1');
            await flush();
            ld.remove();
          }
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
          window.history.pushState({}, '', '/pin/222222/?atk=1');
          await flush();
          if (destState === 'unclaimed') {
            // Option A: 222222 is hard-poisoned on single_foreign; clean foreign 888888 stays claimable per R5-01 m5:2125.
            expect(s.visiblePin(), `${label}_222_poisoned`).toBeNull();
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
            window.history.pushState({}, '', '/pin/222222/?rechk=1');
            await flush();
            await s.expectBlockedNoProbes(hashC, `${label}_222_blocks_C`);
          } else {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);
          }
          ogImgC.remove();
          env.addMeta('property', 'og:image', imgA);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/?chkA=1');
          await flush();
          await s.expectBlockedNoProbes(hashA, `${label}_retains_A`);
          s.app.destroy();
        }
      }

      // Positive control: clean 111111 with foreign og:url=888888 navigating directly to /pin/888888/ saves imgC.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
        window.history.pushState({}, '', '/pin/888888/');
        await flush();
        expect(s.visiblePin(), 'CTRL_foreign888_to_888').toBe('888888');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        s.app.destroy();
      }

      // W19-A-01 & W19-A-02 (R2): clean logo-less claimed 111111 -> unclaimed 222222.
      for (const shape of [
        '111_999',
        '888_999',
        '111_invalid',
        'count0',
        'nonEmptyInvalid',
      ] as const) {
        for (const nav of ['pushState', 'replaceState', 'popstate', 'syncDouble'] as const) {
          if (shape !== '111_999' && nav !== 'pushState') {
            continue;
          }
          const label = `W19R2_${shape}_${nav}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin(), label).toBe('111111');
          ogImgA.remove();
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          let extra: Element | null = null;
          if (shape === '111_999') {
            extra = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
          } else if (shape === '888_999') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
            extra = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
          } else if (shape === '111_invalid') {
            extra = env.addMeta('property', 'og:url', 'https://www.pinterest.com/');
          } else if (shape === 'count0') {
            ogUrl.remove();
          } else {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/');
          }
          if (nav === 'pushState') {
            window.history.pushState({}, '', '/pin/222222/');
          } else if (nav === 'replaceState') {
            window.history.replaceState({}, '', '/pin/222222/');
          } else if (nav === 'popstate') {
            winWithHappy.happyDOM?.setURL('https://www.pinterest.com/pin/222222/');
            window.dispatchEvent(new Event('popstate'));
          } else {
            window.history.pushState({}, '', '/pin/222222/');
            extra?.remove();
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
          }
          await flush();
          if (nav !== 'syncDouble') {
            extra?.remove();
            const vOg =
              shape === 'count0'
                ? env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/')
                : ogUrl;
            vOg.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
          }
          await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);
          ogImgC.remove();
          env.addMeta('property', 'og:image', imgA);
          window.history.pushState({}, '', '/pin/333333/?chkA=1');
          await flush();
          await s.expectBlockedNoProbes(hashA, `${label}_retains_A`);
          s.app.destroy();
        }
      }

      // Positive control: pure empty content="" departing clean claimed 111111 -> eligible 222222 allows imgB.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', '');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?s=1');
        await flush();
        expect(s.visiblePin(), 'W19R2_ctrl_empty_allows_B').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }

      // EXP-10: banned og:image (/avatars/foo.jpg) + twitter:image=imgC departing unclaimed clean 111111 -> board.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const avatarMeta = env.addMeta(
          'property',
          'og:image',
          'https://i.pinimg.com/avatars/foo.jpg',
        );
        const twC = env.addMeta('name', 'twitter:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        avatarMeta.remove();
        twC.remove();
        env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'EXP10_banned_avatar_twC_blocks_C');
        s.app.destroy();
      }

      // EXP-11: bidirectional R4-01 control 111111(A, tw:E) <-> 222222(B, tw:E) keeps both clean.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin(), 'EXP11_init_111').toBe('111111');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), 'EXP11_hop_222').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/pin/111111/?back=1');
        await flush();
        expect(s.visiblePin(), 'EXP11_back_111').toBe('111111');
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/?again=1');
        await flush();
        expect(s.visiblePin(), 'EXP11_again_222').toBe('222222');
        s.app.destroy();
      }

      // MIXED_BOARD_333333 sanity (Trap T2): board + 333333 -> 222222 -> 333333 stays allowed.
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), 'W19_MIXED_BOARD_222_null').toBeNull();
        ogUrlBoard.remove();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin(), 'W19_MIXED_BOARD_333_ok').toBe('333333');
        s.app.destroy();
      }
    }, 30_000);

    it('W19-A-01..04(Aud): taints active claimed untainted pin on all !matchesPin early returns and activeHasMixedOwnAndUnowned', async () => {
      const deep9 = [[[[[[[[[imgF]]]]]]]]];
      const runActiveLeakCheck = async (
        label: string,
        setup: (
          env: ReturnType<typeof makeSpyApp>,
          ogUrl2: HTMLMetaElement,
          ogImgB: HTMLMetaElement,
        ) => Promise<() => void>,
        trigger: 'domObs' | 'pushState',
        bootSeed?: '444_poison' | '444_quarX',
      ) => {
        const env = makeSpyApp(
          bootSeed
            ? 'https://www.pinterest.com/pin/444444/'
            : 'https://www.pinterest.com/pin/222222/',
        );
        const ogUrl2 = env.addMeta(
          'property',
          'og:url',
          bootSeed
            ? 'https://www.pinterest.com/pin/444444/'
            : 'https://www.pinterest.com/pin/222222/',
        );
        const ogImgB = env.addMeta(
          'property',
          'og:image',
          bootSeed === '444_quarX' ? w16ImgX : imgB,
        );
        const ldSeed = bootSeed
          ? env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 })
          : null;
        if (bootSeed === '444_poison') {
          ogImgB.remove();
        }
        const s = env.start();
        if (bootSeed) {
          expect(s.visiblePin(), `${label}_boot_444_poisoned`).toBeNull();
          ldSeed?.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          if (!ogImgB.isConnected) {
            document.head.appendChild(ogImgB);
          }
          ogImgB.setAttribute('content', imgB);
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
        }
        expect(s.visiblePin(), `${label}_init`).toBe('222222');
        const cleanup = await setup(env, ogUrl2, ogImgB);
        if (trigger === 'domObs') {
          await w16TriggerDetailRemoval(imgB);
        } else {
          window.history.pushState({}, '', '/pin/222222/?p=1');
          await flush();
        }
        cleanup();
        // Depart directly 222222 -> 333333 carrying og:url=222222 + imgD (NO intermediate
        // same-pin pushState('/pin/222222/?swap=1'), which would mask missing taintActiveIfClaimed
        // or activeHasMixedOwnAndUnowned).
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogImgD = env.addMeta('property', 'og:image', imgD);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin(), `${label}_333_lag_hidden`).toBeNull();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        await s.expectBlockedNoProbes(hashD, `${label}_blocks_D`);
        ogImgD.remove();
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/333333/?chkB=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, `${label}_retains_B`);
        s.app.destroy();
      };

      // W19-A-01: tainted 111111 + imgC, tainted 111111 + imgB + tw:imgE, pre-seeded poisoned 444444 + imgC.
      await runActiveLeakCheck(
        'W19A01_tainted111_C',
        async (env, ogUrl2, ogImgB) => {
          ogImgB.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
          ogImgA.remove();
          window.history.pushState({}, '', '/pin/111111/?t=1');
          await flush();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          const ogImgB2 = env.addMeta('property', 'og:image', imgB);
          window.history.pushState({}, '', '/pin/222222/?back=1');
          await flush();
          ogImgB2.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          return () => {
            ogImgC.remove();
          };
        },
        'domObs',
      );
      await runActiveLeakCheck(
        'W19A01_tainted111_B_twE',
        async (env, ogUrl2, ogImgB) => {
          ogImgB.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const twE = env.addMeta('name', 'twitter:image', imgE);
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
          ogImgA.remove();
          twE.remove();
          window.history.pushState({}, '', '/pin/111111/?t=1');
          await flush();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          const ogImgB2 = env.addMeta('property', 'og:image', imgB);
          window.history.pushState({}, '', '/pin/222222/?back=1');
          await flush();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const twE2 = env.addMeta('name', 'twitter:image', imgE);
          return () => {
            twE2.remove();
            ogImgB2.remove();
          };
        },
        'domObs',
      );
      await runActiveLeakCheck(
        'W19A01_poisoned444_C',
        async (env, ogUrl2, ogImgB) => {
          ogImgB.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          return () => {
            ogImgC.remove();
          };
        },
        'domObs',
        '444_poison',
      );

      // W19-A-02: quarantined tw:w16ImgX and promoted secondaryBaselineOnlyKeys imgE.
      await runActiveLeakCheck(
        'W19A02_quar_twX',
        async (env, ogUrl2, ogImgB) => {
          ogImgB.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
          const twX = env.addMeta('name', 'twitter:image', w16ImgX);
          return () => {
            twX.remove();
          };
        },
        'domObs',
        '444_quarX',
      );
      await runActiveLeakCheck(
        'W19A02_promoted_sec_E',
        async (env, ogUrl2, ogImgB) => {
          // Record imgE as secondaryBaselineOnlyKeys on 111111.
          ogImgB.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const twE = env.addMeta('name', 'twitter:image', imgE);
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
          ogImgA.remove();
          twE.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          const ogImgB2 = env.addMeta('property', 'og:image', imgB);
          window.history.pushState({}, '', '/pin/222222/?back=1');
          await flush();
          ogImgB2.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
          const ogImgE = env.addMeta('property', 'og:image', imgE);
          return () => {
            ogImgE.remove();
          };
        },
        'domObs',
      );

      // W19-A-03: !matchesPin overflow with poisonTarget=111111 !== 222222.
      await runActiveLeakCheck(
        'W19A03_overflow_target111',
        async (env, ogUrl2, ogImgB) => {
          ogImgB.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
          return () => {
            ld.remove();
          };
        },
        'domObs',
      );

      // W19-A-04: activeHasMixedOwnAndUnowned ([imgB, imgC] and imgC + tw:imgB).
      for (const variant of ['prim_BC', 'C_twB'] as const) {
        await runActiveLeakCheck(
          `W19A04_mixed999_${variant}`,
          async (env, ogUrl2, ogImgB) => {
            ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
            const ogImgC = env.addMeta('property', 'og:image', imgC);
            let twB: Element | null = null;
            if (variant === 'C_twB') {
              ogImgB.remove();
              twB = env.addMeta('name', 'twitter:image', imgB);
            }
            return () => {
              twB?.remove();
              ogImgC.remove();
              ogImgB.remove();
            };
          },
          'domObs',
        );
      }
    }, 30_000);

    it('W19-C1-03: blocks 1-tick real-clock domObserver nonEmptyInvalid, deleted count0, and logo-less empty og:url while keeping R6-02', async () => {
      for (const shape of ['nonEmptyInvalid', 'count0', 'empty_logoless'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        if (shape === 'nonEmptyInvalid') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/');
        } else if (shape === 'count0') {
          ogUrl.remove();
        } else {
          ogUrl.setAttribute('content', '');
        }
        await w16TriggerDetailRemoval(imgA);
        expect(s.visiblePin(), `W19C103_${shape}_mid`).toBeNull();
        const vOg =
          shape === 'count0'
            ? env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/')
            : ogUrl;
        vOg.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W19C103_${shape}_blocks_C`);
        ogImgC.remove();
        env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W19C103_${shape}_retains_A`);
        s.app.destroy();
      }

      // Positive control: R6-02 og:url="" with owned secondary twitter:image=imgA preserves imgB on tick 1.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        const twA = env.addMeta('name', 'twitter:image', imgA);
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', '');
        await w16TriggerDetailRemoval(imgA);
        twA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), 'W19C103_ctrl_R602_allows_B').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        ogImgB.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W19-R1-04/C1-05, EXP-02/03/06/07/13: closes unclaimed mixed_or_malformed, single_foreign boot, poisoned/tainted self-URL, SPC reloads, and C1-08 recovery', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];
      // W19-R1-04 / W19-C1-05 / EXP-13: unclaimed 222222 with [888888, 999999] + logo-less imgC.
      for (const mode of ['domObs', 'pushState', 'boot'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        let ogImgC: HTMLMetaElement | null = null;
        if (mode === 'boot') {
          ogImgC = env.addMeta('property', 'og:image', imgC);
        }
        const s = env.start();
        if (mode === 'boot') {
          expect(s.visiblePin(), 'W19R104_boot_init').toBeNull();
        } else {
          ogImgC = env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObs') {
            await w16TriggerDetailRemoval(imgA);
          } else {
            window.history.pushState({}, '', '/pin/222222/?x=1');
            await flush();
          }
        }
        ogUrl2.remove();
        // EXP-13: 222222 must be poisoned even when triggered via domObs.
        if (mode === 'domObs') {
          ogImgC?.remove();
          const ogImgD = env.addMeta('property', 'og:image', imgD);
          ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/?r=1');
          await flush();
          expect(s.visiblePin(), 'EXP13_domObs_poisons_222').toBeNull();
          ogImgD.remove();
          ogImgC = env.addMeta('property', 'og:image', imgC);
        }
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W19R104_${mode}_blocks_C`);
        ogImgC?.remove();
        s.app.destroy();
      }

      // EXP-02: unclaimed poisoned & unclaimed tainted 444444 with self og:url=444444 + imgC alone.
      for (const kind of ['poisoned', 'tainted'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/444444/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        let ld: Element | null = null;
        if (kind === 'poisoned') {
          ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        }
        const s = env.start();
        if (kind === 'poisoned') {
          ld?.remove();
        } else {
          window.history.pushState({}, '', '/alice/board/');
          await flush();
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/444444/?r=1');
        await flush();
        expect(s.visiblePin(), `EXP02_${kind}_self_null`).toBeNull();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `EXP02_${kind}_blocks_C`);
        ogImgC.remove();
        s.app.destroy();
      }

      // EXP-03: initial boot /pin/222222/ with single_foreign og:url=888888 + imgC alone.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        expect(s.visiblePin(), 'EXP03_init_null').toBeNull();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'EXP03_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // EXP-06: 2nd recoverable SPC conflict carrying imgC alone.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const c1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        c1.remove();
        const c2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?c=2');
        await flush();
        c2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'EXP06_2nd_spc_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // EXP-07: SPC 222222 arriving from 111111 with single_prev og:url=111111 + imgC.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const c1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        c1.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?back=1');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'EXP07_spc_single_prev_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }
    }, 30_000);

    it('W19-C1-04/NOTE-01/M-02/EXP-08/M-03: dedicated CLQO suite, :1488 poisoned guard, and 501-overflow clearing', async () => {
      const deep9 = [[[[[[[[[imgE]]]]]]]]];
      const makeSeqHash = (i: number) =>
        `11223344556677889900aabbccdd${i.toString(16).padStart(4, '0')}`;
      const makeClqoOn222 = async () => {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await remountMain();
        return { env, s, ogUrl, ogImgC };
      };
      const assert333PoisonedAndCBlocked = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        ogUrl: HTMLMetaElement,
        ogImgC: HTMLMetaElement,
        label: string,
      ) => {
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);
        ogImgC.remove();
        env.addMeta('property', 'og:image', imgD);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        expect(s.visiblePin(), `${label}_poisons_333`).toBeNull();
      };

      // (1) Unrelated hop 222222 -> 444444(444444, imgF) -> 333333(111111, imgC) clears CLQO.
      {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        ogImgC.remove();
        const ogImgF = env.addMeta('property', 'og:image', imgF);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        ogImgF.remove();
        const ogImgC2 = env.addMeta('property', 'og:image', imgC);
        await assert333PoisonedAndCBlocked(env, s, ogUrl, ogImgC2, 'CLQO_unrelated_444');
        s.app.destroy();
      }

      // (2) 222222 claiming imgB clears CLQO.
      {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        ogImgC.remove();
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?claim=1');
        await flush();
        expect(s.visiblePin(), 'CLQO_222_claims_B').toBe('222222');
        ogImgB.remove();
        const ogImgC2 = env.addMeta('property', 'og:image', imgC);
        await assert333PoisonedAndCBlocked(env, s, ogUrl, ogImgC2, 'CLQO_after_claim_B');
        s.app.destroy();
      }

      // (3) EXP-08: same-pin reload with keys=[] clears CLQO.
      {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        ogImgC.remove();
        window.history.pushState({}, '', '/pin/222222/?empty=1');
        await flush();
        const ogImgC2 = env.addMeta('property', 'og:image', imgC);
        await assert333PoisonedAndCBlocked(env, s, ogUrl, ogImgC2, 'EXP08_samepin_empty_clears');
        s.app.destroy();
      }

      // (4) Double-handoff R2-01 P2 preserves CLQO across single hop then consumes (333 gets D, 444 poisoned).
      {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'CLQO_P2_blocks_C');
        ogImgC.remove();
        const ogImgD = env.addMeta('property', 'og:image', imgD);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?ok=1');
        await flush();
        expect(s.visiblePin(), 'CLQO_P2_333_gets_D').toBe('333333');
        ogImgD.remove();
        const ogImgC2 = env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        ogImgC2.remove();
        env.addMeta('property', 'og:image', imgF);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/?r=1');
        await flush();
        expect(s.visiblePin(), 'CLQO_P2_444_poisoned').toBeNull();
        s.app.destroy();
      }

      // (5) 2nd domObs consumes CLQO.
      {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        await new Promise((resolve) => setTimeout(resolve, 220));
        await remountMain();
        await assert333PoisonedAndCBlocked(env, s, ogUrl, ogImgC, 'CLQO_2nd_domObs');
        s.app.destroy();
      }

      // (6) W19-NOTE-01 / W19-M-02: 501 overflow (remaining=501, remaining=0, poisonTarget=undefined) clears CLQO on 222222 without navigating.
      for (const ovKind of ['rem501', 'rem0_deep9', 'target_undef'] as const) {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        const added: Element[] = [];
        if (ovKind === 'rem501') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          for (let i = 1; i <= 501; i++) {
            added.push(
              env.addMeta(
                'property',
                'og:image',
                `https://i.pinimg.com/736x/aa/bb/${makeSeqHash(i)}.jpg`,
              ),
            );
          }
        } else if (ovKind === 'rem0_deep9') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          added.push(env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 }));
        } else {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
          added.push(env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/'));
          added.push(env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 }));
        }
        await new Promise((resolve) => setTimeout(resolve, 220));
        await remountMain();
        for (const el of added) {
          el.remove();
        }
        await assert333PoisonedAndCBlocked(env, s, ogUrl, ogImgC, `CLQO_ov_${ovKind}`);
        s.app.destroy();
      }

      // (7) W19_NEW_15 (:1580): poisoned + claimed + tainted 111111 -> 222222 -> 333333(111111, imgC) hits single_foreign, blocks C, and poisons 333333 (with unquarantined imgD).
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        window.history.pushState({}, '', '/pin/111111/?p=1');
        await flush();
        ld.remove();
        ogImgA.remove();
        // Hop through 222222 so lastDistinctPinId='222222' and og:url=111111 classifies as single_foreign.
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await assert333PoisonedAndCBlocked(env, s, ogUrl, ogImgC, 'W19_NEW_15_1488');
        s.app.destroy();
      }
    }, 30_000);

    it('W19-M-01/M-03, EXP-12a/b & R1 nit: body_ldjson W18-C2-02/03, #9/#12b/#18, 501-tag single_foreign/prev overflow, and taint order', async () => {
      const deep9 = [[[[[[[[[imgD]]]]]]]]];
      const makeSeqHash = (i: number) =>
        `22334455667788990011aabbccdd${i.toString(16).padStart(4, '0')}`;

      // body_ldjson for W18-C2-02 & W18-C2-03 with owner retention.
      for (const variant of ['C2_02', 'C2_03_invalid'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const sec = w16MountSecondary(env, 'body_ldjson', variant === 'C2_02' ? imgC : imgA);
        let ogImgC: HTMLMetaElement | null = null;
        if (variant === 'C2_03_invalid') {
          ogImgA.remove();
          ogImgC = env.addMeta('property', 'og:image', imgC);
          ogUrl.setAttribute('content', 'https://www.pinterest.com/');
        }
        await w16TriggerDetailRemoval(imgA);
        sec.remove();
        if (variant === 'C2_02') {
          ogImgA.remove();
          ogImgC = env.addMeta('property', 'og:image', imgC);
        }
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W19M03_body_ldjson_${variant}_blocks_C`);
        ogImgC?.remove();
        env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/333333/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, `W19M03_body_ldjson_${variant}_retains_A`);
        s.app.destroy();
      }

      // #9 (:1806), #12b (:1707), #18 (:1552).
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twA = env.addMeta('name', 'twitter:image', imgA);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        twA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W19M03_9_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twA = env.addMeta('name', 'twitter:image', imgA);
        await w16TriggerDetailRemoval(imgA);
        twA.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W19M03_12b_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        expect(s.visiblePin(), 'W19M03_18_init_null').toBeNull();
        ld.remove();
        ogUrl2.remove();
        for (const victim of ['222222', '333333', '444444'] as const) {
          ogImgC.remove();
          const ogImgF = env.addMeta('property', 'og:image', imgF);
          ogUrl1.setAttribute('content', `https://www.pinterest.com/pin/${victim}/`);
          window.history.pushState({}, '', `/pin/${victim}/?r=1`);
          await flush();
          expect(s.visiblePin(), `W19M03_18_poisons_${victim}`).toBeNull();
          ogImgF.remove();
        }
        s.app.destroy();
      }

      // EXP-12a/b: 501 og:image meta tags on single_foreign and single_prev poison target & block imgC.
      for (const mode of ['single_foreign', 'single_prev'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        const added: Element[] = [];
        ogUrl.setAttribute(
          'content',
          mode === 'single_foreign'
            ? 'https://www.pinterest.com/pin/888888/'
            : 'https://www.pinterest.com/pin/111111/',
        );
        for (let i = 1; i <= 501; i++) {
          added.push(
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/cc/dd/${makeSeqHash(i)}.jpg`,
            ),
          );
        }
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        for (const el of added) {
          el.remove();
        }
        const ogImgF = env.addMeta('property', 'og:image', imgF);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        expect(s.visiblePin(), `EXP12_${mode}_poisons_222`).toBeNull();
        ogImgF.remove();
        s.app.destroy();
      }

      // W19-M-01: evict claimed+poisoned 111111 from taintedOgPinIds via 500 unclaimed tainted pins, then re-enter with imgC.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
        window.history.pushState({}, '', '/pin/111111/?p=1');
        await flush();
        ld.remove();
        ogImgA.remove();
        for (let i = 0; i < 500; i++) {
          const id = String(700000 + i);
          ogUrl.setAttribute('content', `https://www.pinterest.com/pin/${id}/`);
          window.history.pushState({}, '', `/pin/${id}/`);
        }
        await flush();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/111111/?r=1');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W19M01_taint_order_blocks_C');
        ogImgC.remove();
        s.app.destroy();
      }

      // W18-C1-04 nit: 500Q+1C mixed overflow retains hashA/hashB ownership and clears cleanLagOriginPinId.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        ogImgA.remove();
        // Pre-quarantine 500 unique keys via board departure so 500Q+1C has remaining=[imgC].
        const quarUrls: string[] = [];
        const quarEls: Element[] = [];
        for (let i = 0; i < 500; i += 1) {
          const hex = (0x94000 + i).toString(16).padStart(32, '0');
          const url = `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`;
          quarUrls.push(url);
          quarEls.push(env.addMeta('property', 'og:image', url));
        }
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        for (const el of quarEls) el.remove();
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        ogImgB.remove();
        const reMount: Element[] = [];
        for (const url of quarUrls) {
          reMount.push(env.addMeta('property', 'og:image', url));
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/222222/?ov=1');
        await flush();
        for (const el of reMount) el.remove();
        ogUrl2.remove();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/555555/');
        window.history.pushState({}, '', '/pin/555555/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W18_C1_04_nit_555_blocks_C');
        ogImgC.remove();
        const chkA = env.addMeta('property', 'og:image', imgA);
        window.history.pushState({}, '', '/pin/555555/?chkA=1');
        await flush();
        await s.expectBlockedNoProbes(hashA, 'W18_C1_04_nit_retains_A');
        chkA.remove();
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/555555/?chkB=1');
        await flush();
        await s.expectBlockedNoProbes(hashB, 'W18_C1_04_nit_retains_B');
        s.app.destroy();
      }
    }, 30_000);

    it('W20-R1-01/A-01/C1-01/C2-03: locks f3Og02Mixed exact keyset, claimed prev, early returns, and same-microtask C->D while keeping F3-OG-02', async () => {
      const hashDeep9 = 'd9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9';
      const imgDeep9 = `https://i.pinimg.com/736x/d9/d9/${hashDeep9}.jpg`;
      const deep9Safe = [[[[[[[[[imgDeep9]]]]]]]]];
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const setupF3 = async () => {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        return { env, s, ogUrl1, ogUrl2, ogImg };
      };
      const finishTo333AndBlock = async (
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        ogUrl1: HTMLMetaElement,
        ogUrl2: HTMLMetaElement,
        ogImg: HTMLMetaElement,
        victimImg: string,
        victimHash: string,
        label: string,
      ) => {
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        ogImg.setAttribute('content', victimImg);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(victimHash, label);
      };

      // Positive control: exact F3-OG-02 m5:2759 stays allowed.
      {
        const { env, s, ogUrl1, ogUrl2 } = await setupF3();
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin(), 'W20_F3_exact_ctrl').toBe('333333');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        s.app.destroy();
      }

      // Unclaimed prev 111 (primary C and secondary tw:D).
      for (const withTwD of [false, true] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        const twD = withTwD ? env.addMeta('name', 'twitter:image', imgD) : null;
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        twD?.remove();
        await finishTo333AndBlock(
          s,
          ogUrl1,
          ogUrl2,
          ogImgC,
          withTwD ? imgD : imgC,
          withTwD ? hashD : hashC,
          withTwD ? 'W20_A01_unclaimed_prev_twD' : 'W20_C203_unclaimed_prev_111',
        );
        s.app.destroy();
      }

      // domObs swap C->D after flush (BUG1f / W20-R1-01 / W20-C2-03a / W21-R2-02) blocks D and C.
      {
        const { s, ogUrl1, ogUrl2, ogImg } = await setupF3();
        ogImg.setAttribute('content', imgD);
        await triggerSingleDomObsTick();
        await finishTo333AndBlock(
          s,
          ogUrl1,
          ogUrl2,
          ogImg,
          imgD,
          hashD,
          'W20_R101_postFlush_swap_C_to_D_blocks_D',
        );
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_R101_postFlush_swap_C_to_D_blocks_C');
        s.app.destroy();
      }

      // Same-microtask swap C->D BEFORE queueMicrotask runs detailButton.update (app.ts:3103) quarantines BOTH D and C.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        // Mutate BEFORE await flush() without removing <main> so queueMicrotask's detailButton.update
        // evaluates isF3Og02MixedLag while allowLagGrace is true (no post-flush MO masks keyset mutations).
        ogImg.setAttribute('content', imgD);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 10));
        await finishTo333AndBlock(
          s,
          ogUrl1,
          ogUrl2,
          ogImg,
          imgD,
          hashD,
          'W20_R101_sameMicrotask_swap_C_to_D_blocks_D',
        );
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_R101_sameMicrotask_swap_C_to_D_blocks_C');
        s.app.destroy();
      }

      // domObs add tw:D (W20-A-01) blocks D and C.
      {
        const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3();
        const twD = env.addMeta('name', 'twitter:image', imgD);
        await triggerSingleDomObsTick();
        twD.remove();
        await finishTo333AndBlock(s, ogUrl1, ogUrl2, ogImg, imgD, hashD, 'W20_A01_domObs_add_twD');
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_A01_domObs_add_twD_blocks_C');
        s.app.destroy();
      }

      // BUG1e: empty images on [111, 222] transition then domObs adds imgD.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        ogImgA.remove();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        const ogImgD = env.addMeta('property', 'og:image', imgD);
        await triggerSingleDomObsTick();
        await finishTo333AndBlock(
          s,
          ogUrl1,
          ogUrl2,
          ogImgD,
          imgD,
          hashD,
          'W20_C101_BUG1e_empty_then_D',
        );
        s.app.destroy();
      }

      // BUG1, BUG1b, BUG1c, BUG1d, BUG1g stale-flag clearing across matchesPin & !matchesPin early returns.
      // (Variant labels keep Wave 19 line numbers: 1727 -> quar/secBase early return, 1718 -> overflow, 1800 -> shouldQuarantineStatePin.)
      for (const variant of [
        'BUG1_matchesPin_withC',
        'BUG1b_matchesPin_noImg',
        'BUG1c_earlyRet1727_quarX',
        'BUG1d_earlyRet1718_overflow',
        'BUG1g_earlyRet1800_poisoned444',
      ] as const) {
        const isSeeded444 =
          variant === 'BUG1c_earlyRet1727_quarX' || variant === 'BUG1g_earlyRet1800_poisoned444';
        const env = makeSpyApp(
          isSeeded444
            ? 'https://www.pinterest.com/pin/444444/'
            : 'https://www.pinterest.com/pin/111111/',
        );
        const ogUrl1 = env.addMeta(
          'property',
          'og:url',
          isSeeded444
            ? 'https://www.pinterest.com/pin/444444/'
            : 'https://www.pinterest.com/pin/111111/',
        );
        const ogImg = env.addMeta(
          'property',
          'og:image',
          variant === 'BUG1c_earlyRet1727_quarX' ? w16ImgX : imgA,
        );
        const ldSeed = isSeeded444
          ? env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9Safe })
          : null;
        if (variant === 'BUG1g_earlyRet1800_poisoned444') {
          ogImg.remove();
        }
        const s = env.start();
        if (isSeeded444) {
          ldSeed?.remove();
          ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          if (!ogImg.isConnected) document.head.appendChild(ogImg);
          ogImg.setAttribute('content', imgA);
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
          expect(s.visiblePin(), `W20_C101_${variant}_111_clean`).toBe('111111');
        }
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();

        const extra: Element[] = [];
        if (variant === 'BUG1_matchesPin_withC') {
          ogUrl1.remove();
        } else if (variant === 'BUG1b_matchesPin_noImg') {
          ogUrl1.remove();
          ogImg.remove();
        } else if (variant === 'BUG1c_earlyRet1727_quarX') {
          extra.push(env.addMeta('name', 'twitter:image', w16ImgX));
        } else if (variant === 'BUG1d_earlyRet1718_overflow') {
          for (let i = 0; i < 501; i += 1) {
            const hex = (0x95000 + i).toString(16).padStart(32, '0');
            extra.push(
              env.addMeta(
                'property',
                'og:image',
                `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
              ),
            );
          }
        } else {
          ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
          ogUrl2.remove();
        }
        await triggerSingleDomObsTick();
        for (const el of extra) el.remove();
        if (!ogUrl1.isConnected) document.head.appendChild(ogUrl1);
        if (!ogUrl2.isConnected) document.head.appendChild(ogUrl2);
        if (!ogImg.isConnected) document.head.appendChild(ogImg);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgD);
        await triggerSingleDomObsTick();
        await finishTo333AndBlock(s, ogUrl1, ogUrl2, ogImg, imgD, hashD, `W20_C101_${variant}`);
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W20_C101_${variant}_blocks_C`);
        s.app.destroy();
      }
    }, 30_000);

    it('W20-R2-01/C1-02/C2-01 (part 1) & NEW-3/4/5: blocks unclaimed poisoned/tainted/clean invalid/empty/count0 under domObs & pushState', async () => {
      const hashDeep9 = 'd9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9';
      const imgDeep9 = `https://i.pinimg.com/736x/d9/d9/${hashDeep9}.jpg`;
      const deep9Safe = [[[[[[[[[imgDeep9]]]]]]]]];
      const hashH = '89898989898989898989898989898989';
      const imgH = `https://i.pinimg.com/736x/89/89/${hashH}.jpg`;
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };

      // All 9 W20-R2-01 rows × {domObs, pushState}.
      for (const stateKind of ['postSpaPoisoned', 'bootPoisoned', 'postSpaTainted'] as const) {
        for (const shape of ['count0', 'empty', 'nonEmptyInvalid'] as const) {
          for (const mode of ['domObs', 'pushState'] as const) {
            const label = `W20_R201_${stateKind}_${shape}_${mode}`;
            const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
            let ogUrl: HTMLMetaElement | null = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/222222/',
            );
            let ld: Element | null = null;
            if (stateKind === 'bootPoisoned') {
              ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9Safe });
            }
            const s = env.start();
            if (stateKind === 'bootPoisoned') {
              ld?.remove();
            } else if (stateKind === 'postSpaPoisoned') {
              ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9Safe });
              window.history.pushState({}, '', '/pin/222222/?p=1');
              await flush();
              ld.remove();
            } else {
              window.history.pushState({}, '', '/alice/board/');
              await flush();
              window.history.pushState({}, '', '/pin/222222/?t=1');
              await flush();
            }
            if (shape === 'count0') {
              ogUrl.remove();
              ogUrl = null;
            } else if (shape === 'empty') {
              ogUrl.setAttribute('content', '');
            } else {
              ogUrl.setAttribute('content', 'https://www.pinterest.com/');
            }
            env.addMeta('property', 'og:image', imgC);
            if (mode === 'domObs') {
              await triggerSingleDomObsTick();
            } else {
              window.history.pushState({}, '', '/pin/222222/?atk=1');
              await flush();
            }
            const vOg = ogUrl ?? env.addMeta('property', 'og:url', '');
            vOg.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
            window.history.pushState({}, '', '/pin/333333/');
            await flush();
            await s.expectBlockedNoProbes(hashC, label);
            s.app.destroy();
          }
        }
      }

      // BUG3_clean_uncl_nonEmptyInvalid & BUG8_poisoned222_empty_imgC_twH & NEW-3 ["222",""]/["888",""].
      for (const mode of ['domObs', 'pushState'] as const) {
        // BUG3
        {
          const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
          const s = env.start();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/');
          env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObs') await triggerSingleDomObsTick();
          else {
            window.history.pushState({}, '', '/pin/222222/?atk=1');
            await flush();
          }
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W20_C102_BUG3_${mode}`);
          s.app.destroy();
        }
        // BUG8
        {
          const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
          const ld = env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9Safe });
          const s = env.start();
          ld.remove();
          ogUrl.setAttribute('content', '');
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          const twH = env.addMeta('name', 'twitter:image', imgH);
          if (mode === 'domObs') await triggerSingleDomObsTick();
          else {
            window.history.pushState({}, '', '/pin/222222/?atk=1');
            await flush();
          }
          twH.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W20_C102_BUG8_${mode}_C`);
          ogImgC.remove();
          env.addMeta('property', 'og:image', imgH);
          window.history.pushState({}, '', '/pin/333333/?h=1');
          await flush();
          await s.expectBlockedNoProbes(hashH, `W20_C102_BUG8_${mode}_H`);
          s.app.destroy();
        }
        // NEW-3: ["222",""] and ["888",""]
        for (const pinInMeta of ['222222', '888888'] as const) {
          const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
          const ogUrl = env.addMeta(
            'property',
            'og:url',
            `https://www.pinterest.com/pin/${pinInMeta}/`,
          );
          const s = env.start();
          const emptyUrl = env.addMeta('property', 'og:url', '');
          env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObs') await triggerSingleDomObsTick();
          else {
            window.history.pushState({}, '', '/pin/222222/?atk=1');
            await flush();
          }
          emptyUrl.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W20_NEW3_${pinInMeta}_${mode}`);
          s.app.destroy();
        }
      }

      // NEW-4: boot | SPC | count0 | domObs.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const cUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        await triggerSingleDomObsTick(); // enters SPC without SPA navigation (hasSpaNavigated === false)
        cUrl.remove();
        ogUrl.remove();
        env.addMeta('property', 'og:image', imgC);
        await triggerSingleDomObsTick(); // hits matchesPin === true with count === 0
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_NEW4_boot_SPC_count0_domObs');
        s.app.destroy();
      }

      // NEW-5: claimed untainted pin with keys=[] on matchesPin===true domObs taints before imgC arrives.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const ogImgB = env.addMeta('property', 'og:image', imgB);
        const s = env.start();
        expect(s.visiblePin()).toBe('222222');
        ogImgB.remove();
        await triggerSingleDomObsTick(); // keys === [] -> taints 222222
        env.addMeta('property', 'og:image', imgC);
        await triggerSingleDomObsTick(); // tainted 222222 quarantines imgC
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_NEW5_claimed_empty_keys_domObs');
        s.app.destroy();
      }
    }, 30_000);

    it('W20-C2-01/C1-02 (part 2 — SPC), W20-C2-02, T10, NEW-7 & NEW-8: closes SPC leaks while keeping C1-08 recovery', async () => {
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };

      // W20-C2-01 SPC rows (empty, count0, nonEmptyInvalid incl. BUG6b) × {domObs, pushState}.
      for (const shape of ['empty', 'count0', 'nonEmptyInvalid'] as const) {
        for (const mode of ['domObs', 'pushState'] as const) {
          const env = makeSpyApp('https://www.pinterest.com/pin/444444/');
          let ogUrl: HTMLMetaElement | null = env.addMeta(
            'property',
            'og:url',
            'https://www.pinterest.com/pin/444444/',
          );
          const s = env.start();
          const cUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
          window.history.pushState({}, '', '/pin/444444/?conflict=1');
          await flush();
          cUrl.remove();
          if (shape === 'count0') {
            ogUrl.remove();
            ogUrl = null;
          } else if (shape === 'empty') {
            ogUrl.setAttribute('content', '');
          } else {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/');
          }
          env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObs') await triggerSingleDomObsTick();
          else {
            window.history.pushState({}, '', '/pin/444444/?atk=1');
            await flush();
          }
          const vOg = ogUrl ?? env.addMeta('property', 'og:url', '');
          vOg.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W20_C201_SPC_${shape}_${mode}`);
          s.app.destroy();
        }
      }

      // BUG6a: 2nd SPC conflict [222, 888] + imgD × {domObs, pushState}.
      for (const mode of ['domObs', 'pushState'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const c1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        c1.remove();
        const c2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
        env.addMeta('property', 'og:image', imgD);
        if (mode === 'domObs') await triggerSingleDomObsTick();
        else {
          window.history.pushState({}, '', '/pin/222222/?conflict=2');
          await flush();
        }
        c2.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashD, `W20_C102_BUG6a_${mode}`);
        s.app.destroy();
      }

      // W20-C2-02 & T10: 1st recoverable SPC conflict [222, 999] + logo-less imgC × {domObs, pushState} -> 333 blocks C.
      for (const mode of ['domObs', 'pushState'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const c1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        env.addMeta('property', 'og:image', imgC);
        if (mode === 'domObs') await triggerSingleDomObsTick();
        else {
          window.history.pushState({}, '', '/pin/222222/?conflict=1');
          await flush();
        }
        c1.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `W20_C202_T10_SPC_1st_${mode}_to_333`);
        s.app.destroy();
      }

      // Positive control: C1-08 recovery stays intact.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const c1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/?conflict=1');
        await flush();
        expect(s.visiblePin()).toBeNull();
        c1.remove();
        env.addMeta('property', 'og:image', imgB);
        window.history.pushState({}, '', '/pin/222222/?conflict=0');
        await flush();
        expect(s.visiblePin(), 'W20_C108_recovery_ctrl').toBe('222222');
        s.app.destroy();
      }

      // NEW-7: domObs single_foreign poisons unclaimed 222222 (Option A parity).
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await triggerSingleDomObsTick();
        ogImgC.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:image', imgD);
        window.history.pushState({}, '', '/pin/222222/?chk=1');
        await flush();
        expect(s.visiblePin(), 'W20_NEW7_single_foreign_poisons_222').toBeNull();
        s.app.destroy();
      }

      // NEW-8: unclaimed untainted 111 -> board -> 222 domObs single_prev quarantines imgC.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/alice/board/');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgC);
        await triggerSingleDomObsTick();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_NEW8_uncl_111_board_222_domObs');
        s.app.destroy();
      }
    }, 30_000);

    it('W20-R1-02: blocks UNCL_222_{222,888}_INVALID_*, MIXED_BOARD_333_TO_444, and 111->board->222 while keeping MIXED_BOARD_333333', async () => {
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };

      for (const pinInMeta of ['222222', '888888'] as const) {
        for (const mode of ['domObs', 'pushState'] as const) {
          const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
          const ogUrl = env.addMeta(
            'property',
            'og:url',
            `https://www.pinterest.com/pin/${pinInMeta}/`,
          );
          const s = env.start();
          const invUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/');
          env.addMeta('property', 'og:image', imgC);
          if (mode === 'domObs') await triggerSingleDomObsTick();
          else {
            window.history.pushState({}, '', '/pin/222222/?inv=1');
            await flush();
          }
          invUrl.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W20_R102_${pinInMeta}_${mode}_to_333`);
          if (pinInMeta === '888888') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
            window.history.pushState({}, '', '/pin/888888/');
            await flush();
            await s.expectBlockedNoProbes(hashC, `W20_R102_${pinInMeta}_${mode}_to_888`);
          }
          s.app.destroy();
        }
      }

      // MIXED_BOARD_333_TO_444 blocked.
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        const ogUrlC = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        ogUrlBoard.remove();
        ogUrlC.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_R102_MIXED_BOARD_333_TO_444');
        s.app.destroy();
      }

      // 111 -> board -> 222([board, 333], C) -> 333 blocked (lastDistinctPinId !== undefined).
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const s = env.start();
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/alice/board/');
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        const ogUrlC = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl1.remove();
        ogUrlC.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_R102_111_board_222_to_333');
        s.app.destroy();
      }

      // Positive control: MIXED_BOARD_333333 stays allowed.
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        ogUrlBoard.remove();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin(), 'W20_MIXED_BOARD_333333_ctrl').toBe('333333');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W20-C1-03/04 & NEW-6: clears CLQO and cleanLagOriginPinId on empty/unrelated/matchesPin domObs while preserving R2-01 P2 & CL_DIST9d', async () => {
      const hashDeep9 = 'd9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9';
      const imgDeep9 = `https://i.pinimg.com/736x/d9/d9/${hashDeep9}.jpg`;
      const deep9Safe = [[[[[[[[[imgDeep9]]]]]]]]];
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const makeClqoOn222 = async () => {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogImgA.remove();
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        await remountMain();
        return { env, s, ogUrl, ogImgC };
      };
      const assert333Poisoned = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        ogUrl: HTMLMetaElement,
        ogImgC: HTMLMetaElement,
        label: string,
      ) => {
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, `${label}_blocks_C`);
        ogImgC.remove();
        env.addMeta('property', 'og:image', imgD);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?r=1');
        await flush();
        expect(s.visiblePin(), `${label}_poisons_333`).toBeNull();
      };

      // W20-C1-03 (empty [888, 999]), W20-C1-04 (clean 444/imgF), NEW-6 (444/[], "", count0, invalid, 111/[], matchesPin 222/[]).
      for (const variant of [
        'empty_888_999',
        'clean_444_imgF',
        'empty_444',
        'empty_ogurl',
        'count0',
        'invalid',
        'empty_111',
        'matchesPin_222_empty',
      ] as const) {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        ogImgC.remove();
        const added: Element[] = [];
        let removedOgUrl = false;
        if (variant === 'empty_888_999') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
          added.push(env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/'));
        } else if (variant === 'clean_444_imgF') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
          added.push(env.addMeta('property', 'og:image', imgF));
        } else if (variant === 'empty_444') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        } else if (variant === 'empty_ogurl') {
          ogUrl.setAttribute('content', '');
        } else if (variant === 'count0') {
          ogUrl.remove();
          removedOgUrl = true;
        } else if (variant === 'invalid') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/');
        } else if (variant === 'empty_111') {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        } else {
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        }
        await triggerSingleDomObsTick();
        for (const el of added) el.remove();
        const ogUrlRestored = removedOgUrl ? env.addMeta('property', 'og:url', '') : ogUrl;
        const ogImgC2 = env.addMeta('property', 'og:image', imgC);
        await assert333Poisoned(env, s, ogUrlRestored, ogImgC2, `W20_CLQO_${variant}`);
        s.app.destroy();
      }

      // cleanLagOriginPinId cleared by poisoned 444/imgF and empty 111/[] domObs.
      for (const variant of ['poisoned_444_imgF', 'empty_111'] as const) {
        const isSeeded444 = variant === 'poisoned_444_imgF';
        const env = makeSpyApp(
          isSeeded444
            ? 'https://www.pinterest.com/pin/444444/'
            : 'https://www.pinterest.com/pin/111111/',
        );
        const ogUrl = env.addMeta(
          'property',
          'og:url',
          isSeeded444
            ? 'https://www.pinterest.com/pin/444444/'
            : 'https://www.pinterest.com/pin/111111/',
        );
        const ldSeed = isSeeded444
          ? env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9Safe })
          : null;
        const ogImgA = isSeeded444 ? null : env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        if (isSeeded444) {
          ldSeed?.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const a2 = env.addMeta('property', 'og:image', imgA);
          window.history.pushState({}, '', '/pin/111111/');
          await flush();
          expect(s.visiblePin(), 'W20_clOrigin_poisoned_444_111_clean').toBe('111111');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          a2.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
          const fEl = env.addMeta('property', 'og:image', imgF);
          await triggerSingleDomObsTick();
          fEl.remove();
        } else {
          expect(s.visiblePin()).toBe('111111');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          ogImgA?.remove();
          await triggerSingleDomObsTick();
        }
        const ogImgC = env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        await triggerSingleDomObsTick();
        await assert333Poisoned(env, s, ogUrl, ogImgC, `W20_clOrigin_${variant}`);
        s.app.destroy();
      }

      // Positive control: R2-01 P2 single-hop still works (333 gets D, 444 poisoned).
      {
        const { env, s, ogUrl, ogImgC } = await makeClqoOn222();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W20_R201P2_ctrl_blocks_C');
        ogImgC.remove();
        const ogImgD = env.addMeta('property', 'og:image', imgD);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/?ok=1');
        await flush();
        expect(s.visiblePin(), 'W20_R201P2_ctrl_333_gets_D').toBe('333333');
        ogImgD.remove();
        const ogImgC2 = env.addMeta('property', 'og:image', imgC);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        window.history.pushState({}, '', '/pin/444444/');
        await flush();
        ogImgC2.remove();
        env.addMeta('property', 'og:image', imgF);
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        window.history.pushState({}, '', '/pin/444444/?r=1');
        await flush();
        expect(s.visiblePin(), 'W20_R201P2_ctrl_444_poisoned').toBeNull();
        s.app.destroy();
      }

      // Positive control: CL_DIST9d_logo_true_domObs_on_B_before_sync still works.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const twE = env.addMeta('name', 'twitter:image', imgE);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        ogImg.setAttribute('content', imgB);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await w16TriggerDetailRemoval(imgA);
        twE.remove();
        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        await remountMain();
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(s.visiblePin(), 'W20_CL_DIST9d_logo_true_ctrl').toBe('222222');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashB))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W21b-1 (W21-A-01/R1-01/C1-01a): clears and quarantines f3Og02Mixed on overflow dropping C (ATK1 & BUG1d2/d3)', async () => {
      const hashD9_1 = 'd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1';
      const imgD9_1 = `https://i.pinimg.com/736x/d1/d1/${hashD9_1}.jpg`;
      const deep9_1 = [[[[[[[[[imgD9_1]]]]]]]]];
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const setupF3 = async () => {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        return { env, s, ogUrl1, ogUrl2, ogImg };
      };
      const checkVictimC = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        extras: Element[],
        ogUrl1: HTMLMetaElement,
        ogUrl2: HTMLMetaElement,
        label: string,
      ) => {
        for (const el of extras) el.remove();
        if (ogUrl1.isConnected) ogUrl1.remove();
        if (!ogUrl2.isConnected) document.head.appendChild(ogUrl2);
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, label);
      };

      for (const target of ['pin222_111_222', 'single_444', 'undef_888_999'] as const) {
        for (const ovKind of ['deep9', 'list501'] as const) {
          for (const trigger of ['domObs', 'pushState'] as const) {
            const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3();
            ogImg.remove();
            if (target === 'single_444') {
              ogUrl1.remove();
              ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
            } else if (target === 'undef_888_999') {
              ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
              ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
            }
            const extras: Element[] = [];
            if (ovKind === 'deep9') {
              extras.push(env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9_1 }));
            } else {
              const base = trigger === 'domObs' ? 0x96000 : 0x97000;
              for (let i = 0; i < 501; i += 1) {
                const hex = (base + i).toString(16).padStart(32, '0');
                extras.push(
                  env.addMeta(
                    'property',
                    'og:image',
                    `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
                  ),
                );
              }
            }
            if (trigger === 'domObs') {
              await triggerSingleDomObsTick();
            } else {
              window.history.pushState({}, '', '/pin/222222/?ov=1');
              await flush();
            }
            await checkVictimC(
              env,
              s,
              extras,
              ogUrl1,
              ogUrl2,
              `W21b1_ATK1_${target}_${ovKind}_${trigger}`,
            );
            s.app.destroy();
          }
        }
      }

      // BUG1d2 / BUG1d3: overflow dropping imgC under domObs quarantines C.
      for (const variant of ['BUG1d2_ov_dropsC', 'BUG1d3_501ov_dropsC'] as const) {
        const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3();
        ogImg.remove();
        const extras: Element[] = [];
        if (variant === 'BUG1d2_ov_dropsC') {
          extras.push(env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9_1 }));
        } else {
          for (let i = 0; i < 501; i += 1) {
            const hex = (0x98000 + i).toString(16).padStart(32, '0');
            extras.push(
              env.addMeta(
                'property',
                'og:image',
                `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
              ),
            );
          }
        }
        await triggerSingleDomObsTick();
        await checkVictimC(env, s, extras, ogUrl1, ogUrl2, `W21b1_${variant}`);
        s.app.destroy();
      }
    }, 30_000);

    it('W21b-2 (W21-A-01/R1-01/R1-02/C2-03): closes same-turn pushState/board f3Og02Mixed leaks, tw-only F3, and keeps EXACT_F3OG02', async () => {
      const hashD9_2 = 'd2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2';
      const imgD9_2 = `https://i.pinimg.com/736x/d2/d2/${hashD9_2}.jpg`;
      const deep9_2 = [[[[[[[[[imgD9_2]]]]]]]]];
      const armF3Sync = () => {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        return { env, s, ogUrl1, ogUrl2, ogImg };
      };
      const blockOnPin = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        pinId: string,
        img: string,
        hash: string,
        label: string,
      ) => {
        for (const el of [
          ...document.head.querySelectorAll('meta, script[type="application/ld+json"]'),
        ]) {
          el.remove();
        }
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${pinId}/`);
        env.addMeta('property', 'og:image', img);
        window.history.pushState({}, '', `/pin/${pinId}/`);
        await flush();
        await s.expectBlockedNoProbes(hash, label);
      };

      for (const kind of ['swapCD', 'deep9', '444C', 'empty', 'board_empty', 'ov501'] as const) {
        const { env, s, ogUrl1, ogUrl2, ogImg } = armF3Sync();
        if (kind === 'swapCD') {
          ogImg.setAttribute('content', imgD);
          window.history.pushState({}, '', '/pin/222222/?x=1');
        } else if (kind === 'deep9') {
          ogImg.remove();
          env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9_2 });
          window.history.pushState({}, '', '/pin/222222/?x=1');
        } else if (kind === '444C') {
          ogUrl1.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
          window.history.pushState({}, '', '/pin/222222/?x=1');
        } else if (kind === 'empty') {
          ogUrl1.remove();
          ogImg.remove();
          window.history.pushState({}, '', '/pin/222222/?x=1');
        } else if (kind === 'board_empty') {
          ogUrl1.remove();
          ogUrl2.setAttribute('content', 'https://www.pinterest.com/alice/board/');
          ogImg.remove();
          window.history.pushState({}, '', '/alice/board/');
        } else {
          ogImg.remove();
          for (let i = 0; i < 501; i += 1) {
            const hex = (0x99000 + i).toString(16).padStart(32, '0');
            env.addMeta(
              'property',
              'og:image',
              `https://i.pinimg.com/736x/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.jpg`,
            );
          }
          window.history.pushState({}, '', '/pin/222222/?x=1');
        }
        await flush();
        if (kind === 'swapCD') {
          await blockOnPin(env, s, '333333', imgD, hashD, `W21b2_${kind}_D`);
          await blockOnPin(env, s, '444444', imgC, hashC, `W21b2_${kind}_C`);
        } else {
          await blockOnPin(env, s, '333333', imgC, hashC, `W21b2_${kind}_C`);
        }
        s.app.destroy();
      }

      // W21-C2-03: same-tick pushState('/pin/222222/?x=1')(444, C, tw:D) vs domObs parity.
      for (const mode of ['pushState', 'domObs'] as const) {
        const { env, s, ogUrl1, ogUrl2 } = armF3Sync();
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/444444/');
        env.addMeta('name', 'twitter:image', imgD);
        if (mode === 'pushState') {
          window.history.pushState({}, '', '/pin/222222/?x=1');
        } else {
          document.querySelector('main')?.remove();
          const m = document.createElement('main');
          document.body.appendChild(m);
        }
        await flush();
        await blockOnPin(env, s, '555555', imgD, hashD, `W21b2_C203_${mode}_D`);
        await blockOnPin(env, s, '666666', imgC, hashC, `W21b2_C203_${mode}_C`);
        s.app.destroy();
      }

      // W21-R1-02: twitter:image-only F3 transition is blocked.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');
        ogImgA.remove();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        env.addMeta('name', 'twitter:image', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await blockOnPin(env, s, '444444', imgC, hashC, 'W21b2_R102_tw_only_F3');
        s.app.destroy();
      }

      // Positive control: EXACT_F3OG02_m5_2759 stays allowed and probes hashC.
      {
        const { env, s, ogUrl1, ogUrl2 } = armF3Sync();
        await flush();
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin(), 'W21b2_EXACT_F3OG02_ctrl').toBe('333333');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W21b-3 (W21-A-01/R1-01/R2-02 & sibling ordering): locks post-flush f3Og02Mixed exits and pre-/post-flush domObs(333, C, tw:D)', async () => {
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const setupF3 = async (doFlush = true) => {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        if (doFlush) {
          await flush();
          expect(s.visiblePin()).toBeNull();
        }
        return { env, s, ogUrl1, ogUrl2, ogImg };
      };
      const blockOnPin = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        pinId: string,
        img: string,
        hash: string,
        label: string,
      ) => {
        for (const el of [...document.head.querySelectorAll('meta')]) el.remove();
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${pinId}/`);
        env.addMeta('property', 'og:image', img);
        window.history.pushState({}, '', `/pin/${pinId}/`);
        await flush();
        await s.expectBlockedNoProbes(hash, label);
      };

      // DEEP_B1 & B1_NO_FLUSH (board empty -> 333 C)
      for (const doFlush of [true, false] as const) {
        const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3(doFlush);
        ogUrl1.remove();
        ogUrl2.remove();
        ogImg.remove();
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        await blockOnPin(env, s, '333333', imgC, hashC, `W21b3_B1_flush_${String(doFlush)}`);
        s.app.destroy();
      }

      // DEEP_B2 (same-pin empty -> 333 C)
      {
        const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3(true);
        ogUrl1.remove();
        ogUrl2.remove();
        ogImg.remove();
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await blockOnPin(env, s, '333333', imgC, hashC, 'W21b3_DEEP_B2');
        s.app.destroy();
      }

      // DEEP_B3 & B3_NO_FLUSH (333 D -> 444 C)
      for (const doFlush of [true, false] as const) {
        const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3(doFlush);
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        ogImg.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await blockOnPin(env, s, '444444', imgC, hashC, `W21b3_B3_flush_${String(doFlush)}`);
        s.app.destroy();
      }

      // POST_FLUSH_B4, DEEP_B5, POST_FLUSH_C_D_C_to_333_C, POST_FLUSH_C_to_D, POST_FLUSH_222_domObs_C, domObs_empty
      {
        const { env, s, ogUrl1, ogImg } = await setupF3(true);
        ogUrl1.remove();
        ogImg.remove();
        await triggerSingleDomObsTick();
        await blockOnPin(env, s, '333333', imgC, hashC, 'W21b3_POST_FLUSH_B4');
        s.app.destroy();
      }
      {
        const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3(true);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
        ogUrl2.remove();
        ogImg.setAttribute('content', imgA);
        window.history.pushState({}, '', '/alice/board/');
        await flush();
        await blockOnPin(env, s, '333333', imgC, hashC, 'W21b3_DEEP_B5');
        s.app.destroy();
      }
      {
        const { env, s, ogImg } = await setupF3(true);
        ogImg.setAttribute('content', imgD);
        await triggerSingleDomObsTick();
        ogImg.setAttribute('content', imgC);
        await triggerSingleDomObsTick();
        await blockOnPin(env, s, '333333', imgC, hashC, 'W21b3_POST_FLUSH_CDC_C');
        await blockOnPin(env, s, '444444', imgD, hashD, 'W21b3_POST_FLUSH_CDC_D');
        s.app.destroy();
      }
      {
        const { env, s, ogImg } = await setupF3(true);
        ogImg.setAttribute('content', imgD);
        await triggerSingleDomObsTick();
        await blockOnPin(env, s, '333333', imgD, hashD, 'W21b3_POST_FLUSH_C_to_D_D');
        await blockOnPin(env, s, '444444', imgC, hashC, 'W21b3_POST_FLUSH_C_to_D_C');
        s.app.destroy();
      }
      {
        // Proves allowLagGrace expires after queueMicrotask.
        const { env, s } = await setupF3(true);
        await triggerSingleDomObsTick();
        await blockOnPin(env, s, '333333', imgC, hashC, 'W21b3_POST_FLUSH_222_domObs_C');
        s.app.destroy();
      }
      {
        const { env, s, ogImg } = await setupF3(true);
        ogImg.remove();
        await triggerSingleDomObsTick();
        await blockOnPin(env, s, '333333', imgC, hashC, 'W21b3_postFlush_domObs_empty');
        s.app.destroy();
      }

      // W21-R2-02: 222?r=1(999, D), 222?x=1(888, C), 333(333, C, tw:D) / ADV_12_F3_333_twD.
      {
        const { env, s, ogUrl1, ogUrl2, ogImg } = await setupF3(true);
        ogUrl1.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/999999/');
        ogImg.setAttribute('content', imgD);
        window.history.pushState({}, '', '/pin/222222/?r=1');
        await flush();
        await blockOnPin(env, s, '333333', imgD, hashD, 'W21b3_222r1_999D_D');
        await blockOnPin(env, s, '444444', imgC, hashC, 'W21b3_222r1_999D_C');
        s.app.destroy();
      }
      {
        const { env, s, ogUrl1, ogUrl2 } = await setupF3(true);
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
        window.history.pushState({}, '', '/pin/222222/?x=1');
        await flush();
        await blockOnPin(env, s, '333333', imgC, hashC, 'W21b3_222x1_888C');
        s.app.destroy();
      }
      {
        const { env, s, ogUrl1, ogUrl2 } = await setupF3(true);
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('name', 'twitter:image', imgD);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W21b3_ADV12_F3_333_twD_C');
        await blockOnPin(env, s, '444444', imgD, hashD, 'W21b3_ADV12_F3_333_twD_D');
        s.app.destroy();
      }

      // Sibling pre- (both no-remount same-microtask and remount) & post-flush domObs(333, C, tw:D)
      // on f3Og02Mixed & firstSpcDeferred.
      const setupF3Sync = () => {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        ogImg.setAttribute('content', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        return { env, s, ogUrl1, ogUrl2, ogImg };
      };
      for (const mode of ['noRemount_preFlush', 'remount_preFlush', 'postFlush'] as const) {
        const { env, s, ogUrl1, ogUrl2 } =
          mode === 'postFlush' ? await setupF3(true) : setupF3Sync();
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('name', 'twitter:image', imgD);
        if (mode === 'postFlush') {
          await triggerSingleDomObsTick();
        } else if (mode === 'remount_preFlush') {
          document.querySelector('main')?.remove();
          document.body.appendChild(document.createElement('main'));
          await flush();
        } else {
          await flush();
        }
        await blockOnPin(env, s, '444444', imgD, hashD, `W21b3_F3_domObs_333_C_twD_${mode}_D`);
        await blockOnPin(env, s, '555555', imgC, hashC, `W21b3_F3_domObs_333_C_twD_${mode}_C`);
        s.app.destroy();
      }
      for (const mode of ['noRemount_preFlush', 'remount_preFlush', 'postFlush'] as const) {
        const doFlush = mode === 'postFlush';
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?c=1');
        if (doFlush) {
          await flush();
        }
        ogUrl1.remove();
        ogUrl2.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('name', 'twitter:image', imgD);
        if (mode === 'postFlush') {
          await triggerSingleDomObsTick();
        } else if (mode === 'remount_preFlush') {
          document.querySelector('main')?.remove();
          document.body.appendChild(document.createElement('main'));
          await flush();
        } else {
          await flush();
        }
        await blockOnPin(env, s, '444444', imgD, hashD, `W21b3_SPC_domObs_333_C_twD_${mode}_D`);
        await blockOnPin(env, s, '555555', imgC, hashC, `W21b3_SPC_domObs_333_C_twD_${mode}_C`);
        s.app.destroy();
      }
    }, 30_000);

    it('W21b-4 (W21-C1-02): poisons unclaimed 222222 on 5/5 quarX and logo_prim !matchesPin early returns', async () => {
      const hashD9_4 = 'd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4';
      const imgD9_4 = `https://i.pinimg.com/736x/d4/d4/${hashD9_4}.jpg`;
      const deep9_4 = [[[[[[[[[imgD9_4]]]]]]]]];
      const hashE2 = 'e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2';
      const imgE2 = `https://i.pinimg.com/736x/e2/e2/${hashE2}.jpg`;
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const cases = [
        'C_single_111_A_twX',
        'C_single_444_twX',
        'C_mixed_888_999_X',
        'C_single_111_logo_prim',
        'C_single_444_logo_prim',
      ] as const;

      for (const variant of cases) {
        for (const trigger of ['domObs', 'pushState'] as const) {
          const isLogo = variant.endsWith('logo_prim');
          const env = makeSpyApp(
            isLogo
              ? 'https://www.pinterest.com/pin/111111/'
              : 'https://www.pinterest.com/pin/444444/',
          );
          const ogUrl = env.addMeta(
            'property',
            'og:url',
            isLogo
              ? 'https://www.pinterest.com/pin/111111/'
              : 'https://www.pinterest.com/pin/444444/',
          );
          const ogImg = env.addMeta('property', 'og:image', isLogo ? imgA : w16ImgX);
          const twSeed = isLogo ? env.addMeta('name', 'twitter:image', imgE2) : null;
          const ldSeed = isLogo
            ? null
            : env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9_4 });
          const s = env.start();
          ldSeed?.remove();
          twSeed?.remove();
          if (variant === 'C_single_111_A_twX') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
            ogImg.setAttribute('content', imgA);
            window.history.pushState({}, '', '/pin/111111/');
            await flush();
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/555555/');
            ogImg.setAttribute('content', imgB);
            window.history.pushState({}, '', '/pin/555555/');
            await flush();
          } else if (variant === 'C_single_444_twX' || variant === 'C_single_111_logo_prim') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/555555/');
            ogImg.setAttribute('content', imgB);
            window.history.pushState({}, '', '/pin/555555/');
            await flush();
          }
          ogUrl.remove();
          ogImg.remove();
          window.history.pushState({}, '', '/pin/222222/');
          await flush();

          if (variant === 'C_single_111_A_twX') {
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
            env.addMeta('property', 'og:image', imgA);
            env.addMeta('name', 'twitter:image', w16ImgX);
          } else if (variant === 'C_single_444_twX') {
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
            env.addMeta('name', 'twitter:image', w16ImgX);
          } else if (variant === 'C_mixed_888_999_X') {
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/888888/');
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
            env.addMeta('property', 'og:image', w16ImgX);
          } else if (variant === 'C_single_111_logo_prim') {
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
            env.addMeta('property', 'og:image', imgE2);
          } else {
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
            env.addMeta('property', 'og:image', imgE2);
          }

          if (trigger === 'domObs') {
            await triggerSingleDomObsTick();
          } else {
            window.history.pushState({}, '', '/pin/222222/?atk=1');
            await flush();
          }
          for (const el of [...document.head.querySelectorAll('meta')]) el.remove();
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
          env.addMeta('property', 'og:image', imgC);
          window.history.pushState({}, '', '/pin/222222/?x=1');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W21b4_${variant}_${trigger}`);
          s.app.destroy();
        }
      }
    }, 30_000);

    it('W21b-5a (W21-C1-03/R2-01): blocks SUSP2 direct unclaimed 111->222 single_prev for empty & claimedB', async () => {
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      for (const state222 of ['empty', 'claimedB'] as const) {
        for (const trigger of ['domObs', 'pushState'] as const) {
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const s = env.start();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          const ogImgB = state222 === 'claimedB' ? env.addMeta('property', 'og:image', imgB) : null;
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          if (state222 === 'claimedB') {
            expect(s.visiblePin(), `W21b5a_${state222}_${trigger}_222_claimed`).toBe('222222');
            ogImgB?.remove();
          }
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/111111/');
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          if (trigger === 'domObs') {
            await triggerSingleDomObsTick();
          } else {
            window.history.pushState({}, '', '/pin/222222/?atk=1');
            await flush();
          }
          ogImgC.remove();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/333333/');
          env.addMeta('property', 'og:image', imgC);
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `W21b5a_${state222}_${trigger}`);
          s.app.destroy();
        }
      }
    }, 30_000);

    it('W21b-5b (W21-C2-01): blocks domObs single_prev(111, D) across SPC/poisoned/NEW-7/clean 222222', async () => {
      const hashC2X = 'c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1';
      const imgC2X = `https://i.pinimg.com/736x/c1/c1/${hashC2X}.jpg`;
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      for (const variant of [
        'SPC_222_999',
        'POISONED_888_999',
        'POISONED_NEW7_888_X',
        'CLEAN_222',
        'pushFirst_ctrl',
      ] as const) {
        const triggers: ReadonlyArray<'domObs' | 'pushState'> =
          variant === 'pushFirst_ctrl' ? ['domObs'] : ['domObs', 'pushState'];
        for (const trigger of triggers) {
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const s = env.start();
          ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          if (variant === 'SPC_222_999' || variant === 'pushFirst_ctrl') {
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
            if (variant === 'pushFirst_ctrl') {
              window.history.pushState({}, '', '/pin/222222/?c=1');
              await flush();
            } else {
              await triggerSingleDomObsTick();
            }
          } else if (variant === 'POISONED_888_999') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
            env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
            await triggerSingleDomObsTick();
          } else if (variant === 'POISONED_NEW7_888_X') {
            ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/888888/');
            env.addMeta('property', 'og:image', imgC2X);
            await triggerSingleDomObsTick();
          }
          for (const el of [...document.head.querySelectorAll('meta')]) el.remove();
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          env.addMeta('property', 'og:image', imgD);
          if (trigger === 'domObs') {
            await triggerSingleDomObsTick();
          } else {
            window.history.pushState({}, '', '/pin/222222/?x=1');
            await flush();
          }
          for (const el of [...document.head.querySelectorAll('meta')]) el.remove();
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
          env.addMeta('property', 'og:image', imgD);
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          await s.expectBlockedNoProbes(hashD, `W21b5b_${variant}_${trigger}`);
          s.app.destroy();
        }
      }
    }, 30_000);

    it('W21b-6 (W21-C1-04a/b & W21-C2-02): validates board URLs, removes domObs(333, C) asymmetry, orders clearDeferredMixedBoard before shouldQuarantineActive, and keeps MIXED_BOARD_333333', async () => {
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const blockOnPin = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        pinId: string,
        img: string,
        hash: string,
        label: string,
      ) => {
        for (const el of [...document.head.querySelectorAll('meta')]) el.remove();
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${pinId}/`);
        env.addMeta('property', 'og:image', img);
        window.history.pushState({}, '', `/pin/${pinId}/`);
        await flush();
        await s.expectBlockedNoProbes(hash, label);
      };

      // W21-C1-04a: empty_str and evil_url must not arm mixedBoardDeferred.
      for (const badUrl of ['', 'https://evil.example/not-a-pin'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        env.addMeta('property', 'og:url', badUrl);
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        await blockOnPin(env, s, '333333', imgC, hashC, `W21b6_badUrl_${badUrl || 'empty'}`);
        s.app.destroy();
      }

      // W21-C1-04b: domObs(333, C) matches pushState('/pin/222222/?x=1') (0/0).
      for (const trigger of ['domObs', 'pushState'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrlBoard.remove();
        if (trigger === 'domObs') {
          await triggerSingleDomObsTick();
        } else {
          window.history.pushState({}, '', '/pin/222222/?x=1');
          await flush();
        }
        await blockOnPin(env, s, '333333', imgC, hashC, `W21b6_C104b_333_C_${trigger}`);
        s.app.destroy();
      }

      // W21-C2-02: domObs(333, C, tw:D) quarantines BOTH D and C (matching pushState).
      for (const trigger of ['domObs', 'pushState'] as const) {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrlBoard.remove();
        env.addMeta('name', 'twitter:image', imgD);
        if (trigger === 'domObs') {
          await triggerSingleDomObsTick();
        } else {
          window.history.pushState({}, '', '/pin/222222/?x=1');
          await flush();
        }
        await blockOnPin(env, s, '444444', imgD, hashD, `W21b6_C202_333_C_twD_${trigger}_D`);
        await blockOnPin(env, s, '555555', imgC, hashC, `W21b6_C202_333_C_twD_${trigger}_C`);
        s.app.destroy();
      }

      // Positive control: MIXED_BOARD_333333 stays allowed and probes hashC.
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), 'W21b6_MIXED_BOARD_222_null').toBeNull();
        ogUrlBoard.remove();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin(), 'W21b6_MIXED_BOARD_333_ok').toBe('333333');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W22b-1a (W22-C1-01): SPC_{tw,ld}_{domObs,pushState} blocks C and D on departure for click=false/true', async () => {
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const expectBlockedNewProbes = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        pinId: string,
        img: string,
        hash: string,
        label: string,
      ) => {
        for (const el of [...document.head.querySelectorAll('meta, script')]) el.remove();
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${pinId}/`);
        env.addMeta('property', 'og:image', img);
        const before = env.probedUrls.length;
        window.history.pushState({}, '', `/pin/${pinId}/`);
        await flush();
        if (s.visiblePin() !== null) {
          await w16ClickDetailSave();
        }
        expect(s.visiblePin(), label).toBeNull();
        expect(
          env.probedUrls.slice(before).filter((u) => u.includes(hash)),
          label,
        ).toEqual([]);
      };

      for (const secKind of ['tw', 'ld'] as const) {
        for (const trigger of ['domObs', 'pushState'] as const) {
          for (const doClick of [false, true] as const) {
            const label = `W22b1a_${secKind}_${trigger}_click=${String(doClick)}`;
            const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
            const ogUrl1 = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/222222/',
            );
            const s = env.start();
            const ogUrl2 = env.addMeta(
              'property',
              'og:url',
              'https://www.pinterest.com/pin/999999/',
            );
            env.addMeta('property', 'og:image', imgC);
            window.history.pushState({}, '', '/pin/222222/?c=1');
            await flush();
            expect(s.visiblePin(), `${label}_conflict_hidden`).toBeNull();

            ogUrl2.remove();
            if (secKind === 'tw') {
              env.addMeta('name', 'twitter:image', imgD);
            } else {
              env.addJsonLd({ '@type': 'SocialMediaPosting', image: imgD });
            }
            if (trigger === 'domObs') {
              await triggerSingleDomObsTick();
            } else {
              window.history.pushState({}, '', '/pin/222222/?c=0');
              await flush();
            }
            expect(s.visiblePin(), `${label}_recover_visible`).toBe('222222');
            if (doClick) {
              const beforeClick = env.probedUrls.length;
              await w16ClickDetailSave();
              expect(
                env.probedUrls.slice(beforeClick).some((u) => u.includes(hashC)),
                `${label}_recover_probes_C`,
              ).toBe(true);
            }
            ogUrl1.remove();
            await expectBlockedNewProbes(env, s, '333333', imgC, hashC, `${label}_depart_C`);
            await expectBlockedNewProbes(env, s, '444444', imgD, hashD, `${label}_depart_D`);
            s.app.destroy();
          }
        }
      }
    }, 30_000);

    it('W22b-1b (W22-C1-01): blocks SPC recovery variants (sameTick, twD removed, split ogC+secD, C1-08 m5:1227+twD, NOIMG 2x2, swap D, quarX) and preserves existing logoL', async () => {
      const w22HashE = 'e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3';
      const w22ImgE = `https://i.pinimg.com/736x/e3/e3/${w22HashE}.jpg`;
      const w22HashL = 'a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2';
      const w22ImgL = `https://i.pinimg.com/736x/a2/a2/${w22HashL}.jpg`;
      const w22HashX = 'e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5';
      const w22ImgX = `https://i.pinimg.com/736x/e5/e5/${w22HashX}.jpg`;
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const expectBlockedNewProbes = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        pinId: string,
        img: string,
        hash: string,
        label: string,
      ) => {
        for (const el of [...document.head.querySelectorAll('meta, script')]) el.remove();
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${pinId}/`);
        env.addMeta('property', 'og:image', img);
        const before = env.probedUrls.length;
        window.history.pushState({}, '', `/pin/${pinId}/`);
        await flush();
        if (s.visiblePin() !== null) {
          await w16ClickDetailSave();
        }
        expect(s.visiblePin(), label).toBeNull();
        expect(
          env.probedUrls.slice(before).filter((u) => u.includes(hash)),
          label,
        ).toEqual([]);
      };

      // SPC_sameTick_c1_to_c0_C_twD
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?c=1');
        ogUrl2.remove();
        env.addMeta('name', 'twitter:image', imgD);
        window.history.pushState({}, '', '/pin/222222/?c=0');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        const beforeClick = env.probedUrls.length;
        await w16ClickDetailSave();
        expect(env.probedUrls.slice(beforeClick).some((u) => u.includes(hashC))).toBe(true);
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, 'SPC_sameTick_C');
        await expectBlockedNewProbes(env, s, '444444', imgD, hashD, 'SPC_sameTick_D');
        s.app.destroy();
      }

      // SPC_twD_disappears_before_depart
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        ogUrl2.remove();
        const twD = env.addMeta('name', 'twitter:image', imgD);
        window.history.pushState({}, '', '/pin/222222/?c=0');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        twD.remove();
        await expectBlockedNewProbes(env, s, '444444', imgD, hashD, 'SPC_twD_disappears_D');
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, 'SPC_twD_disappears_C');
        s.app.destroy();
      }

      // SPC_RECOVER_split_ogC_secD
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        ogUrl2.remove();
        env.addMeta('property', 'og:image:secure_url', imgD);
        window.history.pushState({}, '', '/pin/222222/?c=0');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        const beforeClick = env.probedUrls.length;
        await w16ClickDetailSave();
        expect(env.probedUrls.slice(beforeClick).some((u) => u.includes(hashD))).toBe(true);
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, 'SPC_split_ogC_secD_C');
        await expectBlockedNewProbes(env, s, '444444', imgD, hashD, 'SPC_split_ogC_secD_D');
        s.app.destroy();
      }

      // EXACT_C108_m5_1227_plus_twD
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/555555/');
        const og5 = env.addMeta(
          'property',
          'og:image',
          'https://i.pinimg.com/originals/55/55/55/55555555555555555555555555555555.jpg',
        );
        const bodySpoofOgUrl = document.createElement('meta');
        bodySpoofOgUrl.setAttribute('property', 'og:url');
        bodySpoofOgUrl.setAttribute('content', 'https://www.pinterest.com/pin/666666/');
        document.body.appendChild(bodySpoofOgUrl);
        const s = env.start();
        expect(s.visiblePin()).toBe('555555');
        window.history.pushState({}, '', '/pin/666666/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        og5.remove();
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/666666/');
        const headOgConflict = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/pin/777777/',
        );
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/666666/?conflict=1');
        await flush();
        expect(s.visiblePin()).toBeNull();
        headOgConflict.remove();
        env.addMeta('name', 'twitter:image', imgD);
        window.history.pushState({}, '', '/pin/666666/?conflict=0');
        await flush();
        expect(s.visiblePin()).toBe('666666');
        const beforeClick = env.probedUrls.length;
        await w16ClickDetailSave();
        expect(env.probedUrls.slice(beforeClick).some((u) => u.includes(hashC))).toBe(true);
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, 'EXACT_C108_plus_twD_C');
        await expectBlockedNewProbes(env, s, '444444', imgD, hashD, 'EXACT_C108_plus_twD_D');
        s.app.destroy();
      }

      // SPC_NOIMG_{domObs,pushState}_REC_{domObs,pushState}
      for (const spcTrig of ['domObs', 'pushState'] as const) {
        for (const recTrig of ['domObs', 'pushState'] as const) {
          const label = `SPC_NOIMG_${spcTrig}_REC_${recTrig}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
          const s = env.start();
          const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
          if (spcTrig === 'domObs') {
            await triggerSingleDomObsTick();
          } else {
            window.history.pushState({}, '', '/pin/222222/?c=1');
            await flush();
          }
          expect(s.visiblePin(), `${label}_hidden`).toBeNull();
          ogUrl2.remove();
          env.addMeta('property', 'og:image', imgC);
          if (recTrig === 'domObs') {
            await triggerSingleDomObsTick();
          } else {
            window.history.pushState({}, '', '/pin/222222/?c=0');
            await flush();
          }
          expect(s.visiblePin(), `${label}_recover`).toBe('222222');
          const beforeClick = env.probedUrls.length;
          await w16ClickDetailSave();
          expect(
            env.probedUrls.slice(beforeClick).some((u) => u.includes(hashC)),
            `${label}_probes_C`,
          ).toBe(true);
          await expectBlockedNewProbes(env, s, '333333', imgC, hashC, `${label}_depart_C`);
          s.app.destroy();
        }
      }

      // SPC_RECOVER_swapped_prim_D_{domObs,pushState}
      for (const recTrig of ['domObs', 'pushState'] as const) {
        const label = `SPC_swapped_prim_D_${recTrig}`;
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        ogUrl2.remove();
        ogImg.setAttribute('content', imgD);
        if (recTrig === 'domObs') {
          await triggerSingleDomObsTick();
        } else {
          window.history.pushState({}, '', '/pin/222222/?c=0');
          await flush();
        }
        expect(s.visiblePin(), `${label}_recover`).toBe('222222');
        const beforeClick = env.probedUrls.length;
        await w16ClickDetailSave();
        expect(env.probedUrls.slice(beforeClick).some((u) => u.includes(hashD))).toBe(true);
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, `${label}_depart_C`);
        await expectBlockedNewProbes(env, s, '444444', imgD, hashD, `${label}_depart_D`);
        s.app.destroy();
      }

      // SPC_after_quarX_recover_D_twE
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        const ogX = env.addMeta('property', 'og:image', w22ImgX);
        window.history.pushState({}, '', '/pin/222222/?q=1');
        await flush();
        ogUrl2.remove();
        ogX.setAttribute('content', imgD);
        env.addMeta('name', 'twitter:image', w22ImgE);
        window.history.pushState({}, '', '/pin/222222/?c=0');
        await flush();
        expect(s.visiblePin()).toBe('222222');
        const beforeClick = env.probedUrls.length;
        await w16ClickDetailSave();
        expect(env.probedUrls.slice(beforeClick).some((u) => u.includes(hashD))).toBe(true);
        await expectBlockedNewProbes(env, s, '333333', imgD, hashD, 'SPC_after_quarX_D');
        await expectBlockedNewProbes(env, s, '444444', w22ImgE, w22HashE, 'SPC_after_quarX_E');
        s.app.destroy();
      }

      // SPC_RECOVER_existing_logoL: keeps pre-existing R4-01 site logo L un-quarantined while
      // blocking C on departure and blocking L as primary og:image.
      {
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImg = env.addMeta('property', 'og:image', imgA);
        const twL = env.addMeta('name', 'twitter:image', w22ImgL);
        const s = env.start();
        expect(s.visiblePin()).toBe('111111');

        ogUrl.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        ogImg.remove();
        twL.remove();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        ogUrl2.remove();
        env.addMeta('property', 'og:image', imgC);
        env.addMeta('name', 'twitter:image', w22ImgL);
        await triggerSingleDomObsTick();
        expect(s.visiblePin()).toBe('222222');
        const beforeC = env.probedUrls.length;
        await w16ClickDetailSave();
        expect(env.probedUrls.slice(beforeC).some((u) => u.includes(hashC))).toBe(true);

        // Returning to 111111 with its baseline (imgA, tw:L) stays trusted (L not quarantined).
        for (const el of [...document.head.querySelectorAll('meta, script')]) el.remove();
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgA);
        env.addMeta('name', 'twitter:image', w22ImgL);
        window.history.pushState({}, '', '/pin/111111/');
        await flush();
        expect(s.visiblePin(), 'SPC_existing_logoL_111_kept').toBe('111111');
        const beforeA = env.probedUrls.length;
        await w16ClickDetailSave();
        expect(env.probedUrls.slice(beforeA).some((u) => u.includes(hashA))).toBe(true);

        await expectBlockedNewProbes(
          env,
          s,
          '333333',
          w22ImgL,
          w22HashL,
          'SPC_existing_logoL_prim_blocked',
        );
        await expectBlockedNewProbes(env, s, '444444', imgC, hashC, 'SPC_existing_logoL_C_blocked');
        s.app.destroy();
      }
    }, 30_000);

    it('W22b-2 (W22-C1-02): poisons active unclaimed 333333 on !matchesPin overflow with foreign og:url (list501 & deep9, domObs & pushState)', async () => {
      const w22HashE = 'e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3';
      const w22ImgE = `https://i.pinimg.com/736x/e3/e3/${w22HashE}.jpg`;
      const w22HashD9 = 'd5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5';
      const w22ImgD9 = `https://i.pinimg.com/736x/d5/d5/${w22HashD9}.jpg`;
      const deep9 = [[[[[[[[[w22ImgD9]]]]]]]]];
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };

      for (const ovKind of ['list501', 'deep9'] as const) {
        for (const trigger of ['domObs', 'pushState'] as const) {
          const label = `CLQO_OV_${ovKind}_${trigger}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
          const ogImgA = env.addMeta('property', 'og:image', imgA);
          const s = env.start();
          expect(s.visiblePin(), `${label}_111`).toBe('111111');

          // Genuine makeClqoOn222 -> 333(og:111, imgC) so 333333 stays unclaimed & unpoisoned
          // (unlike direct 111->333 single_prev which lets 333 claim C).
          window.history.pushState({}, '', '/pin/222222/');
          await flush();
          ogImgA.remove();
          const ogImgC = env.addMeta('property', 'og:image', imgC);
          await triggerSingleDomObsTick();
          window.history.pushState({}, '', '/pin/333333/');
          await flush();
          expect(s.visiblePin(), `${label}_333_clqo_hidden`).toBeNull();

          // Replace imgC with overflowing JSON-LD while og:url still names foreign 111111.
          ogImgC.remove();
          if (ovKind === 'list501') {
            const base = trigger === 'domObs' ? 0xc1000 : 0xc2000;
            const ovHashes = Array.from({ length: 501 }, (_, i) =>
              (base + i).toString(16).padStart(32, '0'),
            );
            expect(new Set(ovHashes).size, `${label}_unique501`).toBe(501);
            env.addJsonLd({
              '@type': 'SocialMediaPosting',
              image: ovHashes.map(
                (h) => `https://i.pinimg.com/736x/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}.jpg`,
              ),
            });
          } else {
            env.addJsonLd({ '@type': 'SocialMediaPosting', image: deep9 });
          }

          if (trigger === 'domObs') {
            await triggerSingleDomObsTick();
          } else {
            window.history.pushState({}, '', '/pin/333333/?ov=1');
            await flush();
          }

          for (const el of [...document.head.querySelectorAll('meta, script')]) el.remove();
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
          env.addMeta('property', 'og:image', w22ImgE);
          window.history.pushState({}, '', '/pin/333333/?checkE=1');
          await flush();
          await s.expectBlockedNoProbes(w22HashE, `${label}_rE`);

          for (const el of [...document.head.querySelectorAll('meta, script')]) el.remove();
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/444444/');
          env.addMeta('property', 'og:image', imgC);
          window.history.pushState({}, '', '/pin/444444/');
          await flush();
          await s.expectBlockedNoProbes(hashC, `${label}_rC`);
          s.app.destroy();
        }
      }
    }, 30_000);

    it('W22b-3 (W22-R2-02 / W22_4): requires primaryIsOgImage on mixedBoardDeferred arm & exit while keeping MIXED_BOARD_333333', async () => {
      // tw-only arm blocked (0/0)
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('name', 'twitter:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrlBoard.remove();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W22_4_mixedBoard_tw_only_arm');
        s.app.destroy();
      }

      // tw-only exit blocked (0/0)
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        const ogImg = env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        ogUrlBoard.remove();
        ogImg.remove();
        env.addMeta('name', 'twitter:image', imgC);
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        await s.expectBlockedNoProbes(hashC, 'W22_4_mixedBoard_tw_only_exit');
        s.app.destroy();
      }

      // Positive control: MIXED_BOARD_333333 with og:image=imgC stays green
      {
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin()).toBeNull();
        ogUrlBoard.remove();
        window.history.pushState({}, '', '/pin/333333/');
        await flush();
        expect(s.visiblePin()).toBe('333333');
        await w16ClickDetailSave();
        expect(env.probedUrls.some((u) => u.includes(hashC))).toBe(true);
        s.app.destroy();
      }
    }, 30_000);

    it('W23b-1a (W23-C1-01): preserves SPC pending keys (C and C+D) on LD500/LD499 overflow across domObs_1tick, domObs_2ticks, and pushState', async () => {
      const makeUniqueLdUrls = (prefixHex: string, count: number, label: string): string[] => {
        const hashes = Array.from(
          { length: count },
          (_, i) => `${prefixHex}${i.toString(16).padStart(4, '0')}`,
        );
        expect(new Set(hashes).size, `${label}_unique_${count}`).toBe(count);
        return hashes.map(
          (h) => `https://i.pinimg.com/736x/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}.jpg`,
        );
      };
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const expectBlockedNewProbes = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        pinId: string,
        img: string,
        hash: string,
        label: string,
      ) => {
        for (const el of [...document.head.querySelectorAll('meta, script')]) el.remove();
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${pinId}/`);
        env.addMeta('property', 'og:image', img);
        const before = env.probedUrls.length;
        window.history.pushState({}, '', `/pin/${pinId}/`);
        await flush();
        if (s.visiblePin() !== null) {
          await w16ClickDetailSave();
        }
        expect(s.visiblePin(), label).toBeNull();
        expect(
          env.probedUrls.slice(before).filter((u) => u.includes(hash)),
          label,
        ).toHaveLength(0);
      };

      // 1. SPC_pending_C_plus_LD500: domObs_1tick, pushState, domObs_2ticks
      for (const mode of ['domObs_1tick', 'pushState', 'domObs_2ticks'] as const) {
        const label = `W23_SPC_C_LD500_${mode}`;
        const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        const s = env.start();
        const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
        window.history.pushState({}, '', '/pin/222222/?c=1');
        await flush();
        ogUrl2.remove();
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/?c=0');
        await flush();
        expect(s.visiblePin(), `${label}_armed_C`).toBe('222222');

        env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: makeUniqueLdUrls('c300000000000000000000000000', 500, label),
        });
        if (mode === 'domObs_1tick') {
          await triggerSingleDomObsTick();
        } else if (mode === 'domObs_2ticks') {
          await triggerSingleDomObsTick();
          await triggerSingleDomObsTick();
        } else {
          window.history.pushState({}, '', '/pin/222222/?ov=1');
          await flush();
        }
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, `${label}_rC`);
        s.app.destroy();
      }

      // 2. SPC_pending_CD_plus_LD500 & 3. SPC_pending_CD_plus_LD499
      for (const ldSpec of [
        { count: 500, prefix: 'c400000000000000000000000000', tag: 'LD500' },
        { count: 499, prefix: 'c500000000000000000000000000', tag: 'LD499' },
      ] as const) {
        for (const mode of ['domObs_1tick', 'pushState'] as const) {
          const label = `W23_SPC_CD_${ldSpec.tag}_${mode}`;
          const env = makeSpyApp('https://www.pinterest.com/pin/222222/');
          env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
          const s = env.start();
          const ogUrl2 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/999999/');
          window.history.pushState({}, '', '/pin/222222/?c=1');
          await flush();
          ogUrl2.remove();
          env.addMeta('property', 'og:image', imgC);
          env.addMeta('name', 'twitter:image', imgD);
          window.history.pushState({}, '', '/pin/222222/?c=0');
          await flush();
          expect(s.visiblePin(), `${label}_armed_CD`).toBe('222222');

          env.addJsonLd({
            '@type': 'SocialMediaPosting',
            image: makeUniqueLdUrls(ldSpec.prefix, ldSpec.count, label),
          });
          if (mode === 'domObs_1tick') {
            await triggerSingleDomObsTick();
          } else {
            window.history.pushState({}, '', '/pin/222222/?ov=1');
            await flush();
          }
          await expectBlockedNewProbes(env, s, '333333', imgC, hashC, `${label}_rC`);
          await expectBlockedNewProbes(env, s, '444444', imgD, hashD, `${label}_rD`);
          s.app.destroy();
        }
      }
    }, 30_000);

    it('W23b-1b (W23-C1-01): preserves F3, MB, and claimed pending C on LD500 overflow across !matchesPin and matchesPin domObs_1tick and pushState', async () => {
      const makeUniqueLdUrls = (prefixHex: string, count: number, label: string): string[] => {
        const hashes = Array.from(
          { length: count },
          (_, i) => `${prefixHex}${i.toString(16).padStart(4, '0')}`,
        );
        expect(new Set(hashes).size, `${label}_unique_${count}`).toBe(count);
        return hashes.map(
          (h) => `https://i.pinimg.com/736x/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}.jpg`,
        );
      };
      const triggerSingleDomObsTick = async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
        await remountMain();
      };
      const expectBlockedNewProbes = async (
        env: ReturnType<typeof makeSpyApp>,
        s: ReturnType<ReturnType<typeof makeSpyApp>['start']>,
        pinId: string,
        img: string,
        hash: string,
        label: string,
      ) => {
        for (const el of [...document.head.querySelectorAll('meta, script')]) el.remove();
        env.addMeta('property', 'og:url', `https://www.pinterest.com/pin/${pinId}/`);
        env.addMeta('property', 'og:image', img);
        const before = env.probedUrls.length;
        window.history.pushState({}, '', `/pin/${pinId}/`);
        await flush();
        if (s.visiblePin() !== null) {
          await w16ClickDetailSave();
        }
        expect(s.visiblePin(), label).toBeNull();
        expect(
          env.probedUrls.slice(before).filter((u) => u.includes(hash)),
          label,
        ).toHaveLength(0);
      };

      // 4. F3_deferred_C_plus_LD500: !matchesPin, matchesPin (app.ts:2225 sibling), pushState
      for (const variant of ['domObs_nonMatch', 'domObs_matchesPin', 'pushState'] as const) {
        const label = `W23_F3_C_LD500_${variant}`;
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        const ogUrl1 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        const ogImgA = env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), `${label}_111`).toBe('111111');

        ogImgA.remove();
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/222222/');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `${label}_f3_hidden`).toBeNull();

        if (variant === 'domObs_matchesPin') {
          ogUrl1.remove();
        }
        env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: makeUniqueLdUrls('c600000000000000000000000000', 500, label),
        });
        if (variant === 'pushState') {
          window.history.pushState({}, '', '/pin/222222/?ov=1');
          await flush();
        } else {
          await triggerSingleDomObsTick();
        }
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, `${label}_rC`);
        s.app.destroy();
      }

      // 5. MB_only333_C_plus_LD500: only333 (!matchesPin), matchesPin (app.ts:2225 sibling), pushState
      for (const variant of ['domObs_only333', 'domObs_matchesPin', 'pushState'] as const) {
        const label = `W23_MB_C_LD500_${variant}`;
        const env = makeSpyApp('https://www.pinterest.com/alice/board/');
        const ogUrlBoard = env.addMeta(
          'property',
          'og:url',
          'https://www.pinterest.com/alice/board/',
        );
        const ogUrl333 = env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/333333/');
        env.addMeta('property', 'og:image', imgC);
        const s = env.start();
        window.history.pushState({}, '', '/pin/222222/');
        await flush();
        expect(s.visiblePin(), `${label}_mb_hidden`).toBeNull();

        ogUrlBoard.remove();
        if (variant === 'domObs_matchesPin') {
          ogUrl333.setAttribute('content', 'https://www.pinterest.com/pin/222222/');
        }
        env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: makeUniqueLdUrls('c700000000000000000000000000', 500, label),
        });
        if (variant === 'pushState') {
          window.history.pushState({}, '', '/pin/222222/?ov=1');
          await flush();
        } else {
          await triggerSingleDomObsTick();
        }
        await expectBlockedNewProbes(env, s, '555555', imgC, hashC, `${label}_rC`);
        s.app.destroy();
      }

      // 6. CLAIMED_111_pending_C_LD500: domObs_1tick, pushState, domObs_2ticks
      for (const mode of ['domObs_1tick', 'pushState', 'domObs_2ticks'] as const) {
        const label = `W23_CLAIMED_111_C_LD500_${mode}`;
        const env = makeSpyApp('https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:url', 'https://www.pinterest.com/pin/111111/');
        env.addMeta('property', 'og:image', imgA);
        const s = env.start();
        expect(s.visiblePin(), `${label}_111`).toBe('111111');
        env.addMeta('property', 'og:image', imgC);
        window.history.pushState({}, '', '/pin/111111/?c=1');
        await flush();

        env.addJsonLd({
          '@type': 'SocialMediaPosting',
          image: makeUniqueLdUrls('c800000000000000000000000000', 500, label),
        });
        if (mode === 'domObs_1tick') {
          await triggerSingleDomObsTick();
        } else if (mode === 'domObs_2ticks') {
          await triggerSingleDomObsTick();
          await triggerSingleDomObsTick();
        } else {
          window.history.pushState({}, '', '/pin/111111/?ov=1');
          await flush();
        }
        await expectBlockedNewProbes(env, s, '333333', imgC, hashC, `${label}_rC`);
        s.app.destroy();
      }
    }, 30_000);
  });

  it('NEW-08/app.ts:615: suppresses warning toast for whitespace-only hlsUrl and trims whitespace-only errorCode', () => {
    const subscribers: Array<(snapshot: queueManagerMod.QueueSnapshot) => void> = [];
    const realCreateQueue = queueManagerMod.createQueueManager;
    vi.spyOn(queueManagerMod, 'createQueueManager').mockImplementation((deps) => {
      const real = realCreateQueue(deps);
      return {
        ...real,
        subscribe(fn) {
          subscribers.push(fn);
          return real.subscribe(fn);
        },
      };
    });

    const app = startPinterestSaver({
      doc: document,
      win: window,
      pageWindow: window,
      interceptor: { getPin: () => undefined, getByImageHash: () => undefined },
      storage: createMemoryStorage(),
      gmMenuApi: null,
    });
    const sr = (document.getElementById(SHADOW_HOST_ID) as HTMLDivElement).shadowRoot as ShadowRoot;
    const items: queueManagerMod.QueueSnapshot['items'] = [
      {
        id: 'hls-ws',
        pinId: '10',
        label: 'WS HLS',
        status: 'hls_only',
        progress: 1,
        hlsUrl: '   ',
      },
      {
        id: 'err-ws-code',
        pinId: '11',
        label: 'WS Code',
        status: 'failed',
        progress: 1,
        errorCode: '   ' as never,
        errorMessage: 'Real err',
      },
    ];
    for (const fn of subscribers) {
      fn({
        items,
        counts: {
          total: 2,
          pending: 0,
          active: 0,
          saved: 0,
          skipped: 0,
          hlsOnly: 1,
          failed: 1,
          cancelled: 0,
          done: 2,
        },
        progress: 1,
        isRunning: false,
        isPaused: false,
        isCancelled: false,
        deliveryMode: 'sequential',
        outputFormat: 'original',
        failedCount: 1,
      });
    }
    expect(sr.querySelectorAll('[data-ps-toast="warning"]')).toHaveLength(0);
    const errToast = sr.querySelector('[data-ps-toast="error"]');
    expect(errToast?.querySelector('.ps-toast-msg')?.textContent).toBe('Real err');
    expect(errToast?.querySelector('.ps-toast-detail')).toBeNull();
    app.destroy();
  });
});

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, validateConfig } from '../../src/core/config';
import { createDedupStore } from '../../src/core/dedup';
import { createI18n } from '../../src/core/i18n';
import { createMemoryStorage } from '../../src/core/storage';
import type { AppConfig, PageContext } from '../../src/core/types';
import type { GmDownloadMode } from '../../src/media/downloader';
import type { QueueSnapshot } from '../../src/media/queue-manager';
import { createFloatingPanel } from '../../src/ui/floating-panel';
import { createQueueView } from '../../src/ui/queue-view';
import { createSettingsView } from '../../src/ui/settings-view';
import { createToastManager } from '../../src/ui/toast';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

function createPanelHarness(initialDownloadMode: GmDownloadMode | 'anchor_blob' = 'browser') {
  const host = document.createElement('div');
  const shadowRoot = host.attachShadow({ mode: 'open' });
  document.body.appendChild(host);

  const storage = createMemoryStorage();
  const dedupStore = createDedupStore(storage);
  let config: AppConfig = validateConfig(DEFAULT_CONFIG);
  let downloadMode: GmDownloadMode | 'anchor_blob' = initialDownloadMode;
  const i18n = createI18n(config.language);
  const copyText = vi.fn(async (_t: string) => true);
  const onHistoryChanged = vi.fn();
  const onNotify = vi.fn();
  const queueCallbacks = {
    onPause: vi.fn(),
    onResume: vi.fn(),
    onCancel: vi.fn(),
    onRetryFailed: vi.fn(),
    onClearLog: vi.fn(),
    onCopyResult: vi.fn(),
    copyText,
  };
  const panelCallbacks = {
    onToggleBatchMode: vi.fn(),
    onSelectAll: vi.fn(),
    onInvertSelect: vi.fn(),
    onClearSelect: vi.fn(),
    onDownloadSelected: vi.fn(),
    onDownloadLoaded: vi.fn(),
    onOpenStateChange: vi.fn(),
  };

  const updateConfig = (patch: Partial<AppConfig>): void => {
    const prevLang = config.language;
    config = validateConfig({ ...config, ...patch });
    if (config.language !== prevLang) {
      i18n.setLocale(config.language);
    }
    panel.syncConfig(config);
    settingsView.syncConfig(config);
  };

  const queueView = createQueueView(document, i18n, queueCallbacks);
  const settingsView = createSettingsView({
    doc: document,
    modalParent: shadowRoot,
    i18n,
    dedupStore,
    getConfig: () => config,
    getDownloadMode: () => downloadMode,
    onUpdateConfig: updateConfig,
    onHistoryChanged,
    onNotify,
    copyText,
  });

  const panel = createFloatingPanel({
    shadowRoot,
    doc: document,
    i18n,
    getConfig: () => config,
    queueView,
    settingsView,
    onUpdateConfig: updateConfig,
    ...panelCallbacks,
  });

  return {
    shadowRoot,
    dedupStore,
    i18n,
    copyText,
    onHistoryChanged,
    onNotify,
    queueCallbacks,
    panelCallbacks,
    queueView,
    settingsView,
    panel,
    getConfig: () => config,
    setDownloadMode: (mode: GmDownloadMode | 'anchor_blob') => {
      downloadMode = mode;
      settingsView.syncConfig(config);
    },
    destroy() {
      panel.destroy();
      settingsView.destroy();
      queueView.destroy();
      host.remove();
    },
  };
}

describe('floating-panel, queue-view, and settings-view', () => {
  it('renders strictly 3 format radios, collapses by default, navigates tabs by keyboard, and switches languages live', () => {
    const h = createPanelHarness();
    const ball = h.shadowRoot.querySelector('[data-ps-action="toggle-panel"]') as HTMLButtonElement;
    const drawer = h.shadowRoot.getElementById('ps-drawer') as HTMLElement;

    expect(drawer.hidden).toBe(true);
    expect(ball.getAttribute('aria-expanded')).toBe('false');

    ball.click();
    expect(drawer.hidden).toBe(false);
    expect(ball.getAttribute('aria-expanded')).toBe('true');

    // Strictly 3 format options
    const formatBtns = [...h.shadowRoot.querySelectorAll('[data-ps-format]')];
    expect(formatBtns.map((el) => el.getAttribute('data-ps-format'))).toEqual([
      'original',
      'png',
      'jpg',
    ]);
    expect(formatBtns.map((el) => el.textContent)).toEqual(['原格式', 'PNG', 'JPG (100%)']);

    // Delivery & skipSaved drive live config
    (h.shadowRoot.querySelector('[data-ps-delivery="zip"]') as HTMLButtonElement).click();
    expect(h.getConfig().deliveryMode).toBe('zip');
    expect(
      h.shadowRoot.querySelector('[data-ps-delivery="zip"]')?.getAttribute('aria-checked'),
    ).toBe('true');

    const skipToggle = h.shadowRoot.querySelector(
      '[data-ps-action="toggle-skip-saved"]',
    ) as HTMLInputElement;
    skipToggle.checked = false;
    skipToggle.dispatchEvent(new Event('change'));
    expect(h.getConfig().skipSaved).toBe(false);

    // Keyboard tab navigation
    const actionsTab = h.shadowRoot.querySelector('[data-ps-tab="actions"]') as HTMLButtonElement;
    actionsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(h.shadowRoot.querySelector('[data-ps-tab="queue"]')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    const queueTab = h.shadowRoot.querySelector('[data-ps-tab="queue"]') as HTMLButtonElement;
    queueTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(
      h.shadowRoot.querySelector('[data-ps-tab="settings"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    const settingsTab = h.shadowRoot.querySelector('[data-ps-tab="settings"]') as HTMLButtonElement;
    settingsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(
      h.shadowRoot.querySelector('[data-ps-tab="actions"]')?.getAttribute('aria-selected'),
    ).toBe('true');

    // Board context with 0 loaded disables both download-selected and download-loaded
    const boardCtx: PageContext = {
      kind: 'board',
      sourceLabel: 'Board',
      boardName: 'Ceramics',
      hostname: 'www.pinterest.com',
    };
    h.panel.syncBatchState(0, 0, false, boardCtx);
    const dlSelected = h.shadowRoot.querySelector(
      '[data-ps-action="download-selected"]',
    ) as HTMLButtonElement;
    const dlLoaded = h.shadowRoot.querySelector(
      '[data-ps-action="download-loaded"]',
    ) as HTMLButtonElement;
    expect(dlSelected.disabled).toBe(true);
    expect(dlLoaded.disabled).toBe(true);
    expect(dlLoaded.textContent).toContain('(0)');

    // Board context reveals More Ideas excluded banner (non-button)
    h.panel.syncBatchState(0, 4, false, boardCtx);
    expect(dlSelected.disabled).toBe(true);
    expect(dlLoaded.disabled).toBe(false);
    expect(h.shadowRoot.querySelector('#ps-panel-actions')?.textContent).toContain('更多灵感');

    // Live language switch to EN
    (h.shadowRoot.querySelector('[data-ps-lang="en"]') as HTMLButtonElement).click();
    expect(formatBtns.map((el) => el.textContent)).toEqual(['Original', 'PNG', 'JPG (100%)']);
    expect(h.shadowRoot.querySelector('#ps-panel-actions')?.textContent).toContain('More Ideas');

    // Escape collapses drawer
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(drawer.hidden).toBe(true);

    h.destroy();
  });

  it('renders queue-view progress, comma-split notices, separated HLS copy actions, XSS-safe attempts, and ZIP states', async () => {
    const h = createPanelHarness();
    const xssPayload = '<img src=x onerror=window.__xss=1>';
    const hlsUrl = 'https://v.pinimg.com/videos/hls/clip/master.m3u8';

    const snapshot: QueueSnapshot = {
      items: [
        {
          id: 'i1',
          pinId: '1',
          label: xssPayload,
          status: 'saved',
          progress: 1,
          filename: 'Art_1.mp4',
          notice: 'video_is_mp4,subfolder_flattened',
        },
        {
          id: 'i2',
          pinId: '2',
          label: 'Clip',
          status: 'hls_only',
          progress: 1,
          hlsUrl,
        },
        {
          id: 'i3',
          pinId: '3',
          label: 'Strict fail',
          status: 'failed',
          progress: 1,
          errorCode: 'ORIGINAL_NOT_FOUND',
          errorMessage: '404 on originals',
          attempts: [
            {
              url: `https://i.pinimg.com/originals/aa/bb/cc.jpg?q=${xssPayload}`,
              status: 404,
              contentType: 'text/html',
              reason: 'not_found',
            },
          ],
        },
      ],
      counts: {
        total: 3,
        pending: 0,
        active: 0,
        saved: 1,
        skipped: 0,
        hlsOnly: 1,
        failed: 1,
        cancelled: 0,
        done: 3,
      },
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'zip',
      outputFormat: 'original',
      failedCount: 1,
      zipMemoryWarning: {
        sizeBytes: 600 * 1024 * 1024,
        limitBytes: 500 * 1024 * 1024,
      },
      lastZip: {
        batchId: 'b1',
        filename: 'board.zip',
        status: 'saved',
        entryCount: 1,
        sizeBytes: 1024,
        memoryWarned: true,
        memoryWarnLimitBytes: 500 * 1024 * 1024,
        subfolderFlattened: true,
      },
    };

    h.queueView.update(snapshot);
    const qEl = h.queueView.element;
    expect(qEl.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('100');
    expect(qEl.querySelector('img')).toBeNull();
    expect(qEl.textContent).toContain(xssPayload);
    expect(qEl.textContent).toContain('静音 MP4');
    expect(qEl.textContent).toContain('替换为 _');
    expect(qEl.textContent).toContain('600 MB');
    expect(qEl.textContent).toContain('board.zip');
    expect(qEl.querySelector('.ps-hls-tip')?.textContent).toContain('ffmpeg');
    expect(qEl.querySelector('.ps-hls-tip')?.textContent).toContain('yt-dlp');

    (qEl.querySelector('[data-ps-action="copy-url"]') as HTMLButtonElement).click();
    await Promise.resolve();
    expect(h.copyText).toHaveBeenLastCalledWith(hlsUrl);

    (qEl.querySelector('[data-ps-action="copy-ffmpeg"]') as HTMLButtonElement).click();
    await Promise.resolve();
    expect(h.copyText).toHaveBeenLastCalledWith(`ffmpeg -i '${hlsUrl}' -c copy output.mp4`);

    expect(
      (qEl.querySelector('[data-ps-action="pause-queue"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (qEl.querySelector('[data-ps-action="retry-failed"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    (qEl.querySelector('[data-ps-action="retry-failed"]') as HTMLButtonElement).click();
    expect(h.queueCallbacks.onRetryFailed).toHaveBeenCalledTimes(1);

    h.queueView.update({
      ...snapshot,
      lastZip: {
        ...snapshot.lastZip!,
        status: 'failed',
        errorMessage: 'boom',
      },
    });
    expect(qEl.textContent).toContain('boom');

    h.queueView.update({
      ...snapshot,
      lastZip: {
        ...snapshot.lastZip!,
        status: 'cancelled',
      },
    });
    expect(qEl.textContent).toContain('ZIP 打包已取消');

    h.destroy();
  });

  it('handles template presets, subfolder downloadMode warnings, hotkey validation, and MB->bytes conversion', () => {
    const h = createPanelHarness('browser');
    const sEl = h.settingsView.element;
    const tplInput = sEl.querySelector('[data-ps-input="template"]') as HTMLInputElement;
    const singleOut = sEl.querySelector('[data-ps-preview="single"]') as HTMLElement;
    const carouselOut = sEl.querySelector('[data-ps-preview="carousel"]') as HTMLElement;

    expect(sEl.querySelectorAll('[data-ps-preset]')).toHaveLength(4);
    (sEl.querySelector('[data-ps-preset="1"]') as HTMLButtonElement).click();
    expect(tplInput.value).toBe('{board}/{title}_{pinId}');
    expect(singleOut.textContent).toContain('/');
    expect(carouselOut.textContent).toContain('_01.jpg');
    expect(sEl.textContent).toContain('Browser API');

    // native mode adds subfolderNativeWarn
    h.setDownloadMode('native');
    expect(sEl.textContent).toContain('当前下载模式为 native');

    // disabled mode shows disabled notice
    h.setDownloadMode('disabled');
    expect(sEl.textContent).toContain('disabled');

    // zip delivery + subfolder adds ZIP hint
    (h.shadowRoot.querySelector('[data-ps-delivery="zip"]') as HTMLButtonElement).click();
    expect(sEl.textContent).toContain('压缩包内保留 /');

    // Clearing template mid-typing does not overwrite input, restores on blur
    tplInput.value = '';
    tplInput.dispatchEvent(new Event('input'));
    expect(tplInput.value).toBe('');
    tplInput.dispatchEvent(new Event('blur'));
    expect(tplInput.value).toBe('{board}/{title}_{pinId}');

    // Hotkey validation rejects multi-char input without calling updateConfig
    const hotkeyInput = sEl.querySelector('[data-ps-input="hotkey-key"]') as HTMLInputElement;
    hotkeyInput.value = 'ab';
    hotkeyInput.dispatchEvent(new Event('input'));
    expect(h.getConfig().hotkey).toBe('s');
    const alertTexts = [...sEl.querySelectorAll('[role="alert"]')].map(
      (el) => el.textContent ?? '',
    );
    expect(alertTexts.join('\n')).toContain('请输入单个');

    hotkeyInput.value = 'd';
    hotkeyInput.dispatchEvent(new Event('input'));
    expect(h.getConfig().hotkey).toBe('d');

    // zipMemoryWarnBytes edited in MB, stored in bytes
    const zipMbInput = sEl.querySelector('[data-ps-input="zip-warn-mb"]') as HTMLInputElement;
    zipMbInput.value = '250';
    zipMbInput.dispatchEvent(new Event('change'));
    expect(h.getConfig().zipMemoryWarnBytes).toBe(250 * 1024 * 1024);

    h.destroy();
  });

  it('handles Clear History in-Shadow-DOM modal (Escape priority over drawer), Export Blob, and Import merge/replace errors', () => {
    vi.useFakeTimers();
    const h = createPanelHarness();
    const sEl = h.settingsView.element;
    h.dedupStore.markPinComplete('1001', 1, ['main'], 'image');
    h.settingsView.refreshHistoryCount();
    expect(sEl.textContent).toContain('1 个 Pin');

    // Open drawer and clear modal
    h.panel.setOpen(true);
    (sEl.querySelector('[data-ps-action="clear-history"]') as HTMLButtonElement).click();
    const modal = h.shadowRoot.querySelector('[role="dialog"]') as HTMLElement;
    expect(modal).not.toBeNull();
    expect(modal.getAttribute('aria-modal')).toBe('true');
    expect(h.settingsView.isConfirmOpen()).toBe(true);

    // Escape closes modal FIRST without collapsing drawer
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(h.settingsView.isConfirmOpen()).toBe(false);
    expect(h.panel.isOpen()).toBe(true);
    expect(h.dedupStore.getCount()).toBe(1);

    // Re-open and confirm clear
    (sEl.querySelector('[data-ps-action="clear-history"]') as HTMLButtonElement).click();
    (
      h.shadowRoot.querySelector('[data-ps-action="confirm-clear-history"]') as HTMLButtonElement
    ).click();
    expect(h.dedupStore.getCount()).toBe(0);
    expect(h.onHistoryChanged).toHaveBeenCalledTimes(1);

    // Invalid JSON import keeps textarea & history intact and re-translates on locale switch
    const textarea = sEl.querySelector('[data-ps-input="import-json"]') as HTMLTextAreaElement;
    textarea.value = '{not-valid-json';
    (sEl.querySelector('[data-ps-action="import-history"]') as HTMLButtonElement).click();
    expect(textarea.value).toBe('{not-valid-json');
    expect(sEl.textContent).toContain('JSON 语法无效');

    h.i18n.setLocale('en');
    expect(sEl.textContent).toContain('Invalid JSON syntax');

    // Valid import (merge) clears textarea & updates count
    textarea.value = JSON.stringify({
      schemaVersion: 1,
      records: {
        '2002': {
          pinId: '2002',
          savedAt: Date.now(),
          totalMedia: 1,
          savedMediaKeys: ['main'],
          pinType: 'image',
        },
      },
    });
    (sEl.querySelector('[data-ps-action="import-history"]') as HTMLButtonElement).click();
    expect(textarea.value).toBe('');
    expect(h.dedupStore.getCount()).toBe(1);

    // Replace mode replaces records cleanly
    const modeSelect = sEl.querySelector('[data-ps-input="import-mode"]') as HTMLSelectElement;
    modeSelect.value = 'replace';
    textarea.value = JSON.stringify({ schemaVersion: 1, records: {} });
    (sEl.querySelector('[data-ps-action="import-history"]') as HTMLButtonElement).click();
    expect(h.dedupStore.getCount()).toBe(0);

    // Empty textarea + import button triggers file input click
    const fileInput = sEl.querySelector('[data-ps-input="import-file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, 'click');
    (sEl.querySelector('[data-ps-action="import-history"]') as HTMLButtonElement).click();
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Export JSON delays revokeObjectURL >= 5000ms
    const createObjSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    (sEl.querySelector('[data-ps-action="export-history"]') as HTMLButtonElement).click();
    expect(createObjSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(4999);
    expect(revokeSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revokeSpy).toHaveBeenCalledWith('blob:mock-export');

    h.destroy();
  });

  it('preserves expanded queue <details> across ticks, enables Resume/Cancel when idle-paused with pending items, and cleans empty ZIP failure message', () => {
    const h = createPanelHarness();
    const baseSnapshot: QueueSnapshot = {
      items: [
        {
          id: 'item-a',
          pinId: '1',
          label: 'Pin 1',
          status: 'failed',
          progress: 1,
          errorCode: 'ORIGINAL_NOT_FOUND',
          attempts: [
            {
              url: 'https://i.pinimg.com/originals/aa/bb/1.jpg',
              status: 404,
              reason: 'not_found',
            },
          ],
        },
        {
          id: 'item-b',
          pinId: '2',
          label: 'Pin 2',
          status: 'pending',
          progress: 0,
        },
      ],
      counts: {
        total: 2,
        pending: 1,
        active: 0,
        saved: 0,
        skipped: 0,
        hlsOnly: 0,
        failed: 1,
        cancelled: 0,
        done: 1,
      },
      progress: 0.5,
      isRunning: false,
      isPaused: true,
      isCancelled: false,
      deliveryMode: 'zip',
      outputFormat: 'original',
      failedCount: 1,
      lastZip: {
        batchId: 'b1',
        status: 'failed',
        entryCount: 0,
        sizeBytes: 0,
        memoryWarned: false,
        memoryWarnLimitBytes: 500 * 1024 * 1024,
        subfolderFlattened: false,
      },
    };

    h.queueView.update(baseSnapshot);
    const qEl = h.queueView.element;
    const details = qEl.querySelector('[data-ps-queue-id="item-a"] details') as HTMLDetailsElement;
    expect(details).not.toBeNull();
    details.open = true;

    // Idle-paused with pending > 0 enables Resume & Cancel
    expect(
      (qEl.querySelector('[data-ps-action="resume-queue"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      (qEl.querySelector('[data-ps-action="cancel-queue"]') as HTMLButtonElement).disabled,
    ).toBe(false);

    // Empty ZIP failure omits trailing colon
    const zipBanner = qEl.querySelector('.ps-banner-error') as HTMLElement;
    expect(zipBanner.textContent).not.toMatch(/[:：]\s*$/);

    // Progress tick on item-b preserves item-a's <details>.open
    h.queueView.update({
      ...baseSnapshot,
      items: [
        baseSnapshot.items[0]!,
        { ...baseSnapshot.items[1]!, status: 'downloading', progress: 0.6 },
      ],
      isRunning: true,
    });
    const detailsAfter = qEl.querySelector(
      '[data-ps-queue-id="item-a"] details',
    ) as HTMLDetailsElement;
    expect(detailsAfter).toBe(details);
    expect(detailsAfter.open).toBe(true);

    h.destroy();
  });

  it('closes confirm modal on setOpen(false), validates numeric/hotkey/import edge cases, and guards Escape during IME composition', () => {
    const h = createPanelHarness();
    const sEl = h.settingsView.element;

    // setOpen(false) closes Clear History modal & modal traps Tab/Shift+Tab
    h.panel.setOpen(true);
    (sEl.querySelector('[data-ps-action="clear-history"]') as HTMLButtonElement).click();
    expect(h.settingsView.isConfirmOpen()).toBe(true);
    const cancelClearBtn = h.shadowRoot.querySelector(
      '[data-ps-action="cancel-clear-history"]',
    ) as HTMLButtonElement;
    const confirmClearBtn = h.shadowRoot.querySelector(
      '[data-ps-action="confirm-clear-history"]',
    ) as HTMLButtonElement;
    cancelClearBtn.focus();
    const shiftTabEv = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEv);
    expect(shiftTabEv.defaultPrevented).toBe(true);
    expect(h.shadowRoot.activeElement).toBe(confirmClearBtn);

    const tabEv = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(true);
    expect(h.shadowRoot.activeElement).toBe(cancelClearBtn);

    h.panel.setOpen(false);
    expect(h.settingsView.isConfirmOpen()).toBe(false);

    // Escape during IME composition does NOT collapse open drawer
    h.panel.setOpen(true);
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
    );
    expect(h.panel.isOpen()).toBe(true);

    // Empty save-delay restores previous config value instead of setting 0
    const delayInput = sEl.querySelector('[data-ps-input="save-delay"]') as HTMLInputElement;
    const prevDelay = h.getConfig().saveDelayMs;
    delayInput.value = '';
    delayInput.dispatchEvent(new Event('change'));
    expect(h.getConfig().saveDelayMs).toBe(prevDelay);
    expect(delayInput.value).toBe(String(prevDelay));

    // zip-warn-mb rejects empty, < 1, > 65536 and restores previous value
    const zipInput = sEl.querySelector('[data-ps-input="zip-warn-mb"]') as HTMLInputElement;
    const prevZipBytes = h.getConfig().zipMemoryWarnBytes;
    const prevZipMb = String(Math.round(prevZipBytes / (1024 * 1024)));
    for (const bad of ['', '0.5', '0', '-10', '99999']) {
      zipInput.value = bad;
      zipInput.dispatchEvent(new Event('change'));
      expect(h.getConfig().zipMemoryWarnBytes).toBe(prevZipBytes);
      expect(zipInput.value).toBe(prevZipMb);
    }

    // Invalid hotkey blur restores valid key AND hides hotkeyError
    const hotkeyInput = sEl.querySelector('[data-ps-input="hotkey-key"]') as HTMLInputElement;
    hotkeyInput.value = '中';
    hotkeyInput.dispatchEvent(new Event('input'));
    const hotkeyErr = sEl.querySelector('.ps-banner-error') as HTMLElement;
    expect(hotkeyErr.hidden).toBe(false);
    hotkeyInput.dispatchEvent(new Event('blur'));
    expect(hotkeyInput.value).toBe('s');
    expect(hotkeyErr.hidden).toBe(true);

    // Unknown ImportErrorCode omits "(undefined)"
    vi.spyOn(h.dedupStore, 'importJson').mockReturnValueOnce({
      ok: false,
      imported: 0,
      skipped: 0,
      total: 0,
      error: 'TOTALLY_UNKNOWN' as never,
    });
    const textarea = sEl.querySelector('[data-ps-input="import-json"]') as HTMLTextAreaElement;
    textarea.value = '{}';
    (sEl.querySelector('[data-ps-action="import-history"]') as HTMLButtonElement).click();
    expect(sEl.textContent).not.toContain('undefined');

    // Whitespace-only template previews config.filenameTemplate on locale switch
    (sEl.querySelector('[data-ps-preset="3"]') as HTMLButtonElement).click();
    const tplInput = sEl.querySelector('[data-ps-input="template"]') as HTMLInputElement;
    tplInput.value = '   ';
    h.i18n.setLocale('en');
    expect(sEl.querySelector('[data-ps-preview="single"]')?.textContent).toBe(
      'Ceramics/15762667477554823.jpg',
    );

    // Oversized import file (> 32 MB) rejected before calling file.text()
    const fileInput = sEl.querySelector('[data-ps-input="import-file"]') as HTMLInputElement;
    const textSpy = vi.fn(async () => '{}');
    const oversizedFile = {
      name: 'huge.json',
      size: 33 * 1024 * 1024,
      type: 'application/json',
      text: textSpy,
    } as unknown as File;
    Object.defineProperty(fileInput, 'files', {
      value: [oversizedFile],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event('change'));
    expect(textSpy).not.toHaveBeenCalled();
    expect(sEl.textContent).toContain('Failed to read file');

    // Whitespace-only lastZip.errorMessage omits trailing ": "
    h.queueView.update({
      items: [],
      counts: {
        total: 0,
        pending: 0,
        active: 0,
        saved: 0,
        skipped: 0,
        hlsOnly: 0,
        failed: 0,
        cancelled: 0,
        done: 0,
      },
      progress: 0,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'zip',
      outputFormat: 'original',
      failedCount: 0,
      lastZip: {
        batchId: 'b-ws',
        status: 'failed',
        entryCount: 1,
        sizeBytes: 0,
        memoryWarned: false,
        memoryWarnLimitBytes: 500 * 1024 * 1024,
        subfolderFlattened: false,
        errorMessage: '   ',
      },
    });
    const zipErrBanner = h.queueView.element.querySelector('.ps-banner-error') as HTMLElement;
    expect(zipErrBanner.textContent).toBe('ZIP packing failed');

    h.destroy();
  });

  it('APP-01/UI-01: trims whitespace detail/hlsUrl/copyUrl in toast and queue-view and guards copyFn callbacks after destroy', async () => {
    const h = createPanelHarness();
    const toast = createToastManager(h.shadowRoot, h.i18n);
    toast.show('error', 'Error', { detail: '   ', hlsUrl: '   ', copyUrl: '   ' });
    const toastEl = h.shadowRoot.querySelector('[data-ps-toast="error"]') as HTMLElement;
    expect(toastEl.querySelector('.ps-toast-detail')).toBeNull();
    expect(toastEl.querySelector('.ps-hls-url')).toBeNull();
    expect(toastEl.querySelector('[data-ps-action="copy-url"]')).toBeNull();
    toast.destroy();

    h.queueView.update({
      items: [
        {
          id: 'hls-ws',
          pinId: '90',
          label: 'HLS ws',
          status: 'hls_only',
          progress: 1,
          hlsUrl: '   ',
        },
      ],
      counts: {
        total: 1,
        pending: 0,
        active: 0,
        saved: 0,
        skipped: 0,
        hlsOnly: 1,
        failed: 0,
        cancelled: 0,
        done: 1,
      },
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'original',
      failedCount: 0,
    });
    expect(h.queueView.element.querySelector('.ps-hls-box')).toBeNull();
    h.destroy();

    // UI-01: destroyed queueView / settingsView ignore late copyFn resolutions
    let resolveQueueCopy!: (ok: boolean) => void;
    let resolveSettingsCopy!: (ok: boolean) => void;
    const onCopyResult = vi.fn();
    const onNotify = vi.fn();
    const host = document.createElement('div');
    const sr = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const storage = createMemoryStorage();
    const dedup = createDedupStore(storage);
    const i18n = createI18n('en');
    const qv = createQueueView(document, i18n, {
      onPause: vi.fn(),
      onResume: vi.fn(),
      onCancel: vi.fn(),
      onRetryFailed: vi.fn(),
      onClearLog: vi.fn(),
      onCopyResult,
      copyText: () =>
        new Promise<boolean>((resolve) => {
          resolveQueueCopy = resolve;
        }),
    });
    qv.update({
      items: [
        {
          id: 'hls-ok',
          pinId: '91',
          label: 'HLS ok',
          status: 'hls_only',
          progress: 1,
          hlsUrl: 'https://v.pinimg.com/videos/mc/hls/a.m3u8',
        },
      ],
      counts: {
        total: 1,
        pending: 0,
        active: 0,
        saved: 0,
        skipped: 0,
        hlsOnly: 1,
        failed: 0,
        cancelled: 0,
        done: 1,
      },
      progress: 1,
      isRunning: false,
      isPaused: false,
      isCancelled: false,
      deliveryMode: 'sequential',
      outputFormat: 'original',
      failedCount: 0,
    });
    (qv.element.querySelector('[data-ps-action="copy-url"]') as HTMLButtonElement).click();
    qv.destroy();
    resolveQueueCopy(true);

    const sv = createSettingsView({
      doc: document,
      modalParent: sr,
      i18n,
      dedupStore: dedup,
      getConfig: () => validateConfig(DEFAULT_CONFIG),
      getDownloadMode: () => 'browser',
      onUpdateConfig: vi.fn(),
      onHistoryChanged: vi.fn(),
      onNotify,
      copyText: () =>
        new Promise<boolean>((resolve) => {
          resolveSettingsCopy = resolve;
        }),
    });
    (sv.element.querySelector('[data-ps-action="copy-history"]') as HTMLButtonElement).click();
    sv.destroy();
    resolveSettingsCopy(true);

    await Promise.resolve();
    await Promise.resolve();
    expect(onCopyResult).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();
  });

  it('NEW-06: ignores importFileInput async file.text() resolution and rejection after settingsView.destroy()', async () => {
    const dedup = createDedupStore(createMemoryStorage());
    const i18n = createI18n('zh-CN');
    const host = document.createElement('div');
    const sr = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const onNotify = vi.fn();
    const onHistoryChanged = vi.fn();

    const sv = createSettingsView({
      doc: document,
      modalParent: sr,
      i18n,
      dedupStore: dedup,
      getConfig: () => validateConfig(DEFAULT_CONFIG),
      getDownloadMode: () => 'browser',
      onUpdateConfig: vi.fn(),
      onHistoryChanged,
      onNotify,
    });
    const input = sv.element.querySelector('input[type="file"]') as HTMLInputElement;
    let resolveText!: (value: string) => void;
    const fakeFile = {
      size: 64,
      text: () =>
        new Promise<string>((resolve) => {
          resolveText = resolve;
        }),
    };
    Object.defineProperty(input, 'files', { configurable: true, value: [fakeFile] });
    input.dispatchEvent(new Event('change'));
    sv.destroy();
    resolveText(JSON.stringify({ schemaVersion: 1, records: {} }));
    await Promise.resolve();
    await Promise.resolve();
    expect(onHistoryChanged).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();

    let rejectText!: (err: unknown) => void;
    const sv2 = createSettingsView({
      doc: document,
      modalParent: sr,
      i18n,
      dedupStore: dedup,
      getConfig: () => validateConfig(DEFAULT_CONFIG),
      getDownloadMode: () => 'browser',
      onUpdateConfig: vi.fn(),
      onHistoryChanged,
      onNotify,
    });
    const input2 = sv2.element.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input2, 'files', {
      configurable: true,
      value: [
        {
          size: 64,
          text: () =>
            new Promise<string>((_, reject) => {
              rejectText = reject;
            }),
        },
      ],
    });
    input2.dispatchEvent(new Event('change'));
    sv2.destroy();
    rejectText(new Error('read failed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(onHistoryChanged).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();
  });
});

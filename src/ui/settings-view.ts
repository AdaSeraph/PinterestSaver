import type { DedupStore, ImportErrorCode } from '../core/dedup';
import { DEFAULT_TEMPLATE, previewTemplate, TEMPLATE_PRESETS } from '../core/filename';
import { IMPORT_ERROR_I18N_KEYS, type I18nController, type I18nKey } from '../core/i18n';
import type { AppConfig, Locale } from '../core/types';
import type { GmDownloadMode } from '../media/downloader';
import { copyTextToClipboard, createEl } from './shadow-host';

const TEMPLATE_TOKENS: readonly string[] = [
  '{board}',
  '{title}',
  '{pinId}',
  '{author}',
  '{index}',
  '{ext}',
] as const;

const TOKEN_I18N_KEYS: Readonly<Record<string, I18nKey>> = {
  '{board}': 'settings.token.board',
  '{title}': 'settings.token.title',
  '{pinId}': 'settings.token.pinId',
  '{author}': 'settings.token.author',
  '{index}': 'settings.token.index',
  '{ext}': 'settings.token.ext',
};

const PRINTABLE_ASCII_CHAR_RE = /^[\x21-\x7e]$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const EXPORT_REVOKE_DELAY_MS = 5000;
const MAX_ZIP_WARN_MB = 65_536;
const MAX_IMPORT_FILE_BYTES = 32 * 1024 * 1024;

export type UiDownloadMode = GmDownloadMode | 'anchor_blob' | 'unknown';

export interface SettingsViewOptions {
  doc: Document;
  modalParent: ShadowRoot;
  i18n: I18nController;
  dedupStore: Pick<DedupStore, 'getCount' | 'clear' | 'exportJson' | 'importJson'>;
  getConfig: () => AppConfig;
  getDownloadMode: () => UiDownloadMode;
  onUpdateConfig: (patch: Partial<AppConfig>) => void;
  onHistoryChanged: () => void;
  onNotify: (
    level: 'info' | 'success' | 'warning' | 'error',
    key: I18nKey,
    params?: Readonly<Record<string, string | number>>,
  ) => void;
  copyText?: (text: string) => Promise<boolean>;
}

export interface SettingsViewController {
  element: HTMLDivElement;
  syncConfig(config: AppConfig): void;
  refreshHistoryCount(): void;
  isConfirmOpen(): boolean;
  closeConfirmModal(): void;
  destroy(): void;
}

export function createSettingsView(options: SettingsViewOptions): SettingsViewController {
  const {
    doc,
    modalParent,
    i18n,
    dedupStore,
    getConfig,
    getDownloadMode,
    onUpdateConfig,
    onHistoryChanged,
    onNotify,
  } = options;
  const copyFn = options.copyText ?? copyTextToClipboard;

  const root = createEl(doc, 'div', 'ps-section');

  // --- Language Switch ---
  const langSection = createEl(doc, 'div', 'ps-section');
  const langTitle = createEl(doc, 'p', 'ps-section-title');
  const langGroup = createEl(doc, 'div', 'ps-radio-group');
  langGroup.setAttribute('role', 'radiogroup');

  const makeLangBtn = (lang: Locale): HTMLButtonElement => {
    const btn = createEl(doc, 'button', 'ps-radio-option');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('data-ps-lang', lang);
    btn.addEventListener('click', () => {
      onUpdateConfig({ language: lang });
    });
    langGroup.appendChild(btn);
    return btn;
  };
  const langZhBtn = makeLangBtn('zh-CN');
  const langEnBtn = makeLangBtn('en');
  langSection.appendChild(langTitle);
  langSection.appendChild(langGroup);

  // --- Template Presets & Custom Input ---
  const tplSection = createEl(doc, 'div', 'ps-section');
  const tplTitle = createEl(doc, 'p', 'ps-section-title');
  const presetsLabel = createEl(doc, 'p', 'ps-hint');
  const presetsWrap = createEl(doc, 'div', 'ps-presets');
  const presetBtns: HTMLButtonElement[] = TEMPLATE_PRESETS.map((preset, idx) => {
    const btn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
    btn.type = 'button';
    btn.setAttribute('data-ps-preset', String(idx));
    btn.addEventListener('click', () => {
      tplInput.value = preset;
      onUpdateConfig({ filenameTemplate: preset });
      updatePreviewAndSubfolderBanners(preset);
    });
    presetsWrap.appendChild(btn);
    return btn;
  });

  const tplInput = doc.createElement('input');
  tplInput.type = 'text';
  tplInput.className = 'ps-input';
  tplInput.setAttribute('data-ps-input', 'template');

  const tokensLabel = createEl(doc, 'p', 'ps-hint');
  const chipsWrap = createEl(doc, 'div', 'ps-chips');
  const chipBtns = TEMPLATE_TOKENS.map((token) => {
    const chip = createEl(doc, 'button', 'ps-chip', token);
    chip.type = 'button';
    chip.addEventListener('click', () => {
      const start = tplInput.selectionStart ?? tplInput.value.length;
      const end = tplInput.selectionEnd ?? tplInput.value.length;
      const before = tplInput.value.slice(0, start);
      const after = tplInput.value.slice(end);
      const next = `${before}${token}${after}`;
      tplInput.value = next;
      try {
        const caret = start + token.length;
        tplInput.setSelectionRange(caret, caret);
        tplInput.focus();
      } catch {
        // Ignore selection errors in non-interactive DOM stubs.
      }
      const trimmed = next.trim();
      if (trimmed) {
        onUpdateConfig({ filenameTemplate: trimmed });
      }
      updatePreviewAndSubfolderBanners(next);
    });
    chipsWrap.appendChild(chip);
    return { token, chip };
  });

  const previewBox = createEl(doc, 'div', 'ps-preview-box');
  const singleRow = createEl(doc, 'div', 'ps-preview-row');
  const singleLabel = createEl(doc, 'span', 'ps-preview-label');
  const singleOut = doc.createElement('output');
  singleOut.className = 'ps-preview-val';
  singleOut.setAttribute('data-ps-preview', 'single');
  singleRow.appendChild(singleLabel);
  singleRow.appendChild(singleOut);

  const carouselRow = createEl(doc, 'div', 'ps-preview-row');
  const carouselLabel = createEl(doc, 'span', 'ps-preview-label');
  const carouselOut = doc.createElement('output');
  carouselOut.className = 'ps-preview-val';
  carouselOut.setAttribute('data-ps-preview', 'carousel');
  carouselRow.appendChild(carouselLabel);
  carouselRow.appendChild(carouselOut);
  previewBox.appendChild(singleRow);
  previewBox.appendChild(carouselRow);

  const subfolderNotice = createEl(doc, 'p', 'ps-banner ps-banner-info');
  subfolderNotice.setAttribute('role', 'note');
  subfolderNotice.hidden = true;

  const subfolderNativeWarn = createEl(doc, 'p', 'ps-banner ps-banner-warn');
  subfolderNativeWarn.setAttribute('role', 'alert');
  subfolderNativeWarn.hidden = true;

  const disabledModeBanner = createEl(doc, 'p', 'ps-banner ps-banner-info');
  disabledModeBanner.setAttribute('role', 'note');
  disabledModeBanner.hidden = true;

  const zipSubfolderHint = createEl(doc, 'p', 'ps-banner ps-banner-info');
  zipSubfolderHint.setAttribute('role', 'note');
  zipSubfolderHint.hidden = true;

  tplSection.appendChild(tplTitle);
  tplSection.appendChild(presetsLabel);
  tplSection.appendChild(presetsWrap);
  tplSection.appendChild(tplInput);
  tplSection.appendChild(tokensLabel);
  tplSection.appendChild(chipsWrap);
  tplSection.appendChild(previewBox);
  tplSection.appendChild(subfolderNotice);
  tplSection.appendChild(subfolderNativeWarn);
  tplSection.appendChild(zipSubfolderHint);
  tplSection.appendChild(disabledModeBanner);

  // --- Hotkey ---
  const hotkeySection = createEl(doc, 'div', 'ps-section');
  const hotkeyTitle = createEl(doc, 'p', 'ps-section-title');
  const hotkeyToggleLabel = createEl(doc, 'label', 'ps-switch-row');
  const hotkeyToggleSpan = createEl(doc, 'span');
  const hotkeyToggle = doc.createElement('input');
  hotkeyToggle.type = 'checkbox';
  hotkeyToggle.setAttribute('data-ps-toggle', 'hotkey-enabled');
  hotkeyToggle.addEventListener('change', () => {
    onUpdateConfig({ hotkeyEnabled: hotkeyToggle.checked });
  });
  hotkeyToggleLabel.appendChild(hotkeyToggleSpan);
  hotkeyToggleLabel.appendChild(hotkeyToggle);

  const hotkeyKeyLabel = createEl(doc, 'label', 'ps-field-label');
  const hotkeyKeyText = createEl(doc, 'span');
  const hotkeyInput = doc.createElement('input');
  hotkeyInput.type = 'text';
  hotkeyInput.maxLength = 4;
  hotkeyInput.className = 'ps-input';
  hotkeyInput.setAttribute('data-ps-input', 'hotkey-key');
  hotkeyKeyLabel.appendChild(hotkeyKeyText);
  hotkeyKeyLabel.appendChild(hotkeyInput);

  const hotkeyError = createEl(doc, 'p', 'ps-banner ps-banner-error');
  hotkeyError.setAttribute('role', 'alert');
  hotkeyError.hidden = true;

  const hotkeyHint = createEl(doc, 'p', 'ps-hint');

  hotkeyInput.addEventListener('input', () => {
    const raw = hotkeyInput.value.trim();
    if (!PRINTABLE_ASCII_CHAR_RE.test(raw)) {
      hotkeyError.textContent = i18n.t('settings.hotkeyInvalid');
      hotkeyError.hidden = false;
      return;
    }
    hotkeyError.hidden = true;
    hotkeyError.textContent = '';
    onUpdateConfig({ hotkey: raw.toLowerCase() });
  });

  hotkeyInput.addEventListener('blur', () => {
    const raw = hotkeyInput.value.trim();
    if (!PRINTABLE_ASCII_CHAR_RE.test(raw)) {
      hotkeyInput.value = getConfig().hotkey;
      hotkeyError.hidden = true;
      hotkeyError.textContent = '';
    }
  });

  hotkeySection.appendChild(hotkeyTitle);
  hotkeySection.appendChild(hotkeyToggleLabel);
  hotkeySection.appendChild(hotkeyKeyLabel);
  hotkeySection.appendChild(hotkeyError);
  hotkeySection.appendChild(hotkeyHint);

  // --- Advanced Settings ---
  const advGrid = createEl(doc, 'div', 'ps-grid-2');

  const concLabel = createEl(doc, 'label', 'ps-field-label');
  const concText = createEl(doc, 'span');
  const concSelect = doc.createElement('select');
  concSelect.className = 'ps-select';
  concSelect.setAttribute('data-ps-input', 'concurrency');
  for (const val of ['1', '2', '3']) {
    const opt = doc.createElement('option');
    opt.value = val;
    opt.textContent = val;
    concSelect.appendChild(opt);
  }
  concSelect.addEventListener('change', () => {
    const num = Number(concSelect.value);
    const clamped: 1 | 2 | 3 = num === 1 ? 1 : num === 3 ? 3 : 2;
    onUpdateConfig({ fetchConcurrency: clamped });
  });
  concLabel.appendChild(concText);
  concLabel.appendChild(concSelect);

  const delayLabel = createEl(doc, 'label', 'ps-field-label');
  const delayText = createEl(doc, 'span');
  const delayInput = doc.createElement('input');
  delayInput.type = 'number';
  delayInput.min = '0';
  delayInput.max = '10000';
  delayInput.step = '50';
  delayInput.className = 'ps-input';
  delayInput.setAttribute('data-ps-input', 'save-delay');
  delayInput.addEventListener('change', () => {
    const raw = delayInput.value.trim();
    const num = raw === '' ? Number.NaN : Number(raw);
    if (Number.isFinite(num) && num >= 0) {
      const clamped = Math.min(10_000, Math.round(num));
      delayInput.value = String(clamped);
      onUpdateConfig({ saveDelayMs: clamped });
    } else {
      delayInput.value = String(getConfig().saveDelayMs);
    }
  });
  delayLabel.appendChild(delayText);
  delayLabel.appendChild(delayInput);

  const zipWarnLabel = createEl(doc, 'label', 'ps-field-label');
  const zipWarnText = createEl(doc, 'span');
  const zipWarnInput = doc.createElement('input');
  zipWarnInput.type = 'number';
  zipWarnInput.min = '1';
  zipWarnInput.max = String(MAX_ZIP_WARN_MB);
  zipWarnInput.step = '10';
  zipWarnInput.className = 'ps-input';
  zipWarnInput.setAttribute('data-ps-input', 'zip-warn-mb');
  zipWarnInput.addEventListener('change', () => {
    const raw = zipWarnInput.value.trim();
    const mb = raw === '' ? Number.NaN : Number(raw);
    if (Number.isFinite(mb) && mb >= 1 && mb <= MAX_ZIP_WARN_MB) {
      const roundedMb = Math.round(mb);
      const bytes = roundedMb * 1024 * 1024;
      if (Number.isSafeInteger(bytes)) {
        zipWarnInput.value = String(roundedMb);
        onUpdateConfig({ zipMemoryWarnBytes: bytes });
        return;
      }
    }
    zipWarnInput.value = String(
      Math.max(1, Math.round(getConfig().zipMemoryWarnBytes / (1024 * 1024))),
    );
  });
  zipWarnLabel.appendChild(zipWarnText);
  zipWarnLabel.appendChild(zipWarnInput);

  const bgLabel = createEl(doc, 'label', 'ps-field-label');
  const bgText = createEl(doc, 'span');
  const bgInput = doc.createElement('input');
  bgInput.type = 'text';
  bgInput.placeholder = '#FFFFFF';
  bgInput.className = 'ps-input';
  bgInput.setAttribute('data-ps-input', 'jpeg-bg');
  bgInput.addEventListener('change', () => {
    const raw = bgInput.value.trim();
    if (HEX_COLOR_RE.test(raw)) {
      onUpdateConfig({ jpegBackgroundHex: raw.toUpperCase() });
    } else {
      bgInput.value = getConfig().jpegBackgroundHex;
    }
  });
  bgLabel.appendChild(bgText);
  bgLabel.appendChild(bgInput);

  advGrid.appendChild(concLabel);
  advGrid.appendChild(delayLabel);
  advGrid.appendChild(zipWarnLabel);
  advGrid.appendChild(bgLabel);

  // --- History Section ---
  const historySection = createEl(doc, 'div', 'ps-section');
  const historyTitle = createEl(doc, 'p', 'ps-section-title');
  const historyCountEl = createEl(doc, 'p', 'ps-count-text');

  const historyActions = createEl(doc, 'div', 'ps-row');
  const clearBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm ps-btn-danger');
  clearBtn.type = 'button';
  clearBtn.setAttribute('data-ps-action', 'clear-history');

  const exportBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  exportBtn.type = 'button';
  exportBtn.setAttribute('data-ps-action', 'export-history');

  const copyExportBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  copyExportBtn.type = 'button';
  copyExportBtn.setAttribute('data-ps-action', 'copy-history');

  historyActions.appendChild(exportBtn);
  historyActions.appendChild(copyExportBtn);
  historyActions.appendChild(clearBtn);

  const importModeLabel = createEl(doc, 'label', 'ps-field-label');
  const importModeText = createEl(doc, 'span');
  const importModeSelect = doc.createElement('select');
  importModeSelect.className = 'ps-select';
  importModeSelect.setAttribute('data-ps-input', 'import-mode');
  const mergeOpt = doc.createElement('option');
  mergeOpt.value = 'merge';
  mergeOpt.selected = true;
  const replaceOpt = doc.createElement('option');
  replaceOpt.value = 'replace';
  importModeSelect.appendChild(mergeOpt);
  importModeSelect.appendChild(replaceOpt);
  importModeLabel.appendChild(importModeText);
  importModeLabel.appendChild(importModeSelect);

  const importFileLabel = createEl(doc, 'label', 'ps-field-label');
  const importFileText = createEl(doc, 'span');
  const importFileInput = doc.createElement('input');
  importFileInput.type = 'file';
  importFileInput.accept = '.json,application/json';
  importFileInput.setAttribute('data-ps-input', 'import-file');
  importFileLabel.appendChild(importFileText);
  importFileLabel.appendChild(importFileInput);

  const importPasteLabel = createEl(doc, 'label', 'ps-field-label');
  const importPasteText = createEl(doc, 'span');
  const importTextarea = doc.createElement('textarea');
  importTextarea.className = 'ps-textarea';
  importTextarea.setAttribute('data-ps-input', 'import-json');
  importPasteLabel.appendChild(importPasteText);
  importPasteLabel.appendChild(importTextarea);

  const importBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  importBtn.type = 'button';
  importBtn.setAttribute('data-ps-action', 'import-history');

  const importErrorBanner = createEl(doc, 'p', 'ps-banner ps-banner-error');
  importErrorBanner.setAttribute('role', 'alert');
  importErrorBanner.hidden = true;

  historySection.appendChild(historyTitle);
  historySection.appendChild(historyCountEl);
  historySection.appendChild(historyActions);
  historySection.appendChild(importModeLabel);
  historySection.appendChild(importFileLabel);
  historySection.appendChild(importPasteLabel);
  historySection.appendChild(importBtn);
  historySection.appendChild(importErrorBanner);

  // --- In-Shadow-DOM Clear History Confirm Modal ---
  const modalBackdrop = createEl(doc, 'div', 'ps-modal-backdrop');
  modalBackdrop.hidden = true;

  const modalDialog = createEl(doc, 'div', 'ps-modal');
  modalDialog.setAttribute('role', 'dialog');
  modalDialog.setAttribute('aria-modal', 'true');
  modalDialog.setAttribute('aria-labelledby', 'ps-clear-modal-title');

  const modalTitle = createEl(doc, 'h3', 'ps-modal-title');
  modalTitle.id = 'ps-clear-modal-title';
  const modalBody = createEl(doc, 'p', 'ps-modal-body');

  const modalActions = createEl(doc, 'div', 'ps-modal-actions');
  const cancelClearBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  cancelClearBtn.type = 'button';
  cancelClearBtn.setAttribute('data-ps-action', 'cancel-clear-history');

  const confirmClearBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm ps-btn-danger');
  confirmClearBtn.type = 'button';
  confirmClearBtn.setAttribute('data-ps-action', 'confirm-clear-history');

  modalActions.appendChild(cancelClearBtn);
  modalActions.appendChild(confirmClearBtn);
  modalDialog.appendChild(modalTitle);
  modalDialog.appendChild(modalBody);
  modalDialog.appendChild(modalActions);
  modalBackdrop.appendChild(modalDialog);
  modalParent.appendChild(modalBackdrop);

  type ImportErrorState = { kind: 'file' } | { kind: 'schema'; code?: ImportErrorCode } | null;
  let lastImportError: ImportErrorState = null;

  const formatImportError = (state: Exclude<ImportErrorState, null>): string => {
    if (state.kind === 'file') {
      return i18n.t('settings.historyImportFileError');
    }
    const base = i18n.t('settings.historyImportInvalid');
    const detail =
      state.code && Object.prototype.hasOwnProperty.call(IMPORT_ERROR_I18N_KEYS, state.code)
        ? i18n.t(IMPORT_ERROR_I18N_KEYS[state.code])
        : '';
    return detail ? `${base} (${detail})` : base;
  };

  const closeConfirmModal = (): void => {
    if (modalBackdrop.hidden) {
      return;
    }
    modalBackdrop.hidden = true;
    try {
      clearBtn.focus();
    } catch {
      // Ignore focus errors in DOM stubs.
    }
  };

  const openConfirmModal = (): void => {
    const count = dedupStore.getCount();
    modalTitle.textContent = i18n.t('settings.historyClearTitle');
    modalBody.textContent = i18n.t('settings.historyClearConfirm', { count });
    modalBackdrop.hidden = false;
    try {
      cancelClearBtn.focus();
    } catch {
      // Ignore focus errors in DOM stubs.
    }
  };

  const onModalKeyDown = (event: KeyboardEvent): void => {
    if (modalBackdrop.hidden || event.key !== 'Tab') {
      return;
    }
    const focusables = [cancelClearBtn, confirmClearBtn];
    const active = modalParent.activeElement ?? doc.activeElement;
    const idx = focusables.indexOf(active as HTMLButtonElement);
    if (event.shiftKey) {
      if (idx <= 0) {
        event.preventDefault();
        confirmClearBtn.focus();
      }
    } else if (idx === -1 || idx === focusables.length - 1) {
      event.preventDefault();
      cancelClearBtn.focus();
    }
  };
  doc.addEventListener('keydown', onModalKeyDown, true);

  modalBackdrop.addEventListener('click', (event) => {
    if (event.target === modalBackdrop) {
      closeConfirmModal();
    }
  });

  clearBtn.addEventListener('click', () => openConfirmModal());
  cancelClearBtn.addEventListener('click', () => closeConfirmModal());
  confirmClearBtn.addEventListener('click', () => {
    dedupStore.clear();
    closeConfirmModal();
    refreshHistoryCount();
    onHistoryChanged();
    onNotify('success', 'settings.historyCleared');
  });

  exportBtn.addEventListener('click', () => {
    const json = dedupStore.exportJson();
    const count = dedupStore.getCount();
    const urlApi = doc.defaultView?.URL ?? globalThis.URL;
    if (
      typeof Blob === 'function' &&
      urlApi &&
      typeof urlApi.createObjectURL === 'function' &&
      typeof urlApi.revokeObjectURL === 'function' &&
      doc.body
    ) {
      const blob = new Blob([json], { type: 'application/json' });
      const blobUrl = urlApi.createObjectURL(blob);
      const anchor = doc.createElement('a');
      anchor.href = blobUrl;
      anchor.download = 'pinterest-saver-history.json';
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      doc.body.appendChild(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
        setTimeout(() => {
          try {
            urlApi.revokeObjectURL(blobUrl);
          } catch {
            // Ignore revoke failures on teardown.
          }
        }, EXPORT_REVOKE_DELAY_MS);
      }
      onNotify('success', 'settings.historyExported', { count });
      return;
    }
    void copyFn(json).then((ok) => {
      if (destroyed) {
        return;
      }
      onNotify(ok ? 'success' : 'warning', ok ? 'queue.copied' : 'queue.copyFailed');
    });
  });

  copyExportBtn.addEventListener('click', () => {
    const json = dedupStore.exportJson();
    void copyFn(json).then((ok) => {
      if (destroyed) {
        return;
      }
      onNotify(ok ? 'success' : 'warning', ok ? 'queue.copied' : 'queue.copyFailed');
    });
  });

  const showImportError = (state: Exclude<ImportErrorState, null>): void => {
    lastImportError = state;
    importErrorBanner.textContent = formatImportError(state);
    importErrorBanner.hidden = false;
  };

  const clearImportError = (): void => {
    lastImportError = null;
    importErrorBanner.textContent = '';
    importErrorBanner.hidden = true;
  };

  const applyImport = (rawJson: string): void => {
    const mode = importModeSelect.value === 'replace' ? 'replace' : 'merge';
    try {
      const res = dedupStore.importJson(rawJson, mode);
      if (!res.ok) {
        showImportError({ kind: 'schema', ...(res.error ? { code: res.error } : {}) });
        return;
      }
      clearImportError();
      importTextarea.value = '';
      refreshHistoryCount();
      onHistoryChanged();
      onNotify('success', 'settings.historyImported', { count: res.imported, total: res.total });
    } catch {
      showImportError({ kind: 'schema' });
    }
  };

  importFileInput.addEventListener('change', () => {
    const file = importFileInput.files?.[0];
    if (!file) {
      return;
    }
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      showImportError({ kind: 'file' });
      importFileInput.value = '';
      return;
    }
    void (async () => {
      try {
        const text = await file.text();
        if (destroyed) {
          return;
        }
        applyImport(text);
      } catch {
        if (destroyed) {
          return;
        }
        showImportError({ kind: 'file' });
      } finally {
        if (!destroyed) {
          importFileInput.value = '';
        }
      }
    })();
  });

  importBtn.addEventListener('click', () => {
    const pasted = importTextarea.value;
    if (pasted.trim().length > 0) {
      applyImport(pasted);
      return;
    }
    importFileInput.click();
  });

  const updatePreviewAndSubfolderBanners = (rawTemplate: string): void => {
    const effectiveTemplate = rawTemplate.trim() || DEFAULT_TEMPLATE;
    const preview = previewTemplate(effectiveTemplate);
    singleOut.textContent = preview.single;
    carouselOut.textContent = preview.carousel;

    for (let i = 0; i < presetBtns.length; i++) {
      const btn = presetBtns[i];
      if (btn) {
        btn.setAttribute(
          'aria-pressed',
          rawTemplate.trim() === TEMPLATE_PRESETS[i] ? 'true' : 'false',
        );
      }
    }

    const downloadMode = getDownloadMode();
    const config = getConfig();
    if (preview.hasSubfolder) {
      subfolderNotice.textContent = i18n.t('settings.subfolderNotice');
      subfolderNotice.hidden = false;
      if (downloadMode !== 'browser') {
        subfolderNativeWarn.textContent = i18n.t('settings.subfolderNativeWarn', {
          mode: downloadMode === 'unknown' ? 'GM_download' : downloadMode,
        });
        subfolderNativeWarn.hidden = false;
      } else {
        subfolderNativeWarn.hidden = true;
        subfolderNativeWarn.textContent = '';
      }
      if (config.deliveryMode === 'zip') {
        zipSubfolderHint.textContent = i18n.t('settings.deliveryZipSubfolderHint');
        zipSubfolderHint.hidden = false;
      } else {
        zipSubfolderHint.hidden = true;
        zipSubfolderHint.textContent = '';
      }
    } else {
      subfolderNotice.hidden = true;
      subfolderNotice.textContent = '';
      subfolderNativeWarn.hidden = true;
      subfolderNativeWarn.textContent = '';
      zipSubfolderHint.hidden = true;
      zipSubfolderHint.textContent = '';
    }

    if (downloadMode === 'disabled') {
      disabledModeBanner.textContent = i18n.t('settings.downloadModeDisabled');
      disabledModeBanner.hidden = false;
    } else {
      disabledModeBanner.hidden = true;
      disabledModeBanner.textContent = '';
    }
  };

  tplInput.addEventListener('input', () => {
    const raw = tplInput.value;
    updatePreviewAndSubfolderBanners(raw);
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      onUpdateConfig({ filenameTemplate: trimmed });
    }
  });

  tplInput.addEventListener('blur', () => {
    const trimmed = tplInput.value.trim();
    if (trimmed.length === 0) {
      const restored = getConfig().filenameTemplate || DEFAULT_TEMPLATE;
      tplInput.value = restored;
      updatePreviewAndSubfolderBanners(restored);
    } else {
      tplInput.value = trimmed;
    }
  });

  const refreshHistoryCount = (): void => {
    const count = dedupStore.getCount();
    historyCountEl.textContent = i18n.t('settings.historyCount', { count });
    if (!modalBackdrop.hidden) {
      modalTitle.textContent = i18n.t('settings.historyClearTitle');
      modalBody.textContent = i18n.t('settings.historyClearConfirm', { count });
    }
  };

  const renderLabels = (config: AppConfig): void => {
    langTitle.textContent = i18n.t('settings.language');
    langGroup.setAttribute('aria-label', i18n.t('settings.language'));
    langZhBtn.textContent = i18n.t('settings.langZh');
    langEnBtn.textContent = i18n.t('settings.langEn');
    langZhBtn.setAttribute('aria-checked', config.language === 'zh-CN' ? 'true' : 'false');
    langEnBtn.setAttribute('aria-checked', config.language === 'en' ? 'true' : 'false');

    tplTitle.textContent = i18n.t('settings.template');
    tplInput.placeholder = i18n.t('settings.templatePlaceholder');
    tplInput.setAttribute('aria-label', i18n.t('settings.template'));
    presetsLabel.textContent = i18n.t('settings.templatePresets');
    for (let i = 0; i < presetBtns.length; i++) {
      const btn = presetBtns[i];
      const key = `settings.preset.${i}` as I18nKey;
      if (btn) {
        btn.textContent = i18n.t(key);
      }
    }
    tokensLabel.textContent = i18n.t('settings.tokens');
    for (const { token, chip } of chipBtns) {
      const descKey = TOKEN_I18N_KEYS[token];
      if (descKey) {
        chip.title = i18n.t(descKey);
        chip.setAttribute('aria-label', `${token} — ${i18n.t(descKey)}`);
      }
    }
    singleLabel.textContent = i18n.t('settings.previewSingle');
    carouselLabel.textContent = i18n.t('settings.previewCarousel');

    hotkeyTitle.textContent = i18n.t('settings.hotkey');
    hotkeyToggleSpan.textContent = i18n.t('settings.hotkeyEnabled');
    hotkeyToggle.setAttribute('aria-checked', config.hotkeyEnabled ? 'true' : 'false');
    hotkeyKeyText.textContent = i18n.t('settings.hotkeyKey');
    hotkeyHint.textContent = i18n.t('settings.hotkeyHint', { key: config.hotkey.toUpperCase() });
    if (!hotkeyError.hidden) {
      hotkeyError.textContent = i18n.t('settings.hotkeyInvalid');
    }

    concText.textContent = i18n.t('settings.concurrency');
    delayText.textContent = i18n.t('settings.saveDelay');
    zipWarnText.textContent = i18n.t('settings.zipWarnMb');
    bgText.textContent = i18n.t('settings.jpegBg');

    historyTitle.textContent = i18n.t('settings.history');
    clearBtn.textContent = i18n.t('settings.historyClear');
    exportBtn.textContent = i18n.t('settings.historyExport');
    copyExportBtn.textContent = i18n.t('settings.historyExportCopy');
    importModeText.textContent = i18n.t('settings.historyImportMode');
    mergeOpt.textContent = i18n.t('settings.historyImportMerge');
    replaceOpt.textContent = i18n.t('settings.historyImportReplace');
    importFileText.textContent = i18n.t('settings.historyImportFile');
    importPasteText.textContent = i18n.t('settings.historyImportPaste');
    importTextarea.placeholder = i18n.t('settings.historyImportPlaceholder');
    importBtn.textContent = i18n.t('settings.historyImport');
    if (lastImportError) {
      importErrorBanner.textContent = formatImportError(lastImportError);
    }

    modalTitle.textContent = i18n.t('settings.historyClearTitle');
    cancelClearBtn.textContent = i18n.t('common.cancel');
    confirmClearBtn.textContent = i18n.t('common.confirm');

    refreshHistoryCount();
    updatePreviewAndSubfolderBanners(
      tplInput.value.trim() ? tplInput.value : config.filenameTemplate,
    );
  };

  const syncConfig = (config: AppConfig): void => {
    const activeEl = modalParent.activeElement ?? doc.activeElement;
    if (activeEl !== tplInput) {
      tplInput.value = config.filenameTemplate;
    }
    hotkeyToggle.checked = config.hotkeyEnabled;
    if (activeEl !== hotkeyInput) {
      hotkeyInput.value = config.hotkey;
      hotkeyError.hidden = true;
      hotkeyError.textContent = '';
    }
    concSelect.value = String(config.fetchConcurrency);
    if (activeEl !== delayInput) {
      delayInput.value = String(config.saveDelayMs);
    }
    if (activeEl !== zipWarnInput) {
      zipWarnInput.value = String(
        Math.max(1, Math.round(config.zipMemoryWarnBytes / (1024 * 1024))),
      );
    }
    if (activeEl !== bgInput) {
      bgInput.value = config.jpegBackgroundHex;
    }
    renderLabels(config);
  };

  root.appendChild(langSection);
  root.appendChild(tplSection);
  root.appendChild(hotkeySection);
  root.appendChild(advGrid);
  root.appendChild(historySection);

  syncConfig(getConfig());

  const unsubI18n = i18n.subscribe(() => {
    renderLabels(getConfig());
  });

  let destroyed = false;

  return {
    element: root,
    syncConfig,
    refreshHistoryCount,
    isConfirmOpen: () => !modalBackdrop.hidden,
    closeConfirmModal,
    destroy(): void {
      destroyed = true;
      unsubI18n();
      doc.removeEventListener('keydown', onModalKeyDown, true);
      modalBackdrop.remove();
      root.remove();
    },
  };
}

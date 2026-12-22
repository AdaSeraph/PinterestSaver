import type { I18nController, I18nKey, I18nParams } from '../core/i18n';
import {
  buildFfmpegCommand,
  copyTextToClipboard,
  createEl,
  escapePosixSingleQuotedInner,
  translateNoticeTokens,
} from './shadow-host';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export type ToastMessageDescriptor =
  | { kind: 'i18n'; key: I18nKey; params?: I18nParams }
  | { kind: 'notices'; rawNotice: string }
  | { kind: 'text'; text: string };

export interface ToastShowOptions {
  sticky?: boolean;
  durationMs?: number;
  detail?: string;
  hlsUrl?: string;
  copyUrl?: string;
  includeFfmpeg?: boolean;
  dedupeKey?: string;
}

export interface ToastController {
  element: HTMLDivElement;
  show(
    level: ToastLevel,
    message: ToastMessageDescriptor | string,
    options?: ToastShowOptions,
  ): string;
  showI18n(
    level: ToastLevel,
    key: I18nKey,
    params?: I18nParams,
    options?: ToastShowOptions,
  ): string;
  showNotices(level: ToastLevel, rawNotice: string, options?: ToastShowOptions): string | null;
  dismiss(id: string): void;
  clear(): void;
  destroy(): void;
}

interface ActiveToast {
  id: string;
  level: ToastLevel;
  message: ToastMessageDescriptor;
  sticky: boolean;
  detail?: string;
  hlsUrl?: string;
  copyUrl?: string;
  includeFfmpeg: boolean;
  dedupeKey?: string;
  timerId: ReturnType<typeof setTimeout> | null;
  node: HTMLDivElement;
  msgEl: HTMLParagraphElement;
  detailEl: HTMLParagraphElement | null;
  tipEl: HTMLParagraphElement | null;
  dismissBtn: HTMLButtonElement;
  copyUrlBtn: HTMLButtonElement | null;
  copyFfmpegBtn: HTMLButtonElement | null;
}

const MAX_TOASTS = 5;
const DEFAULT_DURATION_MS: Record<ToastLevel, number> = {
  info: 4000,
  success: 4000,
  warning: 6500,
  error: 0,
};

function resolveMessageText(i18n: I18nController, message: ToastMessageDescriptor): string {
  if (message.kind === 'i18n') {
    return i18n.t(message.key, message.params);
  }
  if (message.kind === 'notices') {
    return translateNoticeTokens(i18n, message.rawNotice).join(' · ');
  }
  return message.text;
}

export interface CreateToastOptions {
  copyText?: (text: string) => Promise<boolean>;
}

export function createToastManager(
  shadowRoot: ShadowRoot,
  i18n: I18nController,
  options?: CreateToastOptions,
): ToastController {
  const doc = shadowRoot.ownerDocument;
  const copyFn = options?.copyText ?? copyTextToClipboard;
  const region = createEl(doc, 'div', 'ps-toast-region');
  region.setAttribute('aria-live', 'polite');
  region.setAttribute('aria-label', i18n.t('toast.regionAria'));
  shadowRoot.appendChild(region);

  const items: ActiveToast[] = [];
  let seq = 0;
  let destroyed = false;

  const updateToastTexts = (entry: ActiveToast): void => {
    entry.msgEl.textContent = resolveMessageText(i18n, entry.message);
    if (entry.tipEl && entry.hlsUrl) {
      entry.tipEl.textContent = i18n.t('queue.hlsTip', {
        url: escapePosixSingleQuotedInner(entry.hlsUrl),
      });
    }
    entry.dismissBtn.setAttribute('aria-label', i18n.t('common.dismiss'));
    entry.dismissBtn.title = i18n.t('common.dismiss');
    if (entry.copyUrlBtn) {
      entry.copyUrlBtn.textContent = i18n.t('queue.copyUrl');
    }
    if (entry.copyFfmpegBtn) {
      entry.copyFfmpegBtn.textContent = i18n.t('queue.hlsCopyCmd');
    }
  };

  const dismiss = (id: string): void => {
    const idx = items.findIndex((entry) => entry.id === id);
    if (idx < 0) {
      return;
    }
    const [removed] = items.splice(idx, 1);
    if (!removed) {
      return;
    }
    if (removed.timerId !== null) {
      clearTimeout(removed.timerId);
      removed.timerId = null;
    }
    removed.node.remove();
  };

  const evictIfNeeded = (incomingSticky: boolean): boolean => {
    while (items.length >= MAX_TOASTS) {
      const nonStickyIdx = items.findIndex((entry) => !entry.sticky);
      if (nonStickyIdx >= 0) {
        const target = items[nonStickyIdx];
        if (target) {
          dismiss(target.id);
        }
        continue;
      }
      if (!incomingSticky) {
        return false;
      }
      const oldest = items[0];
      if (!oldest) {
        break;
      }
      dismiss(oldest.id);
    }
    return true;
  };

  const handleCopy = (text: string): void => {
    void copyFn(text).then((ok) => {
      if (destroyed) {
        return;
      }
      showInternal(ok ? 'success' : 'warning', {
        kind: 'i18n',
        key: ok ? 'queue.copied' : 'queue.copyFailed',
      });
    });
  };

  const showInternal = (
    level: ToastLevel,
    message: ToastMessageDescriptor,
    showOptions?: ToastShowOptions,
  ): string => {
    if (destroyed) {
      return '';
    }
    if (showOptions?.dedupeKey) {
      const existing = items.find((entry) => entry.dedupeKey === showOptions.dedupeKey);
      if (existing) {
        dismiss(existing.id);
      }
    }

    const detail = showOptions?.detail?.trim() || undefined;
    const hlsUrl = showOptions?.hlsUrl?.trim() || undefined;
    const isHls = Boolean(hlsUrl);
    const sticky = showOptions?.sticky ?? (level === 'error' || isHls);
    if (!evictIfNeeded(sticky)) {
      return '';
    }

    seq += 1;
    const id = `ps-toast-${seq}`;
    const defaultNonStickyMs =
      DEFAULT_DURATION_MS[level] > 0 ? DEFAULT_DURATION_MS[level] : DEFAULT_DURATION_MS.warning;
    const requestedDuration = showOptions?.durationMs;
    const durationMs = sticky
      ? 0
      : typeof requestedDuration === 'number' &&
          Number.isFinite(requestedDuration) &&
          requestedDuration > 0
        ? requestedDuration
        : defaultNonStickyMs;
    const copyUrl = showOptions?.copyUrl?.trim() || hlsUrl;
    const includeFfmpeg = showOptions?.includeFfmpeg ?? isHls;

    const node = createEl(doc, 'div', 'ps-toast');
    node.setAttribute('data-ps-toast', level);
    const urgent = level === 'error' || isHls;
    node.setAttribute('role', urgent ? 'alert' : 'status');
    node.setAttribute('aria-live', urgent ? 'assertive' : 'polite');

    const head = createEl(doc, 'div', 'ps-toast-head');
    const msgEl = createEl(doc, 'p', 'ps-toast-msg');
    const dismissBtn = createEl(doc, 'button', 'ps-btn ps-btn-icon', '×');
    dismissBtn.type = 'button';
    dismissBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      dismiss(id);
    });
    head.appendChild(msgEl);
    head.appendChild(dismissBtn);
    node.appendChild(head);

    let detailEl: HTMLParagraphElement | null = null;
    if (detail) {
      detailEl = createEl(doc, 'p', 'ps-toast-detail', detail);
      node.appendChild(detailEl);
    }

    let tipEl: HTMLParagraphElement | null = null;
    if (hlsUrl) {
      const urlEl = createEl(doc, 'p', 'ps-hls-url', hlsUrl);
      tipEl = createEl(doc, 'p', 'ps-hls-tip');
      node.appendChild(urlEl);
      node.appendChild(tipEl);
    }

    let copyUrlBtn: HTMLButtonElement | null = null;
    let copyFfmpegBtn: HTMLButtonElement | null = null;
    if (copyUrl) {
      const actions = createEl(doc, 'div', 'ps-row');
      copyUrlBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
      copyUrlBtn.type = 'button';
      copyUrlBtn.setAttribute('data-ps-action', 'copy-url');
      copyUrlBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        handleCopy(copyUrl);
      });
      actions.appendChild(copyUrlBtn);

      if (includeFfmpeg && hlsUrl) {
        const ffmpegCmd = buildFfmpegCommand(hlsUrl);
        copyFfmpegBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
        copyFfmpegBtn.type = 'button';
        copyFfmpegBtn.setAttribute('data-ps-action', 'copy-ffmpeg');
        copyFfmpegBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          handleCopy(ffmpegCmd);
        });
        actions.appendChild(copyFfmpegBtn);
      }

      node.appendChild(actions);
    }

    const entry: ActiveToast = {
      id,
      level,
      message,
      sticky,
      detail,
      hlsUrl,
      copyUrl,
      includeFfmpeg,
      dedupeKey: showOptions?.dedupeKey,
      timerId: null,
      node,
      msgEl,
      detailEl,
      tipEl,
      dismissBtn,
      copyUrlBtn,
      copyFfmpegBtn,
    };

    updateToastTexts(entry);
    region.appendChild(node);
    items.push(entry);

    if (!sticky && durationMs > 0) {
      entry.timerId = setTimeout(() => {
        dismiss(id);
      }, durationMs);
    }

    return id;
  };

  const unsubI18n = i18n.subscribe(() => {
    region.setAttribute('aria-label', i18n.t('toast.regionAria'));
    for (const entry of items) {
      updateToastTexts(entry);
    }
  });

  return {
    element: region,
    show(level, message, showOptions) {
      const descriptor: ToastMessageDescriptor =
        typeof message === 'string' ? { kind: 'text', text: message } : message;
      return showInternal(level, descriptor, showOptions);
    },
    showI18n(level, key, params, showOptions) {
      return showInternal(level, { kind: 'i18n', key, params }, showOptions);
    },
    showNotices(level, rawNotice, showOptions) {
      if (destroyed) {
        return null;
      }
      const translated = translateNoticeTokens(i18n, rawNotice);
      if (translated.length === 0) {
        return null;
      }
      return showInternal(level, { kind: 'notices', rawNotice }, showOptions);
    },
    dismiss,
    clear() {
      for (const entry of [...items]) {
        dismiss(entry.id);
      }
    },
    destroy() {
      destroyed = true;
      unsubI18n();
      for (const entry of [...items]) {
        dismiss(entry.id);
      }
      region.remove();
    },
  };
}

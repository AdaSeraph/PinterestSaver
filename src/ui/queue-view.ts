import { formatSaverError, QUEUE_STATUS_I18N_KEYS, type I18nController } from '../core/i18n';
import type { QueueItemState } from '../core/types';
import type { QueueSnapshot } from '../media/queue-manager';
import {
  buildFfmpegCommand,
  copyTextToClipboard,
  createEl,
  escapePosixSingleQuotedInner,
  translateNoticeTokens,
} from './shadow-host';

export interface QueueViewCallbacks {
  onPause(): void;
  onResume(): void;
  onCancel(): void;
  onRetryFailed(): void;
  onClearLog(): void;
  onCopyResult?: (ok: boolean) => void;
  copyText?: (text: string) => Promise<boolean>;
}

export interface QueueViewController {
  element: HTMLDivElement;
  update(snapshot: QueueSnapshot): void;
  destroy(): void;
}

interface QueueRowRefs {
  li: HTMLLIElement;
  labelEl: HTMLSpanElement;
  pillEl: HTMLSpanElement;
  filenameEl: HTMLParagraphElement;
  noticesEl: HTMLDivElement;
  hlsBox: HTMLDivElement;
  hlsTitleEl: HTMLParagraphElement;
  hlsUrlEl: HTMLParagraphElement;
  hlsTipEl: HTMLParagraphElement;
  copyUrlBtn: HTMLButtonElement;
  copyFfmpegBtn: HTMLButtonElement;
  errBanner: HTMLParagraphElement;
  attemptsWrap: HTMLDivElement;
  detailsEl: HTMLDetailsElement;
  attemptsSummary: HTMLElement;
  attemptsList: HTMLUListElement;
  hlsUrl: string;
  noticesSig: string;
  attemptsSig: string;
}

export function createQueueView(
  doc: Document,
  i18n: I18nController,
  callbacks: QueueViewCallbacks,
): QueueViewController {
  const copyFn = callbacks.copyText ?? copyTextToClipboard;
  const root = createEl(doc, 'div', 'ps-section');

  const summaryEl = createEl(doc, 'p', 'ps-count-text');
  const progressTextEl = createEl(doc, 'p', 'ps-hint');

  const progressTrack = createEl(doc, 'div', 'ps-progress-track');
  progressTrack.setAttribute('role', 'progressbar');
  progressTrack.setAttribute('aria-valuemin', '0');
  progressTrack.setAttribute('aria-valuemax', '100');
  progressTrack.setAttribute('aria-valuenow', '0');
  const progressFill = createEl(doc, 'div', 'ps-progress-fill');
  progressTrack.appendChild(progressFill);

  const controls = createEl(doc, 'div', 'ps-row');
  const makeBtn = (action: string, extraClass?: string): HTMLButtonElement => {
    const btn = createEl(
      doc,
      'button',
      extraClass ? `ps-btn ps-btn-sm ${extraClass}` : 'ps-btn ps-btn-sm',
    );
    btn.type = 'button';
    btn.setAttribute('data-ps-action', action);
    controls.appendChild(btn);
    return btn;
  };
  const pauseBtn = makeBtn('pause-queue');
  const resumeBtn = makeBtn('resume-queue');
  const cancelBtn = makeBtn('cancel-queue', 'ps-btn-danger');
  const retryBtn = makeBtn('retry-failed');
  const clearBtn = makeBtn('clear-log');

  pauseBtn.addEventListener('click', () => callbacks.onPause());
  resumeBtn.addEventListener('click', () => callbacks.onResume());
  cancelBtn.addEventListener('click', () => callbacks.onCancel());
  retryBtn.addEventListener('click', () => callbacks.onRetryFailed());
  clearBtn.addEventListener('click', () => callbacks.onClearLog());

  const zipWarnBanner = createEl(doc, 'div', 'ps-banner ps-banner-warn');
  zipWarnBanner.setAttribute('role', 'alert');
  zipWarnBanner.hidden = true;

  const zipStatusBanner = createEl(doc, 'div', 'ps-banner ps-banner-info');
  zipStatusBanner.setAttribute('role', 'status');
  zipStatusBanner.hidden = true;

  const emptyEl = createEl(doc, 'p', 'ps-hint');
  const listEl = createEl(doc, 'ul', 'ps-queue-list');
  listEl.setAttribute('role', 'list');

  root.appendChild(summaryEl);
  root.appendChild(progressTextEl);
  root.appendChild(progressTrack);
  root.appendChild(controls);
  root.appendChild(zipWarnBanner);
  root.appendChild(zipStatusBanner);
  root.appendChild(emptyEl);
  root.appendChild(listEl);

  let latestSnapshot: QueueSnapshot | null = null;
  let destroyed = false;
  const rowsById = new Map<string, QueueRowRefs>();

  const triggerCopy = (text: string): void => {
    void copyFn(text).then((ok) => {
      if (destroyed) {
        return;
      }
      callbacks.onCopyResult?.(ok);
    });
  };

  const createRow = (): QueueRowRefs => {
    const li = createEl(doc, 'li', 'ps-queue-item');
    li.setAttribute('role', 'listitem');

    const head = createEl(doc, 'div', 'ps-queue-item-head');
    const labelEl = createEl(doc, 'span', 'ps-queue-label');
    const pillEl = createEl(doc, 'span', 'ps-status-pill');
    head.appendChild(labelEl);
    head.appendChild(pillEl);
    li.appendChild(head);

    const filenameEl = createEl(doc, 'p', 'ps-meta-line');
    const noticesEl = createEl(doc, 'div');

    const hlsBox = createEl(doc, 'div', 'ps-hls-box');
    hlsBox.setAttribute('role', 'alert');
    const hlsTitleEl = createEl(doc, 'p', 'ps-hls-title');
    const hlsUrlEl = createEl(doc, 'p', 'ps-hls-url');
    const hlsTipEl = createEl(doc, 'p', 'ps-hls-tip');
    const hlsActions = createEl(doc, 'div', 'ps-row');

    const copyUrlBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
    copyUrlBtn.type = 'button';
    copyUrlBtn.setAttribute('data-ps-action', 'copy-url');
    const copyFfmpegBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
    copyFfmpegBtn.type = 'button';
    copyFfmpegBtn.setAttribute('data-ps-action', 'copy-ffmpeg');

    hlsActions.appendChild(copyUrlBtn);
    hlsActions.appendChild(copyFfmpegBtn);
    hlsBox.appendChild(hlsTitleEl);
    hlsBox.appendChild(hlsUrlEl);
    hlsBox.appendChild(hlsTipEl);
    hlsBox.appendChild(hlsActions);

    const errBanner = createEl(doc, 'p', 'ps-banner ps-banner-error');
    errBanner.setAttribute('role', 'alert');

    const attemptsWrap = createEl(doc, 'div', 'ps-attempts');
    const detailsEl = doc.createElement('details');
    const attemptsSummary = createEl(doc, 'summary');
    const attemptsList = createEl(doc, 'ul', 'ps-attempts-list');
    detailsEl.appendChild(attemptsSummary);
    detailsEl.appendChild(attemptsList);
    attemptsWrap.appendChild(detailsEl);

    const refs: QueueRowRefs = {
      li,
      labelEl,
      pillEl,
      filenameEl,
      noticesEl,
      hlsBox,
      hlsTitleEl,
      hlsUrlEl,
      hlsTipEl,
      copyUrlBtn,
      copyFfmpegBtn,
      errBanner,
      attemptsWrap,
      detailsEl,
      attemptsSummary,
      attemptsList,
      hlsUrl: '',
      noticesSig: '',
      attemptsSig: '',
    };

    copyUrlBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (refs.hlsUrl) {
        triggerCopy(refs.hlsUrl);
      }
    });
    copyFfmpegBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (refs.hlsUrl) {
        triggerCopy(buildFfmpegCommand(refs.hlsUrl));
      }
    });

    return refs;
  };

  const syncSectionChild = (
    parent: HTMLElement,
    child: HTMLElement,
    active: boolean,
    idx: number,
  ): number => {
    if (!active) {
      if (child.parentNode === parent) {
        child.remove();
      }
      return idx;
    }
    if (parent.children[idx] !== child) {
      parent.insertBefore(child, parent.children[idx] ?? null);
    }
    return idx + 1;
  };

  const updateRow = (refs: QueueRowRefs, item: QueueItemState): void => {
    const locale = i18n.getLocale();
    refs.li.setAttribute('data-ps-queue-status', item.status);
    refs.li.setAttribute('data-ps-queue-id', item.id);
    if (refs.labelEl.textContent !== item.label) {
      refs.labelEl.textContent = item.label;
    }
    const statusText = i18n.t(QUEUE_STATUS_I18N_KEYS[item.status]);
    if (refs.pillEl.textContent !== statusText) {
      refs.pillEl.textContent = statusText;
    }
    refs.pillEl.setAttribute('data-status', item.status);

    // index 0 is always head
    let childIdx = 1;

    const showFilename = Boolean(item.filename);
    if (showFilename && item.filename && refs.filenameEl.textContent !== item.filename) {
      refs.filenameEl.textContent = item.filename;
    } else if (!showFilename) {
      refs.filenameEl.textContent = '';
    }
    childIdx = syncSectionChild(refs.li, refs.filenameEl, showFilename, childIdx);

    const nextNoticesSig = `${locale}|${item.notice ?? ''}`;
    if (refs.noticesSig !== nextNoticesSig) {
      refs.noticesSig = nextNoticesSig;
      const translatedNotices = translateNoticeTokens(i18n, item.notice);
      if (translatedNotices.length > 0) {
        const frag = doc.createDocumentFragment();
        for (const noticeText of translatedNotices) {
          frag.appendChild(createEl(doc, 'p', 'ps-meta-line', noticeText));
        }
        refs.noticesEl.replaceChildren(frag);
      } else {
        refs.noticesEl.replaceChildren();
      }
    }
    const showNotices = refs.noticesEl.childElementCount > 0;
    childIdx = syncSectionChild(refs.li, refs.noticesEl, showNotices, childIdx);

    const hlsUrl = item.hlsUrl?.trim();
    const showHls = item.status === 'hls_only' && Boolean(hlsUrl);
    let showErr = false;
    if (showHls && hlsUrl) {
      refs.hlsUrl = hlsUrl;
      refs.hlsTitleEl.textContent = i18n.t('queue.hlsTitle');
      refs.hlsUrlEl.textContent = hlsUrl;
      refs.hlsTipEl.textContent = i18n.t('queue.hlsTip', {
        url: escapePosixSingleQuotedInner(hlsUrl),
      });
      refs.copyUrlBtn.textContent = i18n.t('queue.copyUrl');
      refs.copyFfmpegBtn.textContent = i18n.t('queue.hlsCopyCmd');
      refs.errBanner.textContent = '';
    } else {
      refs.hlsUrl = '';
      const itemErrMsg = item.errorMessage?.trim();
      if (item.errorCode || itemErrMsg) {
        const parts: string[] = [];
        if (item.errorCode) {
          parts.push(formatSaverError(locale, item.errorCode));
        }
        if (itemErrMsg && (!item.errorCode || itemErrMsg !== item.errorCode)) {
          parts.push(itemErrMsg);
        }
        const errText = parts.join(' — ');
        if (refs.errBanner.textContent !== errText) {
          refs.errBanner.textContent = errText;
        }
        showErr = true;
      } else {
        refs.errBanner.textContent = '';
      }
    }
    childIdx = syncSectionChild(refs.li, refs.hlsBox, showHls, childIdx);
    childIdx = syncSectionChild(refs.li, refs.errBanner, showErr, childIdx);

    const showAttempts = Boolean(item.attempts && item.attempts.length > 0);
    if (showAttempts && item.attempts) {
      refs.attemptsSummary.textContent = i18n.t('queue.attempts', { count: item.attempts.length });
      const nextAttemptsSig = item.attempts
        .map((att) => `${att.url}|${att.status ?? ''}|${att.contentType ?? ''}|${att.reason ?? ''}`)
        .join('\n');
      if (refs.attemptsSig !== nextAttemptsSig) {
        refs.attemptsSig = nextAttemptsSig;
        const frag = doc.createDocumentFragment();
        for (const att of item.attempts) {
          const segments: string[] = [att.url];
          if (att.status !== undefined) {
            segments.push(`HTTP ${att.status}`);
          }
          if (att.contentType) {
            segments.push(att.contentType);
          }
          if (att.reason) {
            segments.push(att.reason);
          }
          frag.appendChild(createEl(doc, 'li', undefined, segments.join(' | ')));
        }
        refs.attemptsList.replaceChildren(frag);
      }
    } else {
      refs.attemptsSig = '';
      refs.attemptsList.replaceChildren();
    }
    syncSectionChild(refs.li, refs.attemptsWrap, showAttempts, childIdx);
  };

  const render = (): void => {
    progressTrack.setAttribute('aria-label', i18n.t('queue.progressAria'));
    pauseBtn.textContent = i18n.t('queue.pause');
    resumeBtn.textContent = i18n.t('queue.resume');
    cancelBtn.textContent = i18n.t('queue.cancel');
    clearBtn.textContent = i18n.t('queue.clearLog');
    emptyEl.textContent = i18n.t('queue.empty');

    const snapshot = latestSnapshot;
    if (!snapshot) {
      summaryEl.textContent = i18n.t('queue.summary', {
        saved: 0,
        skipped: 0,
        failed: 0,
        hls: 0,
        total: 0,
      });
      progressTextEl.textContent = i18n.t('queue.progress', { done: 0, total: 0, percent: 0 });
      progressTrack.setAttribute('aria-valuenow', '0');
      progressFill.style.width = '0%';
      retryBtn.textContent = i18n.t('queue.retryFailed', { count: 0 });
      pauseBtn.disabled = true;
      resumeBtn.disabled = true;
      cancelBtn.disabled = true;
      retryBtn.disabled = true;
      clearBtn.disabled = true;
      zipWarnBanner.hidden = true;
      zipStatusBanner.hidden = true;
      emptyEl.hidden = false;
      rowsById.clear();
      listEl.replaceChildren();
      return;
    }

    const { counts } = snapshot;
    const percent = Math.max(0, Math.min(100, Math.round(snapshot.progress * 100)));
    summaryEl.textContent = i18n.t('queue.summary', {
      saved: counts.saved,
      skipped: counts.skipped,
      failed: counts.failed,
      hls: counts.hlsOnly,
      total: counts.total,
    });
    progressTextEl.textContent = i18n.t('queue.progress', {
      done: counts.done,
      total: counts.total,
      percent,
    });
    progressTrack.setAttribute('aria-valuenow', String(percent));
    progressFill.style.width = `${percent}%`;

    const hasWork = snapshot.isRunning || counts.pending > 0;
    pauseBtn.disabled = !snapshot.isRunning || snapshot.isPaused;
    resumeBtn.disabled = !hasWork || !snapshot.isPaused;
    cancelBtn.disabled = !hasWork;
    retryBtn.textContent = i18n.t('queue.retryFailed', { count: snapshot.failedCount });
    retryBtn.disabled = snapshot.failedCount <= 0;
    clearBtn.disabled = snapshot.items.length === 0;

    if (snapshot.zipMemoryWarning) {
      const sizeMb = Math.round(snapshot.zipMemoryWarning.sizeBytes / (1024 * 1024));
      const limitMb = Math.round(snapshot.zipMemoryWarning.limitBytes / (1024 * 1024));
      zipWarnBanner.textContent = i18n.t('queue.zipMemoryWarn', { sizeMb, limitMb });
      zipWarnBanner.hidden = false;
    } else {
      zipWarnBanner.hidden = true;
      zipWarnBanner.textContent = '';
    }

    const lastZip = snapshot.lastZip;
    if (!lastZip || lastZip.status === 'collecting') {
      zipStatusBanner.hidden = true;
      zipStatusBanner.textContent = '';
    } else if (lastZip.status === 'packing') {
      zipStatusBanner.className = 'ps-banner ps-banner-info';
      zipStatusBanner.textContent = i18n.t('queue.zipPacking', { count: lastZip.entryCount });
      zipStatusBanner.hidden = false;
    } else if (lastZip.status === 'empty') {
      zipStatusBanner.className = 'ps-banner ps-banner-warn';
      zipStatusBanner.textContent = i18n.t('queue.zipEmpty');
      zipStatusBanner.hidden = false;
    } else if (lastZip.status === 'saved') {
      zipStatusBanner.className = lastZip.subfolderFlattened
        ? 'ps-banner ps-banner-warn'
        : 'ps-banner ps-banner-success';
      const baseText = i18n.t('queue.zipSaved', {
        filename: lastZip.filename ?? 'pinterest-saver.zip',
        count: lastZip.entryCount,
      });
      zipStatusBanner.textContent = lastZip.subfolderFlattened
        ? `${baseText} · ${i18n.t('notice.subfolder_flattened')}`
        : baseText;
      zipStatusBanner.hidden = false;
    } else if (lastZip.status === 'failed') {
      zipStatusBanner.className = 'ps-banner ps-banner-error';
      const parts: string[] = [];
      if (lastZip.errorCode) {
        parts.push(formatSaverError(i18n.getLocale(), lastZip.errorCode));
      }
      const zipErrMsg = lastZip.errorMessage?.trim();
      if (zipErrMsg && zipErrMsg !== lastZip.errorCode) {
        parts.push(zipErrMsg);
      }
      const detail = parts.join(' — ');
      zipStatusBanner.textContent = detail
        ? i18n.t('queue.zipFailed', { message: detail })
        : i18n.t('queue.zipFailed', { message: '' }).replace(/[:：]\s*$/, '');
      zipStatusBanner.hidden = false;
    } else {
      zipStatusBanner.className = 'ps-banner ps-banner-info';
      zipStatusBanner.textContent = i18n.t('queue.zipCancelled');
      zipStatusBanner.hidden = false;
    }

    emptyEl.hidden = snapshot.items.length > 0;
    const activeIds = new Set<string>();
    for (let i = 0; i < snapshot.items.length; i += 1) {
      const item = snapshot.items[i]!;
      activeIds.add(item.id);
      let refs = rowsById.get(item.id);
      if (!refs) {
        refs = createRow();
        rowsById.set(item.id, refs);
      }
      updateRow(refs, item);
      if (listEl.children[i] !== refs.li) {
        listEl.insertBefore(refs.li, listEl.children[i] ?? null);
      }
    }
    for (const [id, refs] of [...rowsById.entries()]) {
      if (!activeIds.has(id)) {
        refs.li.remove();
        rowsById.delete(id);
      }
    }
  };

  render();
  const unsubI18n = i18n.subscribe(() => render());

  return {
    element: root,
    update(snapshot: QueueSnapshot): void {
      latestSnapshot = snapshot;
      render();
    },
    destroy(): void {
      destroyed = true;
      unsubI18n();
      rowsById.clear();
      root.remove();
    },
  };
}

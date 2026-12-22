import { describe, expect, it, vi } from 'vitest';
import {
  createI18n,
  DELIVERY_I18N_KEYS,
  DICTIONARIES,
  ERROR_I18N_KEYS,
  FORMAT_I18N_KEYS,
  formatSaverError,
  QUEUE_STATUS_I18N_KEYS,
  t,
  type I18nKey,
} from '../../src/core/i18n';
import type { QueueItemStatus, SaverErrorCode } from '../../src/core/types';

function extractTokens(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1] ?? '').sort();
}

describe('i18n', () => {
  it('maintains 100% key and placeholder parity across zh-CN and en with non-empty values', () => {
    const zhKeys = Object.keys(DICTIONARIES['zh-CN']).sort() as I18nKey[];
    const enKeys = Object.keys(DICTIONARIES.en).sort() as I18nKey[];
    expect(enKeys).toEqual(zhKeys);

    for (const key of zhKeys) {
      const zhVal = DICTIONARIES['zh-CN'][key];
      const enVal = DICTIONARIES.en[key];
      expect(zhVal.trim().length, `zh-CN empty for ${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en empty for ${key}`).toBeGreaterThan(0);
      expect(extractTokens(enVal), `placeholder mismatch for ${key}`).toEqual(extractTokens(zhVal));
    }
  });

  it('defines strictly 3 output format labels matching contract', () => {
    expect(Object.keys(FORMAT_I18N_KEYS)).toEqual(['original', 'png', 'jpg']);
    expect(t('zh-CN', FORMAT_I18N_KEYS.original)).toBe('原格式');
    expect(t('zh-CN', FORMAT_I18N_KEYS.png)).toBe('PNG');
    expect(t('zh-CN', FORMAT_I18N_KEYS.jpg)).toBe('JPG (100%)');

    expect(t('en', FORMAT_I18N_KEYS.original)).toBe('Original');
    expect(t('en', FORMAT_I18N_KEYS.png)).toBe('PNG');
    expect(t('en', FORMAT_I18N_KEYS.jpg)).toBe('JPG (100%)');

    expect(Object.keys(DELIVERY_I18N_KEYS)).toEqual(['sequential', 'zip']);
  });

  it('covers all 9 SaverErrorCode and all 10 QueueItemStatus entries', () => {
    const errorCodes: SaverErrorCode[] = [
      'ORIGINAL_NOT_FOUND',
      'HLS_ONLY_VIDEO',
      'API_ERROR',
      'NETWORK_ERROR',
      'INVALID_MEDIA_BYTES',
      'TRANSCODE_FAILED',
      'DOWNLOAD_FAILED',
      'DOWNLOAD_NOT_WHITELISTED',
      'ABORTED',
    ];
    expect(Object.keys(ERROR_I18N_KEYS).sort()).toEqual([...errorCodes].sort());
    for (const code of errorCodes) {
      expect(formatSaverError('zh-CN', code).length).toBeGreaterThan(0);
      expect(formatSaverError('en', code).length).toBeGreaterThan(0);
    }

    const queueStatuses: QueueItemStatus[] = [
      'pending',
      'resolving',
      'downloading',
      'transcoding',
      'saving',
      'saved',
      'skipped',
      'hls_only',
      'failed',
      'cancelled',
    ];
    expect(Object.keys(QUEUE_STATUS_I18N_KEYS).sort()).toEqual([...queueStatuses].sort());
    for (const status of queueStatuses) {
      expect(t('zh-CN', QUEUE_STATUS_I18N_KEYS[status]).length).toBeGreaterThan(0);
      expect(t('en', QUEUE_STATUS_I18N_KEYS[status]).length).toBeGreaterThan(0);
    }
  });

  it('interpolates params safely and ignores prototype properties', () => {
    expect(t('zh-CN', 'batch.downloadSelected', { count: 7 })).toBe('下载已选 (7)');
    expect(t('en', 'batch.counts', { selected: 3, loaded: 12 })).toBe('Selected 3 / Loaded 12');
    expect(t('en', 'settings.templatePlaceholder')).toBe('{board}_{title}_{pinId}');
    expect(t('en', 'queue.progress', { done: 1, total: 4 })).toBe('Progress 1/4 ({percent}%)');
    expect(
      t('en', 'notice.saved_one', {
        toString: 'evil',
      }),
    ).toBe('Saved: {filename}');
    expect(t('en', 'settings.hotkeyHint', Object.create({ key: 'polluted' }))).toBe(
      'Press {key} while hovering a card or on a Pin detail page (disabled in inputs)',
    );
  });

  it('defaults createI18n to zh-CN and handles subscribe/unsubscribe cleanly during emission', () => {
    const i18n = createI18n();
    expect(i18n.getLocale()).toBe('zh-CN');
    expect(i18n.t('format.original')).toBe('原格式');

    const second = vi.fn();
    let unsubFirst: () => void = () => undefined;
    const first = vi.fn(() => {
      unsubFirst();
    });

    unsubFirst = i18n.subscribe(first);
    const unsubSecond = i18n.subscribe(second);

    i18n.setLocale('zh-CN');
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    i18n.setLocale('en');
    expect(i18n.getLocale()).toBe('en');
    expect(i18n.t('format.original')).toBe('Original');
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith('en');
    expect(second).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith('en');

    i18n.setLocale('zh-CN');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);

    unsubSecond();
    i18n.setLocale('en');
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('handles falsy numeric params, createI18n("en"), ffmpeg HLS hint, and prototype key defense', () => {
    expect(t('zh-CN', 'batch.downloadSelected', { count: 0 })).toBe('下载已选 (0)');
    expect(t('en', 'batch.downloadSelected', { count: 0 })).toBe('Download Selected (0)');

    const enCtrl = createI18n('en');
    expect(enCtrl.getLocale()).toBe('en');
    expect(enCtrl.t('format.original')).toBe('Original');

    expect(t('zh-CN', 'queue.hlsTip', { url: 'https://example.com/a.m3u8' })).toContain('ffmpeg');
    expect(t('en', 'queue.hlsTip', { url: 'https://example.com/a.m3u8' })).toContain('ffmpeg');

    expect(t('en', 'toString' as unknown as I18nKey)).toBe('toString');
    expect(t('en', 'toString' as unknown as I18nKey, { count: 1 })).toBe('toString');
    expect(t('toString' as unknown as 'en', 'format.original')).toBe('原格式');
    expect(formatSaverError('en', 'toString' as never)).toBe('toString');
  });
});

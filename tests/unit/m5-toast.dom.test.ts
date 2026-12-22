// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../../src/core/i18n';
import { createToastManager } from '../../src/ui/toast';

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

function setup() {
  const host = document.createElement('div');
  const shadowRoot = host.attachShadow({ mode: 'open' });
  document.body.appendChild(host);
  const i18n = createI18n('zh-CN');
  const copyText = vi.fn(async (_text: string) => true);
  const toast = createToastManager(shadowRoot, i18n, { copyText });
  return { host, shadowRoot, i18n, copyText, toast };
}

describe('toast manager', () => {
  it('auto-dismisses info/success/warning timers and keeps error toasts sticky', () => {
    vi.useFakeTimers();
    const { shadowRoot, toast } = setup();

    toast.showI18n('info', 'notice.save_started');
    toast.showI18n('success', 'settings.historyCleared');
    toast.showI18n('warning', 'batch.noLoaded');
    toast.show('error', 'Failed hard');

    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(4);
    expect(shadowRoot.querySelector('[data-ps-toast="info"]')?.getAttribute('role')).toBe('status');
    expect(shadowRoot.querySelector('[data-ps-toast="error"]')?.getAttribute('role')).toBe('alert');

    vi.advanceTimersByTime(4000);
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(2);
    expect(shadowRoot.querySelector('[data-ps-toast="warning"]')).not.toBeNull();
    expect(shadowRoot.querySelector('[data-ps-toast="error"]')).not.toBeNull();

    vi.advanceTimersByTime(2500);
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(1);
    expect(shadowRoot.querySelector('[data-ps-toast="error"]')).not.toBeNull();

    // Error stays sticky even after a long time until dismissed manually
    vi.advanceTimersByTime(60_000);
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(1);

    (shadowRoot.querySelector('[data-ps-toast="error"] button') as HTMLButtonElement).click();
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(0);
    toast.destroy();
  });

  it('keeps HLS toast sticky with non-button ffmpeg/yt-dlp tip and separate copy-url vs copy-ffmpeg', async () => {
    vi.useFakeTimers();
    const { shadowRoot, copyText, toast } = setup();
    const hlsUrl = 'https://v.pinimg.com/videos/hls/sample/master.m3u8';

    toast.showI18n('warning', 'queue.hlsTitle', undefined, { hlsUrl });
    vi.advanceTimersByTime(60_000);

    const node = shadowRoot.querySelector('[data-ps-toast="warning"]');
    expect(node).not.toBeNull();
    expect(node?.getAttribute('role')).toBe('alert');
    expect(node?.querySelector('.ps-hls-tip')?.textContent).toContain('ffmpeg');
    expect(node?.querySelector('.ps-hls-tip')?.textContent).toContain('yt-dlp');

    const copyUrlBtn = node?.querySelector('[data-ps-action="copy-url"]') as HTMLButtonElement;
    const copyFfmpegBtn = node?.querySelector(
      '[data-ps-action="copy-ffmpeg"]',
    ) as HTMLButtonElement;
    expect(copyUrlBtn).not.toBeNull();
    expect(copyFfmpegBtn).not.toBeNull();

    copyUrlBtn.click();
    await Promise.resolve();
    expect(copyText).toHaveBeenLastCalledWith(hlsUrl);

    copyFfmpegBtn.click();
    await Promise.resolve();
    expect(copyText).toHaveBeenLastCalledWith(`ffmpeg -i '${hlsUrl}' -c copy output.mp4`);

    toast.destroy();
  });

  it('splits comma-joined notices and re-translates active toasts live on locale switch', () => {
    const { shadowRoot, i18n, toast } = setup();
    const hlsUrl = 'https://v.pinimg.com/videos/hls/x/playlist.m3u8';

    toast.showNotices('info', 'video_is_mp4,subfolder_flattened');
    toast.showI18n('warning', 'queue.hlsTitle', undefined, { hlsUrl });

    const noticeMsg = shadowRoot.querySelector('[data-ps-toast="info"] .ps-toast-msg');
    expect(noticeMsg?.textContent).toContain('静音 MP4');
    expect(noticeMsg?.textContent).toContain('替换为 _');

    const copyBtn = shadowRoot.querySelector('[data-ps-action="copy-url"]') as HTMLButtonElement;
    expect(copyBtn.textContent).toBe('复制链接');

    i18n.setLocale('en');
    expect(noticeMsg?.textContent).toContain('silent MP4');
    expect(noticeMsg?.textContent).toContain('replaced with "_"');
    expect(copyBtn.textContent).toBe('Copy URL');
    expect(shadowRoot.querySelector('.ps-hls-tip')?.textContent).toContain('Use ffmpeg or yt-dlp');
    expect(shadowRoot.querySelector('.ps-hls-tip')?.textContent).toContain(`ffmpeg -i '${hlsUrl}'`);
    expect(toast.element.getAttribute('aria-label')).toBe('Notifications');

    toast.destroy();
  });

  it('caps simultaneous toasts at 5 evicting oldest non-sticky toast first', () => {
    const { shadowRoot, toast } = setup();

    toast.show('error', 'Sticky Error', { sticky: true });
    toast.show('info', 'Info 1');
    toast.show('info', 'Info 2');
    toast.show('info', 'Info 3');
    toast.show('info', 'Info 4');
    toast.show('info', 'Info 5');

    const msgs = [...shadowRoot.querySelectorAll('.ps-toast-msg')].map((el) => el.textContent);
    expect(msgs).toHaveLength(5);
    expect(msgs).toContain('Sticky Error');
    expect(msgs).not.toContain('Info 1');
    expect(msgs).toContain('Info 5');

    toast.destroy();
  });

  it('neutralizes shell metacharacters and control chars in ffmpeg command and hlsTip', async () => {
    const { shadowRoot, copyText, toast } = setup();
    const evilUrl = `https://v.pinimg.com/$(id)/\`id\`/$HOME/a'b"c\\d\r\n\0.m3u8`;

    toast.showI18n('warning', 'queue.hlsTitle', undefined, { hlsUrl: evilUrl });
    const tipText = shadowRoot.querySelector('.ps-hls-tip')?.textContent ?? '';
    expect(tipText).not.toContain('\r');
    expect(tipText).not.toContain('\n');
    expect(tipText).not.toContain('\0');
    expect(tipText).toContain(`'https://v.pinimg.com/$(id)/\`id\`/$HOME/a'\\''b"c\\d.m3u8'`);

    (shadowRoot.querySelector('[data-ps-action="copy-ffmpeg"]') as HTMLButtonElement).click();
    await Promise.resolve();
    expect(copyText).toHaveBeenLastCalledWith(
      `ffmpeg -i 'https://v.pinimg.com/$(id)/\`id\`/$HOME/a'\\''b"c\\d.m3u8' -c copy output.mp4`,
    );

    toast.destroy();
  });

  it('never lets non-sticky toasts evict sticky HLS/error toasts and honors sticky:false + post-destroy safety', async () => {
    vi.useFakeTimers();
    let resolveCopy!: (ok: boolean) => void;
    const host = document.createElement('div');
    const shadowRoot = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const i18n = createI18n('en');
    const copyText = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCopy = resolve;
        }),
    );
    const toast = createToastManager(shadowRoot, i18n, { copyText });

    for (let i = 1; i <= 5; i += 1) {
      toast.show('warning', `hls-${i}`, {
        sticky: true,
        hlsUrl: `https://v.pinimg.com/videos/hls/${i}.m3u8`,
        dedupeKey: `hls-${i}`,
      });
    }
    const copyBtn = shadowRoot.querySelector('[data-ps-action="copy-url"]') as HTMLButtonElement;
    copyBtn.click();
    resolveCopy(true);
    await Promise.resolve();
    await Promise.resolve();

    let msgs = [...shadowRoot.querySelectorAll('.ps-toast-msg')].map((el) => el.textContent);
    expect(msgs).toEqual(['hls-1', 'hls-2', 'hls-3', 'hls-4', 'hls-5']);

    // 5 additional info toasts also leave all 5 sticky items untouched
    for (let i = 1; i <= 5; i += 1) {
      toast.show('info', `info-${i}`);
    }
    msgs = [...shadowRoot.querySelectorAll('.ps-toast-msg')].map((el) => el.textContent);
    expect(msgs).toEqual(['hls-1', 'hls-2', 'hls-3', 'hls-4', 'hls-5']);

    // Explicit sticky:false on error toast (and durationMs: 0) auto-dismisses cleanly
    toast.clear();
    toast.show('error', 'temp-err', { sticky: false });
    toast.show('info', 'zero-dur', { sticky: false, durationMs: 0 });
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(2);
    vi.advanceTimersByTime(4000);
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(1);
    vi.advanceTimersByTime(2500);
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(0);

    // Post-destroy resolved copy promise does not throw or re-mount nodes
    toast.show('warning', 'hls-post', {
      sticky: true,
      hlsUrl: 'https://v.pinimg.com/videos/hls/post.m3u8',
    });
    (shadowRoot.querySelector('[data-ps-action="copy-url"]') as HTMLButtonElement).click();
    toast.destroy();
    resolveCopy(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(shadowRoot.querySelectorAll('[data-ps-toast]')).toHaveLength(0);
    expect(toast.showNotices('warning', 'gif_preserved')).toBeNull();
  });
});

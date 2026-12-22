import { isExcludedPinterestHost, isPinterestHost } from './core/url-parser';
import { installNetworkInterceptor } from './pinterest/network-interceptor';
import { startPinterestSaver } from './ui/app';

const BOOT_GUARD_KEY = Symbol.for('pinterest-saver.booted.v1');

function onDomReady(callback: () => void): void {
  if (document.readyState === 'loading' || !document.body) {
    let called = false;
    const runOnce = (): void => {
      if (called || !document.body) {
        return;
      }
      called = true;
      document.removeEventListener('DOMContentLoaded', runOnce);
      window.removeEventListener('load', runOnce);
      callback();
    };
    document.addEventListener('DOMContentLoaded', runOnce, { once: true });
    window.addEventListener('load', runOnce, { once: true });
    return;
  }
  callback();
}

function shouldInspectApiUrl(rawUrl: string): boolean {
  if (!rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl, window.location.href);
    if (!isPinterestHost(parsed.hostname) || isExcludedPinterestHost(parsed.hostname)) {
      return false;
    }
    return parsed.pathname.includes('/resource/') || parsed.pathname.includes('/graphql');
  } catch {
    return false;
  }
}

function bootstrap(): void {
  if (isExcludedPinterestHost(window.location.hostname)) {
    return;
  }

  const guardHost = globalThis as Record<PropertyKey, unknown>;
  if (guardHost[BOOT_GUARD_KEY]) {
    return;
  }
  guardHost[BOOT_GUARD_KEY] = true;

  const pageWindow = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
  const interceptor = installNetworkInterceptor(pageWindow, {
    shouldInspectUrl: shouldInspectApiUrl,
  });

  onDomReady(() => {
    if (!document.body) {
      return;
    }
    startPinterestSaver({
      doc: document,
      win: window,
      pageWindow,
      interceptor,
    });
  });
}

bootstrap();

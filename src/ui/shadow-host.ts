import type { I18nController, I18nKey } from '../core/i18n';
import stylesText from './styles.css?inline';

export const SHADOW_HOST_ID = 'pinterest-saver-root';
export const UI_CSS_TEXT = stylesText;

const sheetCache = new WeakMap<Document, Map<string, CSSStyleSheet>>();

function getOrCreateSheet(
  doc: Document,
  SheetCtor: typeof CSSStyleSheet,
  css: string,
): CSSStyleSheet {
  let byCss = sheetCache.get(doc);
  if (!byCss) {
    byCss = new Map<string, CSSStyleSheet>();
    sheetCache.set(doc, byCss);
  }
  const existing = byCss.get(css);
  if (existing) {
    return existing;
  }
  const sheet = new SheetCtor();
  sheet.replaceSync(css);
  byCss.set(css, sheet);
  return sheet;
}

/**
 * Applies stylesheet text to a ShadowRoot using constructable CSSStyleSheet +
 * adoptedStyleSheets (works under strict CSP `default-src 'none'`), falling back
 * strictly to `<style>` when constructable stylesheets are absent or throw.
 */
export function applyShadowStyles(
  shadowRoot: ShadowRoot,
  css: string = UI_CSS_TEXT,
): 'adopted' | 'style' {
  const doc = shadowRoot.ownerDocument;
  try {
    const view = doc?.defaultView;
    const SheetCtor = view?.CSSStyleSheet ?? globalThis.CSSStyleSheet;
    if (typeof SheetCtor === 'function' && 'adoptedStyleSheets' in shadowRoot) {
      const sheet = getOrCreateSheet(doc, SheetCtor, css);
      const current = shadowRoot.adoptedStyleSheets;
      if (!current.includes(sheet)) {
        shadowRoot.adoptedStyleSheets = [...current, sheet];
      }
      return 'adopted';
    }
  } catch {
    // Fallback strictly for environments lacking constructable stylesheets / throwing on adopt.
  }
  const existingStyle = shadowRoot.querySelector('style[data-ps-style="true"]');
  if (existingStyle) {
    if (existingStyle.textContent !== css) {
      existingStyle.textContent = css;
    }
    return 'style';
  }
  const styleEl = doc.createElement('style');
  styleEl.setAttribute('data-ps-style', 'true');
  styleEl.textContent = css;
  shadowRoot.appendChild(styleEl);
  return 'style';
}

export interface ShadowHostHandle {
  host: HTMLDivElement;
  shadowRoot: ShadowRoot;
  styleMode: 'adopted' | 'style';
  destroy(): void;
}

export function mountShadowHost(doc: Document): ShadowHostHandle {
  const existing = doc.getElementById(SHADOW_HOST_ID);
  if (existing instanceof HTMLDivElement && existing.shadowRoot) {
    existing.setAttribute('data-ps-host', 'true');
    const styleMode = applyShadowStyles(existing.shadowRoot, UI_CSS_TEXT);
    return {
      host: existing,
      shadowRoot: existing.shadowRoot,
      styleMode,
      destroy(): void {
        existing.remove();
      },
    };
  }
  if (existing) {
    existing.remove();
  }

  const host = doc.createElement('div');
  host.id = SHADOW_HOST_ID;
  host.setAttribute('data-ps-host', 'true');
  const shadowRoot = host.attachShadow({ mode: 'open' });
  const styleMode = applyShadowStyles(shadowRoot, UI_CSS_TEXT);
  if (doc.body) {
    doc.body.appendChild(host);
  }
  return {
    host,
    shadowRoot,
    styleMode,
    destroy(): void {
      host.remove();
    },
  };
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

const KNOWN_NOTICE_KEYS: Readonly<Record<string, I18nKey>> = {
  gif_preserved: 'notice.gif_preserved',
  anim_webp_preserved: 'notice.anim_webp_preserved',
  video_preserved: 'notice.video_preserved',
  avif_preserved: 'notice.avif_preserved',
  subfolder_flattened: 'notice.subfolder_flattened',
  format_passthrough: 'notice.format_passthrough',
  video_is_mp4: 'notice.video_is_mp4',
  download_fallback: 'notice.download_fallback',
  obfuscated_id: 'notice.obfuscated_id',
  soft_404: 'notice.soft_404',
};

export function splitNoticeTokens(notice: string | undefined): string[] {
  if (!notice) {
    return [];
  }
  return notice
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function translateNoticeTokens(i18n: I18nController, notice: string | undefined): string[] {
  const tokens = splitNoticeTokens(notice);
  return tokens.map((token) => {
    const key = Object.prototype.hasOwnProperty.call(KNOWN_NOTICE_KEYS, token)
      ? KNOWN_NOTICE_KEYS[token]
      : undefined;
    return key ? i18n.t(key) : token;
  });
}

export function escapePosixSingleQuotedInner(value: string): string {
  let sanitized = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      continue;
    }
    sanitized += value[i] ?? '';
  }
  return sanitized.replace(/'/g, "'\\''");
}

export function buildFfmpegCommand(hlsUrl: string): string {
  return `ffmpeg -i '${escapePosixSingleQuotedInner(hlsUrl)}' -c copy output.mp4`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }
  if (typeof GM_setClipboard === 'function') {
    try {
      GM_setClipboard(text, 'text');
      return true;
    } catch {
      // Fall through to navigator.clipboard when GM_setClipboard throws.
    }
  }
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

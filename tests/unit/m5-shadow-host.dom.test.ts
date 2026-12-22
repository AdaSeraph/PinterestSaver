// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyShadowStyles,
  mountShadowHost,
  SHADOW_HOST_ID,
  UI_CSS_TEXT,
} from '../../src/ui/shadow-host';

const rawStylesCss = readFileSync(resolve(process.cwd(), 'src/ui/styles.css'), 'utf8');

afterEach(() => {
  document.getElementById(SHADOW_HOST_ID)?.remove();
  vi.restoreAllMocks();
});

describe('shadow-host', () => {
  it('mounts a single open ShadowRoot host with data-ps-host and reuses idempotently', () => {
    const first = mountShadowHost(document);
    expect(first.host.id).toBe(SHADOW_HOST_ID);
    expect(first.host.getAttribute('data-ps-host')).toBe('true');
    expect(first.shadowRoot.mode).toBe('open');
    expect(first.styleMode).toBe('adopted');
    expect(document.querySelectorAll(`#${SHADOW_HOST_ID}`)).toHaveLength(1);

    const second = mountShadowHost(document);
    expect(second.host).toBe(first.host);
    expect(second.shadowRoot).toBe(first.shadowRoot);
    expect(document.querySelectorAll(`#${SHADOW_HOST_ID}`)).toHaveLength(1);

    second.destroy();
    expect(document.getElementById(SHADOW_HOST_ID)).toBeNull();
  });

  it('caches constructable CSSStyleSheet per Document and avoids duplicate adoption', () => {
    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    const srA = hostA.attachShadow({ mode: 'open' });
    const srB = hostB.attachShadow({ mode: 'open' });

    const modeA1 = applyShadowStyles(srA, UI_CSS_TEXT);
    const modeA2 = applyShadowStyles(srA, UI_CSS_TEXT);
    const modeB = applyShadowStyles(srB, UI_CSS_TEXT);

    expect(modeA1).toBe('adopted');
    expect(modeA2).toBe('adopted');
    expect(modeB).toBe('adopted');
    expect(srA.adoptedStyleSheets).toHaveLength(1);
    expect(srB.adoptedStyleSheets).toHaveLength(1);
    expect(srA.adoptedStyleSheets[0]).toBe(srB.adoptedStyleSheets[0]);
    expect(srA.querySelector('style')).toBeNull();
  });

  it('falls back to <style data-ps-style="true"> when constructable CSSStyleSheet throws or is absent', () => {
    const host = document.createElement('div');
    const sr = host.attachShadow({ mode: 'open' });
    const win = document.defaultView as Window & { CSSStyleSheet?: typeof CSSStyleSheet };
    const origSheet = win.CSSStyleSheet;
    const origGlobal = globalThis.CSSStyleSheet;

    class ThrowingSheet {
      replaceSync(): void {
        throw new Error('CSP blocked');
      }
    }

    try {
      win.CSSStyleSheet = ThrowingSheet as unknown as typeof CSSStyleSheet;
      const modeThrow = applyShadowStyles(sr, ':host { display: block; }');
      expect(modeThrow).toBe('style');
      expect(sr.querySelectorAll('style[data-ps-style="true"]')).toHaveLength(1);
      expect(sr.querySelector('style[data-ps-style="true"]')?.textContent).toBe(
        ':host { display: block; }',
      );

      // Updating CSS reuses existing <style> tag instead of duplicating
      applyShadowStyles(sr, ':host { display: inline; }');
      expect(sr.querySelectorAll('style[data-ps-style="true"]')).toHaveLength(1);
      expect(sr.querySelector('style[data-ps-style="true"]')?.textContent).toBe(
        ':host { display: inline; }',
      );

      // Absent CSSStyleSheet fallback
      const host2 = document.createElement('div');
      const sr2 = host2.attachShadow({ mode: 'open' });
      Object.defineProperty(win, 'CSSStyleSheet', { value: undefined, configurable: true });
      Object.defineProperty(globalThis, 'CSSStyleSheet', { value: undefined, configurable: true });
      const modeAbsent = applyShadowStyles(sr2, ':host { color: red; }');
      expect(modeAbsent).toBe('style');
      expect(sr2.querySelector('style[data-ps-style="true"]')?.textContent).toBe(
        ':host { color: red; }',
      );
    } finally {
      Object.defineProperty(win, 'CSSStyleSheet', { value: origSheet, configurable: true });
      Object.defineProperty(globalThis, 'CSSStyleSheet', {
        value: origGlobal,
        configurable: true,
      });
    }
  });

  it('ships strictly CSP-safe CSS with zero @import, url(), http://, or https:// references', () => {
    expect(rawStylesCss.length).toBeGreaterThan(0);
    expect(rawStylesCss).not.toMatch(/@import/i);
    expect(rawStylesCss).not.toMatch(/url\s*\(/i);
    expect(rawStylesCss).not.toContain('http://');
    expect(rawStylesCss).not.toContain('https://');
    expect(rawStylesCss).toContain('all: initial');
  });

  it('defaults card overlay controls to pointer-events: none and enables auto only in visible host states', () => {
    const checkRule = rawStylesCss.match(/(?:^|\n)\.ps-card-check\s*\{[^}]*\}/);
    const saveRule = rawStylesCss.match(/(?:^|\n)\.ps-card-save\s*\{[^}]*\}/);
    expect(checkRule?.[0]).toContain('pointer-events: none;');
    expect(saveRule?.[0]).toContain('pointer-events: none;');
    expect(checkRule?.[0]).not.toContain('pointer-events: auto');
    expect(saveRule?.[0]).not.toContain('pointer-events: auto');

    expect(rawStylesCss).toMatch(
      /:host\(\[data-ps-overlay='true'\]\[data-ps-hovered='true'\]\)\s+\.ps-card-check/,
    );
    expect(rawStylesCss).toMatch(
      /:host\(\[data-ps-overlay='true'\]\[data-ps-batch-mode='true'\]\)\s+\.ps-card-save/,
    );
    expect(rawStylesCss).toMatch(
      /:host\(\[data-ps-overlay='true'\]\[data-ps-selected='true'\]\)\s+\.ps-card-save/,
    );
    expect(rawStylesCss).toMatch(
      /:host\(\[data-ps-overlay='true'\]:focus-within\)\s+\.ps-card-check/,
    );
  });
});

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, validateConfig } from '../../src/core/config';
import type { AppConfig, PageContext, PinSummary } from '../../src/core/types';
import { createHotkeyController } from '../../src/ui/hotkey';

afterEach(() => {
  document.body.innerHTML = '';
});

function createSetup(configPatch: Partial<AppConfig> = {}, ctx?: PageContext) {
  let config: AppConfig = validateConfig({ ...DEFAULT_CONFIG, ...configPatch });
  let pageContext: PageContext = ctx ?? {
    kind: 'board',
    sourceLabel: 'Board',
    hostname: 'www.pinterest.com',
  };

  const cardEl = document.createElement('div');
  cardEl.setAttribute('data-test-id', 'pinWrapper');
  const innerImg = document.createElement('img');
  cardEl.appendChild(innerImg);
  const overlay = document.createElement('div');
  overlay.setAttribute('data-ps-overlay', 'true');
  const overlaySr = overlay.attachShadow({ mode: 'open' });
  const overlayBtn = document.createElement('button');
  overlaySr.appendChild(overlayBtn);
  cardEl.appendChild(overlay);
  document.body.appendChild(cardEl);

  const summary: PinSummary = {
    pinId: '123',
    pinIdKind: 'numeric',
    sourceLabel: 'Board',
  };

  const scanner = {
    getSummaryForElement: vi.fn((el: Element) => (el === cardEl ? summary : null)),
    findCardForTarget: vi.fn((node: Node | null) => {
      if (node === innerImg || node === cardEl) {
        return { element: cardEl, summary };
      }
      return null;
    }),
  };

  const onSaveCard = vi.fn();
  const onSaveDetail = vi.fn();
  const ctrl = createHotkeyController({
    doc: document,
    scanner,
    getConfig: () => config,
    getPageContext: () => pageContext,
    onSaveCard,
    onSaveDetail,
  });

  return {
    cardEl,
    innerImg,
    overlayBtn,
    onSaveCard,
    onSaveDetail,
    ctrl,
    setConfig: (patch: Partial<AppConfig>) => {
      config = validateConfig({ ...config, ...patch });
    },
    setPageContext: (next: PageContext) => {
      pageContext = next;
    },
  };
}

describe('hotkey controller', () => {
  it('saves hovered connected card, resolves behind child overlay, and falls back to detail Pin', () => {
    const s = createSetup();

    // Hover image inside card
    s.innerImg.dispatchEvent(new Event('pointermove', { bubbles: true, composed: true }));
    expect(s.ctrl.getHoveredCard()).toBe(s.cardEl);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
    expect(s.onSaveCard).toHaveBeenCalledTimes(1);
    expect(s.onSaveCard).toHaveBeenCalledWith(s.cardEl);

    // Hovering child overlay button keeps owning card hovered
    s.overlayBtn.dispatchEvent(new Event('pointermove', { bubbles: true, composed: true }));
    expect(s.ctrl.getHoveredCard()).toBe(s.cardEl);

    // Hovering main floating panel root clears hovered card
    const hostRoot = document.createElement('div');
    hostRoot.id = 'pinterest-saver-root';
    hostRoot.setAttribute('data-ps-host', 'true');
    const hostChild = document.createElement('button');
    hostRoot.appendChild(hostChild);
    document.body.appendChild(hostRoot);
    hostChild.dispatchEvent(new Event('pointermove', { bubbles: true, composed: true }));
    expect(s.ctrl.getHoveredCard()).toBeNull();

    // Disconnected hovered card is ignored safely
    s.innerImg.dispatchEvent(new Event('pointermove', { bubbles: true, composed: true }));
    s.cardEl.remove();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
    expect(s.onSaveCard).toHaveBeenCalledTimes(1);

    // Detail page fallback
    s.setPageContext({
      kind: 'pin',
      pinId: 'e1_DetailPin',
      pinIdKind: 'obfuscated',
      sourceLabel: 'Pin',
      hostname: 'www.pinterest.com',
    });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
    expect(s.onSaveDetail).toHaveBeenCalledWith('e1_DetailPin');

    // Custom key and disabled toggle
    s.setConfig({ hotkey: 'k' });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
    expect(s.onSaveDetail).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    expect(s.onSaveDetail).toHaveBeenCalledTimes(2);

    s.setConfig({ hotkeyEnabled: false });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    expect(s.onSaveDetail).toHaveBeenCalledTimes(2);

    s.ctrl.destroy();
  });

  it('suppresses hotkey across light DOM editable elements, Shadow DOM composedPath() inputs, IME, repeat, and modifiers', () => {
    const s = createSetup(
      {},
      {
        kind: 'pin',
        pinId: '555',
        pinIdKind: 'numeric',
        sourceLabel: 'Pin',
        hostname: 'www.pinterest.com',
      },
    );

    const lightInput = document.createElement('input');
    const lightTextarea = document.createElement('textarea');
    const lightSelect = document.createElement('select');
    const ceDiv = document.createElement('div');
    ceDiv.setAttribute('contenteditable', 'plaintext-only');
    const roleBox = document.createElement('div');
    roleBox.setAttribute('role', 'searchbox');
    document.body.append(lightInput, lightTextarea, lightSelect, ceDiv, roleBox);

    for (const target of [lightInput, lightTextarea, lightSelect, ceDiv, roleBox]) {
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', bubbles: true, composed: true }),
      );
    }
    expect(s.onSaveDetail).not.toHaveBeenCalled();

    // Shadow DOM focused input via composedPath()
    const shadowHost = document.createElement('div');
    const sr = shadowHost.attachShadow({ mode: 'open' });
    const shadowInput = document.createElement('input');
    sr.appendChild(shadowInput);
    document.body.appendChild(shadowHost);
    shadowInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 's', bubbles: true, composed: true }),
    );
    expect(s.onSaveDetail).not.toHaveBeenCalled();

    // IME, keyCode 229, repeat, modifier keys
    const suppressedEvents = [
      new KeyboardEvent('keydown', { key: 's', bubbles: true, isComposing: true }),
      new KeyboardEvent('keydown', { key: 's', bubbles: true, keyCode: 229 }),
      new KeyboardEvent('keydown', { key: 's', bubbles: true, repeat: true }),
      new KeyboardEvent('keydown', { key: 's', bubbles: true, ctrlKey: true }),
      new KeyboardEvent('keydown', { key: 's', bubbles: true, metaKey: true }),
      new KeyboardEvent('keydown', { key: 's', bubbles: true, altKey: true }),
      new KeyboardEvent('keydown', { key: 's', bubbles: true, shiftKey: true }),
    ];
    for (const ev of suppressedEvents) {
      document.dispatchEvent(ev);
    }
    expect(s.onSaveDetail).not.toHaveBeenCalled();

    // Plain 's' on body succeeds
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
    expect(s.onSaveDetail).toHaveBeenCalledTimes(1);

    s.ctrl.destroy();
  });

  it('supports shifted punctuation symbol hotkeys while blocking Shift+letter and skips preventDefault when detail handler returns false', () => {
    const s = createSetup(
      { hotkey: '?' },
      {
        kind: 'pin',
        pinId: '404',
        pinIdKind: 'numeric',
        sourceLabel: 'Pin',
        hostname: 'www.pinterest.com',
      },
    );

    const shiftedQuestion = new KeyboardEvent('keydown', {
      key: '?',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftedQuestion);
    expect(s.onSaveDetail).toHaveBeenCalledTimes(1);
    expect(shiftedQuestion.defaultPrevented).toBe(true);

    // Ctrl+? remains suppressed
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '?',
        shiftKey: true,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(s.onSaveDetail).toHaveBeenCalledTimes(1);

    // Shift+S remains suppressed when hotkey is 's'
    s.setConfig({ hotkey: 's' });
    const shiftS = new KeyboardEvent('keydown', {
      key: 'S',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftS);
    expect(s.onSaveDetail).toHaveBeenCalledTimes(1);
    expect(shiftS.defaultPrevented).toBe(false);

    // Soft-404 detail page returning false does NOT preventDefault()
    s.onSaveDetail.mockReturnValueOnce(false);
    const soft404Ev = new KeyboardEvent('keydown', {
      key: 's',
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(soft404Ev);
    expect(s.onSaveDetail).toHaveBeenCalledTimes(2);
    expect(soft404Ev.defaultPrevented).toBe(false);

    s.ctrl.destroy();
  });
});

import type { AppConfig, PageContext } from '../core/types';
import type { DomScanner } from '../pinterest/dom-scanner';

export interface HotkeyControllerOptions {
  doc: Document;
  scanner: Pick<DomScanner, 'findCardForTarget' | 'getSummaryForElement'>;
  getConfig: () => AppConfig;
  getPageContext: () => PageContext;
  onSaveCard: (cardEl: Element) => void;
  onSaveDetail: (pinId: string) => boolean | void;
}

export interface HotkeyController {
  getHoveredCard(): Element | null;
  destroy(): void;
}

function isEditableElement(node: EventTarget | null): boolean {
  if (!node || typeof node !== 'object') {
    return false;
  }
  const el = node as Partial<HTMLElement> & {
    nodeType?: number;
    tagName?: string;
    getAttribute?: (name: string) => string | null;
  };
  if (el.nodeType !== 1) {
    return false;
  }
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  if (typeof el.getAttribute === 'function') {
    const contentEditable = el.getAttribute('contenteditable');
    if (contentEditable !== null) {
      const normalized = contentEditable.trim().toLowerCase();
      if (normalized === '' || normalized === 'true' || normalized === 'plaintext-only') {
        return true;
      }
    }
    const role = el.getAttribute('role');
    if (role !== null) {
      const normalizedRole = role.trim().toLowerCase();
      if (normalizedRole === 'textbox' || normalizedRole === 'searchbox') {
        return true;
      }
    }
  }
  return false;
}

function isEditableEventTarget(event: KeyboardEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.length > 0) {
    for (const node of path) {
      if (isEditableElement(node)) {
        return true;
      }
    }
    return false;
  }
  return isEditableElement(event.target);
}

export function createHotkeyController(options: HotkeyControllerOptions): HotkeyController {
  const { doc, scanner, getConfig, getPageContext, onSaveCard, onSaveDetail } = options;
  let hoveredCard: Element | null = null;

  const updateHover = (event: Event): void => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const candidates: unknown[] = path.length > 0 ? path : [event.target];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object' || !('nodeType' in candidate)) {
        continue;
      }
      const el = candidate as Partial<Element> & { nodeType: number };
      if (el.nodeType === 1 && typeof el.hasAttribute === 'function') {
        if (
          el.id === 'pinterest-saver-root' ||
          el.hasAttribute('data-ps-host') ||
          el.hasAttribute('data-ps-toast')
        ) {
          hoveredCard = null;
          return;
        }
        if (el.hasAttribute('data-ps-overlay')) {
          continue;
        }
        if (scanner.getSummaryForElement(el as Element)) {
          hoveredCard = el as Element;
          return;
        }
      }
      const discovered = scanner.findCardForTarget(candidate as Node);
      if (discovered?.element.isConnected) {
        hoveredCard = discovered.element;
        return;
      }
    }
    hoveredCard = null;
  };

  const clearHover = (): void => {
    hoveredCard = null;
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const config = getConfig();
    if (!config.hotkeyEnabled) {
      return;
    }
    const targetKey = config.hotkey.trim().toLowerCase();
    const isSymbolTarget = targetKey.length === 1 && /[^a-z]/i.test(targetKey);
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.repeat ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (event.shiftKey && !isSymbolTarget)
    ) {
      return;
    }
    if (isEditableEventTarget(event)) {
      return;
    }
    if (!targetKey || event.key.toLowerCase() !== targetKey) {
      return;
    }

    if (hoveredCard && hoveredCard.isConnected && scanner.getSummaryForElement(hoveredCard)) {
      event.preventDefault();
      onSaveCard(hoveredCard);
      return;
    }
    hoveredCard = null;

    const ctx = getPageContext();
    if (ctx.kind === 'pin' && ctx.pinId) {
      const handled = onSaveDetail(ctx.pinId);
      if (handled !== false) {
        event.preventDefault();
      }
    }
  };

  doc.addEventListener('pointermove', updateHover, { passive: true, capture: true });
  doc.addEventListener('pointerover', updateHover, { passive: true, capture: true });
  doc.addEventListener('mouseover', updateHover, { passive: true, capture: true });
  doc.addEventListener('pointerleave', clearHover, { passive: true });
  doc.addEventListener('mouseleave', clearHover, { passive: true });
  doc.addEventListener('keydown', onKeyDown, true);

  return {
    getHoveredCard(): Element | null {
      return hoveredCard && hoveredCard.isConnected ? hoveredCard : null;
    },
    destroy(): void {
      doc.removeEventListener('pointermove', updateHover, true);
      doc.removeEventListener('pointerover', updateHover, true);
      doc.removeEventListener('mouseover', updateHover, true);
      doc.removeEventListener('pointerleave', clearHover);
      doc.removeEventListener('mouseleave', clearHover);
      doc.removeEventListener('keydown', onKeyDown, true);
      hoveredCard = null;
    },
  };
}

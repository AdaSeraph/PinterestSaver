import type { DedupStore } from '../core/dedup';
import type { I18nController } from '../core/i18n';
import type { PinSummary } from '../core/types';
import { applyShadowStyles, createEl, UI_CSS_TEXT } from './shadow-host';

export interface CardOverlayManagerOptions {
  dedupStore: Pick<DedupStore, 'getStatus' | 'getRecord'>;
  i18n: I18nController;
  isSelected: (pinId: string) => boolean;
  isBatchMode: () => boolean;
  isSaving?: (pinId: string) => boolean;
  onSavePin: (pinId: string, cardEl: Element) => void;
  onToggleSelect: (pinId: string, selected: boolean) => void;
}

export interface CardOverlayManager {
  attachOrUpdate(cardEl: Element, summary: PinSummary): void;
  detach(cardEl: Element): void;
  syncCard(cardEl: Element, pinId: string): void;
  syncAll(): void;
  syncPin(pinId: string, cardElements: readonly Element[]): void;
  setBatchMode(active: boolean): void;
  destroy(): void;
}

interface OverlayRecord {
  cardEl: Element;
  host: HTMLDivElement;
  shadowRoot: ShadowRoot;
  pinId: string;
  checkbox: HTMLInputElement;
  saveBtn: HTMLButtonElement;
  badgeEl: HTMLSpanElement;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

interface SavedPosition {
  hadInline: boolean;
  value: string;
  priority: string;
}

function getComputedPosition(cardEl: Element): string {
  const view = cardEl.ownerDocument?.defaultView;
  if (!view || typeof view.getComputedStyle !== 'function') {
    return '';
  }
  try {
    return view.getComputedStyle(cardEl).position;
  } catch {
    return '';
  }
}

export function createCardOverlayManager(options: CardOverlayManagerOptions): CardOverlayManager {
  const { dedupStore, i18n, isSelected, isBatchMode, isSaving, onSavePin, onToggleSelect } =
    options;
  const overlays = new Map<Element, OverlayRecord>();
  const savedPositions = new WeakMap<Element, SavedPosition>();
  let destroyed = false;

  const ensurePositioned = (cardEl: Element): void => {
    const htmlEl = cardEl as HTMLElement;
    if (!htmlEl.style) {
      return;
    }
    if (getComputedPosition(cardEl) === 'static') {
      if (!savedPositions.has(cardEl)) {
        savedPositions.set(cardEl, {
          hadInline: Boolean(htmlEl.style.getPropertyValue('position')),
          value: htmlEl.style.getPropertyValue('position'),
          priority: htmlEl.style.getPropertyPriority('position'),
        });
      }
      htmlEl.style.setProperty('position', 'relative');
    }
  };

  const restorePosition = (cardEl: Element): void => {
    const saved = savedPositions.get(cardEl);
    if (!saved) {
      return;
    }
    savedPositions.delete(cardEl);
    const htmlEl = cardEl as HTMLElement;
    if (!htmlEl.style) {
      return;
    }
    if (saved.hadInline) {
      htmlEl.style.setProperty('position', saved.value, saved.priority);
    } else {
      htmlEl.style.removeProperty('position');
    }
  };

  const updateVisualState = (record: OverlayRecord): void => {
    const { pinId, host, checkbox, saveBtn, badgeEl } = record;
    host.setAttribute('data-ps-pin-id', pinId);
    saveBtn.setAttribute('data-ps-pin-id', pinId);
    checkbox.setAttribute('data-ps-pin-id', pinId);

    const selected = isSelected(pinId);
    checkbox.checked = selected;
    checkbox.setAttribute('aria-checked', selected ? 'true' : 'false');
    checkbox.setAttribute('aria-label', i18n.t(selected ? 'card.selected' : 'card.select'));
    checkbox.title = i18n.t('card.select');
    if (selected) {
      host.setAttribute('data-ps-selected', 'true');
    } else {
      host.removeAttribute('data-ps-selected');
    }

    if (isBatchMode()) {
      host.setAttribute('data-ps-batch-mode', 'true');
    } else {
      host.removeAttribute('data-ps-batch-mode');
    }

    const saving = Boolean(isSaving?.(pinId));
    saveBtn.disabled = saving;
    saveBtn.textContent = i18n.t(saving ? 'card.saving' : 'card.save');
    saveBtn.setAttribute('aria-label', i18n.t(saving ? 'card.saving' : 'card.save'));
    saveBtn.title = i18n.t('card.save');

    const status = dedupStore.getStatus(pinId);
    if (status === 'complete') {
      const text = i18n.t('card.badgeSaved');
      badgeEl.setAttribute('data-ps-badge', 'saved');
      badgeEl.textContent = text;
      badgeEl.title = text;
      badgeEl.setAttribute('aria-label', text);
      badgeEl.hidden = false;
    } else if (status === 'partial') {
      const rec = dedupStore.getRecord(pinId);
      const savedCount = rec?.savedMediaKeys.length ?? 0;
      const totalCount = rec?.totalMedia ?? 0;
      const text = i18n.t('card.badgePartial', { saved: savedCount, total: totalCount });
      const label = i18n.t('detail.partial', { saved: savedCount, total: totalCount });
      badgeEl.setAttribute('data-ps-badge', 'partial');
      badgeEl.textContent = text;
      badgeEl.title = label;
      badgeEl.setAttribute('aria-label', label);
      badgeEl.hidden = false;
    } else {
      badgeEl.removeAttribute('data-ps-badge');
      badgeEl.textContent = '';
      badgeEl.removeAttribute('title');
      badgeEl.removeAttribute('aria-label');
      badgeEl.hidden = true;
    }
  };

  const detach = (cardEl: Element): void => {
    const existing = overlays.get(cardEl);
    if (!existing) {
      return;
    }
    overlays.delete(cardEl);
    cardEl.removeEventListener('pointerenter', existing.onPointerEnter);
    cardEl.removeEventListener('pointerleave', existing.onPointerLeave);
    existing.host.remove();
    restorePosition(cardEl);
  };

  const attachOrUpdate = (cardEl: Element, summary: PinSummary): void => {
    if (destroyed) {
      return;
    }
    const existing = overlays.get(cardEl);
    if (existing) {
      existing.pinId = summary.pinId;
      ensurePositioned(cardEl);
      if (!existing.host.isConnected) {
        existing.host.removeAttribute('data-ps-hovered');
        cardEl.appendChild(existing.host);
      }
      updateVisualState(existing);
      return;
    }

    ensurePositioned(cardEl);
    const doc = cardEl.ownerDocument;
    // IMPORTANT: Mount all data-ps-* attributes strictly on this child container, never on cardEl!
    const host = doc.createElement('div');
    host.setAttribute('data-ps-overlay', 'true');
    host.setAttribute('data-ps-pin-id', summary.pinId);

    const shadowRoot = host.attachShadow({ mode: 'open' });
    applyShadowStyles(shadowRoot, UI_CSS_TEXT);

    const actions = createEl(doc, 'div', 'ps-card-actions');
    const stopOnly = (event: Event): void => {
      event.stopPropagation();
    };

    const checkbox = doc.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'ps-card-check';
    checkbox.setAttribute('data-ps-action', 'select-pin');
    // Stop propagation so card click/link handlers do not fire, but NEVER preventDefault on click!
    checkbox.addEventListener('pointerdown', stopOnly);
    checkbox.addEventListener('pointerup', stopOnly);
    checkbox.addEventListener('mousedown', stopOnly);
    checkbox.addEventListener('mouseup', stopOnly);
    checkbox.addEventListener('click', (event) => {
      event.stopPropagation();
    });

    const saveBtn = createEl(doc, 'button', 'ps-card-save');
    saveBtn.type = 'button';
    saveBtn.setAttribute('data-ps-action', 'save-pin');
    saveBtn.addEventListener('pointerdown', stopOnly);
    saveBtn.addEventListener('pointerup', stopOnly);
    saveBtn.addEventListener('mousedown', stopOnly);
    saveBtn.addEventListener('mouseup', stopOnly);

    const footer = createEl(doc, 'div', 'ps-card-footer');
    const badgeEl = createEl(doc, 'span', 'ps-badge');
    badgeEl.hidden = true;
    footer.appendChild(badgeEl);

    actions.appendChild(checkbox);
    actions.appendChild(saveBtn);
    shadowRoot.appendChild(actions);
    shadowRoot.appendChild(footer);

    const onPointerEnter = (): void => {
      host.setAttribute('data-ps-hovered', 'true');
    };
    const onPointerLeave = (): void => {
      host.removeAttribute('data-ps-hovered');
    };

    const record: OverlayRecord = {
      cardEl,
      host,
      shadowRoot,
      pinId: summary.pinId,
      checkbox,
      saveBtn,
      badgeEl,
      onPointerEnter,
      onPointerLeave,
    };

    checkbox.addEventListener('change', (event) => {
      event.stopPropagation();
      onToggleSelect(record.pinId, checkbox.checked);
    });

    saveBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onSavePin(record.pinId, cardEl);
    });

    cardEl.addEventListener('pointerenter', onPointerEnter);
    cardEl.addEventListener('pointerleave', onPointerLeave);

    overlays.set(cardEl, record);
    updateVisualState(record);
    cardEl.appendChild(host);
  };

  const syncCard = (cardEl: Element, pinId: string): void => {
    const record = overlays.get(cardEl);
    if (!record) {
      return;
    }
    if (!cardEl.isConnected) {
      detach(cardEl);
      return;
    }
    record.pinId = pinId;
    updateVisualState(record);
  };

  const syncAll = (): void => {
    for (const [cardEl, record] of [...overlays.entries()]) {
      if (!cardEl.isConnected) {
        detach(cardEl);
        continue;
      }
      updateVisualState(record);
    }
  };

  const syncPin = (pinId: string, cardElements: readonly Element[]): void => {
    const seen = new Set<Element>();
    for (const cardEl of cardElements) {
      seen.add(cardEl);
      const record = overlays.get(cardEl);
      if (!record) {
        continue;
      }
      if (!cardEl.isConnected) {
        detach(cardEl);
        continue;
      }
      record.pinId = pinId;
      updateVisualState(record);
    }
    for (const [cardEl, record] of [...overlays.entries()]) {
      if (seen.has(cardEl) || record.pinId !== pinId) {
        continue;
      }
      if (!cardEl.isConnected) {
        detach(cardEl);
        continue;
      }
      updateVisualState(record);
    }
  };

  const setBatchMode = (_active: boolean): void => {
    syncAll();
  };

  const unsubI18n = i18n.subscribe(() => {
    syncAll();
  });

  return {
    attachOrUpdate,
    detach,
    syncCard,
    syncAll,
    syncPin,
    setBatchMode,
    destroy(): void {
      if (destroyed) {
        return;
      }
      destroyed = true;
      unsubI18n();
      for (const cardEl of [...overlays.keys()]) {
        detach(cardEl);
      }
    },
  };
}

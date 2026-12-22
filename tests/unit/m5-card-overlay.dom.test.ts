// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDedupStore } from '../../src/core/dedup';
import { createI18n } from '../../src/core/i18n';
import { createMemoryStorage } from '../../src/core/storage';
import type { PinSummary } from '../../src/core/types';
import { createCardOverlayManager } from '../../src/ui/card-overlay';

afterEach(() => {
  document.body.innerHTML = '';
});

function makeSummary(pinId: string): PinSummary {
  return {
    pinId,
    pinIdKind: pinId.startsWith('e1_') ? 'obfuscated' : 'numeric',
    sourceLabel: 'Board',
    title: `Pin ${pinId}`,
  };
}

function createCard(pinId: string): { cardEl: HTMLDivElement; linkEl: HTMLAnchorElement } {
  const cardEl = document.createElement('div');
  cardEl.setAttribute('data-test-id', 'pinWrapper');
  cardEl.style.position = 'static';
  const linkEl = document.createElement('a');
  linkEl.href = `/pin/${pinId}/`;
  const img = document.createElement('img');
  img.src = 'https://i.pinimg.com/736x/ab/cd/ef/abcdef0123456789abcdef0123456789.jpg';
  linkEl.appendChild(img);
  cardEl.appendChild(linkEl);
  document.body.appendChild(cardEl);
  return { cardEl, linkEl };
}

describe('card-overlay', () => {
  it('mounts child-only open Shadow DOM overlay without setting data-ps-* on the card wrapper', () => {
    const dedupStore = createDedupStore(createMemoryStorage());
    const i18n = createI18n('zh-CN');
    const selected = new Set<string>();
    const onSavePin = vi.fn();
    const onToggleSelect = vi.fn((pinId: string, next: boolean) => {
      if (next) selected.add(pinId);
      else selected.delete(pinId);
    });

    const mgr = createCardOverlayManager({
      dedupStore,
      i18n,
      isSelected: (id) => selected.has(id),
      isBatchMode: () => false,
      onSavePin,
      onToggleSelect,
    });

    const { cardEl } = createCard('12345');
    mgr.attachOrUpdate(cardEl, makeSummary('12345'));

    // Card wrapper MUST NOT have any data-ps-* attributes
    expect(cardEl.hasAttribute('data-ps-overlay')).toBe(false);
    expect(cardEl.hasAttribute('data-ps-pin-id')).toBe(false);
    expect(cardEl.hasAttribute('data-ps-action')).toBe(false);
    expect(cardEl.hasAttribute('data-ps-badge')).toBe(false);
    expect(cardEl.style.position).toBe('relative');

    const overlayHost = cardEl.querySelector('[data-ps-overlay="true"]') as HTMLDivElement;
    expect(overlayHost).not.toBeNull();
    expect(overlayHost.getAttribute('data-ps-pin-id')).toBe('12345');
    expect(overlayHost.shadowRoot).not.toBeNull();

    // Cross-shadow hover tracking
    cardEl.dispatchEvent(new Event('pointerenter'));
    expect(overlayHost.getAttribute('data-ps-hovered')).toBe('true');
    cardEl.dispatchEvent(new Event('pointerleave'));
    expect(overlayHost.hasAttribute('data-ps-hovered')).toBe(false);

    // Detach restores original inline style.position
    mgr.detach(cardEl);
    expect(cardEl.querySelector('[data-ps-overlay]')).toBeNull();
    expect(cardEl.style.position).toBe('static');

    mgr.destroy();
  });

  it('shields card link clicks while keeping native checkbox toggle working', () => {
    const dedupStore = createDedupStore(createMemoryStorage());
    const i18n = createI18n('zh-CN');
    const selected = new Set<string>();
    const onSavePin = vi.fn();
    const onToggleSelect = vi.fn((pinId: string, next: boolean) => {
      if (next) selected.add(pinId);
      else selected.delete(pinId);
    });

    const mgr = createCardOverlayManager({
      dedupStore,
      i18n,
      isSelected: (id) => selected.has(id),
      isBatchMode: () => true,
      onSavePin,
      onToggleSelect,
    });

    const { cardEl } = createCard('999');
    const cardClickSpy = vi.fn();
    cardEl.addEventListener('click', cardClickSpy);

    mgr.attachOrUpdate(cardEl, makeSummary('999'));
    const sr = cardEl.querySelector('[data-ps-overlay="true"]')?.shadowRoot as ShadowRoot;
    const checkbox = sr.querySelector('[data-ps-action="select-pin"]') as HTMLInputElement;
    const saveBtn = sr.querySelector('[data-ps-action="save-pin"]') as HTMLButtonElement;

    const checkClick = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
    checkbox.dispatchEvent(checkClick);
    expect(checkClick.defaultPrevented).toBe(false);
    expect(cardClickSpy).not.toHaveBeenCalled();
    expect(checkbox.checked).toBe(true);
    expect(onToggleSelect).toHaveBeenCalledWith('999', true);

    const saveClick = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
    saveBtn.dispatchEvent(saveClick);
    expect(saveClick.defaultPrevented).toBe(true);
    expect(cardClickSpy).not.toHaveBeenCalled();
    expect(onSavePin).toHaveBeenCalledWith('999', cardEl);

    mgr.destroy();
  });

  it('syncs duplicate cards, supports recycling without dropping selection, and renders saved/partial k/n badges + live i18n', () => {
    const dedupStore = createDedupStore(createMemoryStorage());
    dedupStore.markMediaSaved('dup1', 3, 'slot-0', 'carousel');
    dedupStore.markPinComplete('done1', 1, ['main'], 'image');

    const i18n = createI18n('zh-CN');
    const selected = new Set<string>();
    const mgr = createCardOverlayManager({
      dedupStore,
      i18n,
      isSelected: (id) => selected.has(id),
      isBatchMode: () => false,
      onSavePin: vi.fn(),
      onToggleSelect: vi.fn(),
    });

    const cardA = createCard('dup1').cardEl;
    const cardB = createCard('dup1').cardEl;
    mgr.attachOrUpdate(cardA, makeSummary('dup1'));
    mgr.attachOrUpdate(cardB, makeSummary('dup1'));

    selected.add('dup1');
    mgr.syncPin('dup1', [cardA, cardB]);
    const srA = cardA.querySelector('[data-ps-overlay]')?.shadowRoot as ShadowRoot;
    const srB = cardB.querySelector('[data-ps-overlay]')?.shadowRoot as ShadowRoot;
    expect((srA.querySelector('[data-ps-action="select-pin"]') as HTMLInputElement).checked).toBe(
      true,
    );
    expect((srB.querySelector('[data-ps-action="select-pin"]') as HTMLInputElement).checked).toBe(
      true,
    );
    expect(srA.querySelector('[data-ps-badge="partial"]')?.textContent).toBe('已存 1/3');

    // Recycling cardB to done1 keeps dup1 selected in store
    mgr.attachOrUpdate(cardB, makeSummary('done1'));
    expect(selected.has('dup1')).toBe(true);
    expect(srB.querySelector('[data-ps-badge="saved"]')?.textContent).toBe('已保存');
    expect((srB.querySelector('[data-ps-action="select-pin"]') as HTMLInputElement).checked).toBe(
      false,
    );

    // Live locale switch
    i18n.setLocale('en');
    expect(srA.querySelector('[data-ps-badge="partial"]')?.textContent).toBe('1/3');
    expect(srB.querySelector('[data-ps-badge="saved"]')?.textContent).toBe('Saved');
    expect(srA.querySelector('[data-ps-action="save-pin"]')?.textContent).toBe('Save Original');

    mgr.destroy();
  });

  it('stops pointerup/mouseup propagation, restores positioning and clears stale hover on re-attach, and detaches disconnected cards in syncPin', () => {
    const dedupStore = createDedupStore(createMemoryStorage());
    const i18n = createI18n('zh-CN');
    const mgr = createCardOverlayManager({
      dedupStore,
      i18n,
      isSelected: () => false,
      isBatchMode: () => false,
      onSavePin: vi.fn(),
      onToggleSelect: vi.fn(),
    });

    const { cardEl } = createCard('p1');
    const pointerUpSpy = vi.fn();
    const mouseUpSpy = vi.fn();
    cardEl.addEventListener('pointerup', pointerUpSpy);
    cardEl.addEventListener('mouseup', mouseUpSpy);

    mgr.attachOrUpdate(cardEl, makeSummary('p1'));
    const overlayHost = cardEl.querySelector('[data-ps-overlay="true"]') as HTMLDivElement;
    const sr = overlayHost.shadowRoot as ShadowRoot;
    const saveBtn = sr.querySelector('[data-ps-action="save-pin"]') as HTMLButtonElement;
    const checkbox = sr.querySelector('[data-ps-action="select-pin"]') as HTMLInputElement;

    saveBtn.dispatchEvent(new Event('pointerup', { bubbles: true, composed: true }));
    saveBtn.dispatchEvent(new Event('mouseup', { bubbles: true, composed: true }));
    checkbox.dispatchEvent(new Event('pointerup', { bubbles: true, composed: true }));
    checkbox.dispatchEvent(new Event('mouseup', { bubbles: true, composed: true }));
    expect(pointerUpSpy).not.toHaveBeenCalled();
    expect(mouseUpSpy).not.toHaveBeenCalled();

    // Simulate external removal while hovered + Pinterest resetting position to static
    cardEl.dispatchEvent(new Event('pointerenter'));
    expect(overlayHost.getAttribute('data-ps-hovered')).toBe('true');
    overlayHost.remove();
    cardEl.style.position = 'static';

    mgr.attachOrUpdate(cardEl, makeSummary('p1'));
    expect(overlayHost.isConnected).toBe(true);
    expect(overlayHost.hasAttribute('data-ps-hovered')).toBe(false);
    expect(cardEl.style.position).toBe('relative');

    // Disconnected card passed to syncPin is detached cleanly
    cardEl.remove();
    mgr.syncPin('p1', [cardEl]);
    expect(cardEl.querySelector('[data-ps-overlay]')).toBeNull();

    mgr.destroy();
  });
});

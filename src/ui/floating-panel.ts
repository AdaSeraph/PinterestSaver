import { DELIVERY_I18N_KEYS, FORMAT_I18N_KEYS, type I18nController } from '../core/i18n';
import type { AppConfig, DeliveryMode, OutputFormat, PageContext } from '../core/types';
import type { QueueSnapshot } from '../media/queue-manager';
import type { QueueViewController } from './queue-view';
import type { SettingsViewController } from './settings-view';
import { createEl } from './shadow-host';

export type PanelTabId = 'actions' | 'queue' | 'settings';

export interface FloatingPanelOptions {
  shadowRoot: ShadowRoot;
  doc: Document;
  i18n: I18nController;
  getConfig: () => AppConfig;
  queueView: QueueViewController;
  settingsView: SettingsViewController;
  onUpdateConfig: (patch: Partial<AppConfig>) => void;
  onToggleBatchMode: () => void;
  onSelectAll: () => void;
  onInvertSelect: () => void;
  onClearSelect: () => void;
  onDownloadSelected: () => void;
  onDownloadLoaded: () => void;
  onOpenStateChange?: (open: boolean) => void;
}

export interface FloatingPanelController {
  element: HTMLDivElement;
  isOpen(): boolean;
  setOpen(open: boolean): void;
  toggle(): void;
  setActiveTab(tab: PanelTabId): void;
  syncConfig(config: AppConfig): void;
  syncBatchState(
    selectedCount: number,
    loadedCount: number,
    batchMode: boolean,
    pageContext: PageContext,
  ): void;
  syncQueueBadge(snapshot: QueueSnapshot): void;
  destroy(): void;
}

const FORMAT_OPTIONS: readonly OutputFormat[] = ['original', 'png', 'jpg'] as const;
const DELIVERY_OPTIONS: readonly DeliveryMode[] = ['sequential', 'zip'] as const;
const TAB_ORDER: readonly PanelTabId[] = ['actions', 'queue', 'settings'] as const;

export function createFloatingPanel(options: FloatingPanelOptions): FloatingPanelController {
  const {
    shadowRoot,
    doc,
    i18n,
    getConfig,
    queueView,
    settingsView,
    onUpdateConfig,
    onToggleBatchMode,
    onSelectAll,
    onInvertSelect,
    onClearSelect,
    onDownloadSelected,
    onDownloadLoaded,
    onOpenStateChange,
  } = options;

  let open = false;
  let activeTab: PanelTabId = 'actions';
  let lastSelected = 0;
  let lastLoaded = 0;
  let lastBatchMode = false;
  let lastPageKind: PageContext['kind'] = 'unknown';

  const anchor = createEl(doc, 'div', 'ps-panel-anchor');

  // --- Drawer ---
  const drawer = createEl(doc, 'section', 'ps-drawer');
  drawer.id = 'ps-drawer';
  drawer.setAttribute('role', 'region');
  drawer.setAttribute('aria-label', 'PinterestSaver');
  drawer.hidden = true;

  const header = createEl(doc, 'div', 'ps-drawer-header');
  const brand = createEl(doc, 'div', 'ps-brand');
  brand.appendChild(createEl(doc, 'span', 'ps-brand-dot'));
  const brandText = createEl(doc, 'span', undefined, i18n.t('app.name'));
  brand.appendChild(brandText);

  const collapseBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  collapseBtn.type = 'button';
  collapseBtn.addEventListener('click', () => setOpen(false));
  header.appendChild(brand);
  header.appendChild(collapseBtn);

  // --- Tabs ---
  const tablist = createEl(doc, 'div', 'ps-tablist');
  tablist.setAttribute('role', 'tablist');

  const tabButtons: Record<PanelTabId, HTMLButtonElement> = {
    actions: createEl(doc, 'button', 'ps-tab'),
    queue: createEl(doc, 'button', 'ps-tab'),
    settings: createEl(doc, 'button', 'ps-tab'),
  };

  const tabPanels: Record<PanelTabId, HTMLDivElement> = {
    actions: createEl(doc, 'div', 'ps-tabpanel'),
    queue: createEl(doc, 'div', 'ps-tabpanel'),
    settings: createEl(doc, 'div', 'ps-tabpanel'),
  };

  for (const tabId of TAB_ORDER) {
    const btn = tabButtons[tabId];
    const panel = tabPanels[tabId];
    btn.type = 'button';
    btn.id = `ps-tab-${tabId}`;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('data-ps-tab', tabId);
    btn.setAttribute('aria-controls', `ps-panel-${tabId}`);
    btn.addEventListener('click', () => setActiveTab(tabId));
    btn.addEventListener('keydown', (event) => {
      const idx = TAB_ORDER.indexOf(tabId);
      let nextIdx = -1;
      if (event.key === 'ArrowRight') {
        nextIdx = (idx + 1) % TAB_ORDER.length;
      } else if (event.key === 'ArrowLeft') {
        nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
      } else if (event.key === 'Home') {
        nextIdx = 0;
      } else if (event.key === 'End') {
        nextIdx = TAB_ORDER.length - 1;
      }
      if (nextIdx >= 0) {
        event.preventDefault();
        const nextTab = TAB_ORDER[nextIdx] ?? 'actions';
        setActiveTab(nextTab);
        try {
          tabButtons[nextTab].focus();
        } catch {
          // Ignore focus errors in DOM stubs.
        }
      }
    });
    tablist.appendChild(btn);

    panel.id = `ps-panel-${tabId}`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `ps-tab-${tabId}`);
  }

  // --- Actions Panel ---
  const formatSection = createEl(doc, 'div', 'ps-section');
  const formatTitle = createEl(doc, 'p', 'ps-section-title');
  const formatGroup = createEl(doc, 'div', 'ps-radio-group');
  formatGroup.setAttribute('role', 'radiogroup');
  // STRICTLY 3 OutputFormat options: original, png, jpg
  const formatBtns: Record<OutputFormat, HTMLButtonElement> = {} as Record<
    OutputFormat,
    HTMLButtonElement
  >;
  for (const fmt of FORMAT_OPTIONS) {
    const btn = createEl(doc, 'button', 'ps-radio-option');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('data-ps-format', fmt);
    btn.addEventListener('click', () => {
      onUpdateConfig({ outputFormat: fmt });
    });
    formatBtns[fmt] = btn;
    formatGroup.appendChild(btn);
  }
  const formatHint = createEl(doc, 'p', 'ps-hint');
  formatSection.appendChild(formatTitle);
  formatSection.appendChild(formatGroup);
  formatSection.appendChild(formatHint);

  const deliverySection = createEl(doc, 'div', 'ps-section');
  const deliveryTitle = createEl(doc, 'p', 'ps-section-title');
  const deliveryGroup = createEl(doc, 'div', 'ps-radio-group');
  deliveryGroup.setAttribute('role', 'radiogroup');
  const deliveryBtns: Record<DeliveryMode, HTMLButtonElement> = {} as Record<
    DeliveryMode,
    HTMLButtonElement
  >;
  for (const mode of DELIVERY_OPTIONS) {
    const btn = createEl(doc, 'button', 'ps-radio-option');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('data-ps-delivery', mode);
    btn.addEventListener('click', () => {
      onUpdateConfig({ deliveryMode: mode });
    });
    deliveryBtns[mode] = btn;
    deliveryGroup.appendChild(btn);
  }
  const deliveryHint = createEl(doc, 'p', 'ps-hint');
  deliverySection.appendChild(deliveryTitle);
  deliverySection.appendChild(deliveryGroup);
  deliverySection.appendChild(deliveryHint);

  const skipLabel = createEl(doc, 'label', 'ps-switch-row');
  const skipText = createEl(doc, 'span');
  const skipToggle = doc.createElement('input');
  skipToggle.type = 'checkbox';
  skipToggle.setAttribute('data-ps-action', 'toggle-skip-saved');
  skipToggle.addEventListener('change', () => {
    onUpdateConfig({ skipSaved: skipToggle.checked });
  });
  skipLabel.appendChild(skipText);
  skipLabel.appendChild(skipToggle);

  const batchSection = createEl(doc, 'div', 'ps-section');
  const countsText = createEl(doc, 'p', 'ps-count-text');
  const moreIdeasBanner = createEl(doc, 'p', 'ps-banner ps-banner-info');
  moreIdeasBanner.setAttribute('role', 'note');
  moreIdeasBanner.hidden = true;

  const selRow = createEl(doc, 'div', 'ps-row');
  const batchModeBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  batchModeBtn.type = 'button';
  batchModeBtn.setAttribute('data-ps-action', 'toggle-batch-select');
  batchModeBtn.addEventListener('click', () => onToggleBatchMode());

  const selectAllBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  selectAllBtn.type = 'button';
  selectAllBtn.setAttribute('data-ps-action', 'select-all');
  selectAllBtn.addEventListener('click', () => onSelectAll());

  const invertBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  invertBtn.type = 'button';
  invertBtn.setAttribute('data-ps-action', 'invert-select');
  invertBtn.addEventListener('click', () => onInvertSelect());

  const clearSelBtn = createEl(doc, 'button', 'ps-btn ps-btn-sm');
  clearSelBtn.type = 'button';
  clearSelBtn.setAttribute('data-ps-action', 'clear-select');
  clearSelBtn.addEventListener('click', () => onClearSelect());

  selRow.appendChild(batchModeBtn);
  selRow.appendChild(selectAllBtn);
  selRow.appendChild(invertBtn);
  selRow.appendChild(clearSelBtn);

  const dlRow = createEl(doc, 'div', 'ps-row');
  const dlSelectedBtn = createEl(doc, 'button', 'ps-btn ps-btn-primary');
  dlSelectedBtn.type = 'button';
  dlSelectedBtn.setAttribute('data-ps-action', 'download-selected');
  dlSelectedBtn.addEventListener('click', () => onDownloadSelected());

  const dlLoadedBtn = createEl(doc, 'button', 'ps-btn');
  dlLoadedBtn.type = 'button';
  dlLoadedBtn.setAttribute('data-ps-action', 'download-loaded');
  dlLoadedBtn.addEventListener('click', () => onDownloadLoaded());

  dlRow.appendChild(dlSelectedBtn);
  dlRow.appendChild(dlLoadedBtn);

  batchSection.appendChild(countsText);
  batchSection.appendChild(moreIdeasBanner);
  batchSection.appendChild(selRow);
  batchSection.appendChild(dlRow);

  tabPanels.actions.appendChild(formatSection);
  tabPanels.actions.appendChild(deliverySection);
  tabPanels.actions.appendChild(skipLabel);
  tabPanels.actions.appendChild(batchSection);

  tabPanels.queue.appendChild(queueView.element);
  tabPanels.settings.appendChild(settingsView.element);

  drawer.appendChild(header);
  drawer.appendChild(tablist);
  drawer.appendChild(tabPanels.actions);
  drawer.appendChild(tabPanels.queue);
  drawer.appendChild(tabPanels.settings);

  // --- Floating Toggle Ball ---
  const ball = createEl(doc, 'button', 'ps-ball');
  ball.type = 'button';
  ball.setAttribute('data-ps-action', 'toggle-panel');
  ball.setAttribute('aria-controls', 'ps-drawer');
  ball.setAttribute('aria-expanded', 'false');
  ball.appendChild(doc.createTextNode('PS'));

  const ballBadge = createEl(doc, 'span', 'ps-ball-badge');
  ballBadge.hidden = true;
  ball.appendChild(ballBadge);

  ball.addEventListener('click', () => setOpen(!open));

  anchor.appendChild(drawer);
  anchor.appendChild(ball);
  shadowRoot.appendChild(anchor);

  const setActiveTab = (tab: PanelTabId): void => {
    activeTab = tab;
    for (const id of TAB_ORDER) {
      const selected = id === tab;
      tabButtons[id].setAttribute('aria-selected', selected ? 'true' : 'false');
      tabButtons[id].setAttribute('tabindex', selected ? '0' : '-1');
      tabPanels[id].hidden = !selected;
    }
  };

  const renderStaticTexts = (): void => {
    brandText.textContent = i18n.t('app.name');
    collapseBtn.textContent = i18n.t('panel.collapse');
    tablist.setAttribute('aria-label', i18n.t('panel.tabsAria'));

    tabButtons.actions.textContent = i18n.t('tab.actions');
    tabButtons.queue.textContent = i18n.t('tab.queue');
    tabButtons.settings.textContent = i18n.t('tab.settings');

    formatTitle.textContent = i18n.t('format.label');
    formatGroup.setAttribute('aria-label', i18n.t('format.label'));
    for (const fmt of FORMAT_OPTIONS) {
      formatBtns[fmt].textContent = i18n.t(FORMAT_I18N_KEYS[fmt]);
    }
    formatHint.textContent = i18n.t('format.hint');

    deliveryTitle.textContent = i18n.t('delivery.label');
    deliveryGroup.setAttribute('aria-label', i18n.t('delivery.label'));
    for (const mode of DELIVERY_OPTIONS) {
      deliveryBtns[mode].textContent = i18n.t(DELIVERY_I18N_KEYS[mode]);
    }
    deliveryHint.textContent = i18n.t('delivery.zipHint');

    skipText.textContent = i18n.t('batch.skipSaved');
    selectAllBtn.textContent = i18n.t('batch.selectAll');
    invertBtn.textContent = i18n.t('batch.invertSelect');
    clearSelBtn.textContent = i18n.t('batch.clearSelect');
    moreIdeasBanner.textContent = i18n.t('batch.moreIdeasExcluded');

    ball.setAttribute('aria-label', i18n.t(open ? 'panel.toggleClose' : 'panel.toggleOpen'));
    ball.setAttribute('aria-expanded', open ? 'true' : 'false');

    syncConfig(getConfig());
    renderBatchState();
  };

  const syncConfig = (config: AppConfig): void => {
    for (const fmt of FORMAT_OPTIONS) {
      formatBtns[fmt].setAttribute('aria-checked', config.outputFormat === fmt ? 'true' : 'false');
    }
    for (const mode of DELIVERY_OPTIONS) {
      deliveryBtns[mode].setAttribute(
        'aria-checked',
        config.deliveryMode === mode ? 'true' : 'false',
      );
    }
    skipToggle.checked = config.skipSaved;
    skipToggle.setAttribute('aria-checked', config.skipSaved ? 'true' : 'false');
  };

  const renderBatchState = (): void => {
    countsText.textContent = i18n.t('batch.counts', {
      selected: lastSelected,
      loaded: lastLoaded,
    });
    moreIdeasBanner.hidden = lastPageKind !== 'board';
    batchModeBtn.textContent = i18n.t(lastBatchMode ? 'batch.selectModeOff' : 'batch.selectMode');
    batchModeBtn.setAttribute('aria-pressed', lastBatchMode ? 'true' : 'false');
    batchModeBtn.className = lastBatchMode ? 'ps-btn ps-btn-sm ps-btn-active' : 'ps-btn ps-btn-sm';

    dlSelectedBtn.textContent = i18n.t('batch.downloadSelected', { count: lastSelected });
    dlSelectedBtn.disabled = lastSelected === 0;
    dlLoadedBtn.textContent = i18n.t('batch.downloadLoaded', { count: lastLoaded });
    dlLoadedBtn.disabled = lastLoaded === 0;
  };

  const syncQueueBadge = (snapshot: QueueSnapshot): void => {
    const { counts } = snapshot;
    if (counts.total <= 0) {
      ballBadge.hidden = true;
      ballBadge.textContent = '';
      ballBadge.removeAttribute('data-state');
      return;
    }
    ballBadge.hidden = false;
    ballBadge.textContent =
      counts.active > 0 ? `${counts.done}/${counts.total}` : String(counts.total);
    if (counts.failed > 0 || counts.hlsOnly > 0) {
      ballBadge.setAttribute('data-state', 'error');
    } else {
      ballBadge.removeAttribute('data-state');
    }
    ballBadge.setAttribute(
      'aria-label',
      i18n.t('panel.badgeAria', {
        active: counts.active,
        done: counts.done,
        total: counts.total,
      }),
    );
  };

  const setOpen = (next: boolean): void => {
    if (open === next) {
      return;
    }
    open = next;
    drawer.hidden = !open;
    ball.setAttribute('aria-expanded', open ? 'true' : 'false');
    ball.setAttribute('aria-label', i18n.t(open ? 'panel.toggleClose' : 'panel.toggleOpen'));
    if (!open) {
      settingsView.closeConfirmModal();
      try {
        ball.focus();
      } catch {
        // Ignore focus errors in DOM stubs.
      }
    }
    onOpenStateChange?.(open);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) {
      return;
    }
    if (settingsView.isConfirmOpen()) {
      event.preventDefault();
      event.stopPropagation();
      settingsView.closeConfirmModal();
      return;
    }
    if (open) {
      event.preventDefault();
      setOpen(false);
    }
  };
  doc.addEventListener('keydown', onKeyDown, true);

  setActiveTab(activeTab);
  renderStaticTexts();

  const unsubI18n = i18n.subscribe(() => renderStaticTexts());

  return {
    element: anchor,
    isOpen: () => open,
    setOpen,
    toggle: () => setOpen(!open),
    setActiveTab,
    syncConfig,
    syncBatchState(selectedCount, loadedCount, batchMode, pageContext) {
      lastSelected = selectedCount;
      lastLoaded = loadedCount;
      lastBatchMode = batchMode;
      lastPageKind = pageContext.kind;
      renderBatchState();
    },
    syncQueueBadge,
    destroy(): void {
      unsubI18n();
      doc.removeEventListener('keydown', onKeyDown, true);
      anchor.remove();
    },
  };
}

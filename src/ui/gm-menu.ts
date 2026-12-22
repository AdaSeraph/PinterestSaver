import { DELIVERY_I18N_KEYS, FORMAT_I18N_KEYS, type I18nController } from '../core/i18n';
import type { AppConfig, DeliveryMode, Locale, OutputFormat } from '../core/types';

export type GmMenuCommandId = number | string;

export interface GmMenuApi {
  registerMenuCommand(name: string, onClick: () => void): GmMenuCommandId;
  unregisterMenuCommand?: (menuCommandId: GmMenuCommandId) => void;
}

export interface GmMenuCallbacks {
  onTogglePanel(): void;
  onCycleFormat(next: OutputFormat): void;
  onToggleDelivery(next: DeliveryMode): void;
  onToggleSkipSaved(next: boolean): void;
  onDownloadLoaded(): void;
  onToggleLanguage(next: Locale): void;
}

export interface GmMenuOptions {
  autoSyncOnLocaleChange?: boolean;
}

export interface GmMenuController {
  sync(config: AppConfig, panelOpen: boolean): void;
  getRegisteredIds(): readonly GmMenuCommandId[];
  destroy(): void;
}

const FORMAT_CYCLE: readonly OutputFormat[] = ['original', 'png', 'jpg'] as const;

export function nextOutputFormat(current: OutputFormat): OutputFormat {
  const idx = FORMAT_CYCLE.indexOf(current);
  const nextIdx = idx >= 0 ? (idx + 1) % FORMAT_CYCLE.length : 0;
  return FORMAT_CYCLE[nextIdx] ?? 'original';
}

export function createDefaultGmMenuApi(): GmMenuApi | null {
  if (typeof GM_registerMenuCommand !== 'function') {
    return null;
  }
  return {
    registerMenuCommand: (name: string, onClick: () => void): GmMenuCommandId =>
      GM_registerMenuCommand(name, onClick),
    ...(typeof GM_unregisterMenuCommand === 'function'
      ? {
          unregisterMenuCommand: (menuCommandId: GmMenuCommandId): void => {
            GM_unregisterMenuCommand(menuCommandId as number);
          },
        }
      : {}),
  };
}

export function createGmMenuController(
  api: GmMenuApi | null,
  i18n: I18nController,
  callbacks: GmMenuCallbacks,
  options?: GmMenuOptions,
): GmMenuController {
  const autoSyncOnLocaleChange = options?.autoSyncOnLocaleChange ?? true;
  let registeredIds: GmMenuCommandId[] = [];
  let lastConfig: AppConfig | null = null;
  let lastPanelOpen = false;
  let destroyed = false;

  const unregisterAll = (): void => {
    const unregister = api?.unregisterMenuCommand;
    if (typeof unregister === 'function') {
      for (const id of registeredIds) {
        try {
          unregister(id);
        } catch {
          // Ignore environments rejecting stale/unsupported menu command unregistration.
        }
      }
    }
    registeredIds = [];
  };

  const sync = (config: AppConfig, panelOpen: boolean): void => {
    lastConfig = config;
    lastPanelOpen = panelOpen;
    if (destroyed || !api) {
      return;
    }

    unregisterAll();

    const formatLabel = i18n.t(FORMAT_I18N_KEYS[config.outputFormat]);
    const deliveryLabel = i18n.t(DELIVERY_I18N_KEYS[config.deliveryMode]);
    const skipState = i18n.t(config.skipSaved ? 'menu.on' : 'menu.off');
    const panelState = panelOpen ? i18n.t('panel.collapse') : i18n.t('menu.openPanel');
    const panelCaption = panelOpen ? `${i18n.t('app.name')} — ${panelState}` : panelState;

    const entries: Array<[string, () => void]> = [
      [panelCaption, () => callbacks.onTogglePanel()],
      [
        i18n.t('menu.format', { value: formatLabel }),
        () => callbacks.onCycleFormat(nextOutputFormat(config.outputFormat)),
      ],
      [
        i18n.t('menu.delivery', { value: deliveryLabel }),
        () => callbacks.onToggleDelivery(config.deliveryMode === 'zip' ? 'sequential' : 'zip'),
      ],
      [
        i18n.t('menu.skipSaved', { state: skipState }),
        () => callbacks.onToggleSkipSaved(!config.skipSaved),
      ],
      [i18n.t('menu.downloadLoaded'), () => callbacks.onDownloadLoaded()],
      [
        i18n.t('menu.language'),
        () => callbacks.onToggleLanguage(i18n.getLocale() === 'en' ? 'zh-CN' : 'en'),
      ],
    ];

    const nextIds: GmMenuCommandId[] = [];
    for (const [caption, handler] of entries) {
      try {
        const id = api.registerMenuCommand(caption, handler);
        if (typeof id === 'number' || typeof id === 'string') {
          nextIds.push(id);
        }
      } catch {
        // Isolate individual menu command registration errors.
      }
    }
    registeredIds = nextIds;
  };

  const unsubI18n = autoSyncOnLocaleChange
    ? i18n.subscribe(() => {
        if (lastConfig && !destroyed) {
          sync(lastConfig, lastPanelOpen);
        }
      })
    : () => {
        // Caller explicitly coordinates sync() after locale changes.
      };

  return {
    sync,
    getRegisteredIds(): readonly GmMenuCommandId[] {
      return [...registeredIds];
    },
    destroy(): void {
      if (destroyed) {
        return;
      }
      destroyed = true;
      unsubI18n();
      unregisterAll();
    },
  };
}

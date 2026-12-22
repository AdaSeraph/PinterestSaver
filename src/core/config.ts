import type { AppConfig, DeliveryMode, Locale, OutputFormat, StorageAdapter } from './types';

export const CURRENT_CONFIG_SCHEMA_VERSION = 1 as const;
export const CONFIG_STORAGE_KEY = 'pinterest_saver_config';

export const DEFAULT_CONFIG: Readonly<AppConfig> = Object.freeze({
  schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
  outputFormat: 'original',
  deliveryMode: 'sequential',
  skipSaved: true,
  filenameTemplate: '{board}_{title}_{pinId}',
  language: 'zh-CN',
  hotkeyEnabled: true,
  hotkey: 's',
  fetchConcurrency: 2,
  saveDelayMs: 200,
  jpegBackgroundHex: '#FFFFFF',
  zipMemoryWarnBytes: 500 * 1024 * 1024,
});

const VALID_FORMATS: ReadonlySet<string> = new Set<OutputFormat>(['original', 'png', 'jpg']);
const VALID_DELIVERY_MODES: ReadonlySet<string> = new Set<DeliveryMode>(['sequential', 'zip']);
const VALID_LOCALES: ReadonlySet<string> = new Set<Locale>(['zh-CN', 'en']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PRINTABLE_ASCII_CHAR_RE = /^[\x21-\x7e]$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseIfJsonString(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Schema migration hook. Future versions can add explicit version transitions here.
 * Unknown/missing/future schemaVersion values retain valid known fields defensively
 * and are stamped with CURRENT_CONFIG_SCHEMA_VERSION.
 */
function migrateConfigObject(obj: Record<string, unknown>): Record<string, unknown> {
  const version = obj.schemaVersion;
  if (version === CURRENT_CONFIG_SCHEMA_VERSION) {
    return obj;
  }
  return { ...obj, schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION };
}

function normalizeHotkey(value: unknown): string {
  if (typeof value !== 'string') {
    return DEFAULT_CONFIG.hotkey;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length !== 1 || !PRINTABLE_ASCII_CHAR_RE.test(normalized)) {
    return DEFAULT_CONFIG.hotkey;
  }
  return normalized;
}

function normalizeConcurrency(value: unknown): 1 | 2 | 3 {
  if (value === 1 || value === 2 || value === 3) {
    return value;
  }
  return DEFAULT_CONFIG.fetchConcurrency;
}

function normalizeSaveDelayMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CONFIG.saveDelayMs;
  }
  return Math.min(10_000, Math.max(0, Math.round(value)));
}

function normalizeHexColor(value: unknown): string {
  if (typeof value !== 'string') {
    return DEFAULT_CONFIG.jpegBackgroundHex;
  }
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) {
    return DEFAULT_CONFIG.jpegBackgroundHex;
  }
  return trimmed.toUpperCase();
}

function normalizeZipWarnBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_CONFIG.zipMemoryWarnBytes;
  }
  return Math.max(1, Math.round(value));
}

export function validateConfig(raw: unknown): AppConfig {
  const parsed = parseIfJsonString(raw);
  if (!isPlainObject(parsed)) {
    return { ...DEFAULT_CONFIG };
  }

  const migrated = migrateConfigObject(parsed);

  const outputFormat: OutputFormat =
    typeof migrated.outputFormat === 'string' && VALID_FORMATS.has(migrated.outputFormat)
      ? (migrated.outputFormat as OutputFormat)
      : DEFAULT_CONFIG.outputFormat;

  const deliveryMode: DeliveryMode =
    typeof migrated.deliveryMode === 'string' && VALID_DELIVERY_MODES.has(migrated.deliveryMode)
      ? (migrated.deliveryMode as DeliveryMode)
      : DEFAULT_CONFIG.deliveryMode;

  const language: Locale =
    typeof migrated.language === 'string' && VALID_LOCALES.has(migrated.language)
      ? (migrated.language as Locale)
      : DEFAULT_CONFIG.language;

  const filenameTemplate =
    typeof migrated.filenameTemplate === 'string' && migrated.filenameTemplate.trim().length > 0
      ? migrated.filenameTemplate.trim()
      : DEFAULT_CONFIG.filenameTemplate;

  return {
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    outputFormat,
    deliveryMode,
    skipSaved:
      typeof migrated.skipSaved === 'boolean' ? migrated.skipSaved : DEFAULT_CONFIG.skipSaved,
    filenameTemplate,
    language,
    hotkeyEnabled:
      typeof migrated.hotkeyEnabled === 'boolean'
        ? migrated.hotkeyEnabled
        : DEFAULT_CONFIG.hotkeyEnabled,
    hotkey: normalizeHotkey(migrated.hotkey),
    fetchConcurrency: normalizeConcurrency(migrated.fetchConcurrency),
    saveDelayMs: normalizeSaveDelayMs(migrated.saveDelayMs),
    jpegBackgroundHex: normalizeHexColor(migrated.jpegBackgroundHex),
    zipMemoryWarnBytes: normalizeZipWarnBytes(migrated.zipMemoryWarnBytes),
  };
}

export function loadConfig(storage: StorageAdapter): AppConfig {
  try {
    return validateConfig(storage.get<unknown>(CONFIG_STORAGE_KEY, null));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(
  storage: StorageAdapter,
  patchOrFull: Partial<AppConfig> | AppConfig,
): AppConfig {
  const current = loadConfig(storage);
  const merged = isPlainObject(patchOrFull) ? { ...current, ...patchOrFull } : current;
  const validated = validateConfig(merged);
  storage.set(CONFIG_STORAGE_KEY, validated);
  return validated;
}

import type { PinType, SavedPinRecord, SavedStatus, StorageAdapter } from './types';

export const DEFAULT_DEDUP_STORAGE_KEY = 'pinterest_saver_dedup_v1';
export const DEDUP_SCHEMA_VERSION = 1;

export type ImportErrorCode =
  | 'INVALID_JSON'
  | 'INVALID_ROOT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'INVALID_RECORDS'
  | 'FORBIDDEN_KEY'
  | 'INVALID_RECORD'
  | 'INVALID_MODE';

export interface ImportResult {
  ok: boolean;
  imported: number;
  skipped: number;
  total: number;
  error?: ImportErrorCode;
}

export interface DedupStore {
  getStatus(pinId: string): SavedStatus;
  getRecord(pinId: string): SavedPinRecord | undefined;
  markMediaSaved(
    pinId: string,
    totalMedia: number,
    mediaKey: string,
    pinType?: PinType,
  ): SavedPinRecord;
  markPinComplete(
    pinId: string,
    totalMedia: number,
    mediaKeys: string[],
    pinType?: PinType,
  ): SavedPinRecord;
  getCount(): number;
  clear(): void;
  exportJson(): string;
  importJson(raw: string, mode: 'merge' | 'replace'): ImportResult;
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_PIN_TYPES: ReadonlySet<string> = new Set<PinType>([
  'image',
  'gif',
  'video',
  'carousel',
  'story',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneRecord(rec: SavedPinRecord): SavedPinRecord {
  const cloned: SavedPinRecord = {
    pinId: rec.pinId,
    savedAt: rec.savedAt,
    totalMedia: rec.totalMedia,
    savedMediaKeys: [...rec.savedMediaKeys],
  };
  if (rec.pinType !== undefined) {
    cloned.pinType = rec.pinType;
  }
  return cloned;
}

function toNullProtoRecordObject(map: Map<string, SavedPinRecord>): Record<string, SavedPinRecord> {
  const out = Object.create(null) as Record<string, SavedPinRecord>;
  for (const [key, rec] of map.entries()) {
    out[key] = cloneRecord(rec);
  }
  return out;
}

function normalizeTotalMedia(totalMedia: number): number {
  return Number.isSafeInteger(totalMedia) && totalMedia >= 1 ? totalMedia : 1;
}

function validateRecord(key: string, value: unknown): SavedPinRecord | null {
  if (!key || key.trim().length === 0 || FORBIDDEN_KEYS.has(key) || !isPlainObject(value)) {
    return null;
  }
  if (typeof value.pinId !== 'string' || value.pinId !== key) {
    return null;
  }
  if (
    typeof value.savedAt !== 'number' ||
    !Number.isSafeInteger(value.savedAt) ||
    value.savedAt < 0
  ) {
    return null;
  }
  if (
    typeof value.totalMedia !== 'number' ||
    !Number.isSafeInteger(value.totalMedia) ||
    value.totalMedia < 1
  ) {
    return null;
  }
  if (!Array.isArray(value.savedMediaKeys)) {
    return null;
  }

  const dedupKeys = new Set<string>();
  for (const item of value.savedMediaKeys) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return null;
    }
    dedupKeys.add(item);
  }

  let pinType: PinType | undefined;
  if (value.pinType !== undefined) {
    if (typeof value.pinType !== 'string' || !VALID_PIN_TYPES.has(value.pinType)) {
      return null;
    }
    pinType = value.pinType as PinType;
  }

  const rec: SavedPinRecord = {
    pinId: key,
    savedAt: value.savedAt,
    totalMedia: value.totalMedia,
    savedMediaKeys: [...dedupKeys],
  };
  if (pinType !== undefined) {
    rec.pinType = pinType;
  }
  return rec;
}

function mergeTwoRecords(existing: SavedPinRecord, incoming: SavedPinRecord): SavedPinRecord {
  const keys = new Set<string>(existing.savedMediaKeys);
  for (const k of incoming.savedMediaKeys) {
    keys.add(k);
  }
  const merged: SavedPinRecord = {
    pinId: existing.pinId,
    savedAt: Math.max(existing.savedAt, incoming.savedAt),
    totalMedia: Math.max(existing.totalMedia, incoming.totalMedia),
    savedMediaKeys: [...keys],
  };
  const nextType = incoming.pinType ?? existing.pinType;
  if (nextType !== undefined) {
    merged.pinType = nextType;
  }
  return merged;
}

export function createDedupStore(
  storage: StorageAdapter,
  storageKey: string = DEFAULT_DEDUP_STORAGE_KEY,
): DedupStore {
  const records = new Map<string, SavedPinRecord>();

  const loadFromStorage = (): void => {
    let raw: unknown;
    try {
      raw = storage.get<unknown>(storageKey, null);
    } catch {
      return;
    }
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw) as unknown;
      } catch {
        return;
      }
    }
    if (!isPlainObject(raw) || raw.schemaVersion !== DEDUP_SCHEMA_VERSION) {
      return;
    }
    if (!isPlainObject(raw.records)) {
      return;
    }
    for (const key of Object.getOwnPropertyNames(raw.records)) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      const validated = validateRecord(key, raw.records[key]);
      if (validated) {
        records.set(key, validated);
      }
    }
  };

  const persist = (): void => {
    storage.set(storageKey, {
      schemaVersion: DEDUP_SCHEMA_VERSION,
      records: toNullProtoRecordObject(records),
    });
  };

  loadFromStorage();

  return {
    getStatus(pinId: string): SavedStatus {
      const rec = records.get(pinId);
      if (!rec || rec.savedMediaKeys.length === 0) {
        return 'none';
      }
      if (rec.totalMedia > 0 && rec.savedMediaKeys.length >= rec.totalMedia) {
        return 'complete';
      }
      return 'partial';
    },

    getRecord(pinId: string): SavedPinRecord | undefined {
      const rec = records.get(pinId);
      return rec ? cloneRecord(rec) : undefined;
    },

    markMediaSaved(
      pinId: string,
      totalMedia: number,
      mediaKey: string,
      pinType?: PinType,
    ): SavedPinRecord {
      if (
        typeof pinId !== 'string' ||
        pinId.trim().length === 0 ||
        typeof mediaKey !== 'string' ||
        mediaKey.trim().length === 0
      ) {
        throw new Error('pinId and mediaKey must be non-empty strings');
      }
      if (FORBIDDEN_KEYS.has(pinId)) {
        throw new TypeError(`Forbidden pinId key: ${pinId}`);
      }
      const safeTotal = normalizeTotalMedia(totalMedia);
      const existing = records.get(pinId);
      const keys = new Set<string>(existing?.savedMediaKeys ?? []);
      keys.add(mediaKey);

      const next: SavedPinRecord = {
        pinId,
        savedAt: Date.now(),
        totalMedia: Math.max(existing?.totalMedia ?? 0, safeTotal),
        savedMediaKeys: [...keys],
      };
      const resolvedType = pinType ?? existing?.pinType;
      if (resolvedType !== undefined) {
        next.pinType = resolvedType;
      }

      const prev = records.get(pinId);
      records.set(pinId, next);
      try {
        persist();
      } catch (err) {
        if (prev) {
          records.set(pinId, prev);
        } else {
          records.delete(pinId);
        }
        throw err;
      }
      return cloneRecord(next);
    },

    markPinComplete(
      pinId: string,
      totalMedia: number,
      mediaKeys: string[],
      pinType?: PinType,
    ): SavedPinRecord {
      if (typeof pinId !== 'string' || pinId.trim().length === 0) {
        throw new Error('pinId must be a non-empty string');
      }
      if (FORBIDDEN_KEYS.has(pinId)) {
        throw new TypeError(`Forbidden pinId key: ${pinId}`);
      }
      const safeTotal = normalizeTotalMedia(totalMedia);
      const validIncomingKeys = new Set<string>();
      for (const key of mediaKeys) {
        if (typeof key === 'string' && key.trim().length > 0) {
          validIncomingKeys.add(key);
        }
      }
      const existing = records.get(pinId);
      if (validIncomingKeys.size === 0) {
        if (existing) {
          return cloneRecord(existing);
        }
        throw new TypeError('mediaKeys must contain at least one non-empty key');
      }
      const keys = new Set<string>(existing?.savedMediaKeys ?? []);
      for (const key of validIncomingKeys) {
        keys.add(key);
      }

      const next: SavedPinRecord = {
        pinId,
        savedAt: Date.now(),
        totalMedia: Math.max(existing?.totalMedia ?? 0, safeTotal),
        savedMediaKeys: [...keys],
      };
      const resolvedType = pinType ?? existing?.pinType;
      if (resolvedType !== undefined) {
        next.pinType = resolvedType;
      }

      const prev = records.get(pinId);
      records.set(pinId, next);
      try {
        persist();
      } catch (err) {
        if (prev) {
          records.set(pinId, prev);
        } else {
          records.delete(pinId);
        }
        throw err;
      }
      return cloneRecord(next);
    },

    getCount(): number {
      return records.size;
    },

    clear(): void {
      const prevEntries = [...records.entries()];
      records.clear();
      try {
        storage.remove(storageKey);
      } catch (err) {
        for (const [key, rec] of prevEntries) {
          records.set(key, rec);
        }
        throw err;
      }
    },

    exportJson(): string {
      return JSON.stringify(
        {
          schemaVersion: DEDUP_SCHEMA_VERSION,
          records: toNullProtoRecordObject(records),
        },
        null,
        2,
      );
    },

    importJson(raw: string, mode: 'merge' | 'replace'): ImportResult {
      if (mode !== 'merge' && mode !== 'replace') {
        return { ok: false, imported: 0, skipped: 0, total: records.size, error: 'INVALID_MODE' };
      }
      if (typeof raw !== 'string') {
        return { ok: false, imported: 0, skipped: 0, total: records.size, error: 'INVALID_JSON' };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        return { ok: false, imported: 0, skipped: 0, total: records.size, error: 'INVALID_JSON' };
      }

      if (!isPlainObject(parsed)) {
        return { ok: false, imported: 0, skipped: 0, total: records.size, error: 'INVALID_ROOT' };
      }
      if (parsed.schemaVersion !== DEDUP_SCHEMA_VERSION) {
        return {
          ok: false,
          imported: 0,
          skipped: 0,
          total: records.size,
          error: 'UNSUPPORTED_SCHEMA_VERSION',
        };
      }
      if (!isPlainObject(parsed.records)) {
        return {
          ok: false,
          imported: 0,
          skipped: 0,
          total: records.size,
          error: 'INVALID_RECORDS',
        };
      }

      const staged = new Map<string, SavedPinRecord>();
      for (const key of Object.getOwnPropertyNames(parsed.records)) {
        if (FORBIDDEN_KEYS.has(key)) {
          return {
            ok: false,
            imported: 0,
            skipped: 0,
            total: records.size,
            error: 'FORBIDDEN_KEY',
          };
        }
        const validated = validateRecord(key, parsed.records[key]);
        if (!validated) {
          return {
            ok: false,
            imported: 0,
            skipped: 0,
            total: records.size,
            error: 'INVALID_RECORD',
          };
        }
        staged.set(key, validated);
      }

      const snapshot = new Map(records);
      let imported = 0;
      let skipped = 0;
      if (mode === 'replace') {
        records.clear();
        for (const [key, rec] of staged.entries()) {
          records.set(key, cloneRecord(rec));
          imported++;
        }
      } else {
        for (const [key, inc] of staged.entries()) {
          const cur = records.get(key);
          if (!cur) {
            records.set(key, cloneRecord(inc));
            imported++;
          } else {
            const merged = mergeTwoRecords(cur, inc);
            const changed =
              merged.savedMediaKeys.length !== cur.savedMediaKeys.length ||
              merged.totalMedia !== cur.totalMedia ||
              merged.savedAt !== cur.savedAt ||
              merged.pinType !== cur.pinType;
            if (changed) {
              records.set(key, merged);
              imported++;
            } else {
              skipped++;
            }
          }
        }
      }

      try {
        persist();
      } catch (err) {
        records.clear();
        for (const [key, rec] of snapshot.entries()) {
          records.set(key, rec);
        }
        throw err;
      }
      return { ok: true, imported, skipped, total: records.size };
    },
  };
}

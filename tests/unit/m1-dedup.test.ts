import { describe, expect, it } from 'vitest';
import { createDedupStore, DEFAULT_DEDUP_STORAGE_KEY } from '../../src/core/dedup';
import { createMemoryStorage } from '../../src/core/storage';

describe('dedup store', () => {
  it('handles prototype-named keys safely without polluting Object.prototype', () => {
    const store = createDedupStore(createMemoryStorage());
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(store.getStatus(key)).toBe('none');
      expect(store.getRecord(key)).toBeUndefined();
    }
    expect(store.getCount()).toBe(0);

    store.markMediaSaved('toString', 1, 'toString:0', 'image');
    store.markMediaSaved('hasOwnProperty', 1, 'hasOwnProperty:0', 'image');
    expect(store.getStatus('toString')).toBe('complete');
    expect(store.getStatus('hasOwnProperty')).toBe('complete');
    expect(typeof {}.toString).toBe('function');
    expect(typeof {}.hasOwnProperty).toBe('function');
  });

  it('tracks partial vs complete carousels truthfully and ignores duplicate mediaKeys', () => {
    const store = createDedupStore(createMemoryStorage());
    store.markMediaSaved('p1', 3, 'p1:0', 'carousel');
    store.markMediaSaved('p1', 3, 'p1:0', 'carousel');
    expect(store.getStatus('p1')).toBe('partial');
    expect(store.getRecord('p1')?.savedMediaKeys).toEqual(['p1:0']);

    store.markMediaSaved('p1', 3, 'p1:1', 'carousel');
    expect(store.getStatus('p1')).toBe('partial');
    store.markMediaSaved('p1', 3, 'p1:2', 'carousel');
    expect(store.getStatus('p1')).toBe('complete');

    store.markPinComplete('p2', 3, ['p2:0', 'p2:1'], 'story');
    expect(store.getStatus('p2')).toBe('partial');
    expect(store.getRecord('p2')?.savedMediaKeys).toEqual(['p2:0', 'p2:1']);
  });

  it('isolates internal state via defensive clones on getRecord', () => {
    const store = createDedupStore(createMemoryStorage());
    const rec = store.markMediaSaved('p1', 2, 'p1:0', 'carousel');
    rec.savedMediaKeys.push('mutated');
    rec.totalMedia = 999;

    const fetched = store.getRecord('p1');
    expect(fetched?.savedMediaKeys).toEqual(['p1:0']);
    expect(fetched?.totalMedia).toBe(2);
    fetched?.savedMediaKeys.push('also-mutated');
    expect(store.getRecord('p1')?.savedMediaKeys).toEqual(['p1:0']);
  });

  it('persists across re-instantiation, supports e1_ IDs, clear, and lossless export/import', () => {
    const storage = createMemoryStorage();
    const s1 = createDedupStore(storage);
    s1.markMediaSaved('e1_AbCdEf-_0123', 1, 'e1_AbCdEf-_0123:0', 'image');
    s1.markMediaSaved('12345', 3, '12345:0', 'carousel');
    s1.markMediaSaved('toString', 1, 'toString:0', 'gif');

    const exported = s1.exportJson();

    const s2 = createDedupStore(storage);
    expect(s2.getCount()).toBe(3);
    expect(s2.getStatus('e1_AbCdEf-_0123')).toBe('complete');
    expect(s2.getStatus('12345')).toBe('partial');
    expect(s2.getRecord('toString')?.pinType).toBe('gif');

    s2.clear();
    expect(s2.getCount()).toBe(0);
    expect(storage.get(DEFAULT_DEDUP_STORAGE_KEY, null)).toBeNull();

    const importRes = s2.importJson(exported, 'replace');
    expect(importRes).toEqual({ ok: true, imported: 3, skipped: 0, total: 3 });
    expect(s2.getStatus('e1_AbCdEf-_0123')).toBe('complete');
    expect(s2.getStatus('12345')).toBe('partial');
    expect(s2.getRecord('toString')?.pinType).toBe('gif');
  });

  it('merges partial records and replaces cleanly including empty records object', () => {
    const store = createDedupStore(createMemoryStorage());
    store.markMediaSaved('100', 3, '100:0', 'carousel');
    const existingSavedAt = store.getRecord('100')?.savedAt ?? 0;

    const incoming = JSON.stringify({
      schemaVersion: 1,
      records: {
        '100': {
          pinId: '100',
          savedAt: existingSavedAt + 1000,
          totalMedia: 3,
          savedMediaKeys: ['100:0', '100:1'],
          pinType: 'carousel',
        },
        '200': {
          pinId: '200',
          savedAt: 1000,
          totalMedia: 1,
          savedMediaKeys: ['200:0'],
        },
      },
    });

    const mergeRes = store.importJson(incoming, 'merge');
    expect(mergeRes).toEqual({ ok: true, imported: 2, skipped: 0, total: 2 });
    expect(store.getRecord('100')?.savedMediaKeys).toEqual(['100:0', '100:1']);
    expect(store.getRecord('100')?.savedAt).toBe(existingSavedAt + 1000);

    const noopMerge = store.importJson(incoming, 'merge');
    expect(noopMerge).toEqual({ ok: true, imported: 0, skipped: 2, total: 2 });

    const replaceEmpty = store.importJson('{"schemaVersion":1,"records":{}}', 'replace');
    expect(replaceEmpty).toEqual({ ok: true, imported: 0, skipped: 0, total: 0 });
    expect(store.getCount()).toBe(0);
  });

  it('rejects invalid JSON, schema versions, forbidden keys, and mixed valid/invalid batches atomically', () => {
    const storage = createMemoryStorage();
    const store = createDedupStore(storage);
    store.markMediaSaved('keep', 1, 'keep:0', 'image');
    const before = store.exportJson();

    const invalidPayloads: Array<[string, string]> = [
      ['{bad', 'INVALID_JSON'],
      ['null', 'INVALID_ROOT'],
      ['[]', 'INVALID_ROOT'],
      ['{"schemaVersion":2,"records":{}}', 'UNSUPPORTED_SCHEMA_VERSION'],
      ['{"schemaVersion":1,"records":[]}', 'INVALID_RECORDS'],
      ['{"schemaVersion":1,"records":{"__proto__":{"polluted":true}}}', 'FORBIDDEN_KEY'],
      ['{"schemaVersion":1,"records":{"constructor":{"pinId":"constructor"}}}', 'FORBIDDEN_KEY'],
      ['{"schemaVersion":1,"records":{"prototype":{"pinId":"prototype"}}}', 'FORBIDDEN_KEY'],
      [
        JSON.stringify({
          schemaVersion: 1,
          records: {
            good: { pinId: 'good', savedAt: 1, totalMedia: 1, savedMediaKeys: ['good:0'] },
            bad: { pinId: 'mismatch', savedAt: 1, totalMedia: 1, savedMediaKeys: ['bad:0'] },
          },
        }),
        'INVALID_RECORD',
      ],
      [
        JSON.stringify({
          schemaVersion: 1,
          records: {
            bad: { pinId: 'bad', savedAt: 1, totalMedia: 0, savedMediaKeys: [] },
          },
        }),
        'INVALID_RECORD',
      ],
      [
        JSON.stringify({
          schemaVersion: 1,
          records: {
            bad: { pinId: 'bad', savedAt: 1, totalMedia: 1, savedMediaKeys: ['k'], pinType: 'pdf' },
          },
        }),
        'INVALID_RECORD',
      ],
    ];

    for (const [payload, expectedError] of invalidPayloads) {
      const res = store.importJson(payload, 'replace');
      expect(res.ok, `expected failure for ${payload}`).toBe(false);
      expect(res.error).toBe(expectedError);
      expect(res.imported).toBe(0);
      expect(res.total).toBe(1);
      expect(store.exportJson()).toBe(before);
    }

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('recovers cleanly from corrupt storage data on startup', () => {
    const storage = createMemoryStorage();
    storage.set(DEFAULT_DEDUP_STORAGE_KEY, '{corrupt');
    const store1 = createDedupStore(storage);
    expect(store1.getCount()).toBe(0);

    storage.set(DEFAULT_DEDUP_STORAGE_KEY, {
      schemaVersion: 1,
      records: {
        valid: { pinId: 'valid', savedAt: 10, totalMedia: 1, savedMediaKeys: ['valid:0'] },
        bad: { pinId: 'wrong', savedAt: 10, totalMedia: 1, savedMediaKeys: [] },
      },
    });
    const store2 = createDedupStore(storage);
    expect(store2.getCount()).toBe(1);
    expect(store2.getStatus('valid')).toBe('complete');
  });

  it('rejects FORBIDDEN_KEYS in markMediaSaved/markPinComplete and prevents phantom 0-key records', () => {
    const store = createDedupStore(createMemoryStorage());
    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      expect(() => store.markMediaSaved(forbidden, 1, `${forbidden}:0`, 'image')).toThrow(
        TypeError,
      );
      expect(() => store.markPinComplete(forbidden, 1, [`${forbidden}:0`], 'image')).toThrow(
        TypeError,
      );
    }
    expect(store.getCount()).toBe(0);

    expect(() => store.markPinComplete('empty1', 2, [], 'carousel')).toThrow(TypeError);
    expect(() => store.markPinComplete('empty2', 2, ['', '   '], 'carousel')).toThrow(TypeError);
    expect(store.getCount()).toBe(0);
    expect(store.getStatus('empty1')).toBe('none');

    store.markMediaSaved('existing', 2, 'existing:0', 'carousel');
    const unchanged = store.markPinComplete('existing', 2, ['', '  '], 'carousel');
    expect(unchanged.savedMediaKeys).toEqual(['existing:0']);
    expect(store.getStatus('existing')).toBe('partial');
  });

  it('rejects whitespace-only pinId/mediaKey and rolls back importJson if storage.set throws', () => {
    const base = createMemoryStorage();
    let shouldThrow = false;
    const throwingStorage = {
      get: <T>(key: string, fallback: T): T => base.get(key, fallback),
      set: <T>(key: string, value: T): void => {
        if (shouldThrow) {
          throw new Error('quota exceeded');
        }
        base.set(key, value);
      },
      remove: (key: string): void => {
        base.remove(key);
      },
    };
    const store = createDedupStore(throwingStorage);

    expect(() => store.markMediaSaved('   ', 1, 'k:0', 'image')).toThrow();
    expect(() => store.markMediaSaved('p1', 1, '   ', 'image')).toThrow();
    expect(() => store.markPinComplete('   ', 1, ['k:0'], 'image')).toThrow();
    expect(store.getCount()).toBe(0);

    const badWsImport = JSON.stringify({
      schemaVersion: 1,
      records: {
        ws: { pinId: 'ws', savedAt: 1, totalMedia: 1, savedMediaKeys: ['   '] },
      },
    });
    expect(store.importJson(badWsImport, 'replace')).toEqual({
      ok: false,
      imported: 0,
      skipped: 0,
      total: 0,
      error: 'INVALID_RECORD',
    });

    store.markMediaSaved('orig', 2, 'orig:0', 'carousel');
    const before = store.exportJson();

    const replacement = JSON.stringify({
      schemaVersion: 1,
      records: {
        next: { pinId: 'next', savedAt: 2, totalMedia: 1, savedMediaKeys: ['next:0'] },
      },
    });
    shouldThrow = true;
    expect(() => store.importJson(replacement, 'replace')).toThrow('quota exceeded');
    expect(store.exportJson()).toBe(before);
    expect(store.getStatus('orig')).toBe('partial');
    expect(store.getStatus('next')).toBe('none');
  });

  it('rejects non-safe integer totalMedia/savedAt on import and rolls back markMediaSaved/markPinComplete if storage.set throws (G2-09)', () => {
    const base = createMemoryStorage();
    let shouldThrow = false;
    const store = createDedupStore({
      get: <T>(key: string, fallback: T): T => base.get(key, fallback),
      set: <T>(key: string, value: T): void => {
        if (shouldThrow) {
          throw new Error('disk full');
        }
        base.set(key, value);
      },
      remove: (key: string): void => base.remove(key),
    });

    for (const badRecord of [
      { pinId: 'big1', savedAt: 1, totalMedia: 1e308, savedMediaKeys: ['a'] },
      { pinId: 'big2', savedAt: 1e308, totalMedia: 1, savedMediaKeys: ['a'] },
    ]) {
      const payload = JSON.stringify({
        schemaVersion: 1,
        records: { [badRecord.pinId]: badRecord },
      });
      const res = store.importJson(payload, 'merge');
      expect(res.ok).toBe(false);
      expect(res.error).toBe('INVALID_RECORD');
      expect(store.getStatus(badRecord.pinId)).toBe('none');
    }

    store.markMediaSaved('p1', 2, 'slide:0', 'carousel');
    expect(store.getStatus('p1')).toBe('partial');

    shouldThrow = true;
    expect(() => store.markMediaSaved('p1', 2, 'slide:1', 'carousel')).toThrow('disk full');
    expect(store.getStatus('p1')).toBe('partial');
    expect(store.getRecord('p1')?.savedMediaKeys).toEqual(['slide:0']);

    expect(() => store.markPinComplete('p2', 1, ['main'], 'image')).toThrow('disk full');
    expect(store.getStatus('p2')).toBe('none');
    expect(store.getCount()).toBe(1);
  });

  it('normalizes non-safe integer totalMedia to 1 and rolls back clear() if storage.remove throws (C4-02)', () => {
    const base = createMemoryStorage();
    let throwRemove = false;
    const store = createDedupStore({
      get: <T>(key: string, fallback: T): T => base.get(key, fallback),
      set: <T>(key: string, value: T): void => base.set(key, value),
      remove: (key: string): void => {
        if (throwRemove) {
          throw new Error('remove failed');
        }
        base.remove(key);
      },
    });

    const rec = store.markMediaSaved('pin', 1e308, 'k1');
    expect(rec.totalMedia).toBe(1);
    expect(store.getStatus('pin')).toBe('complete');

    const reloaded = createDedupStore(base);
    expect(reloaded.getStatus('pin')).toBe('complete');

    throwRemove = true;
    expect(() => store.clear()).toThrow('remove failed');
    expect(store.getCount()).toBe(1);
    expect(store.getStatus('pin')).toBe('complete');
  });
});

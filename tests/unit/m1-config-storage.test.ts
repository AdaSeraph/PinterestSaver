import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  CONFIG_STORAGE_KEY,
  CURRENT_CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
  validateConfig,
} from '../../src/core/config';
import {
  createGmStorageAdapter,
  createLocalStorageAdapter,
  createMemoryStorage,
  type GmStorageApi,
  type LocalStorageLike,
} from '../../src/core/storage';
import { SaverError } from '../../src/core/types';

describe('SaverError', () => {
  it('preserves Error and SaverError prototypes, code, and details', () => {
    const cause = new TypeError('socket hang up');
    const err = new SaverError('ORIGINAL_NOT_FOUND', 'no original', {
      attempts: [{ url: 'https://i.pinimg.com/originals/a.jpg', status: 404, reason: 'HTTP 404' }],
      hlsUrl: 'https://v.pinimg.com/videos/mc/hls/test.m3u8',
      cause,
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(SaverError);
    expect(err.name).toBe('SaverError');
    expect(err.code).toBe('ORIGINAL_NOT_FOUND');
    expect(err.message).toBe('no original');
    expect(err.details?.attempts).toHaveLength(1);
    expect(err.details?.hlsUrl).toContain('.m3u8');
    expect(err.details?.cause).toBe(cause);
  });
});

describe('config', () => {
  it('exposes frozen DEFAULT_CONFIG matching project contract', () => {
    expect(Object.isFrozen(DEFAULT_CONFIG)).toBe(true);
    expect(DEFAULT_CONFIG).toEqual({
      schemaVersion: 1,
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
  });

  it('recovers fresh mutable defaults on corrupt or non-object inputs', () => {
    const inputs: unknown[] = [null, undefined, 42, true, [], '', '{broken json', 'null', '[]'];
    for (const input of inputs) {
      const cfg = validateConfig(input);
      expect(cfg).toEqual(DEFAULT_CONFIG);
      expect(cfg).not.toBe(DEFAULT_CONFIG);
      cfg.outputFormat = 'png';
      expect(DEFAULT_CONFIG.outputFormat).toBe('original');
    }
  });

  it('validates and clamps every field defensively', () => {
    expect(validateConfig({ outputFormat: 'webp' }).outputFormat).toBe('original');
    expect(validateConfig({ outputFormat: 'PNG' }).outputFormat).toBe('original');
    expect(validateConfig({ outputFormat: 'png' }).outputFormat).toBe('png');
    expect(validateConfig({ outputFormat: 'jpg' }).outputFormat).toBe('jpg');

    expect(validateConfig({ deliveryMode: 'ZIP' }).deliveryMode).toBe('sequential');
    expect(validateConfig({ deliveryMode: 'zip' }).deliveryMode).toBe('zip');

    expect(validateConfig({ skipSaved: 'false' }).skipSaved).toBe(true);
    expect(validateConfig({ skipSaved: false }).skipSaved).toBe(false);

    expect(validateConfig({ filenameTemplate: '   \n\t  ' }).filenameTemplate).toBe(
      DEFAULT_CONFIG.filenameTemplate,
    );
    expect(validateConfig({ filenameTemplate: '  {board}/{pinId}  ' }).filenameTemplate).toBe(
      '{board}/{pinId}',
    );

    expect(validateConfig({ language: 'en-US' }).language).toBe('zh-CN');
    expect(validateConfig({ language: 'en' }).language).toBe('en');

    expect(validateConfig({ hotkeyEnabled: 0 }).hotkeyEnabled).toBe(true);
    expect(validateConfig({ hotkeyEnabled: false }).hotkeyEnabled).toBe(false);

    expect(validateConfig({ hotkey: 'S' }).hotkey).toBe('s');
    expect(validateConfig({ hotkey: '1' }).hotkey).toBe('1');
    for (const badKey of ['Shift', 'ab', ' ', '', '\n', '中', '😀', 123]) {
      expect(validateConfig({ hotkey: badKey }).hotkey).toBe('s');
    }

    expect(validateConfig({ fetchConcurrency: 1 }).fetchConcurrency).toBe(1);
    expect(validateConfig({ fetchConcurrency: 3 }).fetchConcurrency).toBe(3);
    for (const bad of [0, 4, -1, 1.5, Number.NaN, '2']) {
      expect(validateConfig({ fetchConcurrency: bad }).fetchConcurrency).toBe(2);
    }

    expect(validateConfig({ saveDelayMs: -100 }).saveDelayMs).toBe(0);
    expect(validateConfig({ saveDelayMs: 0 }).saveDelayMs).toBe(0);
    expect(validateConfig({ saveDelayMs: 150.6 }).saveDelayMs).toBe(151);
    expect(validateConfig({ saveDelayMs: 25_000 }).saveDelayMs).toBe(10_000);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '200']) {
      expect(validateConfig({ saveDelayMs: bad }).saveDelayMs).toBe(200);
    }

    expect(validateConfig({ jpegBackgroundHex: '#ff00aa' }).jpegBackgroundHex).toBe('#FF00AA');
    for (const bad of ['#FFF', 'white', '#12345678', '#GGGGGG', 123]) {
      expect(validateConfig({ jpegBackgroundHex: bad }).jpegBackgroundHex).toBe('#FFFFFF');
    }

    expect(validateConfig({ zipMemoryWarnBytes: 1024 }).zipMemoryWarnBytes).toBe(1024);
    expect(validateConfig({ zipMemoryWarnBytes: 0.4 }).zipMemoryWarnBytes).toBe(1);
    for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, '500']) {
      expect(validateConfig({ zipMemoryWarnBytes: bad }).zipMemoryWarnBytes).toBe(
        DEFAULT_CONFIG.zipMemoryWarnBytes,
      );
    }
  });

  it('migrates unknown schemaVersion while retaining valid known fields and stripping unknown keys', () => {
    const migrated = validateConfig({
      schemaVersion: 99,
      outputFormat: 'png',
      language: 'en',
      extraRogueKey: 'dropped',
    });
    expect(migrated.schemaVersion).toBe(CURRENT_CONFIG_SCHEMA_VERSION);
    expect(migrated.outputFormat).toBe('png');
    expect(migrated.language).toBe('en');
    expect('extraRogueKey' in migrated).toBe(false);
  });

  it('loads and saves through storage adapter with validation on patch', () => {
    const storage = createMemoryStorage();
    expect(loadConfig(storage)).toEqual(DEFAULT_CONFIG);

    const saved = saveConfig(storage, {
      outputFormat: 'jpg',
      language: 'en',
      saveDelayMs: 50000,
    });
    expect(saved.outputFormat).toBe('jpg');
    expect(saved.language).toBe('en');
    expect(saved.saveDelayMs).toBe(10_000);
    expect(storage.get<Record<string, unknown>>(CONFIG_STORAGE_KEY, {})).toMatchObject({
      outputFormat: 'jpg',
      language: 'en',
      saveDelayMs: 10_000,
    });

    const throwingStorage = {
      get: () => {
        throw new Error('boom');
      },
      set: vi.fn(),
      remove: vi.fn(),
    };
    expect(loadConfig(throwingStorage)).toEqual(DEFAULT_CONFIG);
  });
});

describe('storage adapters', () => {
  it('isolates object mutations and supports remove/undefined deletion in memory storage', () => {
    const storage = createMemoryStorage();
    const input = { nested: { count: 1 } };
    storage.set('k', input);
    input.nested.count = 999;

    const first = storage.get('k', { nested: { count: 0 } });
    expect(first.nested.count).toBe(1);
    first.nested.count = 555;
    expect(storage.get('k', { nested: { count: 0 } }).nested.count).toBe(1);

    storage.set('k', undefined);
    expect(storage.get('k', 'fallback')).toBe('fallback');

    storage.set('k', { ok: true });
    storage.remove('k');
    expect(storage.get('k', null)).toBeNull();
  });

  it('wraps localStorage defensively against null, corrupt JSON, and throwing methods', () => {
    const noop = createLocalStorageAdapter(null);
    noop.set('a', 1);
    noop.remove('a');
    expect(noop.get('a', 'fb')).toBe('fb');

    const map = new Map<string, string>();
    const fakeLs: LocalStorageLike = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    };
    const adapter = createLocalStorageAdapter(fakeLs);
    adapter.set('nullVal', null);
    expect(adapter.get<string | null>('nullVal', 'fallback')).toBeNull();
    adapter.set('obj', { x: 2 });
    expect(adapter.get('obj', { x: 0 })).toEqual({ x: 2 });
    map.set('bad', '{not-json');
    expect(adapter.get('bad', 'safe')).toBe('safe');
    adapter.set('obj', undefined);
    expect(map.has('obj')).toBe(false);

    const brokenLs: LocalStorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    const broken = createLocalStorageAdapter(brokenLs);
    expect(broken.get('x', 'fb')).toBe('fb');
    expect(() => broken.set('x', 'v')).not.toThrow();
    expect(() => broken.remove('x')).not.toThrow();
  });

  it('wraps GM storage without touching GM_deleteValue and falls back to null sentinel on remove', () => {
    const backing = new Map<string, unknown>();
    const setValueSpy = vi.fn((k: string, v: unknown) => {
      backing.set(k, v);
    });
    const gmNoDelete: GmStorageApi = {
      getValue: <T>(k: string, d?: T) => (backing.has(k) ? (backing.get(k) as T) : (d as T)),
      setValue: setValueSpy,
    };

    const adapter = createGmStorageAdapter(gmNoDelete);
    adapter.set('str', '123');
    expect(adapter.get('str', '')).toBe('123');

    const obj = { items: [1, 2] };
    adapter.set('obj', obj);
    obj.items.push(3);
    expect(adapter.get('obj', { items: [] as number[] }).items).toEqual([1, 2]);

    adapter.remove('obj');
    expect(setValueSpy).toHaveBeenCalledWith('obj', null);
    expect(adapter.get('obj', 'missing')).toBe('missing');

    const deleteSpy = vi.fn((k: string) => {
      backing.delete(k);
    });
    const gmWithDelete: GmStorageApi = {
      ...gmNoDelete,
      deleteValue: deleteSpy,
    };
    const adapterWithDel = createGmStorageAdapter(gmWithDelete);
    adapterWithDel.set('a', { ok: true });
    adapterWithDel.remove('a');
    expect(deleteSpy).toHaveBeenCalledWith('a');

    const noop = createGmStorageAdapter(null);
    expect(noop.get('a', 'fb')).toBe('fb');
    expect(() => noop.set('a', 1)).not.toThrow();
    expect(() => noop.remove('a')).not.toThrow();

    const throwingGm: GmStorageApi = {
      getValue: () => {
        throw new Error('fail');
      },
      setValue: () => {
        throw new Error('fail');
      },
    };
    const safeThrowing = createGmStorageAdapter(throwingGm);
    expect(safeThrowing.get('a', 'fb')).toBe('fb');
    expect(() => safeThrowing.set('a', 1)).not.toThrow();
    expect(() => safeThrowing.remove('a')).not.toThrow();
  });

  it('keeps src/core/storage.ts strictly free of bare GM_*, localStorage, and DOM globals', () => {
    const sourcePath = fileURLToPath(new URL('../../src/core/storage.ts', import.meta.url));
    const source = readFileSync(sourcePath, 'utf8');
    const codeLines = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(codeLines).not.toMatch(/\bGM_deleteValue\b/);
    expect(codeLines).not.toMatch(/\bGM_getValue\b/);
    expect(codeLines).not.toMatch(/\bGM_setValue\b/);
    expect(codeLines).not.toMatch(/\bwindow\b/);
    expect(codeLines).not.toMatch(/\bdocument\b/);
  });
});

import type { StorageAdapter } from './types';

export type { StorageAdapter };

export interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface GmStorageApi {
  getValue<T>(key: string, defaultValue?: T): T;
  setValue<T>(key: string, value: T): void;
  /** Optional because the delete grant is intentionally excluded from @grant. */
  deleteValue?: (key: string) => void;
}

function cloneJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createMemoryStorage(): StorageAdapter {
  const store = new Map<string, string>();

  return {
    get<T>(key: string, fallback: T): T {
      const raw = store.get(key);
      if (raw === undefined) {
        return fallback;
      }
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    },
    set<T>(key: string, value: T): void {
      if (value === undefined) {
        store.delete(key);
        return;
      }
      try {
        store.set(key, JSON.stringify(value));
      } catch {
        // Ignore unserializable values (e.g. circular references)
      }
    },
    remove(key: string): void {
      store.delete(key);
    },
  };
}

/**
 * Pure adapter wrapping an injected Storage-like instance (e.g. window.localStorage).
 * Passing null or undefined yields a safe no-op adapter so src/core/* never touches DOM globals.
 */
export function createLocalStorageAdapter(
  localStorageRef: LocalStorageLike | null = null,
): StorageAdapter {
  const remove = (key: string): void => {
    if (!localStorageRef) {
      return;
    }
    try {
      localStorageRef.removeItem(key);
    } catch {
      // Ignore storage access errors
    }
  };

  return {
    get<T>(key: string, fallback: T): T {
      if (!localStorageRef) {
        return fallback;
      }
      try {
        const raw = localStorageRef.getItem(key);
        if (raw === null) {
          return fallback;
        }
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    },
    set<T>(key: string, value: T): void {
      if (!localStorageRef) {
        return;
      }
      if (value === undefined) {
        remove(key);
        return;
      }
      try {
        localStorageRef.setItem(key, JSON.stringify(value));
      } catch {
        // Ignore QuotaExceededError, SecurityError, or circular serialization
      }
    },
    remove,
  };
}

/**
 * Pure adapter wrapping injected Tampermonkey value storage functions.
 * Callers in src/main.ts inject getValue/setValue so src/core/* holds zero GM globals.
 * When deleteValue is omitted, remove() clears the key via a null sentinel.
 */
export function createGmStorageAdapter(gmApi: GmStorageApi | null = null): StorageAdapter {
  const remove = (key: string): void => {
    if (!gmApi) {
      return;
    }
    try {
      if (typeof gmApi.deleteValue === 'function') {
        gmApi.deleteValue(key);
      } else {
        gmApi.setValue(key, null);
      }
    } catch {
      // Ignore storage write failures
    }
  };

  return {
    get<T>(key: string, fallback: T): T {
      if (!gmApi) {
        return fallback;
      }
      try {
        const raw = gmApi.getValue<unknown>(key, undefined);
        if (raw === undefined || raw === null) {
          return fallback;
        }
        return cloneJsonValue(raw) as T;
      } catch {
        return fallback;
      }
    },
    set<T>(key: string, value: T): void {
      if (!gmApi) {
        return;
      }
      if (value === undefined) {
        remove(key);
        return;
      }
      try {
        gmApi.setValue(key, cloneJsonValue(value));
      } catch {
        // Ignore storage write or serialization failures
      }
    },
    remove,
  };
}

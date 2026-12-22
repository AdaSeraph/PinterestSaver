import { normalizeContentType } from '../core/magic-bytes';
import { extractImageHashesFromPin, mergeRawPinData, resolvePinId } from '../core/media-resolver';
import { type RawPinData } from '../core/types';
import { splitHeaderValues } from './api-client';
import { extractAllPinsFromPayload } from './json-extractor';

export interface HeadersLike {
  get(name: string): string | null;
}

export interface ResponseLike {
  readonly ok?: boolean;
  readonly status?: number;
  readonly url?: string;
  readonly headers?: HeadersLike | null;
  clone(): ResponseLike;
  json(): Promise<unknown>;
}

export interface RequestLike {
  readonly url?: string;
}

export interface XhrInstanceLike {
  responseType?: string;
  response?: unknown;
  responseText?: string;
  status?: number;
  responseURL?: string;
  getResponseHeader?(name: string): string | null;
  addEventListener(type: 'load', listener: () => void): void;
  removeEventListener?(type: 'load', listener: () => void): void;
  open(...args: unknown[]): unknown;
  send(...args: unknown[]): unknown;
}

export interface XhrConstructorLike {
  prototype: {
    open(...args: unknown[]): unknown;
    send(...args: unknown[]): unknown;
    addEventListener?(type: string, listener: () => void): void;
    removeEventListener?(type: string, listener: () => void): void;
    getResponseHeader?(name: string): string | null;
  };
}

export interface InterceptableWindowLike {
  fetch?(input: string | URL | RequestLike, init?: unknown): Promise<ResponseLike>;
  XMLHttpRequest?: XhrConstructorLike;
}

export interface NetworkInterceptorOptions {
  maxEntries?: number;
  maxDepth?: number;
  maxNodes?: number;
  shouldInspectUrl?: (url: string) => boolean;
}

export interface NetworkInterceptorStore {
  getPin(id: string): RawPinData | undefined;
  getByImageHash(hash: string): RawPinData | undefined;
  getAll(): RawPinData[];
  clear(): void;
  uninstall(): void;
}

interface XhrMeta {
  method: string;
  url: string;
  loadListener?: () => void;
}

const DEFAULT_MAX_ENTRIES = 2000;
const HEX32_RE = /^[0-9a-f]{32}$/i;
const NUMERIC_ID_RE = /^\d{1,32}$/;
const JSON_CONTENT_TYPE_RE = /^(?:application|text)\/(?:[a-z0-9.+-]+\+)?json$/i;

const ACTIVE_INTERCEPTORS = new WeakMap<object, NetworkInterceptorStore>();

function resolveRequestUrl(input: unknown): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input && typeof input === 'object') {
    const obj = input as { href?: unknown; url?: unknown };
    if (typeof obj.href === 'string') {
      return obj.href;
    }
    if (typeof obj.url === 'string') {
      return obj.url;
    }
  }
  return '';
}

function isJsonContentType(contentType: string): boolean {
  if (/[\r\n]/.test(contentType)) {
    return false;
  }
  const parts = splitHeaderValues(contentType);
  if (!parts || parts.length === 0) {
    return false;
  }
  let sawJson = false;
  for (const part of parts) {
    const normalized = normalizeContentType(part);
    if (normalized === '') {
      continue;
    }
    if (!JSON_CONTENT_TYPE_RE.test(normalized)) {
      return false;
    }
    sawJson = true;
  }
  return sawJson;
}

function shouldReadJsonBody(contentType: string | null, url: string): boolean {
  if (typeof contentType === 'string' && contentType.trim().length > 0) {
    return isJsonContentType(contentType);
  }
  return url.includes('/resource/') || url.includes('/graphql');
}

function normalizeMaxEntries(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_MAX_ENTRIES;
  }
  return Math.max(1, Math.floor(value));
}

function deepCloneSafe<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value) as T;
  }
  try {
    if (Array.isArray(value)) {
      const arr: unknown[] = [];
      seen.set(value, arr);
      for (let i = 0; i < value.length; i += 1) {
        try {
          arr[i] = deepCloneSafe(value[i], seen);
        } catch {
          arr[i] = undefined;
        }
      }
      return arr as T;
    }
  } catch {
    return {} as T;
  }
  const obj: Record<string, unknown> = {};
  seen.set(value, obj);
  let keys: string[] = [];
  try {
    keys = Object.keys(value);
  } catch {
    return obj as T;
  }
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    try {
      obj[key] = deepCloneSafe((value as Record<string, unknown>)[key], seen);
    } catch {
      // Skip throwing getters while cloning.
    }
  }
  return obj as T;
}

function clonePin(pin: RawPinData): RawPinData {
  try {
    return JSON.parse(JSON.stringify(pin)) as RawPinData;
  } catch {
    return deepCloneSafe(pin);
  }
}

/**
 * Installs passive, non-interfering fetch and XMLHttpRequest JSON listeners on `targetWindow`.
 * Dual-indexes discovered Pins by pinId (numeric & e1_...) and lowercased 32-hex imageHash
 * inside a bounded LRU cache. Double-install and double-uninstall safe.
 */
export function installNetworkInterceptor(
  targetWindow: InterceptableWindowLike,
  options?: NetworkInterceptorOptions,
): NetworkInterceptorStore {
  const existingStore = ACTIVE_INTERCEPTORS.get(targetWindow);
  if (existingStore) {
    return existingStore;
  }

  const maxEntries = normalizeMaxEntries(options?.maxEntries);
  const extractOptions = {
    ...(options?.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
    ...(options?.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
  };
  const shouldInspectUrl = options?.shouldInspectUrl;

  const pinsById = new Map<string, RawPinData>();
  const pinIdByImageHash = new Map<string, string>();
  const hashesByPinId = new Map<string, Set<string>>();
  const xhrMetaMap = new WeakMap<object, XhrMeta>();
  let disposed = false;

  const touchLru = (pinId: string, data: RawPinData): void => {
    pinsById.delete(pinId);
    pinsById.set(pinId, data);
  };

  const evictIfNeeded = (): void => {
    while (pinsById.size > maxEntries) {
      const oldestId = pinsById.keys().next().value;
      if (oldestId === undefined) {
        break;
      }
      const oldHashes = hashesByPinId.get(oldestId);
      if (oldHashes) {
        for (const h of oldHashes) {
          if (pinIdByImageHash.get(h) === oldestId) {
            pinIdByImageHash.delete(h);
          }
        }
        hashesByPinId.delete(oldestId);
      }
      pinsById.delete(oldestId);
    }
  };

  const indexHashes = (pinId: string, pin: RawPinData): void => {
    const newIsNumeric = NUMERIC_ID_RE.test(pinId);
    let pinHashes = hashesByPinId.get(pinId);
    if (!pinHashes) {
      pinHashes = new Set<string>();
      hashesByPinId.set(pinId, pinHashes);
    }

    for (const hash of extractImageHashesFromPin(pin)) {
      const prevOwner = pinIdByImageHash.get(hash);
      if (prevOwner && prevOwner !== pinId) {
        // Numeric pin IDs take ownership precedence over obfuscated e1_... IDs on shared hashes.
        if (NUMERIC_ID_RE.test(prevOwner) && !newIsNumeric) {
          continue;
        }
        hashesByPinId.get(prevOwner)?.delete(hash);
      }
      pinIdByImageHash.set(hash, pinId);
      pinHashes.add(hash);
    }
  };

  const storePin = (incoming: RawPinData): void => {
    const pinId = resolvePinId(incoming);
    if (!pinId) {
      return;
    }
    const existing = pinsById.get(pinId);
    const merged = existing ? mergeRawPinData(incoming, existing) : mergeRawPinData(incoming, {});
    touchLru(pinId, merged);
    indexHashes(pinId, merged);
    evictIfNeeded();
  };

  const ingestPayload = (payload: unknown): void => {
    if (disposed || payload === null || typeof payload !== 'object') {
      return;
    }
    try {
      const pins = extractAllPinsFromPayload(payload, extractOptions);
      for (const pin of pins) {
        storePin(pin);
      }
    } catch {
      // Passive interception must never throw into page code.
    }
  };

  const getPinInternal = (id: string): RawPinData | undefined => {
    if (typeof id !== 'string') {
      return undefined;
    }
    const key = id.trim();
    if (!key) {
      return undefined;
    }
    const found = pinsById.get(key);
    if (!found) {
      return undefined;
    }
    touchLru(key, found);
    return clonePin(found);
  };

  const getByImageHash = (hash: string): RawPinData | undefined => {
    if (typeof hash !== 'string') {
      return undefined;
    }
    const normalized = hash.trim().toLowerCase();
    if (!HEX32_RE.test(normalized)) {
      return undefined;
    }
    const ownerId = pinIdByImageHash.get(normalized);
    if (!ownerId) {
      return undefined;
    }
    const pin = getPinInternal(ownerId);
    if (!pin) {
      pinIdByImageHash.delete(normalized);
      hashesByPinId.get(ownerId)?.delete(normalized);
      return undefined;
    }
    return pin;
  };

  let originalFetch: NonNullable<InterceptableWindowLike['fetch']> | undefined;
  let wrappedFetch: NonNullable<InterceptableWindowLike['fetch']> | undefined;

  if (typeof targetWindow.fetch === 'function') {
    originalFetch = targetWindow.fetch;
    const origFetchRef = originalFetch;
    wrappedFetch = function (
      input: string | URL | RequestLike,
      init?: unknown,
    ): Promise<ResponseLike> {
      const responsePromise = origFetchRef.call(targetWindow, input, init);
      if (disposed) {
        return responsePromise;
      }
      try {
        void responsePromise.then(
          (response) => {
            try {
              if (disposed || !response) {
                return;
              }
              if (response.ok === false) {
                return;
              }
              if (
                typeof response.status === 'number' &&
                (!Number.isInteger(response.status) ||
                  response.status < 200 ||
                  response.status >= 300 ||
                  response.status === 204 ||
                  response.status === 205)
              ) {
                return;
              }
              const reqUrl = resolveRequestUrl(input);
              const targetUrl = response.url || reqUrl;
              if (shouldInspectUrl && !shouldInspectUrl(targetUrl)) {
                return;
              }
              const contentType = response.headers?.get('content-type') ?? null;
              if (!shouldReadJsonBody(contentType, targetUrl)) {
                return;
              }
              const cloned = response.clone();
              cloned
                .json()
                .then((payload) => {
                  if (!disposed) {
                    ingestPayload(payload);
                  }
                })
                .catch(() => {
                  // Ignore non-JSON or consumed clone bodies.
                });
            } catch {
              // Passive hook must never break page fetch.
            }
          },
          () => {
            // Swallow side-channel rejection only; caller still receives original rejection.
          },
        );
      } catch {
        // Ignore unexpected non-thenable return values.
      }
      return responsePromise;
    };

    try {
      targetWindow.fetch = wrappedFetch;
    } catch {
      wrappedFetch = undefined;
    }
  }

  let xhrProto: XhrConstructorLike['prototype'] | undefined;
  let originalOpen: XhrConstructorLike['prototype']['open'] | undefined;
  let originalSend: XhrConstructorLike['prototype']['send'] | undefined;
  let wrappedOpen: XhrConstructorLike['prototype']['open'] | undefined;
  let wrappedSend: XhrConstructorLike['prototype']['send'] | undefined;

  const xhrCtor = targetWindow.XMLHttpRequest;
  if (
    xhrCtor?.prototype &&
    typeof xhrCtor.prototype.open === 'function' &&
    typeof xhrCtor.prototype.send === 'function'
  ) {
    xhrProto = xhrCtor.prototype;
    originalOpen = xhrProto.open;
    originalSend = xhrProto.send;
    const origOpenRef = originalOpen;
    const origSendRef = originalSend;

    wrappedOpen = function (this: XhrInstanceLike, ...args: unknown[]): unknown {
      try {
        const prev = xhrMetaMap.get(this);
        if (prev?.loadListener) {
          this.removeEventListener?.('load', prev.loadListener);
        }
        if (disposed) {
          xhrMetaMap.delete(this);
        } else {
          xhrMetaMap.set(this, {
            method: String(args[0] ?? '').toUpperCase(),
            url: resolveRequestUrl(args[1]),
          });
        }
      } catch {
        // Never break native XHR open.
      }
      return origOpenRef.apply(this, args);
    };

    const attachLoadListener = (xhr: XhrInstanceLike): void => {
      if (disposed || typeof xhr.addEventListener !== 'function') {
        return;
      }
      const prev = xhrMetaMap.get(xhr);
      if (prev?.loadListener) {
        xhr.removeEventListener?.('load', prev.loadListener);
      }
      const meta: XhrMeta = prev ?? { method: '', url: '' };
      const onLoad = (): void => {
        try {
          xhr.removeEventListener?.('load', onLoad);
          if (meta.loadListener === onLoad) {
            meta.loadListener = undefined;
          }
          if (disposed) {
            return;
          }
          if (
            typeof xhr.status === 'number' &&
            (!Number.isInteger(xhr.status) ||
              xhr.status < 200 ||
              xhr.status >= 300 ||
              xhr.status === 204 ||
              xhr.status === 205)
          ) {
            return;
          }
          const targetUrl = xhr.responseURL || meta.url;
          if (shouldInspectUrl && !shouldInspectUrl(targetUrl)) {
            return;
          }
          const contentType = xhr.getResponseHeader?.('content-type') ?? null;
          const responseType = xhr.responseType ?? '';

          if (responseType === 'json') {
            if (contentType && contentType.trim().length > 0 && !isJsonContentType(contentType)) {
              return;
            }
            ingestPayload(xhr.response);
            return;
          }

          if (responseType === '' || responseType === 'text') {
            if (!shouldReadJsonBody(contentType, targetUrl)) {
              return;
            }
            const rawText =
              typeof xhr.responseText === 'string'
                ? xhr.responseText
                : typeof xhr.response === 'string'
                  ? xhr.response
                  : '';
            const trimmed = rawText.trim();
            if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
              return;
            }
            ingestPayload(JSON.parse(trimmed) as unknown);
            return;
          }

          // Skip arraybuffer / blob / document / stream to avoid InvalidStateError on responseText.
        } catch {
          // Never break page XHR load handlers.
        }
      };
      meta.loadListener = onLoad;
      xhrMetaMap.set(xhr, meta);
      xhr.addEventListener('load', onLoad);
    };

    wrappedSend = function (this: XhrInstanceLike, ...args: unknown[]): unknown {
      try {
        attachLoadListener(this);
      } catch {
        // Never break native XHR send.
      }
      return origSendRef.apply(this, args);
    };

    try {
      xhrProto.open = wrappedOpen;
      xhrProto.send = wrappedSend;
    } catch {
      try {
        if (wrappedOpen && xhrProto.open === wrappedOpen && originalOpen) {
          xhrProto.open = originalOpen;
        }
      } catch {
        // Ignore rollback failure.
      }
      wrappedOpen = undefined;
      wrappedSend = undefined;
    }
  }

  const store: NetworkInterceptorStore = {
    getPin: getPinInternal,
    getByImageHash,
    getAll(): RawPinData[] {
      const snapshot: RawPinData[] = [];
      for (const pin of pinsById.values()) {
        snapshot.push(clonePin(pin));
      }
      return snapshot;
    },
    clear(): void {
      pinsById.clear();
      pinIdByImageHash.clear();
      hashesByPinId.clear();
    },
    uninstall(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (ACTIVE_INTERCEPTORS.get(targetWindow) === store) {
        ACTIVE_INTERCEPTORS.delete(targetWindow);
      }
      try {
        if (wrappedFetch && originalFetch && targetWindow.fetch === wrappedFetch) {
          targetWindow.fetch = originalFetch;
        }
      } catch {
        // Ignore restoration errors on locked properties.
      }
      try {
        if (xhrProto && wrappedOpen && originalOpen && xhrProto.open === wrappedOpen) {
          xhrProto.open = originalOpen;
        }
      } catch {
        // Ignore restoration errors.
      }
      try {
        if (xhrProto && wrappedSend && originalSend && xhrProto.send === wrappedSend) {
          xhrProto.send = originalSend;
        }
      } catch {
        // Ignore restoration errors.
      }
    },
  };

  ACTIVE_INTERCEPTORS.set(targetWindow, store);
  return store;
}

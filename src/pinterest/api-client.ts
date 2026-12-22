import { normalizeContentType } from '../core/magic-bytes';
import { FORBIDDEN_KEYS, isPlainObject } from '../core/media-resolver';
import { type HttpClient, type HttpResponse, type RawPinData, SaverError } from '../core/types';
import { extractBoardFromUrl } from '../core/url-parser';
import { extractPinFromPayload } from './json-extractor';

export interface GmXhrResponse {
  readonly status: number;
  readonly statusText?: string;
  readonly finalUrl?: string;
  readonly responseHeaders?: string;
  readonly response?: unknown;
  readonly responseText?: string;
}

export interface GmXhrErrorResponse {
  readonly error?: string;
  readonly status?: number;
  readonly statusText?: string;
}

export interface GmXhrHandle {
  abort(): void;
}

export interface GmXhrDetails {
  method?: 'GET' | 'HEAD';
  url: string;
  headers?: Record<string, string>;
  responseType?: 'arraybuffer' | 'json';
  timeout?: number;
  onload?: (response: GmXhrResponse) => void;
  onerror?: (response: GmXhrErrorResponse) => void;
  ontimeout?: () => void;
  onabort?: () => void;
}

export type GmXhrFn = (details: GmXhrDetails) => GmXhrHandle | void;

export interface GmHttpClientOptions {
  /** Default request timeout in milliseconds. Set to 0 to disable. */
  defaultTimeoutMs?: number;
}

export interface GmHttpClient extends HttpClient {
  getText(
    url: string,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<HttpResponse<string>>;
  getBytes(
    url: string,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<HttpResponse<Uint8Array>>;
  head(
    url: string,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<HttpResponse<null>>;
}

export interface PinApiHttpClient {
  getBytes(
    url: string,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<HttpResponse<Uint8Array>>;
}

export interface PinApiClientOptions {
  baseOrigin?: string;
  getCsrfToken?: () => string | null | undefined;
  defaultSourceUrl?: string | (() => string);
  buildHandler?: (sourcePath: string) => string;
}

export interface PinApiClient {
  fetchPin(pinId: string, sourcePath?: string, signal?: AbortSignal): Promise<RawPinData | null>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_BASE_ORIGIN = 'https://www.pinterest.com';
const NUMERIC_PIN_ID_RE = /^\d{1,32}$/;
const CLEAN_JSON_CONTENT_TYPE_RE = /^(?:application|text)\/(?:[a-z0-9.+-]+\+)?json$/i;
const UTF8_DECODER = new TextDecoder('utf-8');

function hasHeaderControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code > 0xff) {
      return true;
    }
  }
  return false;
}

export function splitHeaderValues(header: string): string[] | null {
  const out: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(header.slice(start, i));
      start = i + 1;
    }
  }
  if (inQuotes || escaped) {
    return null;
  }
  out.push(header.slice(start));
  return out;
}

function isAcceptableJsonContentType(contentType: string): boolean {
  if (/[\r\n]/.test(contentType)) {
    return false;
  }
  if (!contentType || contentType.trim().length === 0) {
    return true;
  }
  const parts = splitHeaderValues(contentType);
  if (!parts) {
    return false;
  }
  for (const part of parts) {
    const normalized = normalizeContentType(part);
    if (
      normalized === '' ||
      normalized === 'application/octet-stream' ||
      CLEAN_JSON_CONTENT_TYPE_RE.test(normalized)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

const RESERVED_TOP_LEVEL_SEGMENTS: ReadonlySet<string> = new Set([
  'pin',
  'search',
  'ideas',
  'today',
  'explore',
  'settings',
  'business',
  'about',
  'password',
  'login',
  'logout',
  'signup',
  'homefeed',
  '_saved',
  '_tools',
  'resource',
]);

function parseResponseHeaders(raw?: string): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (typeof raw !== 'string' || raw.length === 0) {
    return out;
  }
  const lines = raw.split(/\r\n|\n|\r/);
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    if (!key || FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    const value = line.slice(colonIdx + 1).trim();
    const existing = out[key];
    out[key] = existing !== undefined ? `${existing}, ${value}` : value;
  }
  return out;
}

function toUint8Array(body: unknown): Uint8Array {
  if (body instanceof Uint8Array) {
    return body;
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (
    body instanceof ArrayBuffer ||
    Object.prototype.toString.call(body) === '[object ArrayBuffer]'
  ) {
    return new Uint8Array(body as ArrayBuffer);
  }
  return new Uint8Array(0);
}

/**
 * Wraps an injected Tampermonkey XHR function as a strict `GmHttpClient` without
 * referencing bare GM globals. Omits Chrome MV3 timeout-breaking flags and text responseType.
 */
export function createGmHttpClient(gmXhrFn: GmXhrFn, options?: GmHttpClientOptions): GmHttpClient {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  const execute = <T>(
    method: 'GET' | 'HEAD',
    url: string,
    mode: 'text' | 'bytes' | 'head',
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<HttpResponse<T>> => {
    if (signal?.aborted) {
      return Promise.reject(new SaverError('ABORTED', 'Request aborted'));
    }

    return new Promise<HttpResponse<T>>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let handle: GmXhrHandle | void;

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      const safeAbortHandle = (): void => {
        try {
          handle?.abort?.();
        } catch {
          // Ignore errors from already-completed handles.
        }
      };

      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        aborted = true;
        cleanup();
        safeAbortHandle();
        reject(new SaverError('ABORTED', 'Request aborted'));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      const details: GmXhrDetails = {
        method,
        url,
        onload: (resp: GmXhrResponse): void => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          try {
            const safeResp = resp as GmXhrResponse | undefined;
            if (!safeResp || typeof safeResp !== 'object') {
              reject(new SaverError('NETWORK_ERROR', 'Empty response from HTTP layer'));
              return;
            }
            const status = typeof safeResp.status === 'number' ? safeResp.status : 0;
            const ok = Number.isInteger(status) && status >= 200 && status < 300;
            const finalUrl = safeResp.finalUrl || url;
            const parsedHeaders = parseResponseHeaders(safeResp.responseHeaders);

            let body: unknown;
            if (mode === 'text') {
              body =
                typeof resp.responseText === 'string'
                  ? resp.responseText
                  : typeof resp.response === 'string'
                    ? resp.response
                    : '';
            } else if (mode === 'bytes') {
              body = toUint8Array(resp.response);
            } else {
              body = null;
            }

            resolve({
              ok,
              status,
              url: finalUrl,
              headers: parsedHeaders,
              body: body as T,
            });
          } catch (err) {
            reject(new SaverError('NETWORK_ERROR', 'Failed to read HTTP response', { cause: err }));
          }
        },
        onerror: (errResp: GmXhrErrorResponse): void => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          let message = 'Network request failed';
          try {
            if (typeof errResp?.error === 'string' && errResp.error.length > 0) {
              message = errResp.error;
            }
          } catch {
            // Fall back to default message if error getter throws.
          }
          reject(new SaverError('NETWORK_ERROR', message, { cause: errResp }));
        },
        ontimeout: (): void => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(new SaverError('NETWORK_ERROR', 'Request timed out', { cause: 'timeout' }));
        },
        onabort: (): void => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(new SaverError('ABORTED', 'Request aborted'));
        },
      };

      if (mode === 'bytes') {
        details.responseType = 'arraybuffer';
      }

      if (headers && Object.keys(headers).length > 0) {
        details.headers = { ...headers };
      }

      if (Number.isFinite(defaultTimeoutMs) && defaultTimeoutMs > 0) {
        details.timeout = defaultTimeoutMs;
      }

      try {
        handle = gmXhrFn(details);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          const msg = err instanceof Error ? err.message : String(err);
          reject(new SaverError('NETWORK_ERROR', msg, { cause: err }));
        }
        return;
      }

      // Guard synchronous abort occurring during gmXhrFn invocation (do not abort sync onload).
      if (aborted) {
        safeAbortHandle();
      }
    });
  };

  return {
    getText(url, signal, headers) {
      return execute<string>('GET', url, 'text', signal, headers);
    },
    getBytes(url, signal, headers) {
      return execute<Uint8Array>('GET', url, 'bytes', signal, headers);
    },
    head(url, signal, headers) {
      return execute<null>('HEAD', url, 'head', signal, headers);
    },
  };
}

/**
 * Reads the exact `csrftoken` cookie value from a `document.cookie`-formatted string.
 * Rejects malformed or CR/LF-containing values to avoid header injection.
 */
export function readCsrfTokenFromCookie(cookieString: string): string | null {
  if (typeof cookieString !== 'string' || cookieString.length === 0) {
    return null;
  }
  const parts = cookieString.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = part.slice(0, eqIdx).trim();
    if (key !== 'csrftoken') {
      continue;
    }
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!rawVal) {
      continue;
    }
    let decoded = rawVal;
    try {
      decoded = decodeURIComponent(rawVal);
    } catch {
      decoded = rawVal;
    }
    if (!decoded.trim()) {
      continue;
    }
    if (hasHeaderControlChar(decoded)) {
      return null;
    }
    return decoded;
  }
  return null;
}

function normalizeSourcePath(sourcePath: string): string {
  const trimmed = sourcePath.trim();
  if (!trimmed) {
    return '/';
  }
  let pathOnly = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      pathOnly = `${parsed.pathname}${parsed.search}`;
    } catch {
      return '/';
    }
  }
  const strippedLeading = pathOnly.replace(/^[/\\]+/, '');
  return strippedLeading ? `/${strippedLeading}` : '/';
}

/**
 * Derives a route-matched `X-Pinterest-PWS-Handler` value matching Pinterest web routes.
 */
export function derivePwsHandler(sourcePath: string): string {
  const normalized = normalizeSourcePath(sourcePath);
  const pathPart = normalized.split(/[?#]/, 1)[0] ?? '/';
  const lowerPath = pathPart.toLowerCase();

  if (lowerPath.startsWith('/pin/')) {
    return 'www/pin/[id].js';
  }
  if (lowerPath.startsWith('/search/')) {
    return 'www/search/[scope].js';
  }
  if (lowerPath === '/' || lowerPath === '/homefeed' || lowerPath === '/homefeed/') {
    return 'www/index.js';
  }
  if (extractBoardFromUrl(pathPart)) {
    return 'www/[username]/[slug].js';
  }
  const segs = pathPart.split('/').filter((s) => s.length > 0);
  const firstSeg = segs[0];
  if (segs.length === 1 && firstSeg && !RESERVED_TOP_LEVEL_SEGMENTS.has(firstSeg.toLowerCase())) {
    return 'www/[username].js';
  }
  return 'www/pin/[id].js';
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string {
  const lower = name.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(headers, lower)) {
    return headers[lower] ?? '';
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      return headers[key] ?? '';
    }
  }
  return '';
}

function resolveDefaultSourceUrl(opt: PinApiClientOptions['defaultSourceUrl']): string | undefined {
  if (typeof opt === 'function') {
    try {
      return opt();
    } catch {
      return undefined;
    }
  }
  return opt;
}

/**
 * Creates a same-origin Pinterest PinResource API client over any `HttpClient`
 * (using `getBytes` + UTF-8 decoding so custom headers work with the frozen interface).
 * Skips numeric API calls with zero HTTP traffic for obfuscated `e1_...` IDs.
 */
export function createPinApiClient(
  httpClient: PinApiHttpClient,
  options?: PinApiClientOptions,
): PinApiClient {
  const baseOrigin = (options?.baseOrigin ?? DEFAULT_BASE_ORIGIN).replace(/\/+$/, '');
  const buildHandler = options?.buildHandler ?? derivePwsHandler;

  return {
    async fetchPin(
      pinId: string,
      sourcePath?: string,
      signal?: AbortSignal,
    ): Promise<RawPinData | null> {
      // Strictly skip obfuscated (e1_...), blank, or non-numeric IDs with zero HTTP calls.
      if (typeof pinId !== 'string' || !NUMERIC_PIN_ID_RE.test(pinId)) {
        return null;
      }

      if (signal?.aborted) {
        throw new SaverError('ABORTED', 'Request aborted');
      }

      const rawSource =
        sourcePath ?? resolveDefaultSourceUrl(options?.defaultSourceUrl) ?? `/pin/${pinId}/`;
      const resolvedSourcePath = normalizeSourcePath(rawSource);

      const data = JSON.stringify({
        options: { id: pinId, field_set_key: 'detailed', noCache: true },
        context: {},
      });
      const params = new URLSearchParams({ source_url: resolvedSourcePath, data });
      const url = `${baseOrigin}/resource/PinResource/get/?${params.toString()}`;

      const headers: Record<string, string> = {
        'X-Requested-With': 'XMLHttpRequest',
        'X-Pinterest-PWS-Handler': buildHandler(resolvedSourcePath),
      };

      let csrf: string | null | undefined;
      try {
        csrf = options?.getCsrfToken?.();
      } catch {
        csrf = null;
      }
      if (typeof csrf === 'string' && csrf.trim().length > 0 && !hasHeaderControlChar(csrf)) {
        headers['X-CSRFToken'] = csrf;
      }

      let resp: HttpResponse<Uint8Array>;
      try {
        resp = await httpClient.getBytes(url, signal, headers);
      } catch (err) {
        if ((err instanceof SaverError && err.code === 'ABORTED') || signal?.aborted) {
          throw err instanceof SaverError && err.code === 'ABORTED'
            ? err
            : new SaverError('ABORTED', 'Request aborted', { cause: err });
        }
        return null;
      }

      if (!resp.ok || !Number.isInteger(resp.status) || resp.status < 200 || resp.status >= 300) {
        return null;
      }

      const contentType = getHeaderCaseInsensitive(resp.headers, 'content-type');
      // Reject HTML/XML soft-404, login-gate, WAF, duplicate-joined, and media Content-Types cleanly.
      if (!isAcceptableJsonContentType(contentType)) {
        return null;
      }

      if (resp.body.byteLength === 0) {
        return null;
      }

      let text: string;
      try {
        text = UTF8_DECODER.decode(resp.body);
      } catch {
        return null;
      }

      const trimmed = text.trim();
      if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
        return null;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        return null;
      }

      if (
        isPlainObject(parsed) &&
        Object.prototype.hasOwnProperty.call(parsed, 'resource_response')
      ) {
        const rr = parsed.resource_response;
        if (!isPlainObject(rr)) {
          return null;
        }
        if (rr.status === 'failure' || rr.error) {
          return null;
        }
        if (
          rr.http_status !== undefined &&
          rr.http_status !== null &&
          (typeof rr.http_status !== 'number' ||
            !Number.isInteger(rr.http_status) ||
            rr.http_status < 200 ||
            rr.http_status >= 300)
        ) {
          return null;
        }
        if (rr.data === null || rr.data === undefined) {
          return null;
        }
        return extractPinFromPayload(rr.data, pinId);
      }

      return extractPinFromPayload(parsed, pinId);
    },
  };
}

"""Two-channel Tampermonkey 5.x runtime shim for Playwright E2E tests.

Uses ``page.expose_function()`` bridges paired with ``page.add_init_script()``
so ``GM_xmlhttpRequest``, ``GM_download``, storage, clipboard, and menu APIs
execute outside page CSP/CORS without polluting ``localStorage`` or triggering
the userscript's own ``fetch``/``XHR`` network interceptor.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlparse


def _sha256_b64(b64: str) -> tuple[int, str]:
    if not b64:
        return 0, hashlib.sha256(b"").hexdigest()
    raw = base64.b64decode(b64)
    return len(raw), hashlib.sha256(raw).hexdigest()


@dataclass
class DownloadFailureRule:
    """Injectable failure condition for ``GM_download``."""

    error: str  # e.g. 'not_whitelisted', 'not_enabled', 'not_supported', 'not_succeeded'
    details: str = "Simulated GM_download failure"
    ext: Optional[str] = None
    name_regex: Optional[str] = None
    url_regex: Optional[str] = None
    all_requests: bool = False
    remaining_hits: Optional[int] = None  # None = unlimited

    def matches(self, name: str, url: str) -> bool:
        if self.remaining_hits is not None and self.remaining_hits <= 0:
            return False
        matched = False
        if self.all_requests:
            matched = True
        elif self.ext and name.lower().endswith(self.ext.lower()):
            matched = True
        elif self.name_regex and re.search(self.name_regex, name):
            matched = True
        elif self.url_regex and re.search(self.url_regex, url):
            matched = True
        if matched and self.remaining_hits is not None:
            self.remaining_hits -= 1
        return matched


@dataclass
class GmShimState:
    """Python-side mirror of Tampermonkey runtime state for a browser session."""

    download_mode: str = "browser"  # 'browser' | 'native' | 'disabled'
    enforce_connect: bool = True
    script_name: str = "PinterestSaver"
    script_version: str = "0.1.0"
    script_namespace: str = "https://github.com/AdaSeraph/PinterestSaver"
    grants: List[str] = field(
        default_factory=lambda: [
            "GM_xmlhttpRequest",
            "GM_download",
            "GM_getValue",
            "GM_setValue",
            "GM_registerMenuCommand",
            "GM_unregisterMenuCommand",
            "GM_setClipboard",
            "window.onurlchange",
            "unsafeWindow",
        ]
    )
    storage: Dict[str, Any] = field(default_factory=dict)
    xhr_log: List[Dict[str, Any]] = field(default_factory=list)
    gm_downloads: List[Dict[str, Any]] = field(default_factory=list)
    anchor_downloads: List[Dict[str, Any]] = field(default_factory=list)
    clipboard_log: List[Dict[str, Any]] = field(default_factory=list)
    menu_commands: List[Dict[str, Any]] = field(default_factory=list)
    unregister_log: List[Dict[str, Any]] = field(default_factory=list)
    blob_events: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    download_failure_rules: List[DownloadFailureRule] = field(default_factory=list)
    bridge_errors: List[str] = field(default_factory=list)
    peak_xhr_concurrency: int = 0
    _active_xhr_ids: set[int] = field(default_factory=set)
    _next_download_id: int = 1
    _next_download_seq: int = 1

    def alloc_download_id(self) -> int:
        """Allocate a monotonic session-global download ID across navigations."""
        dl_id = self._next_download_id
        self._next_download_id += 1
        return dl_id

    def alloc_download_seq(self) -> int:
        """Allocate a monotonic session-global sequence number for combined download ordering."""
        seq = self._next_download_seq
        self._next_download_seq += 1
        return seq

    def clear_transient_logs(self) -> None:
        """Clear per-navigation event logs while keeping persistent storage."""
        self.xhr_log.clear()
        self.gm_downloads.clear()
        self.anchor_downloads.clear()
        self.clipboard_log.clear()
        self.blob_events.clear()
        self.bridge_errors.clear()
        self.peak_xhr_concurrency = 0
        self._active_xhr_ids.clear()

    def clear_menu_state(self) -> None:
        self.menu_commands.clear()
        self.unregister_log.clear()

    def all_downloads(self) -> List[Dict[str, Any]]:
        """Return both ``GM_download`` and ``<a download>`` captures in chronological order."""
        combined = list(self.gm_downloads) + list(self.anchor_downloads)
        combined.sort(key=lambda r: (int(r.get("_seq", 0)), float(r.get("dispatchedAt", 0.0))))
        return combined

    def check_connect_allowed(self, target_url: str, page_url: str) -> bool:
        """Simulate Tampermonkey ``@connect`` policy for ``pinimg.com`` and ``self``."""
        try:
            parsed = urlparse(target_url)
            if parsed.scheme in ("data", "blob"):
                return True
            if parsed.scheme not in ("http", "https"):
                return False
            _ = parsed.port
            host = (parsed.hostname or "").lower()
            page_parsed = urlparse(page_url)
            if page_url:
                _ = page_parsed.port
            page_host = (page_parsed.hostname or "").lower()
        except ValueError:
            return False
        if not host:
            return False
        if host == "pinimg.com" or host.endswith(".pinimg.com"):
            return True
        return bool(page_host and host == page_host)


def build_gm_shim_js(state: GmShimState) -> str:
    """Render the self-contained Tampermonkey 5.x init script seeded from ``state``."""
    config_json = json.dumps(
        {
            "storage": state.storage,
            "downloadMode": state.download_mode,
            "scriptName": state.script_name,
            "scriptVersion": state.script_version,
            "scriptNamespace": state.script_namespace,
            "grants": state.grants,
        }
    )
    return f"""(() => {{
  if (window.__psE2E_installed) return;
  window.__psE2E_installed = true;

  const CFG = {config_json};

  function deepClone(value) {{
    if (value === undefined) return undefined;
    if (value === null || typeof value !== 'object') return value;
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized);
  }}

  function bytesToB64(u8) {{
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {{
      binary += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }}
    return btoa(binary);
  }}

  function b64ToBytes(b64) {{
    if (!b64) return new Uint8Array(0);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }}

  function parseContentType(rawHeaders) {{
    if (!rawHeaders) return '';
    const lines = String(rawHeaders).split(/\\r?\\n/);
    for (const line of lines) {{
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      if (line.slice(0, idx).trim().toLowerCase() === 'content-type') {{
        return line.slice(idx + 1).trim();
      }}
    }}
    return '';
  }}

  function decodeDataUrl(dataUrl) {{
    const raw = String(dataUrl);
    if (!raw.toLowerCase().startsWith('data:')) {{
      throw new Error('Invalid data: URL');
    }}
    const commaIdx = raw.indexOf(',');
    if (commaIdx === -1) {{
      throw new Error('Malformed data: URL (missing comma)');
    }}
    const header = raw.slice(5, commaIdx);
    const payload = raw.slice(commaIdx + 1);
    const parts = header.split(';');
    const mime = (parts[0] || '').trim() || 'application/octet-stream';
    const isBase64 = parts.length > 1 && parts[parts.length - 1].trim().toLowerCase() === 'base64';
    if (isBase64) {{
      return {{ mime, u8: b64ToBytes(payload.replace(/\\s+/g, '')) }};
    }}
    const decoded = decodeURIComponent(payload);
    return {{ mime, u8: new TextEncoder().encode(decoded) }};
  }}

  // Internal promise queue & observable bridge error log awaited by harness.flush()
  const pending = [];
  const bridgeErrors = [];
  function reportBridgeError(msg) {{
    bridgeErrors.push(msg);
    if (typeof console !== 'undefined' && typeof console.error === 'function') {{
      console.error('[psE2E bridge error]', msg);
    }}
    if (typeof window.__psE2E_bridge_error === 'function') {{
      try {{
        return Promise.resolve(window.__psE2E_bridge_error(msg)).catch(() => undefined);
      }} catch (_err) {{
        return Promise.resolve();
      }}
    }}
    return Promise.resolve();
  }}
  function track(promise) {{
    const wrapped = Promise.resolve(promise).catch((err) => {{
      const msg = err && err.message ? err.message : String(err);
      return reportBridgeError(msg);
    }});
    pending.push(wrapped);
    wrapped.finally(() => {{
      const idx = pending.indexOf(wrapped);
      if (idx >= 0) pending.splice(idx, 1);
    }});
    return wrapped;
  }}

  // Synchronous GM storage map (NEVER pollutes localStorage or sessionStorage)
  const store = Object.create(null);
  if (CFG.storage && typeof CFG.storage === 'object') {{
    for (const [k, v] of Object.entries(CFG.storage)) {{
      store[k] = deepClone(v);
    }}
  }}

  function gmGetValue(key, defaultValue) {{
    if (Object.prototype.hasOwnProperty.call(store, key)) {{
      return deepClone(store[key]);
    }}
    return defaultValue;
  }}

  function gmSetValue(key, value) {{
    if (value === undefined) {{
      delete store[key];
      if (typeof window.__psE2E_bridge_storeDel === 'function') {{
        track(window.__psE2E_bridge_storeDel(String(key)));
      }}
      return;
    }}
    // Serialize BEFORE mutating store so circular/non-JSON values never poison state
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {{
      delete store[key];
      if (typeof window.__psE2E_bridge_storeDel === 'function') {{
        track(window.__psE2E_bridge_storeDel(String(key)));
      }}
      return;
    }}
    const cloned = JSON.parse(serialized);
    store[key] = cloned;
    if (typeof window.__psE2E_bridge_storeSet === 'function') {{
      track(window.__psE2E_bridge_storeSet(String(key), serialized));
    }}
  }}

  function gmDeleteValue(key) {{
    delete store[key];
    if (typeof window.__psE2E_bridge_storeDel === 'function') {{
      track(window.__psE2E_bridge_storeDel(String(key)));
    }}
  }}

  function gmListValues() {{
    return Object.keys(store);
  }}

  // GM_info + unsafeWindow
  const gmInfo = {{
    downloadMode: CFG.downloadMode,
    scriptHandler: 'Tampermonkey',
    version: '5.3.3',
    script: {{
      name: CFG.scriptName,
      version: CFG.scriptVersion,
      namespace: CFG.scriptNamespace,
      'run-at': 'document-start',
      grant: Array.isArray(CFG.grants) ? CFG.grants.slice() : [],
    }},
  }};
  window.unsafeWindow = window;
  try {{
    globalThis.unsafeWindow = window;
  }} catch (_e) {{}}

  // window.onurlchange + 'urlchange' Event with direct ev.url property
  let lastUrl = location.href;
  let onUrlChangeHandler = null;
  Object.defineProperty(window, 'onurlchange', {{
    configurable: true,
    enumerable: true,
    get() {{
      return onUrlChangeHandler;
    }},
    set(fn) {{
      onUrlChangeHandler = typeof fn === 'function' ? fn : null;
    }},
  }});

  function emitUrlChange(force) {{
    const current = location.href;
    if (!force && current === lastUrl) return;
    lastUrl = current;
    const ev = new Event('urlchange');
    Object.defineProperty(ev, 'url', {{ value: current, enumerable: true }});
    if (typeof onUrlChangeHandler === 'function') {{
      try {{
        onUrlChangeHandler({{ url: current }});
      }} catch (err) {{
        setTimeout(() => {{ throw err; }}, 0);
      }}
    }}
    window.dispatchEvent(ev);
  }}

  const origPushState = history.pushState.bind(history);
  const origReplaceState = history.replaceState.bind(history);
  history.pushState = function (...args) {{
    const ret = origPushState(...args);
    emitUrlChange(false);
    return ret;
  }};
  history.replaceState = function (...args) {{
    const ret = origReplaceState(...args);
    emitUrlChange(false);
    return ret;
  }};
  window.addEventListener('popstate', () => emitUrlChange(false));
  window.addEventListener('hashchange', () => emitUrlChange(false));

  // GM_registerMenuCommand / GM_unregisterMenuCommand
  let nextMenuId = 1;
  const menuRegistry = new Map();
  const unregisterLog = [];

  function syncMenuToPython() {{
    const snapshot = [];
    for (const [id, entry] of menuRegistry.entries()) {{
      snapshot.push({{ id, name: entry.name, options: entry.options }});
    }}
    if (typeof window.__psE2E_bridge_menuSync === 'function') {{
      track(window.__psE2E_bridge_menuSync(snapshot, unregisterLog.slice()));
    }}
  }}

  function gmRegisterMenuCommand(name, callback, optsOrAccessKey) {{
    let options = null;
    let id = nextMenuId++;
    if (typeof optsOrAccessKey === 'string') {{
      options = {{ accessKey: optsOrAccessKey }};
    }} else if (optsOrAccessKey && typeof optsOrAccessKey === 'object') {{
      options = deepClone(optsOrAccessKey);
      if (options.id !== undefined && options.id !== null) {{
        const customKey = options.id;
        id = typeof customKey === 'number' ? customKey : String(customKey);
        if (typeof customKey === 'number' && customKey >= nextMenuId) {{
          nextMenuId = customKey + 1;
        }}
      }}
    }}
    menuRegistry.set(id, {{ id, name: String(name), callback, options }});
    syncMenuToPython();
    return id;
  }}

  function gmUnregisterMenuCommand(menuCmdId) {{
    const existed = menuRegistry.delete(menuCmdId);
    unregisterLog.push({{ id: menuCmdId, existed, ts: performance.now() }});
    syncMenuToPython();
  }}

  // GM_setClipboard
  function gmSetClipboard(text, info) {{
    const str = String(text ?? '');
    if (typeof window.__psE2E_bridge_clipboard === 'function') {{
      track(window.__psE2E_bridge_clipboard(str, info === undefined ? null : deepClone(info), performance.now()));
    }}
    try {{
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {{
        navigator.clipboard.writeText(str).catch(() => undefined);
      }}
    }} catch (_e) {{}}
  }}

  // Blob URL registry (CSP-proof; retains Blob reference even after revokeObjectURL)
  const blobRegistry = new Map();
  const origCreateObjectURL = URL.createObjectURL.bind(URL);
  const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);

  URL.createObjectURL = function (obj) {{
    const url = origCreateObjectURL(obj);
    const createdAt = performance.now();
    blobRegistry.set(url, {{
      blob: obj,
      type: (obj && obj.type) || '',
      size: (obj && obj.size) || 0,
      createdAt,
      revokedAt: null,
    }});
    if (typeof window.__psE2E_bridge_blobEvent === 'function') {{
      track(window.__psE2E_bridge_blobEvent('create', url, createdAt));
    }}
    return url;
  }};

  URL.revokeObjectURL = function (url) {{
    const entry = blobRegistry.get(url);
    const revokedAt = performance.now();
    if (entry && entry.revokedAt === null) {{
      entry.revokedAt = revokedAt;
    }}
    if (typeof window.__psE2E_bridge_blobEvent === 'function') {{
      track(window.__psE2E_bridge_blobEvent('revoke', String(url), revokedAt));
    }}
    return origRevokeObjectURL(url);
  }};

  // HTMLAnchorElement.prototype.click spy for <a download> fallback
  let nextAnchorId = 1;
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (...args) {{
    if (this.hasAttribute && this.hasAttribute('download')) {{
      const id = nextAnchorId++;
      const name = this.getAttribute('download') || '';
      const rawHref = this.getAttribute('href') || '';
      const absHref = this.href || rawHref;
      const dispatchedAt = performance.now();
      const entry = blobRegistry.get(absHref) || blobRegistry.get(rawHref) || null;
      const revokedBeforeClick = entry ? entry.revokedAt !== null : false;

      const p = (async () => {{
        let bytesB64 = '';
        let mime = '';
        let byteLen = 0;
        let resolvedBlobUrl = null;
        let errorEmitted = null;
        if (entry && entry.blob && typeof entry.blob.arrayBuffer === 'function') {{
          resolvedBlobUrl = absHref;
          const ab = await entry.blob.arrayBuffer();
          const u8 = new Uint8Array(ab);
          bytesB64 = bytesToB64(u8);
          byteLen = u8.byteLength;
          mime = entry.type || entry.blob.type || 'application/octet-stream';
        }} else if (absHref.toLowerCase().startsWith('data:')) {{
          try {{
            const dec = decodeDataUrl(absHref);
            bytesB64 = bytesToB64(dec.u8);
            byteLen = dec.u8.byteLength;
            mime = dec.mime;
          }} catch (err) {{
            errorEmitted = 'not_succeeded';
            const msg = err && err.message ? err.message : String(err);
            await reportBridgeError('anchor data: decode failed: ' + msg);
          }}
        }}
        if (typeof window.__psE2E_bridge_anchorDownload === 'function') {{
          await window.__psE2E_bridge_anchorDownload({{
            id,
            via: 'anchor_blob',
            name,
            href: absHref,
            blobUrl: resolvedBlobUrl,
            dispatchedAt,
            createdAt: entry ? entry.createdAt : null,
            revokedAt: entry ? entry.revokedAt : null,
            revokedBeforeClick,
            bytesB64,
            byteLen,
            mime,
            errorEmitted,
          }});
        }}
      }})();
      track(p);
    }}
    return origAnchorClick.apply(this, args);
  }};

  // GM_xmlhttpRequest bridged strictly through expose_function (NO fetch + route)
  let nextXhrId = 1;
  function gmXmlhttpRequest(details) {{
    const opts = details || {{}};
    const id = nextXhrId++;
    const method = String(opts.method || 'GET').toUpperCase();
    const url = String(opts.url || '');
    const headers = opts.headers && typeof opts.headers === 'object' ? deepClone(opts.headers) : {{}};
    const responseType = String(opts.responseType || '');
    const timeoutMs = Number(opts.timeout || 0);
    const hasFetch = Object.prototype.hasOwnProperty.call(opts, 'fetch');
    const hasAnonymous = Object.prototype.hasOwnProperty.call(opts, 'anonymous');
    const hasRedirect = Object.prototype.hasOwnProperty.call(opts, 'redirect');
    const startedAt = performance.now();

    let settled = false;
    let aborted = false;
    let timer = null;
    let timeoutTimer = null;

    function reportComplete(meta) {{
      if (typeof window.__psE2E_bridge_xhrDone === 'function') {{
        track(window.__psE2E_bridge_xhrDone({{
          id,
          completedAt: performance.now(),
          ...meta,
        }}));
      }}
    }}

    function makeStub(statusVal, statusTextVal, finalUrlVal, hdrsVal) {{
      return {{
        status: statusVal,
        statusText: statusTextVal,
        finalUrl: finalUrlVal,
        responseHeaders: hdrsVal,
        readyState: 4,
      }};
    }}

    if (timeoutMs > 0) {{
      timeoutTimer = setTimeout(() => {{
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        reportComplete({{ timedOut: true, aborted: false, status: 0, finalUrl: url }});
        if (typeof opts.ontimeout === 'function') {{
          opts.ontimeout({{
            ...makeStub(0, 'timeout', url, ''),
            error: 'timeout',
          }});
        }}
      }}, timeoutMs);
    }}

    const reqPayload = {{
      id,
      method,
      url,
      pageUrl: location.href,
      headers,
      responseType,
      timeout: timeoutMs,
      hasFetch,
      fetch: hasFetch ? opts.fetch : undefined,
      hasAnonymous,
      anonymous: hasAnonymous ? opts.anonymous : undefined,
      hasRedirect,
      redirect: hasRedirect ? opts.redirect : undefined,
      data: typeof opts.data === 'string' ? opts.data : undefined,
      startedAt,
    }};

    const bridgePromise = (async () => {{
      if (typeof opts.onloadstart === 'function' && !settled) {{
        try {{
          opts.onloadstart({{ readyState: 1, finalUrl: url, lengthComputable: false, loaded: 0, total: 0 }});
        }} catch (_e) {{}}
      }}
      let res;
      try {{
        res = await window.__psE2E_bridge_xhr(reqPayload);
      }} catch (err) {{
        if (settled || aborted) return;
        settled = true;
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        const msg = err && err.message ? err.message : String(err);
        reportComplete({{ aborted: false, timedOut: false, status: 0, finalUrl: url, error: msg }});
        if (typeof opts.onerror === 'function') {{
          opts.onerror({{ ...makeStub(0, msg, url, ''), error: msg }});
        }}
        return;
      }}
      if (settled || aborted) return;

      const delayMs = Math.max(0, Number((res && res.delayMs) || 0));
      const deliver = () => {{
        if (settled || aborted) return;
        settled = true;
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);

        if (!res || res.networkError) {{
          const errMsg = (res && res.networkError) || 'Network error';
          reportComplete({{ aborted: false, timedOut: false, status: 0, finalUrl: url, error: errMsg }});
          if (typeof opts.onerror === 'function') {{
            opts.onerror({{ ...makeStub(0, errMsg, url, ''), error: errMsg }});
          }}
          return;
        }}

        const status = Number(res.status || 0);
        const statusText = String(res.statusText || '');
        const finalUrl = String(res.finalUrl || url);
        const responseHeaders = String(res.responseHeaders || '');
        const u8 = method === 'HEAD' ? new Uint8Array(0) : b64ToBytes(res.bodyB64 || '');
        const ct = parseContentType(responseHeaders);

        let responseValue;
        let responseText;
        if (responseType === 'arraybuffer') {{
          responseValue = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
        }} else if (responseType === 'blob') {{
          responseValue = new Blob([u8], {{ type: ct || 'application/octet-stream' }});
        }} else if (responseType === 'json') {{
          responseText = new TextDecoder('utf-8').decode(u8);
          try {{
            responseValue = JSON.parse(responseText);
          }} catch (_e) {{
            responseValue = null;
          }}
        }} else {{
          responseText = new TextDecoder('utf-8').decode(u8);
          responseValue = responseText;
        }}

        const respObj = {{
          status,
          statusText,
          finalUrl,
          responseHeaders,
          readyState: 4,
          response: responseValue,
        }};
        if (responseText !== undefined) {{
          respObj.responseText = responseText;
        }}

        reportComplete({{ aborted: false, timedOut: false, status, finalUrl }});
        if (typeof opts.onreadystatechange === 'function') {{
          try {{
            opts.onreadystatechange(respObj);
          }} catch (_e) {{}}
        }}
        if (typeof opts.onprogress === 'function') {{
          try {{
            opts.onprogress({{
              lengthComputable: u8.byteLength > 0,
              loaded: u8.byteLength,
              total: u8.byteLength,
              finalUrl,
            }});
          }} catch (_e) {{}}
        }}
        if (typeof opts.onload === 'function') {{
          opts.onload(respObj);
        }}
      }};

      if (delayMs > 0) {{
        timer = setTimeout(deliver, delayMs);
      }} else {{
        timer = setTimeout(deliver, 0);
      }}
    }})();
    track(bridgePromise);

    return {{
      abort() {{
        if (settled) return;
        settled = true;
        aborted = true;
        if (timer !== null) clearTimeout(timer);
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        reportComplete({{ aborted: true, timedOut: false, status: 0, finalUrl: url }});
        if (typeof opts.onabort === 'function') {{
          opts.onabort(makeStub(0, 'aborted', url, ''));
        }}
      }},
    }};
  }}

  // GM_download accepting BOTH (url, name) and (details) and ALL 4 TM input types
  const docNavId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID()
    : (String(Date.now()) + '-' + Math.random().toString(36).slice(2));
  let nextDownloadId = 1;
  function gmDownload(urlOrDetails, nameArg) {{
    const details =
      urlOrDetails && typeof urlOrDetails === 'object' && !(urlOrDetails instanceof Blob)
        ? urlOrDetails
        : {{ url: urlOrDetails, name: nameArg }};
    const id = nextDownloadId++;
    const name = String(details.name || '');
    const saveAs = details.saveAs === undefined ? undefined : Boolean(details.saveAs);
    const conflictAction = details.conflictAction === undefined ? undefined : String(details.conflictAction);
    const headers = details.headers && typeof details.headers === 'object' ? deepClone(details.headers) : null;
    const dispatchedAt = performance.now();
    let aborted = false;

    const p = (async () => {{
      // Yield one microtask so synchronous handle.abort() cancels before bridge recording
      await Promise.resolve();
      if (aborted) return;

      let input = details.url;
      let urlStr = '';
      let isBlob = false;
      let blobUrl = null;
      let blobCreatedAt = null;
      let blobRevokedAt = null;
      let blobRevokedBeforeDownload = false;
      let bytesB64 = null;
      let mime = '';

      if (input instanceof Blob) {{
        isBlob = true;
        const ab = await input.arrayBuffer();
        if (aborted) return;
        const u8 = new Uint8Array(ab);
        bytesB64 = bytesToB64(u8);
        mime = input.type || 'application/octet-stream';
        urlStr = '[Blob]';
      }} else {{
        urlStr = String(input || '');
        const lowerUrl = urlStr.toLowerCase();
        if (lowerUrl.startsWith('blob:')) {{
          isBlob = true;
          blobUrl = urlStr;
          const entry = blobRegistry.get(urlStr);
          if (!entry || !entry.blob) {{
            const errDetails = 'Blob URL not found in registry';
            if (aborted) return;
            let errRes = null;
            try {{
              errRes = await window.__psE2E_bridge_download({{
                id,
                navId: docNavId,
                via: 'gm_download',
                url: urlStr,
                pageUrl: location.href,
                name,
                saveAs,
                conflictAction,
                headers,
                dispatchedAt,
                isBlob,
                blobUrl,
                blobCreatedAt: null,
                blobRevokedAt: null,
                blobRevokedBeforeDownload: false,
                bytesB64: '',
                mime: '',
                downloadMode: CFG.downloadMode,
                _clientError: 'not_succeeded',
                _clientErrorDetails: errDetails,
              }});
            }} catch (bridgeErr) {{
              const bmsg = bridgeErr && bridgeErr.message ? bridgeErr.message : String(bridgeErr);
              await reportBridgeError(bmsg);
              if (!aborted && typeof details.onerror === 'function') {{
                details.onerror({{ error: 'not_succeeded', details: errDetails + '; ' + bmsg }});
              }}
              return;
            }}
            if (!aborted && typeof details.onerror === 'function') {{
              details.onerror({{
                error: (errRes && errRes.error) || 'not_succeeded',
                details: (errRes && errRes.details) || errDetails,
              }});
            }}
            return;
          }}
          blobCreatedAt = entry.createdAt;
          blobRevokedAt = entry.revokedAt;
          blobRevokedBeforeDownload = entry.revokedAt !== null;
          const ab = await entry.blob.arrayBuffer();
          if (aborted) return;
          blobRevokedAt = entry.revokedAt;
          const u8 = new Uint8Array(ab);
          bytesB64 = bytesToB64(u8);
          mime = entry.type || entry.blob.type || 'application/octet-stream';
        }} else if (lowerUrl.startsWith('data:')) {{
          let dec;
          try {{
            dec = decodeDataUrl(urlStr);
          }} catch (err) {{
            if (aborted) return;
            const errDetails = 'Invalid data: URL: ' + (err && err.message ? err.message : String(err));
            let errRes = null;
            try {{
              errRes = await window.__psE2E_bridge_download({{
                id,
                navId: docNavId,
                via: 'gm_download',
                url: urlStr,
                pageUrl: location.href,
                name,
                saveAs,
                conflictAction,
                headers,
                dispatchedAt,
                isBlob: false,
                blobUrl: null,
                blobCreatedAt: null,
                blobRevokedAt: null,
                blobRevokedBeforeDownload: false,
                bytesB64: '',
                mime: '',
                downloadMode: CFG.downloadMode,
                _clientError: 'not_succeeded',
                _clientErrorDetails: errDetails,
              }});
            }} catch (bridgeErr) {{
              const bmsg = bridgeErr && bridgeErr.message ? bridgeErr.message : String(bridgeErr);
              await reportBridgeError(bmsg);
              if (!aborted && typeof details.onerror === 'function') {{
                details.onerror({{ error: 'not_succeeded', details: errDetails + '; ' + bmsg }});
              }}
              return;
            }}
            if (!aborted && typeof details.onerror === 'function') {{
              details.onerror({{
                error: (errRes && errRes.error) || 'not_succeeded',
                details: (errRes && errRes.details) || errDetails,
              }});
            }}
            return;
          }}
          bytesB64 = bytesToB64(dec.u8);
          mime = dec.mime;
        }}
      }}

      if (aborted) return;
      let res;
      try {{
        res = await window.__psE2E_bridge_download({{
          id,
          navId: docNavId,
          via: 'gm_download',
          url: urlStr,
          pageUrl: location.href,
          name,
          saveAs,
          conflictAction,
          headers,
          dispatchedAt,
          isBlob,
          blobUrl,
          blobCreatedAt,
          blobRevokedAt,
          blobRevokedBeforeDownload,
          bytesB64,
          mime,
          downloadMode: CFG.downloadMode,
        }});
      }} catch (bridgeErr) {{
        const bmsg = bridgeErr && bridgeErr.message ? bridgeErr.message : String(bridgeErr);
        await reportBridgeError(bmsg);
        if (!aborted && typeof details.onerror === 'function') {{
          details.onerror({{ error: 'not_succeeded', details: bmsg }});
        }}
        return;
      }}

      const assignedId = res && typeof res.id === 'number' ? res.id : null;
      const notifyAbort = () => {{
        if (assignedId !== null && typeof window.__psE2E_bridge_downloadAbort === 'function') {{
          return track(window.__psE2E_bridge_downloadAbort(assignedId, docNavId));
        }}
        return undefined;
      }};
      if (aborted) {{
        await notifyAbort();
        return;
      }}
      if (res && res.error) {{
        if (typeof details.onerror === 'function') {{
          details.onerror({{ error: res.error, details: res.details || res.error }});
        }}
        return;
      }}
      if (typeof details.onprogress === 'function') {{
        try {{
          const sz = Number((res && res.byteLen) || 0);
          details.onprogress({{ lengthComputable: sz > 0, loaded: sz, total: sz }});
        }} catch (_e) {{}}
      }}
      if (aborted) {{
        await notifyAbort();
        return;
      }}
      if (typeof details.onload === 'function') {{
        details.onload({{ finalUrl: urlStr, name }});
      }}
    }})();
    track(p);

    return {{
      abort() {{
        aborted = true;
      }},
    }};
  }}

  // Install globals
  window.GM_info = gmInfo;
  window.GM_getValue = gmGetValue;
  window.GM_setValue = gmSetValue;
  window.GM_deleteValue = gmDeleteValue;
  window.GM_listValues = gmListValues;
  window.GM_registerMenuCommand = gmRegisterMenuCommand;
  window.GM_unregisterMenuCommand = gmUnregisterMenuCommand;
  window.GM_setClipboard = gmSetClipboard;
  window.GM_xmlhttpRequest = gmXmlhttpRequest;
  window.GM_download = gmDownload;

  // Test-inspection helper namespace (opaque-box: never used by userscript)
  window.__psE2E = {{
    async flush() {{
      while (pending.length > 0) {{
        await Promise.all(pending.slice());
      }}
      await Promise.resolve();
    }},
    getMenuCommands() {{
      const out = [];
      for (const [id, entry] of menuRegistry.entries()) {{
        out.push({{ id, name: entry.name, options: entry.options }});
      }}
      return out;
    }},
    getUnregisterLog() {{
      return unregisterLog.slice();
    }},
    invokeMenuCommand(idOrPattern) {{
      if (idOrPattern && typeof idOrPattern === 'object') {{
        if (Object.prototype.hasOwnProperty.call(idOrPattern, 'id')) {{
          if (!menuRegistry.has(idOrPattern.id)) {{
            throw new Error('Menu command not found: ' + String(idOrPattern.id));
          }}
          const entry = menuRegistry.get(idOrPattern.id);
          entry.callback();
          return entry.name;
        }}
        if (Object.prototype.hasOwnProperty.call(idOrPattern, 'index')) {{
          const items = Array.from(menuRegistry.values());
          const idx = idOrPattern.index;
          if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {{
            throw new Error('Menu command index out of range: ' + String(idx));
          }}
          items[idx].callback();
          return items[idx].name;
        }}
      }}
      if (menuRegistry.has(idOrPattern)) {{
        const entry = menuRegistry.get(idOrPattern);
        entry.callback();
        return entry.name;
      }}
      if (typeof idOrPattern === 'number') {{
        throw new Error('Menu command not found: ' + String(idOrPattern));
      }}
      const items = Array.from(menuRegistry.values());
      if (typeof idOrPattern === 'string') {{
        const re = new RegExp(idOrPattern, 'i');
        const hit = items.find((item) => re.test(item.name));
        if (hit) {{
          hit.callback();
          return hit.name;
        }}
      }}
      throw new Error('Menu command not found: ' + String(idOrPattern));
    }},
    invokeMenuCommandByIndex(idx) {{
      const items = Array.from(menuRegistry.values());
      if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {{
        throw new Error('Menu command index out of range: ' + String(idx));
      }}
      items[idx].callback();
      return items[idx].name;
    }},
    emitUrlChange(url) {{
      if (url && url !== location.href) {{
        origPushState(null, '', url);
      }}
      emitUrlChange(true);
    }},
    getBlobRevokeInfo(url) {{
      const e = blobRegistry.get(url);
      return e ? {{ createdAt: e.createdAt, revokedAt: e.revokedAt, type: e.type, size: e.size }} : null;
    }},
    getAllBlobInfo() {{
      const out = {{}};
      for (const [k, v] of blobRegistry.entries()) {{
        out[k] = {{ createdAt: v.createdAt, revokedAt: v.revokedAt, type: v.type, size: v.size }};
      }}
      return out;
    }},
    getStorageSnapshot() {{
      return deepClone(store);
    }},
    getBridgeErrors() {{
      return bridgeErrors.slice();
    }},
  }};
}})();
"""


def install_gm_bridges(
    page: Any,
    state: GmShimState,
    xhr_handler: Callable[[Dict[str, Any]], Dict[str, Any]],
    url_bytes_resolver: Callable[..., Dict[str, Any]],
) -> None:
    """Attach Python ``expose_function`` bridges onto ``page`` before init scripts."""

    def _bridge_error(msg: str) -> None:
        state.bridge_errors.append(str(msg))

    def _bridge_store_set(key: str, raw_json: str) -> None:
        state.storage[key] = json.loads(raw_json)

    def _bridge_store_del(key: str) -> None:
        state.storage.pop(key, None)

    def _bridge_menu_sync(commands: List[Dict[str, Any]], unreg_log: List[Dict[str, Any]]) -> None:
        state.menu_commands = list(commands)
        state.unregister_log = list(unreg_log)

    def _bridge_clipboard(text: str, info: Any, ts: float) -> None:
        state.clipboard_log.append({"text": text, "info": info, "ts": ts})

    def _bridge_blob_event(kind: str, url: str, ts: float) -> None:
        rec = state.blob_events.setdefault(url, {"createdAt": None, "revokedAt": None})
        if kind == "create":
            rec["createdAt"] = ts
        elif kind == "revoke" and rec["revokedAt"] is None:
            rec["revokedAt"] = ts

    def _bridge_xhr(req: Dict[str, Any]) -> Dict[str, Any]:
        req_id = int(req.get("id", 0))
        page_url = str(req.get("pageUrl", ""))
        record = {
            "id": req_id,
            "method": req.get("method", "GET"),
            "url": req.get("url", ""),
            "pageUrl": page_url,
            "headers": req.get("headers") or {},
            "responseType": req.get("responseType", ""),
            "timeout": req.get("timeout", 0),
            "hasFetch": bool(req.get("hasFetch", False)),
            "fetch": req.get("fetch"),
            "hasAnonymous": bool(req.get("hasAnonymous", False)),
            "anonymous": req.get("anonymous"),
            "hasRedirect": bool(req.get("hasRedirect", False)),
            "redirect": req.get("redirect"),
            "startedAt": req.get("startedAt", 0.0),
            "completedAt": None,
            "status": None,
            "finalUrl": None,
            "aborted": False,
            "timedOut": False,
            "error": None,
        }
        state.xhr_log.append(record)
        state._active_xhr_ids.add(req_id)
        if len(state._active_xhr_ids) > state.peak_xhr_concurrency:
            state.peak_xhr_concurrency = len(state._active_xhr_ids)

        check_fn = (
            (lambda target: state.check_connect_allowed(target, page_url))
            if state.enforce_connect
            else None
        )
        if check_fn is not None and not check_fn(record["url"]):
            return xhr_handler({**req, "_connectDenied": True, "_checkConnect": check_fn})
        return xhr_handler({**req, "_checkConnect": check_fn})

    def _bridge_xhr_done(meta: Dict[str, Any]) -> None:
        req_id = int(meta.get("id", 0))
        state._active_xhr_ids.discard(req_id)
        for rec in reversed(state.xhr_log):
            if rec["id"] == req_id:
                rec["completedAt"] = meta.get("completedAt")
                rec["status"] = meta.get("status")
                rec["finalUrl"] = meta.get("finalUrl")
                rec["aborted"] = bool(meta.get("aborted", False))
                rec["timedOut"] = bool(meta.get("timedOut", False))
                rec["error"] = meta.get("error")
                break

    def _bridge_download(req: Dict[str, Any]) -> Dict[str, Any]:
        dl_id = state.alloc_download_id()
        dl_seq = state.alloc_download_seq()
        nav_id = req.get("navId")
        name = str(req.get("name", ""))
        url = str(req.get("url", ""))
        page_url = str(req.get("pageUrl", ""))
        mode = str(req.get("downloadMode", state.download_mode))

        if mode == "disabled":
            err = {"error": "not_enabled", "details": "GM_info.downloadMode is disabled", "id": dl_id}
            state.gm_downloads.append(
                {
                    "id": dl_id,
                    "_seq": dl_seq,
                    "navId": nav_id,
                    "via": "gm_download",
                    "url": url,
                    "name": name,
                    "saveAs": req.get("saveAs"),
                    "conflictAction": req.get("conflictAction"),
                    "headers": req.get("headers"),
                    "dispatchedAt": req.get("dispatchedAt", 0.0),
                    "isBlob": bool(req.get("isBlob", False)),
                    "blobUrl": req.get("blobUrl"),
                    "blobCreatedAt": req.get("blobCreatedAt"),
                    "blobRevokedAt": req.get("blobRevokedAt"),
                    "blobRevokedBeforeDownload": bool(req.get("blobRevokedBeforeDownload", False)),
                    "byteLen": 0,
                    "sha256": "",
                    "bytesB64": "",
                    "mime": "",
                    "errorEmitted": err["error"],
                    "errorDetails": err["details"],
                    "downloadMode": mode,
                }
            )
            return err

        client_err = req.get("_clientError")
        if client_err:
            err_details = str(req.get("_clientErrorDetails") or client_err)
            state.gm_downloads.append(
                {
                    "id": dl_id,
                    "_seq": dl_seq,
                    "navId": nav_id,
                    "via": "gm_download",
                    "url": url,
                    "name": name,
                    "saveAs": req.get("saveAs"),
                    "conflictAction": req.get("conflictAction"),
                    "headers": req.get("headers"),
                    "dispatchedAt": req.get("dispatchedAt", 0.0),
                    "isBlob": bool(req.get("isBlob", False)),
                    "blobUrl": req.get("blobUrl"),
                    "blobCreatedAt": req.get("blobCreatedAt"),
                    "blobRevokedAt": req.get("blobRevokedAt"),
                    "blobRevokedBeforeDownload": bool(req.get("blobRevokedBeforeDownload", False)),
                    "byteLen": 0,
                    "sha256": "",
                    "bytesB64": "",
                    "mime": "",
                    "errorEmitted": str(client_err),
                    "errorDetails": err_details,
                    "downloadMode": mode,
                }
            )
            return {"error": str(client_err), "details": err_details, "id": dl_id}

        for rule in state.download_failure_rules:
            if rule.matches(name, url):
                err = {"error": rule.error, "details": rule.details, "id": dl_id}
                state.gm_downloads.append(
                    {
                        **req,
                        "id": dl_id,
                        "_seq": dl_seq,
                        "navId": nav_id,
                        "byteLen": 0,
                        "sha256": "",
                        "bytesB64": "",
                        "errorEmitted": rule.error,
                    }
                )
                return err

        bytes_b64 = req.get("bytesB64")
        mime = str(req.get("mime", ""))
        if bytes_b64 is None:
            check_fn = (
                (lambda target: state.check_connect_allowed(target, page_url))
                if state.enforce_connect
                else None
            )
            resolved = url_bytes_resolver(
                url,
                page_url,
                check_connect=check_fn,
                enforce_connect=state.enforce_connect,
            )
            if resolved.get("error"):
                err = {"error": "not_succeeded", "details": str(resolved["error"]), "id": dl_id}
                state.gm_downloads.append(
                    {
                        **req,
                        "id": dl_id,
                        "_seq": dl_seq,
                        "navId": nav_id,
                        "byteLen": 0,
                        "sha256": "",
                        "bytesB64": "",
                        "errorEmitted": err["error"],
                        "errorDetails": err["details"],
                    }
                )
                return err
            bytes_b64 = resolved.get("bodyB64", "")
            if not mime:
                mime = str(resolved.get("mime", ""))

        byte_len, digest = _sha256_b64(bytes_b64 or "")
        record = {
            "id": dl_id,
            "_seq": dl_seq,
            "navId": nav_id,
            "via": "gm_download",
            "url": url,
            "name": name,
            "saveAs": req.get("saveAs"),
            "conflictAction": req.get("conflictAction"),
            "headers": req.get("headers"),
            "dispatchedAt": req.get("dispatchedAt", 0.0),
            "isBlob": bool(req.get("isBlob", False)),
            "blobUrl": req.get("blobUrl"),
            "blobCreatedAt": req.get("blobCreatedAt"),
            "blobRevokedAt": req.get("blobRevokedAt"),
            "blobRevokedBeforeDownload": bool(req.get("blobRevokedBeforeDownload", False)),
            "byteLen": byte_len,
            "sha256": digest,
            "bytesB64": bytes_b64 or "",
            "mime": mime,
            "errorEmitted": None,
            "downloadMode": mode,
        }
        state.gm_downloads.append(record)
        return {"ok": True, "id": dl_id, "byteLen": byte_len}

    def _bridge_download_abort(dl_id: int, nav_id: Optional[str] = None) -> None:
        state.gm_downloads[:] = [
            rec
            for rec in state.gm_downloads
            if not (
                rec.get("id") == dl_id
                and (nav_id is None or rec.get("navId") == nav_id)
                and rec.get("errorEmitted") is None
            )
        ]

    def _bridge_anchor_download(req: Dict[str, Any]) -> None:
        bytes_b64 = str(req.get("bytesB64", ""))
        byte_len, digest = _sha256_b64(bytes_b64)
        blob_url = req.get("blobUrl")
        dispatched_at = float(req.get("dispatchedAt", 0.0))
        revoked_at = req.get("revokedAt")
        if blob_url and blob_url in state.blob_events:
            revoked_at = state.blob_events[blob_url].get("revokedAt", revoked_at)
        revoke_delay_ms = None
        if revoked_at is not None:
            revoke_delay_ms = float(revoked_at) - dispatched_at
        state.anchor_downloads.append(
            {
                "id": req.get("id"),
                "_seq": state.alloc_download_seq(),
                "via": "anchor_blob",
                "name": req.get("name", ""),
                "href": req.get("href", ""),
                "blobUrl": blob_url,
                "dispatchedAt": dispatched_at,
                "createdAt": req.get("createdAt"),
                "revokedAt": revoked_at,
                "revokeDelayMs": revoke_delay_ms,
                "revokedBeforeClick": bool(req.get("revokedBeforeClick", False)),
                "byteLen": byte_len,
                "sha256": digest,
                "bytesB64": bytes_b64,
                "mime": req.get("mime", ""),
                "errorEmitted": req.get("errorEmitted"),
                "downloadMode": state.download_mode,
            }
        )

    page.expose_function("__psE2E_bridge_error", _bridge_error)
    page.expose_function("__psE2E_bridge_storeSet", _bridge_store_set)
    page.expose_function("__psE2E_bridge_storeDel", _bridge_store_del)
    page.expose_function("__psE2E_bridge_menuSync", _bridge_menu_sync)
    page.expose_function("__psE2E_bridge_clipboard", _bridge_clipboard)
    page.expose_function("__psE2E_bridge_blobEvent", _bridge_blob_event)
    page.expose_function("__psE2E_bridge_xhr", _bridge_xhr)
    page.expose_function("__psE2E_bridge_xhrDone", _bridge_xhr_done)
    page.expose_function("__psE2E_bridge_download", _bridge_download)
    page.expose_function("__psE2E_bridge_downloadAbort", _bridge_download_abort)
    page.expose_function("__psE2E_bridge_anchorDownload", _bridge_anchor_download)


def finalize_anchor_revoke_delays(state: GmShimState, page: Any) -> None:
    """Refresh ``revokedAt`` and ``revokeDelayMs`` on recorded anchor downloads."""
    blob_info = page.evaluate("() => window.__psE2E ? window.__psE2E.getAllBlobInfo() : {}")
    for url, info in blob_info.items():
        rec = state.blob_events.setdefault(url, {"createdAt": None, "revokedAt": None})
        if info.get("createdAt") is not None:
            rec["createdAt"] = info["createdAt"]
        if info.get("revokedAt") is not None:
            rec["revokedAt"] = info["revokedAt"]
    for dl in state.anchor_downloads:
        burl = dl.get("blobUrl")
        if burl and burl in state.blob_events:
            revoked = state.blob_events[burl].get("revokedAt")
            dl["revokedAt"] = revoked
            if revoked is not None:
                dl["revokeDelayMs"] = float(revoked) - float(dl["dispatchedAt"])

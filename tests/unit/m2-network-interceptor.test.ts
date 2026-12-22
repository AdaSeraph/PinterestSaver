import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  installNetworkInterceptor,
  type InterceptableWindowLike,
  type ResponseLike,
} from '../../src/pinterest/network-interceptor';

const HASH_1 = '11111111111111111111111111111111';
const HASH_2 = '22222222222222222222222222222222';
const HASH_3 = '33333333333333333333333333333333';
const HASH_AVATAR = '44444444444444444444444444444444';

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function makeJsonResponse(
  payload: unknown,
  opts?: { status?: number; url?: string; contentType?: string },
): ResponseLike {
  const status = opts?.status ?? 200;
  const ct = opts?.contentType ?? 'application/json; charset=utf-8';
  return {
    ok: status >= 200 && status < 300,
    status,
    url: opts?.url ?? 'https://www.pinterest.com/resource/PinResource/get/',
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? ct : null),
    },
    clone() {
      return makeJsonResponse(payload, opts);
    },
    async json() {
      return payload;
    },
  };
}

class FakeXhr {
  responseType = '';
  response: unknown = null;
  responseText = '';
  status = 200;
  responseURL = '';
  private headers: Record<string, string> = { 'content-type': 'application/json' };
  private listeners = new Map<string, Array<() => void>>();

  setHeaders(headers: Record<string, string>): void {
    this.headers = headers;
  }

  getResponseHeader(name: string): string | null {
    return this.headers[name.toLowerCase()] ?? null;
  }

  addEventListener(type: string, listener: () => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, listener: () => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(listener);
    if (idx >= 0) arr.splice(idx, 1);
  }

  open(_method: string, url: string): string {
    this.responseURL = url;
    return 'opened';
  }

  send(): string {
    return 'sent';
  }

  emitLoad(): void {
    for (const fn of [...(this.listeners.get('load') ?? [])]) {
      fn();
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('network-interceptor', () => {
  it('passively intercepts fetch JSON responses without delaying or altering returned promise', async () => {
    const originalResponse = makeJsonResponse({
      resource_response: {
        data: {
          id: '123456',
          images: {
            '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_1.toUpperCase()}.jpg` },
            orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_2}.png` },
          },
          pinner: {
            images: {
              '75x75_RS': { url: `https://i.pinimg.com/75x75_RS/aa/bb/${HASH_AVATAR}.jpg` },
            },
          },
        },
      },
    });
    const nativeFetch = vi.fn(() => Promise.resolve(originalResponse));
    const win: InterceptableWindowLike = { fetch: nativeFetch };

    const store = installNetworkInterceptor(win);
    // Double-install returns same store without re-wrapping.
    expect(installNetworkInterceptor(win)).toBe(store);

    const reqPromise = win.fetch!(new URL('https://www.pinterest.com/resource/PinResource/get/'));
    const got = await reqPromise;
    expect(got).toBe(originalResponse);
    await flushMicrotasks();

    // Indexed by numeric ID AND lowercased 32-hex hashes (both preview and orig).
    expect(store.getPin('123456')?.images?.orig?.url).toContain(HASH_2);
    expect(store.getByImageHash(HASH_1)?.id).toBe('123456');
    expect(store.getByImageHash(HASH_2.toUpperCase())?.id).toBe('123456');
    // Avatar crops must NOT be indexed.
    expect(store.getByImageHash(HASH_AVATAR)).toBeUndefined();

    store.uninstall();
    expect(win.fetch).toBe(nativeFetch);
  });

  it('skips non-2xx, non-JSON, and failing clone fetch responses without affecting caller', async () => {
    const non2xx = makeJsonResponse(
      { id: '1', images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.jpg` } } },
      { status: 403 },
    );
    const htmlResp = makeJsonResponse(
      { id: '2', images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_2}.jpg` } } },
      { contentType: 'text/html' },
    );
    const badClone: ResponseLike = {
      ok: true,
      status: 200,
      url: 'https://www.pinterest.com/resource/PinResource/get/',
      headers: { get: () => 'application/json' },
      clone() {
        throw new Error('body already used');
      },
      async json() {
        return {};
      },
    };
    const spoofedHtml = makeJsonResponse(
      { id: '3', images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.jpg` } } },
      { contentType: 'text/html; note=application/json' },
    );
    const spoofedSvg = makeJsonResponse(
      { id: '4', images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_2}.jpg` } } },
      { contentType: 'image/svg+xml; profile="https://example.com/application/json"' },
    );
    const status204 = makeJsonResponse(
      { id: '5', images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.jpg` } } },
      { status: 204 },
    );
    const status205 = makeJsonResponse(
      { id: '6', images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_2}.jpg` } } },
      { status: 205 },
    );
    const queue = [non2xx, htmlResp, spoofedHtml, spoofedSvg, status204, status205, badClone];
    const win: InterceptableWindowLike = {
      fetch: vi.fn(() => Promise.resolve(queue.shift()!)),
    };
    const store = installNetworkInterceptor(win);

    await win.fetch!('https://www.pinterest.com/a');
    await win.fetch!('https://www.pinterest.com/b');
    await win.fetch!('https://www.pinterest.com/s1');
    await win.fetch!('https://www.pinterest.com/s2');
    await win.fetch!('https://www.pinterest.com/204');
    await win.fetch!('https://www.pinterest.com/205');
    expect(await win.fetch!('https://www.pinterest.com/c')).toBe(badClone);
    await flushMicrotasks();

    expect(store.getAll()).toEqual([]);
    store.uninstall();
  });

  it('passively intercepts XHR text/json, skips binary responseTypes, and handles XHR reuse safely', () => {
    const win: InterceptableWindowLike = { XMLHttpRequest: FakeXhr };
    const origOpen = FakeXhr.prototype.open;
    const origSend = FakeXhr.prototype.send;
    const store = installNetworkInterceptor(win);

    const xhr = new FakeXhr();
    expect(xhr.open('GET', 'https://www.pinterest.com/resource/BoardFeedResource/get/')).toBe(
      'opened',
    );
    expect(xhr.send()).toBe('sent');
    xhr.responseType = '';
    xhr.responseText = JSON.stringify({
      id: '9001',
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.jpg` } },
    });
    xhr.emitLoad();
    expect(store.getPin('9001')?.id).toBe('9001');

    // Reused XHR with responseType='json'.
    xhr.open('GET', 'https://www.pinterest.com/resource/PinResource/get/');
    xhr.send();
    xhr.responseType = 'json';
    xhr.response = {
      id: 'e1_reused',
      images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_2}.jpg` } },
    };
    xhr.emitLoad();
    expect(store.getPin('e1_reused')?.id).toBe('e1_reused');

    // Binary responseType must be ignored (no InvalidStateError accessing responseText).
    Object.defineProperty(xhr, 'responseText', {
      configurable: true,
      get() {
        throw new Error('InvalidStateError');
      },
    });
    xhr.open('GET', 'https://www.pinterest.com/resource/blob');
    xhr.send();
    xhr.responseType = 'arraybuffer';
    expect(() => xhr.emitLoad()).not.toThrow();

    // XHR responseType='json' must reject spoofed Content-Type parameters and 204/205.
    xhr.open('GET', 'https://www.pinterest.com/resource/PinResource/get/');
    xhr.send();
    xhr.responseType = 'json';
    xhr.setHeaders({ 'content-type': 'text/html; note=application/json' });
    xhr.response = {
      id: '9002',
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.jpg` } },
    };
    xhr.emitLoad();
    expect(store.getPin('9002')).toBeUndefined();

    // BigInt/circular XHR response must still be deeply cloned so caller mutations cannot corrupt store.
    xhr.setHeaders({ 'content-type': 'application/json' });
    xhr.status = 200;
    const circularPin: Record<string, unknown> = {
      id: '9003',
      extra: BigInt(42),
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.png` } },
    };
    circularPin.self = circularPin;
    xhr.open('GET', 'https://www.pinterest.com/resource/PinResource/get/');
    xhr.send();
    xhr.responseType = 'json';
    xhr.response = circularPin;
    xhr.emitLoad();
    const snap = store.getPin('9003');
    expect(snap?.images?.orig?.url).toContain(HASH_1);
    if (snap?.images?.orig) {
      snap.images.orig.url = 'https://evil.example/mutated.jpg';
    }
    expect(store.getPin('9003')?.images?.orig?.url).toContain(HASH_1);

    // Disposed third-party wrapped open must detach stale listener without throwing or storing.
    const thirdPartyOpen = FakeXhr.prototype.open;
    const wrappedByUs = FakeXhr.prototype.open;
    FakeXhr.prototype.open = function (this: FakeXhr, ...args: unknown[]) {
      return wrappedByUs.apply(this, args as [string, string]);
    };
    xhr.open('GET', 'https://www.pinterest.com/resource/before-uninstall');
    xhr.send();
    store.uninstall();
    expect(() =>
      xhr.open('GET', 'https://www.pinterest.com/resource/after-uninstall'),
    ).not.toThrow();
    // Restore prototype cleanly for subsequent tests.
    FakeXhr.prototype.open = origOpen;
    FakeXhr.prototype.send = origSend;
    expect(thirdPartyOpen).toBe(wrappedByUs);
    // Double-uninstall safe.
    expect(() => store.uninstall()).not.toThrow();
    expect(FakeXhr.prototype.open).toBe(origOpen);
    expect(FakeXhr.prototype.send).toBe(origSend);
  });

  it('enforces LRU eviction with exact reverse hash cleanup and numeric-over-obfuscated ownership', async () => {
    const win: InterceptableWindowLike = {
      fetch: vi.fn((input: string | URL | { url?: string }) => {
        const url =
          typeof input === 'string' ? input : 'href' in input ? input.href : (input.url ?? '');
        const id = new URL(url).searchParams.get('id') ?? '';
        const hash = new URL(url).searchParams.get('hash') ?? HASH_1;
        return Promise.resolve(
          makeJsonResponse({
            id,
            images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${hash}.png` } },
          }),
        );
      }),
    };

    const store = installNetworkInterceptor(win, { maxEntries: 2 });

    // Numeric pin takes precedence over obfuscated pin for HASH_1.
    await win.fetch!(`https://www.pinterest.com/resource/?id=100&hash=${HASH_1}`);
    await flushMicrotasks();
    await win.fetch!(`https://www.pinterest.com/resource/?id=e1_abc&hash=${HASH_1}`);
    await flushMicrotasks();
    expect(store.getByImageHash(HASH_1)?.id).toBe('100');

    // Access '100' so 'e1_abc' becomes oldest and gets evicted when '200' arrives.
    expect(store.getPin('100')?.id).toBe('100');
    await win.fetch!(`https://www.pinterest.com/resource/?id=200&hash=${HASH_2}`);
    await flushMicrotasks();
    expect(store.getPin('e1_abc')).toBeUndefined();
    expect(store.getByImageHash(HASH_1)?.id).toBe('100');
    // Accessing '200' refreshes it to MRU, leaving '100' as LRU.
    expect(store.getPin('200')?.id).toBe('200');

    // Add '300' -> evicts '100' AND cleans up HASH_1 reverse index!
    await win.fetch!(`https://www.pinterest.com/resource/?id=300&hash=${HASH_3}`);
    await flushMicrotasks();
    expect(store.getPin('100')).toBeUndefined();
    expect(store.getByImageHash(HASH_1)).toBeUndefined();
    expect(store.getByImageHash(HASH_2)?.id).toBe('200');

    store.clear();
    expect(store.getAll()).toEqual([]);
    expect(store.getByImageHash(HASH_2)).toBeUndefined();
    store.uninstall();
  });

  it('does not overwrite a third-party fetch wrapper installed after us', () => {
    const nativeFetch = vi.fn(() => Promise.resolve(makeJsonResponse({})));
    const win: InterceptableWindowLike = { fetch: nativeFetch };
    const store = installNetworkInterceptor(win);
    const otherWrapper = vi.fn(() => Promise.resolve(makeJsonResponse({})));
    win.fetch = otherWrapper;

    store.uninstall();
    expect(win.fetch).toBe(otherWrapper);
  });

  it('contains zero bare DOM, GM, or forbidden bundle words', () => {
    const src = stripComments(
      readFileSync(resolve('src/pinterest/network-interceptor.ts'), 'utf8'),
    );
    expect(src).not.toMatch(/\b(?:window|document|location|navigator|unsafeWindow)\b/);
    expect(src).not.toMatch(/\bGM_[A-Za-z0-9_]+\b/);
    expect(src).not.toMatch(/\bjszip\b/i);
  });

  it('skips duplicate-joined non-JSON Content-Type headers without cloning on fetch or ingesting on XHR (NI-CT-DUP-01)', async () => {
    const dupCt = 'application/json; charset=utf-8, text/html';
    const cloneSpy = vi.fn();
    const fetchResponse: ResponseLike = {
      ok: true,
      status: 200,
      url: 'https://www.pinterest.com/resource/PinResource/get/',
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? dupCt : null),
      },
      clone() {
        cloneSpy();
        return makeJsonResponse({
          id: '7771',
          images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.png` } },
        });
      },
      async json() {
        return { id: '7771' };
      },
    };

    const win: InterceptableWindowLike = {
      fetch: vi.fn(() => Promise.resolve(fetchResponse)),
      XMLHttpRequest: FakeXhr,
    };
    const origOpen = FakeXhr.prototype.open;
    const origSend = FakeXhr.prototype.send;
    const store = installNetworkInterceptor(win);

    await win.fetch!('https://www.pinterest.com/resource/PinResource/get/');
    await flushMicrotasks();
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(store.getPin('7771')).toBeUndefined();

    const xhrJson = new FakeXhr();
    xhrJson.setHeaders({ 'content-type': dupCt });
    xhrJson.open('GET', 'https://www.pinterest.com/resource/PinResource/get/');
    xhrJson.send();
    xhrJson.responseType = 'json';
    xhrJson.response = {
      id: '7772',
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_2}.png` } },
    };
    xhrJson.emitLoad();
    expect(store.getPin('7772')).toBeUndefined();

    const xhrText = new FakeXhr();
    xhrText.setHeaders({ 'content-type': dupCt });
    xhrText.open('GET', 'https://www.pinterest.com/resource/PinResource/get/');
    xhrText.send();
    xhrText.responseType = '';
    xhrText.responseText = JSON.stringify({
      id: '7773',
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_3}.png` } },
    });
    xhrText.emitLoad();
    expect(store.getPin('7773')).toBeUndefined();

    store.uninstall();
    FakeXhr.prototype.open = origOpen;
    FakeXhr.prototype.send = origSend;
  });

  it('rejects non-integer and NaN HTTP statuses on both fetch and XHR hooks', async () => {
    let currentFetchStatus = 200.5;
    const cloneSpy = vi.fn();
    const win: InterceptableWindowLike = {
      fetch: vi.fn((_input: string | URL | { url?: string }) =>
        Promise.resolve({
          ok: true,
          status: currentFetchStatus,
          url: 'https://www.pinterest.com/resource/PinResource/get/',
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'content-type' ? 'application/json' : null,
          },
          clone() {
            cloneSpy();
            return makeJsonResponse({
              id: '8881',
              images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_1}.png` } },
            });
          },
          async json() {
            return { id: '8881' };
          },
        }),
      ),
      XMLHttpRequest: FakeXhr,
    };
    const origOpen = FakeXhr.prototype.open;
    const origSend = FakeXhr.prototype.send;
    const store = installNetworkInterceptor(win);

    for (const badStatus of [200.5, Number.NaN]) {
      currentFetchStatus = badStatus;
      await win.fetch!('https://www.pinterest.com/resource/PinResource/get/');
      await flushMicrotasks();

      const xhr = new FakeXhr();
      xhr.status = badStatus;
      xhr.open('GET', 'https://www.pinterest.com/resource/PinResource/get/');
      xhr.send();
      xhr.responseType = 'json';
      xhr.response = {
        id: '8882',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_2}.png` } },
      };
      xhr.emitLoad();
    }

    expect(cloneSpy).not.toHaveBeenCalled();
    expect(store.getPin('8881')).toBeUndefined();
    expect(store.getPin('8882')).toBeUndefined();

    store.uninstall();
    FakeXhr.prototype.open = origOpen;
    FakeXhr.prototype.send = origSend;
  });

  it('prefers newer intercepted PinResource orig.url over stale feed stub while preserving longer carousel_data (G2-04)', async () => {
    let callIdx = 0;
    const payloads = [
      {
        id: '7777',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/aa/${HASH_1}.jpg` } },
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: `https://i.pinimg.com/originals/aa/aa/${HASH_1}.jpg` } } },
            { images: { orig: { url: `https://i.pinimg.com/originals/bb/bb/${HASH_2}.jpg` } } },
            { images: { orig: { url: `https://i.pinimg.com/originals/cc/cc/${HASH_1}.png` } } },
          ],
        },
      },
      {
        id: '7777',
        images: { orig: { url: `https://i.pinimg.com/originals/bb/bb/${HASH_2}.png` } },
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: `https://i.pinimg.com/originals/bb/bb/${HASH_2}.png` } } },
          ],
        },
      },
      {
        id: '7777',
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/aa/${HASH_1}.jpg` } },
      },
    ];
    const win: InterceptableWindowLike = {
      fetch: vi.fn(() => {
        const body = payloads[callIdx++];
        return Promise.resolve(makeJsonResponse(body));
      }),
    };
    const store = installNetworkInterceptor(win);
    await win.fetch!('https://www.pinterest.com/resource/HomefeedResource/get/');
    await flushMicrotasks();
    await win.fetch!('https://www.pinterest.com/resource/PinResource/get/');
    await flushMicrotasks();
    await win.fetch!('https://www.pinterest.com/resource/FeedStub/get/');
    await flushMicrotasks();

    const pin = store.getPin('7777');
    expect(pin?.images?.orig?.url).toBe(`https://i.pinimg.com/originals/bb/bb/${HASH_2}.png`);
    expect(pin?.carousel_data?.carousel_slots).toHaveLength(3);
    store.uninstall();
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type HttpClient, SaverError } from '../../src/core/types';
import {
  createGmHttpClient,
  createPinApiClient,
  derivePwsHandler,
  type GmXhrDetails,
  type GmXhrFn,
  readCsrfTokenFromCookie,
} from '../../src/pinterest/api-client';

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe('createGmHttpClient', () => {
  it('omits Chrome MV3 timeout-breaking options and text responseType, parses headers safely, and keeps finalUrl', async () => {
    const seen: GmXhrDetails[] = [];
    const gmXhr: GmXhrFn = (details) => {
      seen.push(details);
      details.onload?.({
        status: 200,
        finalUrl: 'https://i.pinimg.com/originals/aa/bb/final.png',
        responseHeaders:
          'HTTP/1.1 200 OK\r\nContent-Type: image/png; charset=binary\r\nDate: Mon, 21 Dec 2026 10:00:00 GMT\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n__proto__: polluted\r\n',
        response: new Uint8Array([1, 2, 3]).buffer,
      });
    };

    const client = createGmHttpClient(gmXhr, { defaultTimeoutMs: 12_000 });
    const resp = await client.getBytes(
      'https://i.pinimg.com/originals/aa/bb/start.png',
      undefined,
      {
        'X-Test': '1',
      },
    );

    expect(resp.ok).toBe(true);
    expect(resp.status).toBe(200);
    expect(resp.url).toBe('https://i.pinimg.com/originals/aa/bb/final.png');
    expect(resp.headers['content-type']).toBe('image/png; charset=binary');
    expect(resp.headers['date']).toBe('Mon, 21 Dec 2026 10:00:00 GMT');
    expect(resp.headers['set-cookie']).toBe('a=1, b=2');
    expect(Object.prototype.hasOwnProperty.call(resp.headers, '__proto__')).toBe(false);
    expect(Array.from(resp.body)).toEqual([1, 2, 3]);

    const d = seen[0]!;
    expect(d.timeout).toBe(12_000);
    expect(d.responseType).toBe('arraybuffer');
    expect('fetch' in d).toBe(false);
    expect('anonymous' in d).toBe(false);
    expect('redirect' in d).toBe(false);

    // getText and head omit responseType (never 'text').
    await client.getText('https://www.pinterest.com/');
    expect('responseType' in seen[1]!).toBe(false);
    await client.head('https://www.pinterest.com/');
    expect('responseType' in seen[2]!).toBe(false);
  });

  it('resolves HTTP 403/404/500 as ok: false and disables timeout when set to 0', async () => {
    let lastDetails: GmXhrDetails | undefined;
    const gmXhr: GmXhrFn = (details) => {
      lastDetails = details;
      details.onload?.({ status: 404, responseText: 'Not Found' });
    };
    const client = createGmHttpClient(gmXhr, { defaultTimeoutMs: 0 });
    const resp = await client.getText('https://www.pinterest.com/missing');
    expect(resp.ok).toBe(false);
    expect(resp.status).toBe(404);
    expect(resp.url).toBe('https://www.pinterest.com/missing');
    expect('timeout' in lastDetails!).toBe(false);
  });

  it('enforces pre-abort zero-call, immediate abort with handle.abort, and abort-vs-onload race guard', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const gmZero = vi.fn<GmXhrFn>();
    await expect(
      createGmHttpClient(gmZero).getBytes('https://example.com', preAborted.signal),
    ).rejects.toMatchObject({
      code: 'ABORTED',
    });
    expect(gmZero).not.toHaveBeenCalled();

    const abortSpy = vi.fn();
    let capturedOnload: GmXhrDetails['onload'];
    const controller = new AbortController();
    const gmAsync: GmXhrFn = (details) => {
      capturedOnload = details.onload;
      return { abort: abortSpy };
    };
    const promise = createGmHttpClient(gmAsync).getBytes('https://example.com', controller.signal);
    controller.abort();
    capturedOnload?.({ status: 200, response: new Uint8Array([9]).buffer });
    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(abortSpy).toHaveBeenCalledTimes(1);

    // Synchronous throw maps to NETWORK_ERROR.
    const gmThrow: GmXhrFn = () => {
      throw new Error('boom');
    };
    await expect(createGmHttpClient(gmThrow).getText('https://example.com')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    // Timeout and error callbacks map to NETWORK_ERROR.
    const gmTimeout: GmXhrFn = (d) => {
      d.ontimeout?.();
    };
    await expect(
      createGmHttpClient(gmTimeout).getText('https://example.com'),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    // Synchronous onload with returned AbortHandle MUST NOT call handle.abort().
    const syncOnloadAbortSpy = vi.fn();
    const gmSyncOnload: GmXhrFn = (d) => {
      d.onload?.({ status: 200, responseText: 'ok' });
      return { abort: syncOnloadAbortSpy };
    };
    const okResp = await createGmHttpClient(gmSyncOnload).getText('https://example.com');
    expect(okResp.ok).toBe(true);
    expect(syncOnloadAbortSpy).not.toHaveBeenCalled();

    // Synchronous abort during gmXhrFn returning handle MUST call handle.abort().
    const syncAbortSpy = vi.fn();
    const syncController = new AbortController();
    const gmSyncAbort: GmXhrFn = () => {
      syncController.abort();
      return { abort: syncAbortSpy };
    };
    await expect(
      createGmHttpClient(gmSyncAbort).getText('https://example.com', syncController.signal),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(syncAbortSpy).toHaveBeenCalledTimes(1);

    // Malformed onload(undefined) rejects with NETWORK_ERROR rather than throwing synchronously.
    const gmUndefinedResp: GmXhrFn = (d) => {
      (d.onload as unknown as (r: undefined) => void)(undefined);
    };
    await expect(
      createGmHttpClient(gmUndefinedResp).getBytes('https://example.com'),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});

describe('readCsrfTokenFromCookie & derivePwsHandler', () => {
  it('reads exact csrftoken cookie safely, skips empty cookies, and rejects CR/LF/NUL/CTL injection', () => {
    expect(readCsrfTokenFromCookie('a=1; csrftoken=abc%20123; other=2')).toBe('abc 123');
    expect(readCsrfTokenFromCookie('my_csrftoken=wrong; csrftoken=right')).toBe('right');
    expect(readCsrfTokenFromCookie('csrftoken=; csrftoken=real_token')).toBe('real_token');
    expect(readCsrfTokenFromCookie('csrftoken=bad%0D%0AX-Evil:1')).toBeNull();
    expect(readCsrfTokenFromCookie('csrftoken=abc%00def')).toBeNull();
    expect(readCsrfTokenFromCookie('csrftoken=abc\x1fdef')).toBeNull();
    expect(readCsrfTokenFromCookie('csrftoken=abc\x7fdef')).toBeNull();
    expect(readCsrfTokenFromCookie('')).toBeNull();
  });

  it('derives route-matched X-Pinterest-PWS-Handler values', () => {
    expect(derivePwsHandler('/pin/123456/')).toBe('www/pin/[id].js');
    expect(derivePwsHandler('/search/pins/?q=cat')).toBe('www/search/[scope].js');
    expect(derivePwsHandler('/')).toBe('www/index.js');
    expect(derivePwsHandler('/homefeed/')).toBe('www/index.js');
    expect(derivePwsHandler('/alice/ceramics/')).toBe('www/[username]/[slug].js');
    expect(derivePwsHandler('/alice/')).toBe('www/[username].js');
  });
});

describe('createPinApiClient', () => {
  it('skips obfuscated e1_... and invalid IDs with zero HTTP calls', async () => {
    const getBytes = vi.fn<HttpClient['getBytes']>();
    const client = createPinApiClient({ getBytes });

    expect(await client.fetchPin('e1_abcDEF123')).toBeNull();
    expect(await client.fetchPin('')).toBeNull();
    expect(await client.fetchPin('slug--123')).toBeNull();
    expect(await client.fetchPin('1'.repeat(33))).toBeNull();
    expect(getBytes).not.toHaveBeenCalled();
  });

  it('uses getBytes with required Pinterest headers and strictly matches Pin ID', async () => {
    const pinJson = {
      resource_response: {
        status: 'success',
        http_status: 200,
        data: {
          id: '15762667477554823',
          title: 'Ceramic Vase',
          images: {
            orig: {
              url: 'https://i.pinimg.com/originals/aa/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
            },
          },
        },
      },
    };
    const getBytes = vi.fn<HttpClient['getBytes']>(async () => ({
      ok: true,
      status: 200,
      url: 'https://www.pinterest.com/resource/PinResource/get/',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: encodeUtf8(JSON.stringify(pinJson)),
    }));
    const client = createPinApiClient({ getBytes }, { getCsrfToken: () => 'csrf_tok_123' });

    const pin = await client.fetchPin('15762667477554823', '/alice/ceramics/');
    expect(pin?.title).toBe('Ceramic Vase');
    expect(getBytes).toHaveBeenCalledTimes(1);
    const [calledUrl, , headers] = getBytes.mock.calls[0]!;
    expect(calledUrl).toContain('/resource/PinResource/get/?');
    expect(headers).toEqual({
      'X-Requested-With': 'XMLHttpRequest',
      'X-Pinterest-PWS-Handler': 'www/[username]/[slug].js',
      'X-CSRFToken': 'csrf_tok_123',
    });

    // Throwing getCsrfToken and leading backslash sourcePath are handled safely.
    const safeClient = createPinApiClient(
      { getBytes },
      {
        getCsrfToken: () => {
          throw new Error('SecurityError');
        },
      },
    );
    await safeClient.fetchPin('15762667477554823', '\\\\evil.com');
    const [normalizedUrl, , safeHeaders] = getBytes.mock.calls[1]!;
    expect(new URL(normalizedUrl).searchParams.get('source_url')).toBe('/evil.com');
    expect(safeHeaders).not.toHaveProperty('X-CSRFToken');
  });

  it('gracefully returns null on 403/404/HTML soft-404/XML/malformed JSON/failure envelope and rethrows ABORTED', async () => {
    const cases = [
      { ok: false, status: 403, ct: 'application/json', body: '{}' },
      { ok: false, status: 404, ct: 'text/html', body: '<html>404</html>' },
      { ok: true, status: 200, ct: 'text/html; charset=utf-8', body: '<html>login</html>' },
      { ok: true, status: 200, ct: 'application/xml', body: '<Error/>' },
      { ok: true, status: 200, ct: 'application/json', body: '{bad json' },
      {
        ok: true,
        status: 200,
        ct: 'application/json',
        body: JSON.stringify({ resource_response: { status: 'failure' } }),
      },
      { ok: true, status: 200, ct: 'text/html; note=json', body: '{"id":"12345"}' },
      { ok: true, status: 200, ct: 'text/html, application/json', body: '{"id":"12345"}' },
      { ok: true, status: 200, ct: 'image/jpeg', body: '{"id":"12345"}' },
      { ok: true, status: 200, ct: 'video/mp4', body: '{"id":"12345"}' },
      {
        ok: true,
        status: 200,
        ct: 'application/json; charset=utf-8, text/html',
        body: '{"id":"12345"}',
      },
      {
        ok: true,
        status: 200,
        ct: 'application/json',
        body: JSON.stringify({
          resource_response: {
            data: {
              id: '999',
              images: {
                orig: {
                  url: 'https://i.pinimg.com/originals/aa/bb/11111111111111111111111111111111.jpg',
                },
              },
            },
          },
        }),
      },
    ];
    for (const c of cases) {
      const client = createPinApiClient({
        getBytes: async () => ({
          ok: c.ok,
          status: c.status,
          url: 'https://www.pinterest.com/resource/PinResource/get/',
          headers: { 'content-type': c.ct },
          body: encodeUtf8(c.body),
        }),
      });
      expect(
        await client.fetchPin('12345'),
        `expected null for ${c.status} ${c.ct} ${c.body}`,
      ).toBeNull();
    }

    const abortedClient = createPinApiClient({
      getBytes: async () => {
        throw new SaverError('ABORTED', 'aborted');
      },
    });
    await expect(abortedClient.fetchPin('12345')).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('keeps createGmHttpClient free of fetch/anonymous/redirect flags and zero bare GM_* globals', () => {
    const src = stripComments(readFileSync(resolve('src/pinterest/api-client.ts'), 'utf8'));
    expect(src).not.toMatch(/\bGM_[A-Za-z0-9_]+\b/);
    expect(src).not.toMatch(/\b(?:window|document|location|navigator|unsafeWindow)\b/);
    expect(src).not.toMatch(/\bjszip\b/i);
    expect(src).not.toMatch(/\bfetch\s*:/);
    expect(src).not.toMatch(/\banonymous\s*:/);
    expect(src).not.toMatch(/\bredirect\s*:/);
  });

  it('enforces RFC 9110 quoted-pair escapes, fails closed on unclosed/dangling quotes, and blocks CRLF Content-Type smuggling (AC-CT-SPLIT-01)', async () => {
    const validPinBody = JSON.stringify({
      id: '12345',
      images: {
        orig: {
          url: 'https://i.pinimg.com/originals/aa/bb/11111111111111111111111111111111.jpg',
        },
      },
    });
    const fetchWithCt = async (ct: string) => {
      const client = createPinApiClient({
        getBytes: async () => ({
          ok: true,
          status: 200,
          url: 'https://www.pinterest.com/resource/PinResource/get/',
          headers: { 'content-type': ct },
          body: encodeUtf8(validPinBody),
        }),
      });
      return client.fetchPin('12345');
    };

    // Valid quoted-string params (comma, escaped quote \", triple-backslash escaped quote \\\")
    const accepted = [
      'application/json; profile="a,b"',
      'application/json; x="a\\"b, text/html"',
      'application/json; x="a\\\\\\"b, text/html"',
    ];
    for (const ct of accepted) {
      expect((await fetchWithCt(ct))?.id, `expected accepted for ${ct}`).toBe('12345');
    }

    // Rejected escaped-quote terminators, dangling escapes, unclosed quotes, and duplicate media CTs
    const rejected = [
      'application/json; profile="foo\\"bar", text/html',
      'application/json; p="a\\\\\\"b", text/html',
      'application/json; p="\\"", text/html',
      'application/json; p="\\\\\\"", text/html',
      'application/json; x="a\\\\", text/html',
      'application/json; x="oops, text/html',
      'application/json; x="a\\, text/html',
      'application/json; x="a\\',
    ];
    for (const ct of rejected) {
      expect(await fetchWithCt(ct), `expected null for ${ct}`).toBeNull();
    }

    // End-to-end CRLF duplicate Content-Type smuggling via createGmHttpClient -> createPinApiClient
    const smuggledHttp = createGmHttpClient((details) => {
      details.onload?.({
        status: 200,
        finalUrl: 'https://www.pinterest.com/resource/PinResource/get/',
        responseHeaders: 'Content-Type: application/json; x="oops\r\nContent-Type: text/html\r\n',
        response: encodeUtf8(validPinBody).buffer,
      });
    });
    expect(await createPinApiClient(smuggledHttp).fetchPin('12345')).toBeNull();
  });

  it('skips whitespace-only decoded csrftoken cookies and rejects non-Latin-1 CSRF header values', async () => {
    expect(readCsrfTokenFromCookie('csrftoken=%20; csrftoken=real_token')).toBe('real_token');
    expect(readCsrfTokenFromCookie('csrftoken=%20%09')).toBeNull();
    expect(readCsrfTokenFromCookie('csrftoken=abc\u0100def')).toBeNull();
    expect(readCsrfTokenFromCookie('csrftoken=abc\u0100def; csrftoken=later')).toBeNull();

    const getBytes = vi.fn<HttpClient['getBytes']>(async () => ({
      ok: true,
      status: 200,
      url: 'https://www.pinterest.com/resource/PinResource/get/',
      headers: { 'content-type': 'application/json' },
      body: encodeUtf8('{}'),
    }));
    await createPinApiClient({ getBytes }, { getCsrfToken: () => 'abc\u0100def' }).fetchPin(
      '12345',
    );
    expect(getBytes.mock.calls[0]?.[2]).not.toHaveProperty('X-CSRFToken');
  });

  it('rejects bare CR header splitting and CR/LF Content-Type smuggling (AC-CT-CR-BYPASS-01)', async () => {
    const validPinBody = JSON.stringify({
      resource_response: {
        data: {
          id: '12345',
          images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${'a'.repeat(32)}.png` } },
        },
      },
    });

    const bareCrHttp = createGmHttpClient((details) => {
      details.onload?.({
        status: 200,
        finalUrl: 'https://www.pinterest.com/resource/PinResource/get/',
        responseHeaders: 'Content-Type: application/json; x="a"\rContent-Type: text/html',
        response: encodeUtf8(validPinBody).buffer,
      });
    });
    expect(await createPinApiClient(bareCrHttp).fetchPin('12345')).toBeNull();

    const directCrlfClient: { getBytes: HttpClient['getBytes'] } = {
      async getBytes() {
        return {
          ok: true,
          status: 200,
          url: 'https://www.pinterest.com/resource/PinResource/get/',
          headers: { 'content-type': 'application/json; x="a"\r\nContent-Type: text/html' },
          body: encodeUtf8(validPinBody),
        };
      },
    };
    expect(await createPinApiClient(directCrlfClient).fetchPin('12345')).toBeNull();
  });

  it('rejects with NETWORK_ERROR instead of hanging when onload/onerror getters throw (AC-XHR-SETTLED-HANG-01)', async () => {
    const syncThrowStatus = createGmHttpClient((details) => {
      details.onload?.({
        get status(): number {
          throw new Error('status getter boom');
        },
      });
    });
    await expect(syncThrowStatus.getBytes('https://www.pinterest.com/')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    const asyncThrowStatus = createGmHttpClient((details) => {
      queueMicrotask(() => {
        details.onload?.({
          get status(): number {
            throw new Error('async status getter boom');
          },
        });
      });
    });
    await expect(asyncThrowStatus.getBytes('https://www.pinterest.com/')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    const syncThrowError = createGmHttpClient((details) => {
      details.onerror?.({
        get error(): string {
          throw new Error('err getter boom');
        },
      });
    });
    await expect(syncThrowError.getBytes('https://www.pinterest.com/')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });

  it('rejects C1 controls in CSRF cookies and trims/rejects C1 in getCsrfToken callback (AC-CSRF-C1-WS-01)', async () => {
    expect(readCsrfTokenFromCookie('csrftoken=abc%c2%80def')).toBeNull();
    expect(readCsrfTokenFromCookie('csrftoken=abc%c2%9fdef')).toBeNull();

    for (const badToken of ['   ', '\u00a0', 'abc\u0085def']) {
      const getBytes = vi.fn<HttpClient['getBytes']>(async () => ({
        ok: true,
        status: 200,
        url: 'https://www.pinterest.com/resource/PinResource/get/',
        headers: { 'content-type': 'application/json' },
        body: encodeUtf8('{}'),
      }));
      await createPinApiClient({ getBytes }, { getCsrfToken: () => badToken }).fetchPin('12345');
      expect(getBytes.mock.calls[0]?.[2]).not.toHaveProperty('X-CSRFToken');
    }
  });

  it('rejects non-integer HTTP statuses such as 200.5 in createGmHttpClient and fetchPin (AC-STATUS-NONINT-01)', async () => {
    const validPinBody = JSON.stringify({
      resource_response: {
        data: {
          id: '12345',
          images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${'a'.repeat(32)}.png` } },
        },
      },
    });
    const fractionalHttp = createGmHttpClient((details) => {
      details.onload?.({
        status: 200.5,
        finalUrl: 'https://www.pinterest.com/resource/PinResource/get/',
        responseHeaders: 'Content-Type: application/json',
        response: encodeUtf8(validPinBody).buffer,
      });
    });
    const rawResp = await fractionalHttp.getBytes('https://www.pinterest.com/');
    expect(rawResp.ok).toBe(false);
    expect(await createPinApiClient(fractionalHttp).fetchPin('12345')).toBeNull();

    const directMockClient: { getBytes: HttpClient['getBytes'] } = {
      async getBytes() {
        return {
          ok: true,
          status: 200.5,
          url: 'https://www.pinterest.com/resource/PinResource/get/',
          headers: { 'content-type': 'application/json' },
          body: encodeUtf8(validPinBody),
        };
      },
    };
    expect(await createPinApiClient(directMockClient).fetchPin('12345')).toBeNull();
  });

  it('requires integer 2xx for resource_response.http_status when present (AC-RR-HTTP-STATUS-01)', async () => {
    const makeClient = (httpStatus: unknown) =>
      createPinApiClient({
        async getBytes() {
          return {
            ok: true,
            status: 200,
            url: 'https://www.pinterest.com/resource/PinResource/get/',
            headers: { 'content-type': 'application/json' },
            body: encodeUtf8(
              JSON.stringify({
                resource_response: {
                  http_status: httpStatus,
                  data: {
                    id: '12345',
                    images: {
                      orig: { url: `https://i.pinimg.com/originals/aa/bb/${'a'.repeat(32)}.png` },
                    },
                  },
                },
              }),
            ),
          };
        },
      });

    for (const badStatus of [200.5, 302, 0, -1, '200']) {
      expect(
        await makeClient(badStatus).fetchPin('12345'),
        `status=${String(badStatus)}`,
      ).toBeNull();
    }
    expect((await makeClient(200).fetchPin('12345'))?.id).toBe('12345');
  });
});

import { describe, expect, it } from 'vitest';
import {
  deriveOriginalCandidates,
  EXCLUDED_PINTEREST_SUBDOMAINS,
  extractBoardFromUrl,
  isExcludedPinterestHost,
  isGenuineOriginalImageUrl,
  isPinterestHost,
  parsePinimgUrl,
  parsePinUrl,
  PINTEREST_TLDS,
} from '../../src/core/url-parser';

describe('domain constants and host guards', () => {
  it('exports exactly 45 unique lowercase Pinterest TLDs matching PROJECT.md', () => {
    expect(PINTEREST_TLDS).toHaveLength(45);
    expect(new Set(PINTEREST_TLDS).size).toBe(45);
    for (const tld of PINTEREST_TLDS) {
      expect(tld).toMatch(/^[a-z]+(\.[a-z]+)?$/);
    }
    expect(EXCLUDED_PINTEREST_SUBDOMAINS).toEqual([
      'accounts',
      'business',
      'developers',
      'policy',
      'help',
    ]);
  });

  it('guards excluded Pinterest subdomains across regional TLDs without false positives', () => {
    expect(isExcludedPinterestHost('accounts.pinterest.com')).toBe(true);
    expect(isExcludedPinterestHost('ACCOUNTS.PINTEREST.CO.UK.')).toBe(true);
    expect(isExcludedPinterestHost('business.pinterest.de')).toBe(true);
    expect(isExcludedPinterestHost('developers.pinterest.fr')).toBe(true);
    expect(isExcludedPinterestHost('policy.pinterest.jp')).toBe(true);
    expect(isExcludedPinterestHost('help.pinterest.se')).toBe(true);
    expect(isExcludedPinterestHost('www.accounts.pinterest.com')).toBe(true);

    expect(isExcludedPinterestHost('www.pinterest.com')).toBe(false);
    expect(isExcludedPinterestHost('pinterest.com')).toBe(false);
    expect(isExcludedPinterestHost('jp.pinterest.com')).toBe(false);
    expect(isExcludedPinterestHost('myaccounts.pinterest.com')).toBe(false);
    expect(isExcludedPinterestHost('accounts-fake.pinterest.com')).toBe(false);
    expect(isExcludedPinterestHost('accounts.evil.com')).toBe(false);
    expect(isExcludedPinterestHost('accounts.pinterest.invalid')).toBe(false);
    expect(isExcludedPinterestHost('accounts.pinterest.com..')).toBe(false);
    expect(isExcludedPinterestHost('')).toBe(false);

    expect(isPinterestHost('www.pinterest.co.uk')).toBe(true);
    expect(isPinterestHost('pinterest.se')).toBe(true);
    expect(isPinterestHost('evil.com')).toBe(false);
  });
});

describe('parsePinUrl', () => {
  it('parses numeric, SEO multi-dash, percent-encoded, subpath, and obfuscated e1_ pin URLs', () => {
    expect(parsePinUrl('/pin/123456789012345678/')).toEqual({
      kind: 'numeric',
      id: '123456789012345678',
      rawUrl: '/pin/123456789012345678/',
    });

    expect(
      parsePinUrl('https://www.pinterest.de/pin/foo--bar--15762667477554823/sent/?invite_code=x#t'),
    ).toEqual({
      kind: 'numeric',
      id: '15762667477554823',
      slug: 'foo--bar',
      rawUrl: 'https://www.pinterest.de/pin/foo--bar--15762667477554823/sent/?invite_code=x#t',
    });

    expect(parsePinUrl('/pin/c%C3%A9ramique--12345/feedback/')).toEqual({
      kind: 'numeric',
      id: '12345',
      slug: 'céramique',
      rawUrl: '/pin/c%C3%A9ramique--12345/feedback/',
    });

    expect(parsePinUrl('/pin/100%25--123456789/')).toEqual({
      kind: 'numeric',
      id: '123456789',
      slug: '100%',
      rawUrl: '/pin/100%25--123456789/',
    });

    expect(parsePinUrl('/pin/my%20mug--12345/')).toEqual({
      kind: 'numeric',
      id: '12345',
      slug: 'my mug',
      rawUrl: '/pin/my%20mug--12345/',
    });

    expect(parsePinUrl('https://au.pinterest.com/pin/e1_AbCdEf-_0123/')).toEqual({
      kind: 'obfuscated',
      id: 'e1_AbCdEf-_0123',
      rawUrl: 'https://au.pinterest.com/pin/e1_AbCdEf-_0123/',
    });

    expect(parsePinUrl('/pin/mug--e1_AbCdEf-_0123/')).toEqual({
      kind: 'obfuscated',
      id: 'e1_AbCdEf-_0123',
      slug: 'mug',
      rawUrl: '/pin/mug--e1_AbCdEf-_0123/',
    });
  });

  it('rejects non-pin paths, invalid IDs, unsafe schemes, userinfo, ports, and excluded hosts', () => {
    const invalidUrls = [
      '',
      '/pin/',
      '/pin/edit/',
      '/pin/create/',
      '/pin/settings/',
      '/pin/e1_/',
      '/pin/123abc/',
      '/pin/foo--bar/',
      '/pin/slug--edit/',
      '/pin/123%2f456/',
      '/user/pin/12345/',
      'https://www.pinterest.com//pin/12345/',
      'https://evil.com/pin/12345/',
      '//evil.com/pin/12345/',
      '//www.pinterest.com/pin/12345/',
      'javascript:alert(1)',
      'data:text/html,hi',
      'pin/12345/',
      'https://@www.pinterest.com/pin/12345/',
      'https://user:pass@www.pinterest.com/pin/12345/',
      'https://www.pinterest.com:443/pin/12345/',
      'https://accounts.pinterest.com/pin/12345/',
      'https://help.pinterest.jp/pin/12345/',
      'https://www.pinterest.com/pin/12345\\extra/',
      'https://www.pinterest.com/pin/--123456789/',
      'https://www.pinterest.com/pin/..--123456789/',
      'https://www.pinterest.com/pin/.--123456789/',
      'https://www.pinterest.com/pin/%25%32%65--123456789/',
      'https://www.pinterest.com/pin/%25%32%65%25%32%65--123456789/',
      'https://www.pinterest.com/pin/%20--123456789/',
      // N5: Fail closed on encoded separators, malformed %, and line separator
      '/pin/bad%E0%A4%A--12345/',
      '/pin/foo%25%32%66bar--123456789/',
      '/pin/foo%25%35%63bar--123456789/',
      '/pin/foo%25%30%30bar--123456789/',
      '/pin/%25%30%30%E0%A4%A--123456789/',
      '/pin/%25%32%65%E0%A4%A--123456789/',
      '/pin/%25%32%66%E0%A4%A--123456789/',
      '/pin/a%E2%80%A8b--123456789/',
    ];

    for (const url of invalidUrls) {
      expect(parsePinUrl(url), `expected null for ${url}`).toBeNull();
    }
  });
});

describe('isGenuineOriginalImageUrl', () => {
  it('accepts genuine https://*.pinimg.com/originals/ image URLs including tiny fixture names', () => {
    const valid = [
      'https://i.pinimg.com/originals/aa/bb/cc/0123456789abcdef0123456789abcdef.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/sample.jpeg',
      'https://i.pinimg.com/originals/aa/bb/cc/sample.png',
      'https://i.pinimg.com/originals/aa/bb/cc/sample.webp',
      'https://i.pinimg.com/originals/aa/bb/cc/sample.gif',
      'https://i.pinimg.com/originals/aa/bb/cc/sample.avif',
      'https://i.pinimg.com/originals/aa/bb/cc/SAMPLE.JPG',
      'https://i.pinimg.com/originals/aa/bb/cc/2x2_alpha.png',
      'https://s-media-cache-ak0.pinimg.com/originals/direct.png',
      'https://i.pinimg.com/originals/aa/bb/cc/photo.jpg?cachebuster=1',
      // N4: Legitimate _rs/-rs/.rs names, hex/dimension-like prefixes, and valid %25 literal %
      'https://i.pinimg.com/originals/aa/bb/cc/porsche_911_rs.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/red_rs_car.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/car-rs-2026.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/my_rs.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.rs.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/0xdeadbeef.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/photo_2026.jpg',
      'https://i.pinimg.com/originals/cars_rs_2026/aa/bb/hash.jpg',
      'https://i.pinimg.com/originals/foo_rs/aa/bb/hash.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/100%25.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=100%25',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=50%25%20off',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?label=cats%26dogs',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=metadata:abc',
    ];
    for (const url of valid) {
      expect(isGenuineOriginalImageUrl(url), `expected true for ${url}`).toBe(true);
    }
  });

  it('rejects thumbnails, spoofs, traversal, encodings, userinfo, ports, bad hosts, and bad queries', () => {
    const invalid = [
      '',
      ' https://i.pinimg.com/originals/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/a.jpg ',
      'http://i.pinimg.com/originals/aa/bb/cc/a.jpg',
      'https://pinimg.com/originals/aa/bb/cc/a.jpg',
      'https://i.pinimg.com./originals/aa/bb/cc/a.jpg',
      'https://i.pinimg.com.evil.com/originals/aa/bb/cc/a.jpg',
      'https://evil-pinimg.com/originals/aa/bb/cc/a.jpg',
      'https://notpinimg.com/originals/aa/bb/cc/a.jpg',
      'https://user:pass@i.pinimg.com/originals/aa/bb/cc/a.jpg',
      'https://@i.pinimg.com/originals/aa/bb/cc/a.jpg',
      'https://i.pinimg.com:443/originals/aa/bb/cc/a.jpg',
      'https://i.pinimg.com:8443/originals/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/Originals/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/1200x/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/736x/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/564x/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/474x/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/236x/aa/bb/cc/a.jpg',
      'https://i.pinimg.com/vwebp/736x/aa/bb/cc/a.webp',
      'https://i.pinimg.com/originals/../736x/a.jpg',
      'https://i.pinimg.com/originals/%2e%2e/736x/a.jpg',
      'https://i.pinimg.com/originals/%252e%252e/736x/a.jpg',
      'https://i.pinimg.com/originals/%2f736x/a.jpg',
      'https://i.pinimg.com/originals/%5c736x/a.jpg',
      'https://i.pinimg.com/originals/a%00.jpg',
      'https://i.pinimg.com//originals/a.jpg',
      'https://i.pinimg.com/originals//a.jpg',
      'https://i.pinimg.com/originals/736x/a.jpg',
      'https://i.pinimg.com/originals/1200x/a.jpg',
      'https://i.pinimg.com/originals/6x6/a.jpg',
      'https://i.pinimg.com/originals/%37%33%36%78/a.jpg',
      'https://i.pinimg.com/originals/%2537%2533%2536%2578/a.jpg',
      'https://i.pinimg.com/originals/vwebp/a.webp',
      'https://i.pinimg.com/originals/%76%77%65%62%70/a.webp',
      'https://i.pinimg.com/originals/avatars/a.jpg',
      'https://i.pinimg.com/originals/videos/a.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/a_140x140_RS.jpg',
      'https://i.pinimg.com/originals/140x140_RS/a.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/736x.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_736x.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash-1200x.png',
      'https://i.pinimg.com/originals/a.jpg?w=736',
      'https://i.pinimg.com/originals/a.jpg?resize=236x',
      'https://i.pinimg.com/originals/a.jpg?orig=/originals/b.jpg',
      'https://i.pinimg.com/originals/a.jpg?foo=736x',
      'https://i.pinimg.com/originals/a.jpg?foo=%2f736x%2fa.jpg',
      'https://i.pinimg.com/originals/a.jpg?format=webp',
      'https://i.pinimg.com/originals/a.jpg?x=%00',
      'https://i.pinimg.com/736x/a.jpg?orig=/originals/a.jpg',
      'https://i.pinimg.com/originals/a.svg',
      'https://i.pinimg.com/originals/a.mp4',
      'https://i.pinimg.com/originals/a.jpg.html',
      'https://i.pinimg.com/originals/a',
      'https://i.pinimg.com/originals/a\\b.jpg',
      'https://i.pinimg.com/originals/.hidden.jpg',
      // A1: Video and static CDN hosts
      'https://v.pinimg.com/originals/aa/bb/cc/hash.jpg',
      'https://v1.pinimg.com/originals/aa/bb/cc/hash.jpg',
      'https://v2.pinimg.com/originals/aa/bb/cc/hash.jpg',
      'https://s.pinimg.com/originals/aa/bb/cc/hash.jpg',
      'https://s1.pinimg.com/originals/aa/bb/cc/hash.jpg',
      // A2: Size/RS dir and stem variants
      'https://i.pinimg.com/originals/0x/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x-rs/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x_123/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x_abc_123/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/75x75-RS/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.736x.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_75x75_rs2.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_75x75-rs.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_100x100.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_1080x.jpg',
      // A3: Deep multi-pass percent-encoding fails closed
      'https://i.pinimg.com/originals/%252525252537%252525252533%252525252536%252525252578/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/%25252525252537%25252525252533%25252525252536%25252525252578/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/%252525252561%252525252576%252525252561%252525252574%252525252561%252525252572%252525252573/foo.jpg',
      // A4: Query spoof gaps
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=736x.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=foo:736x',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?foo=1200x.webp',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=%2537%2533%2536%2578',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?foo=%25%30%30',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=https://evil.com/img.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=//evil.com/img.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?foo=%252f736x%252fa.jpg',
      // A6: Nested originals and invisible/bidi/C1 controls
      'https://i.pinimg.com/originals/originals/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash\u200b.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/\u202ehash.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash\u0085.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash%E2%80%8B.jpg',
      // N3: Non-standard delimiters on size/RS dirs and stems
      'https://i.pinimg.com/originals/736x.rs/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x:rs/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x~1/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x(1)/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x+rs/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x!1/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x.webp/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x.tmp/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/75x75.RS/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_736x!1.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_736x~1.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_736x;1.jpg',
      // N4: Malformed raw % and double-encoded invalid UTF-8 still fail closed
      'https://i.pinimg.com/originals/aa/bb/cc/100%.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=100%',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=100%25%2',
      'https://i.pinimg.com/originals/aa/bb/cc/%25E0%25A4%25A.jpg',
      // N6: Backslashes, smuggled params, schemes, and WJ invisible char
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=foo%5cbar',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=foo%25%35%63bar',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=https:%5c%5cevil.com/a',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=1%26w=100',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=1%26w%3D100',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=1%3Bresize=736',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?1%26w=100',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?%20w=736',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=data:image/svg+xml,<svg/>',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=javascript:alert(1)',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.jpg?x=j%61vascript:alert(1)',
      'https://i.pinimg.com/originals/aa/bb/cc/hash\u2060.jpg',
    ];

    for (const url of invalid) {
      expect(isGenuineOriginalImageUrl(url), `expected false for ${url}`).toBe(false);
    }
  });
});

describe('parsePinimgUrl and deriveOriginalCandidates', () => {
  it('parses pinimg variants accurately and flags spoofed originals as non-original', () => {
    expect(parsePinimgUrl('https://i.pinimg.com/originals/aa/bb/cc/hash.png#frag')).toEqual({
      isOriginal: true,
      variant: 'originals',
      shardPath: 'aa/bb/cc',
      hash: 'hash',
      ext: 'png',
      normalizedUrl: 'https://i.pinimg.com/originals/aa/bb/cc/hash.png',
    });

    expect(parsePinimgUrl('https://i.pinimg.com/736x/aa/bb/cc/hash.jpeg')).toEqual({
      isOriginal: false,
      variant: '736x',
      shardPath: 'aa/bb/cc',
      hash: 'hash',
      ext: 'jpeg',
      normalizedUrl: 'https://i.pinimg.com/736x/aa/bb/cc/hash.jpeg',
    });

    expect(parsePinimgUrl('https://i.pinimg.com/originals/736x/aa/bb/hash.jpg')).toMatchObject({
      isOriginal: false,
      variant: 'originals/736x',
      shardPath: 'aa/bb',
      hash: 'hash',
      ext: 'jpg',
    });

    expect(
      parsePinimgUrl('https://i.pinimg.com/originals/736x.rs/aa/bb/cc/hash.jpg'),
    ).toMatchObject({
      isOriginal: false,
      variant: 'originals/736x.rs',
    });

    expect(parsePinimgUrl('https://i.pinimg.com/vwebp/736x/aa/bb/cc/hash.webp')).toMatchObject({
      isOriginal: false,
      variant: 'vwebp',
      shardPath: 'aa/bb/cc',
    });

    expect(parsePinimgUrl('https://i.pinimg.com/originals/video.mp4')).toBeNull();
    expect(parsePinimgUrl('https://example.com/736x/aa/bb/cc/hash.jpg')).toBeNull();
  });

  it('derives deduplicated valid HTTPS originals candidates normalizing .jpeg -> .jpg', () => {
    const fromJpeg = deriveOriginalCandidates('http://i.pinimg.com/736x/aa/bb/cc/h.jpeg');
    expect(fromJpeg).toEqual([
      'https://i.pinimg.com/originals/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/h.png',
      'https://i.pinimg.com/originals/aa/bb/cc/h.gif',
      'https://i.pinimg.com/originals/aa/bb/cc/h.webp',
    ]);
    expect(new Set(fromJpeg).size).toBe(fromJpeg.length);
    expect(fromJpeg.every(isGenuineOriginalImageUrl)).toBe(true);

    const fromPng = deriveOriginalCandidates('https://i.pinimg.com/1200x/aa/bb/cc/h.png');
    expect(fromPng[0]).toBe('https://i.pinimg.com/originals/aa/bb/cc/h.png');
    expect(fromPng).toHaveLength(4);
    expect(fromPng.every(isGenuineOriginalImageUrl)).toBe(true);

    const fromAvif = deriveOriginalCandidates('https://i.pinimg.com/564x/h.avif');
    expect(fromAvif[0]).toBe('https://i.pinimg.com/originals/h.avif');
    expect(fromAvif).toHaveLength(5);
    expect(fromAvif.every(isGenuineOriginalImageUrl)).toBe(true);

    const fromRsName = deriveOriginalCandidates(
      'https://i.pinimg.com/736x/cars_rs_2026/porsche_911_rs.jpg',
    );
    expect(fromRsName).toHaveLength(4);
    expect(fromRsName.every(isGenuineOriginalImageUrl)).toBe(true);
  });

  it('returns [] for vwebp, avatars, video hosts, _RS, square/fixed crops, and spoofed originals', () => {
    const blocked = [
      'https://i.pinimg.com/vwebp/736x/aa/bb/cc/h.webp',
      'https://i.pinimg.com/736x/vwebp/aa/bb/cc/h.webp',
      'https://i.pinimg.com/avatars/user_140.jpg',
      'https://i.pinimg.com/75x75_RS/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/140x140_RS/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/280x280_RS/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/60x60/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/200x150/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/600x315/aa/bb/cc/h.jpg',
      'https://v.pinimg.com/736x/aa/bb/cc/h.jpg',
      'https://v1.pinimg.com/736x/aa/bb/cc/h.jpg',
      'https://s.pinimg.com/736x/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/0x/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/736x-rs/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash.736x.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/hash_75x75-rs.jpg',
      'https://i.pinimg.com./736x/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/originals/736x/aa/bb/cc/h.jpg',
      'https://i.pinimg.com/originals/aa/bb/cc/h.jpg?resize=736x',
      'https://i.pinimg.com/736x/736x.rs/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/736x/75x75.RS/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/736x/736x.webp/aa/bb/cc/hash.jpg',
      'https://i.pinimg.com/736x/aa/bb/cc/hash_75x75_rs2.jpg',
      'https://i.pinimg.com/736x/aa/bb/cc/hash_736x!1.jpg',
      'https://example.com/736x/aa/bb/cc/h.jpg',
    ];
    for (const url of blocked) {
      expect(deriveOriginalCandidates(url), `expected [] for ${url}`).toEqual([]);
    }
  });
});

describe('extractBoardFromUrl', () => {
  it('extracts board and optional section slug and omits reserved third segments like more-ideas', () => {
    expect(extractBoardFromUrl('/alice/ceramics/')).toEqual({
      username: 'alice',
      boardSlug: 'ceramics',
    });
    expect(extractBoardFromUrl('https://www.pinterest.fr/alice/ceramics/vases/')).toEqual({
      username: 'alice',
      boardSlug: 'ceramics',
      sectionSlug: 'vases',
    });
    expect(extractBoardFromUrl('/alice/ceramics/more-ideas/')).toEqual({
      username: 'alice',
      boardSlug: 'ceramics',
    });
    expect(extractBoardFromUrl('/alice/c%C3%A9ramique/')).toEqual({
      username: 'alice',
      boardSlug: 'céramique',
    });
    expect(extractBoardFromUrl('https://www.pinterest.com/alice/100%25/')).toEqual({
      username: 'alice',
      boardSlug: '100%',
    });
  });

  it('rejects reserved routes, wrong segment counts, non-Pinterest hosts, double slashes, control/invisible chars, malformed %, and encoded traversal', () => {
    const rejected = [
      '/',
      '/alice/',
      '/alice//board/',
      '/alice/board/section/extra/',
      '/alice/_saved/',
      '/alice/followers/',
      '/pin/12345/',
      '/search/pins/',
      '/ideas/ceramics/',
      '/alice/..%2fboard/',
      '/alice/%25%32%65%25%32%65/',
      '/%25%32%65%25%32%65/cats/',
      '/%20/%20/',
      '/alice/cats%0a/',
      '/alice/cats%0d/',
      '/alice/cats%09/',
      '/alice/cats%85/',
      '/alice/cats%E2%80%8B/',
      '/alice/%E0%A4%A/',
      '/%E0%A4%A/cats/',
      '/alice/cats/%E0%A4%A/',
      'https://evil.com/alice/board/',
      'https://accounts.pinterest.com/alice/board/',
      // N4/N6: malformed %, leading //, dot-only ..., and invisible/line-separator chars
      '/alice/cats%2/',
      'https://www.pinterest.com//alice/board/',
      'https://www.pinterest.com///alice/board/',
      'https://www.pinterest.com/alice/.../',
      '/alice/cats%E2%80%A8/',
      '/alice/cats%E2%80%A9/',
      '/alice/cats%E2%81%A0/',
      '/alice/cats%C2%AD/',
    ];
    for (const url of rejected) {
      expect(extractBoardFromUrl(url), `expected null for ${url}`).toBeNull();
    }
  });
});

describe('M6 Phase 2 adversarial regressions', () => {
  it('parses e1_ IDs containing -- without splitting while keeping numeric SEO slugs intact (G2-02)', () => {
    expect(parsePinUrl('/pin/e1_abc--def/')).toEqual({
      kind: 'obfuscated',
      id: 'e1_abc--def',
      rawUrl: '/pin/e1_abc--def/',
    });
    expect(parsePinUrl('/pin/e1_abc--12345/')).toEqual({
      kind: 'obfuscated',
      id: 'e1_abc--12345',
      rawUrl: '/pin/e1_abc--12345/',
    });
    expect(parsePinUrl('/pin/e1_abc--e1_def/')).toEqual({
      kind: 'obfuscated',
      id: 'e1_abc--e1_def',
      rawUrl: '/pin/e1_abc--e1_def/',
    });
    expect(parsePinUrl('/pin/seo-slug--e1_abc--def/')).toEqual({
      kind: 'obfuscated',
      id: 'e1_abc--def',
      slug: 'seo-slug',
      rawUrl: '/pin/seo-slug--e1_abc--def/',
    });
    expect(parsePinUrl('/pin/foo--bar--e1_abc--def/')).toEqual({
      kind: 'obfuscated',
      id: 'e1_abc--def',
      slug: 'foo--bar',
      rawUrl: '/pin/foo--bar--e1_abc--def/',
    });
    expect(parsePinUrl('/pin/my--e1_shirt--12345/')).toEqual({
      kind: 'numeric',
      id: '12345',
      slug: 'my--e1_shirt',
      rawUrl: '/pin/my--e1_shirt--12345/',
    });
    expect(parsePinUrl('/pin/--e1_abc--def/')).toBeNull();
  });

  it('rejects raw literal dot, dot-dot, and double-slash path segments in Pinterest page URLs (G2-06)', () => {
    expect(parsePinUrl('/pin/12345/../67890/')).toBeNull();
    expect(parsePinUrl('/other/../pin/12345/')).toBeNull();
    expect(parsePinUrl('/pin/edit/../12345/')).toBeNull();
    expect(parsePinUrl('/pin/./12345/')).toBeNull();
    expect(parsePinUrl('https://www.pinterest.com/pin/12345/../67890/')).toBeNull();
    expect(parsePinUrl('https://www.pinterest.com/pin//12345/')).toBeNull();
    expect(extractBoardFromUrl('/user/../user/board/')).toBeNull();
    expect(extractBoardFromUrl('/user/./board/')).toBeNull();
    expect(parsePinUrl('https://www.pinterest.com/pin/12345/?url=https://evil.com/a//b')).toEqual({
      kind: 'numeric',
      id: '12345',
      rawUrl: 'https://www.pinterest.com/pin/12345/?url=https://evil.com/a//b',
    });
  });

  it('rejects resize_w, resize_h, ext, f query keys, size tokens in query keys, and semicolon path fragments on originals/ (G2-08)', () => {
    const base = 'https://i.pinimg.com/originals/aa/bb/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg';
    const blocked = [
      `${base}?resize_w=236`,
      `${base}?resize_h=236`,
      `${base}?ext=webp`,
      `${base}?f=avif`,
      `${base}?.736x`,
      `${base}?%37%33%36%78`,
      'https://i.pinimg.com/originals/aa;736x/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
      'https://i.pinimg.com/originals/aa;vwebp/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg',
    ];
    for (const url of blocked) {
      expect(isGenuineOriginalImageUrl(url), `expected false for ${url}`).toBe(false);
    }
    expect(isGenuineOriginalImageUrl(base)).toBe(true);
    expect(isGenuineOriginalImageUrl(`${base}?utm_source=test`)).toBe(true);
  });

  it('rejects percent-encoded dot traversal sequences in parsePinUrl and extractBoardFromUrl (C4-01)', () => {
    for (const badPin of [
      '/pin/12345/%2e/67890/',
      '/pin/12345/%2E/67890/',
      '/pin/12345/%2e%2e/67890/',
      '/pin/12345/.%2e/67890/',
      '/pin/12345/%252e%252e/67890/',
      'https://www.pinterest.com/pin/12345/%2e%2e/67890/',
    ]) {
      expect(parsePinUrl(badPin), `expected null for ${badPin}`).toBeNull();
    }
    for (const badBoard of [
      '/user/%2e%2e/alice/ceramics/',
      '/user/.%2e/alice/ceramics/',
      '/alice/%2E/ceramics/',
      '/alice/ceramics/%252e%252e/other/',
    ]) {
      expect(extractBoardFromUrl(badBoard), `expected null for ${badBoard}`).toBeNull();
    }
  });
});

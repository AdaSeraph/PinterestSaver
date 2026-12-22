import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type DocLike,
  type ElementLike,
  extractAllPinsFromPayload,
  extractJsonLdMeta,
  extractMediaDescriptors,
  extractOgMeta,
  extractPinFromPayload,
  extractPinsFromDocument,
  mergeRawPinData,
  resolvePinId,
} from '../../src/pinterest/json-extractor';

function makeElement(opts: {
  id?: string;
  textContent?: string | null;
  attrs?: Record<string, string>;
}): ElementLike {
  return {
    id: opts.id,
    textContent: opts.textContent ?? null,
    getAttribute(name: string): string | null {
      return opts.attrs?.[name] ?? null;
    },
  };
}

function makeDoc(
  selectors: Record<string, ElementLike[]>,
  byId?: Record<string, ElementLike>,
): DocLike {
  return {
    getElementById(id: string): ElementLike | null {
      return byId?.[id] ?? null;
    },
    querySelector(selector: string): ElementLike | null {
      return selectors[selector]?.[0] ?? null;
    },
    querySelectorAll(selector: string): ArrayLike<ElementLike> {
      return selectors[selector] ?? [];
    },
  };
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const HASH_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HASH_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('json-extractor pin extraction and filtering', () => {
  it('resolves numeric and obfuscated e1_... IDs and falls back to entityId', () => {
    expect(resolvePinId({ id: '15762667477554823' })).toBe('15762667477554823');
    expect(resolvePinId({ id: 123456 })).toBe('123456');
    expect(resolvePinId({ id: 'e1_abcDEF-123_xyz' })).toBe('e1_abcDEF-123_xyz');
    expect(resolvePinId({ id: 'UGluOjEyMzQ=', entityId: '987654321' })).toBe('987654321');
    expect(resolvePinId({ id: -5 })).toBeNull();
    expect(resolvePinId({ id: 1.5 })).toBeNull();
    expect(resolvePinId({ id: 'not-a-pin-id' })).toBeNull();
  });

  it('rejects Board, User, Notification, Comment, Avatar, and nested carousel slots', () => {
    const payload = {
      board: {
        id: '100',
        type: 'board',
        pin_count: 42,
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      user: {
        id: '200',
        username: 'artist',
        follower_count: 10,
        images: { '75x75_RS': { url: `https://i.pinimg.com/75x75_RS/aa/bb/${HASH_A}.jpg` } },
      },
      avatarOnly: {
        id: '201',
        images: { '75x75_RS': { url: `https://i.pinimg.com/75x75_RS/aa/bb/${HASH_A}.jpg` } },
      },
      comment: {
        id: '300',
        pin_id: '555',
        text: 'nice!',
      },
      notification: {
        id: '400',
        notification_type: 'save',
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      realPin: {
        id: '555',
        type: 'pin',
        title: 'Real Carousel',
        carousel_data: {
          carousel_slots: [
            {
              id: '55501',
              images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png` } },
            },
            {
              id: '55502',
              images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_B}.jpg` } },
            },
          ],
        },
      },
    };

    const all = extractAllPinsFromPayload(payload);
    expect(all).toHaveLength(1);
    expect(all[0]?.id).toBe('555');
    expect(all[0]?.title).toBe('Real Carousel');
    // Strict targetPinId rejects non-matching, empty, and whitespace-only IDs.
    expect(extractPinFromPayload(payload, '55501')).toBeNull();
    expect(extractPinFromPayload(payload, '')).toBeNull();
    expect(extractPinFromPayload(payload, '   ')).toBeNull();
    expect(extractPinFromPayload(payload, '555')?.id).toBe('555');

    // Non-pinimg URLs under 'orig', non-Pin __typename, and comment/notification objects with pin_id + images.
    const noisyPayload = {
      nonPinimgOrig: {
        id: '23',
        full_name: 'Dave',
        images: { orig: { url: 'https://example.com/avatar.jpg' } },
      },
      graphQlBoard: {
        id: '24',
        __typename: 'Board',
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      commentWithImage: {
        id: '40',
        pin_id: '999',
        text: 'Great pin!',
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      samePinId: {
        id: '50',
        pin_id: '50',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
      },
    };
    const filtered = extractAllPinsFromPayload(noisyPayload);
    expect(filtered.map((p) => p.id)).toEqual(['50']);
  });

  it('merges duplicate Pin entries encountered in the same payload without losing orig or board', () => {
    const payload = {
      stub: {
        id: '777',
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      detailed: {
        id: '777',
        title: 'Detailed Title',
        board: { name: 'Ceramics' },
        images: {
          orig: {
            url: `https://i.pinimg.com/originals/aa/bb/${HASH_B}.png`,
            width: 2000,
            height: 3000,
          },
        },
      },
    };

    const pin = extractPinFromPayload(payload, '777');
    expect(pin?.title).toBe('Detailed Title');
    expect(pin?.board?.name).toBe('Ceramics');
    expect(pin?.images?.orig?.url).toBe(`https://i.pinimg.com/originals/aa/bb/${HASH_B}.png`);
    expect(pin?.images?.['736x']?.url).toBe(`https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`);
  });

  it('handles circular references and maxNodes/maxDepth limits safely', () => {
    const root: Record<string, unknown> = {
      nested: {
        deep: {
          pin: {
            id: '900',
            images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
          },
        },
      },
    };
    root.self = root;

    expect(extractPinFromPayload(root, '900', { maxDepth: 1 })).toBeNull();
    expect(extractPinFromPayload(root, '900', { maxDepth: 10 })?.id).toBe('900');
    expect(extractAllPinsFromPayload(root, { maxNodes: 1 })).toEqual([]);

    // Hostile throwing getter inside matched Pin & revoked Proxy must never crash.
    const hostilePin = new Proxy(
      {
        id: '123',
        title: 'ok',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
      },
      {
        get(target, prop) {
          if (prop === 'title') {
            throw new Error('title getter boom inside mergeRawPinData');
          }
          return Reflect.get(target, prop);
        },
      },
    );
    expect(() => extractAllPinsFromPayload({ wrap: hostilePin })).not.toThrow();

    const { proxy: revoked, revoke } = Proxy.revocable({ a: 1 }, {});
    revoke();
    expect(extractAllPinsFromPayload([revoked])).toEqual([]);
    expect(extractPinFromPayload(revoked)).toBeNull();

    // Sparse array with huge index must find item immediately without iterating holes.
    const sparse: unknown[] = [];
    sparse[10_000_000] = {
      id: '888',
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
    };
    expect(extractPinFromPayload(sparse, '888')?.id).toBe('888');

    // Huge dense sibling array is capped by maxQueue and never throws/stalls.
    const big = Array.from({ length: 5000 }, (_, i) => ({
      id: String(10000 + i),
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
    }));
    const capped = extractAllPinsFromPayload(big, { maxNodes: 10 });
    expect(capped.length).toBeLessThanOrEqual(10);
  });

  it('extracts and merges pins from SSR priority buckets and data-relay-response attribute/text', () => {
    const propsEl = makeElement({
      id: '__PWS_INITIAL_PROPS__',
      textContent: JSON.stringify({
        pin: {
          id: '111',
          title: 'From Initial Props',
          images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_B}.png` } },
        },
      }),
    });
    const pwsEl = makeElement({
      id: '__PWS_DATA__',
      textContent: JSON.stringify({
        pin: {
          id: '111',
          title: 'From PWS Data',
          board: { name: 'Board Name' },
          images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
        },
      }),
    });
    const relayAttrEl = makeElement({
      attrs: {
        'data-relay-response': JSON.stringify({
          data: {
            id: '222',
            images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
          },
        }),
      },
    });
    const badRelayFallbackEl = makeElement({
      attrs: { 'data-relay-response': '{malformed' },
      textContent: JSON.stringify({
        data: {
          id: '223',
          images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_B}.jpg` } },
        },
      }),
    });
    const badJsonEl = makeElement({ textContent: '{not json' });

    const doc = makeDoc(
      {
        'script[type="application/json"]': [pwsEl, propsEl, badJsonEl],
        '[data-relay-response]': [relayAttrEl, badRelayFallbackEl],
      },
      { __PWS_INITIAL_PROPS__: propsEl, __PWS_DATA__: pwsEl },
    );

    const map = extractPinsFromDocument(doc);
    expect(map.size).toBe(3);
    expect(map.get('111')?.title).toBe('From Initial Props');
    expect(map.get('111')?.board?.name).toBe('Board Name');
    expect(map.get('222')?.id).toBe('222');
    expect(map.get('223')?.id).toBe('223');
  });

  it('prefers numeric ID and genuine original URL in mergeRawPinData without mutation', () => {
    const primary = {
      id: 'e1_temp',
      images: { orig: { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
    };
    const secondary = {
      id: '12345',
      title: 'Fallback',
      images: {
        orig: {
          url: `https://i.pinimg.com/originals/aa/bb/${HASH_B}.png`,
          width: 1000,
          height: 1500,
        },
      },
    };
    const merged = mergeRawPinData(primary, secondary);
    expect(merged.id).toBe('12345');
    expect(merged.images?.orig?.url).toBe(`https://i.pinimg.com/originals/aa/bb/${HASH_B}.png`);
    expect(primary.id).toBe('e1_temp');

    // Equal-length carousel_data merge keeps genuine orig.url & video_list from richer secondary slots.
    const carouselPrimary = {
      id: '321',
      carousel_data: {
        carousel_slots: [
          { images: { orig: { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } } },
          { images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_B}.jpg` } } },
        ],
      },
    };
    const carouselSecondary = {
      id: '321',
      carousel_data: {
        carousel_slots: [
          {
            images: {
              orig: {
                url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`,
                width: 1200,
                height: 1600,
              },
            },
          },
          {
            video_list: {
              V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/aa/bb/slot1.mp4' },
            },
          },
        ],
      },
    };
    const mergedCarousel = mergeRawPinData(carouselPrimary, carouselSecondary);
    expect(mergedCarousel.carousel_data?.carousel_slots?.[0]?.images?.orig?.url).toBe(
      `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`,
    );
    const slot1VideoList = mergedCarousel.carousel_data?.carousel_slots?.[1]?.video_list as
      Record<string, { url?: string }> | undefined;
    expect(slot1VideoList?.V_720P?.url).toBe(
      'https://v1.pinimg.com/videos/mc/720p/aa/bb/slot1.mp4',
    );
    // Non-mutating check.
    expect(carouselPrimary.carousel_data.carousel_slots[0]?.images?.orig?.url).toContain('/736x/');

    // Equal-length story_pin_data merge keeps richer page blocks, orig.url, and video_list.
    const storyPrimary = {
      id: '322',
      story_pin_data: {
        pages: [
          {
            blocks: [
              {
                image: {
                  images: { orig: { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
                },
              },
            ],
          },
        ],
      },
    };
    const storySecondary = {
      id: '322',
      story_pin_data: {
        pages: [
          {
            blocks: [
              {
                image: {
                  images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_B}.png` } },
                },
              },
            ],
            video: {
              video_list: {
                V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/aa/bb/page0.mp4' },
              },
            },
          },
        ],
      },
    };
    const mergedStory = mergeRawPinData(storyPrimary, storySecondary);
    expect(mergedStory.story_pin_data?.pages?.[0]?.blocks?.[0]?.image?.images?.orig?.url).toBe(
      `https://i.pinimg.com/originals/aa/bb/${HASH_B}.png`,
    );
    expect(mergedStory.story_pin_data?.pages?.[0]?.video?.video_list?.V_720P?.url).toBe(
      'https://v1.pinimg.com/videos/mc/720p/aa/bb/page0.mp4',
    );
  });
});

describe('extractJsonLdMeta & extractOgMeta', () => {
  it('flags missing or empty JSON-LD as soft-404 candidates and prioritizes Pin types over chrome', () => {
    expect(extractJsonLdMeta(makeDoc({})).isSoft404Candidate).toBe(true);
    expect(
      extractJsonLdMeta(
        makeDoc({ 'script[type="application/ld+json"]': [makeElement({ textContent: '{}' })] }),
      ).isSoft404Candidate,
    ).toBe(true);
    // Empty @graph wrapper must be treated as no JSON-LD soft-404 candidate.
    expect(
      extractJsonLdMeta(
        makeDoc({
          'script[type="application/ld+json"]': [
            makeElement({
              textContent: JSON.stringify({ '@context': 'https://schema.org', '@graph': [] }),
            }),
          ],
        }),
      ),
    ).toEqual({ hasJsonLd: false, types: [], isSoft404Candidate: true });
    // Organization-only chrome must remain a soft-404 candidate without pulling title: "Pinterest".
    const orgOnly = extractJsonLdMeta(
      makeDoc({
        'script[type="application/ld+json"]': [
          makeElement({
            textContent: JSON.stringify({ '@type': 'Organization', name: 'Pinterest' }),
          }),
        ],
      }),
    );
    expect(orgOnly.isSoft404Candidate).toBe(true);
    expect(orgOnly.title).toBeUndefined();
    // Throwing textContent getter must never crash extractJsonLdMeta.
    const badTextEl: ElementLike = {
      get textContent(): string | null {
        throw new Error('bad textContent');
      },
    };
    expect(
      extractJsonLdMeta(makeDoc({ 'script[type="application/ld+json"]': [badTextEl] }))
        .isSoft404Candidate,
    ).toBe(true);

    const graphDoc = makeDoc({
      'script[type="application/ld+json"]': [
        makeElement({
          textContent: JSON.stringify({
            '@context': 'https://schema.org',
            '@graph': [
              { '@type': 'Organization', name: 'Pinterest' },
              {
                '@type': ['Recipe', 'CreativeWork'],
                name: 'Matcha Cake',
                description: 'Fluffy green tea cake',
                author: { name: 'Chef Ada' },
                image: [{ url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` }],
              },
            ],
          }),
        }),
      ],
    });
    const meta = extractJsonLdMeta(graphDoc);
    expect(meta).toEqual({
      hasJsonLd: true,
      types: ['Organization', 'Recipe', 'CreativeWork'],
      title: 'Matcha Cake',
      description: 'Fluffy green tea cake',
      author: 'Chef Ada',
      imageUrl: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
      isSoft404Candidate: false,
    });
  });

  it('extracts supplemental OG/Twitter/Pinterest meta tags preferring HTTPS og:image:secure_url', () => {
    const doc = makeDoc({
      meta: [
        makeElement({ attrs: { property: 'og:title', content: 'OG Title' } }),
        makeElement({ attrs: { name: 'twitter:description', content: 'Twitter Desc' } }),
        makeElement({
          attrs: { property: 'og:image:secure_url', content: 'http://insecure/a.jpg' },
        }),
        makeElement({
          attrs: {
            property: 'og:image:secure_url',
            content: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
          },
        }),
        makeElement({ attrs: { property: 'pinterestapp:pinboard', content: 'My Board' } }),
        makeElement({ attrs: { property: 'pinterestapp:pinner', content: 'alice' } }),
        makeElement({ attrs: { property: 'og:type', content: 'pinterestapp:pin' } }),
      ],
    });
    expect(extractOgMeta(doc)).toEqual({
      title: 'OG Title',
      description: 'Twitter Desc',
      imageUrl: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
      boardName: 'My Board',
      author: 'alice',
      type: 'pinterestapp:pin',
    });

    // Prefer https:// og:image / og:video over http:// secure_url tags.
    const mixedSchemeDoc = makeDoc({
      meta: [
        makeElement({
          attrs: {
            property: 'og:image:secure_url',
            content: `http://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
          },
        }),
        makeElement({
          attrs: {
            property: 'og:image',
            content: `https://i.pinimg.com/736x/cc/dd/${HASH_B}.jpg`,
          },
        }),
        makeElement({
          attrs: {
            property: 'og:video:secure_url',
            content: 'http://v1.pinimg.com/videos/a.mp4',
          },
        }),
        makeElement({
          attrs: {
            property: 'og:video',
            content: 'https://v1.pinimg.com/videos/b.mp4',
          },
        }),
      ],
    });
    const mixed = extractOgMeta(mixedSchemeDoc);
    expect(mixed.imageUrl).toBe(`https://i.pinimg.com/736x/cc/dd/${HASH_B}.jpg`);
    expect(mixed.videoUrl).toBe('https://v1.pinimg.com/videos/b.mp4');
  });

  it('contains zero bare DOM, GM, or forbidden bundle words', () => {
    const src = stripComments(readFileSync(resolve('src/pinterest/json-extractor.ts'), 'utf8'));
    expect(src).not.toMatch(/\b(?:window|document|location|navigator|unsafeWindow)\b/);
    expect(src).not.toMatch(/\bGM_[A-Za-z0-9_]+\b/);
    expect(src).not.toMatch(/\bjszip\b/i);
  });

  it('survives throwing el.id getters and revoked Proxy elements in extractPinsFromDocument (JE-DOC-ID-01)', () => {
    const goodEl = makeElement({
      id: '__PWS_DATA__',
      textContent: JSON.stringify({
        id: '321',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
      }),
    });
    const badIdEl: ElementLike = {
      get id(): string {
        throw new Error('el.id boom');
      },
      textContent: JSON.stringify({
        id: '320',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
      }),
    };
    const revokedEl = Proxy.revocable<ElementLike>(
      { textContent: '{}', getAttribute: () => null },
      {},
    );
    revokedEl.revoke();

    const doc = makeDoc(
      { 'script[type="application/json"]': [badIdEl, revokedEl.proxy] },
      { __PWS_DATA__: goodEl },
    );
    const map = extractPinsFromDocument(doc);
    expect(Array.from(map.keys())).toEqual(['321']);
  });

  it('handles pin_id null vs type:pin mismatch, revoked video_list proxy, and host/shard checks even with hasPinField', () => {
    const revokedVl = Proxy.revocable<Record<string, unknown>>({}, {});
    revokedVl.revoke();

    const payload = {
      pinIdNull: {
        id: '50',
        pin_id: null,
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
      },
      pinIdMismatchWithTypePin: {
        id: '40',
        type: 'pin',
        pin_id: '999',
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      pinIdThrowingToString: {
        id: '41',
        pin_id: Object.create(null),
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
      },
      revokedVideoListWithValidImage: {
        id: '51',
        videos: { video_list: revokedVl.proxy },
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.jpg` } },
      },
      nonPinimgWithPinField: {
        id: '60',
        pinner: { username: 'x' },
        images: { orig: { url: 'https://example.com/not-pinimg.jpg' } },
      },
      v1HostWithPinField: {
        id: '61',
        type: 'pin',
        images: { '736x': { url: `https://v1.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      sHostWithPinField: {
        id: '62',
        pinner: { username: 'x' },
        images: { '736x': { url: `https://s.pinimg.com/736x/aa/bb/${HASH_A}.jpg` } },
      },
      avatarsShardWithPinField: {
        id: '63',
        type: 'pin',
        images: { '736x': { url: `https://i.pinimg.com/736x/avatars/aa/bb/${HASH_A}.jpg` } },
      },
      videosShardWithPinField: {
        id: '64',
        type: 'pin',
        images: { '736x': { url: `https://i.pinimg.com/736x/videos/aa/bb/${HASH_A}.jpg` } },
      },
      sMediaCacheAllowed: {
        id: '65',
        pinner: { username: 'x' },
        images: {
          '736x': { url: `https://s-media-cache-ak0.pinimg.com/736x/aa/bb/${HASH_A}.jpg` },
        },
      },
    };
    expect(extractAllPinsFromPayload(payload).map((p) => p.id)).toEqual(['50', '51', '65']);

    // JSON-LD metadata extraction remains intact with safeIsArray/safeIsPlainObject helpers.
    const ldMeta = extractJsonLdMeta(
      makeDoc({
        'script[type="application/ld+json"]': [
          makeElement({
            textContent: JSON.stringify({
              '@type': 'Recipe',
              name: 'Safe Dish',
              author: { name: 'Chef' },
              image: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
            }),
          }),
        ],
      }),
    );
    expect(ldMeta.title).toBe('Safe Dish');
    expect(ldMeta.isSoft404Candidate).toBe(false);
  });

  it('strips stale carousel alias keys (W2-01), keeps primary page video over stale blocks (W2-04), and takes dims from genuine image side (F03-C-DIM-MISMATCH)', () => {
    const origA = `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png`;
    const thumbA = `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`;
    const sized1200 = `https://i.pinimg.com/1200x/aa/bb/${HASH_B}.jpg`;
    const origB = `https://i.pinimg.com/originals/aa/bb/${HASH_B}.png`;
    const mp4Url = 'https://v1.pinimg.com/videos/mc/720p/aa/bb/page0.mp4';

    // W2-01 / BUG-W2-2: mixed keys (slots vs carousel_slots) must not leave stale carousel_slots shadowing merged slots.
    const mixedCarousel = mergeRawPinData(
      { id: '1201', carousel_data: { slots: [{ images: { orig: { url: origA } } }] } },
      { id: '1201', carousel_data: { carousel_slots: [{ images: { orig: { url: thumbA } } }] } },
    );
    expect(Object.keys(mixedCarousel.carousel_data ?? {})).toEqual(['slots']);
    expect(extractMediaDescriptors(mixedCarousel)[0]).toMatchObject({
      kind: 'image',
      origUrl: origA,
    });

    // W2-04: mergeStoryPage must not inherit stale secondary.blocks over primary page carrying non-empty video.
    const mergedVideoStory = mergeRawPinData(
      {
        id: '1202',
        story_pin_data: {
          pages: [{ video: { video_list: { V_720P: { url: mp4Url } } } }],
        },
      },
      {
        id: '1202',
        story_pin_data: {
          pages: [{ blocks: [{ image: { images: { orig: { url: origA } } } }] }],
        },
      },
    );
    expect(mergedVideoStory.story_pin_data?.pages?.[0]?.blocks).toBeUndefined();
    expect(extractMediaDescriptors(mergedVideoStory)).toMatchObject([
      { kind: 'video', mediaKey: 'story:0:video' },
    ]);

    // F03-C-DIM-MISMATCH: when secondary genuine orig.url beats non-genuine primary URL, take secondary width/height first.
    const mergedDims = mergeRawPinData(
      { id: '1203', images: { orig: { url: sized1200, width: 1200, height: 1500 } } },
      { id: '1203', images: { orig: { url: origB, width: 2400, height: 3000 } } },
    );
    expect(mergedDims.images?.orig).toEqual({ url: origB, width: 2400, height: 3000 });
  });

  it('survives throwing NodeList index getters (JE-DOC-FLAKY-LIST-01), isolates JSON-LD field getters (JE-LD-SHARED-TRY-01), and ignores Symbol pin_id (JE-PINID-SYMBOL-01)', () => {
    const goodEl1 = makeElement({
      textContent: JSON.stringify({
        id: '321',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png` } },
      }),
    });
    const goodEl2 = makeElement({
      textContent: JSON.stringify({
        id: '322',
        images: { orig: { url: `https://i.pinimg.com/originals/bb/bb/${HASH_B}.png` } },
      }),
    });
    const flakyList: ArrayLike<ElementLike> = {
      length: 3,
      0: goodEl1,
      get 1(): ElementLike {
        throw new Error('flaky NodeList index');
      },
      2: goodEl2,
    };
    const flakyDoc: DocLike = {
      querySelectorAll(selector: string): ArrayLike<ElementLike> {
        return selector.includes('application/json') ? flakyList : [];
      },
    };
    expect(Array.from(extractPinsFromDocument(flakyDoc).keys())).toEqual(['321', '322']);

    const imgUrl = `https://i.pinimg.com/736x/bb/bb/${HASH_B}.jpg`;
    const ldWithThrowingAuthor = {
      '@type': 'SocialMediaPosting',
      headline: 'Resilient Post',
      description: 'Still parsed',
      get author(): unknown {
        throw new Error('hostile author getter');
      },
      image: imgUrl,
    };
    const origParse = JSON.parse;
    JSON.parse = ((text: string) =>
      text === '{"__ld_sentinel__":1}'
        ? ldWithThrowingAuthor
        : origParse(text)) as typeof JSON.parse;
    try {
      const ldMeta = extractJsonLdMeta(
        makeDoc({
          'script[type="application/ld+json"]': [
            makeElement({ textContent: '{"__ld_sentinel__":1}' }),
          ],
        }),
      );
      expect(ldMeta.title).toBe('Resilient Post');
      expect(ldMeta.description).toBe('Still parsed');
      expect(ldMeta.author).toBeUndefined();
      expect(ldMeta.imageUrl).toBe(imgUrl);
      expect(ldMeta.isSoft404Candidate).toBe(false);
    } finally {
      JSON.parse = origParse;
    }

    const pins = extractAllPinsFromPayload({
      symbolPin: {
        id: '43',
        pin_id: Symbol('x'),
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png` } },
      },
      nullProtoPin: {
        id: '44',
        pin_id: Object.create(null),
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png` } },
      },
    });
    expect(pins.map((p) => p.id)).toEqual(['43']);
  });

  it('returns empty safely on Infinity/NaN/negative ArrayLike.length (JE-DOC-LEN-INFINITY-01)', () => {
    for (const badLen of [Number.POSITIVE_INFINITY, Number.NaN, -1]) {
      const hostileDoc: DocLike = {
        querySelectorAll(): ArrayLike<ElementLike> {
          return { length: badLen, 0: makeElement({ textContent: '{}' }) };
        },
      };
      expect(extractPinsFromDocument(hostileDoc).size).toBe(0);
    }
  });

  it('scopes extractOgMeta strictly to doc.head while keeping extractJsonLdMeta scanning body (G2-01/C2-02, N-01)', () => {
    const headTitle = makeElement({
      attrs: { property: 'og:title', content: 'Head Title' },
    });
    const bodySpoofImg = makeElement({
      attrs: { property: 'og:image', content: `https://i.pinimg.com/736x/bb/bb/${HASH_B}.jpg` },
    });
    const bodyLd = makeElement({
      attrs: { type: 'application/ld+json' },
      textContent: JSON.stringify({
        '@type': 'SocialMediaPosting',
        headline: 'Body JSON-LD',
        image: `https://i.pinimg.com/736x/aa/bb/${HASH_A}.jpg`,
      }),
    });
    const docWithHead: DocLike = {
      head: { querySelectorAll: (sel: string) => (sel === 'meta' ? [headTitle] : []) },
      querySelectorAll: (sel: string) => {
        if (sel === 'meta') return [headTitle, bodySpoofImg];
        if (sel === 'script[type]') return [bodyLd];
        return [];
      },
    };
    const og = extractOgMeta(docWithHead);
    expect(og.title).toBe('Head Title');
    expect(og.imageUrl).toBeUndefined();

    const docNullHead: DocLike = {
      head: null,
      querySelectorAll: (sel: string) => (sel === 'meta' ? [bodySpoofImg] : []),
    };
    expect(extractOgMeta(docNullHead)).toEqual({});

    const ld = extractJsonLdMeta(docWithHead);
    expect(ld.hasJsonLd).toBe(true);
    expect(ld.title).toBe('Body JSON-LD');
    expect(ld.isSoft404Candidate).toBe(false);
  });

  it('rejects invalid video_list URLs in isRawPinLike (G2-07) and parses parameterized/uppercase script types (G2-10)', () => {
    const pins = extractAllPinsFromPayload({
      bad1: { id: '444', video_list: { V: { url: 'not-a-url' } } },
      bad2: { id: '445', video_list: { V: { url: 'https://evil.com/x.html' } } },
      bad3: { id: '446', video_list: { V: { url: 'javascript:alert(1)' } } },
      good: {
        id: '447',
        video_list: { V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/a.mp4' } },
      },
    });
    expect(pins.map((p) => p.id)).toEqual(['447']);

    const ldCharset = makeElement({
      attrs: { type: 'APPLICATION/LD+JSON; charset=utf-8' },
      textContent: JSON.stringify({ '@type': 'SocialMediaPosting', headline: 'Charset LD' }),
    });
    const jsonCharset = makeElement({
      attrs: { type: 'Application/Json; charset=utf-8' },
      textContent: JSON.stringify({
        id: '888',
        images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/${HASH_A}.png` } },
      }),
    });
    const charsetDoc: DocLike = {
      querySelectorAll: (sel: string) => (sel === 'script[type]' ? [ldCharset, jsonCharset] : []),
    };
    expect(extractJsonLdMeta(charsetDoc).title).toBe('Charset LD');
    expect(Array.from(extractPinsFromDocument(charsetDoc).keys())).toEqual(['888']);
  });
});

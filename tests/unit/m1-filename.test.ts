import { describe, expect, it } from 'vitest';
import {
  dedupPath,
  DEFAULT_TEMPLATE,
  formatFilename,
  MAX_FOLDER_BYTES,
  MAX_STEM_BYTES,
  previewTemplate,
  TEMPLATE_PRESETS,
} from '../../src/core/filename';

const encoder = new TextEncoder();
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('filename templates and presets', () => {
  it('exports default template and 4 exact presets', () => {
    expect(DEFAULT_TEMPLATE).toBe('{board}_{title}_{pinId}');
    expect(TEMPLATE_PRESETS).toEqual([
      '{board}_{title}_{pinId}',
      '{board}/{title}_{pinId}',
      '{pinId}_{title}',
      '{board}/{pinId}',
    ]);
  });

  it('formats defaults, sourceLabel fallback, separator collapse, and multi-media padding', () => {
    expect(
      formatFilename(
        DEFAULT_TEMPLATE,
        { boardName: 'Art', title: 'Mug', pinId: '42', totalMedia: 1 },
        'jpg',
      ),
    ).toBe('Art_Mug_42.jpg');

    expect(
      formatFilename(DEFAULT_TEMPLATE, { sourceLabel: 'Home', title: 'Mug', pinId: '42' }, 'jpg'),
    ).toBe('Home_Mug_42.jpg');

    expect(
      formatFilename(DEFAULT_TEMPLATE, { boardName: 'Art', title: '///:***', pinId: '42' }, 'jpg'),
    ).toBe('Art_42.jpg');

    expect(
      formatFilename(
        '{board} - {title} - {pinId}',
        { boardName: 'Home', title: '', pinId: '123' },
        'jpg',
      ),
    ).toBe('Home - 123.jpg');

    expect(formatFilename('{title}', { title: 'A', totalMedia: 3, mediaIndex: 1 }, 'png')).toBe(
      'A_02.png',
    );

    expect(
      formatFilename('{pinId}_{index}', { pinId: '9', totalMedia: 100, mediaIndex: 0 }, 'jpg'),
    ).toBe('9_001.jpg');

    expect(
      formatFilename('{pinId}_{index}', { pinId: '9', totalMedia: 1, mediaIndex: 0 }, 'jpg'),
    ).toBe('9.jpg');
  });

  it('handles {ext} deduplication, mid-path {ext}, and safe extension normalization', () => {
    expect(formatFilename('{board}_{pinId}.{ext}', { boardName: 'Art', pinId: '9' }, 'webp')).toBe(
      'Art_9.webp',
    );
    expect(formatFilename('{board}/{ext}/{pinId}', { boardName: 'Art', pinId: '9' }, 'webp')).toBe(
      'Art/webp/9.webp',
    );
    expect(formatFilename('{pinId}', { pinId: '9' }, 'JPEG')).toBe('9.jpg');
    expect(formatFilename('{pinId}', { pinId: '9' }, '../exe')).toBe('9.bin');
    expect(formatFilename('{pinId}', { pinId: '9' }, '.png')).toBe('9.png');
  });

  it('sanitizes traversal, bidi overrides, Windows reserved names, and prevents recursive expansion', () => {
    expect(
      formatFilename('{board}/{title}', { boardName: '../../evil', title: '..\\x/y' }, 'jpg'),
    ).toBe('evil/x y.jpg');

    expect(formatFilename('../{board}/./../{pinId}', { boardName: 'Art', pinId: '9' }, 'jpg')).toBe(
      'Art/9.jpg',
    );

    const bidiOut = formatFilename('{title}', { title: 'safe\u202Egpj.exe\u202C' }, 'jpg');
    expect(bidiOut).toBe('safegpj.exe.jpg');
    expect(bidiOut).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);

    expect(formatFilename('{board}/{pinId}', { boardName: 'CON.txt', pinId: 'nul' }, 'jpg')).toBe(
      '_CON.txt/_nul.jpg',
    );

    expect(formatFilename('{pinId}', { pinId: 'COM1' }, 'jpg')).toBe('_COM1.jpg');
    expect(formatFilename('{pinId}', { pinId: 'COM10' }, 'jpg')).toBe('COM10.jpg');
    expect(formatFilename('CON.{ext}', {}, 'jpg')).toBe('_CON.jpg');

    expect(formatFilename('{title}_{pinId}', { title: '{pinId}', pinId: '42' }, 'jpg')).toBe(
      '{pinId}_42.jpg',
    );

    expect(formatFilename('{title}', { title: '???', pinId: 'e1_abc' }, 'jpg')).toBe(
      'pin_e1_abc.jpg',
    );
    expect(formatFilename('{title}', { title: '???' }, 'jpg')).toBe('pin_unknown.jpg');
  });

  it('enforces UTF-8 byte limits with surrogate integrity and reserves space for auto _{index}', () => {
    const emojiCarousel = formatFilename(
      '{title}',
      { title: '😀'.repeat(60), totalMedia: 3, mediaIndex: 2 },
      'jpg',
    );
    expect(emojiCarousel.endsWith('_03.jpg')).toBe(true);
    const stem = emojiCarousel.slice(0, -4);
    expect(encoder.encode(stem).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);
    expect(stem).toBe(`${'😀'.repeat(44)}_03`);
    expect(emojiCarousel).not.toMatch(LONE_SURROGATE_RE);

    const trimmedTail = formatFilename('{title}', { title: `${'a'.repeat(177)} .😀` }, 'jpg');
    expect(trimmedTail).toBe(`${'a'.repeat(177)}.jpg`);

    const longFolder = formatFilename(
      '{board}/{pinId}',
      { boardName: '画'.repeat(60), pinId: '1' },
      'jpg',
    );
    const folder = longFolder.split('/')[0] ?? '';
    expect(encoder.encode(folder).byteLength).toBeLessThanOrEqual(MAX_FOLDER_BYTES);
    expect(longFolder).not.toMatch(LONE_SURROGATE_RE);

    const mixedUnits = ['a', '画', '😀', '👨‍👩‍👧‍👦'];
    for (let len = 1; len <= 120; len++) {
      let s = '';
      for (let i = 0; i < len; i++) {
        s += mixedUnits[i % mixedUnits.length] ?? 'a';
      }
      const out = formatFilename('{title}', { title: s, totalMedia: 5, mediaIndex: 4 }, 'png');
      const outStem = out.slice(0, -4);
      expect(encoder.encode(outStem).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);
      expect(outStem.endsWith('_05')).toBe(true);
      expect(out).not.toMatch(LONE_SURROGATE_RE);
    }
  });

  it('produces accurate single/carousel previews and detects real subfolders', () => {
    const flat = previewTemplate(TEMPLATE_PRESETS[0] ?? DEFAULT_TEMPLATE);
    expect(flat.hasSubfolder).toBe(false);
    expect(flat.single).toBe('Ceramics_Minimalist Mug_15762667477554823.jpg');
    expect(flat.carousel).toBe('Ceramics_Minimalist Mug_15762667477554823_01.jpg');

    const nested = previewTemplate(TEMPLATE_PRESETS[1] ?? '');
    expect(nested.hasSubfolder).toBe(true);
    expect(nested.single).toContain('/');

    expect(previewTemplate(TEMPLATE_PRESETS[2] ?? '').hasSubfolder).toBe(false);
    expect(previewTemplate(TEMPLATE_PRESETS[3] ?? '').hasSubfolder).toBe(true);
    expect(previewTemplate('../{pinId}').hasSubfolder).toBe(false);
    expect(previewTemplate('   ').single).toBe('pin_15762667477554823.jpg');
  });

  it('deduplicates paths case-insensitively while preserving folders, dotfiles, and multi-dots', () => {
    const used = new Set<string>();
    expect(dedupPath('Art/Pic.JPG', used)).toBe('Art/Pic.JPG');
    expect(dedupPath('art/pic.jpg', used)).toBe('art/pic (2).jpg');
    expect(dedupPath('ART/PIC.jpg', used)).toBe('ART/PIC (3).jpg');

    expect(dedupPath('my.dir/noext', used)).toBe('my.dir/noext');
    expect(dedupPath('my.dir/noext', used)).toBe('my.dir/noext (2)');

    expect(dedupPath('dir/.env', used)).toBe('dir/.env');
    expect(dedupPath('dir/.env', used)).toBe('dir/.env (2)');

    expect(dedupPath('.hidden', used)).toBe('.hidden');
    expect(dedupPath('.hidden', used)).toBe('.hidden (2)');

    expect(dedupPath('a.tar.gz', used)).toBe('a.tar.gz');
    expect(dedupPath('a.tar.gz', used)).toBe('a.tar (2).gz');
  });

  it('falls back to sourceLabel when boardName sanitizes to empty and handles B1-B6 hardening', () => {
    // Board fallback after sanitization
    expect(
      formatFilename(
        DEFAULT_TEMPLATE,
        { boardName: '///', sourceLabel: 'Home', pinId: '1' },
        'jpg',
      ),
    ).toBe('Home_1.jpg');

    // B1: Windows reserved names with whitespace before dot and CONIN$/CONOUT$/CLOCK$
    expect(formatFilename('{title}', { title: 'CON .txt' }, 'jpg')).toBe('_CON .txt.jpg');
    expect(formatFilename('{title}', { title: 'nul   .bar' }, 'jpg')).toBe('_nul .bar.jpg');
    expect(formatFilename('{board}/{pinId}', { boardName: 'CON .dir', pinId: '1' }, 'jpg')).toBe(
      '_CON .dir/1.jpg',
    );
    expect(formatFilename('{board} .{title}', { boardName: 'CON', title: 'foo' }, 'jpg')).toBe(
      '_CON .foo.jpg',
    );
    expect(formatFilename('{title}', { title: 'CONIN$' }, 'jpg')).toBe('_CONIN$.jpg');
    expect(formatFilename('{title}', { title: 'CONOUT$' }, 'jpg')).toBe('_CONOUT$.jpg');
    expect(formatFilename('{title}', { title: 'CLOCK$' }, 'jpg')).toBe('_CLOCK$.jpg');

    // B2: Explicit {index} preserved under truncation on long titles
    const idx1 = formatFilename(
      '{title}_{index}',
      { title: 'a'.repeat(200), mediaIndex: 0, totalMedia: 1000 },
      'jpg',
    );
    const idx2 = formatFilename(
      '{title}_{index}',
      { title: 'a'.repeat(200), mediaIndex: 1, totalMedia: 1000 },
      'jpg',
    );
    expect(idx1.endsWith('_0001.jpg')).toBe(true);
    expect(idx2.endsWith('_0002.jpg')).toBe(true);
    expect(idx1).not.toBe(idx2);
    expect(encoder.encode(idx1.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);
    expect(encoder.encode(idx2.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);

    const balanced = formatFilename(
      '{title}_{index}_{pinId}',
      { title: 'a'.repeat(200), mediaIndex: 0, totalMedia: 10, pinId: '12345' },
      'png',
    );
    expect(balanced.endsWith('_01_12345.png')).toBe(true);
    expect(encoder.encode(balanced.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);

    // B3: Lone UTF-16 surrogates stripped
    const highSurr = formatFilename('{title}', { title: 'abc\uD83Ddef' }, 'jpg');
    const lowSurr = formatFilename('{title}', { title: '\uDC00xyz' }, 'jpg');
    expect(highSurr).toBe('abcdef.jpg');
    expect(lowSurr).toBe('xyz.jpg');
    expect(highSurr).not.toMatch(LONE_SURROGATE_RE);
    expect(lowSurr).not.toMatch(LONE_SURROGATE_RE);

    // B4: RLM, LRM, ALM, and C1 controls stripped
    expect(formatFilename('{title}', { title: '\u200Fgpj.exe' }, 'jpg')).toBe('gpj.exe.jpg');
    expect(formatFilename('{title}', { title: '\u200Eabc' }, 'jpg')).toBe('abc.jpg');
    expect(formatFilename('{title}', { title: '\u061Cabc' }, 'jpg')).toBe('abc.jpg');
    expect(formatFilename('{title}', { title: 'a\u0080\u0085\u009Fb' }, 'jpg')).toBe('ab.jpg');

    // B5: Grapheme-safe UTF-8 truncation preserves ZWJ family emojis, combining marks, and VS16
    const familyOut = formatFilename('{title}', { title: '👨‍👩‍👧‍👦'.repeat(10) }, 'jpg');
    expect(familyOut.slice(0, -4)).toBe('👨‍👩‍👧‍👦'.repeat(7));

    const combiningOut = formatFilename('{title}', { title: `a${'e\u0301'.repeat(100)}` }, 'jpg');
    expect(combiningOut.slice(0, -4)).toBe(`a${'e\u0301'.repeat(59)}`);

    const vs16Out = formatFilename('{title}', { title: `a${'❤\uFE0F'.repeat(50)}` }, 'jpg');
    expect(vs16Out.slice(0, -4)).toBe(`a${'❤\uFE0F'.repeat(29)}`);

    // B6: NaN / Infinity numeric guards
    expect(
      formatFilename('{title}', { title: 'cat', mediaIndex: Number.NaN, totalMedia: 3 }, 'jpg'),
    ).toBe('cat_01.jpg');
    expect(
      formatFilename('{title}', { title: 'cat', mediaIndex: 1, totalMedia: Number.NaN }, 'jpg'),
    ).toBe('cat_02.jpg');
    expect(
      formatFilename(
        '{title}',
        { title: 'cat', mediaIndex: 0, totalMedia: Number.POSITIVE_INFINITY },
        'jpg',
      ),
    ).toBe('cat.jpg');
    const nanStem = formatFilename('{title}', { title: 'a'.repeat(300) }, 'jpg', {
      maxStemBytes: Number.NaN,
    });
    expect(encoder.encode(nanStem.slice(0, -4)).byteLength).toBe(MAX_STEM_BYTES);
    const nanFolder = formatFilename(
      '{board}/{title}',
      { boardName: 'a'.repeat(300), title: 't' },
      'jpg',
      { maxFolderBytes: Number.NaN },
    );
    expect(encoder.encode(nanFolder.split('/')[0] ?? '').byteLength).toBe(MAX_FOLDER_BYTES);
  });

  it('handles N1 folder {index} preservation, N2 exact maxStemBytes reserved names, and N7 invisible chars + dedupPath maxStemBytes', () => {
    // N1: Folder segments containing explicit {index} preserve distinct indices under truncation
    const folder1 = formatFilename(
      '{board}_{index}/{title}',
      { boardName: 'b'.repeat(119), title: 't', mediaIndex: 0, totalMedia: 10 },
      'jpg',
    );
    const folder2 = formatFilename(
      '{board}_{index}/{title}',
      { boardName: 'b'.repeat(119), title: 't', mediaIndex: 1, totalMedia: 10 },
      'jpg',
    );
    expect(folder1).toBe(`${'b'.repeat(117)}_01/t.jpg`);
    expect(folder2).toBe(`${'b'.repeat(117)}_02/t.jpg`);
    expect(encoder.encode(folder1.split('/')[0] ?? '').byteLength).toBeLessThanOrEqual(
      MAX_FOLDER_BYTES,
    );

    const longFolder1 = formatFilename(
      '{board}_{index}/{title}',
      { boardName: 'b'.repeat(200), title: 't', mediaIndex: 0, totalMedia: 1000 },
      'jpg',
    );
    const longFolder2 = formatFilename(
      '{board}_{index}/{title}',
      { boardName: 'b'.repeat(200), title: 't', mediaIndex: 1, totalMedia: 1000 },
      'jpg',
    );
    const longFolder1000 = formatFilename(
      '{board}_{index}/{title}',
      { boardName: 'b'.repeat(200), title: 't', mediaIndex: 999, totalMedia: 1000 },
      'jpg',
    );
    expect(longFolder1).toBe(`${'b'.repeat(115)}_0001/t.jpg`);
    expect(longFolder2).toBe(`${'b'.repeat(115)}_0002/t.jpg`);
    expect(longFolder1000).toBe(`${'b'.repeat(115)}_1000/t.jpg`);

    const mid1 = formatFilename(
      '{board}/{title}_{index}/{author}',
      { boardName: 'b', title: 't'.repeat(120), author: 'u', mediaIndex: 0, totalMedia: 10 },
      'jpg',
    );
    const mid2 = formatFilename(
      '{board}/{title}_{index}/{author}',
      { boardName: 'b', title: 't'.repeat(120), author: 'u', mediaIndex: 1, totalMedia: 10 },
      'jpg',
    );
    expect(mid1).toBe(`b/${'t'.repeat(117)}_01/u.jpg`);
    expect(mid2).toBe(`b/${'t'.repeat(117)}_02/u.jpg`);

    const reservedFolder1 = formatFilename(
      '{board}.{index}/{title}',
      { boardName: 'CON', title: 't', mediaIndex: 0, totalMedia: 10 },
      'jpg',
      { maxFolderBytes: 6 },
    );
    const reservedFolder2 = formatFilename(
      '{board}.{index}/{title}',
      { boardName: 'CON', title: 't', mediaIndex: 1, totalMedia: 10 },
      'jpg',
      { maxFolderBytes: 6 },
    );
    expect(reservedFolder1).toBe('_CO.01/t.jpg');
    expect(reservedFolder2).toBe('_CO.02/t.jpg');

    // N2: Exact-maxStemBytes reserved name reserves +1 byte for '_' prefix
    expect(
      formatFilename('{title} .{index}', { title: 'CON', mediaIndex: 0, totalMedia: 1000 }, 'jpg', {
        maxStemBytes: 9,
      }),
    ).toBe('_CO .0001.jpg');
    expect(
      formatFilename('{title} .{index}', { title: 'CON', mediaIndex: 1, totalMedia: 1000 }, 'jpg', {
        maxStemBytes: 9,
      }),
    ).toBe('_CO .0002.jpg');
    expect(
      formatFilename('{title} .{index}', { title: 'CON', mediaIndex: 9, totalMedia: 1000 }, 'jpg', {
        maxStemBytes: 9,
      }),
    ).toBe('_CO .0010.jpg');
    expect(
      formatFilename('CON . {index}', { mediaIndex: 0, totalMedia: 1000 }, 'jpg', {
        maxStemBytes: 10,
      }),
    ).toBe('_CO . 0001.jpg');
    expect(
      formatFilename('{title}.{index}', { title: 'NUL', mediaIndex: 0, totalMedia: 1000 }, 'jpg', {
        maxStemBytes: 8,
      }),
    ).toBe('_NU.0001.jpg');
    expect(
      formatFilename('{title} .{index}', { title: 'CON', mediaIndex: 0, totalMedia: 2 }, 'jpg', {
        maxStemBytes: 7,
      }),
    ).toBe('_CO .01.jpg');
    expect(
      formatFilename('{title}.{index}', { title: 'CON', mediaIndex: 0, totalMedia: 1000 }, 'jpg', {
        maxStemBytes: 5,
      }),
    ).toBe('0001.jpg');

    // N7: Strip ZWSP/ZWNJ/WJ/SHY/BOM while preserving ZWJ family emoji and VS16
    for (const ch of ['\u200B', '\u200C', '\u2060', '\u00AD', '\uFEFF']) {
      expect(formatFilename('{title}', { title: `C${ch}ON.txt` }, 'jpg')).toBe('_CON.txt.jpg');
    }
    expect(formatFilename('{title}', { title: '👨‍👩‍👧‍👦' }, 'jpg')).toBe('👨‍👩‍👧‍👦.jpg');
    expect(formatFilename('{title}', { title: '❤\uFE0F' }, 'jpg')).toBe('❤\uFE0F.jpg');
    expect(
      formatFilename('C\u200BON .{index}', { mediaIndex: 0, totalMedia: 1000 }, 'jpg', {
        maxStemBytes: 9,
      }),
    ).toBe('_CO .0001.jpg');

    // N7: dedupPath optional maxStemBytes
    const usedDefault = new Set<string>();
    expect(dedupPath(`${'a'.repeat(180)}.jpg`, usedDefault)).toBe(`${'a'.repeat(180)}.jpg`);
    expect(dedupPath(`${'a'.repeat(180)}.jpg`, usedDefault)).toBe(`${'a'.repeat(180)} (2).jpg`);

    const usedBounded = new Set<string>();
    expect(dedupPath(`${'a'.repeat(180)}.jpg`, usedBounded, { maxStemBytes: 180 })).toBe(
      `${'a'.repeat(180)}.jpg`,
    );
    expect(dedupPath(`${'a'.repeat(180)}.jpg`, usedBounded, { maxStemBytes: 180 })).toBe(
      `${'a'.repeat(176)} (2).jpg`,
    );

    const usedEmoji = new Set<string>();
    const emojiPath = `${'a'.repeat(175)}😀.jpg`;
    expect(dedupPath(emojiPath, usedEmoji, { maxStemBytes: 180 })).toBe(emojiPath);
    const emojiDup = dedupPath(emojiPath, usedEmoji, { maxStemBytes: 180 });
    expect(emojiDup).toBe(`${'a'.repeat(175)} (2).jpg`);
    expect(emojiDup).not.toMatch(LONE_SURROGATE_RE);

    const usedTiny = new Set<string>();
    expect(dedupPath(`${'a'.repeat(10)}.jpg`, usedTiny, { maxStemBytes: 4 })).toBe(
      `${'a'.repeat(10)}.jpg`,
    );
    expect(dedupPath(`${'a'.repeat(10)}.jpg`, usedTiny, { maxStemBytes: 4 })).toBe('(2).jpg');
  });

  it('preserves valid obfuscated e1_ {pinId} separators and trailing underscores/hyphens without colliding', () => {
    // 1. Distinct e1_ IDs with -_ vs _ do not collide across default, bare, and folder templates
    for (const tpl of [DEFAULT_TEMPLATE, '{pinId}', '{board}/{pinId}']) {
      const a = formatFilename(
        tpl,
        { boardName: 'Art', title: 'Mug', pinId: 'e1_AbCdEf-_0123' },
        'jpg',
      );
      const b = formatFilename(
        tpl,
        { boardName: 'Art', title: 'Mug', pinId: 'e1_AbCdEf_0123' },
        'jpg',
      );
      expect(a).not.toBe(b);
      expect(a).toContain('e1_AbCdEf-_0123');
      expect(b).toContain('e1_AbCdEf_0123');
    }

    // 2. Preserves all internal --, __, -_, _- sequences
    expect(formatFilename('{pinId}', { pinId: 'e1_a--b__c-_d_-e' }, 'jpg')).toBe(
      'e1_a--b__c-_d_-e.jpg',
    );

    // 3. Preserves trailing _ and - under {pinId}, {board}_{pinId}, and fallback
    expect(formatFilename('{pinId}', { pinId: 'e1_AbCdEf_' }, 'jpg')).toBe('e1_AbCdEf_.jpg');
    expect(formatFilename('{pinId}', { pinId: 'e1_AbCdEf-' }, 'jpg')).toBe('e1_AbCdEf-.jpg');
    expect(
      formatFilename('{board}_{pinId}', { boardName: 'Art', pinId: 'e1_AbCdEf_' }, 'jpg'),
    ).toBe('Art_e1_AbCdEf_.jpg');
    expect(
      formatFilename('{board}_{pinId}', { boardName: 'Art', pinId: 'e1_AbCdEf-' }, 'jpg'),
    ).toBe('Art_e1_AbCdEf-.jpg');
    expect(formatFilename('{title}', { title: '???', pinId: 'e1_AbCdEf_' }, 'jpg')).toBe(
      'pin_e1_AbCdEf_.jpg',
    );
    expect(formatFilename('{title}', { title: '???', pinId: 'e1_AbCdEf-' }, 'jpg')).toBe(
      'pin_e1_AbCdEf-.jpg',
    );

    // 4. Empty {title} still collapses surrounding separators next to protected e1_ ID
    expect(
      formatFilename(
        DEFAULT_TEMPLATE,
        { boardName: 'Art', title: '', pinId: 'e1_AbCdEf-_0123' },
        'jpg',
      ),
    ).toBe('Art_e1_AbCdEf-_0123.jpg');
    expect(formatFilename('{title}_{pinId}', { title: '', pinId: 'e1_AbCdEf-_0123' }, 'jpg')).toBe(
      'e1_AbCdEf-_0123.jpg',
    );
    expect(formatFilename('{pinId}_{title}', { title: '', pinId: 'e1_AbCdEf_' }, 'jpg')).toBe(
      'e1_AbCdEf_.jpg',
    );

    // 5. Illegal chars and separators in {title} still collapse normally
    expect(
      formatFilename(
        '{title}_{pinId}',
        { title: '///-_--___///', pinId: 'e1_AbCdEf-_0123' },
        'jpg',
      ),
    ).toBe('e1_AbCdEf-_0123.jpg');
    expect(
      formatFilename('{title}_{pinId}', { title: 'a-_b', pinId: 'e1_AbCdEf-_0123' }, 'jpg'),
    ).toBe('a_b_e1_AbCdEf-_0123.jpg');

    // 6. Invalid pseudo-e1_ strings fall back to normal sanitization
    expect(formatFilename('{pinId}', { pinId: 'e1_foo/../bar' }, 'jpg')).toBe('e1_foo bar.jpg');
    expect(formatFilename('{pinId}', { pinId: 'e1_' }, 'jpg')).toBe('e1.jpg');

    // 7. Explicit {index} truncation preserves -_ inside e1_ pinId
    const truncated = formatFilename(
      '{title}_{index}_{pinId}',
      { title: 'a'.repeat(200), mediaIndex: 0, totalMedia: 10, pinId: 'e1_AbCdEf-_0123' },
      'png',
    );
    expect(truncated.endsWith('_01_e1_AbCdEf-_0123.png')).toBe(true);
    expect(encoder.encode(truncated.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);

    // 8. {pinId}{index} with trailing _ does not emit double __
    expect(
      formatFilename(
        '{pinId}{index}',
        { pinId: 'e1_AbCdEf_', mediaIndex: 0, totalMedia: 3 },
        'jpg',
      ),
    ).toBe('e1_AbCdEf_01.jpg');

    // 9. Case-insensitive {PINID} / {pinid} also protected
    expect(formatFilename('{PINID}', { pinId: 'e1_AbCdEf-_0123' }, 'jpg')).toBe(
      'e1_AbCdEf-_0123.jpg',
    );
    expect(formatFilename('{pinid}', { pinId: 'e1_AbCdEf_-0123' }, 'jpg')).toBe(
      'e1_AbCdEf_-0123.jpg',
    );

    // 10. Long CJK + emoji titles preserve distinct e1_ {pinId} intact without mid-ID truncation or collision
    const longCjkTitle = `${'极简主义手工陶瓷杯子'.repeat(8)}😀👨‍👩‍👧‍👦`;
    const cjkA = formatFilename(
      DEFAULT_TEMPLATE,
      { boardName: '陶瓷艺术设计', title: longCjkTitle, pinId: 'e1_AbCdEf-_0123_' },
      'jpg',
    );
    const cjkB = formatFilename(
      DEFAULT_TEMPLATE,
      { boardName: '陶瓷艺术设计', title: longCjkTitle, pinId: 'e1_AbCdEf_0123' },
      'jpg',
    );
    expect(cjkA).not.toBe(cjkB);
    expect(cjkA.endsWith('_e1_AbCdEf-_0123_.jpg')).toBe(true);
    expect(cjkB.endsWith('_e1_AbCdEf_0123.jpg')).toBe(true);
    expect(encoder.encode(cjkA.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);
    expect(encoder.encode(cjkB.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);
    expect(cjkA).not.toMatch(LONE_SURROGATE_RE);
    expect(cjkB).not.toMatch(LONE_SURROGATE_RE);

    // Boundary case: 174B CJK title + 12B e1_ ID never cuts mid-ID
    const boundaryOut = formatFilename(
      '{title}_{pinId}',
      { title: '陶瓷'.repeat(29), pinId: 'e1_abc-_def_' },
      'jpg',
    );
    expect(boundaryOut.endsWith('_e1_abc-_def_.jpg')).toBe(true);
    expect(encoder.encode(boundaryOut.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);

    // Combined {board}_{title}_{pinId}_{index} preserves BOTH {pinId} and _{index}
    const comboOut = formatFilename(
      '{board}_{title}_{pinId}_{index}',
      {
        boardName: '画板',
        title: longCjkTitle,
        pinId: 'e1_AbCdEf-_0123_',
        mediaIndex: 0,
        totalMedia: 5,
      },
      'jpg',
    );
    expect(comboOut.endsWith('_e1_AbCdEf-_0123__01.jpg')).toBe(true);
    expect(encoder.encode(comboOut.slice(0, -4)).byteLength).toBeLessThanOrEqual(MAX_STEM_BYTES);
    expect(comboOut).not.toMatch(LONE_SURROGATE_RE);
  });
});

export const DEFAULT_TEMPLATE = '{board}_{title}_{pinId}';

export const TEMPLATE_PRESETS: readonly string[] = [
  '{board}_{title}_{pinId}',
  '{board}/{title}_{pinId}',
  '{pinId}_{title}',
  '{board}/{pinId}',
] as const;

export const MAX_FOLDER_BYTES = 120;
export const MAX_STEM_BYTES = 180;

export interface FilenameContext {
  boardName?: string;
  sourceLabel?: string;
  title?: string;
  pinId?: string;
  author?: string;
  mediaIndex?: number; // 0-based
  totalMedia?: number; // default 1
}

export interface FormatFilenameOptions {
  maxFolderBytes?: number;
  maxStemBytes?: number;
}

export interface DedupPathOptions {
  maxStemBytes?: number;
}

export interface TemplatePreview {
  single: string;
  carousel: string;
  hasSubfolder: boolean;
}

const UTF8_ENCODER = new TextEncoder();
const MULTI_DOT_RE = /\.{2,}/g;
const WINDOWS_RESERVED_RE =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[1-9]|LPT[1-9])\s*(?:\.|$)/i;
const EDGE_TRIM_RE = /^[.\s_-]+|[.\s_-]+$/g;
const LEADING_TRIM_RE = /^[.\s_-]+/;
const TRAILING_TRIM_RE = /[.\s_-]+$/;
const SAFE_EXT_RE = /^[a-z0-9]{1,10}$/;
const TOKEN_RE = /\{(board|title|pinId|author|index|ext)\}/gi;
const TRAILING_EXT_TOKEN_RE = /\.\{ext\}\s*$/i;
const FIRST_INDEX_TOKEN_RE = /\{index\}/i;
const FIRST_PINID_TOKEN_RE = /\{pinId\}/i;
const OBFUSCATED_ID_RE = /^e1_[A-Za-z0-9_-]{1,512}$/;
const ILLEGAL_CHAR_SET = new Set(['/', '\\', ':', '*', '?', '"', '<', '>', '|']);

interface SegmentPart {
  text: string;
  protected: boolean;
}

const PREVIEW_BASE_CTX = {
  boardName: 'Ceramics',
  sourceLabel: 'Home',
  title: 'Minimalist Mug',
  pinId: '15762667477554823',
  author: 'studio',
};

type GraphemeSegmenter = { segment(input: string): Iterable<{ segment: string }> };
let cachedSegmenter: GraphemeSegmenter | null | undefined;

function isDisallowedInvisibleOrControl(code: number): boolean {
  return (
    (code >= 0x80 && code <= 0x9f) ||
    code === 0x00ad || // SHY (soft hyphen)
    code === 0x061c || // ALM
    code === 0x200b || // ZWSP
    code === 0x200c || // ZWNJ
    code === 0x200e || // LRM
    code === 0x200f || // RLM
    (code >= 0x202a && code <= 0x202e) || // bidi embeddings/overrides
    code === 0x2060 || // WJ (word joiner)
    (code >= 0x2066 && code <= 0x2069) || // bidi isolates
    code === 0xfeff // BOM / ZWNBSP
  );
}

function stripUnsafeUnicode(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] ?? '';
        out += input[i + 1] ?? '';
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isDisallowedInvisibleOrControl(code)) {
      continue;
    }
    out += input[i] ?? '';
  }
  return out;
}

function replaceIllegalCharsWithSpace(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? '';
    const code = input.charCodeAt(i);
    if (ILLEGAL_CHAR_SET.has(ch) || code <= 0x1f || code === 0x7f) {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

function normalizeExt(ext: string): string {
  if (typeof ext !== 'string') {
    return 'bin';
  }
  const cleaned = ext.trim().replace(/^\.+/, '').toLowerCase();
  if (!SAFE_EXT_RE.test(cleaned)) {
    return 'bin';
  }
  return cleaned === 'jpeg' ? 'jpg' : cleaned;
}

function sanitizeTokenValue(raw: string): string {
  if (!raw) {
    return '';
  }
  let cleaned = stripUnsafeUnicode(raw);
  cleaned = replaceIllegalCharsWithSpace(cleaned);
  cleaned = cleaned.replace(MULTI_DOT_RE, ' ');
  cleaned = cleaned.replace(/\s+/g, ' ');
  return cleaned.replace(EDGE_TRIM_RE, '');
}

function sanitizePinIdToken(raw: string): { value: string; isObfuscated: boolean } {
  if (!raw) {
    return { value: '', isObfuscated: false };
  }
  const trimmed = raw.trim();
  if (OBFUSCATED_ID_RE.test(trimmed)) {
    return { value: trimmed, isObfuscated: true };
  }
  return { value: sanitizeTokenValue(raw), isObfuscated: false };
}

function cleanRawExpanded(raw: string): string {
  return replaceIllegalCharsWithSpace(stripUnsafeUnicode(raw)).replace(MULTI_DOT_RE, ' ');
}

function collapseSeparatorsInner(value: string): string {
  let s = value;
  s = s.replace(/[ \t]+/g, ' ');
  s = s.replace(/_(?:[ \t]*_)+/g, '_');
  s = s.replace(/-(?:[ \t]*-)+/g, '-');
  s = s.replace(/_[ \t]*-/g, '_').replace(/-[ \t]*_/g, '_');
  s = s.replace(/[ \t]*_[ \t]*/g, '_');
  return s;
}

function expandSegmentParts(
  segTemplate: string,
  tokenMap: Record<string, string>,
  pinIdIsObfuscated: boolean,
): SegmentPart[] {
  const parts: SegmentPart[] = [];
  const pushPart = (text: string, isProtected: boolean): void => {
    if (!text) {
      return;
    }
    if (!isProtected && parts.length > 0 && !parts[parts.length - 1]!.protected) {
      parts[parts.length - 1]!.text += text;
      return;
    }
    parts.push({ text, protected: isProtected });
  };

  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(segTemplate)) !== null) {
    if (match.index > lastIndex) {
      pushPart(segTemplate.slice(lastIndex, match.index), false);
    }
    const tokenKey = (match[1] ?? '').toLowerCase();
    const val = tokenMap[tokenKey] ?? '';
    const isProtected = tokenKey === 'pinid' && pinIdIsObfuscated && val !== '';
    pushPart(val, isProtected);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < segTemplate.length) {
    pushPart(segTemplate.slice(lastIndex), false);
  }
  return parts;
}

function collapseSegmentParts(parts: SegmentPart[]): SegmentPart[] {
  const out: SegmentPart[] = [];
  for (const part of parts) {
    if (part.protected) {
      if (part.text) {
        out.push({ text: part.text, protected: true });
      }
      continue;
    }
    const cleaned = collapseSeparatorsInner(cleanRawExpanded(part.text));
    if (!cleaned) {
      continue;
    }
    if (out.length > 0 && !out[out.length - 1]!.protected) {
      out[out.length - 1]!.text = collapseSeparatorsInner(out[out.length - 1]!.text + cleaned);
    } else {
      out.push({ text: cleaned, protected: false });
    }
  }

  while (out.length > 0 && !out[0]!.protected) {
    const trimmed = out[0]!.text.replace(LEADING_TRIM_RE, '');
    if (trimmed) {
      out[0]!.text = trimmed;
      break;
    }
    out.shift();
  }

  while (out.length > 0 && !out[out.length - 1]!.protected) {
    const last = out[out.length - 1]!;
    const trimmed = last.text.replace(TRAILING_TRIM_RE, '');
    if (trimmed) {
      last.text = trimmed;
      break;
    }
    out.pop();
  }

  return out;
}

function joinSegmentParts(parts: SegmentPart[]): string {
  let out = '';
  for (const part of parts) {
    out += part.text;
  }
  return out;
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function splitGraphemes(input: string): Iterable<string> {
  if (cachedSegmenter === undefined) {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      cachedSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    } else {
      cachedSegmenter = null;
    }
  }
  if (!cachedSegmenter) {
    return input;
  }
  const clusters: string[] = [];
  for (const part of cachedSegmenter.segment(input)) {
    clusters.push(part.segment);
  }
  return clusters;
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || !input) {
    return '';
  }
  let usedBytes = 0;
  let result = '';
  for (const cluster of splitGraphemes(input)) {
    const clusterBytes = UTF8_ENCODER.encode(cluster).byteLength;
    if (usedBytes + clusterBytes > maxBytes) {
      break;
    }
    result += cluster;
    usedBytes += clusterBytes;
  }
  return result;
}

function finalizeSegment(raw: string, maxBytes: number): string {
  if (!raw || maxBytes <= 0) {
    return '';
  }
  const truncated = byteLength(raw) > maxBytes;
  let s = truncated ? truncateUtf8Bytes(raw, maxBytes).replace(TRAILING_TRIM_RE, '') : raw;
  if (!s) {
    return '';
  }
  if (WINDOWS_RESERVED_RE.test(s)) {
    s = `_${s}`;
    if (UTF8_ENCODER.encode(s).byteLength > maxBytes) {
      s = truncateUtf8Bytes(s, maxBytes).replace(TRAILING_TRIM_RE, '');
    }
  }
  return s;
}

function extractBoundarySeparator(cleanedText: string, side: 'trailing' | 'leading'): string {
  const match =
    side === 'trailing' ? /([ \t._-]+)$/.exec(cleanedText) : /^([ \t._-]+)/.exec(cleanedText);
  if (!match) {
    return '';
  }
  const raw = match[1] ?? '';
  if (raw.includes('_')) {
    return '_';
  }
  if (raw.includes('-')) {
    return raw.replace(/[ \t]+/g, ' ').replace(/-(?:[ \t]*-)+/g, '-');
  }
  return raw.replace(/[ \t]+/g, ' ');
}

function byteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function extractPartsBoundarySeparator(
  rawParts: SegmentPart[],
  side: 'trailing' | 'leading',
): string {
  if (rawParts.length === 0) {
    return '';
  }
  const edgePart = side === 'trailing' ? rawParts[rawParts.length - 1]! : rawParts[0]!;
  if (edgePart.protected) {
    return '';
  }
  return extractBoundarySeparator(cleanRawExpanded(edgePart.text), side);
}

interface MatchedFixedToken {
  kind: 'index' | 'pinid';
  index: number;
  length: number;
  value: string;
}

function clampSlots(slots: string[], budget: number): void {
  if (slots.length === 0) {
    return;
  }
  const total = slots.reduce((sum, s) => sum + byteLength(s), 0);
  if (total <= budget) {
    return;
  }
  if (budget <= 0) {
    for (let i = 0; i < slots.length; i += 1) {
      slots[i] = '';
    }
    return;
  }
  if (slots.length === 2) {
    const pLen = byteLength(slots[0] ?? '');
    const sLen = byteLength(slots[1] ?? '');
    const halfLow = Math.floor(budget / 2);
    if (pLen <= halfLow) {
      slots[1] = truncateUtf8Bytes(slots[1] ?? '', budget - pLen).replace(TRAILING_TRIM_RE, '');
    } else if (sLen <= halfLow) {
      slots[0] = truncateUtf8Bytes(slots[0] ?? '', budget - sLen).replace(TRAILING_TRIM_RE, '');
    } else {
      const nextP = truncateUtf8Bytes(slots[0] ?? '', halfLow).replace(TRAILING_TRIM_RE, '');
      slots[0] = nextP;
      slots[1] = truncateUtf8Bytes(slots[1] ?? '', Math.max(0, budget - byteLength(nextP))).replace(
        TRAILING_TRIM_RE,
        '',
      );
    }
    return;
  }

  const lengths = slots.map((s) => byteLength(s));
  const fixedMask = lengths.map(() => false);
  let remaining = budget;
  let activeCount = slots.length;

  while (activeCount > 0) {
    const share = Math.floor(remaining / activeCount);
    let settledAny = false;
    for (let i = 0; i < slots.length; i += 1) {
      if (!fixedMask[i] && (lengths[i] ?? 0) <= share) {
        fixedMask[i] = true;
        remaining -= lengths[i] ?? 0;
        activeCount -= 1;
        settledAny = true;
      }
    }
    if (!settledAny) {
      break;
    }
  }

  let left = remaining;
  let unfixedLeft = activeCount;
  for (let i = 0; i < slots.length; i += 1) {
    if (fixedMask[i]) {
      continue;
    }
    const alloc = unfixedLeft > 0 ? Math.floor(left / unfixedLeft) : 0;
    const truncated = truncateUtf8Bytes(slots[i] ?? '', alloc).replace(TRAILING_TRIM_RE, '');
    slots[i] = truncated;
    left = Math.max(0, left - byteLength(truncated));
    unfixedLeft -= 1;
  }
}

function buildSegmentPreservingTokens(
  segTemplate: string,
  tokenMap: Record<string, string>,
  pinIdIsObfuscated: boolean,
  preserveIndex: boolean,
  formattedIndex: string,
  preservePinId: boolean,
  maxBytes: number,
): string {
  const tokens: MatchedFixedToken[] = [];
  if (preserveIndex && formattedIndex) {
    const idxMatch = FIRST_INDEX_TOKEN_RE.exec(segTemplate);
    if (idxMatch) {
      tokens.push({
        kind: 'index',
        index: idxMatch.index,
        length: idxMatch[0].length,
        value: formattedIndex,
      });
    }
  }
  if (preservePinId && tokenMap.pinid) {
    const pinMatch = FIRST_PINID_TOKEN_RE.exec(segTemplate);
    if (pinMatch) {
      tokens.push({
        kind: 'pinid',
        index: pinMatch.index,
        length: pinMatch[0].length,
        value: tokenMap.pinid,
      });
    }
  }
  if (tokens.length === 0) {
    return '';
  }
  tokens.sort((a, b) => a.index - b.index);

  const rawGapParts: SegmentPart[][] = [];
  const origGaps: string[] = [];
  let cursor = 0;
  for (const tok of tokens) {
    const parts = expandSegmentParts(
      segTemplate.slice(cursor, tok.index),
      tokenMap,
      pinIdIsObfuscated,
    );
    rawGapParts.push(parts);
    origGaps.push(joinSegmentParts(collapseSegmentParts(parts)));
    cursor = tok.index + tok.length;
  }
  const tailParts = expandSegmentParts(segTemplate.slice(cursor), tokenMap, pinIdIsObfuscated);
  rawGapParts.push(tailParts);
  origGaps.push(joinSegmentParts(collapseSegmentParts(tailParts)));

  const gapSepAfter: string[] = origGaps.map((_, i) =>
    i < tokens.length ? extractPartsBoundarySeparator(rawGapParts[i] ?? [], 'trailing') : '',
  );
  const gapSepBefore: string[] = origGaps.map((_, i) =>
    i > 0 ? extractPartsBoundarySeparator(rawGapParts[i] ?? [], 'leading') : '',
  );

  // Reserve {index} first, then {pinId} if fixed tokens alone exceed maxBytes.
  const tokValues = tokens.map((tok) => tok.value);
  const indexTokIdx = tokens.findIndex((tok) => tok.kind === 'index');
  const pinTokIdx = tokens.findIndex((tok) => tok.kind === 'pinid');

  const computeBetweenSep = (gapIdx: number, gapText: string): string => {
    const isLeading = gapIdx === 0;
    const isTrailing = gapIdx === tokens.length;
    if (isLeading) {
      return gapText ? (gapSepAfter[gapIdx] ?? '') : '';
    }
    if (isTrailing) {
      return gapText ? (gapSepBefore[gapIdx] ?? '') : '';
    }
    if (gapText) {
      return `${gapSepBefore[gapIdx] ?? ''}${gapText}${gapSepAfter[gapIdx] ?? ''}`;
    }
    return gapSepBefore[gapIdx] || gapSepAfter[gapIdx] || '';
  };

  const computeFixedSepBytes = (gaps: string[]): number => {
    let sum = 0;
    for (let i = 0; i < gaps.length; i += 1) {
      const gapText = gaps[i] ?? '';
      if (i === 0) {
        sum += gapText ? byteLength(gapSepAfter[i] ?? '') : 0;
      } else if (i === tokens.length) {
        sum += gapText ? byteLength(gapSepBefore[i] ?? '') : 0;
      } else if (gapText) {
        sum += byteLength(gapSepBefore[i] ?? '') + byteLength(gapSepAfter[i] ?? '');
      } else {
        sum += byteLength(gapSepBefore[i] || gapSepAfter[i] || '');
      }
    }
    return sum;
  };

  if (indexTokIdx >= 0 && byteLength(tokValues[indexTokIdx] ?? '') > maxBytes) {
    tokValues[indexTokIdx] = truncateUtf8Bytes(tokValues[indexTokIdx] ?? '', maxBytes);
  }
  if (pinTokIdx >= 0) {
    const indexBytes = indexTokIdx >= 0 ? byteLength(tokValues[indexTokIdx] ?? '') : 0;
    const emptyGapSepBytes = computeFixedSepBytes(origGaps.map(() => ''));
    const pinBudget = Math.max(0, maxBytes - indexBytes - emptyGapSepBytes);
    const pinVal = tokValues[pinTokIdx] ?? '';
    if (byteLength(pinVal) > pinBudget) {
      tokValues[pinTokIdx] = truncateUtf8Bytes(pinVal, pinBudget);
    }
  }

  const fixedTokBytes = tokValues.reduce((sum, v) => sum + byteLength(v), 0);

  const buildFromGaps = (gaps: string[]): string => {
    let out = '';
    for (let i = 0; i < tokens.length; i += 1) {
      const gapText = gaps[i] ?? '';
      if (i === 0) {
        out += gapText + computeBetweenSep(i, gapText);
      } else {
        out += computeBetweenSep(i, gapText);
      }
      out += tokValues[i] ?? '';
    }
    const lastGap = gaps[tokens.length] ?? '';
    out += computeBetweenSep(tokens.length, lastGap) + lastGap;
    return out;
  };

  const clampGapsForBudget = (targetMaxBytes: number): string[] => {
    const gaps = [...origGaps];
    // Account for separators that disappear when a gap shrinks to empty.
    const sepBytes = computeFixedSepBytes(gaps);
    const remaining = Math.max(0, targetMaxBytes - fixedTokBytes - sepBytes);
    clampSlots(gaps, remaining);
    // If any middle/edge gap emptied and freed separator bytes isn't an issue; guarantee <= targetMaxBytes.
    while (byteLength(buildFromGaps(gaps)) > targetMaxBytes && gaps.some((g) => g.length > 0)) {
      const cur = byteLength(buildFromGaps(gaps));
      const excess = cur - targetMaxBytes;
      let longestIdx = -1;
      let longestLen = 0;
      for (let i = 0; i < gaps.length; i += 1) {
        const len = byteLength(gaps[i] ?? '');
        if (len > longestLen) {
          longestLen = len;
          longestIdx = i;
        }
      }
      if (longestIdx < 0) {
        break;
      }
      const nextLen = Math.max(0, longestLen - excess);
      gaps[longestIdx] = truncateUtf8Bytes(gaps[longestIdx] ?? '', nextLen).replace(
        TRAILING_TRIM_RE,
        '',
      );
    }
    return gaps;
  };

  let finalGaps = clampGapsForBudget(maxBytes);
  let result = buildFromGaps(finalGaps);
  if (WINDOWS_RESERVED_RE.test(result)) {
    const hasNonEmptyGap = finalGaps.some((g) => g.length > 0);
    if (byteLength(result) + 1 > maxBytes && hasNonEmptyGap) {
      finalGaps = clampGapsForBudget(Math.max(0, maxBytes - 1));
      result = buildFromGaps(finalGaps);
    }
    if (
      WINDOWS_RESERVED_RE.test(result) ||
      (finalGaps.some((g) => g.length > 0) && byteLength(result) + 1 <= maxBytes)
    ) {
      result = `_${result}`;
    }
  }
  return result;
}

export function formatFilename(
  template: string,
  ctx: FilenameContext,
  ext: string,
  options?: FormatFilenameOptions,
): string {
  const safeExt = normalizeExt(ext);
  const maxFolderBytes = normalizePositiveInt(options?.maxFolderBytes, MAX_FOLDER_BYTES);
  const maxStemBytes = normalizePositiveInt(options?.maxStemBytes, MAX_STEM_BYTES);

  const total = normalizePositiveInt(ctx.totalMedia, 1);
  const idx = normalizeNonNegativeInt(ctx.mediaIndex, 0);
  const isMulti = total > 1 || idx > 0;
  const padWidth = Math.max(2, String(Math.max(total, idx + 1)).length);
  const formattedIndex = isMulti ? String(idx + 1).padStart(padWidth, '0') : '';

  const pinIdTokenInfo = sanitizePinIdToken(ctx.pinId ?? '');
  const tokenMap: Record<string, string> = {
    board: sanitizeTokenValue(ctx.boardName ?? '') || sanitizeTokenValue(ctx.sourceLabel ?? ''),
    title: sanitizeTokenValue(ctx.title ?? ''),
    pinid: pinIdTokenInfo.value,
    author: sanitizeTokenValue(ctx.author ?? ''),
    index: formattedIndex,
    ext: safeExt,
  };

  const hasIndexToken = FIRST_INDEX_TOKEN_RE.test(template);
  // Split literal '/' BEFORE token substitution so only template-authored slashes create folders.
  const rawSegments = template.split('/').filter((seg) => {
    const trimmed = seg.trim();
    return trimmed !== '' && trimmed !== '.' && trimmed !== '..';
  });

  if (rawSegments.length > 0) {
    const lastIdx = rawSegments.length - 1;
    const lastSeg = rawSegments[lastIdx] ?? '';
    rawSegments[lastIdx] = lastSeg.replace(TRAILING_EXT_TOKEN_RE, '');
  }

  const expandedSegments = rawSegments.map((seg) => {
    const parts = expandSegmentParts(seg, tokenMap, pinIdTokenInfo.isObfuscated);
    return joinSegmentParts(collapseSegmentParts(parts));
  });

  const rawFolders = rawSegments.slice(0, -1);
  const folderSegments = expandedSegments.slice(0, -1);
  const lastTemplate = rawSegments.length > 0 ? (rawSegments[rawSegments.length - 1] ?? '') : '';
  const rawStem =
    expandedSegments.length > 0 ? (expandedSegments[expandedSegments.length - 1] ?? '') : '';

  const getPreservationFlags = (
    segTemplate: string,
    expandedSeg: string,
    maxBytes: number,
  ): { preserveIndex: boolean; preservePinId: boolean } | null => {
    const preserveIndex = Boolean(
      isMulti && formattedIndex && FIRST_INDEX_TOKEN_RE.test(segTemplate),
    );
    const preservePinId = Boolean(tokenMap.pinid && FIRST_PINID_TOKEN_RE.test(segTemplate));
    if (!preserveIndex && !preservePinId) {
      return null;
    }
    const effectiveBytes =
      byteLength(expandedSeg) + (WINDOWS_RESERVED_RE.test(expandedSeg) ? 1 : 0);
    if (effectiveBytes <= maxBytes) {
      return null;
    }
    return { preserveIndex, preservePinId };
  };

  const finalFolders: string[] = [];
  for (let i = 0; i < folderSegments.length; i++) {
    const folderTemplate = rawFolders[i] ?? '';
    const folder = folderSegments[i] ?? '';
    const flags = getPreservationFlags(folderTemplate, folder, maxFolderBytes);
    const finalized = flags
      ? buildSegmentPreservingTokens(
          folderTemplate,
          tokenMap,
          pinIdTokenInfo.isObfuscated,
          flags.preserveIndex,
          formattedIndex,
          flags.preservePinId,
          maxFolderBytes,
        )
      : finalizeSegment(folder, maxFolderBytes);
    if (finalized) {
      finalFolders.push(finalized);
    }
  }

  const autoSuffix = isMulti && !hasIndexToken ? `_${formattedIndex}` : '';
  const suffixBytes = byteLength(autoSuffix);
  const baseBudget = Math.max(1, maxStemBytes - suffixBytes);

  let base: string;
  const stemFlags = getPreservationFlags(lastTemplate, rawStem, baseBudget);
  if (stemFlags) {
    base = buildSegmentPreservingTokens(
      lastTemplate,
      tokenMap,
      pinIdTokenInfo.isObfuscated,
      stemFlags.preserveIndex,
      formattedIndex,
      stemFlags.preservePinId,
      baseBudget,
    );
  } else {
    base = finalizeSegment(rawStem, baseBudget);
  }
  if (!base) {
    const pinIdToken = tokenMap.pinid ?? '';
    const fallback = pinIdToken ? `pin_${pinIdToken}` : 'pin_unknown';
    base = finalizeSegment(fallback, baseBudget) || 'pin_unknown';
  }

  let finalStem = autoSuffix ? `${base}${autoSuffix}` : base;
  if (WINDOWS_RESERVED_RE.test(finalStem)) {
    finalStem = `_${finalStem}`;
  }

  return [...finalFolders, `${finalStem}.${safeExt}`].join('/');
}

export function previewTemplate(template: string): TemplatePreview {
  const single = formatFilename(
    template,
    { ...PREVIEW_BASE_CTX, mediaIndex: 0, totalMedia: 1 },
    'jpg',
  );
  const carousel = formatFilename(
    template,
    { ...PREVIEW_BASE_CTX, mediaIndex: 0, totalMedia: 3 },
    'jpg',
  );
  return {
    single,
    carousel,
    hasSubfolder: single.includes('/') || carousel.includes('/'),
  };
}

export function dedupPath(
  path: string,
  usedCaseInsensitive: Set<string>,
  options?: DedupPathOptions,
): string {
  const lowerInitial = path.toLowerCase();
  if (!usedCaseInsensitive.has(lowerInitial)) {
    usedCaseInsensitive.add(lowerInitial);
    return path;
  }

  const maxStemBytes =
    options?.maxStemBytes !== undefined
      ? normalizePositiveInt(options.maxStemBytes, MAX_STEM_BYTES)
      : undefined;

  const lastSlash = path.lastIndexOf('/');
  const dirPrefix = lastSlash >= 0 ? path.slice(0, lastSlash + 1) : '';
  const basename = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;

  const lastDot = basename.lastIndexOf('.');
  const stem = lastDot <= 0 ? basename : basename.slice(0, lastDot);
  const ext = lastDot <= 0 ? '' : basename.slice(lastDot);

  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    let candidateStem = `${stem}${suffix}`;
    if (maxStemBytes !== undefined) {
      const budget = maxStemBytes - byteLength(suffix);
      if (byteLength(stem) > budget) {
        const trimmed =
          budget > 0 ? truncateUtf8Bytes(stem, budget).replace(TRAILING_TRIM_RE, '') : '';
        // When the budget cannot fit any stem bytes, omit the leading space before (n).
        candidateStem = trimmed ? `${trimmed}${suffix}` : `(${n})`;
      }
    }
    const candidate = `${dirPrefix}${candidateStem}${ext}`;
    const lowerCandidate = candidate.toLowerCase();
    if (!usedCaseInsensitive.has(lowerCandidate)) {
      usedCaseInsensitive.add(lowerCandidate);
      return candidate;
    }
  }
}

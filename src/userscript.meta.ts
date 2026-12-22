import { EXCLUDED_PINTEREST_SUBDOMAINS, PINTEREST_TLDS } from './core/url-parser';

export interface UserscriptPackageMeta {
  version: string;
  description?: string;
  homepage?: string;
}

export const MATCH_PATTERNS: readonly string[] = PINTEREST_TLDS.map(
  (tld) => `*://*.pinterest.${tld}/*`,
);

/**
 * Explicit .com @exclude-match entries (no TLD wildcard — MV3/Tampermonkey safe).
 * Regional TLDs (e.g. accounts.pinterest.de) are guarded at runtime by isExcludedPinterestHost().
 */
export const EXCLUDE_MATCH_PATTERNS: readonly string[] = EXCLUDED_PINTEREST_SUBDOMAINS.map(
  (subdomain) => `*://${subdomain}.pinterest.com/*`,
);

/**
 * Valid Tampermonkey @connect entries: base domain `pinimg.com` covers subdomains;
 * explicit CDN hosts included for clarity. NEVER use `*.pinimg.com`.
 */
export const CONNECT_HOSTS = [
  'pinimg.com',
  'i.pinimg.com',
  'v.pinimg.com',
  'v1.pinimg.com',
  'self',
] as const;

/**
 * Exact @grant list matching M1-M5 usage.
 * Intentionally excludes GM_webRequest (removed in Chrome MV3 TM 5.2+) and GM_deleteValue.
 */
export const GRANTS = [
  'GM_xmlhttpRequest',
  'GM_download',
  'GM_getValue',
  'GM_setValue',
  'GM_registerMenuCommand',
  'GM_unregisterMenuCommand',
  'GM_setClipboard',
  'window.onurlchange',
  'unsafeWindow',
] as const;

export const RUN_AT = 'document-start' as const;

export const USERSCRIPT_META = {
  name: 'PinterestSaver',
  nameZhCN: 'PinterestSaver — Pinterest 原画质保存',
  namespace: 'https://github.com/AdaSeraph/PinterestSaver',
  defaultDescription:
    'Save native-resolution originals, GIFs, carousels, story pins, and highest-quality MP4 videos from Pinterest with strict zero-fallback verification.',
  descriptionZhCN:
    '严格保存 Pinterest 原生画质原图（originals/，绝不回退缩略图）、GIF 动图、轮播图、灵感 Pin 与最高画质 MP4 视频，支持逐张/ZIP 批量下载、自定义命名与去重记录。',
  author: 'AdaSeraph',
  license: 'MIT',
  defaultHomepage: 'https://github.com/AdaSeraph/PinterestSaver',
} as const;

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function formatMetaLine(key: string, value: string): string {
  return `// @${key.padEnd(18)}${value}`;
}

/**
 * Build-time pure metadata block generator emitting `// ==UserScript==` at byte 0.
 * Zero external CDN @require, @resource, or @icon entries.
 */
export function buildUserscriptHeader(pkg: UserscriptPackageMeta): string {
  const version = sanitizeHeaderValue(pkg.version);
  if (!version) {
    throw new Error('Userscript package version must be a non-empty string');
  }

  const description =
    sanitizeHeaderValue(pkg.description ?? '') || USERSCRIPT_META.defaultDescription;
  const homepage = sanitizeHeaderValue(pkg.homepage ?? '') || USERSCRIPT_META.defaultHomepage;
  const supportUrl = `${homepage.replace(/\/+$/, '')}/issues`;

  const lines: string[] = [
    '// ==UserScript==',
    formatMetaLine('name', USERSCRIPT_META.name),
    formatMetaLine('name:zh-CN', USERSCRIPT_META.nameZhCN),
    formatMetaLine('namespace', USERSCRIPT_META.namespace),
    formatMetaLine('version', version),
    formatMetaLine('description', description),
    formatMetaLine('description:zh-CN', USERSCRIPT_META.descriptionZhCN),
    formatMetaLine('author', USERSCRIPT_META.author),
    formatMetaLine('license', USERSCRIPT_META.license),
    formatMetaLine('homepageURL', homepage),
    formatMetaLine('supportURL', supportUrl),
    ...MATCH_PATTERNS.map((pattern) => formatMetaLine('match', pattern)),
    ...EXCLUDE_MATCH_PATTERNS.map((pattern) => formatMetaLine('exclude-match', pattern)),
    ...CONNECT_HOSTS.map((host) => formatMetaLine('connect', host)),
    formatMetaLine('run-at', RUN_AT),
    ...GRANTS.map((grant) => formatMetaLine('grant', grant)),
    '// ==/UserScript==',
  ];

  return `${lines.join('\n')}\n`;
}

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import {
  buildUserscriptHeader,
  CONNECT_HOSTS,
  EXCLUDE_MATCH_PATTERNS,
  GRANTS,
  MATCH_PATTERNS,
  type UserscriptPackageMeta,
} from '../src/userscript.meta';

const EXPECTED_OUTPUT_FILE = 'pinterest-saver.user.js';

function readPackageMeta(): UserscriptPackageMeta {
  const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    version?: unknown;
    description?: unknown;
    homepage?: unknown;
  };
  if (typeof raw.version !== 'string' || !raw.version.trim()) {
    throw new Error('package.json must contain a valid non-empty "version" string');
  }
  return {
    version: raw.version,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    homepage: typeof raw.homepage === 'string' ? raw.homepage : undefined,
  };
}

const PARTIAL_TLD_WILDCARD_RE = /pinterest[^/*]*\*/i;

function assertMetadataInvariants(): void {
  if (MATCH_PATTERNS.length !== 45) {
    throw new Error(`Expected exactly 45 @match patterns, got ${MATCH_PATTERNS.length}`);
  }
  if (MATCH_PATTERNS.some((p) => PARTIAL_TLD_WILDCARD_RE.test(p))) {
    throw new Error('@match patterns must never use TLD wildcard pinterest.*');
  }
  if (EXCLUDE_MATCH_PATTERNS.some((p) => PARTIAL_TLD_WILDCARD_RE.test(p))) {
    throw new Error('@exclude-match patterns must never use TLD wildcard pinterest.*');
  }
  if (CONNECT_HOSTS.some((h) => h.includes('*'))) {
    throw new Error('@connect entries must never contain wildcards');
  }
  const grantList: readonly string[] = GRANTS;
  if (grantList.includes('GM_webRequest') || grantList.includes('GM.webRequest')) {
    throw new Error('GM_webRequest / GM.webRequest is forbidden in Tampermonkey MV3');
  }
}

export function userscriptBannerPlugin(): Plugin {
  return {
    name: 'pinterest-saver-userscript-banner',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      assertMetadataInvariants();
      const header = buildUserscriptHeader(readPackageMeta());
      const keys = Object.keys(bundle);

      if (keys.length !== 1 || keys[0] !== EXPECTED_OUTPUT_FILE) {
        this.error(
          `Expected strictly 1 output file (${EXPECTED_OUTPUT_FILE}), found: ${keys.join(', ') || '(none)'}`,
        );
      }

      const entry = bundle[EXPECTED_OUTPUT_FILE];
      if (!entry || entry.type !== 'chunk') {
        this.error(`Expected ${EXPECTED_OUTPUT_FILE} to be a JS chunk`);
      }

      const cleanCode = entry.code.replace(/^\uFEFF/, '');
      entry.code = `${header}\n${cleanCode}`;

      if (!entry.code.startsWith('// ==UserScript==\n')) {
        this.error('Generated userscript must start with "// ==UserScript==\\n" at byte 0');
      }
    },
  };
}

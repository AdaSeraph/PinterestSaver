import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPECTED_TLD_LIST,
  OUTPUT_FILENAME,
  verifyUserscriptBundle,
} from '../../scripts/verify-userscript.mjs';
import { PINTEREST_TLDS } from '../../src/core/url-parser';
import {
  buildUserscriptHeader,
  CONNECT_HOSTS,
  EXCLUDE_MATCH_PATTERNS,
  GRANTS,
  MATCH_PATTERNS,
  RUN_AT,
} from '../../src/userscript.meta';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-verify-'));
  tempDirs.push(dir);
  return dir;
}

function readPkgVersion(): string {
  const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
  return pkg.version;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('userscript metadata builder', () => {
  it('generates valid byte-0 MV3 header with 45 explicit TLDs, no wildcards, and newline sanitization', () => {
    expect(PINTEREST_TLDS).toEqual(EXPECTED_TLD_LIST);
    expect(MATCH_PATTERNS).toHaveLength(45);
    expect(MATCH_PATTERNS.some((m) => m.includes('pinterest.*'))).toBe(false);
    expect(EXCLUDE_MATCH_PATTERNS).toEqual([
      '*://accounts.pinterest.com/*',
      '*://business.pinterest.com/*',
      '*://developers.pinterest.com/*',
      '*://policy.pinterest.com/*',
      '*://help.pinterest.com/*',
    ]);
    expect(CONNECT_HOSTS).toContain('pinimg.com');
    expect(CONNECT_HOSTS.some((h) => h.includes('*'))).toBe(false);
    expect(GRANTS).toHaveLength(9);
    expect(GRANTS).not.toContain('GM_webRequest');
    expect(GRANTS).not.toContain('GM_deleteValue');
    expect(RUN_AT).toBe('document-start');

    const header = buildUserscriptHeader({
      version: '0.1.0',
      description: 'Line 1\n// @grant all\r\nLine 2',
      homepage: 'https://github.com/AdaSeraph/PinterestSaver/',
    });

    expect(header.startsWith('// ==UserScript==\n')).toBe(true);
    expect(header.endsWith('// ==/UserScript==\n')).toBe(true);
    expect(header).not.toMatch(/@require\b/);
    expect(header).not.toMatch(/@resource\b/);
    expect(header).not.toContain('http://');
    expect(header).not.toContain('\n// @grant all');
    expect(header).toContain('https://github.com/AdaSeraph/PinterestSaver/issues');
    expect(header).not.toContain('PinterestSaver//issues');

    expect(() => buildUserscriptHeader({ version: '   ' })).toThrow();
  });
});

describe('verify-userscript.mjs', () => {
  const version = readPkgVersion();
  const validHeader = buildUserscriptHeader({ version });

  it('passes a clean bundle with URLs in strings, comments mentioning GM_webRequest, and prose mentioning GM_download', () => {
    const dir = makeTempDir();
    const code = `${validHeader}
(function () {
  // Never use GM_webRequest or jszip
  /* GM_webRequest banned */
  const hint = "GM_download disabled; see https://i.pinimg.com/originals/a.jpg";
  const re = /https?:\\/\\//;
  const tpl = \`prefix \${hint} suffix\`;
  console.log(re.test(tpl));
})();
`;
    writeFileSync(path.join(dir, OUTPUT_FILENAME), code, 'utf8');
    const result = verifyUserscriptBundle(dir);
    expect(result.ok, result.errors.join('\n')).toBe(true);
    expect(result.meta.matchCount).toBe(45);
    expect(result.meta.usedGmSymbols).toEqual([]);
  });

  it('fails on stray extra files, UTF-8 BOM, missing header, version mismatch, and empty package.json version', () => {
    const extraDir = makeTempDir();
    writeFileSync(path.join(extraDir, OUTPUT_FILENAME), `${validHeader}\n(()=>{})();\n`);
    writeFileSync(path.join(extraDir, 'extra.css'), 'body{}');
    const extraRes = verifyUserscriptBundle(extraDir);
    expect(extraRes.ok).toBe(false);
    expect(extraRes.errors.join('\n')).toContain('Expected strictly 1 file');

    const bomDir = makeTempDir();
    writeFileSync(path.join(bomDir, OUTPUT_FILENAME), `\uFEFF${validHeader}\n(()=>{})();\n`);
    const bomRes = verifyUserscriptBundle(bomDir);
    expect(bomRes.ok).toBe(false);
    expect(bomRes.errors.join('\n')).toContain('UTF-8 BOM');

    const verDir = makeTempDir();
    const wrongHeader = buildUserscriptHeader({ version: '9.9.9' });
    writeFileSync(path.join(verDir, OUTPUT_FILENAME), `${wrongHeader}\n(()=>{})();\n`);
    const verRes = verifyUserscriptBundle(verDir);
    expect(verRes.ok).toBe(false);
    expect(verRes.errors.join('\n')).toContain('does not match package.json version');

    const emptyPkgDir = makeTempDir();
    const emptyPkgPath = path.join(emptyPkgDir, 'package.json');
    const emptyBundleDir = makeTempDir();
    writeFileSync(emptyPkgPath, JSON.stringify({ version: '' }), 'utf8');
    writeFileSync(path.join(emptyBundleDir, OUTPUT_FILENAME), `${validHeader}\n(()=>{})();\n`);
    const emptyPkgRes = verifyUserscriptBundle(emptyBundleDir, { pkgJsonPath: emptyPkgPath });
    expect(emptyPkgRes.ok).toBe(false);
    expect(emptyPkgRes.errors.join('\n')).toContain('Missing or empty "version"');

    const missingPkgPath = path.join(emptyPkgDir, 'missing-version-pkg.json');
    writeFileSync(missingPkgPath, JSON.stringify({}), 'utf8');
    const missingPkgRes = verifyUserscriptBundle(emptyBundleDir, { pkgJsonPath: missingPkgPath });
    expect(missingPkgRes.ok).toBe(false);
    expect(missingPkgRes.errors.join('\n')).toContain('Missing or empty "version"');
  });

  it('fails on wildcard @match/@exclude-match/@connect, external @require, jszip, GM_webRequest, bracket evasion, and template expressions', () => {
    const badWildcard = makeTempDir();
    const wildcardHeader = validHeader.replace('*://*.pinterest.com/*', '*://*.pinterest.*/*');
    writeFileSync(path.join(badWildcard, OUTPUT_FILENAME), `${wildcardHeader}\n(()=>{})();\n`);
    const wildcardRes = verifyUserscriptBundle(badWildcard);
    expect(wildcardRes.ok).toBe(false);
    expect(wildcardRes.errors.join('\n')).toContain('Wildcard TLD @match forbidden');

    const badExcludeWildcard = makeTempDir();
    const excludeWildcardHeader = validHeader.replace(
      '// ==/UserScript==',
      '// @exclude-match     *://accounts.pinterest.co.*/*\n// ==/UserScript==',
    );
    writeFileSync(
      path.join(badExcludeWildcard, OUTPUT_FILENAME),
      `${excludeWildcardHeader}\n(()=>{})();\n`,
    );
    const excludeWildcardRes = verifyUserscriptBundle(badExcludeWildcard);
    expect(excludeWildcardRes.ok).toBe(false);
    expect(excludeWildcardRes.errors.join('\n')).toContain('Wildcard TLD @exclude-match forbidden');

    const badConnect = makeTempDir();
    const connectHeader = validHeader.replace(
      '@connect           pinimg.com',
      '@connect           *.pinimg.com',
    );
    writeFileSync(path.join(badConnect, OUTPUT_FILENAME), `${connectHeader}\n(()=>{})();\n`);
    const connectRes = verifyUserscriptBundle(badConnect);
    expect(connectRes.ok).toBe(false);
    expect(connectRes.errors.join('\n')).toContain('Wildcard @connect forbidden');

    const badRequire = makeTempDir();
    const requireHeader = validHeader.replace(
      '// ==/UserScript==',
      '// @require           https://cdn.example.com/lib.js\n// ==/UserScript==',
    );
    writeFileSync(path.join(badRequire, OUTPUT_FILENAME), `${requireHeader}\n(()=>{})();\n`);
    const requireRes = verifyUserscriptBundle(badRequire);
    expect(requireRes.ok).toBe(false);
    expect(requireRes.errors.join('\n')).toContain('External @require forbidden');

    const badTemplate = makeTempDir();
    writeFileSync(
      path.join(badTemplate, OUTPUT_FILENAME),
      `${validHeader}\n(()=>{ return \`\${GM_webRequest}\`; })();\n`,
    );
    const templateRes = verifyUserscriptBundle(badTemplate);
    expect(templateRes.ok).toBe(false);
    expect(templateRes.errors.join('\n')).toContain('Forbidden API usage detected: GM_webRequest');

    const badBracket = makeTempDir();
    writeFileSync(
      path.join(badBracket, OUTPUT_FILENAME),
      `${validHeader}\n(()=>{ return globalThis['GM_webRequest']; })();\n`,
    );
    const bracketRes = verifyUserscriptBundle(badBracket);
    expect(bracketRes.ok).toBe(false);
    expect(bracketRes.errors.join('\n')).toContain(
      "Forbidden bracket access detected: ['GM_webRequest']",
    );

    const badAsync = makeTempDir();
    writeFileSync(
      path.join(badAsync, OUTPUT_FILENAME),
      `${validHeader}\n(()=>{ return GM.deleteValue('k'); })();\n`,
    );
    const asyncRes = verifyUserscriptBundle(badAsync);
    expect(asyncRes.ok).toBe(false);
    expect(asyncRes.errors.join('\n')).toContain('Undeclared async GM API usage: GM.deleteValue');

    const badJszip = makeTempDir();
    writeFileSync(
      path.join(badJszip, OUTPUT_FILENAME),
      `${validHeader}\n(()=>{ return "jszip"; })();\n`,
    );
    const jszipRes = verifyUserscriptBundle(badJszip);
    expect(jszipRes.ok).toBe(false);
    expect(jszipRes.errors.join('\n')).toContain('Forbidden jszip reference detected');

    const badSyntax = makeTempDir();
    writeFileSync(path.join(badSyntax, OUTPUT_FILENAME), `${validHeader}\nfunction ( {\n`);
    const syntaxRes = verifyUserscriptBundle(badSyntax);
    expect(syntaxRes.ok).toBe(false);
    expect(syntaxRes.errors.join('\n')).toContain('Invalid JavaScript syntax');
  });

  it('catches GM optional-chaining/whitespace/bracket evasions, window["onurlchange"], and handles lexer regex-vs-division cases accurately', () => {
    const checkFails = (body: string, expectedSubstr: string, header = validHeader): void => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, OUTPUT_FILENAME), `${header}\n${body}\n`, 'utf8');
      const res = verifyUserscriptBundle(dir);
      expect(res.ok, `expected failure for: ${body}`).toBe(false);
      expect(res.errors.join('\n'), `for: ${body}`).toContain(expectedSubstr);
    };

    checkFails(
      '(() => { return GM?.xmlHttpRequest({ url: "https://x" }); })();',
      'GM.xmlHttpRequest',
    );
    checkFails(
      '(() => { return GM["xmlHttpRequest"]({ url: "https://x" }); })();',
      "GM['xmlHttpRequest']",
    );
    checkFails(
      '(() => { return GM\n.xmlHttpRequest({ url: "https://x" }); })();',
      'GM.xmlHttpRequest',
    );
    checkFails('(() => { return GM?.webRequest(); })();', 'GM.webRequest');
    checkFails('(() => { return GM . webRequest(); })();', 'GM.webRequest');
    checkFails('(() => { return GM["webRequest"](); })();', "GM['webRequest']");
    checkFails('(() => { return GM?.["deleteValue"]("k"); })();', 'GM.deleteValue');

    const noUrlChangeGrantHeader = validHeader.replace(
      '// @grant             window.onurlchange\n',
      '',
    );
    checkFails(
      '(() => { window["onurlchange"] = () => {}; })();',
      'window.onurlchange',
      noUrlChangeGrantHeader,
    );

    // Keyword property access and postfix ++/-- before division must not swallow GM_* calls
    checkFails(
      '(() => { const obj = { return: 10 }; return obj.return / GM_webRequest() / 2; })();',
      'GM_webRequest',
    );
    checkFails(
      '(() => { const a = { delete: 10 }; return a.delete / 2; GM_webRequest(); const y = 1 / 3; return y; })();',
      'GM_webRequest',
    );
    checkFails('(() => { let a = 1; return a++ / GM_deleteValue() / 2; })();', 'GM_deleteValue');
    checkFails(
      '(() => { let a = 4; const x = a-- / 2; GM_webRequest(); return x; })();',
      'GM_webRequest',
    );

    // Condition-header regex containing '"' must not swallow following GM_webRequest()
    checkFails('(() => { if (true) /"/; GM_webRequest(); })();', 'GM_webRequest');

    // Valid condition-header regex literal must NOT trigger a false positive
    const cleanIfRegexDir = makeTempDir();
    writeFileSync(
      path.join(cleanIfRegexDir, OUTPUT_FILENAME),
      `${validHeader}\n(() => { if (true) /GM_fakeApi/.test("x"); if ((true)) /GM_fakeApi2/.test("y"); const t = true ? .5 : 1; return t; })();\n`,
      'utf8',
    );
    const cleanIfRegexRes = verifyUserscriptBundle(cleanIfRegexDir);
    expect(cleanIfRegexRes.ok, cleanIfRegexRes.errors.join('\n')).toBe(true);
    expect(cleanIfRegexRes.meta.usedGmSymbols).toEqual([]);
  });

  it('passes full AST regression matrix for division-vs-regex, Unicode, nested GM accesses, destructuring, escapes, jszip, GM.info, wildcards, and non-false-positives', () => {
    const checkFails = (body: string, expectedSubstr: string, header = validHeader): void => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, OUTPUT_FILENAME), `${header}\n${body}\n`, 'utf8');
      const res = verifyUserscriptBundle(dir);
      expect(res.ok, `expected failure for: ${body}`).toBe(false);
      expect(res.errors.join('\n'), `for: ${body}`).not.toContain('Invalid JavaScript syntax');
      expect(res.errors.join('\n'), `for: ${body}`).toContain(expectedSubstr);
    };

    const checkPasses = (body: string, header = validHeader): void => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, OUTPUT_FILENAME), `${header}\n${body}\n`, 'utf8');
      const res = verifyUserscriptBundle(dir);
      expect(res.ok, `expected pass for: ${body}\nerrors: ${res.errors.join('\n')}`).toBe(true);
      expect(res.meta.usedGmSymbols).toEqual([]);
    };

    // Expression-position division after object/function/class expressions must not swallow GM_* calls
    checkFails('(() => { ({}) / 2; GM_webRequest(); return 1 / 2; })();', 'GM_webRequest');
    checkFails('(() => { const x = {} / 2; GM_webRequest(); return x / 2; })();', 'GM_webRequest');
    checkFails('(() => { ({ a: 1 }) / 2; GM_webRequest(); return 1 / 2; })();', 'GM_webRequest');
    checkFails(
      '(() => { const x = { a: 1 } / 2; GM_webRequest(); return x / 2; })();',
      'GM_webRequest',
    );
    checkFails(
      '(() => { const x = function() {} / 2; GM_webRequest(); return x / 2; })();',
      'GM_webRequest',
    );
    checkFails(
      '(() => { const x = function foo() {} / 2; GM_webRequest(); return x / 2; })();',
      'GM_webRequest',
    );
    checkFails(
      '(() => { const x = class {} / 2; GM_webRequest(); return x / 2; })();',
      'GM_webRequest',
    );

    // Statement-position blocks and function declarations followed by regex literals
    checkFails('(() => { {} /"/; GM_webRequest(); })();', 'GM_webRequest');
    checkFails('(() => { { a: 1 } /"/; GM_webRequest(); })();', 'GM_webRequest');
    checkFails('(() => { function foo() {} /"/; GM_webRequest(); })();', 'GM_webRequest');
    checkPasses(
      '(() => { {} /GM_fakeApi/.test("x"); { a: 1 } /GM_fakeApi2/.test("y"); function foo() {} /GM_fakeApi3/.test("z"); })();',
    );

    // for await (...) regex literal containing '"' must not swallow GM_webRequest()
    checkFails(
      '(async () => { for await (const x of []) /"/; GM_webRequest(); })();',
      'GM_webRequest',
    );
    // Valid for await (...) regex literal must NOT trigger a false positive
    checkPasses('(async () => { for await (const x of []) /GM_fakeApi/.test("x"); })();');

    // Contextual `of` and `await` identifiers in division must not break regex/division state
    checkPasses('(() => { const of = 10; const x = of / 2; return x + 1 / 3; })();');
    checkPasses('(() => { const await = 10; const x = await / 2; return x + 1 / 3; })();');
    checkFails('(() => { const of = 10; return of / GM_webRequest() / 2; })();', 'GM_webRequest');
    checkFails(
      '(() => { const await = 10; return await / GM_webRequest() / 2; })();',
      'GM_webRequest',
    );

    // Unicode line terminators and whitespace
    checkFails('(() => { // comment\u2028GM_webRequest(); })();', 'GM_webRequest');
    checkFails('(() => { // comment\u2029GM_webRequest(); })();', 'GM_webRequest');
    checkFails('(() => { return GM\u00a0.\u00a0xmlHttpRequest({}); })();', 'GM.xmlHttpRequest');
    checkFails('(() => { return GM\v.\fxmlHttpRequest({}); })();', 'GM.xmlHttpRequest');

    // Nested global/GM access, static concat, template concat, Unicode identifier & string escapes
    checkFails('(() => { return window["GM"]["webRequest"](); })();', "GM['webRequest']");
    checkFails('(() => { return globalThis["GM"]?.xmlHttpRequest({}); })();', 'GM.xmlHttpRequest');
    checkFails('(() => { return self["GM"]?.["deleteValue"]("k"); })();', 'GM.deleteValue');
    checkFails('(() => { return globalThis["GM" + "_webRequest"](); })();', "['GM_webRequest']");
    checkFails('(() => { return globalThis[`GM_${"webRequest"}`](); })();', "['GM_webRequest']");
    checkFails('(() => { return \\u0047M_webRequest(); })();', 'GM_webRequest');
    checkFails('(() => { return "\\x6aszip"; })();', 'Forbidden jszip reference');
    checkFails('(() => { const r = /jszip/i; return r; })();', 'Forbidden jszip reference');
    checkFails('(() => { class A { #jszip = 1; } return A; })();', 'Forbidden jszip reference');

    // Direct destructuring declarations and assignments from GM / globalThis
    checkFails('(() => { const { webRequest } = GM; return webRequest; })();', "GM['webRequest']");
    checkFails(
      '(() => { let wr; ({ GM_webRequest: wr } = globalThis); return wr; })();',
      "['GM_webRequest']",
    );
    checkFails(
      '(() => { let webRequest; ({ webRequest } = GM); return webRequest; })();',
      "GM['webRequest']",
    );

    // GM.info / GM['info'] under @grant none
    const grantNoneHeader = validHeader
      .replace(/^\/\/ @grant.*$/gm, '')
      .replace('// ==/UserScript==', '// @grant             none\n// ==/UserScript==');
    checkFails('(() => { void GM.info; })();', 'GM.info requires non-"none"', grantNoneHeader);
    checkFails(
      '(() => { void GM["info"]; })();',
      'GM[\'info\'] requires non-"none"',
      grantNoneHeader,
    );

    // Wildcard TLD patterns without dot before '*'
    const acctStarHeader = validHeader.replace(
      '// ==/UserScript==',
      '// @exclude-match     *://accounts.pinterest*/*\n// ==/UserScript==',
    );
    checkFails('(() => {})();', 'Wildcard TLD @exclude-match forbidden', acctStarHeader);

    const acctCoStarHeader = validHeader.replace(
      '// ==/UserScript==',
      '// @exclude-match     *://accounts.pinterestco*/*\n// ==/UserScript==',
    );
    checkFails('(() => {})();', 'Wildcard TLD @exclude-match forbidden', acctCoStarHeader);

    // Non-false-positives: plain string literal, object property key, non-global dot access
    checkPasses('(() => { const s = "GM_webRequest"; return s; })();');
    checkPasses('(() => { const o = { GM_foo: 1 }; return o.GM_foo; })();');
    checkPasses('(() => { const o = { GM: { webRequest() {} } }; return o.GM.webRequest(); })();');
  });
});

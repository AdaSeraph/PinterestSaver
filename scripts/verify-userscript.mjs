import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

export const OUTPUT_FILENAME = 'pinterest-saver.user.js';

export const EXPECTED_TLD_LIST = Object.freeze([
  'com',
  'fr',
  'de',
  'ch',
  'jp',
  'cl',
  'ca',
  'it',
  'co.uk',
  'uk',
  'nz',
  'co.nz',
  'ru',
  'com.au',
  'at',
  'co.at',
  'pt',
  'co.kr',
  'kr',
  'es',
  'com.mx',
  'mx',
  'dk',
  'ph',
  'th',
  'com.uy',
  'co',
  'nl',
  'info',
  'ie',
  'vn',
  'com.vn',
  'ec',
  'com.ec',
  'in',
  'co.in',
  'pe',
  'com.pe',
  'hu',
  'id',
  'com.py',
  'tw',
  'be',
  'com.bo',
  'se',
]);

const REQUIRED_EXCLUDE_SUBDOMAINS = ['accounts', 'business', 'developers', 'policy', 'help'];
const REQUIRED_CONNECT_HOSTS = ['pinimg.com'];
const RECOMMENDED_CONNECT_HOSTS = ['i.pinimg.com', 'v.pinimg.com', 'v1.pinimg.com', 'self'];

/** @type {Readonly<Record<string, string>>} */
const ASYNC_GM_TO_GRANT = Object.freeze({
  xmlHttpRequest: 'GM.xmlHttpRequest',
  download: 'GM.download',
  getValue: 'GM.getValue',
  setValue: 'GM.setValue',
  deleteValue: 'GM.deleteValue',
  listValues: 'GM.listValues',
  getValues: 'GM.getValues',
  setValues: 'GM.setValues',
  deleteValues: 'GM.deleteValues',
  addValueChangeListener: 'GM.addValueChangeListener',
  removeValueChangeListener: 'GM.removeValueChangeListener',
  registerMenuCommand: 'GM.registerMenuCommand',
  unregisterMenuCommand: 'GM.unregisterMenuCommand',
  setClipboard: 'GM.setClipboard',
  notification: 'GM.notification',
  openInTab: 'GM.openInTab',
  addStyle: 'GM.addStyle',
  addElement: 'GM.addElement',
  getResourceText: 'GM.getResourceText',
  getResourceUrl: 'GM.getResourceUrl',
  getTab: 'GM.getTab',
  saveTab: 'GM.saveTab',
  getTabs: 'GM.getTabs',
  webRequest: 'GM.webRequest',
  cookie: 'GM.cookie',
  audio: 'GM.audio',
  info: 'GM.info',
});

const PARTIAL_TLD_WILDCARD_RE = /pinterest[^/*]*\*/i;
const GM_IDENT_RE = /^GM_[A-Za-z0-9_]+$/;
const JSZIP_RE = /\bjszip\b/i;
const GLOBAL_OBJECT_NAMES = new Set(['window', 'globalThis', 'self']);

/**
 * @param {ts.Expression} expr
 * @returns {ts.Expression}
 */
function unwrapExpr(expr) {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Resolves static string keys in ElementAccessExpression / ComputedPropertyName:
 * 'str', `str`, 'a' + 'b', `GM_${'webRequest'}`, plus decoded \x/\u escapes.
 * Memoized in `cache` to avoid repeated subtree evaluation.
 * @param {ts.Expression} expr
 * @param {Map<ts.Expression, string | null>} cache
 * @returns {string | null}
 */
function extractStaticString(expr, cache) {
  const unwrapped = unwrapExpr(expr);
  if (cache.has(unwrapped)) {
    return cache.get(unwrapped) ?? null;
  }
  /** @type {string | null} */
  let result = null;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    result = unwrapped.text;
  } else if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = extractStaticString(unwrapped.left, cache);
    const right = extractStaticString(unwrapped.right, cache);
    if (left !== null && right !== null) {
      result = left + right;
    }
  } else if (ts.isTemplateExpression(unwrapped)) {
    let out = unwrapped.head.text;
    let ok = true;
    for (const span of unwrapped.templateSpans) {
      const part = extractStaticString(span.expression, cache);
      if (part === null) {
        ok = false;
        break;
      }
      out += part + span.literal.text;
    }
    if (ok) {
      result = out;
    }
  }
  cache.set(unwrapped, result);
  return result;
}

/**
 * @param {ts.PropertyName} propName
 * @param {Map<ts.Expression, string | null>} cache
 * @returns {string | null}
 */
function extractPropertyName(propName, cache) {
  if (ts.isIdentifier(propName) || ts.isStringLiteral(propName)) {
    return propName.text;
  }
  if (ts.isComputedPropertyName(propName)) {
    return extractStaticString(propName.expression, cache);
  }
  return null;
}

/**
 * Handles `.`, `?.`, `['k']`, `?.['k']`, ``[`k`]``, `['a' + 'b']`.
 * @param {ts.Node} node
 * @param {Map<ts.Expression, string | null>} cache
 * @returns {{ object: ts.Expression; name: string; isComputed: boolean } | null}
 */
function getMemberAccess(node, cache) {
  if (ts.isPropertyAccessExpression(node)) {
    return { object: node.expression, name: node.name.text, isComputed: false };
  }
  if (ts.isElementAccessExpression(node)) {
    const name = extractStaticString(node.argumentExpression, cache);
    if (name !== null) {
      return { object: node.expression, name, isComputed: true };
    }
  }
  return null;
}

/**
 * Matches `window`, `globalThis`, `self`, and chained forms like `globalThis.window.self`.
 * @param {ts.Expression} expr
 * @param {Map<ts.Expression, string | null>} cache
 * @returns {boolean}
 */
function isGlobalObject(expr, cache) {
  const unwrapped = unwrapExpr(expr);
  if (ts.isIdentifier(unwrapped) && GLOBAL_OBJECT_NAMES.has(unwrapped.text)) {
    return true;
  }
  const member = getMemberAccess(unwrapped, cache);
  return Boolean(
    member && GLOBAL_OBJECT_NAMES.has(member.name) && isGlobalObject(member.object, cache),
  );
}

/**
 * Matches `GM`, `window.GM`, `globalThis['GM']`, `self?.GM`, `(globalThis)['GM']`, etc.
 * Does NOT match `someObj.GM`.
 * @param {ts.Expression} expr
 * @param {Map<ts.Expression, string | null>} cache
 * @returns {boolean}
 */
function isGmObject(expr, cache) {
  const unwrapped = unwrapExpr(expr);
  if (ts.isIdentifier(unwrapped) && unwrapped.text === 'GM') {
    return true;
  }
  const member = getMemberAccess(unwrapped, cache);
  return Boolean(member && member.name === 'GM' && isGlobalObject(member.object, cache));
}

/**
 * Returns true when an Identifier sits in a non-reference position
 * (object/class property key, method/accessor name, label, dot-access RHS, or binding name).
 * Note: ShorthandPropertyAssignment (`{ GM_webRequest }`) IS a free reference and returns false.
 * Default values (`{ a = GM_webRequest }`) and computed keys (`{ [GM_webRequest]: a }`) also return false.
 * @param {ts.Identifier} node
 * @returns {boolean}
 */
function isNonReferenceIdentifier(node) {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isLabeledStatement(parent) && parent.label === node) return true;
  if (ts.isBreakStatement(parent) && parent.label === node) return true;
  if (ts.isContinueStatement(parent) && parent.label === node) return true;
  if (ts.isBindingElement(parent) && (parent.propertyName === node || parent.name === node)) {
    return true;
  }
  if (ts.isMetaProperty(parent) && parent.name === node) return true;
  return false;
}

/**
 * Parses `bodySource` with TypeScript's real ECMAScript parser (ScriptKind.JS)
 * and audits GM_*, GM.*, unsafeWindow, window.onurlchange, and non-comment jszip.
 * @param {string} bodySource
 * @param {string} filename
 * @param {Set<string>} declaredGrants
 * @param {string[]} errors
 * @param {Set<string>} usedGmSet
 */
function auditBundleAst(bodySource, filename, declaredGrants, errors, usedGmSet) {
  const sourceFile = ts.createSourceFile(
    filename,
    bodySource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  /** @type {Map<ts.Expression, string | null>} */
  const staticStringCache = new Map();
  let foundJszip = false;

  /**
   * @param {string} sym
   * @param {boolean} isBracket
   */
  const recordGlobalSymbol = (sym, isBracket) => {
    if (GM_IDENT_RE.test(sym)) {
      usedGmSet.add(sym);
      if (sym === 'GM_webRequest') {
        errors.push(
          isBracket
            ? `Forbidden bracket access detected: ['${sym}']`
            : 'Forbidden API usage detected: GM_webRequest',
        );
      } else if (sym === 'GM_info') {
        if (declaredGrants.has('none')) {
          errors.push('GM_info requires non-"none" @grant mode');
        }
      } else if (!declaredGrants.has(sym)) {
        errors.push(
          isBracket
            ? `Undeclared bracket GM API access: ['${sym}'] (missing @grant ${sym})`
            : `Undeclared GM API usage: ${sym} (missing @grant ${sym})`,
        );
      }
    } else if (sym === 'unsafeWindow') {
      usedGmSet.add('unsafeWindow');
      if (!declaredGrants.has('unsafeWindow')) {
        errors.push(
          isBracket
            ? "Undeclared bracket GM API access: ['unsafeWindow'] (missing @grant unsafeWindow)"
            : 'Undeclared unsafeWindow usage (missing @grant unsafeWindow)',
        );
      }
    } else if (sym === 'onurlchange') {
      usedGmSet.add('window.onurlchange');
      if (!declaredGrants.has('window.onurlchange')) {
        errors.push(
          isBracket
            ? "Undeclared bracket GM API access: ['onurlchange'] (missing @grant window.onurlchange)"
            : 'Undeclared onurlchange usage (missing @grant window.onurlchange)',
        );
      }
    }
  };

  /**
   * @param {string} method
   * @param {boolean} isBracket
   */
  const recordGmMethod = (method, isBracket) => {
    if (!Object.prototype.hasOwnProperty.call(ASYNC_GM_TO_GRANT, method)) {
      return;
    }
    const grantName = ASYNC_GM_TO_GRANT[method];
    if (!grantName) {
      return;
    }
    usedGmSet.add(grantName);
    if (method === 'webRequest') {
      errors.push(
        isBracket
          ? "Forbidden bracket API access detected: GM['webRequest']"
          : 'Forbidden API usage detected: GM.webRequest',
      );
    } else if (method === 'info') {
      if (declaredGrants.has('none')) {
        errors.push(
          isBracket
            ? 'GM[\'info\'] requires non-"none" @grant mode'
            : 'GM.info requires non-"none" @grant mode',
        );
      }
    } else if (!declaredGrants.has(grantName)) {
      errors.push(
        isBracket
          ? `Undeclared bracket async GM API access: GM['${method}'] (missing @grant ${grantName})`
          : `Undeclared async GM API usage: ${grantName} (missing @grant ${grantName})`,
      );
    }
  };

  /** @param {string} text */
  const checkJszipText = (text) => {
    if (!foundJszip && JSZIP_RE.test(text)) {
      foundJszip = true;
      errors.push('Forbidden jszip reference detected in bundle code');
    }
  };

  /** @param {ts.Node} node */
  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isRegularExpressionLiteral(node) ||
      ts.isPrivateIdentifier(node)
    ) {
      checkJszipText(node.text);
    }

    if (ts.isIdentifier(node)) {
      checkJszipText(node.text);
      if (!isNonReferenceIdentifier(node)) {
        recordGlobalSymbol(node.text, false);
      }
    }

    const member = getMemberAccess(node, staticStringCache);
    if (member) {
      if (isGlobalObject(member.object, staticStringCache)) {
        recordGlobalSymbol(member.name, member.isComputed);
      }
      if (isGmObject(member.object, staticStringCache)) {
        recordGmMethod(member.name, member.isComputed);
      }
    }

    // Object destructuring declarations: `const { webRequest } = GM`, `const { GM_webRequest } = globalThis`
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isObjectBindingPattern(node.name)
    ) {
      const isGlobal = isGlobalObject(node.initializer, staticStringCache);
      const isGm = isGmObject(node.initializer, staticStringCache);
      if (isGlobal || isGm) {
        for (const el of node.name.elements) {
          if (el.dotDotDotToken) {
            continue;
          }
          const propName = el.propertyName
            ? extractPropertyName(el.propertyName, staticStringCache)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
          if (propName === null) {
            continue;
          }
          if (isGlobal) {
            recordGlobalSymbol(propName, true);
          }
          if (isGm) {
            recordGmMethod(propName, true);
          }
        }
      }
    }

    // Destructuring assignments: `({ GM_webRequest: req } = globalThis)`, `({ webRequest } = GM)`
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapExpr(node.left);
      if (ts.isObjectLiteralExpression(lhs)) {
        const isGlobal = isGlobalObject(node.right, staticStringCache);
        const isGm = isGmObject(node.right, staticStringCache);
        if (isGlobal || isGm) {
          for (const prop of lhs.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const propName = extractPropertyName(prop.name, staticStringCache);
              if (propName === null) {
                continue;
              }
              if (isGlobal) {
                recordGlobalSymbol(propName, true);
              }
              if (isGm) {
                recordGmMethod(propName, true);
              }
            } else if (ts.isShorthandPropertyAssignment(prop) && isGm) {
              // Shorthand on `isGlobal` (`({ GM_webRequest } = globalThis)`) is already caught
              // as a free identifier without emitting a duplicate error.
              recordGmMethod(prop.name.text, true);
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
}

function defaultRepoPaths() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  return {
    distDir: path.join(repoRoot, 'dist'),
    pkgJsonPath: path.join(repoRoot, 'package.json'),
  };
}

/**
 * @typedef {object} VerifyBundleOptions
 * @property {string} [pkgJsonPath]
 */

/**
 * @typedef {object} VerifyBundleMeta
 * @property {string | null} version
 * @property {number} matchCount
 * @property {number} excludeMatchCount
 * @property {string[]} connects
 * @property {string[]} grants
 * @property {string[]} usedGmSymbols
 * @property {number} sizeBytes
 */

/**
 * @typedef {object} VerifyBundleResult
 * @property {boolean} ok
 * @property {string[]} errors
 * @property {string[]} warnings
 * @property {VerifyBundleMeta} meta
 */

/**
 * @param {string} [distDir]
 * @param {VerifyBundleOptions} [options]
 * @returns {VerifyBundleResult}
 */
export function verifyUserscriptBundle(distDir, options = {}) {
  const defaults = defaultRepoPaths();
  const resolvedDistDir = distDir ?? defaults.distDir;
  const pkgJsonPath = options.pkgJsonPath ?? defaults.pkgJsonPath;

  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {VerifyBundleMeta} */
  const meta = {
    version: null,
    matchCount: 0,
    excludeMatchCount: 0,
    connects: [],
    grants: [],
    usedGmSymbols: [],
    sizeBytes: 0,
  };

  if (!existsSync(resolvedDistDir)) {
    errors.push(`dist directory does not exist: ${resolvedDistDir}`);
    return { ok: false, errors, warnings, meta };
  }

  // (a) Strictly 1 regular file named pinterest-saver.user.js
  const entries = readdirSync(resolvedDistDir, { withFileTypes: true });
  const onlyEntry = entries[0];
  if (entries.length !== 1 || !onlyEntry) {
    errors.push(
      `Expected strictly 1 file in ${resolvedDistDir}, found ${entries.length}: ${entries.map((e) => e.name).join(', ') || '(none)'}`,
    );
    return { ok: false, errors, warnings, meta };
  }
  if (!onlyEntry.isFile() || onlyEntry.name !== OUTPUT_FILENAME) {
    errors.push(`Expected regular file named ${OUTPUT_FILENAME}, found ${onlyEntry.name}`);
    return { ok: false, errors, warnings, meta };
  }

  const bundlePath = path.join(resolvedDistDir, OUTPUT_FILENAME);
  const rawBuffer = readFileSync(bundlePath);
  meta.sizeBytes = rawBuffer.byteLength;
  if (rawBuffer.byteLength === 0) {
    errors.push(`${OUTPUT_FILENAME} is empty`);
    return { ok: false, errors, warnings, meta };
  }

  // (b) Byte-0 metadata header (no BOM, LF newlines)
  if (
    rawBuffer.byteLength >= 3 &&
    rawBuffer[0] === 0xef &&
    rawBuffer[1] === 0xbb &&
    rawBuffer[2] === 0xbf
  ) {
    errors.push(`${OUTPUT_FILENAME} must not start with a UTF-8 BOM`);
  }

  const fullSource = rawBuffer.toString('utf8');
  if (!fullSource.startsWith('// ==UserScript==\n')) {
    errors.push('Metadata header must start strictly at byte 0 with "// ==UserScript==\\n"');
    return { ok: false, errors, warnings, meta };
  }

  const lines = fullSource.split('\n');
  const endIdx = lines.findIndex((line, idx) => idx > 0 && line === '// ==/UserScript==');
  if (endIdx < 0) {
    errors.push('Missing closing "// ==/UserScript==" delimiter on its own line');
    return { ok: false, errors, warnings, meta };
  }

  const headerLines = lines.slice(1, endIdx);
  const directives = new Map();
  for (const line of headerLines) {
    const match = /^\/\/\s+@([a-zA-Z0-9:-]+)(?:\s+(.*))?$/.exec(line);
    if (!match) {
      errors.push(`Invalid metadata directive line: ${line}`);
      continue;
    }
    const key = match[1];
    const value = (match[2] ?? '').trim();
    const list = directives.get(key) ?? [];
    list.push(value);
    directives.set(key, list);

    // (j) No http:// URLs anywhere in metadata
    if (/http:\/\//i.test(value)) {
      errors.push(`Insecure http:// URL forbidden in metadata @${key}: ${value}`);
    }
  }

  // (c) @version exact match with package.json
  let expectedVersion = null;
  let pkgReadFailed = false;
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    expectedVersion =
      typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch (err) {
    pkgReadFailed = true;
    errors.push(`Failed to read package.json at ${pkgJsonPath}: ${String(err)}`);
  }

  if (!pkgReadFailed && !expectedVersion) {
    errors.push(`Missing or empty "version" in ${pkgJsonPath}`);
  }

  const versions = directives.get('version') ?? [];
  meta.version = versions[0] ?? null;
  if (versions.length !== 1) {
    errors.push(`Expected exactly 1 @version directive, found ${versions.length}`);
  } else if (expectedVersion && versions[0] !== expectedVersion) {
    errors.push(
      `@version "${versions[0]}" does not match package.json version "${expectedVersion}"`,
    );
  }

  // (d) Explicit 45-domain @match list, zero wildcards, zero @include
  const includes = directives.get('include') ?? [];
  if (includes.length > 0) {
    errors.push(`@include is forbidden (use explicit @match); found: ${includes.join(', ')}`);
  }

  const matches = directives.get('match') ?? [];
  meta.matchCount = matches.length;
  const seenTlds = new Set();
  for (const pattern of matches) {
    if (PARTIAL_TLD_WILDCARD_RE.test(pattern)) {
      errors.push(`Wildcard TLD @match forbidden: ${pattern}`);
      continue;
    }
    const m = /^\*:\/\/\*\.pinterest\.([a-z.]+)\/\*$/.exec(pattern);
    if (!m) {
      errors.push(`Unexpected @match syntax: ${pattern}`);
      continue;
    }
    const tld = m[1];
    if (seenTlds.has(tld)) {
      errors.push(`Duplicate @match TLD: ${tld}`);
    }
    seenTlds.add(tld);
  }

  const expectedTldSet = new Set(EXPECTED_TLD_LIST);
  if (matches.length !== EXPECTED_TLD_LIST.length) {
    errors.push(
      `Expected exactly ${EXPECTED_TLD_LIST.length} @match entries, got ${matches.length}`,
    );
  }
  for (const tld of EXPECTED_TLD_LIST) {
    if (!seenTlds.has(tld)) {
      errors.push(`Missing expected @match TLD: ${tld}`);
    }
  }
  for (const tld of seenTlds) {
    if (!expectedTldSet.has(tld)) {
      errors.push(`Unexpected extra @match TLD: ${tld}`);
    }
  }

  // (e) @exclude-match present without TLD wildcard
  const excludes = directives.get('exclude') ?? [];
  for (const pattern of excludes) {
    if (PARTIAL_TLD_WILDCARD_RE.test(pattern)) {
      errors.push(`Wildcard TLD @exclude forbidden: ${pattern}`);
    }
  }
  const excludeMatches = directives.get('exclude-match') ?? [];
  meta.excludeMatchCount = excludeMatches.length;
  if (excludeMatches.length === 0) {
    errors.push('At least 1 @exclude-match entry is required');
  }
  for (const pattern of excludeMatches) {
    if (PARTIAL_TLD_WILDCARD_RE.test(pattern)) {
      errors.push(`Wildcard TLD @exclude-match forbidden: ${pattern}`);
    }
  }
  for (const sub of REQUIRED_EXCLUDE_SUBDOMAINS) {
    const required = `*://${sub}.pinterest.com/*`;
    if (!excludeMatches.includes(required)) {
      errors.push(`Missing required @exclude-match entry: ${required}`);
    }
  }

  // (f) @connect pinimg.com without wildcard
  const connects = directives.get('connect') ?? [];
  meta.connects = connects;
  for (const host of connects) {
    if (host.includes('*')) {
      errors.push(`Wildcard @connect forbidden: ${host}`);
    }
  }
  for (const reqHost of REQUIRED_CONNECT_HOSTS) {
    if (!connects.includes(reqHost)) {
      errors.push(`Missing required @connect host: ${reqHost}`);
    }
  }
  for (const recHost of RECOMMENDED_CONNECT_HOSTS) {
    if (!connects.includes(recHost)) {
      warnings.push(`Recommended @connect host missing: ${recHost}`);
    }
  }

  // (g) Zero external @require / @resource
  const requires = directives.get('require') ?? [];
  if (requires.length > 0) {
    errors.push(`External @require forbidden: ${requires.join(', ')}`);
  }
  const resources = directives.get('resource') ?? [];
  if (resources.length > 0) {
    errors.push(`External @resource forbidden: ${resources.join(', ')}`);
  }

  // (h) & (i) Grants and AST-based code body audit (GM_*, GM.*, unsafeWindow, window.onurlchange, jszip)
  const grants = directives.get('grant') ?? [];
  meta.grants = grants;
  const declaredGrants = new Set(grants);
  if (declaredGrants.has('GM_webRequest') || declaredGrants.has('GM.webRequest')) {
    errors.push('GM_webRequest / GM.webRequest @grant is forbidden in Tampermonkey MV3');
  }
  if (declaredGrants.has('none') && declaredGrants.size > 1) {
    errors.push('@grant none cannot be combined with other @grant directives');
  }

  const bodySource = lines.slice(endIdx + 1).join('\n');
  /** @type {Set<string>} */
  const usedGmSet = new Set();
  auditBundleAst(bodySource, OUTPUT_FILENAME, declaredGrants, errors, usedGmSet);
  meta.usedGmSymbols = [...usedGmSet].sort();

  // (k) Valid JS syntax via vm.Script (does not execute code)
  try {
    new vm.Script(fullSource, { filename: OUTPUT_FILENAME });
  } catch (err) {
    errors.push(`Invalid JavaScript syntax in ${OUTPUT_FILENAME}: ${String(err)}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    meta,
  };
}

function isExecutedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isExecutedDirectly()) {
  const targetDir = process.argv[2];
  const result = verifyUserscriptBundle(targetDir);

  for (const warning of result.warnings) {
    console.warn(`[WARN] ${warning}`);
  }
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`[FAIL] ${error}`);
    }
    process.exit(1);
  }

  console.log(
    `[OK] ${OUTPUT_FILENAME} verified (${result.meta.sizeBytes} bytes, v${result.meta.version}, ${result.meta.matchCount} @match, ${result.meta.excludeMatchCount} @exclude-match, ${result.meta.grants.length} @grant, used: ${result.meta.usedGmSymbols.join(', ') || 'none'})`,
  );
}

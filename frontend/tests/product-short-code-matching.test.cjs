const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');
const source = readFileSync(join(__dirname, '../src/ui/admin/product-link-matching.ts'), 'utf8');
const exportsObject = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(exportsObject);
const sourceProduct = { name: 'Coffee', shortCode: '  AB 12 ', categories: [], hasVariant: false, active: true };
const targetProduct = { names: ['Tea'], skus: [], shortCodes: ['ab  12'], categories: [], hasVariant: false, alreadyLinkedInSourceStore: false };
test('short code provides review-only evidence with normalized whitespace and case', () => {
  const match = exportsObject.classifyProductMatch(sourceProduct, targetProduct);
  assert.equal(match.sameShortCode, true);
  assert.equal(match.relevant, true);
  assert.equal(match.reliable, false);
});
test('blank short codes do not match', () => {
  assert.equal(exportsObject.classifyProductMatch({ ...sourceProduct, shortCode: ' ' }, { ...targetProduct, shortCodes: [''] }).sameShortCode, false);
});

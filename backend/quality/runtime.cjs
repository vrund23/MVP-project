const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');

const major = readFileSync(join(__dirname, '..', '.node-version'), 'utf8').trim();
assert.equal(
  process.versions.node.split('.')[0],
  major,
  'Use the configured Node major for local and CI checks',
);
for (const pkg of [require('../package.json'), require('../../frontend/package.json')]) {
  assert.equal(pkg.engines.node, major + '.x', pkg.name + ' runtime drift');
}
console.log('Runtime and both package manifests agree on Node ' + major + '.x');

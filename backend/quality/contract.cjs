const assert = require('node:assert/strict');
const Ajv = require('ajv/dist/2020');
const spec = require('../openapi.json');
const ajv = new Ajv({ strict: true, formats: { binary: true } });
ajv.addKeyword({ keyword: 'components', valid: true });
const cache = new Map();

function compile(schema) {
  if (!cache.has(schema)) {
    // Resolve local component pointers only. No remote contract dependencies.
    cache.set(schema, ajv.compile({ components: spec.components, ...schema }));
  }
  return cache.get(schema);
}
function validate(schema, value, label) {
  const check = compile(schema);
  // Never include a request body or provider payload in a test error.
  if (!check(value)) assert.fail(label + ' ' + ajv.errorsText(check.errors));
}

function checkResponse(operation, status, body) {
  const declared = operation.responses[status] ?? (status >= 400 && operation.responses.default);
  assert.ok(declared, operation.operationId + ' unexpected HTTP ' + status);
  const response = declared.$ref ? spec.components.responses.Error : declared;
  if (status === 204 || status === 304) return assert.equal(body, null);
  validate(response.content['application/json'].schema, body, operation.operationId + ' response ' + status);
}

function checkBody(operation, body) {
  const schema = operation.requestBody?.content['application/json']?.schema;
  if (schema) validate(schema, body, operation.operationId + ' request');
}

module.exports = { spec, checkBody, checkResponse, compile };

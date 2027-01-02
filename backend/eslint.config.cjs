const js = require('@eslint/js');
const globals = require('globals');
module.exports = [
  { ignores: ['node_modules/**'] },
  {
    files: ['**/*.{js,cjs,mjs}'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
    rules: {
      ...js.configs.recommended.rules,
      // Validators intentionally reject ASCII control characters in request fields.
      'no-control-regex': 'off',
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true },
      ],
      'no-unreachable-loop': 'error',
      'no-async-promise-executor': 'error',
    },
  },
  {
    files: ['quality/*.mjs'],
    languageOptions: { sourceType: 'module', globals: { __ENV: 'readonly', __ITER: 'readonly' } },
  },
];

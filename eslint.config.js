import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const banMsg = 'Floating point is banned in packages/*/src: use bigint (the only bigint->number bridge is bigintToSafeNumber in amount.ts).';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', 'contracts/**', '.superpowers/**', '**/*.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly' } },
  },
  {
    files: ['packages/*/src/**/*.ts', 'apps/*/src/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...['Number', 'parseFloat', 'parseInt', 'Math'].map((name) => ({ name, message: banMsg })),
      ],
      'no-restricted-properties': [
        'error',
        { object: 'globalThis', property: 'Number', message: banMsg },
        { object: 'globalThis', property: 'Math', message: banMsg },
        { object: 'globalThis', property: 'parseInt', message: banMsg },
        { object: 'globalThis', property: 'parseFloat', message: banMsg },
      ],
      'no-restricted-syntax': [
        'error',
        { selector: "CallExpression[callee.name='Number']", message: banMsg },
        { selector: "NewExpression[callee.name='Number']", message: banMsg },
        { selector: "CallExpression[callee.name=/^(parseFloat|parseInt)$/]", message: banMsg },
        { selector: "MemberExpression[object.name='Math']", message: banMsg },
      ],
    },
  },
);

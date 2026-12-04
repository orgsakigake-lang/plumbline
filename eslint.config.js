import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const banMsg = 'Floating point is banned in packages/*/src: use bigint (the only bigint->number bridge is bigintToSafeNumber in amount.ts).';

export default tseslint.config(
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  { ignores: ['**/node_modules/**', '**/dist/**', 'contracts/**', '.superpowers/**', '**/*.d.ts', 'site/sandbox/**', '**/test-results/**', '**/playwright-report/**'] },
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
        { selector: "MemberExpression[object.name='Number']", message: banMsg },
        { selector: "UnaryExpression[operator='+']", message: 'Unary + coerces to a float: banned in src.' },
        { selector: "UnaryExpression[operator='~'] > UnaryExpression[operator='~']", message: '~~x truncates through a float: banned in src.' },
        { selector: "BinaryExpression[operator='|'][right.value=0]", message: 'x | 0 truncates through a float: banned in src.' },
        { selector: "BinaryExpression[operator='|'][left.value=0]", message: 'x | 0 truncates through a float: banned in src.' },
        { selector: "Literal[value=type(number)][raw=/^[^xX]*[.eE]/]", message: 'Non-integer numeric literals are banned in src.' },
        { selector: "CallExpression[callee.property.name='toFixed']", message: banMsg },
      ],
    },
  },
);

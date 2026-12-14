import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/'] },
  {
    files: ['test/**/*.mjs'],
    rules: { 'no-duplicate-imports': 'error', 'no-unused-vars': 'error', 'no-unreachable': 'error' },
  },
  ...tseslint.configs.recommended,
];

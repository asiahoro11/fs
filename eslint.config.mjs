// A safety net for async code: the database layer is asynchronous, and a forgotten `await` is invisible to the type checker
// when a Promise is used as a condition or simply dropped. `npm run lint` fails on those.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', 'apps/web/**', '**/dist/**', 'scripts/**', 'eslint.config.mjs'] },
  {
    files: ['packages/*/src/**/*.ts', 'packages/*/test/**/*.ts', 'apps/server/src/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: './tsconfig.json', tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: false, attributes: false } }],
      '@typescript-eslint/await-thenable': 'error',
      // `return promise` inside try/catch skips the catch for async failures
      '@typescript-eslint/return-await': ['error', 'in-try-catch'],
    },
  },
);

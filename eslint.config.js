import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['**/dist/', '**/node_modules/']),
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  {
    // Platform tables have no RLS, and only the posting engine may write journals.
    files: ['apps/api/src/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', '@pos/db/platform', '@pos/db/journal'] },
  },
  {
    files: ['apps/api/src/modules/{identity,tenancy}/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', '@pos/db/journal'] },
  },
  {
    files: ['apps/api/src/modules/accounting/posting/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', '@pos/db/platform'] },
  },
  { files: ['apps/web/**/*.{ts,tsx}'], ...reactHooks.configs.flat.recommended },
);

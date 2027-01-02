import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'shared', include: ['packages/shared/**/*.test.ts'] } },
      {
        test: {
          name: 'server',
          include: ['packages/db/**/*.test.ts', 'apps/api/**/*.test.ts'],
          // One disposable PostgreSQL container for the run; each file gets its own database.
          globalSetup: ['packages/db/test/global-setup.ts'],
          testTimeout: 20_000,
          hookTimeout: 60_000,
        },
      },
      {
        extends: 'apps/web/vite.config.ts',
        test: {
          name: 'web',
          root: 'apps/web',
          include: ['src/**/*.test.tsx'],
          environment: 'jsdom',
          // The tests read the English texts. language.test.tsx checks the Indonesian ones.
          setupFiles: ['src/english.setup.ts'],
        },
      },
    ],
  },
});

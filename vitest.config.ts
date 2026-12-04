import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['development'] },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/server/test/**/*.test.ts', 'apps/edge-agent/test/**/*.test.ts', 'apps/web/test/**/*.test.tsx'],
    environment: 'node',
    testTimeout: 15000,
    pool: 'forks',
  },
});

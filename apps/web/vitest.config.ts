import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    name: 'web',
    include: ['test/**/*.test.ts', ...(process.env.T3ORCHESTRA_PERF === '1' ? ['test/**/*.perf.ts'] : [])],
  },
});

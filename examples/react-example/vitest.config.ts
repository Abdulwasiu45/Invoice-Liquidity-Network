import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@iln/sdk': resolve(__dirname, '../../sdk/src/index.ts'),
      '@iln/shared': resolve(__dirname, '../../packages/shared/src/index.ts'),
    },
  },
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    environment: 'node',
    globals: true,
  },
});

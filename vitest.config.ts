import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@live-transcription/contracts': fileURLToPath(
        new URL('./packages/contracts/src/index.ts', import.meta.url),
      ),
      '@live-transcription/stream-client': fileURLToPath(
        new URL('./packages/stream-client/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    globals: false,
    include: [
      'frontend/**/*.test.{ts,tsx}',
      'backend/**/*.test.ts',
      'packages/**/*.test.{ts,tsx}',
      'infrastructure/**/*.test.ts',
      'tests/**/*.test.{ts,tsx}',
    ],
    passWithNoTests: true,
    restoreMocks: true,
  },
});

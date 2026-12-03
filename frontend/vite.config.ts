import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Match the TypeScript paths so a fresh checkout can build without shared dist files.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@live-transcription/contracts': fileURLToPath(
        new URL('../packages/contracts/src/index.ts', import.meta.url),
      ),
      '@live-transcription/stream-client': fileURLToPath(
        new URL('../packages/stream-client/src/index.ts', import.meta.url),
      ),
    },
  },
  server: { host: '127.0.0.1' },
});

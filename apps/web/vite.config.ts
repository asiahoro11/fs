import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In dev, the API runs separately (npm run dev -w @fs/server) and is proxied.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://127.0.0.1:3000' } },
  build: { outDir: 'dist', sourcemap: false },
});

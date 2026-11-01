import { defineConfig } from 'vite';

// Tauri forwards its dev URL to the webview; the port must not drift.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
  },
});

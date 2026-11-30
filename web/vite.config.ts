import { defineConfig } from 'vite';

export default defineConfig({
  base: '/',
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    proxy: {
      '/api': {
        target: 'https://127.0.0.1:8443',
        secure: false,
      },
      '/ws': {
        target: 'wss://127.0.0.1:8443',
        ws: true,
        secure: false,
      },
      '/ca.crt': {
        target: 'https://127.0.0.1:8443',
        secure: false,
      },
    },
  },
});

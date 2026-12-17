import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { iconPlugin } from './src/pwa/icons';

export default defineConfig({
  base: '/im/',
  plugins: [react(), iconPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5192,
    proxy: {
      '/v1': { target: 'http://127.0.0.1:8080', ws: true },
    },
  },
  build: {
    rollupOptions: {
      output: { manualChunks: { react: ['react', 'react-dom'] } },
    },
  },
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export const FONT_FILE = /\.(?:woff2?|ttf|otf|eot)(?:[?#].*)?$/i;

// Remote Web is served by the Remote Server as a static artifact (proposal
// §13.3); there is no local Host proxy. `vite preview` is used only for
// screenshot evidence on an explicitly provided high port.
export default defineConfig({
  plugins: [react()],
  build: {
    // The Remote Server's CSP is `font-src 'self'`. Vite would inline fonts
    // under 4 KB (KaTeX_Size3) as data: URLs, which that policy blocks, so
    // every font is emitted as a same-origin file instead. Other assets keep
    // Vite's default threshold.
    assetsInlineLimit: (filePath) => (FONT_FILE.test(filePath) ? false : undefined),
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
        },
      },
    },
  },
  preview: {
    host: '127.0.0.1',
    strictPort: true,
  },
});

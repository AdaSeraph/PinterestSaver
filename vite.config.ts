import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { userscriptBannerPlugin } from './scripts/userscript-plugin';

export default defineConfig({
  publicDir: false,
  plugins: [userscriptBannerPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    target: 'es2022',
    lib: {
      entry: fileURLToPath(new URL('./src/main.ts', import.meta.url)),
      name: 'PinterestSaver',
      formats: ['iife'],
      fileName: () => 'pinterest-saver.user.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});

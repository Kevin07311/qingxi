import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
export default defineConfig({ plugins: [vue()], root: 'src/web', build: { outDir: '../../dist/web', emptyOutDir: true }, server: { host: '127.0.0.1', port: 5176, strictPort: true, proxy: { '/api/': 'http://127.0.0.1:3016' } } });

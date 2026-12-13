import { defineConfig } from 'vite';

export default defineConfig({
  base: '/complex-plane/',
  worker: {
    format: 'es'
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    watch: {
      ignored: ['**/.cache/**', '**/dist/**']
    }
  }
});

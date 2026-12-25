import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'dashboard',
  base: '/dashboard/',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3000',
      '/runs': 'http://127.0.0.1:3000',
      '/simulated-runs': 'http://127.0.0.1:3000',
      '/subscription-accounts': 'http://127.0.0.1:3000',
      '/agent-assignments': 'http://127.0.0.1:3000',
      '/agent-assignment-decision-table': 'http://127.0.0.1:3000',
      '/agent-assignment-models': 'http://127.0.0.1:3000',
      '/agent-assignment-changes': 'http://127.0.0.1:3000',
    },
  },
});

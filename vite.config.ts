import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

function dashboardFixturesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.PC_ERWIN_ENABLE_DASHBOARD_FIXTURES ?? env.VITE_ENABLE_DASHBOARD_FIXTURES;
  return flag?.trim().toLowerCase() === 'true';
}

function excludeFixturesPlugin(enabled: boolean): Plugin {
  const disabledModule = resolve(__dirname, 'dashboard/src/fixtures-disabled.ts');
  return {
    name: 'exclude-dashboard-fixtures',
    enforce: 'pre',
    resolveId(source, importer) {
      if (enabled) return null;
      if (source === './fixtures' && importer && importer.replaceAll('\\', '/').includes('/dashboard/src/')) {
        return disabledModule;
      }
      return null;
    },
  };
}

export default defineConfig(() => {
  const fixturesEnabled = dashboardFixturesEnabled();
  return {
    root: 'dashboard',
    base: '/dashboard/',
    plugins: [excludeFixturesPlugin(fixturesEnabled), react()],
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
  };
});

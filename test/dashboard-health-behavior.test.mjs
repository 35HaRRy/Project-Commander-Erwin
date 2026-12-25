import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { fixtureProjectHealth } from '../dist/dashboard-health-contract.js';
import { fixtureQueue, fixtureTaskDetail } from '../dist/dashboard-ui-contract.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

async function startHealthDashboard(t) {
  const state = {
    mode: 'health',
    failHealth: false,
    delayMs: 0,
  };
  const app = Fastify();
  app.get('/api/dashboard/config', async () => ({ supervisor: 'supervisor@example.test', decisionToken: 'test-token' }));
  app.get('/api/dashboard/queue', async (request) => fixtureQueue('queue', request.query.project));
  app.get('/api/dashboard/health', async (request, reply) => {
    if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.failHealth) return reply.code(500).send({ message: 'Health API failed' });
    const payload = fixtureProjectHealth(state.mode, request.query.project);
    if (state.mode === 'health') {
      return { ...payload, generatedAt: new Date().toISOString() };
    }
    return payload;
  });
  app.get('/api/dashboard/tasks/:jiraKey/:run', async (request) => fixtureTaskDetail(request.params.jiraKey, Number(request.params.run)));
  await registerDashboardStatic(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const page = await launchChromePage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const sees = (text) => untilBrowser(page, `document.body.innerText.includes(${JSON.stringify(text)})`, JSON.stringify(text));
  return { state, page, baseUrl, sees };
}

test('navigates to Project health, switches projects, locates overdue decision and stalled workflow, inspects rates and opens Task', async (t) => {
  const { page, baseUrl, sees } = await startHealthDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/`);
  await sees('Human queue');

  await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('nav a')].find((el) => el.textContent.trim() === 'Project health');
    link?.click();
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 150));

  await sees('Project health & WIP');
  await sees('BETA-42');
  await sees('Overdue');
  await sees('ALPHA-108');
  await sees('Delayed heartbeat');
  await sees('25%');
  await sees('67%');
  await sees('43%');

  // Switch project to BETA via the project switcher
  await page.evaluate(`(() => {
    const select = document.querySelector('select[aria-label="Project"]');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'BETA');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  await untilBrowser(page, `window.location.search.includes('project=BETA')`, 'project=BETA URL');
  await sees('No stalled workflows');
  await sees('50%');
  await sees('100%');
  assert.equal(await page.evaluate(`document.body.innerText.includes('ALPHA-108')`), false);

  // Open the overdue Task directly from the waiting decisions table
  await page.evaluate(`(() => {
    const link = document.querySelector('a[aria-label="Open Task BETA-42 run 2"]');
    link?.click();
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 150));

  await untilBrowser(page, `window.location.pathname === '/dashboard/tasks/BETA-42/2'`, 'Task detail route');
  await sees('Approved without blocking findings.');
});

test('exercises loading, empty, error with retry, and stale snapshot states against Fastify', async (t) => {
  const { state, page, baseUrl, sees } = await startHealthDashboard(t);

  // Loading state
  state.delayMs = 400;
  await page.navigate(`${baseUrl}/dashboard/health`);
  await sees('Loading project health');
  state.delayMs = 0;
  await sees('BETA-42');

  // Empty state
  state.mode = 'empty';
  await page.navigate(`${baseUrl}/dashboard/health`);
  await sees('No project activity yet');

  // Stale state banner + refresh recovery
  state.mode = 'stale';
  await page.navigate(`${baseUrl}/dashboard/health`);
  await sees('Project health snapshot may be stale');
  state.mode = 'health';
  await page.evaluate(`(() => {
    const button = document.querySelector('.health-stale-banner button');
    button?.click();
  })()`);
  await untilBrowser(page, `!document.body.innerText.includes('Project health snapshot may be stale')`, 'stale banner cleared');

  // Error state + retry recovery
  state.failHealth = true;
  await page.navigate(`${baseUrl}/dashboard/health`);
  await sees('Project health unavailable');
  await sees('Health API failed');
  state.failHealth = false;
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Retry');
    button?.click();
  })()`);
  await sees('BETA-42');
});

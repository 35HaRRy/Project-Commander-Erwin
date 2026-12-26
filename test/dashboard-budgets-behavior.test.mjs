import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { fixtureBudgetsQuotas } from '../dist/dashboard-budgets-contract.js';
import { fixtureQueue, fixtureTaskDetail } from '../dist/dashboard-ui-contract.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

async function startBudgetsDashboard(t) {
  const state = {
    mode: 'budgets',
    failBudgets: false,
    delayMs: 0,
    paceDecisions: [],
  };
  const app = Fastify();
  app.get('/api/dashboard/config', async () => ({ supervisor: 'supervisor@example.test', decisionToken: 'test-token' }));
  app.get('/api/dashboard/queue', async (request) => fixtureQueue('queue', request.query.project));
  app.get('/api/dashboard/budgets', async (request, reply) => {
    if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.failBudgets) return reply.code(500).send({ message: 'Budgets API failed' });
    const payload = fixtureBudgetsQuotas(state.mode, request.query.project);
    if (state.mode === 'budgets') {
      const decidedProviders = new Map(state.paceDecisions.map((item) => [item.provider, item]));
      return {
        ...payload,
        generatedAt: new Date().toISOString(),
        providerQuotas: payload.providerQuotas.map((provider) => {
          const decided = decidedProviders.get(provider.provider);
          if (!decided) return provider;
          return {
            ...provider,
            paceStatus: 'decided',
            activePaceDecision: decided.decision,
            paceDecisionActor: decided.actor,
            waitKind: 'none',
          };
        }),
      };
    }
    return payload;
  });
  app.post('/api/dashboard/budgets/pace-decision', async (request, reply) => {
    if (request.headers['x-dashboard-token'] !== 'test-token') {
      return reply.code(403).send({ message: 'Invalid token' });
    }
    state.paceDecisions.push(request.body);
    return {
      status: 'recorded',
      provider: {
        provider: request.body.provider,
        activePaceDecision: request.body.decision,
      },
    };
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

test('navigates to Budgets & Quotas, compares measured vs estimated quota, inspects blocked reservations, distinguishes timed wait from approval, filters project, and opens pending decision', async (t) => {
  const { state, page, baseUrl, sees } = await startBudgetsDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/`);
  await sees('Human queue');

  await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('nav a')].find((el) => el.textContent.trim() === 'Budgets & Quotas');
    link?.click();
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 150));

  await sees('Budgets & Provider Quotas');
  await sees('$36.20');
  await sees('$148.50');
  await sees('$89.50');

  // Compare measured vs estimated quota
  await sees('Measured');
  await sees('Estimated');
  await sees('Measured from provider reading');
  await sees('Estimated from local token accounting');

  // Inspect default blocked reservation (approval-required budget block)
  await sees('ALPHA-108');
  await sees('Approval required');
  await sees('Human approval required');

  // Inspect the timed wait reservation (BETA-42 on codex)
  await page.evaluate(`(() => {
    const row = [...document.querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes('BETA-42') && tr.textContent.includes('Timed wait'));
    row?.querySelector('button')?.click();
  })()`);
  await untilBrowser(
    page,
    `document.querySelector('[data-testid="reservation-inspector"]')?.innerText.includes('Timed wait — resumes automatically after reset')`,
    'timed wait inspection details',
  );

  // Record a weekly pace decision for claude-code
  await page.evaluate(`(() => {
    const select = document.querySelector('select[aria-label="Weekly pace action for claude-code"]');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'postpone-low-priority');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('Record pace decision'));
    button?.click();
  })()`);
  await sees('Decided: Postpone low priority');
  assert.equal(state.paceDecisions.length, 1);
  assert.equal(state.paceDecisions[0].provider, 'claude-code');
  assert.equal(state.paceDecisions[0].decision, 'postpone-low-priority');

  // Switch project to BETA and verify filtered spend & blocked reservations
  await page.evaluate(`(() => {
    const select = document.querySelector('select[aria-label="Filter budgets by project"]');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'BETA');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await untilBrowser(page, `window.location.search.includes('project=BETA')`, 'project=BETA URL');
  await sees('$11.40');
  await sees('$40.00');
  await sees('$54.00');
  assert.equal(await page.evaluate(`document.body.innerText.includes('ALPHA-108')`), false);

  // Open the relevant pending decision directly from Pending decisions table
  await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('a')].find((el) => el.href.includes('/dashboard/tasks/BETA-42/2') && el.textContent.includes('Open pending decision'));
    link?.click();
  })()`);
  await untilBrowser(page, `window.location.pathname === '/dashboard/tasks/BETA-42/2'`, 'Task detail route');
  await sees('Approved without blocking findings.');
});

test('exercises loading, empty, stale with refresh, and error with retry states on Budgets & Quotas', async (t) => {
  const { state, page, baseUrl, sees } = await startBudgetsDashboard(t);

  // Loading state
  state.delayMs = 400;
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('Loading budgets and provider quotas');
  state.delayMs = 0;
  await sees('$36.20');

  // Empty state
  state.mode = 'empty';
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('No budget or provider quota data yet');

  // Stale state banner + refresh recovery
  state.mode = 'stale';
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('Budget and quota snapshot may be stale');
  state.mode = 'budgets';
  await page.evaluate(`(() => {
    const button = document.querySelector('[data-testid="budgets-stale-banner"] button');
    button?.click();
  })()`);
  await untilBrowser(page, `!document.body.innerText.includes('Budget and quota snapshot may be stale')`, 'stale banner cleared');

  // Error state + retry recovery
  state.failBudgets = true;
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('Budgets and quotas unavailable');
  await sees('Budgets API failed');
  state.failBudgets = false;
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Retry');
    button?.click();
  })()`);
  await sees('$36.20');
});

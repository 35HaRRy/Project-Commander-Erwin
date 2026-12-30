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
  await sees('2 urgent items need review');
  await sees('BETA-42');
  await sees('Overdue');
  await sees('ALPHA-108');
  await sees('Delayed heartbeat');
  await sees('No activity heartbeat received for 12m during isolated sandbox test execution.');
  await sees('25%');
  await sees('67%');
  await sees('43%');

  // Switch project to BETA via the segmented project scope switcher
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('[aria-label="Project scope"] button')]
      .find((el) => el.textContent.trim() === 'BETA');
    button?.click();
  })()`);

  await untilBrowser(page, `window.location.search.includes('project=BETA')`, 'project=BETA URL');
  await sees('1 overdue human decision');
  await sees('No stalled workflows');
  await sees('50%');
  await sees('100%');
  assert.equal(await page.evaluate(`document.body.innerText.includes('ALPHA-108')`), false);

  // Switch back to All projects via the Projects view Compare table
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tablist"][aria-label="Project health views"] [role="tab"]')]
      .find((el) => el.textContent.includes('Projects'));
    tab?.click();
  })()`);
  await sees('Projects overview');
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tablist"][aria-label="Projects view mode"] [role="tab"]')]
      .find((el) => el.textContent.includes('Compare table'));
    tab?.click();
  })()`);
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Show all');
    button?.click();
  })()`);
  await untilBrowser(page, `!window.location.search.includes('project=')`, 'cleared project filter');

  // Jump from Overview 8-status breakdown directly into Runs filtered by Blocked
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tablist"][aria-label="Project health views"] [role="tab"]')]
      .find((el) => el.textContent.includes('Overview'));
    tab?.click();
  })()`);
  await sees('Task status breakdown');
  await page.evaluate(`(() => {
    const statusButton = document.querySelector('button[aria-label="Blocked: 1"]');
    statusButton?.click();
  })()`);
  await sees('Delivery outcomes & Runs');
  await sees('BETA-40');
  assert.equal(await page.evaluate(`document.body.innerText.includes('ALPHA-95')`), false);

  // Search and clear filters in Runs view
  await page.evaluate(`(() => {
    const clear = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Clear filters');
    clear?.click();
  })()`);
  await sees('ALPHA-95');

  // Switch to Attention view and open the overdue Task directly
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tablist"][aria-label="Project health views"] [role="tab"]')]
      .find((el) => el.textContent.includes('Attention'));
    tab?.click();
  })()`);
  await sees('Attention queue');
  await page.evaluate(`(() => {
    const link = document.querySelector('a[aria-label="Open Task BETA-42 run 2"]');
    link?.click();
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 150));

  await untilBrowser(page, `window.location.pathname === '/dashboard/tasks/BETA-42/2'`, 'Task detail route');
  await sees('Approved without blocking findings.');

  // Verify 390px mobile layout has zero horizontal overflow
  await page.setViewport(390, 844);
  await page.navigate(`${baseUrl}/dashboard/health`);
  await sees('Project health & WIP');
  const overflow = await page.evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
  assert.ok(overflow <= 0, `Expected zero horizontal overflow at 390px, got ${overflow}px`);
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

test('deep-linked health filters, keyboard tabs, history and unknown routes remain accessible', async (t) => {
  const { page, baseUrl, sees } = await startHealthDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/health?view=runs&runsSearch=BETA-40`);
  await sees('Delivery outcomes & Runs');
  assert.equal(await page.evaluate(`document.querySelector('[aria-label="Filter delivery runs"]').value`), 'BETA-40');
  assert.equal(await page.evaluate(`(() => {
    const tab = document.querySelector('[aria-label="Project health views"] [aria-selected="true"]');
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    return tab.tabIndex === 0 && panel?.getAttribute('role') === 'tabpanel' && panel.getAttribute('aria-labelledby') === tab.id;
  })()`), true);
  await page.evaluate(`(() => {
    const tab = document.querySelector('[aria-label="Project health views"] [aria-selected="true"]');
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent('keydown', {key: 'Home', bubbles: true}));
  })()`);
  await sees('Task status breakdown');
  assert.equal(await page.evaluate(`document.activeElement.getAttribute('role') === 'tab'`), true);
  assert.equal(await page.evaluate(`document.querySelector('.health-status-bar').getAttribute('role')`), 'group');
  await page.evaluate('history.back()');
  await sees('Delivery outcomes & Runs');
  assert.equal(await page.evaluate(`document.querySelector('[aria-label="Filter delivery runs"]').value`), 'BETA-40');
  await page.navigate(`${baseUrl}/dashboard/nonexistent`);
  await sees('Page not found');
  await page.evaluate(`document.querySelector('main a[href="/dashboard/"]').click()`);
  await sees('Decisions waiting');

  await page.navigate(`${baseUrl}/dashboard?project=ALPHA`);
  await untilBrowser(page, `location.pathname === '/dashboard/' && location.search === '?project=ALPHA'`, 'canonical root and query');
  assert.equal(await page.evaluate(`(() => {
    const link = document.querySelector('nav a[href="/dashboard/health"]');
    let intercepted;
    document.addEventListener('click', e => { intercepted = e.defaultPrevented; e.preventDefault(); }, {once: true});
    link.dispatchEvent(new MouseEvent('click', {ctrlKey: true, button: 0, bubbles: true, cancelable: true}));
    return intercepted;
  })()`), false);
  await page.evaluate(`document.querySelector('nav a[href="/dashboard/health"]').click()`);
  await sees('Project health & WIP');
  assert.equal(await page.evaluate(`document.activeElement.tagName`), 'H1');
});

test('middle-of-text Runs search typing preserves caret and restores URL state through Back and Forward', async (t) => {
  const { page, baseUrl, sees } = await startHealthDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/health?view=runs&runsSearch=ABCD`);
  await sees('Delivery outcomes & Runs');
  const field = `document.querySelector('[aria-label="Filter delivery runs"]')`;
  await page.evaluate(`(() => {
    const input = ${field};
    input.focus();
    input.setSelectionRange(2, 2);
  })()`);
  await page.insertText('X');
  await untilBrowser(page, `new URLSearchParams(location.search).get('runsSearch') === 'ABXCD'`, 'first in-place search edit reflected in URL');
  assert.equal(await page.evaluate(`${field}.selectionStart`), 3, 'caret stays just after inserted character');
  await page.insertText('Y');
  await untilBrowser(page, `new URLSearchParams(location.search).get('runsSearch') === 'ABXYCD'`, 'second character inserted next to first');
  assert.equal(await page.evaluate(`${field}.value`), 'ABXYCD');
  assert.equal(await page.evaluate(`${field}.selectionStart`), 4);
  await page.evaluate('history.back()');
  await untilBrowser(page, `${field}.value === 'ABXCD'`, 'Back restores first edit');
  await page.evaluate('history.back()');
  await untilBrowser(page, `${field}.value === 'ABCD'`, 'Back restores deep link');
  await page.evaluate('history.forward()');
  await untilBrowser(page, `${field}.value === 'ABXCD'`, 'Forward restores first edit');
  await page.evaluate('history.forward()');
  await untilBrowser(page, `${field}.value === 'ABXYCD'`, 'Forward restores second edit');
});

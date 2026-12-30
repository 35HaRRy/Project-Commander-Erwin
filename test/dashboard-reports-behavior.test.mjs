import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { fixtureRunReportsScorecards } from '../dist/dashboard-reports-contract.js';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { fixtureQueue, fixtureTaskDetail } from '../dist/dashboard-ui-contract.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

async function startReportsDashboard(t) {
  const state = {
    mode: 'reports',
    failReports: false,
    releaseReports: null,
    requests: [],
  };
  const app = Fastify();
  app.get('/api/dashboard/config', async () => ({ supervisor: 'supervisor@example.test', decisionToken: 'test-token' }));
  app.get('/api/dashboard/queue', async (request) => fixtureQueue('queue', request.query.project));
  app.get('/api/dashboard/reports', async (request, reply) => {
    state.requests.push(request.query);
    if (state.releaseReports) {
      await state.releaseReports;
    }
    if (state.failReports) return reply.code(500).send({ message: 'Reports API failed' });
    const payload = fixtureRunReportsScorecards(state.mode, request.query.project, request.query.month);
    if (state.mode === 'reports') {
      return {
        ...payload,
        generatedAt: new Date().toISOString(),
      };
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

test('navigates to Reports & Scorecards, explores progressive views, traces costly PR from scorecard to Run, inspects human wait and review rounds, filters project, and follows routing change', async (t) => {
  const { state, page, baseUrl, sees } = await startReportsDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/`);
  await sees('Human queue');

  await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('nav a')].find((el) => el.textContent.trim() === 'Reports & Scorecards');
    link?.click();
  })()`);

  // Overview shows KPI strip, routing proposal hero, and Runs in scope
  await sees('Run reports & role scorecards');
  await sees('Proposed routing change');
  await sees('PR #204');
  await sees('Runs in scope');

  // Switch to Runs & Usage and verify sub-tabs
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Runs & Usage'));
    tab?.click();
  })()`);
  await sees('Task statistics & Run reports');
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Usage by role'));
    tab?.click();
  })()`);
  await sees('Usage by role');
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Usage by model'));
    tab?.click();
  })()`);
  await sees('Usage by model');

  // Switch to Role Scorecard, verify Performance matrix & Model comparison
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Role Scorecard'));
    tab?.click();
  })()`);
  await sees('Monthly role scorecard (2026-11)');

  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('vs.') || el.textContent.includes('Model comparison'));
    tab?.click();
  })()`);
  await sees('Current default');
  await sees('Proposed');

  // Switch back to Performance matrix and trace ALPHA-108#1 first to prove selection changes
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Performance matrix'));
    tab?.click();
  })()`);
  await sees('Monthly role scorecard (2026-11)');
  await page.evaluate(`(() => {
    const button = document.querySelector('button[aria-label="Inspect run ALPHA-108#1"]');
    button?.click();
  })()`);
  await untilBrowser(
    page,
    `document.querySelector('#run-evidence-inspector')?.innerText.includes('ALPHA-108 · Run 1')`,
    'ALPHA-108 selected in run inspector drawer',
  );

  // Verify keyboard focus trap keeps Shift+Tab inside the open drawer
  const focusStaysInDrawer = await page.evaluate(`(() => {
    const drawer = document.querySelector('#run-evidence-inspector');
    const closeBtn = drawer?.querySelector('button[aria-label="Close run inspector"]');
    closeBtn?.focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    return Boolean(drawer && document.activeElement && drawer.contains(document.activeElement) && document.activeElement !== closeBtn);
  })()`);
  assert.equal(focusStaysInDrawer, true);

  // Close drawer, then trace costly PR from scorecard to BETA-42#2
  await page.evaluate(`(() => {
    const closeBtn = document.querySelector('#run-evidence-inspector button[aria-label="Close run inspector"]');
    closeBtn?.click();
  })()`);
  await untilBrowser(page, `!document.querySelector('#run-evidence-inspector')`, 'drawer closed');

  await page.evaluate(`(() => {
    const button = document.querySelector('button[aria-label="Inspect run BETA-42#2"]');
    button?.click();
  })()`);
  await untilBrowser(
    page,
    `(() => {
      const text = document.querySelector('#run-evidence-inspector')?.innerText ?? '';
      return text.includes('BETA-42 · Run 2')
        && text.includes('$9.80')
        && text.includes('3h 30m')
        && text.includes('3 rounds');
    })()`,
    'BETA-42#2 cost, human waiting time, and review rounds in Summary & time tab',
  );

  // Inspect PR & findings tab and Step usage tab inside drawer
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('#run-evidence-inspector [role="tab"]')].find((el) => el.textContent.includes('PR & findings'));
    tab?.click();
  })()`);
  await untilBrowser(
    page,
    `document.querySelector('#run-evidence-inspector')?.innerText.includes('PR #73')`,
    'BETA-42#2 PR #73 evidence in drawer',
  );
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('#run-evidence-inspector [role="tab"]')].find((el) => el.textContent.includes('Step usage'));
    tab?.click();
  })()`);
  await untilBrowser(
    page,
    `document.querySelector('#run-evidence-inspector')?.innerText.toLowerCase().includes('implementer')`,
    'BETA-42#2 step usage in drawer',
  );

  // Close drawer and follow proposed routing change tab & settings href
  await page.evaluate(`(() => {
    const closeBtn = document.querySelector('#run-evidence-inspector button[aria-label="Close run inspector"]');
    closeBtn?.click();
  })()`);
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Routing Change'));
    tab?.click();
  })()`);
  await sees('Proposed routing change');
  await sees('PR #204');
  const routingHref = await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('a')].find((el) => el.textContent.includes('Open routing settings'));
    return link?.getAttribute('href') ?? null;
  })()`);
  assert.equal(routingHref, '/dashboard/settings/agents');

  // Return to Role Scorecard, filter by project ALPHA, then cross-project trace BETA-42#2
  await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Role Scorecard'));
    tab?.click();
  })()`);
  await sees('Monthly role scorecard (2026-11)');

  // The URL changes before the filtered report arrives, so hold the response to cover that window
  let releaseAlpha;
  state.releaseReports = new Promise((resolve) => { releaseAlpha = resolve; });
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('.project-filter button')].find((el) => el.textContent.trim() === 'ALPHA');
    button.click();
  })()`);
  await untilBrowser(
    page,
    `window.location.search.includes('project=ALPHA') && document.body.innerText.includes('Loading run reports and role scorecards')`,
    'loading state for the ALPHA filter',
  );
  assert.equal(await page.evaluate(`Boolean(document.querySelector('button[aria-label="Inspect run BETA-42#2"]'))`), false);
  releaseAlpha();
  state.releaseReports = null;
  await untilBrowser(
    page,
    `document.body.innerText.includes('2 runs · $6.05') && Boolean(document.querySelector('button[aria-label="Inspect run BETA-42#2"]'))`,
    'ALPHA-filtered run reports',
  );
  assert.ok(state.requests.some((req) => req.project === 'ALPHA'));

  // Cross-project scorecard trace: clicking BETA-42#2 while filtered to ALPHA clears filter and opens BETA-42#2 drawer
  await page.evaluate(`(() => {
    const button = document.querySelector('button[aria-label="Inspect run BETA-42#2"]');
    button.click();
  })()`);
  await untilBrowser(
    page,
    `!window.location.search.includes('project=ALPHA') && document.querySelector('#run-evidence-inspector')?.innerText.includes('BETA-42 · Run 2')`,
    'cross-project scorecard trace to BETA-42#2',
  );

  // Browser Back restores ALPHA-filtered view with drawer closed and clears stale filter-reset notice
  await page.evaluate(`window.history.back()`);
  await untilBrowser(
    page,
    `window.location.search.includes('project=ALPHA') && document.body.innerText.includes('2 runs · $6.05') && !document.querySelector('#run-evidence-inspector') && !document.body.innerText.includes('Project filter reset from ALPHA to All') && Boolean(document.querySelector('button[aria-label="Inspect run ALPHA-108#1"]'))`,
    'browser back restores ALPHA filter and clears trace notice',
  );

  // Open ALPHA-108#1 and trace to Task detail from drawer footer
  await page.evaluate(`(() => {
    const button = document.querySelector('button[aria-label="Inspect run ALPHA-108#1"]');
    button?.click();
  })()`);
  await untilBrowser(
    page,
    `document.querySelector('#run-evidence-inspector')?.innerText.includes('ALPHA-108 · Run 1')`,
    'ALPHA-108#1 drawer open',
  );
  await page.evaluate(`(() => {
    const link = document.querySelector('#run-evidence-inspector a[href*="/dashboard/tasks/"]');
    link?.click();
  })()`);
  await sees('Task detail');
});

test('renders Reports & Scorecards with zero horizontal overflow at 390px mobile across all views', async (t) => {
  const { page, baseUrl, sees } = await startReportsDashboard(t);
  await page.setViewport(390, 844);
  await page.navigate(`${baseUrl}/dashboard/reports`);
  await sees('Proposed routing change');

  for (const tabLabel of ['Overview', 'Runs & Usage', 'Role Scorecard', 'Routing Change']) {
    await page.evaluate(`(() => {
      const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes(${JSON.stringify(tabLabel)}));
      tab?.click();
    })()`);
    await untilBrowser(
      page,
      `document.documentElement.scrollWidth <= window.innerWidth + 1`,
      `no horizontal overflow on ${tabLabel} at 390px`,
    );
  }
});

test('renders loading, empty, stale, and error states with retry recovery', async (t) => {
  const { state, page, baseUrl, sees } = await startReportsDashboard(t);

  // Loading state (held until we verify the loading view)
  let release;
  state.releaseReports = new Promise((resolve) => { release = resolve; });
  await page.navigate(`${baseUrl}/dashboard/reports`);
  await sees('Loading run reports and role scorecards');
  release();
  state.releaseReports = null;
  await sees('Proposed routing change');

  // Empty state
  state.mode = 'empty';
  await page.navigate(`${baseUrl}/dashboard/reports`);
  await sees('No run reports or role scorecards yet');

  // Stale state
  state.mode = 'stale';
  await page.navigate(`${baseUrl}/dashboard/reports`);
  await sees('Run reports snapshot may be stale');
  await sees('BETA-42');

  // Error state and retry recovery
  state.failReports = true;
  await page.navigate(`${baseUrl}/dashboard/reports`);
  await sees('Run reports unavailable');
  await sees('Reports API failed');

  state.failReports = false;
  state.mode = 'reports';
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('Retry'));
    button?.click();
  })()`);
  await sees('Proposed routing change');
  await sees('$9.80');
});

test('URL deep link, roving keyboard tabs and associated panel survive history on Reports sections', async (t) => {
  const { page, baseUrl } = await startReportsDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/reports?view=runs&sub=roles`);
  const group = '[role="tablist"][aria-label="Reports sections"]';
  const selected = group + ' [aria-selected="true"]';
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-runs')`, 'deep linked selected tab');
  assert.equal(await page.evaluate(`(() => {
    const tab = document.querySelector(${JSON.stringify(selected)});
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    return panel?.getAttribute('role') === 'tabpanel' && panel.getAttribute('aria-labelledby') === tab.id &&
      tab.tabIndex === 0 && [...document.querySelectorAll(${JSON.stringify(group + ' [role="tab"]')})].filter(t => t.tabIndex === 0).length === 1;
  })()`), true);
  await page.evaluate(`(() => {
    const tab = document.querySelector(${JSON.stringify(selected)});
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
  })()`);
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-scorecard')`, 'keyboard selected next tab');
  assert.equal(await page.evaluate(`new URLSearchParams(location.search).get('view')`), 'scorecard');
  assert.equal(await page.evaluate(`document.activeElement.id.endsWith('-scorecard')`), true);
  await page.evaluate('history.back()');
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-runs')`, 'history restored tab');
});

test('inspector keeps focus across consecutive keyboard tab activations and restores it on Escape', async (t) => {
  const { page, baseUrl } = await startReportsDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/reports?view=scorecard`);
  const opener = 'button[aria-label="Inspect run BETA-42#2"]';
  await untilBrowser(page, `Boolean(document.querySelector(${JSON.stringify(opener)}))`, 'run inspector opener');
  await page.evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(opener)});
    button.focus(); button.click();
  })()`);
  const selected = '#run-evidence-inspector [role="tab"][aria-selected="true"]';
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-summary')`, 'initial inspector tab');
  await page.evaluate(`document.querySelector(${JSON.stringify(selected)}).focus()`);
  for (const tab of ['evidence', 'steps']) {
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true}))`);
    await untilBrowser(page, `new URLSearchParams(location.search).get('inspector') === ${JSON.stringify(tab)}`, 'keyboard activation ' + tab);
    assert.equal(await page.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selected)})`), true);
  }
  await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))`);
  await untilBrowser(page, `!document.querySelector('#run-evidence-inspector')`, 'inspector closes on Escape');
  assert.equal(await page.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(opener)})`), true);
});

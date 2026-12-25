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

test('navigates to Reports & Scorecards, traces costly PR from scorecard to Run, inspects human wait and review rounds, filters project, and follows routing change', async (t) => {
  const { state, page, baseUrl, sees } = await startReportsDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/`);
  await sees('Human queue');

  await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('nav a')].find((el) => el.textContent.trim() === 'Reports & Scorecards');
    link?.click();
  })()`);

  await sees('Run reports & role scorecards');
  await sees('Monthly role scorecard (2026-11)');
  await sees('Proposed routing change');
  await sees('PR #204');

  // Click a different run first so clicking the scorecard trace button proves selection changes
  await page.evaluate(`(() => {
    const button = document.querySelector('button[aria-label="Inspect run ALPHA-108#1"]');
    button?.click();
  })()`);
  await untilBrowser(
    page,
    `document.querySelector('#run-evidence-inspector')?.innerText.includes('ALPHA-108 · Run 1')`,
    'ALPHA-108 selected in run inspector',
  );

  // Trace costly PR from scorecard back to BETA-42#2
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
        && text.includes('3 rounds')
        && text.includes('PR #73');
    })()`,
    'BETA-42#2 cost, human waiting time, review rounds, and PR #73 evidence',
  );

  // Follow the proposed routing change link href
  const routingHref = await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('a')].find((el) => el.textContent.includes('Open routing settings'));
    return link?.getAttribute('href') ?? null;
  })()`);
  assert.equal(routingHref, '/dashboard/settings/agents');

  // Filter by project ALPHA
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('.project-filter button')].find((el) => el.textContent.trim() === 'ALPHA');
    button?.click();
  })()`);
  await untilBrowser(
    page,
    `window.location.search.includes('project=ALPHA') && document.querySelector('#run-evidence-inspector')?.innerText.includes('ALPHA-108 · Run 1')`,
    'ALPHA-filtered run reports',
  );
  assert.ok(state.requests.some((req) => req.project === 'ALPHA'));

  // Cross-project scorecard trace: clicking BETA-42#2 while filtered to ALPHA clears filter and opens BETA-42#2
  await page.evaluate(`(() => {
    const button = document.querySelector('button[aria-label="Inspect run BETA-42#2"]');
    button?.click();
  })()`);
  await untilBrowser(
    page,
    `!window.location.search.includes('project=ALPHA') && document.querySelector('#run-evidence-inspector')?.innerText.includes('BETA-42 · Run 2')`,
    'cross-project scorecard trace to BETA-42#2',
  );

  // Browser Back restores ALPHA-filtered view and ALPHA-108#1 in inspector
  await page.evaluate(`window.history.back()`);
  await untilBrowser(
    page,
    `window.location.search.includes('project=ALPHA') && document.querySelector('#run-evidence-inspector')?.innerText.includes('ALPHA-108 · Run 1')`,
    'browser back restores ALPHA-108#1',
  );

  // Trace to Task detail from inspector
  await page.evaluate(`(() => {
    const link = document.querySelector('#run-evidence-inspector a[href*="/dashboard/tasks/"]');
    link?.click();
  })()`);
  await sees('Task detail');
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
  await sees('Monthly role scorecard (2026-11)');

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
  await sees('Monthly role scorecard (2026-11)');
  await sees('$9.80');
});

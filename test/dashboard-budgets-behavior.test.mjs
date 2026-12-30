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
    longAccountId: null,
  };
  const app = Fastify();
  app.get('/api/dashboard/config', async () => ({ supervisor: 'supervisor@example.test', decisionToken: 'test-token' }));
  app.get('/api/dashboard/queue', async (request) => fixtureQueue('queue', request.query.project));
  app.get('/api/dashboard/budgets', async (request, reply) => {
    if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.failBudgets) return reply.code(500).send({ message: 'Budgets API failed' });
    const payload = fixtureBudgetsQuotas(state.mode, request.query.project);
    if (state.mode === 'budgets') {
      if (state.longAccountId) {
        payload.blockedReservations = payload.blockedReservations.map((row) =>
          row.source === 'budget' ? { ...row, accountId: state.longAccountId } : row);
      }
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
            paceDecisionReason: decided.reason ?? null,
            paceDecidedAt: new Date().toISOString(),
            waitKind: 'none',
          };
        }),
      };
    }
    return payload;
  });
  app.post('/api/dashboard/budgets/pace-decision', async (request) => {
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
  const clickTab = (label) =>
    page.evaluate(`(() => {
      const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.trim().startsWith(${JSON.stringify(label)}));
      tab?.click();
    })()`);
  return { state, page, baseUrl, sees, clickTab };
}

async function assertPageLayout(page, padding) {
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('main, [role="main"]')]
    .map((element) => getComputedStyle(element).padding)`), [padding]);
}

async function assertNotice(page, tone, palette = tone) {
  assert.ok(await page.evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('.notice.${tone}'));
    const sample = document.createElement('span');
    sample.style.cssText = 'color: var(--${palette}-text); background: var(--${palette}-surface)';
    document.body.append(sample);
    const expected = getComputedStyle(sample);
    const matches = style.color === expected.color && style.backgroundColor === expected.backgroundColor;
    sample.remove();
    return matches;
  })()`), `${tone} notice uses the ${palette} palette`);
}

test('navigates to Budgets & Quotas, compares measured vs estimated quota, inspects blocked reservations, distinguishes timed wait from approval, filters project, and opens pending decision', async (t) => {
  const { state, page, baseUrl, sees, clickTab } = await startBudgetsDashboard(t);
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

  // Compare measured vs estimated quota on Overview
  await sees('Measured');
  await sees('Estimated');
  await sees('Measured from provider reading');
  await sees('Estimated from local token accounting');

  // Open Quotas & Pace view and verify visual markers + provider comparison
  await clickTab('Quotas & Pace');
  await untilBrowser(page, `Boolean(document.querySelector('[data-testid="budgets-view-quotas"]'))`, 'Quotas & Pace view');
  await sees('Self-resolving timed wait');
  await sees('Open pace decision');

  // Switch to Blocked Waits and inspect default approval-required block (ALPHA-108)
  await clickTab('Blocked Waits');
  await untilBrowser(page, `Boolean(document.querySelector('[data-testid="reservation-inspector"]'))`, 'Blocked Waits inspector');
  await sees('ALPHA-108');
  await sees('Approval required');
  await sees('Human approval required — blocked until an operator decides');

  // Inspect the timed wait reservation (BETA-42 on codex)
  await page.evaluate(`(() => {
    const item = [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent.includes('BETA-42') && el.textContent.includes('Timed wait'));
    item?.click();
  })()`);
  await untilBrowser(
    page,
    `document.querySelector('[data-testid="reservation-inspector"]')?.innerText.includes('Timed wait — resumes automatically after reset')`,
    'timed wait inspection details',
  );

  // Open Decisions -> Weekly pace and record a weekly pace decision for claude-code
  await clickTab('Decisions');
  await untilBrowser(page, `Boolean(document.querySelector('[data-testid="budgets-view-decisions"]'))`, 'Decisions view');
  await clickTab('Weekly pace');
  await untilBrowser(page, `Boolean(document.querySelector('#pace-decision-claude-code'))`, 'Weekly pace form');

  // Verify empty actor validation first
  await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="Supervisor for claude-code pace decision"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('Record pace decision'));
    button?.click();
  })()`);
  await sees('Decision incomplete');
  await assertNotice(page, 'danger');

  // Select postpone-low-priority radio option, enter supervisor actor, and submit
  await page.evaluate(`(() => {
    const radio = document.querySelector('input[type="radio"][value="postpone-low-priority"]');
    radio?.click();
    const input = document.querySelector('input[aria-label="Supervisor for claude-code pace decision"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'lead-dev');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('Record pace decision'));
    button?.click();
  })()`);
  await sees('Decided: Postpone low priority');
  await assertNotice(page, 'info', 'accent');
  await assertNotice(page, 'success');
  assert.equal(state.paceDecisions.length, 1);
  assert.equal(state.paceDecisions[0].provider, 'claude-code');
  assert.equal(state.paceDecisions[0].decision, 'postpone-low-priority');
  assert.equal(state.paceDecisions[0].actor, 'lead-dev');

  // Check Budgets hierarchy tab + Attention scope filter
  await clickTab('Budgets');
  await untilBrowser(page, `Boolean(document.querySelector('[data-testid="budgets-view-budgets"]'))`, 'Budgets view');
  await page.evaluate(`(() => {
    const btn = [...document.querySelectorAll('[aria-label="Budget account scope filter"] button')].find((el) => el.textContent.startsWith('Attention'));
    btn?.click();
  })()`);
  await sees('project:ALPHA');
  await sees('task:ALPHA-108');

  // Switch back to Overview and filter project to BETA via segmented control
  await clickTab('Overview');
  await page.evaluate(`(() => {
    const btn = [...document.querySelectorAll('[aria-label="Project scope"] button')].find((el) => el.textContent.trim() === 'BETA');
    btn?.click();
  })()`);
  await untilBrowser(page, `window.location.search.includes('project=BETA')`, 'project=BETA URL');
  await sees('$11.40');
  await sees('$40.00');
  await sees('$54.00');
  assert.equal(await page.evaluate(`document.body.innerText.includes('ALPHA-108')`), false);

  // Open the relevant pending decision directly from Overview Needs attention panel
  await page.evaluate(`(() => {
    const link = [...document.querySelectorAll('a')].find((el) => el.href.includes('/dashboard/tasks/BETA-42/2') && el.textContent.includes('Open pending decision'));
    link?.click();
  })()`);
  await untilBrowser(page, `window.location.pathname === '/dashboard/tasks/BETA-42/2'`, 'Task detail route');
  await sees('Approved without blocking findings.');
});

test('renders Budgets & Quotas with zero horizontal overflow at 390px mobile across all views', async (t) => {
  const { state, page, baseUrl, sees, clickTab } = await startBudgetsDashboard(t);
  state.longAccountId = 'task:' + 'A'.repeat(160);
  await page.setViewport(390, 844);
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('Budgets & Provider Quotas');
  await sees('$36.20');
  await assertPageLayout(page, '12px');
  assert.ok(await page.evaluate(`parseFloat(getComputedStyle(document.querySelector('.kpi-value')).fontSize)
    > parseFloat(getComputedStyle(document.querySelector('.kpi-label')).fontSize)`));

  for (const mode of ['budgets', 'empty', 'stale']) {
    state.mode = mode;
    await page.navigate(`${baseUrl}/dashboard/budgets`);
    await sees(mode === 'empty' ? 'No budget or provider quota data yet' : mode === 'stale' ? 'Budget and quota snapshot may be stale' : '$36.20');
    assert.ok(await page.evaluate(`(() => {
      const main = document.querySelector('main');
      const group = document.querySelector('.budgets-tablist');
      return main.getBoundingClientRect().right <= innerWidth &&
        (!group || [...group.querySelectorAll('[role="tab"]')].every(tab =>
          tab.getBoundingClientRect().right <= group.getBoundingClientRect().right));
    })()`), `All ${mode} mobile Budget tabs must fit without clipping`);
  }
  state.mode = 'budgets';
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('$36.20');

  for (const tabLabel of ['Overview', 'Quotas & Pace', 'Decisions', 'Blocked Waits', 'Budgets']) {
    await clickTab(tabLabel);
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (tabLabel === 'Blocked Waits') {
      await sees(state.longAccountId);
      assert.ok(await page.evaluate(`[...document.querySelectorAll('.kv-list dd')]
        .some((value) => value.textContent.includes('${state.longAccountId}') && value.scrollWidth <= value.clientWidth)`));
    }
    const overflow = await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    assert.ok(overflow <= 0, `Expected zero horizontal overflow at 390px on ${tabLabel}, got ${overflow}px`);
  }
});

test('exercises loading, empty, stale with refresh, and error with retry states on Budgets & Quotas', async (t) => {
  const { state, page, baseUrl, sees } = await startBudgetsDashboard(t);

  // Loading state
  state.delayMs = 400;
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('Loading budgets and provider quotas');
  await assertPageLayout(page, '32px');
  state.delayMs = 0;
  await sees('$36.20');
  await assertPageLayout(page, '32px');

  // Empty state
  state.mode = 'empty';
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('No budget or provider quota data yet');
  await assertPageLayout(page, '32px');

  // Stale state banner + refresh recovery
  state.mode = 'stale';
  await page.navigate(`${baseUrl}/dashboard/budgets`);
  await sees('Budget and quota snapshot may be stale');
  await assertNotice(page, 'warning');
  await assertPageLayout(page, '32px');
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
  await assertPageLayout(page, '32px');
  await sees('Budgets API failed');
  state.failBudgets = false;
  await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Retry');
    button?.click();
  })()`);
  await sees('$36.20');
  await assertPageLayout(page, '32px');
});

test('URL deep link, roving keyboard tabs and associated panel survive history on Budgets and quotas views', async (t) => {
  const { page, baseUrl } = await startBudgetsDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/budgets?view=decisions&decisions=pace`);
  const group = '[role="tablist"][aria-label="Budgets and quotas views"]';
  const selected = group + ' [aria-selected="true"]';
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-decisions')`, 'deep linked selected tab');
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
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-waits')`, 'keyboard selected next tab');
  assert.equal(await page.evaluate(`new URLSearchParams(location.search).get('view')`), 'waits');
  assert.equal(await page.evaluate(`document.activeElement.id.endsWith('-waits')`), true);
  await page.evaluate('history.back()');
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-decisions')`, 'history restored tab');
});

test('obsolete pace provider normalization replaces history without trapping Back on budgets', async (t) => {
  const { page, baseUrl, sees } = await startBudgetsDashboard(t);
  await page.navigate(`${baseUrl}/dashboard/`);
  await sees('Human queue');
  const priorLength = await page.evaluate('history.length');
  await page.navigate(`${baseUrl}/dashboard/budgets?view=decisions&decisions=pace&paceProvider=obsolete`);
  await sees('Pending decisions & weekly pace');
  await untilBrowser(page, `new URLSearchParams(location.search).get('paceProvider') !== 'obsolete'`, 'obsolete pace provider normalized');
  assert.equal(await page.evaluate('history.length'), priorLength + 1, 'normalization must replace the current entry');
  await page.evaluate('history.back()');
  await untilBrowser(page, `location.pathname === '/dashboard/'`, 'Back navigates to previous page');
  await sees('Human queue');
});

test('keyboard navigation focuses the asynchronous Budgets destination heading and resets scroll', async (t) => {
  const { state, page, baseUrl, sees } = await startBudgetsDashboard(t);
  await page.setViewport(700, 250);
  await page.navigate(`${baseUrl}/dashboard/`);
  await sees('Human queue');
  state.delayMs = 700;
  await page.evaluate(`(() => {
    document.querySelector('nav a[href="/dashboard/budgets"]').focus();
    window.scrollTo(0, 300);
  })()`);
  assert.ok(await page.evaluate('window.scrollY > 0'));
  await page.pressEnter();
  await untilBrowser(page, `location.pathname === '/dashboard/budgets' && !document.querySelector('.budgets-page h1')`, 'Budgets loading after keyboard activation');
  assert.equal(await page.evaluate('window.scrollY'), 0, 'scroll resets before Budgets load');
  await untilBrowser(page, `document.querySelector('.budgets-page h1') && document.activeElement === document.querySelector('.budgets-page h1')`, 'Budgets heading focused');
});

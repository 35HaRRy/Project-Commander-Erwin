import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { fixtureQueue, fixtureTaskDetail } from '../dist/dashboard-ui-contract.js';
import { buildFixtureDashboard } from '../scripts/build-dashboard-fixtures.mjs';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

const slackAnswer = { actor: 'U123456', action: 'reject', reason: 'Already rejected in Slack', decidedAt: '2026-12-16T11:00:00.000Z' };

async function startDashboard(t, options = {}) {
  const state = {
    decided: new Set(),
    submissions: [],
    queueFails: false,
    taskDelayMs: 0,
    renewed: false,
    configFails: false, sessionFails: false, sessionReads: 0, sessionId: 'session-a',
    csrfToken: 'token-old', malformedTask: false, malformedPage: false, taskMarker: null,
    reply: (body) => ({ code: 200, body: { status: 'accepted', current: { ...body, decidedAt: '2026-12-16T12:00:00.000Z' } } }),
  };
  const app = Fastify();
  app.get('/api/dashboard/config', async (_request, reply) => state.configFails
    ? reply.code(503).send({ message: 'Config unavailable' })
    : ({ supervisor: 'supervisor@example.test', decisionToken: 'test-token' }));
  if (options.auth) app.get('/api/auth/session', async (_request, reply) => {
    state.sessionReads++;
    if (state.sessionFails) return reply.code(503).send({ message: 'Session unavailable' });
    return { kind: 'user', sessionId: state.sessionId, csrfToken: state.csrfToken,
      user: { userId: 'user-a', email: 'supervisor@example.test', globalRole: 'admin', projectRoles: {} } };
  });
  app.get('/api/dashboard/queue', async (request, reply) => {
    if (state.queueFails) return reply.code(500).send({ message: 'The queue read failed' });
    const queue = fixtureQueue('queue', request.query.project);
    return { ...queue, items: queue.items.filter((item) => !state.decided.has(item.jiraKey)) };
  });
  app.get('/api/dashboard/tasks/:jiraKey/:run', async (request) => {
    if (state.taskDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.taskDelayMs));
    const detail = fixtureTaskDetail(request.params.jiraKey, Number(request.params.run));
    if (state.decided.has(detail.jiraKey)) return { ...detail, status: 'In Progress', pendingDecision: null };
    if (state.malformedPage) return { ...detail, pendingDecision: { ...detail.pendingDecision, actions: null } };
    if (state.malformedTask) return { ...detail, timeline: null };
    if (state.taskMarker) return { ...detail, pendingDecision: { ...detail.pendingDecision, title: state.taskMarker } };
    if (state.renewed) return { ...detail, pendingDecision: { ...detail.pendingDecision, decisionRound: 2, revision: 'f'.repeat(40) } };
    return detail;
  });
  app.post('/api/dashboard/decisions', async (request, reply) => {
    state.submissions.push({ body: request.body, token: request.headers['x-csrf-token'] });
    const result = await state.reply(request.body, request.headers);
    if (result.body.status === 'accepted') state.decided.add(request.body.jiraKey);
    return reply.code(result.code).send(result.body);
  });
  await registerDashboardStatic(app, options.root ? { root: options.root } : undefined);
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const page = await launchChromePage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  const url = `http://127.0.0.1:${app.server.address().port}/dashboard/`;
  const click = async (label) => {
    const clicked = await page.evaluate(`(() => {
      const target = [...document.querySelectorAll('a, button, label')].find((element) => element.textContent.trim() === ${JSON.stringify(label)});
      target?.click();
      return Boolean(target);
    })()`);
    assert.ok(clicked, `expected a "${label}" control`);
  };
  const fill = (selector, value) => page.evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const sees = (text) => untilBrowser(page, `document.body.innerText.includes(${JSON.stringify(text)})`, JSON.stringify(text));
  const openTask = async (path) => {
    await page.navigate(url + path);
    await untilBrowser(page, `document.querySelector('.decision-form input[name="actor"]')?.value === 'supervisor@example.test'`, 'the configured supervisor');
  };
  return { state, page, url, click, fill, sees, openTask };
}

const controlsLocked = `[...document.querySelectorAll('.decision-form input, .decision-form textarea, .decision-form button[type="submit"]')].every((control) => control.disabled)`;

test('queue shows both elapsed waits, marks the oldest and filters by project', async (t) => {
  const { page, url, click, sees } = await startDashboard(t);
  await page.navigate(url);
  await sees('2 pending');
  const cards = await page.evaluate(`[...document.querySelectorAll('.queue-card')].map((card) => ({
    oldest: Boolean(card.querySelector('.oldest')), wait: card.querySelector('.elapsed').textContent, text: card.innerText }))`);
  assert.deepEqual(cards.map(({ oldest, wait }) => ({ oldest, wait })), [{ oldest: true, wait: '3h' }, { oldest: false, wait: '1h 30m' }]);
  assert.match(cards[0].text, /PR approval[\s\S]*BETA-42/);
  assert.match(cards[1].text, /Plan approval[\s\S]*ALPHA-101/);

  await click('ALPHA');
  await sees('1 pending');
  assert.equal(await page.evaluate(`document.querySelector('.project-filter [aria-pressed="true"]').textContent`), 'ALPHA');
  assert.equal(await page.evaluate('window.location.search'), '?project=ALPHA');
  assert.equal(await page.evaluate(`document.body.innerText.includes('BETA-42')`), false);
});

test('supervisor rejects a reviewed PR with a reason and returns to the remaining plan', async (t) => {
  const { state, page, url, click, fill, sees } = await startDashboard(t);
  await page.navigate(url);
  await sees('2 pending');
  await page.evaluate(`document.querySelector('.queue-card a').click()`);
  await sees('Approved without blocking findings.');
  await sees('All required checks passed at the reviewed head.');
  await untilBrowser(page, `document.querySelector('.decision-form input[name="actor"]')?.value === 'supervisor@example.test'`, 'the configured supervisor');

  await click('Reject');
  await fill('.decision-form textarea', '   ');
  await click('Submit rejection');
  await sees('A rejection reason is required.');
  assert.equal(state.submissions.length, 0);

  await fill('.decision-form textarea', 'Add a retry test');
  await sees('16/500');
  await click('Submit rejection');
  await sees('Decision recorded by supervisor@example.test.');
  assert.equal(state.submissions.length, 1);
  const { action, reason, jiraKey, gate, decisionRound } = state.submissions[0].body;
  assert.deepEqual({ action, reason, jiraKey, gate, decisionRound },
    { action: 'reject', reason: 'Add a retry test', jiraKey: 'BETA-42', gate: 'pr-approval', decisionRound: 1 });

  await click('Return to queue');
  await sees('1 pending');
  assert.equal(await page.evaluate(`document.body.innerText.includes('BETA-42')`), false);
});

test('supervisor approves a risk-labelled plan', async (t) => {
  const { state, click, sees, openTask } = await startDashboard(t);
  await openTask('tasks/ALPHA-101/1');
  await sees('Plan approval stage');
  await click('Submit approval');
  await sees('Decision recorded by supervisor@example.test.');
  assert.equal(state.submissions[0].body.action, 'approve');
  assert.equal(state.submissions[0].body.gate, 'plan-approval');
});

test('an answer already recorded in Slack locks the controls until the current state is loaded', async (t) => {
  const { state, page, click, sees, openTask } = await startDashboard(t);
  await openTask('tasks/BETA-42/2');
  state.reply = () => ({ code: 200, body: { status: 'duplicate', current: slackAnswer } });
  await click('Submit approval');
  await sees('A decision was already recorded by U123456');
  await sees('Already rejected in Slack');
  assert.equal(await page.evaluate(controlsLocked), true);

  state.decided.add('BETA-42');
  await click('Load current state');
  await sees('No pending decision');
  await sees('Already rejected in Slack');
});

test('a renewed gate resets the controls after a stale reply', async (t) => {
  const { state, page, click, sees, openTask } = await startDashboard(t);
  await openTask('tasks/BETA-42/2');
  state.reply = () => ({ code: 200, body: { status: 'stale', current: slackAnswer } });
  await click('Submit approval');
  await sees('This decision is stale.');
  assert.equal(await page.evaluate(controlsLocked), true);
  state.renewed = true;
  await click('Load current state');
  await sees('Round 2');
  await untilBrowser(page, `!(${controlsLocked}) && !document.querySelector('.outcome')`, 'unlocked controls for the new round');
});

test('an unauthorized actor sees the refusal and can correct it', async (t) => {
  const { state, page, click, sees, openTask } = await startDashboard(t);
  await openTask('tasks/BETA-42/2');
  state.reply = () => ({ code: 403, body: { status: 'unauthorized' } });
  await click('Submit approval');
  await sees('This actor is not authorized to decide.');
  assert.equal(await page.evaluate(controlsLocked), false);
});

test('a stale CSRF pre-write rejection retries exactly once with unchanged binding and reason', async t => {
  const { state, click, sees, fill, openTask } = await startDashboard(t, { auth: true });
  await openTask('tasks/BETA-42/2');
  state.reply = (body, headers) => {
    if (headers['x-csrf-token'] === 'token-old') {
      state.csrfToken = 'token-new';
      return { code: 403, body: { code: 'STALE_CSRF', message: 'stale token' } };
    }
    return { code: 200, body: { status: 'accepted', current: { ...body, decidedAt: '2026-12-16T12:00:00.000Z' } } };
  };
  await click('Reject');
  await fill('.decision-form textarea', 'Preserve the revision and reason');
  await click('Submit rejection');
  await sees('Decision recorded by supervisor@example.test.');
  assert.equal(state.submissions.length, 2);
  assert.deepEqual(state.submissions.map(s => s.token), ['token-old', 'token-new']);
  assert.deepEqual(state.submissions[0].body, state.submissions[1].body);
  assert.equal(state.submissions[1].body.reason, 'Preserve the revision and reason');
});

test('stale token recovery never replays a decision in a different session', async t => {
  const { state, click, sees, openTask } = await startDashboard(t, { auth: true });
  await openTask('tasks/BETA-42/2');
  state.reply = () => {
    state.sessionId = 'session-b';
    state.csrfToken = 'token-new';
    return { code: 403, body: { code: 'STALE_CSRF', message: 'stale token' } };
  };
  await click('Submit approval');
  await sees('Session could not be refreshed safely');
  assert.equal(state.submissions.length, 1);
});

test('second stale-CSRF rejection and ordinary forbidden responses never retry repeatedly', async t => {
  const { state, click, sees, openTask } = await startDashboard(t, { auth: true });
  await openTask('tasks/BETA-42/2');
  state.reply = () => { state.csrfToken = 'token-new'; return { code: 403, body: { code: 'STALE_CSRF', message: 'still stale' } }; };
  await click('Submit approval');
  await sees('still stale');
  assert.equal(state.submissions.length, 2);
  state.reply = () => ({ code: 403, body: { code: 'FORBIDDEN', message: 'Permission denied' } });
  await click('Submit approval');
  await sees('Permission denied');
  assert.equal(state.submissions.length, 3);
});

test('failed session probe offers retry, not a misleading sign-in', async t => {
  const { state, page, url, click, sees } = await startDashboard(t, { auth: true });
  state.sessionFails = true;
  await page.navigate(url);
  await sees('Session unavailable');
  state.sessionFails = false;
  await click('Retry');
  await sees('2 pending');
});

test('failed configuration read can be retried without losing the selected decision reason', async t => {
  const { state, page, url, click, fill, sees } = await startDashboard(t);
  state.configFails = true;
  await page.navigate(url + 'tasks/BETA-42/2');
  await sees('Configuration unavailable');
  await click('Reject');
  await fill('.decision-form textarea', 'Keep my draft');
  state.configFails = false;
  await click('Retry configuration');
  await untilBrowser(page, "document.querySelector('.decision-form input[name=actor]')?.value === 'supervisor@example.test'", 'retry resolved config');
  assert.equal(await page.evaluate("document.querySelector('.decision-form textarea').value"), 'Keep my draft');
});

test('an evidence render exception fails closed and reloads without submitting any decision', async t => {
  const { state, page, url, click, sees } = await startDashboard(t);
  state.malformedTask = true;
  await page.navigate(url + 'tasks/BETA-42/2');
  await sees('Evidence unavailable');
  assert.equal(await page.evaluate(controlsLocked), true);
  assert.equal(state.submissions.length, 0);
  assert.equal(await page.evaluate("Boolean(document.querySelector('.topbar'))"), true);
  state.malformedTask = false;
  await click('Retry page');
  await sees('Pipeline timeline');
  await untilBrowser(page, `!(${controlsLocked})`, 'recovered evidence allows decision');
  assert.equal(state.submissions.length, 0);
});

test('a page render failure can be recovered without automatically sending a decision', async t => {
  const { state, page, click, fill, sees, openTask } = await startDashboard(t);
  await openTask('tasks/BETA-42/2');
  await click('Reject');
  await fill('.decision-form textarea', 'Retain this exact draft');
  state.malformedPage = true;
  await click('Refresh decision');
  await sees('Page unavailable');
  assert.equal(state.submissions.length, 0);
  state.malformedPage = false;
  await click('Retry page');
  await sees('Pipeline timeline');
  assert.equal(await page.evaluate("document.querySelector('.decision-form textarea')?.value"), 'Retain this exact draft');
  assert.equal(state.submissions.length, 0);
});

test('an ambiguous decision response requires loading current state before another submission', async t => {
  const { state, page, click, sees, openTask } = await startDashboard(t);
  await openTask('tasks/BETA-42/2');
  state.reply = () => {
    state.decided.add('BETA-42');
    return { code: 503, body: { message: 'Uncertain outcome' } };
  };
  await click('Submit approval');
  await sees('Uncertain outcome');
  assert.equal(await page.evaluate(controlsLocked), true);
  assert.equal(state.submissions.length, 1);
  await click('Load current state');
  await sees('No pending decision');
  assert.equal(state.submissions.length, 1);
});

test('a successful Task poll before an ambiguous POST failure cannot unlock reconciliation', async t => {
  const { state, page, click, sees, openTask } = await startDashboard(t);
  await openTask('tasks/BETA-42/2');
  const held = Promise.withResolvers();
  state.reply = async () => {
    await held.promise;
    return { code: 503, body: { message: 'Uncertain outcome after earlier poll' } };
  };
  t.after(() => held.resolve());
  await click('Submit approval');
  await sees('Submitting…');
  state.taskMarker = 'Earlier snapshot loaded';
  await click('Refresh decision');
  await sees('Earlier snapshot loaded');
  held.resolve();
  await sees('Uncertain outcome after earlier poll');
  assert.equal(await page.evaluate(controlsLocked), true);
  assert.equal(state.submissions.length, 1);
  state.taskMarker = 'Post-failure snapshot loaded';
  await click('Load current state');
  await sees('Post-failure snapshot loaded');
  await untilBrowser(page, `!(${controlsLocked})`, 'subsequent successful read reconciles');
  assert.equal(state.submissions.length, 1);
});

test('a failed queue read can be retried', async (t) => {
  const { state, page, url, click, sees } = await startDashboard(t);
  state.queueFails = true;
  await page.navigate(url);
  await sees('Dashboard data unavailable');
  state.queueFails = false;
  await click('Retry');
  await sees('2 pending');
});

test('queue and Task detail share one shell and fit both reference viewports', async (t) => {
  const { page, url, sees } = await startDashboard(t);
  const shells = [];
  for (const [width, height] of [[1440, 1000], [390, 844]]) {
    await page.setViewport(width, height);
    for (const [path, ready] of [['', '2 pending'], ['tasks/BETA-42/2', 'Pipeline timeline']]) {
      await page.navigate(url + path);
      await sees(ready);
      assert.equal(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, `/${path} overflows at ${width}px`);
      if (width === 1440) shells.push(await page.evaluate(`document.querySelector('.topbar').outerHTML`));
    }
  }
  assert.equal(shells[0], shells[1]);
});

test('baseline showcase exercises reusable navigation, status labels, tables and modal approval dialog', async (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'dashboard-behavior-fixtures-'));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  buildFixtureDashboard(fixtureRoot);
  const { page, url, fill, sees } = await startDashboard(t, { root: fixtureRoot });
  await page.navigate(`${url}baseline?fixture=baseline`);
  await sees('Dashboard design baseline');

  // Navigation renders multiple items with aria-current on the active item and badge support
  const navItems = await page.evaluate(`[...document.querySelectorAll('.main-nav a')].map((link) => ({
    text: link.textContent.trim(),
    current: link.getAttribute('aria-current'),
  }))`);
  assert.ok(navItems.length >= 2, 'baseline navigation renders multiple items');
  assert.equal(navItems.filter((item) => item.current === 'page').length, 1);

  // All 8 canonical Task statuses from PC Erwin §4.1 are rendered as StatusLabel components
  const renderedStatuses = await page.evaluate(`[...document.querySelectorAll('[data-status-label]')].map((el) => ({
    status: el.getAttribute('data-status-label'),
    tone: el.getAttribute('data-tone'),
  }))`);
  const byStatus = new Map(renderedStatuses.map((item) => [item.status, item.tone]));
  for (const [status, tone] of [
    ['Ready', 'neutral'],
    ['In Progress', 'accent'],
    ['Awaiting Human', 'warning'],
    ['Waiting', 'warning'],
    ['Blocked', 'danger'],
    ['Failed', 'danger'],
    ['Done', 'success'],
    ['Cancelled', 'neutral'],
  ]) {
    assert.equal(byStatus.get(status), tone, `StatusLabel for ${status} uses ${tone} tone`);
  }

  // DataTable renders populated rows (with highlighted row) and an empty state
  const tableRows = await page.evaluate(`document.querySelectorAll('.data-table tbody tr').length`);
  assert.ok(tableRows >= 2, 'DataTable renders synthetic rows');
  assert.equal(await page.evaluate(`Boolean(document.querySelector('.data-table tbody tr.is-highlighted'))`), true);
  await sees('No matching rows');

  // Modal ApprovalDialog moves focus inside on open, traps Tab/Shift+Tab, validates rejection, and restores focus on close
  await page.evaluate(`(() => {
    const trigger = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Open approval dialog');
    trigger.focus();
    trigger.click();
  })()`);
  await untilBrowser(page, `Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))`, 'modal approval dialog');
  assert.equal(
    await page.evaluate(`Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement))`),
    true,
    'opening ApprovalDialog moves keyboard focus inside the dialog',
  );
  await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))`);
  assert.equal(
    await page.evaluate(`Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement))`),
    true,
    'Shift+Tab from first control stays trapped inside ApprovalDialog',
  );
  await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))`);
  assert.equal(
    await page.evaluate(`Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement))`),
    true,
    'Tab from last control wraps inside ApprovalDialog',
  );
  await page.evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const reject = [...dialog.querySelectorAll('label')].find((el) => el.textContent.trim() === 'Reject');
    reject?.click();
  })()`);
  await fill('[role="dialog"] textarea', '   ');
  await page.evaluate(`document.querySelector('[role="dialog"] button[type="submit"]').click()`);
  await sees('A rejection reason is required.');

  await fill('[role="dialog"] textarea', 'Needs a tighter rollback check');
  await page.evaluate(`document.querySelector('[role="dialog"] button[type="submit"]').click()`);
  await sees('Decision recorded by supervisor@example.test.');

  await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await untilBrowser(page, `!document.querySelector('[role="dialog"]')`, 'closed modal approval dialog');
  assert.equal(
    await page.evaluate(`document.activeElement?.textContent?.trim()`),
    'Open approval dialog',
    'closing ApprovalDialog restores focus to the trigger button',
  );

  // Mobile viewport (390x844) does not overflow horizontally even with DataTable
  await page.setViewport(390, 844);
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, 'baseline showcase overflows at 390px');
});

test('SPA route resets scroll before the asynchronously loaded Task heading and then focuses it', async (t) => {
  const { state, page, url, sees } = await startDashboard(t);
  await page.setViewport(700, 250);
  await page.navigate(url);
  await sees('2 pending');
  state.taskDelayMs = 700;
  await page.evaluate(`(() => {
    const link = document.querySelector('.queue-card a');
    link.focus();
    window.scrollTo(0, 300);
  })()`);
  assert.ok(await page.evaluate('window.scrollY > 0'), 'queue should begin scrolled');
  await page.evaluate(`document.querySelector('.queue-card a').click()`);
  await untilBrowser(page, `location.pathname.includes('/dashboard/tasks/') && !document.querySelector('main h1')`, 'Task loading before heading');
  assert.equal(await page.evaluate('window.scrollY'), 0, 'scroll resets during loading');
  await untilBrowser(page, `document.querySelector('main h1') && document.activeElement === document.querySelector('main h1')`, 'asynchronous Task heading focused');
});

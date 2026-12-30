import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { fixtureQueue, fixtureTaskDetail } from '../dist/dashboard-ui-contract.js';
import { fixtureAgentsSettings } from '../dist/dashboard-agents-contract.js';
import { fixtureProjectHealth, ACTIVE_WIP_STATUSES } from '../dist/dashboard-health-contract.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

const actor = `${'long-verified-identity-'.repeat(6)}@example.test`;

test('verified operator identity, authorized Project controls and inline refresh failures', async (t) => {
  const app = Fastify();
  let failureCode = 0;
  const submissions = [];
  const requested = [];
  const agentRequests = [];
  const agentSettings = fixtureAgentsSettings('settings');
  app.get('/api/auth/session', async () => ({ kind: 'user', sessionId: 'test', csrfToken: 'test-csrf',
    user: { userId: '1', email: actor, displayName: actor, globalRole: null, projectRoles: { ALPHA: 'operator' } } }));
  app.get('/api/dashboard/config', async () => ({ supervisor: 'unverified@example.test', decisionToken: null }));
  app.get('/api/dashboard/queue', async (request, reply) => {
    requested.push(request.query.project ?? '');
    if (failureCode) return reply.code(failureCode).send({ message: 'Fixture refresh failed' });
    return { ...fixtureQueue('queue', 'ALPHA'), projects: ['ALPHA'] };
  });
  app.get('/subscription-accounts', async () => ({ accounts: agentSettings.accounts }));
  app.get('/agent-assignment-decision-table', async () => agentSettings.decisionTable);
  app.get('/agent-assignment-models', async () => ({ models: agentSettings.models }));
  app.get('/agent-assignments/effective', async (request) => { agentRequests.push(request.query.projectKey); return { ...agentSettings.effective, projectKey: request.query.projectKey }; });
  app.get('/agent-assignment-changes', async () => ({ changes: agentSettings.changes }));
  app.get('/api/dashboard/tasks/:jiraKey/:run', async (request) => fixtureTaskDetail(request.params.jiraKey, Number(request.params.run)));
  app.post('/api/dashboard/decisions', async (request) => { submissions.push(request.body); return { status: 'accepted' }; });
  await registerDashboardStatic(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const page = await launchChromePage();
  t.after(() => page.close());
  const base = `http://127.0.0.1:${app.server.address().port}/dashboard/`;
  await page.setViewport(390, 844);
  await page.navigate(base + '?project=FORGED');
  await untilBrowser(page, 'document.body.innerText.includes("1 pending")', 'queue ready');
  assert.equal(await page.evaluate('Array.from(document.querySelectorAll(".project-filter button")).some(x=>x.innerText==="FORGED")'), false);
  assert.equal(requested.includes('FORGED'), false);
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  await page.evaluate(`document.querySelector('.project-filter button').focus()`);
  if (page.pressEnter) await page.pressEnter(); else await page.evaluate('document.activeElement.click()');
  await untilBrowser(page, '!window.location.search.includes("project=")', 'All Project control keyboard activation');
  await untilBrowser(page, 'document.body.innerText.includes("1 pending")', 'queue ready after scope change');
  failureCode = 503;
  await page.evaluate(`Array.from(document.querySelectorAll('button')).find(x=>x.getAttribute('aria-label')==='Refresh decisions').click()`);
  await untilBrowser(page, 'document.body.innerText.includes("Fixture refresh failed")', 'inline refresh error');
  assert.equal(await page.evaluate(`document.body.innerText.includes('ALPHA-101')`), true);
  failureCode = 403;
  await page.evaluate(`Array.from(document.querySelectorAll('button')).find(x=>x.getAttribute('aria-label')==='Refresh decisions').click()`);
  await untilBrowser(page, 'document.body.innerText.includes(\"Fixture refresh failed\") && !document.body.innerText.includes(\"ALPHA-101\")', 'permission revocation discards prior snapshot');
  failureCode = 0;
  await page.navigate(base + 'tasks/ALPHA-101/1');
  await untilBrowser(page, `document.querySelector('input[name="actor"]')?.value === ${JSON.stringify(actor)}`, 'verified actor');
  assert.equal(await page.evaluate(`document.querySelector('input[name="actor"]').readOnly`), true);
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  await page.evaluate(`Array.from(document.querySelectorAll('button')).find(x=>x.innerText.includes('Submit approval')).click()`);
  await untilBrowser(page, 'document.body.innerText.includes("Decision recorded")', 'decision completion');
  assert.equal(submissions[0].actor, actor);
  await page.navigate(base + 'settings/agents?project=FORGED');
  await untilBrowser(page, `document.querySelector('input[name="operatorActor"]')?.value === ${JSON.stringify(actor)}`, 'verified Agents operator');
  assert.equal(await page.evaluate(`document.querySelector('input[name="operatorActor"]').readOnly`), true);
  assert.deepEqual(await page.evaluate(`Array.from(document.querySelectorAll('#agents-project-input option:not([disabled])')).map(o => o.value)`), ['ALPHA']);
  assert.deepEqual(agentRequests, ['ALPHA']);
});

test('Active WIP shortcut selects only latest active runs instead of all deliveries', async (t) => {
  const app = Fastify();
  const payload = fixtureProjectHealth('health');
  const active = payload.deliveryOutcomes.find(row => row.jiraKey === 'BETA-42');
  const completed = payload.deliveryOutcomes.find(row => row.jiraKey === 'BETA-39');
  payload.deliveryOutcomes.push({ ...active, run: 1 }, { ...completed, run: 2, status: 'Done' });
  completed.status = 'In Progress';
  app.get('/api/dashboard/health', async () => payload);
  await registerDashboardStatic(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const page = await launchChromePage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  await page.navigate(`http://127.0.0.1:${app.server.address().port}/dashboard/health`);
  await untilBrowser(page, 'document.body.innerText.toLowerCase().includes("active wip")', 'health loaded');
  await page.evaluate(`Array.from(document.querySelectorAll('button')).find(x=>x.textContent.includes('Active WIP')).click()`);
  await untilBrowser(page, `Array.from(document.querySelectorAll('[aria-selected="true"]')).some(x=>x.textContent.includes('Active WIP'))`, 'WIP tab selected');
  const latest = new Map();
  for (const row of payload.deliveryOutcomes) if (!latest.has(row.jiraKey) || latest.get(row.jiraKey).run < row.run) latest.set(row.jiraKey, row);
  const expected = Array.from(latest.values()).filter(row => ACTIVE_WIP_STATUSES.includes(row.status));
  assert.equal(await page.evaluate(`document.querySelectorAll('table[aria-label="Delivery outcomes and Runs"] tbody tr').length`), expected.length);
});


for (const [globalAdmin, projectRole] of [[true, 'admin'], [false, 'admin'], [false, 'owner'], [false, 'operator'], [false, 'viewer']]) {
  const projectAdmin = projectRole === 'admin' || projectRole === 'owner';
  test(`retained emergency status permits only an authorized Emergency Stop during transient refresh failure (${globalAdmin ? 'global admin' : `project ${projectRole}`})`, async (t) => {
    const app = Fastify();
    let failure = 0;
    let stopFailure = false;
    const actions = [];
    app.get('/api/auth/session', async () => ({ kind: 'user', sessionId: 'test', csrfToken: 'test-csrf', isFresh: true,
      user: { userId: '1', email: actor, displayName: actor, globalRole: globalAdmin ? 'admin' : null, projectRoles: { ALPHA: projectRole } } }));
    app.get('/api/dashboard/config', async () => ({ supervisor: 'unverified@example.test', decisionToken: null }));
    app.get('/api/emergency-controls/status', async (_request, reply) => failure ? reply.code(failure).send({ message: `Fixture status failed ${failure}` }) : ({
      globalHold: null, projectHolds: [],
      effectiveProjects: ['ALPHA', 'BETA'].map(projectKey => ({ projectKey, displayState: 'normal', projectHold: null, overriddenByGlobal: false })),
      pausedRuns: [], queuedTasks: [{ jiraKey: 'ALPHA-11', run: 1, projectKey: 'ALPHA', priority: 'P1', source: 'jira-webhook', status: 'queued', enqueuedAt: '2026-12-29T10:00:00Z' }], recentEvents: [],
    }));
    app.post('/api/emergency-controls/emergency-stop', async (request, reply) => { if (stopFailure) return reply.code(403).send({ message: 'Stop authorization revoked' }); actions.push({ body: request.body, csrf: request.headers['x-csrf-token'] }); return { status: 'emergency-stop-requested' }; });
    await registerDashboardStatic(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => app.close());
    const page = await launchChromePage(); t.after(() => page.close()); await page.setViewport(1440, 1000);
    const base = `http://127.0.0.1:${app.server.address().port}/dashboard/controls`;
    const clickRefresh = async () => {
      await untilBrowser(page, `Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Refresh status'&&!b.disabled)`, 'refresh enabled');
      await page.evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Refresh status').click()`);
    };
    const buttons = (scope, label) => `Array.from(document.querySelectorAll(${JSON.stringify(scope + ' button')})).find(b=>b.textContent.trim()===${JSON.stringify(label)})`;
    await page.navigate(base);
    await untilBrowser(page, 'document.body.innerText.includes("Global Scope")', 'status loaded');
    failure = 503; await clickRefresh();
    await untilBrowser(page, 'document.body.innerText.includes("Fixture status failed")', 'retained status error');
    const global = 'section[aria-label="Global emergency controls"]';
    const alpha = 'section[aria-label="Project scoped controls"] tbody tr:first-child';
    const beta = 'section[aria-label="Project scoped controls"] tbody tr:nth-child(2)';
    assert.equal(await page.evaluate(`${buttons(global, 'Emergency Stop (Global)')}.disabled`), !globalAdmin);
    assert.equal(await page.evaluate(`${buttons(alpha, 'Emergency Stop')}.disabled`), !projectAdmin);
    assert.equal(await page.evaluate(`${buttons(beta, 'Emergency Stop')}.disabled`), !globalAdmin);
    for (const [scope, label] of [[global, 'Pause Intake (Global)'], [global, 'Emergency Pause (Global)'], [global, 'Resume (Global)'], [alpha, 'Pause Intake'], [alpha, 'Emergency Pause'], [alpha, 'Resume'], ['section[aria-label="Queued intake during holds"]', 'Admit next batch (3)']]) {
      assert.equal(await page.evaluate(`${buttons(scope, label)}.disabled`), true, label);
    }
    if (!projectAdmin) {
      assert.equal(actions.length, 0);
      return;
    }
    const scope = globalAdmin ? 'global' : 'project'; const key = globalAdmin ? 'global' : 'ALPHA';
    await page.evaluate(`${buttons(globalAdmin ? global : alpha, globalAdmin ? 'Emergency Stop (Global)' : 'Emergency Stop')}.click()`);
    await untilBrowser(page, '!!document.querySelector("[role=dialog]")', 'stop confirmation');
    assert.equal(await page.evaluate('document.querySelector("[role=dialog] input").readOnly'), true);
    await page.evaluate('document.querySelectorAll("[role=dialog] input")[1].focus()');
    await page.insertText(`emergency-stop:${key}`);
    await page.evaluate('document.querySelector("[role=dialog] button[type=submit]").click()');
    await untilBrowser(page, 'document.body.innerText.includes("Emergency Stop applied")', 'stop response');
    assert.deepEqual(actions, [{ body: { scope, ...(globalAdmin ? {} : { projectKey: key }), actor, confirmation: `emergency-stop:${key}` }, csrf: 'test-csrf' }]);
    failure = 404; await clickRefresh();
    await untilBrowser(page, 'document.body.innerText.includes("Fixture status failed 404")', 'non-transient failure locks global stop');
    assert.equal(await page.evaluate(`${buttons(alpha, 'Emergency Stop')}.disabled`), true);
    failure = 503; await clickRefresh();
    await untilBrowser(page, `!${buttons(alpha, 'Emergency Stop')}.disabled`, 'transient failure enables verified scope');
    stopFailure = true;
    await page.evaluate(`${buttons(alpha, 'Emergency Stop')}.click()`);
    await untilBrowser(page, '!!document.querySelector("[role=dialog]")', 'second confirmation');
    await page.evaluate('document.querySelectorAll("[role=dialog] input")[1].focus()');
    await page.insertText('emergency-stop:ALPHA');
    await page.evaluate('document.querySelector("[role=dialog] button[type=submit]").click()');
    await untilBrowser(page, 'document.body.innerText.includes("Could not load emergency controls") && document.body.innerText.includes("Stop authorization revoked")', 'mutation denial clears snapshot');
    assert.equal(actions.length, 1);
    failure = 0; await page.navigate(base);
    await untilBrowser(page, 'document.body.innerText.includes("Global Scope")', 'status reloaded');
    failure = 403; await clickRefresh();
    await untilBrowser(page, 'document.body.innerText.includes("Could not load emergency controls")', 'permission denied evicts snapshot');
    assert.equal(await page.evaluate(`!!document.querySelector(${JSON.stringify(global)})`), false);
    failure = 401; await page.navigate(base);
    await untilBrowser(page, 'document.body.innerText.includes("Could not load emergency controls")', 'initial missing auth');
    assert.equal(await page.evaluate(`!!document.querySelector(${JSON.stringify(global)})`), false);
    failure = 503; await page.navigate(`${base}?project=ALPHA`);
    await untilBrowser(page, 'document.body.innerText.includes("Could not load emergency controls")', 'new scope without snapshot');
    assert.equal(await page.evaluate(`!!document.querySelector(${JSON.stringify(global)})`), false);
  });
}

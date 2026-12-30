import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { fixtureAgentsSettings } from '../dist/dashboard-agents-contract.js';
import { fixtureQueue } from '../dist/dashboard-ui-contract.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

async function startAgentsDashboard(t) {
  const initial = fixtureAgentsSettings('settings');
  const state = {
    accounts: structuredClone(initial.accounts),
    decisionTable: structuredClone(initial.decisionTable),
    models: structuredClone(initial.models),
    effective: structuredClone(initial.effective),
    changes: structuredClone(initial.changes),
    failReads: false,
    failEffectiveProject: null,
    holdEffectiveProject: null,
    staleTestConflict: false,
    holdNextPreview: false,
    heldPreviews: [],
    connectedPayloads: [],
    testedIds: [],
    disconnectedPayloads: [],
    previewPayloads: [],
    createdChanges: [],
  };

  const app = Fastify();
  app.get('/api/dashboard/config', async () => ({ supervisor: 'supervisor@example.test', decisionToken: 'test-token' }));
  app.get('/api/dashboard/queue', async () => fixtureQueue('queue'));

  app.get('/subscription-accounts', async (_request, reply) => {
    if (state.failReads) return reply.code(500).send({ message: 'Subscription accounts unavailable' });
    return { accounts: state.accounts };
  });

  app.post('/subscription-accounts', async (request, reply) => {
    const body = request.body;
    state.connectedPayloads.push(body);
    const created = {
      ...structuredClone(initial.accounts[0]),
      accountId: '44444444-4444-4444-8444-444444444444',
      provider: body.provider,
      accountAlias: body.accountAlias,
      connectionState: 'available',
      billing: body.billing,
      disconnectedAt: null,
      disconnectActor: null,
      disconnectReason: null,
      runReferences: [],
    };
    state.accounts = [created, ...state.accounts];
    return reply.code(201).send(created);
  });

  app.post('/subscription-accounts/:accountId/test', async (request, reply) => {
    state.testedIds.push(request.params.accountId);
    if (state.staleTestConflict) {
      return reply.code(409).send({ message: 'Disconnected accounts must be reconnected before testing' });
    }
    const account = state.accounts.find((item) => item.accountId === request.params.accountId);
    if (!account) return reply.code(404).send({ message: 'Subscription account not found' });
    account.validation.validatedAt = '2026-12-16T12:00:00.000Z';
    return account;
  });

  app.post('/subscription-accounts/:accountId/disconnect', async (request, reply) => {
    state.disconnectedPayloads.push({ accountId: request.params.accountId, body: request.body });
    const account = state.accounts.find((item) => item.accountId === request.params.accountId);
    if (!account) return reply.code(404).send({ message: 'Subscription account not found' });
    account.connectionState = 'disconnected';
    account.disconnectedAt = '2026-12-16T12:00:00.000Z';
    account.disconnectActor = request.body.actor;
    return account;
  });

  app.get('/agent-assignment-decision-table', async (_request, reply) => {
    if (state.failReads) return reply.code(500).send({ message: 'Decision table unavailable' });
    return state.decisionTable;
  });

  app.get('/agent-assignment-models', async (_request, reply) => {
    if (state.failReads) return reply.code(500).send({ message: 'Model catalog unavailable' });
    return { models: state.models };
  });

  app.get('/agent-assignments/effective', async (request, reply) => {
    const project = request.query.projectKey ?? null;
    if (state.holdEffectiveProject?.key === project) await state.holdEffectiveProject.promise;
    if (state.failEffectiveProject && state.failEffectiveProject === project) return reply.code(503).send({ message: 'Effective assignments temporarily unavailable' });
    if (state.failReads) return reply.code(500).send({ message: 'Effective assignments unavailable' });
    return { ...state.effective, projectKey: request.query.projectKey ?? null };
  });

  const reviewConsent = (active) => ({
    projectKey: 'PILOT',
    policyMissing: false,
    reviewer: active
      ? { status: 'selected', agent: 'claude-code', model: 'Opus', separation: 'different-model' }
      : { status: 'held', reason: 'no-second-provider', continueAvailable: true },
    activeConsent: active,
    history: active ? [active] : [],
    holds: active ? [] : [{ jiraKey: 'PILOT-7', run: 1, stage: 'intake', reason: 'no-second-provider', heldAt: '2026-12-16T12:00:00.000Z' }],
  });
  const consent = {
    consentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', kind: 'standing', status: 'active',
    grantedBy: 'supervisor@example.test', grantedAt: '2026-12-16T12:00:00.000Z', endedBy: null, endedAt: null, endReason: null,
  };
  app.get('/agent-assignments/review-consent/:projectKey', async () => reviewConsent(null));
  app.post('/agent-assignments/review-consent/:projectKey', async () => reviewConsent(consent));
  app.delete('/agent-assignments/review-consent/:projectKey', async () => reviewConsent(null));

  app.post('/agent-assignments/preview', async (request) => {
    const body = request.body;
    state.previewPayloads.push(body);
    if (state.holdNextPreview) {
      state.holdNextPreview = false;
      await new Promise((resolve) => {
        state.heldPreviews.push(resolve);
      });
    }
    const defaults = {
      planner: { role: 'planner', agent: 'claude-code', model: 'Opus', accountAlias: 'claude-primary@example.test', modelProvider: 'anthropic', source: 'default', sourceVersionId: null },
      implementer: { role: 'implementer', agent: 'claude-code', model: 'Sonnet', accountAlias: 'claude-primary@example.test', modelProvider: 'anthropic', source: 'default', sourceVersionId: null },
      reviewer: { role: 'reviewer', agent: 'codex', model: 'gpt-5.1-codex', accountAlias: 'codex-reviewer@example.test', modelProvider: 'openai', source: 'default', sourceVersionId: null },
    };
    const assignments = structuredClone(defaults);
    for (const role of ['planner', 'implementer', 'reviewer']) {
      const override = body.overrides?.[role];
      if (override) {
        const provider = override.agent === 'codex' ? 'openai' : 'anthropic';
        assignments[role] = {
          role,
          agent: override.agent,
          model: override.model,
          accountAlias: override.accountAlias,
          modelProvider: provider,
          source: 'project',
          sourceVersionId: 'preview',
        };
      }
    }
    const issues = [];
    const actualImplementerProvider = (body.implementerActualProvider ?? assignments.implementer.modelProvider).toLowerCase();
    if (actualImplementerProvider === assignments.reviewer.modelProvider.toLowerCase()) {
      issues.push({
        code: 'reviewer-provider-not-independent',
        role: 'reviewer',
        detail: `Reviewer provider '${assignments.reviewer.modelProvider}' matches the actual Implementer provider '${actualImplementerProvider}'.`,
      });
    }
    return {
      projectKey: body.projectKey ?? null,
      assignments,
      validation: { status: issues.length ? 'invalid' : 'valid', issues },
    };
  });

  app.get('/agent-assignment-changes', async (_request, reply) => {
    if (state.failReads) return reply.code(500).send({ message: 'Changes unavailable' });
    return { changes: state.changes };
  });

  app.post('/agent-assignment-changes', async (request, reply) => {
    const body = request.body;
    state.createdChanges.push(body);
    const created = {
      versionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      scopeType: body.scopeType,
      projectKey: body.projectKey ?? null,
      status: 'pending-approval',
      assignments: body.assignments,
      projectPolicy: body.project ?? null,
      pullRequest: body.pullRequest,
      summary: body.summary ?? '',
      createdBy: body.actor,
      createdAt: '2026-12-16T12:00:00.000Z',
      approval: null,
      activatedAt: null,
      activatedBy: null,
      supersededAt: null,
      approvalMarker: 'agent-assignment-sha256:abcdef123456',
      approvalArtifact: {
        path: '.pc-erwin/agent-assignments/cccccccc-cccc-4ccc-8ccc-cccccccccccc.json',
        content: '{}',
        approvalMarker: 'agent-assignment-sha256:abcdef123456',
      },
    };
    state.changes = [created, ...state.changes];
    return reply.code(201).send(created);
  });

  await registerDashboardStatic(app);
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const page = await launchChromePage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  const baseUrl = `http://127.0.0.1:${app.server.address().port}/dashboard/`;

  const sees = (text) => untilBrowser(page, `document.body.innerText.includes(${JSON.stringify(text)})`, JSON.stringify(text));
  const click = async (label) => {
    const clicked = await page.evaluate(`(() => {
      const target = [...document.querySelectorAll('a, button')].find((el) => el.textContent.trim() === ${JSON.stringify(label)} || el.getAttribute('aria-label') === ${JSON.stringify(label)});
      target?.click();
      return Boolean(target);
    })()`);
    assert.ok(clicked, `expected a "${label}" control`);
  };
  const fill = (selector, value) => page.evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const select = (selector, value) => page.evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  return { state, page, baseUrl, sees, click, fill, select };
}

test('operator navigates to Agents & Subscriptions, connects, tests, and disconnects a subscription', async (t) => {
  const { state, page, baseUrl, sees, click, fill } = await startAgentsDashboard(t);
  await page.navigate(baseUrl);
  await sees('Decisions waiting');
  await click('Agents & Subscriptions');
  await sees('When changes take effect');
  await sees('Disconnecting an account removes PC Erwin access immediately.');
  await sees('apply exclusively to newly started Runs.');

  const activeNav = await page.evaluate(`document.querySelector('.main-nav a[aria-current="page"]')?.textContent.trim()`);
  assert.equal(activeNav, 'Agents & Subscriptions');

  await untilBrowser(page, `document.querySelector('input[name="operatorActor"]')?.value === 'supervisor@example.test'`, 'prefilled supervisor actor');

  // Connect a new subscription account via the slide-over drawer (explicitly confirming subscription terms)
  await click('+ Connect subscription');
  await untilBrowser(page, `Boolean(document.querySelector('[role="dialog"] form[aria-label="Connect subscription account"]'))`, 'connect subscription drawer');
  await fill('input[name="connectAlias"]', 'claude-second@example.test');
  await page.evaluate(`document.querySelector('input[name="connectConfigHome"]')?.focus()`);
  await fill('input[name="connectConfigHome"]', '/tmp/erwin-claude-second');
  assert.equal(
    await page.evaluate(`document.activeElement?.getAttribute('name')`),
    'connectConfigHome',
    'typing into configHome must not steal focus back to Account alias',
  );
  await page.evaluate(`
    [...document.querySelectorAll('form[aria-label="Connect subscription account"] input[type="checkbox"]')][0]?.click()
  `);
  await fill('input[name="automationReference"]', 'Reviewed provider subscription automation terms');
  await click('Connect subscription');
  await sees('Connected claude-second@example.test (claude-code): state is available.');
  assert.equal(state.connectedPayloads.length, 1);
  assert.equal(state.connectedPayloads[0].accountAlias, 'claude-second@example.test');

  // Reopen drawer, opt in to paid API, cancel, and verify consent resets on reopen
  await click('+ Connect subscription');
  await untilBrowser(page, `Boolean(document.querySelector('[role="dialog"]'))`, 'reopened connect drawer');
  assert.equal(
    await page.evaluate(`[...document.querySelectorAll('form[aria-label="Connect subscription account"] input[type="checkbox"]')][0]?.checked`),
    false,
    'consent checkbox resets after connecting an account',
  );
  await page.evaluate(`
    [...document.querySelectorAll('[role="dialog"] button')].find((el) => el.textContent.includes('Paid API billing'))?.click()
  `);
  await page.evaluate(`
    [...document.querySelectorAll('form[aria-label="Connect subscription account"] input[type="checkbox"]')][0]?.click()
  `);
  await click('Cancel');
  await untilBrowser(page, `!document.querySelector('[role="dialog"]')`, 'canceled connect drawer');
  await click('+ Connect subscription');
  await untilBrowser(page, `Boolean(document.querySelector('[role="dialog"]'))`, 'reopened after cancel');
  assert.equal(
    await page.evaluate(`[...document.querySelectorAll('form[aria-label="Connect subscription account"] input[type="checkbox"]')][0]?.checked`),
    false,
    'paid API consent resets after canceling the drawer',
  );
  await click('Close connect subscription drawer');
  await untilBrowser(page, `!document.querySelector('[role="dialog"]')`, 'closed connect drawer');

  // Test the newly connected account (wait for the refreshed accounts table to render the new row)
  await untilBrowser(
    page,
    `[...document.querySelectorAll('button')].some((el) => el.getAttribute('aria-label') === 'Test claude-second@example.test')`,
    'Test claude-second@example.test control',
  );
  await click('Test claude-second@example.test');
  await sees('Tested claude-second@example.test: available');
  assert.equal(state.testedIds.includes('44444444-4444-4444-8444-444444444444'), true);

  // Disconnect the newly connected account (must confirm in dialog)
  await click('Disconnect claude-second@example.test');
  await untilBrowser(page, `Boolean(document.querySelector('[role="dialog"]'))`, 'disconnect confirmation dialog');
  await sees('0 affected pinned Runs');
  assert.equal(state.disconnectedPayloads.length, 0);
  await click('Confirm disconnect');
  await sees('Disconnected claude-second@example.test. Access was removed immediately.');
  assert.equal(state.disconnectedPayloads.length, 1);
  assert.equal(state.disconnectedPayloads[0].body.actor, 'supervisor@example.test');

  // Verify no horizontal overflow on desktop and mobile
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, 'overflows at 1440px');
  await page.setViewport(390, 844);
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, 'overflows at 390px');
});

test('operator previews a project override, rejects a same-provider Reviewer, restores inheritance, and follows the routing PR', async (t) => {
  const { state, page, baseUrl, sees, click, fill, select } = await startAgentsDashboard(t);
  await page.navigate(`${baseUrl}settings/agents`);
  await untilBrowser(page, `document.querySelector('input[name="operatorActor"]')?.value === 'supervisor@example.test'`, 'prefilled actor');

  // Switch to Role assignments tab
  await page.evaluate(`
    [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Role assignments'))?.click()
  `);
  await sees('Effective role assignments (PILOT)');

  // Override Reviewer to same provider (claude-code / anthropic) as Implementer -> must be rejected
  await page.evaluate(`document.querySelector('input[name="override-reviewer"]').click()`);
  await select('select[name="agent-reviewer"]', 'claude-code');
  await click('Preview override');
  await sees('reviewer-provider-not-independent');
  await sees("Reviewer provider 'anthropic' matches the actual Implementer provider 'anthropic'.");
  const submitDisabled = await page.evaluate(`
    [...document.querySelectorAll('button[type="submit"]')].find((b) => b.textContent.trim() === 'Submit routing PR change')?.disabled
  `);
  assert.equal(submitDisabled, true, 'routing PR submit must be disabled while validation is invalid');

  // Restore inheritance for Reviewer -> returns to default codex and valid state
  await click('Restore inheritance for Reviewer');
  await sees('Assignment validation passed');
  assert.equal(
    await page.evaluate(`document.querySelector('select[name="agent-reviewer"]')?.value`),
    'codex',
    'restored Reviewer card displays inherited codex binding',
  );

  // Preview a valid project override on Implementer (Opus)
  await select('select[name="model-implementer"]', 'Opus');
  await click('Preview override');
  await sees('Assignment validation passed');

  // Submit the routing PR change and follow the PR link
  await fill('input[name="pullRequestUrl"]', 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/207');
  await fill('input[name="pullRequestTitle"]', 'Override PILOT implementer to Opus');
  await click('Submit routing PR change');
  await sees('Routing change recorded as pending PR approval');
  await sees('agent-assignment-sha256:abcdef123456');
  await sees('Follow routing PR #207');
  const artifactJson = await page.evaluate(`document.querySelector('pre[aria-label="Routing PR approval artifact JSON"]')?.textContent.trim()`);
  assert.equal(artifactJson, '{}');
  assert.equal(state.createdChanges.length, 1);
  assert.equal(state.createdChanges[0].pullRequest.number, 207);

  const prHref = await page.evaluate(`
    [...document.querySelectorAll('a')].find((a) => a.textContent.includes('Follow routing PR #207'))?.getAttribute('href')
  `);
  assert.equal(prHref, 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/207');

  // Verify the submitted routing PR also appears in Routing PR history with timing copy
  await page.evaluate(`
    [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Routing PR history'))?.click()
  `);
  await sees('Override PILOT implementer to Opus');
  await sees('Takes effect for new Runs after human PR approval and activation');

  // Switch back to Role assignments and restore all inherited roles
  await page.evaluate(`
    [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Role assignments'))?.click()
  `);
  await click('Restore all inherited');
  await untilBrowser(page, `!document.querySelector('button[aria-label^="Restore inheritance"]')`, 'all roles restored to inherited');
});

test('settings screen handles error retry and 409 stale conflict recovery', async (t) => {
  const { state, page, baseUrl, sees, click } = await startAgentsDashboard(t);

  // Error state + Retry
  state.failReads = true;
  await page.navigate(`${baseUrl}settings/agents`);
  await sees('Agents and subscriptions unavailable');
  state.failReads = false;
  await click('Retry');
  await sees('claude-primary@example.test');

  // Stale 409 conflict on Test locks controls until Load current state is clicked
  state.staleTestConflict = true;
  await click('Test claude-primary@example.test');
  await sees('Settings changed in another session');
  await sees('Disconnected accounts must be reconnected before testing');
  assert.equal(await page.evaluate(`document.querySelector('input[name="operatorActor"]').disabled`), true);
  assert.equal(
    await page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '+ Connect subscription')?.disabled`),
    true,
  );

  state.staleTestConflict = false;
  await click('Load current state');
  await untilBrowser(page, `!document.querySelector('input[name="operatorActor"]').disabled`, 'unlocked controls after reload');
});

test('operator continues held work with same-provider review and revokes the consent', async (t) => {
  const { state, page, baseUrl, sees, click } = await startAgentsDashboard(t);
  await page.navigate(`${baseUrl}settings/agents?view=roles`);
  await sees('New work is held');
  await sees('PILOT-7 Run 1');
  state.failReads = true;
  await click('Refresh');
  await sees('Refresh failed');
  await sees('New work is held');
  assert.equal(await page.evaluate(`document.querySelector('[aria-label="Review consent"] button').disabled`), true);
  state.failReads = false;
  await click('Load current state');
  await untilBrowser(page, `document.querySelector('[aria-label="Review consent"] button')?.disabled === false`, 'review consent unlocked after refresh');
  await click('Continue');
  await sees('Same-provider review is active');
  await sees('Granted by supervisor@example.test');
  await click('Revoke consent');
  await sees('New work is held');
});

test('disconnect requires confirmation with current affected pinned Run count and cancellation leaves account intact', async (t) => {
  const { state, page, baseUrl, sees, click } = await startAgentsDashboard(t);
  await page.navigate(`${baseUrl}settings/agents`);
  await untilBrowser(page, `document.querySelector('input[name="operatorActor"]')?.value === 'supervisor@example.test'`, 'prefilled actor');
  await sees('claude-primary@example.test');

  // Simulate new pinned Run references arriving after initial page load (including a second role on BETA-42#2 and a new Run GAMMA-7#1)
  const primary = state.accounts.find((account) => account.accountAlias === 'claude-primary@example.test');
  primary.runReferences.push(
    { jiraKey: 'BETA-42', run: 2, role: 'planner', pinnedAt: '2026-12-16T11:30:00.000Z' },
    { jiraKey: 'GAMMA-7', run: 1, role: 'implementer', pinnedAt: '2026-12-16T11:45:00.000Z' },
  );

  // Clicking Disconnect opens a confirmation dialog showing the current affected pinned Run count (2 distinct Runs)
  await click('Disconnect claude-primary@example.test');
  await untilBrowser(page, `Boolean(document.querySelector('[role="dialog"]'))`, 'disconnect confirmation dialog');
  await sees('2 affected pinned Runs');
  assert.equal(state.disconnectedPayloads.length, 0, 'opening confirmation must not disconnect immediately');

  // Cancelling closes the dialog and leaves the account intact
  await click('Cancel');
  await untilBrowser(page, `!document.querySelector('[role="dialog"]')`, 'closed disconnect dialog after cancel');
  assert.equal(state.disconnectedPayloads.length, 0, 'cancellation must leave account intact');
  assert.equal(primary.connectionState, 'available');

  // Reopening and confirming disconnects the account
  await click('Disconnect claude-primary@example.test');
  await untilBrowser(page, `Boolean(document.querySelector('[role="dialog"]'))`, 'reopened disconnect dialog');
  await sees('2 affected pinned Runs');
  await click('Confirm disconnect');
  await sees('Disconnected claude-primary@example.test. Access was removed immediately.');
  assert.equal(state.disconnectedPayloads.length, 1);
  assert.equal(primary.connectionState, 'disconnected');
});

test('editing a role draft clears obsolete validation success, disables submit, and ignores a late validation response after a newer edit', async (t) => {
  const { state, page, baseUrl, sees, click, select } = await startAgentsDashboard(t);
  await page.navigate(`${baseUrl}settings/agents`);
  await untilBrowser(page, `document.querySelector('input[name="operatorActor"]')?.value === 'supervisor@example.test'`, 'prefilled actor');

  await page.evaluate(`
    [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Role assignments'))?.click()
  `);
  await sees('Assignment validation passed');

  const isSubmitDisabled = () => page.evaluate(`
    [...document.querySelectorAll('button[type="submit"]')].find((b) => b.textContent.trim() === 'Submit routing PR change')?.disabled
  `);
  assert.equal(await isSubmitDisabled(), false, 'submit starts enabled for initially valid loaded assignments');

  // Edit Implementer model -> must immediately clear validation success and disable submission
  await select('select[name="model-implementer"]', 'Sonnet');
  await sees('Preview required before submitting');
  assert.equal(
    await page.evaluate(`document.body.innerText.includes('Assignment validation passed')`),
    false,
    'obsolete validation success must be cleared on draft edit',
  );
  assert.equal(await isSubmitDisabled(), true, 'submit must be disabled until a new preview passes');

  // Start a preview that stays in flight while the operator makes a newer edit
  state.holdNextPreview = true;
  await click('Preview override');
  await untilBrowser(page, `true`, 'yield');
  while (state.heldPreviews.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  // While the first (valid) preview is still in flight, edit Reviewer to an invalid same-provider agent
  await page.evaluate(`document.querySelector('input[name="override-reviewer"]').click()`);
  await select('select[name="agent-reviewer"]', 'claude-code');

  // Now release the late valid response from the older edit
  state.heldPreviews.shift()();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Late response must be ignored: validation success stays cleared, submit stays disabled, and newer draft stays intact
  assert.equal(
    await page.evaluate(`document.body.innerText.includes('Assignment validation passed')`),
    false,
    'late validation response for older edit must not restore validation success',
  );
  assert.equal(await isSubmitDisabled(), true, 'late validation response must not re-enable submit');
  assert.equal(
    await page.evaluate(`document.querySelector('select[name="agent-reviewer"]')?.value`),
    'claude-code',
    'late validation response must not overwrite newer draft edits',
  );

  // Previewing the newer edit reports its actual invalid state
  await click('Preview override');
  await sees('reviewer-provider-not-independent');
  assert.equal(await isSubmitDisabled(), true);

  // Restoring Reviewer inheritance triggers a fresh valid preview and re-enables submit
  await click('Restore inheritance for Reviewer');
  await sees('Assignment validation passed');
  assert.equal(await isSubmitDisabled(), false);
});

test('URL deep link, roving keyboard tabs and associated panel survive history on Agents and subscriptions views', async (t) => {
  const { page, baseUrl } = await startAgentsDashboard(t);
  await page.navigate(`${baseUrl}settings/agents?view=roles`);
  const group = '[role="tablist"][aria-label="Agents and subscriptions views"]';
  const selected = group + ' [aria-selected="true"]';
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-roles')`, 'deep linked selected tab');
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
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-history')`, 'keyboard selected next tab');
  assert.equal(await page.evaluate(`new URLSearchParams(location.search).get('view')`), 'history');
  assert.equal(await page.evaluate(`document.activeElement.id.endsWith('-history')`), true);
  await page.evaluate('history.back()');
  await untilBrowser(page, `document.querySelector(${JSON.stringify(selected)})?.id.endsWith('-roles')`, 'history restored tab');
});

test('returning to a discarded Project snapshot shows Retry on transient failure', async (t) => {
  const { state, page, baseUrl, sees, click, fill } = await startAgentsDashboard(t);
  await page.navigate(`${baseUrl}settings/agents?project=ALPHA`);
  await sees('claude-primary@example.test');
  let releaseBeta;
  state.holdEffectiveProject = {key: 'BETA', promise: new Promise(resolve => { releaseBeta = resolve; })};
  try {
    await fill('#agents-project-input', 'BETA');
    await click('Load');
    await sees('Loading agents and subscriptions');
    assert.equal(await page.evaluate('new URLSearchParams(location.search).get("project")'), 'BETA');
    state.failEffectiveProject = 'ALPHA';
    await page.evaluate('history.back()');
    await sees('Agents and subscriptions unavailable');
    await sees('Effective assignments temporarily unavailable');
    assert.equal(await page.evaluate('new URLSearchParams(location.search).get("project")'), 'ALPHA');
    state.failEffectiveProject = null;
    await click('Retry');
    await sees('claude-primary@example.test');

    // A same-scope transient failure really has a retained snapshot.
    state.failEffectiveProject = 'ALPHA';
    await click('Refresh agents and subscriptions');
    await sees('Refresh failed');
    await sees('claude-primary@example.test');
    state.failEffectiveProject = null;
    await click('Load current state');
    await untilBrowser(page, '!document.body.innerText.includes("Refresh failed")', 'retained snapshot recovered');
  } finally {
    releaseBeta();
  }
});

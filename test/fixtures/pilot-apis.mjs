import assert from 'node:assert/strict';

const scenario = process.env.PILOT_TEST_SCENARIO;
globalThis.fetch = async (url, options) => {
  const { origin, pathname } = new URL(url);
  assert.equal(options.redirect, 'error');

  if (origin === 'https://pilot.atlassian.net') {
    assert.equal(options.headers.Authorization, 'Basic ' + Buffer.from('pilot@example.test:fixture-jira').toString('base64'));
    if (pathname === '/rest/api/3/myself') return Response.json({ accountId: 'fixture' });
    if (pathname === '/rest/api/3/project/PILOT') return Response.json({ key: 'PILOT' });
  }
  assert.equal(origin, 'https://api.github.com');
  assert.equal(options.headers.Authorization, 'Bearer fixture-github');

  const native = scenario === 'native' || scenario === 'queue-not-configured';
  if (pathname === '/graphql') {
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body).variables, { owner: 'example', name: 'pilot', branch: 'main' });
    return Response.json({
      data: { repository: { mergeQueue: scenario === 'classic-queue' ? { id: 'queue' } : null } },
    });
  }
  const repo = '/repos/example/pilot';
  if (pathname === repo) {
    return Response.json({
      default_branch: 'main', visibility: 'public',
      owner: { type: native || scenario === 'classic-queue' ? 'Organization' : 'User', login: 'example' },
      permissions: { push: true },
    });
  }
  if (pathname === repo + '/branches/main') {
    return Response.json({ protected: true, commit: { sha: 'a'.repeat(40) } });
  }
  if (pathname === repo + '/rules/branches/main') {
    if (scenario === 'outage') return new Response(null, { status: 503 });
    return Response.json(native ? [
      ...(scenario === 'native' ? [{ type: 'merge_queue' }] : []),
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: 'test', integration_id: 1 }],
        },
      },
    ] : []);
  }
  if (pathname === repo + '/branches/main/protection/required_status_checks') {
    if (native) return new Response(null, { status: 404 });
    return Response.json({
      strict: scenario !== 'not-strict',
      checks: scenario === 'missing-required-checks' ? [] : [{ context: 'test', app_id: 1 }],
    });
  }
  if (pathname === repo + '/commits/' + 'a'.repeat(40) + '/check-runs') {
    return Response.json({ check_runs: [{
      name: 'test', app: { id: scenario === 'wrong-ci-app' ? 2 : 1 },
      status: 'completed', conclusion: 'success',
    }] });
  }
  if (pathname === repo + '/commits/' + 'a'.repeat(40) + '/statuses') {
    return Response.json([]);
  }
  throw new Error(`Unexpected request: ${origin}${pathname}`);
};

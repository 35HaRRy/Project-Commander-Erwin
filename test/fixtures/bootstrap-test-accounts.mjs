import { execFileSync } from 'node:child_process';
import { testAuthHeaders } from './test-auth.mjs';

const baseUrl = process.env.PC_ERWIN_TEST_API_URL ?? 'http://127.0.0.1:3000';
const fixture = 'test/fixtures/fake-acp-agent.mjs';
const targets = {
  'claude-code': '/tmp/claude-agent-acp',
  codex: '/tmp/codex-acp',
};

function compose(...args) {
  execFileSync('docker', ['compose', ...args], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
}

async function request(path, body) {
  const response = await fetch(baseUrl + path, {
    method: body === undefined ? 'GET' : 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: testAuthHeaders(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(body !== undefined && {
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}

if (process.env.PC_ERWIN_TEST_SKIP_COPY !== '1') {
  for (const target of Object.values(targets)) {
    compose('cp', fixture, `api:${target}`);
    compose('cp', fixture, `worker:${target}`);
  }
}

const existing = await request('/subscription-accounts');
if (existing.status !== 200) throw new Error(`Cannot list subscription accounts: ${existing.status}`);

for (const [provider, command] of Object.entries(targets)) {
  const accountAlias = `test-bootstrap-${provider}@example.test`;
  if (existing.body.accounts?.some((account) => account.provider === provider
    && account.accountAlias === accountAlias
    && account.connectionState === 'available'
    && account.validationStatus === 'available')) {
    continue;
  }
  const created = await request('/subscription-accounts', {
    provider,
    accountAlias,
    actor: 'test-bootstrap@example.test',
    command,
    args: [],
    workspace: '/tmp',
    configHome: `/tmp/erwin-test-bootstrap-${provider}`,
    billing: {
      choice: 'subscription',
      subscriptionAutomation: {
        confirmed: true,
        confirmedAt: '2026-12-15T00:00:00.000Z',
        reference: 'Automated local and CI test fixture setup',
      },
    },
  });
  if (created.status !== 201 || created.body.connectionState !== 'available') {
    throw new Error(`Cannot connect ${provider} test account: ${created.status} ${JSON.stringify(created.body)}`);
  }
}

console.log('Test subscription accounts are connected.');

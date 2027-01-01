import './fixtures/native-transport-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const acpFixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));

async function delivery() {
  return import('../dist/project-delivery.js');
}

function makeRecord(overrides = {}) {
  const projectKey = overrides.projectKey ?? 'ALPHA';
  const repository = overrides.repository ?? 'acme/alpha';
  const workspaceRoot = overrides.workspaceRoot ?? `/var/lib/erwin/workspaces/${projectKey.toLowerCase()}`;
  const credentialNamespace = overrides.credentialNamespace ?? `ns-${projectKey.toLowerCase()}`;
  return {
    projectKey,
    repository,
    status: overrides.status ?? 'ready',
    intakeEnabled: overrides.intakeEnabled ?? true,
    workspaceRoot,
    credentialNamespace,
    onboardingPr: null,
    readiness: { canAcceptWork: true },
    offboarding: overrides.offboarding ?? null,
    settings: {
      repository,
      jira: { baseUrl: `https://${projectKey.toLowerCase()}.atlassian.net`, projectKey },
      confidential: true,
      permittedProviders: ['anthropic', 'openai'],
      budget: { monthlyUsd: 100, perTaskUsd: 10 },
      deploy: { enabled: false, target: null },
      operations: {
        workspaceRoot,
        credentialNamespace,
        ...(overrides.repositoryPath ? { repositoryPath: overrides.repositoryPath } : {}),
        ...(overrides.baseBranch ? { baseBranch: overrides.baseBranch } : {}),
      },
      ...(overrides.settingsOverrides ?? {}),
    },
  };
}

test('assertExclusiveProjectOwnership accepts uniquely owned ready project and rejects shared ownership or mismatches', async () => {
  const { assertExclusiveProjectOwnership, ProjectIsolationError } = await delivery();
  const alpha = makeRecord({ projectKey: 'ALPHA', repository: 'acme/alpha' });
  const beta = makeRecord({ projectKey: 'BETA', repository: 'acme/beta' });

  const resolved = assertExclusiveProjectOwnership([alpha, beta], 'ALPHA', 'acme/alpha');
  assert.equal(resolved.projectKey, 'ALPHA');
  assert.equal(resolved.repository, 'acme/alpha');

  // Repository mismatch fails closed
  assert.throws(
    () => assertExclusiveProjectOwnership([alpha, beta], 'ALPHA', 'acme/beta'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectRepositoryMismatch',
  );

  // Shared repository ownership (case-insensitive) fails closed
  const sharedBeta = makeRecord({ projectKey: 'BETA', repository: 'ACME/Alpha' });
  assert.throws(
    () => assertExclusiveProjectOwnership([alpha, sharedBeta], 'ALPHA'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectRepositoryOwnershipAmbiguous',
  );

  // Overlapping workspaceRoot fails closed
  const nestedBeta = makeRecord({
    projectKey: 'BETA',
    repository: 'acme/beta',
    workspaceRoot: '/var/lib/erwin/workspaces/alpha/nested',
  });
  assert.throws(
    () => assertExclusiveProjectOwnership([alpha, nestedBeta], 'ALPHA'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectWorkspaceOverlap',
  );

  // Shared credentialNamespace fails closed
  const sharedCredBeta = makeRecord({
    projectKey: 'BETA',
    repository: 'acme/beta',
    credentialNamespace: alpha.credentialNamespace,
  });
  assert.throws(
    () => assertExclusiveProjectOwnership([alpha, sharedCredBeta], 'ALPHA'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectCredentialNamespaceConflict',
  );

  // Unregistered project when managed projects exist fails closed
  assert.throws(
    () => assertExclusiveProjectOwnership([alpha, beta], 'GAMMA'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectNotRegistered',
  );

  // Retired project fails closed
  const retired = makeRecord({ projectKey: 'OLD', repository: 'acme/old', status: 'retired', intakeEnabled: false });
  assert.throws(
    () => assertExclusiveProjectOwnership([alpha, retired], 'OLD'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectNotDeliverable',
  );
});

test('assertPullRequestRepositoryMatch rejects PR URLs pointing to another repository', async () => {
  const { assertPullRequestRepositoryMatch, ProjectIsolationError } = await delivery();

  assert.doesNotThrow(() => assertPullRequestRepositoryMatch('acme/alpha', 'https://github.com/acme/alpha/pull/12'));
  assert.doesNotThrow(() => assertPullRequestRepositoryMatch('acme/alpha', 'http://127.0.0.1:8080/repos/acme/alpha/pulls/12'));

  assert.throws(
    () => assertPullRequestRepositoryMatch('acme/alpha', 'https://github.com/acme/beta/pull/12'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectPullRequestRepositoryMismatch',
  );
  assert.throws(
    () => assertPullRequestRepositoryMatch('acme/alpha', 'http://127.0.0.1:8080/repos/acme/beta/pulls/12'),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectPullRequestRepositoryMismatch',
  );
});

test('assertGitRemoteRepositoryMatch rejects git remotes pointing to a swapped repository', async () => {
  const { assertGitRemoteRepositoryMatch, ProjectIsolationError } = await delivery();
  const root = mkdtempSync(join(tmpdir(), 'erwin-remote-check-'));
  try {
    const repoDir = join(root, 'repo');
    execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/alpha.git'], { stdio: 'ignore' });

    await assert.doesNotReject(() => assertGitRemoteRepositoryMatch({
      repositoryPath: repoDir,
      remote: 'origin',
      expectedRepository: 'acme/alpha',
    }));

    await assert.rejects(
      () => assertGitRemoteRepositoryMatch({
        repositoryPath: repoDir,
        remote: 'origin',
        expectedRepository: 'acme/beta',
      }),
      (error) => error instanceof ProjectIsolationError && error.code === 'ProjectGitRemoteMismatch',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveScopedGitHubToken issues namespace-scoped tokens and fails closed on missing or mismatched scope', async () => {
  const { resolveScopedGitHubToken, ProjectIsolationError } = await delivery();
  const scope = {
    projectKey: 'ALPHA',
    repository: 'acme/alpha',
    workspaceRoot: '/var/lib/erwin/workspaces/alpha',
    credentialNamespace: 'ns-alpha',
  };

  const seenRequests = [];
  const token = await resolveScopedGitHubToken({
    scope,
    operation: 'write',
    credentialBroker: async (request) => {
      seenRequests.push(request);
      return {
        env: { GH_TOKEN: 'ghs_alpha_scoped_token' },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        scopes: ['github:write'],
        credentialNamespace: 'ns-alpha',
        projectKey: 'ALPHA',
        repository: 'acme/alpha',
      };
    },
  });
  assert.equal(token, 'ghs_alpha_scoped_token');
  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].credentialNamespace, 'ns-alpha');
  assert.equal(seenRequests[0].projectKey, 'ALPHA');
  assert.equal(seenRequests[0].repository, 'acme/alpha');

  // Broker omitting project scope bindings fails closed
  await assert.rejects(
    () => resolveScopedGitHubToken({
      scope,
      operation: 'write',
      credentialBroker: async () => ({
        env: { GH_TOKEN: 'ghs_unbound_token' },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        scopes: ['github:write'],
      }),
    }),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectCredentialScopeMismatch',
  );

  // Broker returning token for wrong namespace fails closed
  await assert.rejects(
    () => resolveScopedGitHubToken({
      scope,
      operation: 'write',
      credentialBroker: async () => ({
        env: { GH_TOKEN: 'ghs_beta_token' },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        scopes: ['github:write'],
        credentialNamespace: 'ns-beta',
        repository: 'acme/alpha',
      }),
    }),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectCredentialScopeMismatch',
  );

  // No broker and no namespace-scoped env token fails closed (never falls back to global GH_TOKEN)
  await assert.rejects(
    () => resolveScopedGitHubToken({
      scope,
      operation: 'write',
      env: { GH_TOKEN: 'shared_global_token' },
    }),
    (error) => error instanceof ProjectIsolationError && error.code === 'ProjectCredentialScopeMissing',
  );

  // Namespace-scoped env token works
  const envToken = await resolveScopedGitHubToken({
    scope,
    operation: 'write',
    env: { PC_ERWIN_GITHUB_TOKEN_NS_ALPHA: 'ghs_env_alpha_token' },
  });
  assert.equal(envToken, 'ghs_env_alpha_token');
});

function createRepoWithBareRemote(root, name) {
  const remoteDir = join(root, `${name}-remote.git`);
  const repoDir = join(root, `${name}-repo`);
  execFileSync('git', ['init', '--bare', '-q', remoteDir]);
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'PC Erwin Test']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'erwin@example.test']);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  mkdirSync(join(repoDir, 'test'), { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name, dependencies: {} }, null, 2) + '\n');
  writeFileSync(join(repoDir, 'src/feature.js'), `export function feature() { return '${name}:before'; }\n`);
  writeFileSync(join(repoDir, 'test/feature.test.js'), '// placeholder\n');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', `initial ${name}`]);
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', remoteDir]);
  execFileSync('git', ['-C', repoDir, 'push', '-q', '-u', 'origin', 'main']);
  return { remoteDir, repoDir };
}

function makePlanRecord(jiraKey) {
  return {
    jiraKey,
    run: 1,
    workflowId: `lead/${jiraKey}/1`,
    executionId: crypto.randomUUID(),
    plannerAgent: 'claude-code',
    plannerMode: 'simulated',
    planSha256: 'a'.repeat(64),
    plan: {
      specification: `# Plan for ${jiraKey}\n\n## Goal\n\nDeliver isolated change.\n\n## Scope\n\nSmall.\n\n## Verification\n\nTests pass.`,
      acceptanceCriteria: ['The isolated feature returns after'],
      subtasks: [{ id: 'implement', files: ['src/feature.js', 'test/feature.test.js'] }],
      intendedFiles: ['src/feature.js', 'test/feature.test.js'],
    },
    appliedStandards: {
      requiredSpecificationSections: ['Goal', 'Scope', 'Verification'],
      plannerInstructions: ['Use TDD'],
    },
    clarity: { status: 'complete', action: null, answer: null },
    writeScope: [],
    createdAt: new Date().toISOString(),
  };
}

function startScopedGitHubServer(expectedTokens) {
  const requests = [];
  const prsByRepo = new Map();
  let nextPrNumber = 10;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const auth = req.headers.authorization ?? '';
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({ method: req.method, path: url.pathname, auth, body: rawBody });

      const respond = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      const orgMatch = /^\/orgs\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && orgMatch) {
        respond(200, { login: orgMatch[1], plan: { name: 'enterprise' } });
        return;
      }

      const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
      if (repoMatch) {
        const repo = `${repoMatch[1]}/${repoMatch[2]}`;
        const sub = repoMatch[3] ?? '';
        const expectedAuth = `Bearer ${expectedTokens[repo]}`;
        if (!expectedTokens[repo] || auth !== expectedAuth) {
          respond(403, { message: `Forbidden token for ${repo}` });
          return;
        }
        const list = prsByRepo.get(repo) ?? [];
        prsByRepo.set(repo, list);

        if (req.method === 'GET' && sub === '') {
          respond(200, {
            full_name: repo,
            default_branch: 'main',
            owner: { type: 'Organization' },
            private: false,
            visibility: 'public',
          });
          return;
        }
        if (req.method === 'GET' && sub.startsWith('/rules/branches/')) {
          respond(200, [
            { type: 'merge_queue', parameters: { merge_method: 'SQUASH', grouping_strategy: 'ALLGREEN' } },
          ]);
          return;
        }
        if (req.method === 'GET' && /^\/branches\/[^/]+$/.test(sub)) {
          respond(200, { name: 'main', protected: true });
          return;
        }
        if (req.method === 'GET' && sub.startsWith('/branches/') && sub.endsWith('/required_status_checks')) {
          respond(200, { strict: true, contexts: ['ci'] });
          return;
        }
        if (req.method === 'GET' && sub.startsWith('/branches/') && sub.endsWith('/protection')) {
          respond(404, { message: 'Branch not protected' });
          return;
        }
        if (req.method === 'GET' && sub === '/pulls') {
          const head = url.searchParams.get('head') ?? '';
          const branch = head.includes(':') ? head.split(':')[1] : head;
          respond(200, list.filter((pr) => pr.head.ref === branch));
          return;
        }
        if (req.method === 'POST' && sub === '/pulls') {
          const payload = JSON.parse(rawBody);
          const number = nextPrNumber++;
          const pr = {
            number,
            html_url: `https://github.com/${repo}/pull/${number}`,
            title: payload.title,
            state: 'open',
            merged: false,
            merged_at: null,
            merge_commit_sha: null,
            head: { ref: payload.head, sha: '1'.repeat(40) },
            base: { ref: payload.base },
          };
          list.push(pr);
          respond(201, pr);
          return;
        }
        const prDetailMatch = /^\/pulls\/(\d+)$/.exec(sub);
        if (req.method === 'GET' && prDetailMatch) {
          const number = Number(prDetailMatch[1]);
          const pr = list.find((candidate) => candidate.number === number);
          if (!pr) { respond(404, { message: 'Not found' }); return; }
          respond(200, pr);
          return;
        }
        const prFilesMatch = /^\/pulls\/(\d+)\/files$/.exec(sub);
        if (req.method === 'GET' && prFilesMatch) {
          respond(200, [{ filename: 'src/feature.js' }, { filename: 'test/feature.test.js' }]);
          return;
        }
      }

      if (req.method === 'POST' && url.pathname === '/graphql') {
        const payload = JSON.parse(rawBody);
        const query = String(payload.query ?? '');
        const vars = payload.variables ?? {};
        const repo = vars.owner && vars.name ? `${vars.owner}/${vars.name}` : null;
        if (repo && auth !== `Bearer ${expectedTokens[repo]}`) {
          respond(403, { message: `Forbidden graphql token for ${repo}` });
          return;
        }
        if (query.includes('enqueuePullRequest')) {
          const prNodeId = vars.input?.pullRequestId ?? vars.pullRequestId;
          const allPrs = [...prsByRepo.entries()];
          for (const [r, list] of allPrs) {
            const match = list.find((pr) => `PR_${r}_${pr.number}` === prNodeId);
            if (match) {
              if (auth !== `Bearer ${expectedTokens[r]}`) {
                respond(403, { message: `Forbidden enqueue token for ${r}` });
                return;
              }
              match.merged = true;
              match.state = 'closed';
              match.merged_at = new Date().toISOString();
              match.merge_commit_sha = '2'.repeat(40);
              respond(200, {
                data: {
                  enqueuePullRequest: {
                    mergeQueueEntry: {
                      id: `MQE_${match.number}`,
                      position: 1,
                      state: 'MERGED',
                      enqueuedAt: new Date().toISOString(),
                      headCommit: { oid: match.head.sha },
                      estimatedTimeToMerge: 0,
                    },
                  },
                },
              });
              return;
            }
          }
        }
        if (query.includes('mergeQueue(branch:')) {
          respond(200, {
            data: {
              repository: {
                mergeQueue: { id: `MQ_${repo}` },
              },
            },
          });
          return;
        }
        if (query.includes('pullRequest(number:')) {
          const list = prsByRepo.get(repo) ?? [];
          const pr = list.find((candidate) => candidate.number === vars.number);
          if (!pr) { respond(404, { message: 'PR not found' }); return; }
          respond(200, {
            data: {
              repository: {
                pullRequest: {
                  id: `PR_${repo}_${pr.number}`,
                  number: pr.number,
                  url: pr.html_url,
                  title: pr.title,
                  state: pr.merged ? 'MERGED' : 'OPEN',
                  merged: pr.merged,
                  mergedAt: pr.merged_at,
                  mergeCommit: pr.merge_commit_sha ? { oid: pr.merge_commit_sha } : null,
                  headRefName: pr.head.ref,
                  headRefOid: pr.head.sha,
                  baseRefOid: '0'.repeat(40),
                  baseRefName: pr.base.ref,
                  isInMergeQueue: false,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'CLEAN',
                  mergeQueueEntry: null,
                },
              },
            },
          });
          return;
        }
      }

      respond(404, { message: `Unhandled ${req.method} ${url.pathname}` });
    });
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolvePromise({
        apiUrl: `http://127.0.0.1:${address.port}`,
        requests,
        prsByRepo,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('concurrent delivery to two repositories stays isolated through build, PR, merge, and post-merge, and rejects swapped destinations without cross-Project writes', async () => {
  const { createProjectDeliveryResolver, ProjectIsolationError } = await delivery();
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const { createMergeQueueActivities } = await import('../dist/merge-queue-activities.js');
  const { createPostMergeActivities } = await import('../dist/post-merge-activities.js');

  const root = mkdtempSync(join(tmpdir(), 'erwin-two-repo-isolation-'));
  const alphaGit = createRepoWithBareRemote(root, 'alpha');
  const betaGit = createRepoWithBareRemote(root, 'beta');
  const alphaWorkspace = join(root, 'workspaces', 'alpha');
  const betaWorkspace = join(root, 'workspaces', 'beta');
  mkdirSync(alphaWorkspace, { recursive: true });
  mkdirSync(betaWorkspace, { recursive: true });

  const tokens = {
    'acme/alpha': 'ghs_alpha_scoped_token',
    'acme/beta': 'ghs_beta_scoped_token',
  };
  const githubServer = await startScopedGitHubServer(tokens);

  try {
    const records = [
      makeRecord({
        projectKey: 'ALPHA',
        repository: 'acme/alpha',
        workspaceRoot: alphaWorkspace,
        credentialNamespace: 'ns-alpha',
      }),
      makeRecord({
        projectKey: 'BETA',
        repository: 'acme/beta',
        workspaceRoot: betaWorkspace,
        credentialNamespace: 'ns-beta',
      }),
    ];

    const brokerCalls = [];
    const resolver = createProjectDeliveryResolver({
      readRecords: async () => records,
      projectRepositories: {
        ALPHA: { repositoryPath: alphaGit.repoDir, baseBranch: 'main', apiUrl: githubServer.apiUrl, pushRemote: 'origin' },
        BETA: { repositoryPath: betaGit.repoDir, baseBranch: 'main', apiUrl: githubServer.apiUrl, pushRemote: 'origin' },
      },
      credentialBroker: async (request) => {
        brokerCalls.push(request);
        const token = tokens[request.repository];
        return {
          env: { GH_TOKEN: token },
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          scopes: request.scopes,
          credentialNamespace: request.credentialNamespace,
          projectKey: request.projectKey,
          repository: request.repository,
        };
      },
    });

    const verificationScopes = [];
    const verificationRunner = async (phase, workspace, currentInput) => {
      verificationScopes.push({
        jiraKey: currentInput.run.jiraKey,
        workspace,
        credentialScope: currentInput.credentialScope,
      });
      return phase === 'red'
        ? { status: 'failed', evidencePath: '/evidence/red.json', evidenceSha256: 'red-sha', testsPassed: 0, testsFailed: 1, detail: '1 failing' }
        : { status: 'succeeded', evidencePath: '/evidence/green.json', evidenceSha256: 'green-sha', testsPassed: 1, testsFailed: 0, detail: '1 passing' };
    };

    const implInput = (jiraKey, tag) => ({
      run: { jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: crypto.randomUUID() },
      task: {
        title: `Deliver ${jiraKey}`,
        description: `Isolated delivery for ${jiraKey}`,
        acceptanceCriteria: ['Feature updated'],
        project: { permittedProviders: ['anthropic'] },
      },
      plan: makePlanRecord(jiraKey),
      acp: {
        command: process.execPath,
        args: [acpFixture, 'implementer'],
        env: {
          ...process.env,
          FAKE_ACP_IMPLEMENTATION: JSON.stringify({
            red: { writes: [{ path: 'test/feature.test.js', content: `// red ${tag}\n` }], text: 'red' },
            green: { writes: [{ path: 'src/feature.js', content: `export function feature() { return '${tag}:after'; }\n` }], text: 'green' },
          }),
        },
      },
      // Deliberately pass bogus shared fallback values to prove Project-scoped resolution overrides them!
      repositoryPath: join(root, 'nonexistent-shared-repo'),
      workspaceRoot: join(root, 'nonexistent-shared-workspace'),
      ref: 'main',
      protectedBranches: ['main'],
      github: { repository: 'shared/wrong', baseBranch: 'main', token: 'shared-wrong-token', apiUrl: githubServer.apiUrl },
      projectDelivery: resolver,
    });

    // 1. Concurrent implementation + PR creation to two repositories
    const [alphaImpl, betaImpl] = await Promise.all([
      runNativeImplementation(implInput('ALPHA-1', 'alpha'), { verificationRunner }),
      runNativeImplementation(implInput('BETA-1', 'beta'), { verificationRunner }),
    ]);

    assert.equal(alphaImpl.status, 'succeeded');
    assert.equal(betaImpl.status, 'succeeded');
    assert.ok(alphaImpl.workspace.startsWith(alphaWorkspace), `ALPHA workspace should be under ${alphaWorkspace}, got ${alphaImpl.workspace}`);
    assert.ok(betaImpl.workspace.startsWith(betaWorkspace), `BETA workspace should be under ${betaWorkspace}, got ${betaImpl.workspace}`);
    assert.match(alphaImpl.pullRequest.url, /^https:\/\/github\.com\/acme\/alpha\/pull\/\d+$/);
    assert.match(betaImpl.pullRequest.url, /^https:\/\/github\.com\/acme\/beta\/pull\/\d+$/);

    // Verify isolated credentialScope flowed into build/verification
    for (const entry of verificationScopes) {
      if (entry.jiraKey === 'ALPHA-1') {
        assert.equal(entry.credentialScope.credentialNamespace, 'ns-alpha');
        assert.equal(entry.credentialScope.repository, 'acme/alpha');
      } else {
        assert.equal(entry.credentialScope.credentialNamespace, 'ns-beta');
        assert.equal(entry.credentialScope.repository, 'acme/beta');
      }
    }

    // Verify bare remotes only received their own Project's branch
    const alphaRemoteBranches = execFileSync('git', ['-C', alphaGit.remoteDir, 'branch'], { encoding: 'utf8' });
    const betaRemoteBranches = execFileSync('git', ['-C', betaGit.remoteDir, 'branch'], { encoding: 'utf8' });
    assert.match(alphaRemoteBranches, /pc-erwin\/alpha-1\/run-1/);
    assert.doesNotMatch(alphaRemoteBranches, /beta-1/);
    assert.match(betaRemoteBranches, /pc-erwin\/beta-1\/run-1/);
    assert.doesNotMatch(betaRemoteBranches, /alpha-1/);

    // Sync mock PR head SHAs with actual pushed commits
    githubServer.prsByRepo.get('acme/alpha')[0].head.sha = alphaImpl.commitSha;
    githubServer.prsByRepo.get('acme/beta')[0].head.sha = betaImpl.commitSha;

    // 2. Concurrent merge queue + post-merge confirmation across both Projects
    const approvalMap = new Map([
      ['ALPHA-1:1', {
        status: 'approved',
        approvedRevision: alphaImpl.commitSha,
        approvedBy: 'supervisor',
        target: { number: alphaImpl.pullRequest.number, url: alphaImpl.pullRequest.url, title: alphaImpl.pullRequest.title, branch: alphaImpl.branch },
        rounds: [],
      }],
      ['BETA-1:1', {
        status: 'approved',
        approvedRevision: betaImpl.commitSha,
        approvedBy: 'supervisor',
        target: { number: betaImpl.pullRequest.number, url: betaImpl.pullRequest.url, title: betaImpl.pullRequest.title, branch: betaImpl.branch },
        rounds: [],
      }],
    ]);
    const mergeStoreMap = new Map();
    const postMergeStoreMap = new Map();

    const mergeActivities = createMergeQueueActivities(
      null,
      {
        projectDelivery: resolver,
        github: { repository: 'shared/wrong', baseBranch: 'main', token: 'shared-wrong-token', apiUrl: githubServer.apiUrl },
      },
      {
        approvalStore: { read: async (run) => approvalMap.get(`${run.jiraKey}:${run.run}`) ?? null },
        mergeQueueStore: {
          read: async (run) => mergeStoreMap.get(`${run.jiraKey}:${run.run}`) ?? null,
          save: async (run, record) => { mergeStoreMap.set(`${run.jiraKey}:${run.run}`, record); return record; },
        },
        sleep: async () => {},
        maxPolls: 2,
        recordEvents: false,
      },
    );

    const alphaRun = { jiraKey: 'ALPHA-1', run: 1, workflowId: 'lead/ALPHA-1/1', executionId: crypto.randomUUID() };
    const betaRun = { jiraKey: 'BETA-1', run: 1, workflowId: 'lead/BETA-1/1', executionId: crypto.randomUUID() };

    const [alphaMerge, betaMerge] = await Promise.all([
      mergeActivities.mergeNativeApprovedPr(alphaRun, 9, alphaImpl.commitSha),
      mergeActivities.mergeNativeApprovedPr(betaRun, 9, betaImpl.commitSha),
    ]);
    assert.equal(alphaMerge.status, 'merged');
    assert.equal(betaMerge.status, 'merged');

    const postMergeActivities = createPostMergeActivities(
      null,
      {
        projectDelivery: resolver,
        github: { repository: 'shared/wrong', baseBranch: 'main', token: 'shared-wrong-token', apiUrl: githubServer.apiUrl },
      },
      {
        postMergeStore: {
          read: async (run) => postMergeStoreMap.get(`${run.jiraKey}:${run.run}`) ?? null,
          save: async (run, record) => { postMergeStoreMap.set(`${run.jiraKey}:${run.run}`, record); return record; },
        },
        mergeQueueStore: {
          read: async (run) => mergeStoreMap.get(`${run.jiraKey}:${run.run}`) ?? null,
          save: async (run, record) => { mergeStoreMap.set(`${run.jiraKey}:${run.run}`, record); return record; },
        },
        readTimeline: async () => [{ step: 'intake', outcome: 'started', occurredAt: new Date(Date.now() - 60_000).toISOString() }],
        readBudgetReservations: async () => [],
        readReadyAt: async () => null,
        readHumanWaits: async () => [],
        recordEvents: false,
      },
    );

    const [alphaPost, betaPost] = await Promise.all([
      postMergeActivities.completePostMerge(alphaRun, 10),
      postMergeActivities.completePostMerge(betaRun, 10),
    ]);
    assert.equal(alphaPost.status, 'summarized');
    assert.equal(betaPost.status, 'summarized');
    assert.equal(alphaPost.record.mergeEvent.repository, 'acme/alpha');
    assert.equal(betaPost.record.mergeEvent.repository, 'acme/beta');

    // 3. Reject swapped destinations WITHOUT any cross-Project writes
    const requestsBeforeSwaps = githubServer.requests.length;

    // 3a. Swapped task.project.repository during implementation
    const swappedRepoInput = implInput('ALPHA-2', 'alpha-swapped');
    swappedRepoInput.task.project.repository = 'acme/beta';
    await assert.rejects(
      () => runNativeImplementation(swappedRepoInput, { verificationRunner }),
      (error) => error instanceof ProjectIsolationError && error.code === 'ProjectRepositoryMismatch',
    );

    // 3b. Swapped local git repositoryPath (ALPHA pointing at BETA's repo)
    const swappedPathResolver = createProjectDeliveryResolver({
      readRecords: async () => records,
      projectRepositories: {
        ALPHA: { repositoryPath: betaGit.repoDir, baseBranch: 'main', apiUrl: githubServer.apiUrl, pushRemote: 'origin' },
        BETA: { repositoryPath: betaGit.repoDir, baseBranch: 'main', apiUrl: githubServer.apiUrl, pushRemote: 'origin' },
      },
      projectTokens: { 'ns-alpha': tokens['acme/alpha'], 'ns-beta': tokens['acme/beta'] },
    });
    const swappedPathInput = implInput('ALPHA-3', 'alpha-swapped-path');
    swappedPathInput.projectDelivery = swappedPathResolver;
    await assert.rejects(
      () => runNativeImplementation(swappedPathInput, { verificationRunner }),
      (error) => error instanceof ProjectIsolationError && error.code === 'ProjectRepositoryOwnershipAmbiguous',
    );

    // 3c. Swapped PR URL during merge (BETA-2 trying to merge acme/alpha PR)
    const betaSwappedRun = { jiraKey: 'BETA-2', run: 1, workflowId: 'lead/BETA-2/1', executionId: crypto.randomUUID() };
    approvalMap.set('BETA-2:1', {
      status: 'approved',
      approvedRevision: alphaImpl.commitSha,
      approvedBy: 'supervisor',
      target: { number: alphaImpl.pullRequest.number, url: alphaImpl.pullRequest.url, title: 'Swapped', branch: alphaImpl.branch },
      rounds: [],
    });
    await assert.rejects(
      () => mergeActivities.mergeNativeApprovedPr(betaSwappedRun, 9, alphaImpl.commitSha),
      (error) => error instanceof ProjectIsolationError && error.code === 'ProjectPullRequestRepositoryMismatch',
    );

    // 3d. Swapped PR URL during post-merge (BETA-2 confirming acme/alpha PR)
    mergeStoreMap.set('BETA-2:1', {
      status: 'merged',
      mergedRevision: alphaImpl.commitSha,
      mergeCommitSha: '2'.repeat(40),
      target: { number: alphaImpl.pullRequest.number, url: alphaImpl.pullRequest.url, title: 'Swapped', branch: alphaImpl.branch },
    });
    await assert.rejects(
      () => postMergeActivities.completePostMerge(betaSwappedRun, 10),
      (error) => error instanceof ProjectIsolationError && error.code === 'ProjectPullRequestRepositoryMismatch',
    );

    // 3e. Unregistered Project GAMMA-1 fails closed
    await assert.rejects(
      () => runNativeImplementation(implInput('GAMMA-1', 'gamma'), { verificationRunner }),
      (error) => error instanceof ProjectIsolationError && error.code === 'ProjectNotRegistered',
    );

    // Confirm ZERO GitHub API calls and ZERO git pushes happened during any of the swapped/unregistered attempts!
    assert.equal(githubServer.requests.length, requestsBeforeSwaps);
    const betaBranchesAfter = execFileSync('git', ['-C', betaGit.remoteDir, 'branch'], { encoding: 'utf8' });
    assert.doesNotMatch(betaBranchesAfter, /alpha-2|alpha-3|gamma-1/);
  } finally {
    await githubServer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

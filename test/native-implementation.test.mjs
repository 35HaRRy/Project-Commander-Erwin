import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'erwin-native-repo-'));
  execFileSync('git', ['init', '-q', '-b', 'master', root]);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'PC Erwin Test']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'erwin@example.test']);
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'test'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'native-fixture', dependencies: {} }, null, 2) + '\n');
  await writeFile(join(root, 'src/feature.js'), 'export function feature() { return false; }\n');
  await writeFile(join(root, 'test/feature.test.js'), '// placeholder\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'initial']);
  return root;
}

function planRecord(intendedFiles) {
  return {
    jiraKey: 'PILOT-13',
    run: 1,
    workflowId: 'lead/PILOT-13/1',
    executionId: crypto.randomUUID(),
    plannerAgent: 'claude-code',
    plannerMode: 'simulated',
    planSha256: 'a'.repeat(64),
    plan: {
      specification: '# Plan\n\n## Goal\n\nMake the feature true.\n\n## Scope\n\nSmall.\n\n## Verification\n\nTest passes.',
      acceptanceCriteria: ['The feature returns true and its test passes'],
      subtasks: [{ id: 'implement', files: intendedFiles }],
      intendedFiles,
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

function inputFor(repo, workspaceRoot, implementationConfig, overrides = {}) {
  return {
    run: {
      jiraKey: 'PILOT-13',
      run: 1,
      workflowId: 'lead/PILOT-13/1',
      executionId: crypto.randomUUID(),
    },
    task: {
      title: 'Make the feature true',
      description: 'A low-risk pilot change',
      acceptanceCriteria: ['The feature returns true and its test passes'],
      project: { permittedProviders: ['anthropic'] },
    },
    plan: planRecord(['src/feature.js', 'test/feature.test.js']),
    acp: {
      command: process.execPath,
      args: [fixture, implementationConfig.profile ?? 'implementer'],
      env: {
        ...process.env,
        FAKE_ACP_IMPLEMENTATION: JSON.stringify(implementationConfig),
      },
    },
    repositoryPath: repo,
    workspaceRoot,
    ref: 'master',
    protectedBranches: ['master'],
    github: {
      repository: 'example/pilot',
      baseBranch: 'master',
      token: 'fake-token',
    },
    evidenceBaseUrl: 'https://erwin.example.test',
    ...overrides,
  };
}

function verification() {
  const calls = [];
  return {
    calls,
    async runner(phase) {
      calls.push(phase);
      return phase === 'red'
        ? { status: 'failed', evidencePath: `/evidence/${phase}.json`, evidenceSha256: `${phase}-sha`, testsPassed: 0, testsFailed: 1, detail: '1 failing test' }
        : { status: 'succeeded', evidencePath: `/evidence/${phase}.json`, evidenceSha256: `${phase}-sha`, testsPassed: 1, testsFailed: 0, detail: '1 passed' };
    },
  };
}

function prClient(overrides = {}) {
  const state = { created: [], createAttempts: 0, findAttempts: 0, ...overrides };
  return {
    state,
    client: {
      async findPullRequestForHead() {
        state.findAttempts++;
        return state.created[0] ?? null;
      },
      async createPullRequest(input) {
        state.createAttempts++;
        if (!state.created.length) {
          state.created.push({ number: 42, url: 'https://github.test/example/pilot/pull/42', title: input.title, body: input.body });
        }
        if (state.failAfterCreate) throw new Error('response lost after GitHub created the PR');
        return state.created[0];
      },
    },
  };
}

const writes = {
  red: {
    writes: [{
      path: 'test/feature.test.js',
      content: 'import assert from "node:assert/strict";\nimport { feature } from "../src/feature.js";\nassert.equal(feature(), true);\n',
    }],
    text: 'wrote a failing feature test',
  },
  green: {
    writes: [{ path: 'src/feature.js', content: 'export function feature() { return true; }\n' }],
    text: 'implemented the feature\nPC_ERWIN_AGENT_TASK_PROPOSALS: [{"kind":"prerequisite","title":"Provide inventory schema","summary":"The inventory schema migration must land first."}]',
  },
};

test('native implementation validates the pinned implementer model provider', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes);
  input.acp.modelProvider = 'openai';
  await assert.rejects(
    () => runNativeImplementation(input, { verificationRunner: verification().runner }),
    /does not permit openai for pinned implementation/,
  );
});

test('native implementer records red and green TDD checkpoints, model usage and one traceable PR', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const verify = verification();
  const pr = prClient();
  const input = inputFor(repo, workspaceRoot, writes);
  input.agentTaskProposalsEnabled = true;
  const result = await runNativeImplementation(input, {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });

  assert.equal(result.status, 'succeeded');
  assert.deepEqual(verify.calls, ['red', 'green']);
  assert.equal(result.checkpoints.red.status, 'failing-test-observed');
  assert.equal(result.checkpoints.red.evidenceSha256, 'red-sha');
  assert.equal(result.checkpoints.green.status, 'passing-test-observed');
  assert.equal(result.modelUsage.status, 'recorded');
  assert.equal(result.modelUsage.latestContextTokens, 160);
  assert.equal(result.modelUsage.contextWindowTokens, 200000);
  assert.equal(result.modelUsage.costUsd, 0.0012);
  assert.equal(result.pullRequest.number, 42);
  assert.deepEqual(result.agentTaskProposals, [{
    kind: 'prerequisite',
    title: 'Provide inventory schema',
    summary: 'The inventory schema migration must land first.',
  }]);
  assert.equal(pr.state.createAttempts, 1);
  assert.match(pr.state.created[0].body, /Implementation evidence: https:\/\/erwin\.example\.test\/runs\/PILOT-13\/1\/implementation/);
  assert.match(pr.state.created[0].body, /Red TDD checkpoint: failing-test-observed/);
  assert.match(result.branch, /^pc-erwin\/pilot-13\/run-1$/);
  const head = git(result.workspace, ['rev-parse', 'HEAD']);
  const master = git(repo, ['rev-parse', 'master']);
  assert.notEqual(head, master);
  assert.equal(git(result.workspace, ['show', '--format=%s', '--no-patch', 'HEAD']), 'Implement PILOT-13 pilot task');
});

test('lost GitHub PR creation response recovers the existing single PR instead of duplicating it', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const verify = verification();
  const pr = prClient({ failAfterCreate: true });
  const result = await runNativeImplementation(inputFor(repo, workspaceRoot, writes), {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });

  assert.equal(result.status, 'succeeded');
  assert.equal(result.pullRequest.number, 42);
  assert.equal(pr.state.createAttempts, 1);
  assert.equal(pr.state.created.length, 1);
  assert.ok(pr.state.findAttempts >= 2);
});

test('a retry after commit and PR creation recovers the existing PR without repeating TDD or duplicating it', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const verify = verification();
  const pr = prClient();
  const input = inputFor(repo, workspaceRoot, writes);
  const first = await runNativeImplementation(input, {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });
  assert.equal(first.status, 'succeeded');

  const retried = await runNativeImplementation({
    ...input,
    resume: {
      branch: first.branch,
      checkpoints: first.checkpoints,
      dependency: first.dependency,
      modelUsage: first.modelUsage,
      pullRequest: null,
    },
  }, {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });

  assert.equal(retried.status, 'succeeded');
  assert.equal(retried.pullRequest.number, 42);
  assert.deepEqual(verify.calls, ['red', 'green']);
  assert.equal(pr.state.createAttempts, 1);
  assert.equal(pr.state.created.length, 1);
});

test('correction fetches and advances to a GitHub-only PR head', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const remote = await mkdtemp(join(tmpdir(), 'erwin-native-remote-'));
  execFileSync('git', ['init', '--bare', '-q', remote]);
  execFileSync('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/master']);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'master:master']);

  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes);
  const first = await runNativeImplementation(input, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  assert.equal(first.status, 'succeeded');
  execFileSync('git', ['-C', first.workspace, 'push', '-q', 'origin', `HEAD:refs/heads/${first.branch}`]);

  const externalParent = await mkdtemp(join(tmpdir(), 'erwin-native-external-'));
  const external = join(externalParent, 'clone');
  execFileSync('git', ['clone', '-q', remote, external]);
  execFileSync('git', ['-C', external, 'config', 'user.name', 'External Reviewer']);
  execFileSync('git', ['-C', external, 'config', 'user.email', 'external@example.test']);
  execFileSync('git', ['-C', external, 'checkout', '-q', '-b', first.branch, `origin/${first.branch}`]);
  await writeFile(join(external, 'src/feature.js'), 'export function feature() { return "external"; }\n');
  execFileSync('git', ['-C', external, 'add', 'src/feature.js']);
  execFileSync('git', ['-C', external, 'commit', '-q', '-m', 'External PR update']);
  execFileSync('git', ['-C', external, 'push', '-q', 'origin', `HEAD:${first.branch}`]);
  const externalHead = git(external, ['rev-parse', 'HEAD']);
  assert.throws(() => execFileSync('git', ['-C', repo, 'cat-file', '-e', `${externalHead}^{commit}`], { stdio: 'pipe' }));

  const correctionWrites = {
    red: writes.red,
    green: {
      writes: [{ path: 'src/feature.js', content: 'export function feature() { return "corrected"; }\n' }],
      text: 'corrected the external CI failure',
    },
  };
  const correctionInput = {
    ...input,
    acp: {
      ...input.acp,
      env: {
        ...process.env,
        FAKE_ACP_IMPLEMENTATION: JSON.stringify(correctionWrites),
      },
    },
    correctionHeadSha: externalHead,
    resume: {
      branch: first.branch,
      baseRef: first.baseRef,
      checkpoints: {},
      dependency: first.dependency,
      modelUsage: first.modelUsage,
      pullRequest: first.pullRequest,
    },
  };
  const corrected = await runNativeImplementation(correctionInput, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });

  assert.equal(corrected.status, 'succeeded');
  execFileSync('git', ['-C', repo, 'cat-file', '-e', `${externalHead}^{commit}`]);
  assert.equal(git(corrected.workspace, ['show', '--format=%P', '--no-patch', 'HEAD']), externalHead);
  assert.match(git(corrected.workspace, ['show', 'HEAD:src/feature.js']), /corrected/);

  const retried = await runNativeImplementation({
    ...correctionInput,
    resume: {
      branch: corrected.branch,
      baseRef: corrected.baseRef,
      checkpoints: corrected.checkpoints,
      dependency: corrected.dependency,
      modelUsage: corrected.modelUsage,
      pullRequest: corrected.pullRequest,
    },
  }, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  assert.equal(retried.status, 'succeeded');
  assert.equal(retried.commitSha, corrected.commitSha);
});

test('a new dependency requires human approval before commit and PR creation', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const verify = verification();
  const pr = prClient();
  const dependencyWrites = {
    red: writes.red,
    green: {
      writes: [
        ...writes.green.writes,
        {
          path: 'package.json',
          content: JSON.stringify({ name: 'native-fixture', dependencies: { 'left-pad': '1.3.0' } }, null, 2) + '\n',
        },
      ],
      text: 'implemented with a dependency',
    },
  };
  const input = inputFor(repo, workspaceRoot, dependencyWrites);
  input.plan = planRecord(['src/feature.js', 'test/feature.test.js', 'package.json']);

  const first = await runNativeImplementation(input, {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });
  assert.equal(first.status, 'dependency-approval-required');
  assert.equal(first.dependency.newDependencies.length, 1);
  assert.equal(first.dependency.newDependencies[0].name, 'left-pad');
  assert.equal(pr.state.createAttempts, 0);

  const approved = await runNativeImplementation({
    ...input,
    dependencyApproval: {
      actor: 'supervisor',
      action: 'approve',
      gate: 'dependency-approval',
      revision: first.dependency.fingerprint,
      decidedAt: new Date().toISOString(),
    },
    resume: first,
  }, {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });
  assert.equal(approved.status, 'succeeded');
  assert.equal(approved.pullRequest.number, 42);
  assert.equal(pr.state.createAttempts, 1);
  assert.equal(approved.dependency.approval.actor, 'supervisor');
});


test('dependency approval resumes against the pinned base after the base branch advances', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const verify = verification();
  const pr = prClient();
  const dependencyWrites = {
    red: writes.red,
    green: {
      writes: [
        ...writes.green.writes,
        {
          path: 'package.json',
          content: JSON.stringify({ name: 'native-fixture', dependencies: { 'left-pad': '1.3.0' } }, null, 2) + '\n',
        },
      ],
      text: 'implemented with a dependency',
    },
  };
  const input = inputFor(repo, workspaceRoot, dependencyWrites);
  input.plan = planRecord(['src/feature.js', 'test/feature.test.js', 'package.json']);
  const first = await runNativeImplementation(input, {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });
  assert.equal(first.status, 'dependency-approval-required');

  await writeFile(join(repo, 'unrelated.txt'), 'base advanced\n');
  git(repo, ['add', 'unrelated.txt']);
  git(repo, ['commit', '-q', '-m', 'advance master']);

  const approved = await runNativeImplementation({
    ...input,
    dependencyApproval: {
      actor: 'supervisor',
      action: 'approve',
      gate: 'dependency-approval',
      revision: first.dependency.fingerprint,
      decidedAt: new Date().toISOString(),
    },
    resume: { ...first, baseRef: first.baseRef },
  }, {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  });
  assert.equal(approved.status, 'succeeded');
  assert.equal(approved.baseRef, first.baseRef);
  assert.equal(pr.state.createAttempts, 1);
});

test('rejected dependency approval ends implementation before commit and PR creation', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const verify = verification();
  const dependencyWrites = {
    red: writes.red,
    green: {
      writes: [
        ...writes.green.writes,
        { path: 'package.json', content: JSON.stringify({ name: 'native-fixture', dependencies: { 'left-pad': '1.3.0' } }) + '\n' },
      ],
    },
  };
  const input = inputFor(repo, workspaceRoot, dependencyWrites);
  input.plan = planRecord(['src/feature.js', 'test/feature.test.js', 'package.json']);
  const first = await runNativeImplementation(input, {
    verificationRunner: verify.runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  const rejected = await runNativeImplementation({
    ...input,
    dependencyApproval: {
      actor: 'supervisor',
      action: 'reject',
      gate: 'dependency-approval',
      revision: first.dependency.fingerprint,
      reason: 'Use the standard library',
      decidedAt: new Date().toISOString(),
    },
    resume: first,
  }, {
    verificationRunner: verify.runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.detail, /rejected by supervisor/);
  assert.equal(git(repo, ['rev-list', '--count', 'master']), '1');
});





test('setup or compile failure does not satisfy the red TDD checkpoint', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const pr = prClient();
  await assert.rejects(() => runNativeImplementation(inputFor(repo, workspaceRoot, writes), {
    verificationRunner: async () => ({
      status: 'failed', evidencePath: '/evidence/red.json', evidenceSha256: 'red-sha', testsPassed: null, testsFailed: null,
      detail: 'compilation failed before tests ran',
    }),
    pullRequestClient: pr.client,
    pushBranch: async () => {},
  }), /red TDD checkpoint did not observe a failing test/);
  assert.equal(pr.state.createAttempts, 0);
});

test('cancellation after push stops before pull request publication', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const verify = verification();
  const pr = prClient();
  const controller = new AbortController();
  const artifacts = [];
  await assert.rejects(() => runNativeImplementation(inputFor(repo, workspaceRoot, writes, {
    cancellationSignal: controller.signal,
  }), {
    verificationRunner: verify.runner,
    pullRequestClient: pr.client,
    pushBranch: async () => controller.abort(),
    artifactRegistrar: async (artifact) => artifacts.push(artifact),
  }), /implementer cancelled/i);
  assert.equal(pr.state.createAttempts, 0);
  assert.ok(artifacts.some((artifact) => artifact.artifactType === 'branch' && artifact.artifactKey.startsWith('pc-erwin/pilot-13/')));
});

test('staging treats planned filenames as literals rather than glob patterns', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const literalWrites = {
    red: writes.red,
    green: {
      writes: [{ path: 'src/glob-*.js', content: 'export function globLiteral() { return true; }\n' }],
      text: 'implemented a literal glob filename',
    },
  };
  const input = inputFor(repo, workspaceRoot, literalWrites);
  input.plan = planRecord(['test/feature.test.js', 'src/glob-*.js']);
  const result = await runNativeImplementation(input, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  assert.equal(result.status, 'succeeded');
  assert.match(git(result.workspace, ['show', '--name-only', '--format=', 'HEAD']), /^src\/glob-\*\.js$/m);
});

test('implementer cannot write git metadata even when prompted to', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  await assert.rejects(() => runNativeImplementation(inputFor(repo, workspaceRoot, { ...writes, profile: 'implementer-git-metadata' }), {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  }), /implementer ACP request failed/);
  const gitLink = await readFile(join(workspaceRoot, 'PILOT-13', '1', 'implementer', 'worktree', '.git'), 'utf8');
  assert.match(gitLink, /^gitdir: /);
});

test('implementer write scope and protected branches are enforced', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  await assert.rejects(() => runNativeImplementation(inputFor(repo, workspaceRoot, { ...writes, profile: 'implementer-outside-scope' }), {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  }), /implementer ACP request failed/);

  await assert.rejects(() => runNativeImplementation(inputFor(repo, workspaceRoot, writes, {
    resume: { branch: 'master' },
  }), {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  }), /must not be a protected branch/);
});

test('merge queue correction merges the target branch without treating upstream files as implementation writes', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', repo]);
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes);
  const first = await runNativeImplementation(input, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  assert.equal(first.status, 'succeeded');

  execFileSync('git', ['-C', repo, 'checkout', '-q', 'master']);
  await writeFile(join(repo, 'src/feature.js'), 'export function feature() { return "upstream"; }\n');
  await mkdir(join(repo, 'docs'), { recursive: true });
  await writeFile(join(repo, 'docs/upstream.md'), 'upstream-only change outside the implementation scope\n');
  execFileSync('git', ['-C', repo, 'add', 'src/feature.js', 'docs/upstream.md']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'upstream conflicting change']);
  const targetSha = git(repo, ['rev-parse', 'master']);

  const correction = await runNativeImplementation({
    ...input,
    github: { ...input.github, pushRemote: 'pushonly' },
    correctionHeadSha: first.commitSha,
    mergeTargetBranch: { branch: 'master' },
    resume: {
      branch: first.branch,
      baseRef: first.baseRef,
      checkpoints: {},
      dependency: first.dependency,
      modelUsage: first.modelUsage,
      pullRequest: first.pullRequest,
    },
  }, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });

  assert.equal(correction.status, 'succeeded');
  assert.equal(correction.baseRef, targetSha);
  assert.notEqual(correction.commitSha, first.commitSha);
  execFileSync('git', ['-C', correction.workspace, 'merge-base', '--is-ancestor', targetSha, 'HEAD']);
  assert.equal(await readFile(join(correction.workspace, 'docs/upstream.md'), 'utf8'), 'upstream-only change outside the implementation scope\n');
  assert.equal(await readFile(join(correction.workspace, 'src/feature.js'), 'utf8'), 'export function feature() { return true; }\n');
});


test('merge queue correction preserves an approved head that is ahead of the local branch', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', repo]);
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes);
  const first = await runNativeImplementation(input, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  assert.equal(first.status, 'succeeded');

  execFileSync('git', ['-C', repo, 'checkout', '-q', '--detach', first.commitSha]);
  await writeFile(join(repo, 'test/feature.test.js'), '// approved remote-only correction input\n');
  execFileSync('git', ['-C', repo, 'add', 'test/feature.test.js']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'approved remote-only head']);
  const approvedHeadSha = git(repo, ['rev-parse', 'HEAD']);
  execFileSync('git', ['-C', repo, 'checkout', '-q', 'master']);
  await writeFile(join(repo, 'src/feature.js'), 'export function feature() { return "upstream"; }\n');
  execFileSync('git', ['-C', repo, 'add', 'src/feature.js']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'upstream target change']);

  const correction = await runNativeImplementation({
    ...input,
    correctionHeadSha: approvedHeadSha,
    mergeTargetBranch: { branch: 'master' },
    resume: {
      branch: first.branch,
      baseRef: first.baseRef,
      checkpoints: {},
      dependency: first.dependency,
      modelUsage: first.modelUsage,
      pullRequest: first.pullRequest,
    },
  }, {
    verificationRunner: verification().runner,
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });

  assert.equal(correction.status, 'succeeded');
  execFileSync('git', ['-C', correction.workspace, 'merge-base', '--is-ancestor', approvedHeadSha, 'HEAD']);
});

test('supervisor retry rebuilds a lost red workspace without rerunning the completed TDD step', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-red-recovery-'));
  const input = inputFor(repo, workspaceRoot, writes);
  const verify = verification();
  const pr = prClient();
  let saved;
  await assert.rejects(() => runNativeImplementation(input, {
    verificationRunner: verify.runner, pullRequestClient: pr.client,
    pushBranch: async () => assert.fail('red checkpoint must not publish'),
    onCheckpoint: async (checkpoint, state) => {
      saved = state;
      assert.equal(checkpoint.phase, 'red');
      throw new Error('simulated worker loss after durable red state');
    },
  }), /simulated worker loss/);
  const worktree = join(workspaceRoot, input.run.jiraKey, String(input.run.run), 'implementer', 'worktree');
  const initMarker = join(dirname(worktree), 'environment-state.json');
  await writeFile(initMarker, JSON.stringify({ initialized: true, initializeHash: 'fixture' }));
  await rm(worktree, { recursive: true, force: true });
  const result = await runNativeImplementation({ ...input, resume: saved }, {
    verificationRunner: async (phase, ...rest) => {
      assert.equal(phase, 'green');
      await assert.rejects(() => readFile(initMarker), { code: 'ENOENT' }, 'restoration must invalidate ignored-output initialization state');
      return verify.runner(phase, ...rest);
    }, pullRequestClient: pr.client, pushBranch: async () => {},
  });
  assert.deepEqual(verify.calls, ['red', 'green']);
  assert.deepEqual(result.checkpoints.red, saved.checkpoints.red);
  assert.equal(git(result.workspace, ['rev-parse', 'HEAD']), result.checkpoints.green.workspaceRevision.commitSha);
  assert.match(await readFile(join(result.workspace, 'test/feature.test.js'), 'utf8'), /assert.equal/);
  assert.equal(pr.state.createAttempts, 1);
});

test('lost completed workspace restores the delivery revision without ACP, verification, push or PR creation', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-delivered-recovery-'));
  const input = inputFor(repo, workspaceRoot, writes);
  let pushes = 0;
  const verify = verification();
  const pr = prClient();
  const options = { verificationRunner: verify.runner, pullRequestClient: pr.client, pushBranch: async () => { pushes++; } };
  const first = await runNativeImplementation(input, options);
  await rm(first.workspace, { recursive: true, force: true });
  const resumed = await runNativeImplementation({ ...input, acp: { ...input.acp, command: '/missing-agent' }, resume: first }, options);
  assert.equal(resumed.commitSha, first.commitSha);
  assert.equal(resumed.pullRequest.number, first.pullRequest.number);
  assert.deepEqual(resumed.modelUsage, first.modelUsage);
  assert.deepEqual(verify.calls, ['red', 'green']);
  assert.equal(pushes, 1);
  assert.equal(pr.state.createAttempts, 1);

  await writeFile(join(resumed.workspace, 'src/feature.js'), 'wrong content');
  await assert.rejects(() => runNativeImplementation({ ...input, resume: first }, options), /contents do not match/);
  await rm(resumed.workspace, { recursive: true, force: true });
  const refs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/pc-erwin/workspace-checkpoints']).split('\n');
  const greenRef = refs.find((ref) => ref.endsWith(first.commitSha));
  git(repo, ['update-ref', '-d', greenRef]);
  await assert.rejects(() => runNativeImplementation({ ...input, resume: first }, options), /checkpoint Git operation failed/);
  assert.equal(pushes, 1);
  assert.deepEqual(verify.calls, ['red', 'green']);
});

test('unchanged completed phase reuses the previous Git revision', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-reused-checkpoint-'));
  const input = inputFor(repo, workspaceRoot, { ...writes, green: { writes: [], text: 'unchanged' } });
  const result = await runNativeImplementation(input, {
    verificationRunner: verification().runner, pullRequestClient: prClient().client, pushBranch: async () => {},
  });
  assert.deepEqual(result.checkpoints.red.workspaceRevision, result.checkpoints.green.workspaceRevision);
});

test('dependency approval cannot be reused for a changed verified Git revision', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-approval-revision-'));
  const dependencyWrites = {
    ...writes,
    green: { writes: [...writes.green.writes, {
      path: 'package.json',
      content: JSON.stringify({ name: 'native-fixture', dependencies: { 'left-pad': '1.3.0' } }) + '\n',
    }], text: 'new dependency' },
  };
  const input = inputFor(repo, workspaceRoot, dependencyWrites);
  input.plan = planRecord(['src/feature.js', 'test/feature.test.js', 'package.json']);
  const pr = prClient();
  const opts = { verificationRunner: verification().runner, pullRequestClient: pr.client, pushBranch: async () => {} };
  const initial = await runNativeImplementation(input, opts);
  const approval = { actor: 'supervisor', action: 'approve', gate: 'dependency-approval', revision: initial.dependency.fingerprint, decidedAt: new Date().toISOString() };
  const approved = await runNativeImplementation({ ...input, resume: initial, dependencyApproval: approval }, opts);
  const correctionWrites = { ...writes, green: {
    writes: [{ path: 'src/feature.js', content: 'export function feature() { return "new revision"; }\n' }], text: 'correction',
  }};
  const corrected = await runNativeImplementation({ ...input,
    acp: { ...input.acp, env: { ...input.acp.env, FAKE_ACP_IMPLEMENTATION: JSON.stringify(correctionWrites) } },
    resume: { ...approved, checkpoints: {} }, correctionHeadSha: approved.commitSha, dependencyApproval: approval,
  }, opts);
  assert.equal(corrected.status, 'dependency-approval-required');
  assert.notEqual(corrected.dependency.fingerprint, approval.revision);
  assert.equal(corrected.dependency.approval, undefined);
  assert.equal(pr.state.createAttempts, 1);
  assert.notEqual(corrected.checkpoints.green.workspaceRevision.commitSha, approved.commitSha);
});

test('a correction round restores its red checkpoint from durable evidence instead of a surviving checkout', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const { resumeCorrectionCheckpoints } = await import('../dist/implementation-store.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-correction-recovery-'));
  const input = inputFor(repo, workspaceRoot, writes);
  const verify = verification();
  const pr = prClient();
  const opts = { verificationRunner: verify.runner, pullRequestClient: pr.client, pushBranch: async () => {} };
  const first = await runNativeImplementation(input, opts);
  const correctionKey = `ci:1:${first.commitSha}`;
  const changedRed = { ...writes.red, writes: [{ ...writes.red.writes[0], content: writes.red.writes[0].content + '// correction test\n' }] };
  const correctionInput = {
    ...input, correctionHeadSha: first.commitSha, correctionKey,
    acp: { ...input.acp, env: { ...input.acp.env, FAKE_ACP_IMPLEMENTATION: JSON.stringify({
      red: changedRed, green: { ...writes.green, writes: [{ ...writes.green.writes[0], content: 'export function feature() { return "fixed"; }\n' }] },
    }) } },
    resume: { ...first, checkpoints: {} },
  };
  let saved;
  await assert.rejects(() => runNativeImplementation(correctionInput, {
    ...opts, onCheckpoint: async (checkpoint, state) => {
      assert.equal(checkpoint.correctionKey, correctionKey);
      saved = { ...first, ...state, planSha256: input.plan.planSha256 };
      throw new Error('worker lost after correction red');
    },
  }), /worker lost/);
  await rm(first.workspace, { recursive: true, force: true });
  await assert.rejects(() => runNativeImplementation({ ...input, resume: saved }, opts), /different correction round/);
  assert.deepEqual(resumeCorrectionCheckpoints(saved, input.plan.planSha256, `ci:2:${first.commitSha}`), {});
  const result = await runNativeImplementation({ ...correctionInput, resume: {
    ...saved, checkpoints: resumeCorrectionCheckpoints(saved, input.plan.planSha256, correctionKey),
  } }, opts);
  assert.equal(result.pullRequest.number, first.pullRequest.number);
  assert.deepEqual(verify.calls, ['red', 'green', 'red', 'green']);
  assert.equal(result.checkpoints.red.workspaceRevision.commitSha, saved.checkpoints.red.workspaceRevision.commitSha);
  assert.notEqual(result.commitSha, first.commitSha);
  // A Jira edit can rerun the normal implementation activity with the same
  // plan. Its already delivered correction is valid, but no phase is replayed.
  await rm(result.workspace, { recursive: true, force: true });
  const reused = await runNativeImplementation({
    ...input, acp: { ...input.acp, command: '/missing-agent' }, resume: result,
  }, opts);
  assert.equal(reused.commitSha, result.commitSha);
  assert.equal(reused.pullRequest.number, result.pullRequest.number);
  assert.deepEqual(verify.calls, ['red', 'green', 'red', 'green']);
});

test('confirmed missing build prerequisite blocks before push and cannot be mistaken for TDD red', async () => {
  const { runNativeImplementation, BuildPrerequisiteBlocked } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes, { buildPrerequisiteProposalsEnabled: true });
  const calls = [];
  const pr = prClient();
  await assert.rejects(() => runNativeImplementation(input, {
    verificationRunner: async phase => {
      calls.push(phase);
      return {
        status: 'failed', detail: 'untrusted diagnostic with synthetic-secret',
        testsPassed: null, testsFailed: null,
        evidencePath: '/private/evidence/' + calls.length, evidenceSha256: String(calls.length).repeat(64),
        buildPrerequisiteFingerprint: 'a'.repeat(64),
      };
    },
    pullRequestClient: pr.client,
    pushBranch: async () => { assert.fail('Blocked checkpoint cannot publish'); },
  }), error => {
    assert.ok(error instanceof BuildPrerequisiteBlocked);
    assert.equal(error.fingerprint, 'a'.repeat(64));
    assert.doesNotMatch(error.message, /synthetic-secret|private/);
    return true;
  });
  assert.deepEqual(calls, ['red', 'red']);
  assert.equal(pr.state.createAttempts, 0);
});

test('ordinary failing tests do not cause a prerequisite retry or proposal', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes, { buildPrerequisiteProposalsEnabled: true });
  const calls = [];
  const verify = verification();
  const result = await runNativeImplementation(input, {
    verificationRunner: async phase => {
      calls.push(phase);
      return { ...await verify.runner(phase), ...(phase === 'red' ? { buildPrerequisiteFingerprint: 'a'.repeat(64) } : {}) };
    },
    pullRequestClient: prClient().client,
    pushBranch: async () => {},
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(calls, ['red', 'green']);
});

test('a confirmed correction-phase prerequisite calls the supervisor proposal seam once and preserves the existing PR', async () => {
  const { runNativeImplementation, BuildPrerequisiteBlocked } = await import('../dist/implementation.js');
  const { buildPrerequisiteHandling } = await import('../dist/verification-activities.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes);
  const pr = prClient();
  const first = await runNativeImplementation(input, {
    verificationRunner: verification().runner, pullRequestClient: pr.client, pushBranch: async () => {},
  });
  const phases = [];
  const notices = [];
  const handler = buildPrerequisiteHandling({
    async handleBuildPrerequisite(run, fingerprint, supervisor, step, index) {
      notices.push({ run, fingerprint, supervisor, step, index });
      return 'Linked inactive proposal PILOT-99; human resolution required.';
    },
  }, { supervisor: 'U123' }, input.run, 'independent-review', 7);
  await assert.rejects(() => runNativeImplementation({
    ...input, correctionHeadSha: first.commitSha, correctionKey: 'review:1:' + first.commitSha,
    resume: { ...first, checkpoints: {} }, buildPrerequisiteProposalsEnabled: handler.enabled,
  }, {
    onConfirmedBuildPrerequisite: handler.onConfirmed,
    verificationRunner: async phase => {
      phases.push(phase);
      return {
        status: 'failed', detail: 'private synthetic diagnostic',
        testsPassed: null, testsFailed: null,
        evidencePath: '/private/evidence/' + phases.length, evidenceSha256: String(phases.length).repeat(64),
        buildPrerequisiteFingerprint: 'b'.repeat(64),
      };
    },
    pullRequestClient: pr.client,
    pushBranch: async () => { assert.fail('blocked correction cannot push'); },
  }), error => {
    assert.ok(error instanceof BuildPrerequisiteBlocked);
    assert.match(error.message, /PILOT-99/);
    assert.doesNotMatch(error.message, /private synthetic/);
    return true;
  });
  assert.deepEqual(phases, ['red', 'red']);
  assert.deepEqual(notices, [{ run: input.run, fingerprint: 'b'.repeat(64), supervisor: 'U123', step: 'independent-review', index: 7 }]);
  assert.equal(pr.state.created.length, 1);
  assert.equal(pr.state.createAttempts, 1);
  assert.equal(first.pullRequest.number, 42);
});

test('a non-reproducible diagnostic never queues a build prerequisite proposal', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const input = inputFor(repo, workspaceRoot, writes, { buildPrerequisiteProposalsEnabled: true });
  const calls = [];
  await assert.rejects(() => runNativeImplementation(input, {
    verificationRunner: async phase => {
      calls.push(phase);
      return {
        status: 'failed', detail: 'private synthetic diagnostic', testsPassed: null, testsFailed: null,
        evidencePath: '/private/evidence/' + calls.length, evidenceSha256: String(calls.length).repeat(64),
        buildPrerequisiteFingerprint: String(calls.length).repeat(64),
      };
    },
    onConfirmedBuildPrerequisite: async () => assert.fail('Unconfirmed diagnosis must not propose'),
    pullRequestClient: prClient().client, pushBranch: async () => assert.fail('No publish'),
  }), /not reproducible/);
  assert.deepEqual(calls, ['red', 'red']);
});

test('successful-looking green checkpoint without actual test evidence cannot publish', async () => {
  const { runNativeImplementation } = await import('../dist/implementation.js');
  const repo = await repository();
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'erwin-native-workspaces-'));
  const pr = prClient();
  await assert.rejects(() => runNativeImplementation(inputFor(repo, workspaceRoot, writes), {
    verificationRunner: async phase => phase === 'red' ? verification().runner(phase)
      : { status: 'succeeded', evidencePath: null, evidenceSha256: null, testsPassed: null, testsFailed: null, detail: 'no tests ran' },
    pullRequestClient: pr.client, pushBranch: async () => assert.fail('must not push without evidence'),
  }), /green TDD checkpoint.*evidence|green TDD checkpoint did not pass/i);
  assert.equal(pr.state.createAttempts, 0);
});

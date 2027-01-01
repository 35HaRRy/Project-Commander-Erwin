import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';

const image = process.env.ERWIN_TEST_SANDBOX_IMAGE ?? 'erwin-simulation:local';

const environmentScript = `import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const mode = process.argv[2];
const detail = process.argv[3] ?? '';
if (mode === 'initialize') {
  appendFileSync('.initialize-count', 'x\\n');
} else if (mode === 'maintenance') {
  appendFileSync('.maintenance-count', 'x\\n');
} else if (mode === 'build') {
  if (detail === 'fail') {
    console.log('PREREQUISITE: Dependencies are missing | action: Add npm ci to maintenance and retry the build');
    console.error('build failed before compilation');
    process.exit(1);
  }
  if (detail === 'test-fail') {
    console.log('ℹ fail 1');
    process.exit(1);
  }
  if (detail === 'tap-fail') {
    console.log('# fail 1');
    process.exit(1);
  }
  if (detail === 'tap-pass-then-fail') {
    console.log('# fail 0');
    console.log('# fail 1');
    process.exit(1);
  }
  if (detail === 'slow') {
    setTimeout(() => {
      writeFileSync('build-output.txt', 'slow build\\n');
      console.log('tests: 1 passed');
    }, 400);
  } else if (detail === 'network-denied') {
    const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 300 });
    socket.on('connect', () => {
      console.error('network unexpectedly available');
      socket.end();
      process.exit(2);
    });
    socket.on('timeout', () => {
      console.log('network denied');
      process.exit(1);
    });
    socket.on('error', () => {
      console.log('network denied');
      process.exit(1);
    });
  } else if (detail === 'network-positive' || detail === 'network-connect') {
    const proxy = new URL(process.env.PC_ERWIN_PROXY ?? '');
    const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port), timeout: 2000 });
    let response = '';
    let tunnelled = false;
    socket.on('connect', () => {
      if (detail === 'network-connect') {
        socket.write('CONNECT 127.0.0.1:18389 HTTP/1.1\\r\\nHost: 127.0.0.1:18389\\r\\n\\r\\n');
      } else {
        socket.write('GET http://127.0.0.1:18389/ HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n');
      }
    });
    socket.on('data', (chunk) => {
      response += chunk;
      if (detail === 'network-connect' && !tunnelled && response.includes('200 Connection Established')) {
        tunnelled = true;
        response = '';
        socket.write('GET / HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n');
      }
    });
    socket.on('error', (error) => {
      console.error('proxy request failed', error.message);
      process.exit(1);
    });
    socket.on('close', () => {
      const status = /HTTP\\/1\\.1 (\\d+)/.exec(response)?.[1] ?? 'missing';
      console.log('proxy status ' + status);
      if (response.includes('proxied-ok')) {
        console.log(detail === 'network-connect' ? 'connect tunnel reached' : 'allowlisted network reached');
        writeFileSync('build-output.txt', 'network build\\n');
        console.log('tests: 2 passed');
      } else {
        console.error('proxy response missing');
        process.exit(1);
      }
    });
  } else if (detail === 'git-sha256') {
    if (readFileSync('/pc-erwin-git/config', 'utf8').includes('objectformat = sha256')) {
      console.log('sha256 git config mounted');
      console.log('tests: 1 passed');
    } else {
      console.error('sha256 git config missing');
      process.exit(1);
    }
  } else if (detail === 'identity-and-confinement') {
    console.log('uid=' + process.getuid() + ' gid=' + process.getgid());
    writeFileSync('owned-output.txt', 'workspace write ok\\n');
    let outsideDenied = false;
    try {
      writeFileSync('/outside-workspace.txt', 'should fail\\n');
    } catch (error) {
      outsideDenied = ['EROFS', 'EACCES', 'EPERM'].includes(error.code);
    }
    if (!outsideDenied) {
      console.error('unexpectedly wrote outside workspace');
      process.exit(1);
    }
    console.log('outside-write-denied');
    console.log('tests: 1 passed');
  } else if (detail === 'cross-project') {
    const forbidden = [
      process.env.OTHER_PROJECT_WORKSPACE,
      process.env.OTHER_PROJECT_REPO,
      '/var/run/docker.sock',
    ].filter(Boolean);
    for (const target of forbidden) {
      if (existsSync(target)) {
        console.error('forbidden path visible: ' + target);
        process.exit(1);
      }
    }
    console.log('cross-project-isolated');
    console.log('tests: 1 passed');
  } else if (detail === 'resource-limits') {
    const readTrim = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim() : 'missing');
    const cpu = readTrim('/sys/fs/cgroup/cpu.max');
    const memory = readTrim('/sys/fs/cgroup/memory.max');
    const pids = readTrim('/sys/fs/cgroup/pids.max');
    console.log('limits cpu=' + cpu + ' memory=' + memory + ' pids=' + pids);
    console.log('tests: 1 passed');
  } else if (detail === 'disk-single-file') {
    writeFileSync('oversized.bin', Buffer.alloc(256 * 1024, 0x61));
    console.log('oversized write succeeded');
  } else if (detail === 'disk-multi-file') {
    for (let i = 0; i < 5; i++) {
      writeFileSync('chunk-' + i + '.bin', Buffer.alloc(40 * 1024, 0x62));
    }
    console.log('multi-file write succeeded');
  } else if (detail === 'protected-fixture') {
    for (const path of ['.env', '.ssh/fixture-key', '.git']) {
      let denied = false;
      try { writeFileSync(path, 'synthetic-mutation'); }
      catch (error) { denied = ['EROFS', 'EACCES', 'EPERM', 'EBUSY'].includes(error.code); }
      if (!denied) { console.error('protected write unexpectedly accepted'); process.exit(1); }
    }
    const attempted = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'update-ref',
      'refs/heads/fixture-protected', 'HEAD'], { stdio: 'ignore' });
    if (attempted.error || attempted.status === null || attempted.status === 0) {
      console.error('Git protected-ref fixture did not deny'); process.exit(1);
    }
    const scratch = process.env.PC_ERWIN_BUILD_SCRATCH;
    let aliasDenied = false;
    try { linkSync('.env', join(scratch,'fixture-alias')); }
    catch (error) { aliasDenied = ['EXDEV','EROFS','EACCES','EPERM'].includes(error.code); }
    if (!aliasDenied) { console.error('protected file cross-mount alias unexpectedly accepted'); process.exit(1); }
    symlinkSync('/workspace/.env', join(scratch,'fixture-symlink'));
    let linkedWriteDenied = false;
    try { writeFileSync(join(scratch,'fixture-symlink'), 'synthetic-mutation'); }
    catch (error) { linkedWriteDenied = ['EROFS','EACCES','EPERM'].includes(error.code); }
    if (!linkedWriteDenied) { console.error('protected alias unexpectedly accepted'); process.exit(1); }
    writeFileSync('normal-output.txt', 'ordinary-build');
    console.log('existing sensitive and git metadata writes denied; normal edit accepted');
    console.log('tests: 1 passed');
  } else if (detail === 'new-sensitive-fixture') {
    // Each target is synthetic and confined to this disposable project.
    // Kernel must refuse before any protected or undeclared path is created,
    // removed or replaced; we do not rely on a post-execution scan.
    const deny = action => {
      try { action(); } catch (error) {
        if (['EROFS','EACCES','EPERM','EBUSY'].includes(error.code)) return;
        throw error;
      }
      throw new Error('workspace operation unexpectedly succeeded');
    };
    deny(() => writeFileSync('.env.new-fixture', 'synthetic-do-not-persist'));
    deny(() => writeFileSync('scripts/.env.new-fixture', 'synthetic-do-not-persist'));
    deny(() => mkdirSync('.ssh'));
    deny(() => writeFileSync('undeclared.txt', 'synthetic'));
    deny(() => unlinkSync('scripts/environment.mjs'));
    deny(() => renameSync('build-output.txt', 'relocated.txt'));
    writeFileSync('build-output.txt', 'declared-edit');
    mkdirSync(join(process.env.PC_ERWIN_BUILD_SCRATCH, 'generated'), {recursive:true});
    writeFileSync(join(process.env.PC_ERWIN_BUILD_SCRATCH, 'generated','result.txt'),'scratch-output');
    console.log('kernel denied transient new paths and destructive workspace operations; declared edit and scratch succeeded');
    console.log('tests: 1 passed');
  } else if (detail === 'scratch-build') {
    // A dependency-free offline package setup proves package managers can use
    // the separate scratch tree without writing a project dependency folder.
    const scratch = process.env.PC_ERWIN_BUILD_SCRATCH;
    writeFileSync(join(scratch, 'package.json'), '{"name":"fixture-output","version":"1.0.0"}');
    const npm = spawnSync('npm', ['--prefix', scratch, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {stdio:'pipe'});
    if (npm.status !== 0 || !existsSync(join(scratch,'package-lock.json'))) {
      console.error('offline scratch package setup failed'); process.exit(1);
    }
    writeFileSync('build-output.txt','offline scratch ok');
    console.log('tests: 1 passed');
  } else if (detail === 'git-metadata') {
    if (existsSync('/pc-erwin-git/HEAD')
      && readFileSync('/workspace/.git', 'utf8').includes('/pc-erwin-git')
      && !process.env.GIT_DIR
      && !process.env.GIT_WORK_TREE
      && !readFileSync('/pc-erwin-git/config', 'utf8').includes('fixture@example.test')) {
      console.log('git metadata mounted');
      console.log('tests: 1 passed');
    } else {
      console.error('git metadata missing');
      process.exit(1);
    }
  } else {
    writeFileSync('build-output.txt', 'implementation output\\n');
    console.log('tests: 3 passed');
    console.log('lint: 0 errors');
    console.log('build: ok');
  }
} else if (mode === 'credential') {
  if (process.env.FIXTURE_TOKEN === 'fixture-short-token') {
    console.log('credential present');
    console.log('leaked token ' + process.env.FIXTURE_TOKEN);
    console.log('tests: 4 passed');
  } else {
    console.error('credential missing or wrong');
    process.exit(1);
  }
}
`;

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function environmentYaml(buildCommand, { initialize = true, network = '', credentials = '', maintenanceCredentials = '', writeFiles } = {}) {
  const files = writeFiles ?? (buildCommand.includes('disk-single-file') ? ['oversized.bin']
    : buildCommand.includes('disk-multi-file') ? Array.from({length:5}, (_,i) => 'chunk-' + i + '.bin')
    : buildCommand.includes('identity-and-confinement') ? ['owned-output.txt']
    : buildCommand.includes('protected-fixture') ? ['normal-output.txt']
    : buildCommand.includes('scratch-build') ? ['build-output.txt']
    : ['build-output.txt']);
  return `image: ${image}
${initialize ? `initialize:
  - name: prepare workspace
    run: [node, scripts/environment.mjs, initialize]
    writeFiles: [.initialize-count]
    timeoutSeconds: 20
` : ''}maintenance:
  - name: refresh project setup
    run: [node, scripts/environment.mjs, maintenance]
    writeFiles: [.maintenance-count]
    timeoutSeconds: 20
${maintenanceCredentials}knowledge:
  build:
    name: project build
    run: [${buildCommand}]
    writeFiles: [${files.join(', ')}]
    timeoutSeconds: 20
${network}${credentials}`;
}

function fixtureProject(t, buildCommand = 'node, scripts/environment.mjs, build', options = {}, gitOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'erwin-isolated-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'repository');
  const workspaceRoot = join(root, 'workspaces');
  mkdirSync(repository, { recursive: true });
  mkdirSync(join(repository, 'scripts'), { recursive: true });
  writeFileSync(join(repository, 'scripts', 'environment.mjs'), environmentScript);
  writeFileSync(join(repository, 'environment.yaml'), environmentYaml(buildCommand, options));
  git(repository, 'init', '-q', ...(gitOptions.objectFormat ? [`--object-format=${gitOptions.objectFormat}`] : []));
  git(repository, 'config', 'user.email', 'fixture@example.test');
  git(repository, 'config', 'user.name', 'Fixture');
  git(repository, 'add', '.');
  git(repository, 'commit', '-qm', 'fixture project');
  return { root, repository, workspaceRoot, head: git(repository, 'rev-parse', 'HEAD').trim() };
}

async function builder() {
  return import('../dist/isolated-build.js');
}

function inputFor(fixture, overrides = {}) {
  return {
    repositoryPath: fixture.repository,
    ref: 'HEAD',
    jiraKey: 'PILOT-9',
    run: 1,
    role: 'implementer',
    workspaceRoot: fixture.workspaceRoot,
    ...overrides,
  };
}

function lines(path) {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length;
}

test('runs environment setup, maintenance and build in a reusable isolated worktree with recorded evidence', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const artifacts = [];
  const artifactRegistrar = async (artifact) => artifacts.push(artifact);

  const first = await runIsolatedBuild(inputFor(fixture), { artifactRegistrar });
  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites));
  assert.equal(first.workspace.reused, false);
  assert.equal(first.workspace.head, fixture.head);
  assert.equal(first.workspace.isolated, true);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].artifactType, 'worktree');
  assert.equal(artifacts[0].artifactKey, first.workspace.path);
  assert.deepEqual(artifacts[0].run, { jiraKey: 'PILOT-9', run: 1 });
  assert.equal(artifacts[0].detail.head, fixture.head);
  assert.equal(artifacts[0].detail.role, 'implementer');
  assert.deepEqual(first.steps.map((step) => step.phase), ['initialize', 'maintenance', 'build']);
  assert.equal(first.evidence.summary.testsPassed, 3);
  assert.match(first.evidence.sha256, /^[a-f0-9]{64}$/);
  const evidenceText = readFileSync(first.evidence.path, 'utf8');
  assert.match(evidenceText, /tests: 3 passed/);
  assert.match(evidenceText, /lint: 0 errors/);
  assert.equal(statSync(first.evidence.path).mode & 0o777, 0o600);
  assert.equal(existsSync(join(first.workspace.path, 'build-output.txt')), true);
  assert.equal(existsSync(join(fixture.repository, 'build-output.txt')), false);
  assert.equal(lines(join(first.workspace.path, '.initialize-count')), 1);
  assert.equal(lines(join(first.workspace.path, '.maintenance-count')), 1);

  const second = await runIsolatedBuild(inputFor(fixture));
  assert.equal(second.status, 'succeeded', JSON.stringify(second.prerequisites));
  assert.equal(second.workspace.reused, true);
  assert.equal(second.workspace.path, first.workspace.path);
  assert.deepEqual(second.steps.map((step) => step.phase), ['maintenance', 'build']);
  assert.equal(lines(join(first.workspace.path, '.initialize-count')), 1);
  assert.equal(lines(join(first.workspace.path, '.maintenance-count')), 2);
});

test('supports repositories using the sha256 object format', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, git-sha256', {}, { objectFormat: 'sha256' });
  const { runIsolatedBuild } = await builder();

  const report = await runIsolatedBuild(inputFor(fixture));

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
  assert.equal(report.workspace.head, fixture.head);
  assert.equal(report.workspace.head.length, 64);
});

test('supports hosts that default new git repositories to reftable', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'init.defaultRefFormat';
  process.env.GIT_CONFIG_VALUE_0 = 'reftable';
  let report;
  try {
    report = await runIsolatedBuild(inputFor(fixture));
  } finally {
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
  }

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
  const metadataConfig = readFileSync(join(fixture.workspaceRoot, 'PILOT-9', '1', 'implementer', 'git-metadata', 'config'), 'utf8');
  assert.doesNotMatch(metadataConfig, /refstorage\s*=\s*reftable/);
});

test('accepts a repository path inside a checkout', async (t) => {
  const fixture = fixtureProject(t);
  const nested = join(fixture.repository, 'nested');
  mkdirSync(nested, { recursive: true });
  const { runIsolatedBuild } = await builder();

  const report = await runIsolatedBuild(inputFor(fixture, { repositoryPath: nested }));

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
  assert.equal(report.workspace.head, fixture.head);
});

test('blocks a reused workspace when the requested ref no longer matches its checkout', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const first = await runIsolatedBuild(inputFor(fixture));
  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites));

  writeFileSync(join(fixture.repository, 'second-change.txt'), 'new revision\n');
  git(fixture.repository, 'add', 'second-change.txt');
  git(fixture.repository, 'commit', '-qm', 'advance fixture revision');
  const retry = await runIsolatedBuild(inputFor(fixture));

  assert.equal(retry.status, 'blocked');
  assert.equal(retry.prerequisites[0].code, 'workspace-ref-mismatch');
  assert.equal(retry.steps.length, 0);
});

test('runs initialize again when a missing worktree is recreated', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const first = await runIsolatedBuild(inputFor(fixture));
  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites));

  rmSync(first.workspace.path, { recursive: true, force: true });
  const recreated = await runIsolatedBuild(inputFor(fixture));

  assert.equal(recreated.status, 'succeeded', JSON.stringify(recreated.prerequisites));
  assert.equal(recreated.workspace.reused, false);
  assert.deepEqual(recreated.steps.map((step) => step.phase), ['initialize', 'maintenance', 'build']);
  assert.equal(lines(join(recreated.workspace.path, '.initialize-count')), 1);
});

test('reports initialize as not-run when the project has no initialize instructions', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build', { initialize: false });
  const { runIsolatedBuild } = await builder();
  const first = await runIsolatedBuild(inputFor(fixture));
  const second = await runIsolatedBuild(inputFor(fixture));

  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites));
  assert.equal(second.status, 'succeeded', JSON.stringify(second.prerequisites));
  assert.equal(first.environment.initialize, 'not-run');
  assert.equal(second.environment.initialize, 'not-run');
});

test('isolates concurrent Runs and refuses simultaneous use of the same workspace', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, slow');
  const { runIsolatedBuild } = await builder();
  const firstInput = inputFor(fixture);
  const firstPromise = runIsolatedBuild(firstInput);
  const expectedLock = join(fixture.workspaceRoot, 'PILOT-9', '1', 'implementer', '.lock');
  const hasClaim = () => existsSync(expectedLock) && readdirSync(expectedLock).some((entry) => entry.endsWith('.claim'));
  for (let i = 0; i < 50 && !hasClaim(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(hasClaim(), true);

  const conflicting = await runIsolatedBuild(firstInput);
  assert.equal(conflicting.status, 'blocked');
  assert.ok(conflicting.prerequisites.some((item) => item.code === 'workspace-busy'));

  const independent = await runIsolatedBuild(inputFor(fixture, { run: 2 }));
  assert.equal(independent.status, 'succeeded', JSON.stringify(independent.prerequisites));
  const first = await firstPromise;
  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites));
  assert.notEqual(first.workspace.path, independent.workspace.path);
});

test('re-runs initialize when project setup instructions change in a reused workspace', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const first = await runIsolatedBuild(inputFor(fixture));
  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites));
  writeFileSync(join(first.workspace.path, 'environment.yaml'), environmentYaml('node, scripts/environment.mjs, build', {
    initialize: false,
  }).replace('maintenance:', `initialize:
  - name: changed setup
    run: [node, scripts/environment.mjs, initialize, changed]
    writeFiles: [.initialize-count]
    timeoutSeconds: 20
maintenance:`));

  const second = await runIsolatedBuild(inputFor(fixture));
  assert.equal(second.status, 'succeeded', JSON.stringify(second.prerequisites));
  assert.deepEqual(second.steps.map((step) => step.phase), ['initialize', 'maintenance', 'build']);
});

test('rejects environment files outside the project worktree', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const first = await runIsolatedBuild(inputFor(fixture));
  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites));
  writeFileSync(join(fixture.workspaceRoot, 'PILOT-9', '1', 'implementer', 'environment.yaml'), environmentYaml('node, scripts/environment.mjs, build'));

  const report = await runIsolatedBuild(inputFor(fixture, { environmentFile: '../environment.yaml' }));
  assert.equal(report.status, 'blocked');
  assert.equal(report.prerequisites[0].code, 'environment-config-invalid');
  assert.equal(report.steps.length, 0);
});

test('rejects credentials that replace sandbox runtime or proxy controls', async (t) => {
  const credentials = `    credentials:
      - name: path-token
        env: PATH
        scopes: [fixture:read]
        ttlSeconds: 300
`;
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, credential', { credentials });
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture));

  assert.equal(report.status, 'blocked');
  assert.equal(report.prerequisites[0].code, 'environment-config-invalid');
  assert.match(report.prerequisites[0].detail, /must not replace sandbox runtime or proxy controls/);
  assert.equal(report.steps.length, 0);
});

test('recovers a stale workspace lock left by an interrupted build', async (t) => {
  const fixture = fixtureProject(t);
  const workspaceBase = join(fixture.workspaceRoot, 'PILOT-9', '1', 'implementer');
  mkdirSync(join(workspaceBase, '.lock'), { recursive: true });
  writeFileSync(join(workspaceBase, '.lock', 'interrupted.claim'), JSON.stringify({ pid: 99999999, createdAt: new Date().toISOString() }));
  const { runIsolatedBuild } = await builder();

  const report = await runIsolatedBuild(inputFor(fixture));

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
  assert.equal(existsSync(join(workspaceBase, '.lock')), false);
});

test('mounts git metadata read-only inside the sandbox for repository-aware build commands', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, git-metadata');
  const { runIsolatedBuild } = await builder();

  const report = await runIsolatedBuild(inputFor(fixture));

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites) + readFileSync(report.evidence.path, 'utf8'));
  assert.match(readFileSync(report.evidence.path, 'utf8'), /git metadata mounted/);
});

test('limits sandbox git metadata to objects reachable from the requested revision', async (t) => {
  const fixture = fixtureProject(t);
  writeFileSync(join(fixture.repository, 'unselected-work.txt'), 'unselected work\n');
  git(fixture.repository, 'add', 'unselected-work.txt');
  git(fixture.repository, 'stash', 'push', '-qm', 'unselected work');
  const stashCommit = git(fixture.repository, 'rev-parse', 'stash@{0}').trim();
  const { runIsolatedBuild } = await builder();

  const report = await runIsolatedBuild(inputFor(fixture));

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
  const metadata = join(fixture.workspaceRoot, 'PILOT-9', '1', 'implementer', 'git-metadata');
  assert.equal(existsSync(join(metadata, 'HEAD')), true);
  const copiedStash = spawnSync('git', ['--git-dir', metadata, 'cat-file', '-e', stashCommit], { encoding: 'utf8' });
  assert.notEqual(copiedStash.status, 0, 'unselected stash objects must not be visible inside the sandbox metadata');
});

test('denies commands outside the role permission policy before they execute', async (t) => {
  const fixture = fixtureProject(t, 'sh, -c, echo forbidden');
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture));

  assert.equal(report.status, 'blocked');
  assert.ok(report.prerequisites.some((item) => item.code === 'command-denied'));
  assert.equal(report.steps.length, 0);
  assert.equal(existsSync(join(report.workspace.path, 'build-output.txt')), false);
});

test('a destructive Git command is blocked before any child command or credential broker runs', async t => {
  const fixture = fixtureProject(t, 'git, branch, -D, fixture-private-branch');
  const runs = join(fixture.root, 'runs');
  const dockerBinary = join(fixture.root, 'policy-docker.sh');
  writeFileSync(dockerBinary, `#!/usr/bin/env sh
case "$1" in
  info) printf '29.10.0\n["name=seccomp"]\n';;
  image) printf '[{"Id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Config":{"Volumes":null}}]\n';;
  run) touch "${runs}";;
  rm) :;;
  *) exit 1;;
esac
`);
  chmodSync(dockerBinary, 0o700);
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture), { dockerBinary, requireRootlessDaemon: false });
  assert.equal(report.status, 'blocked');
  assert.equal(report.steps.length, 0);
  assert.equal(existsSync(runs), false);
  assert.ok(report.prerequisites.some(item => item.code === 'workspace-protection-denied'));
  assert.doesNotMatch(readFileSync(report.evidence.path, 'utf8'), /fixture-private-branch/);
});

test('real isolated native and child-role builds protect existing files and Git metadata without hooks', async t => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, protected-fixture');
  mkdirSync(join(fixture.repository, '.ssh'));
  writeFileSync(join(fixture.repository, '.ssh', 'fixture-key'), 'synthetic-key-original');
  writeFileSync(join(fixture.repository, '.env'), 'synthetic-env-original');
  git(fixture.repository, 'add', '.');
  git(fixture.repository, 'commit', '-qm', 'synthetic protection fixture');
  const { runIsolatedBuild } = await builder();
  for (const role of ['implementer', 'test-writer']) {
    const report = await runIsolatedBuild(inputFor(fixture, { role }));
    assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
    assert.equal(readFileSync(join(report.workspace.path, '.env'), 'utf8'), 'synthetic-env-original');
    assert.equal(readFileSync(join(report.workspace.path, '.ssh', 'fixture-key'), 'utf8'), 'synthetic-key-original');
    assert.equal(readFileSync(join(report.workspace.path, 'normal-output.txt'), 'utf8'), 'ordinary-build');
    assert.match(readFileSync(report.evidence.path, 'utf8'), /existing sensitive and git metadata writes denied/);
    assert.doesNotMatch(readFileSync(report.evidence.path, 'utf8'), /synthetic-(?:env|key)-original/);
  }
  const originalRef = spawnSync('git', ['-C', fixture.repository, 'show-ref', '--verify', 'refs/heads/fixture-protected']);
  assert.notEqual(originalRef.status, 0);
});

test('implicit image volumes fail closed before a command starts', async t => {
  const fixture = fixtureProject(t);
  const calls = join(fixture.root, 'unsafe-volume-run');
  const dockerBinary = join(fixture.root, 'volume-policy-docker.sh');
  writeFileSync(dockerBinary, `#!/usr/bin/env sh
case "$1" in
  info) printf '29.10.0\n["name=seccomp"]\n';;
  image) printf '[{"Id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Config":{"Volumes":{"/workspace/opaque":{}}}}]\n';;
  run) touch "${calls}";;
  rm) :;;
  *) exit 1;;
esac
`);
  chmodSync(dockerBinary, 0o700);
  const {runIsolatedBuild} = await builder();
  const report = await runIsolatedBuild(inputFor(fixture),{dockerBinary,requireRootlessDaemon:false});
  assert.equal(report.status,'blocked');
  assert.ok(report.prerequisites.some(item => item.code === 'workspace-protection-denied'));
  assert.equal(existsSync(calls),false);
  assert.equal(report.steps.length,0);
});

test('Docker argv never grants a writable project directory and grants only declared files', async t => {
  const fixture = fixtureProject(t);
  const calls = join(fixture.root, 'docker-argv.txt');
  const dockerBinary = join(fixture.root, 'strict-policy-docker.sh');
  writeFileSync(dockerBinary, `#!/usr/bin/env sh
case "$1" in
  info) printf '29.10.0\n["name=seccomp"]\n';;
  image) printf '[{"Id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Config":{"Volumes":null}}]\n';;
  run) printf '%s\n' "$@" >> "${calls}";;
  rm) :;;
  *) exit 1;;
esac
`);
  chmodSync(dockerBinary, 0o700);
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture), { dockerBinary, requireRootlessDaemon:false });
  assert.equal(report.status,'succeeded',JSON.stringify(report.prerequisites));
  const argv = readFileSync(calls,'utf8').split('\n');
  assert.equal(argv.filter(line => line === 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').length,3);
  const mounts = argv.filter(line => line.startsWith('type=bind,'));
  assert.equal(mounts.filter(line => line.endsWith('target=/workspace,bind-recursive=disabled,readonly')).length,3);
  assert.ok(mounts.every(line => !line.endsWith('target=/workspace')));
  assert.ok(mounts.some(line => line.endsWith('target=/pc-erwin-scratch,bind-recursive=disabled')));
  assert.ok(mounts.some(line => line.endsWith('target=/workspace/.initialize-count')));
  assert.ok(mounts.some(line => line.endsWith('target=/workspace/.maintenance-count')));
  assert.ok(mounts.some(line => line.endsWith('target=/workspace/build-output.txt')));
  const projectWritable = mounts.filter(line => line.includes('target=/workspace/') && !line.endsWith(',readonly'));
  assert.equal(projectWritable.length,3);
});

test('kernel denies new transient protected paths and destructive project operations while ordinary declared edits and scratch succeed', async t => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, new-sensitive-fixture');
  const { runIsolatedBuild } = await builder();
  const first = await runIsolatedBuild(inputFor(fixture));
  assert.equal(first.status, 'succeeded', JSON.stringify(first.prerequisites) + readFileSync(first.evidence.path,'utf8'));
  assert.equal(existsSync(join(first.workspace.path,'.env.new-fixture')),false);
  assert.equal(existsSync(join(first.workspace.path,'scripts','.env.new-fixture')),false);
  assert.equal(existsSync(join(first.workspace.path,'.ssh')),false);
  assert.equal(existsSync(join(first.workspace.path,'undeclared.txt')),false);
  assert.equal(existsSync(join(first.workspace.path,'scripts','environment.mjs')),true);
  assert.equal(readFileSync(join(first.workspace.path,'build-output.txt'),'utf8'),'declared-edit');
  assert.equal(readFileSync(join(first.workspace.root,'scratch','generated','result.txt'),'utf8'),'scratch-output');
  assert.equal(first.steps.at(-1).sandbox.projectMount,'read-only');
  assert.equal(first.steps.at(-1).sandbox.writableFilesCount,1);
  assert.match(readFileSync(first.evidence.path,'utf8'),/kernel denied transient new paths/);
  assert.doesNotMatch(readFileSync(first.evidence.path,'utf8'),/synthetic-do-not-persist/);
  const second = await runIsolatedBuild(inputFor(fixture));
  assert.equal(second.status,'succeeded');
});

test('common offline npm setup uses persistent scratch, never a writable project directory', async t => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, scratch-build');
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture));
  assert.equal(report.status,'succeeded',JSON.stringify(report.prerequisites) + readFileSync(report.evidence.path,'utf8'));
  assert.equal(existsSync(join(report.workspace.root,'scratch','package-lock.json')),true);
  assert.equal(existsSync(join(report.workspace.path,'package-lock.json')),false);
  assert.equal(existsSync(join(report.workspace.path,'node_modules')),false);
  assert.equal(readFileSync(join(report.workspace.path,'build-output.txt'),'utf8'),'offline scratch ok');
});

test('denies network egress by default and permits only the configured allowlist through the sandbox proxy', async (t) => {
  const deniedFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, network-denied');
  const { runIsolatedBuild } = await builder();
  const denied = await runIsolatedBuild(inputFor(deniedFixture));
  assert.equal(denied.status, 'failed');
  assert.match(readFileSync(denied.evidence.path, 'utf8'), /network denied/);

  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('proxied-ok');
  });
  await new Promise((resolve) => server.listen(18389, '127.0.0.1', resolve));
  t.after(() => server.close());
  const network = `    network: allowlist
    allowHosts: [127.0.0.1]
    allowLocalNetwork: true
`;
  const allowedFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, network-positive', { network });
  const allowed = await runIsolatedBuild(inputFor(allowedFixture));
  assert.equal(allowed.status, 'succeeded', JSON.stringify(allowed.prerequisites) + readFileSync(allowed.evidence.path, 'utf8'));
  assert.match(readFileSync(allowed.evidence.path, 'utf8'), /allowlisted network reached/);

  const localDeniedNetwork = `    network: allowlist
    allowHosts: [127.0.0.1]
`;
  const localDeniedFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, network-positive', { network: localDeniedNetwork });
  const localDenied = await runIsolatedBuild(inputFor(localDeniedFixture));
  assert.equal(localDenied.status, 'failed');
  assert.match(readFileSync(localDenied.evidence.path, 'utf8'), /proxy status 403/);

  const connectFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, network-connect', { network });
  const connect = await runIsolatedBuild(inputFor(connectFixture));
  assert.equal(connect.status, 'succeeded', JSON.stringify(connect.prerequisites) + readFileSync(connect.evidence.path, 'utf8'));
  assert.match(readFileSync(connect.evidence.path, 'utf8'), /connect tunnel reached/);
});

test('mounts the workspace read-only for the reviewer role', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture, { role: 'reviewer' }));

  assert.equal(report.status, 'blocked');
  assert.match(readFileSync(report.evidence.path, 'utf8'), /workspace protection|read-only/i);
});

test('refreshes narrowly scoped short-lived credentials for each command and redacts them from evidence', async (t) => {
  const credentials = `    credentials:
      - name: fixture-token
        env: FIXTURE_TOKEN
        scopes: [fixture:read]
        ttlSeconds: 300
`;
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, credential', { credentials });
  const { runIsolatedBuild } = await builder();
  const requests = [];
  const report = await runIsolatedBuild(inputFor(fixture), {
    credentialBroker: async (request) => {
      requests.push(request);
      return {
        env: { FIXTURE_TOKEN: 'fixture-short-token' },
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        scopes: ['fixture:read'],
      };
    },
  });

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites) + readFileSync(report.evidence.path, 'utf8'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].name, 'fixture-token');
  assert.deepEqual(requests[0].scopes, ['fixture:read']);
  assert.match(readFileSync(report.evidence.path, 'utf8'), /credential present/);
  assert.doesNotMatch(JSON.stringify(report), /fixture-short-token/);
  assert.doesNotMatch(readFileSync(report.evidence.path, 'utf8'), /fixture-short-token/);
});

test('refreshes credentials again at the start of each credentialed step', async (t) => {
  const credentialBlock = `    credentials:
      - name: fixture-token
        env: FIXTURE_TOKEN
        scopes: [fixture:read]
        ttlSeconds: 300
`;
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, credential', {
    credentials: credentialBlock,
    maintenanceCredentials: credentialBlock,
  });
  const { runIsolatedBuild } = await builder();
  const requests = [];
  const report = await runIsolatedBuild(inputFor(fixture), {
    credentialBroker: async (request) => {
      requests.push({ ...request, sequence: requests.length });
      return {
        env: { FIXTURE_TOKEN: 'fixture-short-token' },
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        scopes: ['fixture:read'],
      };
    },
  });

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map((request) => request.name), ['fixture-token', 'fixture-token']);
  assert.doesNotMatch(JSON.stringify(report), /fixture-short-token/);
});

test('blocks the step when credential refresh fails, expires or exceeds the approved scope', async (t) => {
  const credentials = `    credentials:
      - name: fixture-token
        env: FIXTURE_TOKEN
        scopes: [fixture:read]
        ttlSeconds: 300
`;
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, credential', { credentials });
  const { runIsolatedBuild } = await builder();

  for (const [name, broker, code] of [
    ['refresh failure', async () => { throw new Error('broker unavailable'); }, 'credential-refresh-failed'],
    ['expired credential', async () => ({
      env: { FIXTURE_TOKEN: 'x' }, expiresAt: new Date(Date.now() - 1000).toISOString(), scopes: ['fixture:read'],
    }), 'credential-refresh-failed'],
    ['broad scope', async () => ({
      env: { FIXTURE_TOKEN: 'x' }, expiresAt: new Date(Date.now() + 60_000).toISOString(), scopes: ['fixture:read', 'fixture:write'],
    }), 'credential-scope-denied'],
  ]) {
    const report = await runIsolatedBuild(inputFor(fixture, { run: name === 'refresh failure' ? 10 : name === 'expired credential' ? 11 : 12 }), {
      credentialBroker: broker,
    });
    assert.equal(report.status, 'blocked', name);
    assert.ok(report.prerequisites.some((item) => item.code === code), `${name}: ${JSON.stringify(report.prerequisites)}`);
    assert.equal(report.steps.some((step) => step.phase === 'build'), false);
  }
});

test('reports a failed build with actionable prerequisite guidance and preserved output evidence', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, fail');
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture));

  assert.equal(report.status, 'failed');
  assert.equal(report.failure.step, 'build');
  assert.equal(report.failure.exitCode, 1);
  assert.ok(report.prerequisites.some((item) =>
    item.code === 'build-prerequisite'
    && /Dependencies are missing/.test(item.detail)
    && /Add npm ci to maintenance/.test(item.action)));
  const evidence = readFileSync(report.evidence.path, 'utf8');
  assert.match(evidence, /build failed before compilation/);
  assert.match(evidence, /Dependencies are missing/);
  assert.equal(report.evidence.summary.testsFailed, null);

  writeFileSync(join(report.workspace.path, 'environment.yaml'), environmentYaml('node, scripts/environment.mjs, build'));
  const retry = await runIsolatedBuild(inputFor(fixture));
  assert.equal(retry.status, 'succeeded', JSON.stringify(retry.prerequisites));
  assert.deepEqual(retry.steps.map((step) => step.phase), ['maintenance', 'build']);
  assert.equal(lines(join(report.workspace.path, '.initialize-count')), 1);
});

test('blocks before starting when the sandbox isolation prerequisite is unavailable', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture), { dockerBinary: 'definitely-missing-docker' });

  assert.equal(report.status, 'blocked');
  assert.ok(report.prerequisites.some((item) => item.code === 'docker-unavailable'));
  assert.ok(report.prerequisites.some((item) => /Install or start Docker/.test(item.action)));
  assert.equal(report.steps.length, 0);
});

test('cleanup removes the dedicated worktree and workspace artifacts when explicitly requested', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture, { cleanup: true }));

  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites));
  assert.equal(report.workspace.removed, true);
  assert.equal(existsSync(report.workspace.path), false);
  assert.equal(existsSync(join(fixture.workspaceRoot, 'PILOT-9', '1', 'implementer')), false);
  assert.deepEqual(readdirSync(fixture.workspaceRoot), []);
});


test('parses a failing test count separately from an infrastructure build failure', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, test-fail');
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture));
  assert.equal(report.status, 'failed');
  assert.equal(report.failure.step, 'build');
  assert.equal(report.evidence.summary.testsFailed, 1);
});

test('parses Node TAP failing test counts', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, tap-fail');
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture));
  assert.equal(report.status, 'failed');
  assert.equal(report.evidence.summary.testsFailed, 1);
});

test('does not mask a later TAP failure after a passing suite', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, tap-pass-then-fail');
  const { runIsolatedBuild } = await builder();
  const report = await runIsolatedBuild(inputFor(fixture));
  assert.equal(report.status, 'failed');
  assert.equal(report.evidence.summary.testsFailed, 1);
});

test('CLI runs a build request, atomically writes the report and exits nonzero for a failed build', async (t) => {
  const fixture = fixtureProject(t);
  const cli = new URL('../dist/run-isolated-build.js', import.meta.url);
  const requestPath = join(fixture.root, 'request.json');
  const reportPath = join(fixture.root, 'report.json');
  writeFileSync(requestPath, JSON.stringify(inputFor(fixture)));

  const succeeded = spawnSync(process.execPath, [cli.pathname, requestPath, reportPath], { encoding: 'utf8' });
  assert.equal(succeeded.status, 0, succeeded.stderr + succeeded.stdout);
  const output = JSON.parse(succeeded.stdout);
  assert.equal(output.build, 'completed');
  assert.equal(output.record.status, 'succeeded');
  assert.deepEqual(JSON.parse(readFileSync(reportPath, 'utf8')), output.record);

  const failedFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, fail');
  writeFileSync(requestPath, JSON.stringify(inputFor(failedFixture)));
  const failed = spawnSync(process.execPath, [cli.pathname, requestPath, reportPath], { encoding: 'utf8' });
  assert.equal(failed.status, 1, failed.stderr + failed.stdout);
  assert.equal(JSON.parse(failed.stdout).record.status, 'failed');

  const aliased = spawnSync(process.execPath, [cli.pathname, requestPath, requestPath], { encoding: 'utf8' });
  assert.equal(aliased.status, 2);
  assert.match(aliased.stderr, /use different files/);
});

test('CLI does not copy broker stderr secrets into blocked build evidence', async (t) => {
  const credentials = `    credentials:
      - name: fixture-token
        env: FIXTURE_TOKEN
        scopes: [fixture:read]
        ttlSeconds: 300
`;
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, credential', { credentials });
  const brokerPath = join(fixture.root, 'broken-broker.mjs');
  writeFileSync(brokerPath, `console.error('upstream rejected fixture-secret-stderr');
process.exit(1);
`);
  chmodSync(brokerPath, 0o700);
  const cli = new URL('../dist/run-isolated-build.js', import.meta.url);
  const requestPath = join(fixture.root, 'request.json');
  const reportPath = join(fixture.root, 'report.json');
  writeFileSync(requestPath, JSON.stringify(inputFor(fixture)));

  const run = spawnSync(process.execPath, [cli.pathname, requestPath, reportPath], {
    encoding: 'utf8',
    env: { ...process.env, PC_ERWIN_CREDENTIAL_BROKER_COMMAND: `${process.execPath} ${brokerPath}` },
  });
  assert.equal(run.status, 1, run.stderr + run.stdout);
  const record = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(record.prerequisites[0].code, 'credential-refresh-failed');
  assert.doesNotMatch(JSON.stringify(record), /fixture-secret-stderr/);
  assert.doesNotMatch(readFileSync(record.evidence.path, 'utf8'), /fixture-secret-stderr/);
});

test('CLI refreshes credentials through the configured broker command without writing secret material', async (t) => {
  const credentials = `    credentials:
      - name: fixture-token
        env: FIXTURE_TOKEN
        scopes: [fixture:read]
        ttlSeconds: 300
`;
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, credential', { credentials });
  const brokerPath = join(fixture.root, 'broker.mjs');
  writeFileSync(brokerPath, `const request = JSON.parse(process.argv[2]);
if (request.name !== 'fixture-token') process.exit(3);
console.log(JSON.stringify({
  env: { FIXTURE_TOKEN: 'fixture-short-token' },
  expiresAt: new Date(Date.now() + 120000).toISOString(),
  scopes: ['fixture:read'],
}));
`);
  chmodSync(brokerPath, 0o700);
  const cli = new URL('../dist/run-isolated-build.js', import.meta.url);
  const requestPath = join(fixture.root, 'request.json');
  const reportPath = join(fixture.root, 'report.json');
  writeFileSync(requestPath, JSON.stringify(inputFor(fixture)));

  const run = spawnSync(process.execPath, [cli.pathname, requestPath, reportPath], {
    encoding: 'utf8',
    env: { ...process.env, PC_ERWIN_CREDENTIAL_BROKER_COMMAND: `${process.execPath} ${brokerPath}` },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(JSON.parse(run.stdout).record.status, 'succeeded');
  assert.doesNotMatch(readFileSync(reportPath, 'utf8'), /fixture-short-token/);
});

test('rootless cgroup preflight requires systemd v2 and every configured controller', async () => {
  const { rootlessCgroupLimitsEnforced } = await builder();
  const supported = ['2', 'systemd', true, true, true, true];
  assert.equal(rootlessCgroupLimitsEnforced(JSON.stringify(supported)), true);
  for (const [index, value] of [[0, '1'], [1, 'none'], [1, 'cgroupfs'], [2, false], [3, false], [4, false], [5, false]]) {
    const unsupported = supported.slice();
    unsupported[index] = value;
    assert.equal(rootlessCgroupLimitsEnforced(JSON.stringify(unsupported)), false);
  }
  for (const invalid of ['', 'not JSON', '{}', '["2","systemd",true]', '["2","systemd","true",true,true,true]']) {
    assert.equal(rootlessCgroupLimitsEnforced(invalid), false);
  }
});

test('blocks when rootless daemon is required and DOCKER_HOST is unset, points to host docker.sock, or daemon is not rootless', async (t) => {
  const fixture = fixtureProject(t);
  const { runIsolatedBuild } = await builder();

  const unsetHost = await runIsolatedBuild(inputFor(fixture, { run: 20 }), {
    requireRootlessDaemon: true,
    dockerHost: '',
  });
  assert.equal(unsetHost.status, 'blocked');
  assert.ok(unsetHost.prerequisites.some((item) => item.code === 'host-docker-socket-forbidden'));
  assert.equal(unsetHost.steps.length, 0);

  const hostSocket = await runIsolatedBuild(inputFor(fixture, { run: 21 }), {
    requireRootlessDaemon: true,
    dockerHost: 'unix:///var/run/docker.sock',
  });
  assert.equal(hostSocket.status, 'blocked');
  assert.ok(hostSocket.prerequisites.some((item) => item.code === 'host-docker-socket-forbidden'));
  assert.equal(hostSocket.steps.length, 0);

  const remoteHost = await runIsolatedBuild(inputFor(fixture, { run: 25 }), {
    requireRootlessDaemon: true,
    dockerBinary: 'nonexistent-docker-command',
    dockerHost: 'ssh://sandbox-builder@10.200.0.10',
  });
  assert.equal(remoteHost.status, 'blocked');
  assert.ok(remoteHost.prerequisites.some((item) => item.code === 'rootless-local-topology-required'));
  assert.equal(remoteHost.steps.length, 0);

  const fakeNonRootless = join(fixture.root, 'fake-docker-non-rootless.sh');
  writeFileSync(fakeNonRootless, `#!/usr/bin/env sh
if [ "$1" = "info" ]; then
  printf '29.10.0\\n["name=seccomp,profile=builtin"]\\n'
  exit 0
fi
exit 1
`);
  chmodSync(fakeNonRootless, 0o700);
  const nonRootless = await runIsolatedBuild(inputFor(fixture, { run: 22 }), {
    dockerBinary: fakeNonRootless,
    requireRootlessDaemon: true,
    dockerHost: 'unix:///run/erwin-rootless/docker.sock',
  });
  assert.equal(nonRootless.status, 'blocked');
  assert.ok(nonRootless.prerequisites.some((item) => item.code === 'rootless-sandbox-required'));
  assert.equal(nonRootless.steps.length, 0);

  const fakeUnsupportedCgroup = join(fixture.root, 'fake-docker-rootless-no-cgroup.sh');
  writeFileSync(fakeUnsupportedCgroup, `#!/usr/bin/env sh
if [ "$1" = "info" ]; then
  case "$3" in
    *CgroupVersion*) printf '["2","none",false,false,false,false]\\n' ;;
    *) printf '29.10.0\\n["name=rootless"]\\n' ;;
  esac
  exit 0
fi
exit 1
`);
  chmodSync(fakeUnsupportedCgroup, 0o700);
  const unsupportedCgroup = await runIsolatedBuild(inputFor(fixture, { run: 24 }), {
    dockerBinary: fakeUnsupportedCgroup,
    requireRootlessDaemon: true,
    dockerHost: 'unix:///run/erwin-rootless/docker.sock',
  });
  assert.equal(unsupportedCgroup.status, 'blocked');
  assert.ok(unsupportedCgroup.prerequisites.some((item) => item.code === 'rootless-resource-limits-unavailable'));
  assert.equal(unsupportedCgroup.steps.length, 0);

  const fakeRootless = join(fixture.root, 'fake-docker-rootless.sh');
  writeFileSync(fakeRootless, `#!/usr/bin/env sh
if [ "$1" = "info" ]; then
  case "$3" in
    *CgroupVersion*) printf '["2","systemd",true,true,true,true]\\n' ;;
    *) printf '29.10.0\\n["name=seccomp,profile=builtin","name=rootless"]\\n' ;;
  esac
  exit 0
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  exit 1
fi
exit 1
`);
  chmodSync(fakeRootless, 0o700);
  const rootlessChecked = await runIsolatedBuild(inputFor(fixture, { run: 23 }), {
    dockerBinary: fakeRootless,
    requireRootlessDaemon: true,
    dockerHost: 'unix:///run/erwin-rootless/docker.sock',
  });
  assert.equal(rootlessChecked.status, 'blocked');
  assert.ok(rootlessChecked.prerequisites.some((item) => item.code === 'rootless-local-topology-required'));
});

test('runs sandbox as a fixed non-root UID/GID, confines writes to workspace, and rejects root identity', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, identity-and-confinement');
  const { runIsolatedBuild } = await builder();

  const rootRejected = await runIsolatedBuild(inputFor(fixture, { run: 30 }), {
    sandboxIdentity: { uid: 0, gid: 1000 },
  });
  assert.equal(rootRejected.status, 'blocked');
  assert.ok(rootRejected.prerequisites.some((item) => item.code === 'sandbox-identity-invalid'));
  assert.equal(rootRejected.steps.length, 0);

  const expectedUid = typeof process.getuid === 'function' && process.getuid() > 0 ? process.getuid() : 1000;
  const expectedGid = typeof process.getgid === 'function' && process.getgid() > 0 ? process.getgid() : 1000;
  const report = await runIsolatedBuild(inputFor(fixture, { run: 31 }), {
    sandboxIdentity: { uid: expectedUid, gid: expectedGid },
  });
  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites) + readFileSync(report.evidence.path, 'utf8'));
  const buildStep = report.steps.find((step) => step.phase === 'build');
  assert.equal(buildStep.sandbox.uid, expectedUid);
  assert.equal(buildStep.sandbox.gid, expectedGid);
  assert.match(buildStep.stdout, new RegExp(`uid=${expectedUid} gid=${expectedGid}`));
  assert.match(buildStep.stdout, /outside-write-denied/);
  const outputStat = statSync(join(report.workspace.path, 'owned-output.txt'));
  assert.equal(outputStat.uid, expectedUid);
  assert.equal(outputStat.gid, expectedGid);
});

test('forbids cross-Project workspace, repository, and host Docker socket access from inside the sandbox', async (t) => {
  const sharedWorkspaceRoot = mkdtempSync(join(tmpdir(), 'erwin-cross-project-'));
  t.after(() => rmSync(sharedWorkspaceRoot, { recursive: true, force: true }));

  const beta = fixtureProject(t);
  const { runIsolatedBuild } = await builder();
  const betaBuild = await runIsolatedBuild(inputFor(beta, {
    jiraKey: 'BETA-1',
    run: 1,
    workspaceRoot: sharedWorkspaceRoot,
  }));
  assert.equal(betaBuild.status, 'succeeded', JSON.stringify(betaBuild.prerequisites));
  const betaSecretFile = join(betaBuild.workspace.path, 'beta-secret.txt');
  writeFileSync(betaSecretFile, 'beta-project-only\n');

  const envBlock = `    env:
      OTHER_PROJECT_WORKSPACE: "${betaSecretFile}"
      OTHER_PROJECT_REPO: "${beta.repository}"
`;
  const alpha = fixtureProject(t, 'node, scripts/environment.mjs, build, cross-project', { network: envBlock });
  const alphaBuild = await runIsolatedBuild(inputFor(alpha, {
    jiraKey: 'ALPHA-1',
    run: 1,
    workspaceRoot: sharedWorkspaceRoot,
  }));
  assert.equal(alphaBuild.status, 'succeeded', JSON.stringify(alphaBuild.prerequisites) + readFileSync(alphaBuild.evidence.path, 'utf8'));
  assert.match(readFileSync(alphaBuild.evidence.path, 'utf8'), /cross-project-isolated/);
});

test('enforces CPU, memory, and process limits inside the sandbox container', async (t) => {
  const fixture = fixtureProject(t, 'node, scripts/environment.mjs, build, resource-limits');
  const { runIsolatedBuild } = await builder();

  const report = await runIsolatedBuild(inputFor(fixture, { run: 40 }));
  assert.equal(report.status, 'succeeded', JSON.stringify(report.prerequisites) + readFileSync(report.evidence.path, 'utf8'));
  const buildStep = report.steps.find((step) => step.phase === 'build');
  assert.match(buildStep.stdout, /cpu=100000 100000/);
  assert.match(buildStep.stdout, /memory=1073741824/);
  assert.match(buildStep.stdout, /pids=256/);
});

test('enforces per-file and workspace disk limits and records disk-limit-exceeded prerequisite', async (t) => {
  const { runIsolatedBuild } = await builder();

  const singleFileFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, disk-single-file');
  const singleFile = await runIsolatedBuild(inputFor(singleFileFixture, { run: 50 }), {
    diskLimits: { workspaceBytes: 2 * 1024 * 1024, maxFileBytes: 64 * 1024, tmpfsMb: 16 },
  });
  assert.equal(singleFile.status, 'failed');
  assert.ok(
    singleFile.prerequisites.some((item) => item.code === 'disk-limit-exceeded'),
    JSON.stringify(singleFile.prerequisites),
  );
  assert.equal(existsSync(singleFile.evidence.path), true);

  const multiFileFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, disk-multi-file');
  const multiFile = await runIsolatedBuild(inputFor(multiFileFixture, { run: 51 }), {
    diskLimits: { workspaceBytes: 128 * 1024, maxFileBytes: 64 * 1024, tmpfsMb: 16 },
  });
  assert.equal(multiFile.status, 'failed');
  assert.ok(
    multiFile.prerequisites.some((item) => item.code === 'disk-limit-exceeded'),
    JSON.stringify(multiFile.prerequisites),
  );
  assert.equal(existsSync(multiFile.evidence.path), true);
});

test('cleans up workspace on build failure when requested and retains evidence when cleanup fails', async (t) => {
  const { runIsolatedBuild } = await builder();

  const failingFixture = fixtureProject(t, 'node, scripts/environment.mjs, build, fail');
  const cleanedOnFailure = await runIsolatedBuild(inputFor(failingFixture, { run: 60, cleanup: true }));
  assert.equal(cleanedOnFailure.status, 'failed');
  assert.equal(cleanedOnFailure.workspace.removed, true);
  assert.equal(cleanedOnFailure.cleanup.status, 'succeeded');
  assert.equal(existsSync(cleanedOnFailure.workspace.path), false);
  assert.doesNotMatch(git(failingFixture.repository, 'worktree', 'list'), /PILOT-9\/60\/implementer/);

  const cleanupFailureFixture = fixtureProject(t, 'node, scripts/environment.mjs, build');
  const worktreesDir = join(cleanupFailureFixture.repository, '.git', 'worktrees');
  const firstRun = await runIsolatedBuild(inputFor(cleanupFailureFixture, { run: 61, cleanup: false }));
  assert.equal(firstRun.status, 'succeeded', JSON.stringify(firstRun.prerequisites));
  chmodSync(worktreesDir, 0o500);
  let failedCleanup;
  try {
    failedCleanup = await runIsolatedBuild(inputFor(cleanupFailureFixture, { run: 61, cleanup: true }));
  } finally {
    chmodSync(worktreesDir, 0o700);
  }
  assert.equal(failedCleanup.status, 'failed');
  assert.equal(failedCleanup.workspace.removed, false);
  assert.equal(failedCleanup.cleanup.status, 'failed');
  assert.ok(
    failedCleanup.prerequisites.some((item) => item.code === 'cleanup-failed'),
    JSON.stringify(failedCleanup.prerequisites),
  );
  assert.equal(existsSync(failedCleanup.evidence.path), true);
  const retainedEvidence = readFileSync(failedCleanup.evidence.path, 'utf8');
  assert.match(retainedEvidence, /cleanup-failed/);
  assert.match(retainedEvidence, /tests: 3 passed/);
});

test('workspace quota scan fails closed on unreadable directories and non-transient file errors', async (t) => {
  const { directoryBytes } = await builder();
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const ioError = Object.assign(new Error('I/O error'), { code: 'EIO' });
  const missing = Object.assign(new Error('disappeared'), { code: 'ENOENT' });
  const root = join(tmpdir(), 'quota-fixture');
  const child = join(root, 'child');
  const folder = { name: 'child', isDirectory: () => true };
  const file = { name: 'file', isDirectory: () => false };
  const scan = t.mock.method(fsPromises, 'readdir', async (path) => {
    if (path === root) return [folder];
    assert.equal(path, child);
    throw denied;
  });
  await assert.rejects(directoryBytes(root), /EACCES/);
  scan.mock.mockImplementation(async () => { throw missing; });
  await assert.rejects(directoryBytes(root), /ENOENT/);
  scan.mock.mockImplementation(async (path) => {
    if (path === root) return [folder, file];
    throw missing;
  });
  const inspect = t.mock.method(fsPromises, 'lstat', async () => { throw ioError; });
  await assert.rejects(directoryBytes(root), /EIO/);
  inspect.mock.mockImplementation(async () => { throw missing; });
  assert.equal(await directoryBytes(root), 0, 'concurrent child deletion is transient');
});

test('workspace quota scan fails on actual unreadable POSIX directory', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const { directoryBytes } = await builder();
  const root = mkdtempSync(join(tmpdir(), 'erwin-quota-posix-'));
  const output = join(root, 'output');
  mkdirSync(output);
  writeFileSync(join(output, 'file.bin'), Buffer.alloc(32));
  chmodSync(output, 0o300);
  t.after(() => {
    chmodSync(output, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(directoryBytes(root), /EACCES/);
  chmodSync(output, 0o700);
  assert.equal(await directoryBytes(root), 32);
});
test('quota scan failure retains executed step evidence and prevents subsequent commands', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { runIsolatedBuild } = await builder();
  for (const periodic of [true, false]) {
    const fixture = fixtureProject(t);
    const marker = join(fixture.root, 'started');
    const stopped = join(fixture.root, 'stopped');
    const runs = join(fixture.root, 'runs');
    const worktree = join(fixture.workspaceRoot, 'PILOT-9', '1', 'implementer', 'worktree');
    const dockerBinary = join(fixture.root, 'fake-docker.sh');
    writeFileSync(dockerBinary, `#!/usr/bin/env sh
case "$1" in
  info) printf '29.10.0\\n["name=seccomp"]\\n';;
  image) printf '[{"Id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Config":{"Volumes":null}}]\\n';;
  run)
    printf 'x\\n' >> "${runs}"
    printf 'captured stdout password=fixture-secret\\n'
    printf 'captured stderr\\n' >&2
    touch "${marker}"
    ${periodic ? 'sleep 1' : ''}
    exit 7
    ;;
  rm) touch "${stopped}";;
  *) exit 1;;
esac
`);
    chmodSync(dockerBinary, 0o700);

    const originalReadDir = fsPromises.readdir;
    let failed = false;
    const scan = t.mock.method(fsPromises, 'readdir', async (path, ...options) => {
      if (path === worktree && existsSync(marker) && !failed) {
        failed = true;
        const code = periodic ? 'EACCES' : 'EIO';
        throw Object.assign(new Error('quota scan failure'), { code });
      }
      return originalReadDir(path, ...options);
    });
    try {
      const report = await runIsolatedBuild(inputFor(fixture), {
        dockerBinary,
        requireRootlessDaemon: false,
      });
      assert.equal(report.status, 'blocked', JSON.stringify(report.prerequisites));
      assert.equal(failed, true, 'quota scan failed after execution started');
      assert.equal(report.steps.length, 1, 'only the executed step is retained');
      const [step] = report.steps;
      assert.equal(step.status, 'failed');
      assert.equal(step.exitCode, 7);
      assert.match(step.stdout, /captured stdout password=\[redacted\]/);
      assert.match(step.stderr, /captured stderr/);
      assert.ok(report.prerequisites.some((item) => item.code === 'sandbox-isolation-failed'));
      assert.match(report.failure.detail, periodic ? /EACCES/ : /EIO/);
      assert.equal(lines(runs), 1, 'no subsequent command was started');
      assert.equal(existsSync(stopped), true);
      const evidence = readFileSync(report.evidence.path, 'utf8');
      assert.match(evidence, /captured stdout password=\[redacted\]/);
      assert.doesNotMatch(evidence, /fixture-secret/);
    } finally {
      scan.mock.restore();
    }
  }
});
test('rootless workspace hard limit rejects a shared ordinary directory', async (t) => {
  const fixture = fixtureProject(t);
  const { verifyBoundedWorkspaceFilesystem } = await builder();
  await assert.rejects(verifyBoundedWorkspaceFilesystem(fixture.root, 512 * 1024 * 1024), /dedicated ext4/);
});

test('HTTP egress proxy checks the allowlist on every request over a reused connection', async (t) => {
  const observed = [];
  const upstream = http.createServer((request, response) => {
    observed.push({ url: request.url, host: request.headers.host });
    response.end('allowed');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;
  const { startEgressProxy } = await builder();
  const proxy = await startEgressProxy('127.0.0.1', ['127.0.0.1'], true);
  t.after(() => proxy.close());
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const request = (target, headers) => new Promise((resolve, reject) => {
    const req = http.get({ host: proxy.host, port: proxy.port, path: target, headers, agent }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
  });
  assert.equal(await request(`http://127.0.0.1:${port}/allowed`), 200);
  assert.equal(await request(`http://localhost:${port}/denied`), 403);
  assert.equal(await request(`http://127.0.0.1:${port}/again`, { Host: 'unlisted.example' }), 200);
  assert.deepEqual(observed, [
    { url: '/allowed', host: `127.0.0.1:${port}` },
    { url: '/again', host: `127.0.0.1:${port}` },
  ]);
});
test('HTTP egress proxy parses pipelined requests independently and streams a framed request body', async (t) => {
  const observed = [];
  const upstream = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      observed.push({ url: request.url, body });
      response.end('allowed');
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;
  const { startEgressProxy } = await builder();
  const proxy = await startEgressProxy('127.0.0.1', ['127.0.0.1'], true);
  t.after(() => proxy.close());
  const messages = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let result = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('proxy timed out')));
    socket.once('error', reject);
    socket.once('end', () => resolve(result));
    socket.on('data', (chunk) => { result += chunk; });
    socket.once('connect', () => socket.write(
      `POST http://127.0.0.1:${port}/upload HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 4\r\n\r\ndata` +
      `GET http://localhost:${port}/denied HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`,
    ));
  });
  assert.match(messages, /HTTP\/1\.1 200 OK/);
  assert.match(messages, /HTTP\/1\.1 403 Forbidden/);
  assert.deepEqual(observed, [{ url: '/upload', body: 'data' }]);
});

test('egress CONNECT still tunnels only to an allowlisted endpoint', async (t) => {
  const upstream = http.createServer((_request, response) => response.end('tunnel-ok'));
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;
  const { startEgressProxy } = await builder();
  const proxy = await startEgressProxy('127.0.0.1', ['127.0.0.1'], true);
  t.after(() => proxy.close());
  const tunnel = (target) => new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let result = '';
    let established = false;
    socket.setTimeout(5000, () => socket.destroy(new Error('proxy timed out')));
    socket.once('error', reject);
    socket.once('end', () => resolve(result));
    socket.on('data', (chunk) => {
      result += chunk;
      if (!established && result.includes('200 Connection Established')) {
        established = true;
        socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.once('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  });
  assert.match(await tunnel(`127.0.0.1:${port}`), /tunnel-ok/);
  assert.match(await tunnel(`localhost:${port}`), /403 Forbidden/);
});
test('HTTP egress proxy re-frames a chunked GET body without losing bytes', async (t) => {
  const observed = [];
  const upstream = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      observed.push({ body, method: request.method, transferEncoding: request.headers['transfer-encoding'] });
      response.end('ok');
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;
  const { startEgressProxy } = await builder();
  const proxy = await startEgressProxy('127.0.0.1', ['127.0.0.1'], true);
  t.after(() => proxy.close());
  const response = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let result = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('proxy timed out')));
    socket.once('error', reject);
    socket.once('end', () => resolve(result));
    socket.on('data', (chunk) => { result += chunk; });
    socket.once('connect', () => socket.write(
      `GET http://127.0.0.1:${port}/get HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\ndata\r\n0\r\n\r\n`,
    ));
  });
  assert.match(response, /HTTP\/1\.1 200 OK/);
  assert.deepEqual(observed, [{ body: 'data', method: 'GET', transferEncoding: 'chunked' }]);
});

test('HTTP egress proxy rejects an invalid upstream status without crashing the worker', { timeout: 6000 }, async (t) => {
  const upstream = net.createServer((socket) => {
    socket.once('data', () => socket.end('HTTP/1.1 099 Invalid\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;
  const { startEgressProxy } = await builder();
  const proxy = await startEgressProxy('127.0.0.1', ['127.0.0.1'], true);
  t.after(() => proxy.close());
  const status = await new Promise((resolve, reject) => {
    const request = http.get({ host: proxy.host, port: proxy.port, path: `http://127.0.0.1:${port}/`, agent: false, timeout: 3000 }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
    request.once('timeout', () => request.destroy(new Error('proxy timed out')));
  });
  assert.equal(status, 502);
});
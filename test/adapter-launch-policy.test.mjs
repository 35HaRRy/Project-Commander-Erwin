import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const fakeAcpFixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const terms = {
  confirmed: true,
  confirmedAt: '2026-12-15T00:00:00.000Z',
  reference: 'Operator verified subscription automation terms for this account',
};

function createSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'erwin-adapter-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  const outsideBinDir = join(root, 'outside-bin');
  const workspaceRoot = join(root, 'workspaces');
  const outsideWorkspace = join(root, 'outside-workspace');
  const configRoot = join(root, 'configs');
  const outsideConfig = join(root, 'outside-config');
  for (const dir of [binDir, outsideBinDir, workspaceRoot, outsideWorkspace, configRoot, outsideConfig]) {
    mkdirSync(dir, { recursive: true });
  }
  return { root, binDir, outsideBinDir, workspaceRoot, outsideWorkspace, configRoot, outsideConfig };
}

function writeSentinelAdapter(path, sentinelPath) {
  writeFileSync(
    path,
    `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinelPath)}, 'SPAWNED');\nprocess.exit(0);\n`,
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
}

function writeFakeAdapterWrapper(path) {
  writeFileSync(
    path,
    `#!/usr/bin/env node\nimport { spawn } from 'node:child_process';\nconst child = spawn(process.execPath, [${JSON.stringify(fakeAcpFixture)}, ...process.argv.slice(2)], { stdio: 'inherit' });\nchild.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));\n`,
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
}

test('resolves binaries and workspaces from trusted server configuration and rejects untrusted paths', async (t) => {
  const { adapterLaunchPolicyFromEnv, resolveAdapterLaunch, AdapterLaunchPolicyError } = await import('../dist/adapter-launch-policy.js');
  const box = createSandbox(t);
  const claudeBin = join(box.binDir, 'claude-agent-acp');
  const codexBin = join(box.binDir, 'codex-acp');
  writeFakeAdapterWrapper(claudeBin);
  writeFakeAdapterWrapper(codexBin);

  const policy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_ALLOWED_ADAPTER_DIRS: box.binDir,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
    PC_ERWIN_ALLOWED_CONFIG_HOMES: box.configRoot,
  });

  const resolvedDefault = await resolveAdapterLaunch({
    provider: 'claude-code',
    configHome: join(box.configRoot, 'claude-main'),
  }, policy);
  assert.equal(resolvedDefault.command, claudeBin);
  assert.deepEqual(resolvedDefault.args, []);
  assert.equal(resolvedDefault.workspace, box.workspaceRoot);
  assert.equal(resolvedDefault.configHome, join(box.configRoot, 'claude-main'));

  const explicitPolicy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_CLAUDE_ACP_COMMAND: claudeBin,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
    PC_ERWIN_ALLOWED_CONFIG_HOMES: box.configRoot,
  });
  const resolvedExplicit = await resolveAdapterLaunch({
    provider: 'claude-code',
    command: 'claude-agent-acp',
    workspace: box.workspaceRoot,
  }, explicitPolicy);
  assert.equal(resolvedExplicit.command, claudeBin);

  const outsideBin = join(box.outsideBinDir, 'claude-agent-acp');
  writeFakeAdapterWrapper(outsideBin);
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: outsideBin, workspace: box.workspaceRoot }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'provider-command-rejected',
  );

  const worldWritableDir = join(box.root, 'world-writable-bin');
  mkdirSync(worldWritableDir, { recursive: true });
  chmodSync(worldWritableDir, 0o777);
  writeFakeAdapterWrapper(join(worldWritableDir, 'claude-agent-acp'));
  const worldWritablePolicy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_ALLOWED_ADAPTER_DIRS: worldWritableDir,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
  });
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', workspace: box.workspaceRoot }, worldWritablePolicy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'provider-command-rejected',
  );

  const nestedDir = join(box.binDir, 'nested');
  mkdirSync(nestedDir, { recursive: true });
  const nestedBin = join(nestedDir, 'claude-agent-acp');
  writeFakeAdapterWrapper(nestedBin);
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: nestedBin, workspace: box.workspaceRoot }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'provider-command-rejected',
  );

  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: `${box.binDir}/../outside-bin/claude-agent-acp`, workspace: box.workspaceRoot }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'provider-command-rejected',
  );

  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: './claude-agent-acp', workspace: box.workspaceRoot }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'provider-command-rejected',
  );
});

test('validates arguments strictly by default and restricts CI fixture arguments to approved profiles', async (t) => {
  const { adapterLaunchPolicyFromEnv, resolveAdapterLaunch, AdapterLaunchPolicyError } = await import('../dist/adapter-launch-policy.js');
  const box = createSandbox(t);
  const claudeBin = join(box.binDir, 'claude-agent-acp');
  writeFakeAdapterWrapper(claudeBin);

  const strictPolicy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_ALLOWED_ADAPTER_DIRS: box.binDir,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
    PC_ERWIN_ALLOWED_CONFIG_HOMES: box.configRoot,
  });

  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, args: ['--verbose'], workspace: box.workspaceRoot }, strictPolicy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-args-rejected',
  );
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, args: ['env-probe'], workspace: box.workspaceRoot }, strictPolicy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-args-rejected',
  );

  const allowlistPolicy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_ALLOWED_ADAPTER_DIRS: box.binDir,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
    PC_ERWIN_ALLOWED_CONFIG_HOMES: box.configRoot,
    PC_ERWIN_ALLOWED_ADAPTER_ARGS: '--profile,planner',
  });
  const allowedArgs = await resolveAdapterLaunch({
    provider: 'claude-code',
    command: claudeBin,
    args: ['--profile', 'planner'],
    workspace: box.workspaceRoot,
  }, allowlistPolicy);
  assert.deepEqual(allowedArgs.args, ['--profile', 'planner']);

  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, args: ['--eval', '1'], workspace: box.workspaceRoot }, allowlistPolicy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-args-rejected',
  );

  const ciPolicy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_ALLOWED_ADAPTER_DIRS: box.binDir,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
    PC_ERWIN_ALLOWED_CONFIG_HOMES: box.configRoot,
    PC_ERWIN_ALLOW_CI_FIXTURE_ARGS: 'true',
  });
  const fixtureArgs = await resolveAdapterLaunch({
    provider: 'claude-code',
    command: claudeBin,
    args: ['slow-validation', '/dev/null', '/tmp/fake-acp-slow-123'],
    workspace: box.workspaceRoot,
  }, ciPolicy);
  assert.deepEqual(fixtureArgs.args, ['slow-validation', '/dev/null', '/tmp/fake-acp-slow-123']);

  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, args: ['auth-required', '/etc/passwd'], workspace: box.workspaceRoot }, ciPolicy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-args-rejected',
  );
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, args: ['--dangerously-skip-permissions'], workspace: box.workspaceRoot }, ciPolicy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-args-rejected',
  );
});

test('validates workspace and credential directory containment including symlink escapes', async (t) => {
  const { adapterLaunchPolicyFromEnv, resolveAdapterLaunch, AdapterLaunchPolicyError } = await import('../dist/adapter-launch-policy.js');
  const box = createSandbox(t);
  const claudeBin = join(box.binDir, 'claude-agent-acp');
  writeFakeAdapterWrapper(claudeBin);

  const policy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_ALLOWED_ADAPTER_DIRS: box.binDir,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
    PC_ERWIN_ALLOWED_CONFIG_HOMES: box.configRoot,
  });

  // Workspace outside allowed root
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, workspace: box.outsideWorkspace }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-workspace-rejected',
  );

  // Workspace symlink escaping allowed root
  const escapedWorkspace = join(box.workspaceRoot, 'escape-link');
  symlinkSync(box.outsideWorkspace, escapedWorkspace);
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, workspace: escapedWorkspace }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-workspace-rejected',
  );

  // configHome equal to allowed root itself (must be isolated subdirectory)
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, workspace: box.workspaceRoot, configHome: box.configRoot }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-config-home-rejected',
  );

  // configHome outside allowed root
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, workspace: box.workspaceRoot, configHome: join(box.outsideConfig, 'acct') }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-config-home-rejected',
  );

  // configHome non-existent child under a symlink escaping allowed root
  const escapedConfigDir = join(box.configRoot, 'escape-cfg');
  symlinkSync(box.outsideConfig, escapedConfigDir);
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, workspace: box.workspaceRoot, configHome: join(escapedConfigDir, 'new-account') }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-config-home-rejected',
  );

  // A personal account directory must itself be canonical, including every existing ancestor.
  const syntheticDirectory = join(box.configRoot,'canonical-account');
  mkdirSync(syntheticDirectory);
  const nonCanonicalDirectory = join(box.configRoot,'noncanonical-account');
  symlinkSync(syntheticDirectory,nonCanonicalDirectory);
  for (const configHome of [nonCanonicalDirectory,join(nonCanonicalDirectory,'future-child')]) {
    await assert.rejects(() => resolveAdapterLaunch({provider:'claude-code',command:claudeBin,workspace:box.workspaceRoot,configHome},policy),
      error=>error instanceof AdapterLaunchPolicyError&&error.code==='adapter-config-home-rejected');
  }

  // configHome pointing to a regular file
  const regularFile = join(box.configRoot, 'not-a-dir');
  writeFileSync(regularFile, 'nope');
  await assert.rejects(
    () => resolveAdapterLaunch({ provider: 'claude-code', command: claudeBin, workspace: box.workspaceRoot, configHome: regularFile }, policy),
    (error) => error instanceof AdapterLaunchPolicyError && error.code === 'adapter-config-home-rejected',
  );
});

test('rejected inputs never spawn a process while approved adapter validation succeeds', async (t) => {
  const { adapterLaunchPolicyFromEnv } = await import('../dist/adapter-launch-policy.js');
  const { validateAgentConnections } = await import('../dist/acp-validation.js');
  const { authenticateProviderConnection } = await import('../dist/subscription-auth.js');
  const box = createSandbox(t);
  const sentinelPath = join(box.root, 'spawn-sentinel');

  // Outside adapter with sentinel
  const outsideSentinel = join(box.outsideBinDir, 'claude-agent-acp');
  writeSentinelAdapter(outsideSentinel, sentinelPath);

  // Symlink inside allowed binDir pointing to outside sentinel
  const symlinkAdapter = join(box.binDir, 'codex-acp');
  symlinkSync(outsideSentinel, symlinkAdapter);

  // Approved adapter inside binDir with sentinel to verify rejected args/workspace/configHome never spawn it
  const approvedSentinel = join(box.binDir, 'claude-agent-acp');
  writeSentinelAdapter(approvedSentinel, sentinelPath);

  const policy = adapterLaunchPolicyFromEnv({
    PC_ERWIN_ALLOWED_ADAPTER_DIRS: box.binDir,
    PC_ERWIN_ALLOWED_WORKSPACES: box.workspaceRoot,
    PC_ERWIN_ALLOWED_CONFIG_HOMES: box.configRoot,
  });

  const baseConnection = {
    id: 'test-conn',
    provider: 'claude-code',
    accountAlias: 'operator@example.test',
    workspace: box.workspaceRoot,
    configHome: join(box.configRoot, 'acct-1'),
    billing: { choice: 'subscription', subscriptionAutomation: terms },
  };

  const rejectedCases = [
    { ...baseConnection, command: outsideSentinel },
    { ...baseConnection, provider: 'codex', command: symlinkAdapter },
    { ...baseConnection, command: approvedSentinel, args: ['--arbitrary'] },
    { ...baseConnection, command: approvedSentinel, workspace: box.outsideWorkspace },
    { ...baseConnection, command: approvedSentinel, configHome: join(box.outsideConfig, 'acct') },
  ];

  for (const rejected of rejectedCases) {
    const report = await validateAgentConnections({ connections: [rejected] }, { launchPolicy: policy });
    assert.equal(report.connections[0].status, 'unavailable');
    assert.equal(existsSync(sentinelPath), false, `process must not spawn for ${JSON.stringify(rejected)}`);

    const auth = await authenticateProviderConnection(rejected, { launchPolicy: policy });
    assert.equal(auth.status, 'failed');
    assert.equal(existsSync(sentinelPath), false, `auth must not spawn for ${JSON.stringify(rejected)}`);
  }

  // Replace with real fake ACP wrapper and verify approved connection succeeds
  writeFakeAdapterWrapper(approvedSentinel);
  const okReport = await validateAgentConnections({
    connections: [{ ...baseConnection, command: approvedSentinel }],
  }, { launchPolicy: policy });
  assert.equal(okReport.connections[0].status, 'available', JSON.stringify(okReport.connections[0].unavailableReasons));
});

test('legacy credential inventory resolves only existing approved directory metadata', async(t)=>{
  const {adapterLaunchPolicyFromEnv,inspectLegacyCredentialHome}=await import('../dist/adapter-launch-policy.js');
  const box=createSandbox(t);
  const directory=join(box.configRoot,'legacy-canonical');mkdirSync(directory);
  const alias=join(box.configRoot,'legacy-alias');symlinkSync(directory,alias);
  const missing=join(box.configRoot,'missing');
  const unresolved=join(box.configRoot,'unresolved');symlinkSync(missing,unresolved);
  const regular=join(box.configRoot,'regular');writeFileSync(regular,'synthetic fixture');
  const policy=adapterLaunchPolicyFromEnv({PC_ERWIN_ALLOWED_CONFIG_HOMES:box.configRoot});
  assert.equal(await inspectLegacyCredentialHome(alias,policy),directory);
  assert.equal(await inspectLegacyCredentialHome(directory,policy),directory);
  for(const candidate of [null,missing,unresolved,regular,box.outsideConfig,box.configRoot]){
    assert.equal(await inspectLegacyCredentialHome(candidate,policy),null);
  }
});

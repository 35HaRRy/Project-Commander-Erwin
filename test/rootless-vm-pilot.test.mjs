import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runIsolatedBuild } from '../dist/isolated-build.js';

// Explicitly opt in on a disposable, provisioned rootless VM. This is never
// part of the ordinary simulated CI suite; it must use the actual deployment.
const enabled = process.env.ERWIN_ROOTLESS_VM_PILOT === '1';
test('actual rootless VM writes as the mapped non-root identity and exhausts a bounded filesystem on open-unlinked files', { skip: !enabled }, async () => {
  const repoParent = process.env.ERWIN_ROOTLESS_PILOT_REPO_PARENT;
  const workspaceRoot = process.env.ERWIN_ROOTLESS_PILOT_WORKSPACE_ROOT;
  assert.ok(repoParent && workspaceRoot, 'Set the two disposable pilot mount roots.');
  const repositoryPath = mkdtempSync(join(repoParent, 'quota-pilot-'));
  chmodSync(repositoryPath, 0o700);
  const repo = (...args) => execFileSync('git', ['-C', repositoryPath, ...args], { stdio: 'pipe' });
  repo('init');
  repo('config', 'user.email', 'pilot@example.invalid');
  repo('config', 'user.name', 'Rootless Pilot');
  writeFileSync(join(repositoryPath, 'environment.yaml'), [
    'image: erwin-rootless-pilot-sandbox:local',
    'initialize:',
    '  - name: verify mapped identity and Git',
    '    run: [node, verify.mjs]',
    '    writeFiles: [mapped-owner.txt]',
    'knowledge:',
    '  build:',
    '    name: hard quota on unlinked allocations',
    '    run: [node, quota.mjs]',
  ].join('\n') + '\n');
  writeFileSync(join(repositoryPath, 'verify.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { writeFileSync, existsSync, openSync, unlinkSync, closeSync } from 'node:fs';",
    "import { execFileSync } from 'node:child_process';",
    "assert.ok(process.getuid() > 0 && process.getgid() > 0);",
    "writeFileSync('mapped-owner.txt', String(process.getuid()) + ':' + String(process.getgid()));",
    "assert.throws(() => writeFileSync('/outside-workspace', 'blocked'));",
    "assert.throws(() => writeFileSync('/workspace/.git', 'blocked'));",
    "assert.throws(() => writeFileSync('/workspace/.env.synthetic', 'blocked'));",
    "assert.ok(execFileSync('git', ['rev-parse', 'HEAD']).toString().trim());",
    "assert.ok(!existsSync('/var/run/docker.sock') && !existsSync('/run/erwin-rootless/docker.sock'));",
    "const fds = []; let inodeLimitHit = false;",
    "try { for (let i=0; i<2048; i++) { const name=process.env.PC_ERWIN_BUILD_SCRATCH+'/inode-'+i; const fd=openSync(name,'wx'); fds.push(fd); unlinkSync(name); } }",
    "catch (error) { if (error.code !== 'ENOSPC') throw error; inodeLimitHit = true; }",
    "finally { for (const fd of fds) closeSync(fd); }",
    "assert.ok(inodeLimitHit, 'kernel must enforce finite pilot inode capacity');",
  ].join('\n'));
  writeFileSync(join(repositoryPath, 'quota.mjs'), [
    "import { openSync, writeSync, unlinkSync, closeSync, fsyncSync } from 'node:fs';",
    "const open = []; let bytes = 0;",
    "try {",
    "  for (let i=0; i<128; i++) {",
    "    const name = process.env.PC_ERWIN_BUILD_SCRATCH + '/quota-' + i; const fd = openSync(name, 'wx'); open.push(fd); unlinkSync(name);",
    "    for (let j=0; j<4; j++) { writeSync(fd, Buffer.alloc(256*1024, 1)); bytes += 256*1024; }",
    "    fsyncSync(fd);",
    "  }",
    "  console.error('hard workspace limit did not stop writes'); process.exitCode=2;",
    "} catch (error) {",
    "  if (error.code !== 'ENOSPC' || bytes >= 16*1024*1024) throw error;",
    "  console.error('ENOSPC after open-unlinked writes:', bytes); process.exitCode=1;",
    "} finally { for (const fd of open) closeSync(fd); }",
  ].join('\n'));
  repo('add', '.'); repo('commit', '-m', 'Synthetic isolated quota pilot');
  const report = await runIsolatedBuild({
    repositoryPath, workspaceRoot, jiraKey: 'PILOTQUOTA-1', run: 1, role: 'implementer',
    cleanup: false,
  }, { requireRootlessDaemon: true, diskLimits: { workspaceBytes: 16*1024*1024, maxFileBytes: 1024*1024 } });
  assert.equal(report.steps.length, 2, JSON.stringify(report.prerequisites));
  assert.equal(report.steps[0].status, 'succeeded', report.steps[0].stderr);
  assert.match(report.steps[1].stderr, /ENOSPC after open-unlinked writes:/);
  assert.equal(report.status, 'failed');
  assert.equal(report.steps[1].exitCode, 1);
  assert.ok(report.evidence.path);
});

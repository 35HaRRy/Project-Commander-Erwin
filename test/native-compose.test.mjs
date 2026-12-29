import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('native compose override runs unprivileged worker against a separate rootless build VM without host Docker socket', () => {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  assert.match(dockerfile, /apt-get install -y --no-install-recommends git docker\.io openssh-client/);
  assert.match(dockerfile, /\nUSER node\n?$/);
  const config = execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'compose.native.yaml', 'config'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      IMPLEMENTATION_REPOSITORY_HOST_PATH: process.cwd(),
      IMPLEMENTATION_WORKSPACE_HOST_PATH: join(process.cwd(), '.native-workspaces'),
      PC_ERWIN_SANDBOX_DOCKER_HOST: 'ssh://sandbox-builder@10.200.0.10',
    },
    timeout: 30_000,
  });
  assert.doesNotMatch(config, /user:\s*root/);
  assert.doesNotMatch(config, /docker\.sock/);
  assert.doesNotMatch(config, /privileged:\s*true/);
  assert.match(config, /user:\s*"?1000:1000"?/);
  assert.match(config, /DOCKER_HOST:\s*ssh:\/\/sandbox-builder@10\.200\.0\.10/);
  assert.match(config, /PC_ERWIN_SANDBOX_REQUIRE_ROOTLESS:\s*"?true"?/);
  assert.match(config, new RegExp(`target: ${escaped(process.cwd())}\\n`));
  assert.match(config, new RegExp(`target: ${escaped(join(process.cwd(), '.native-workspaces'))}\\n`));
  assert.match(config, /ANTHROPIC_API_KEY: /);
  assert.match(config, /CODEX_REVIEWER_ACP_COMMAND: /);
  assert.match(config, /OPENAI_API_KEY: /);
  assert.match(config, /CODEX_HOME: /);
  // Migration 015 reaches the native stack through the migrate service, which applies every file in db/.
  assert.ok(existsSync('db/015-independent-review.sql'));
  assert.match(config, /\n  migrate:\n/);
  assert.match(config, new RegExp(`source: ${escaped(join(process.cwd(), 'db'))}\\n\\s+target: /app/db\\n`));
});

test('native compose override requires a dedicated rootless build VM endpoint', () => {
  const env = {
    ...process.env,
    IMPLEMENTATION_REPOSITORY_HOST_PATH: process.cwd(),
    IMPLEMENTATION_WORKSPACE_HOST_PATH: join(process.cwd(), '.native-workspaces'),
  };
  delete env.PC_ERWIN_SANDBOX_DOCKER_HOST;
  assert.throws(
    () => execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'compose.native.yaml', 'config'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    }),
    /PC_ERWIN_SANDBOX_DOCKER_HOST/,
  );
});

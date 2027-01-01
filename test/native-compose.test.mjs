import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('native compose override runs unprivileged worker alongside its dedicated rootless daemon without privileged host Docker socket', () => {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  assert.match(dockerfile, /FROM docker:29\.10\.2-cli AS sandbox-docker-cli/);
  assert.match(dockerfile, /COPY --from=sandbox-docker-cli \/usr\/local\/bin\/docker \/usr\/local\/bin\/docker/);
  assert.match(dockerfile, /RUN docker --version \| grep -F 29\.10\.2/);
  assert.match(dockerfile, /apt-get install -y --no-install-recommends git openssh-client/);
  assert.doesNotMatch(dockerfile, /apt-get install[^\n]*docker\.io/);
  assert.match(dockerfile, /\r?\nUSER node(?:\r?\n)?$/);
  const config = execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'compose.native.yaml', 'config'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      IMPLEMENTATION_REPOSITORY_HOST_PATH: process.cwd(),
      IMPLEMENTATION_WORKSPACE_HOST_PATH: join(process.cwd(), '.native-workspaces'),
      PC_ERWIN_ROOTLESS_SOCKET_HOST_PATH: '/run/user/1000/docker.sock',
      PC_ERWIN_SANDBOX_REQUIRE_ROOTLESS: 'false',
    },
    timeout: 30_000,
  });
  assert.doesNotMatch(config, /user:\s*root/);
  assert.doesNotMatch(config, /(?:source|target): \/var\/run\/docker\.sock/);
  assert.match(config, /source: \/run\/user\/1000\/docker\.sock/);
  assert.match(config, /target: \/run\/erwin-rootless\/docker\.sock/);
  assert.doesNotMatch(config, /privileged:\s*true/);
  assert.doesNotMatch(config, /NODE_OPTIONS:\s*--import/);
  assert.doesNotMatch(config, /ERWIN_NATIVE_FIXTURE_HARNESS:\s*isolated-ci/);
  assert.match(config, /user:\s*"?1000:1000"?/);
  assert.match(config, /DOCKER_HOST:\s*unix:\/\/\/run\/erwin-rootless\/docker\.sock/);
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

test('native compose override requires the dedicated VM local rootless socket', () => {
  const env = {
    ...process.env,
    IMPLEMENTATION_REPOSITORY_HOST_PATH: process.cwd(),
    IMPLEMENTATION_WORKSPACE_HOST_PATH: join(process.cwd(), '.native-workspaces'),
  };
  delete env.PC_ERWIN_ROOTLESS_SOCKET_HOST_PATH;
  assert.throws(
    () => execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'compose.native.yaml', 'config'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    }),
    /PC_ERWIN_ROOTLESS_SOCKET_HOST_PATH/,
  );
});

test('rootless VM pilot selects a locally built Git-equipped sandbox image', () => {
  const pilot = readFileSync('test/rootless-vm-pilot.test.mjs', 'utf8');
  const docs = readFileSync('docs/isolated-build.md', 'utf8');
  assert.match(pilot, /image: erwin-rootless-pilot-sandbox:local/);
  assert.doesNotMatch(pilot, /image: node:24-bookworm-slim/);
  const dockerfile = readFileSync('test/fixtures/rootless-pilot.Dockerfile', 'utf8');
  assert.match(dockerfile, /apt-get install -y --no-install-recommends git/);
  assert.match(docs, /docker build -f test\/fixtures\/rootless-pilot\.Dockerfile -t erwin-rootless-pilot-sandbox:local/);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('native compose override provides implementation tools and host Docker access', () => {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  assert.match(dockerfile, /apt-get install -y --no-install-recommends git docker\.io/);
  const config = execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'compose.native.yaml', 'config'], {
    encoding: 'utf8',
    env: { ...process.env, IMPLEMENTATION_REPOSITORY_HOST_PATH: process.cwd() },
    timeout: 30_000,
  });
  assert.match(config, /user: root/);
  assert.match(config, /target: \/var\/run\/docker\.sock/);
  assert.match(config, /target: \/implementation-repository/);
  assert.match(config, /target: \/implementation-workspaces/);
});

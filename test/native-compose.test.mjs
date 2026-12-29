import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('native compose override provides implementation tools and host Docker access', () => {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  assert.match(dockerfile, /apt-get install -y --no-install-recommends git docker\.io/);
  const config = execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'compose.native.yaml', 'config'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      IMPLEMENTATION_REPOSITORY_HOST_PATH: process.cwd(),
      IMPLEMENTATION_WORKSPACE_HOST_PATH: join(process.cwd(), '.native-workspaces'),
    },
    timeout: 30_000,
  });
  assert.match(config, /user: root/);
  assert.match(config, /target: \/var\/run\/docker\.sock/);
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
